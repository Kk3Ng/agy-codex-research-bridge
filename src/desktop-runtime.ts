import { closeSync, existsSync, openSync, readFileSync, readSync, readdirSync } from 'node:fs';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { parse } from 'smol-toml';

export type Execution = { execution: string; statusSource?: string; observedAt?: string;
  lastActivityAt?: string; detail?: string };
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

// 只观察已有的 OS 锁，不获取、释放或删除它。文件存在、进程存在本身都不算运行证据。
export async function desktopWriterHeld(home: string, thread: string): Promise<boolean | undefined> {
  if (!uuid.test(thread)) return;
  const file = path.join(home, 'thread-writer-locks', thread + '.lock');
  if (process.platform === 'win32') {
    let fd: number | undefined;
    try {
      fd = openSync(file, 'r');
      readSync(fd, Buffer.alloc(1), 0, 1, 0);
      return false;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EBUSY') return true;
      if (code === 'ENOENT') return false;
    } finally { if (fd !== undefined) closeSync(fd); }
  } else {
    try {
      const { stdout } = await promisify(execFile)('lsof', ['-n', '-P', '-F', 'l', '--', file],
        { timeout: 3000, maxBuffer: 65536 });
      if (/^l[Ww]$/m.test(stdout)) return true;
      // 有些 Unix 不提供锁信息；不能把“查不到”解释为已经退出。
    } catch { /* 无 lsof 或权限不足时保留未知。 */ }
  }
}

function historyFile(home: string) {
  const config = path.join(home, 'config.toml');
  const configured = existsSync(config) ? parse(readFileSync(config, 'utf8').replace(/^\uFEFF/, '')).sqlite_home : undefined;
  const dir = process.env.CODEX_SQLITE_HOME ?? configured ?? home;
  if (typeof dir !== 'string' || !path.isAbsolute(dir)) return;
  // 格式升级后不悄悄读取遗留的旧库；继续使用原生查询兜底。
  const versions = readdirSync(dir).filter(n => /^thread_history_\d+\.sqlite$/.test(n));
  if (versions.length !== 1 || versions[0] !== 'thread_history_1.sqlite') return;
  return path.join(dir, versions[0]);
}

export function recordDesktopPhase(db: DatabaseSync, thread: string, turn: string, event: string) {
  if (!['PreCompact', 'PostCompact', 'Stop'].includes(event)) return;
  db.exec(`CREATE TABLE IF NOT EXISTS desktop_runtime (
    thread TEXT NOT NULL, turn TEXT NOT NULL, event TEXT NOT NULL, observed INTEGER NOT NULL,
    PRIMARY KEY(thread,turn))`);
  db.prepare(`INSERT INTO desktop_runtime VALUES (?,?,?,?) ON CONFLICT(thread,turn)
    DO UPDATE SET event=excluded.event,observed=excluded.observed`).run(thread, turn, event, Date.now());
}

function compacting(dir: string, thread: string, turn: string, lastCompactEnd: number) {
  let db: DatabaseSync | undefined;
  try {
    const file = path.join(dir, 'desktop-deliveries.sqlite');
    if (!existsSync(file)) return false;
    db = new DatabaseSync(file, { readOnly: true });
    db.exec('PRAGMA busy_timeout=1000');
    const row = db.prepare('SELECT event,observed FROM desktop_runtime WHERE thread=? AND turn=?').get(thread, turn);
    return row?.event === 'PreCompact' && Number(row.observed) > lastCompactEnd;
  } catch { return false; }
  finally { db?.close(); }
}

// 独立 App Server 的历史投影会补出 interrupted。只读原始生命周期记录，并核对仍有拥有者。
// 只查已经由全局路由验证过的 thread/turn，不复制正文、不修改 Codex 数据库。
export async function localDesktopExecution(home: string, dir: string, thread: string, turn: string,
  writerHeld = desktopWriterHeld): Promise<Execution | undefined> {
  if (!uuid.test(thread) || !uuid.test(turn)) return;
  let db: DatabaseSync | undefined;
  try {
    const file = historyFile(home);
    if (!file) return;
    db = new DatabaseSync(file, { readOnly: true });
    db.exec('PRAGMA busy_timeout=1000; BEGIN');
    const row = db.prepare(`SELECT status,started_at,completed_at,error_json FROM thread_turns
      WHERE thread_id=? AND turn_id=?`).get(thread, turn);
    if (!row) return;
    const observedAt = new Date().toISOString();
    const base = { statusSource: 'desktopHistory', observedAt };
    if (['completed', 'failed', 'interrupted'].includes(String(row.status)) &&
        (row.status !== 'interrupted' || typeof row.completed_at === 'number' || row.error_json != null))
      return { ...base, execution: String(row.status) };
    if (row.status !== 'inProgress') return;
    const latest = db.prepare('SELECT turn_id FROM thread_turns WHERE thread_id=? ORDER BY rollout_ordinal DESC LIMIT 1').get(thread);
    if (latest?.turn_id !== turn) return { ...base, execution: 'unconfirmed', detail: '该旧轮次缺少结束记录；当前聊天已进入另一轮。请核对原 key，勿重复投递。' };
    const activity = db.prepare(`SELECT MAX(COALESCE(completed_at_ms,started_at_ms)) AS time,
      MAX(CASE WHEN item_type='contextCompaction' THEN completed_at_ms END) AS compactEnd
      FROM thread_items WHERE thread_id=? AND turn_id=?`).get(thread, turn);
    // 在异步查 OS 锁之前释放 SQLite 读事务，避免延长 WAL 快照寿命。
    db.close(); db = undefined;
    const held = await writerHeld(home, thread);
    const lastActivity = Number(activity?.time ?? Number(row.started_at) * 1000);
    const evidence = { ...base, ...(Number.isFinite(lastActivity) && lastActivity > 0 ?
      { lastActivityAt: new Date(lastActivity).toISOString() } : {}) };
    if (held !== true) return { ...evidence, execution: 'unconfirmed', detail: held === false ?
      '桌面记录尚未结束，但当前没有持有该聊天的执行端；可能已退出或断线，请核对后再继续。' :
      '已读取桌面运行记录，但无法核实聊天执行端是否仍在；保留未知，避免把过期记录报成运行中。' };
    return { ...evidence, statusSource: 'desktopHistory+writerLock',
      execution: compacting(dir, thread, turn, Number(activity?.compactEnd ?? 0)) ? 'compacting' : 'running' };
  } catch { return; }
  finally { db?.close(); }
}
