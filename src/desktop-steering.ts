import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// 首次等接收端报到只给即时引导两分钟；已见过本轮 hook 的长工具沿用原有一天上限。
const discoverySeconds = 120;
const confirmedSeconds = 86400;
const pending = "state IN ('pendingHook','pendingKnownHook')";
const deadline = `created + CASE state WHEN 'pendingKnownHook' THEN ${confirmedSeconds} ELSE ${discoverySeconds} END`;

export function targetStateDir(file: string, key: string) {
  return path.join(path.dirname(file), 'targets', createHash('sha256').update(key).digest('hex'));
}

export function initSteers(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS desktop_steers (
    thread TEXT NOT NULL, key TEXT NOT NULL, turn TEXT NOT NULL, state TEXT NOT NULL,
    prompt TEXT, created INTEGER NOT NULL DEFAULT (unixepoch()), PRIMARY KEY(thread,key))`);
}

export function steerRow(db: DatabaseSync, thread: string, key: string) {
  // 升级前已存在的回执库可能尚未被新版投递端写过。
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='desktop_steers'").get()) return;
  return db.prepare(`SELECT turn,
    CASE WHEN ${pending} AND unixepoch() >= ${deadline} THEN
      CASE state WHEN 'pendingHook' THEN 'hookNotObserved' ELSE 'expired' END
      WHEN state='pendingKnownHook' THEN 'pendingHook' ELSE state END AS state,
    CASE WHEN ${pending} THEN ${deadline} END AS deadline,
    CASE WHEN ${pending} THEN state='pendingKnownHook' END AS observed
    FROM desktop_steers WHERE thread=? AND key=?`).get(thread, key);
}

export function hookObserved(db: DatabaseSync, thread: string, turn: string) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='desktop_hook_receiver'").get() &&
    !!db.prepare('SELECT 1 FROM desktop_hook_receiver WHERE thread=? AND turn=?').get(thread, turn);
}

export function hookReceiptInfo(row: Record<string, unknown>) {
  if (row.state === 'hookNotObserved') return { detail: '两分钟内未确认原轮的 hook 接收端，此引导已失效。已另行投递时无需重发。' };
  if (row.state !== 'pendingHook' || typeof row.deadline !== 'number') return {};
  return { receiver: row.observed ? 'observedThisTurn' : 'unconfirmed', expiresAt: new Date(row.deadline * 1000).toISOString() };
}

type HookEvent = { hook_event_name?: string; session_id?: string; turn_id?: string };
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const readJson = (file: string) => JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));

export async function serveSteerHook(file: string, event: HookEvent, write: (value: object) => Promise<void>) {
  const { session_id: thread, turn_id: turn, hook_event_name: name } = event;
  if (!thread || !turn || !uuid.test(thread) || !uuid.test(turn) || (name !== 'PostToolUse' && name !== 'Stop')) return;
  const settings = readJson(file);
  if (!settings.allowDesktopDelivery || !settings.allowBackgroundSteer) return;
  let dir = targetStateDir(file, 'thread:' + thread);
  const saved = settings.profiles?.find((p: { threadId?: string }) => p.threadId === thread);
  if (saved) {
    const profile = readJson(saved.file);
    if (profile.resumeThread !== thread || !path.isAbsolute(profile.stateDir) ||
        path.relative(saved.projectDir, profile.projectDir) !== '') return;
    dir = profile.stateDir;
  }
  const dbFile = path.join(dir, 'desktop-deliveries.sqlite');
  if (!existsSync(dbFile)) return;
  const db = new DatabaseSync(dbFile);
  try {
    db.exec('PRAGMA busy_timeout=1000');
    // 仅在已有该对话投递库时记录。其他聊天不产生文件，接收依据来自真正运行 hook 的客户端。
    db.exec('CREATE TABLE IF NOT EXISTS desktop_hook_receiver (thread TEXT PRIMARY KEY, turn TEXT NOT NULL)');
    db.prepare(`INSERT INTO desktop_hook_receiver VALUES (?,?) ON CONFLICT(thread) DO UPDATE SET turn=excluded.turn
      WHERE desktop_hook_receiver.turn != excluded.turn`).run(thread, turn);
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='desktop_steers'").get()) return;
    db.prepare(`UPDATE desktop_steers SET state=CASE state WHEN 'pendingHook' THEN 'hookNotObserved' ELSE 'expired' END,
      prompt=NULL WHERE thread=? AND ${pending} AND unixepoch() >= ${deadline}`).run(thread);
    db.prepare(`UPDATE desktop_steers SET state='pendingKnownHook' WHERE thread=? AND turn=?
      AND state='pendingHook' AND unixepoch() < ${deadline}`).run(thread, turn);
    // 并行工具可同时完成。每条引导只分配给一个 hook，且只能由原轮次领取。
    const row = db.prepare(`UPDATE desktop_steers SET state='hookClaimed' WHERE rowid=(
      SELECT rowid FROM desktop_steers WHERE thread=? AND turn=? AND ${pending} AND unixepoch() < ${deadline} ORDER BY rowid LIMIT 1)
      RETURNING key,prompt`).get(thread, turn);
    if (!row) return;
    const context = 'AGY 转来的用户级补充消息，请在原有权限与审批范围内处理：\n' +
      JSON.stringify({ message: row.prompt });
    await write(name === 'Stop' ? { decision: 'block', reason: context } :
      { hookSpecificOutput: { hookEventName: name, additionalContext: context } });
    db.prepare("UPDATE desktop_steers SET state='hookReturned',prompt=NULL WHERE thread=? AND key=?")
      .run(thread, row.key);
  } finally { db.close(); }
}
