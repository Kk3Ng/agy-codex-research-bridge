import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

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
  return db.prepare('SELECT turn,state FROM desktop_steers WHERE thread=? AND key=?').get(thread, key);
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
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='desktop_steers'").get()) return;
    db.prepare(`UPDATE desktop_steers SET state='expired',prompt=NULL WHERE thread=?
      AND state='pendingHook' AND created < unixepoch()-86400`).run(thread);
    // 并行工具可同时完成。每条引导只分配给一个 hook，且只能由原轮次领取。
    const row = db.prepare(`UPDATE desktop_steers SET state='hookClaimed' WHERE rowid=(
      SELECT rowid FROM desktop_steers WHERE thread=? AND turn=? AND state='pendingHook' ORDER BY rowid LIMIT 1)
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
