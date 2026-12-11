import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { recordDesktopPhase } from './desktop-runtime.ts';

// 旧版已告知调用方 pendingHook 会在两分钟后失效，不能让这些消息在升级后重新生效。
const pending = "state IN ('pendingHook','awaitingFirstHook','pendingKnownHook')";
const deadline = "created + CASE state WHEN 'pendingHook' THEN 120 ELSE 86400 END";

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
      WHEN ${pending} THEN 'pendingHook' ELSE state END AS state,
    CASE WHEN ${pending} THEN ${deadline} END AS deadline,
    state='awaitingFirstHook' AND unixepoch() >= created+120 AS delayed,
    CASE WHEN ${pending} THEN state='pendingKnownHook' END AS observed
    FROM desktop_steers WHERE thread=? AND key=?`).get(thread, key);
}

export function hookObserved(db: DatabaseSync, thread: string, turn: string) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='desktop_hook_receiver'").get() &&
    !!db.prepare('SELECT 1 FROM desktop_hook_receiver WHERE thread=? AND turn=?').get(thread, turn);
}

export function hookReceiptInfo(row: Record<string, unknown>) {
  if (row.state === 'waitClaimed') return { detail: '原轮的实验等待工具已领取引导。是否已按指令行动请核对桌面回复。' };
  if (row.state === 'queueRetryable') return { detail: '原引导已撤回；队列明确拒绝了请求。可用原 key 和正文再次投递 queue。' };
  if (row.state === 'hookNotObserved') return { detail: '两分钟内未确认原轮的 hook 接收端，此引导已失效。已另行投递时无需重发。' };
  if (row.state !== 'pendingHook' || typeof row.deadline !== 'number') return {};
  return { receiver: row.observed ? 'observedThisTurn' : 'unconfirmed', expiresAt: new Date(row.deadline * 1000).toISOString(),
    ...(row.delayed ? { detail: '仍等待原轮工具结束或 Stop；长工具期间可继续等待。若需改投队列，用同一 key 和正文并传 replacePendingSteer=true。' } : {}) };
}

// 和 hook 的领取竞争同一行。只有一个调用能取得排队权；已领取及原生结果不明时不能转投。
export function reserveQueueReplacement(db: DatabaseSync, thread: string, key: string) {
  return !!db.prepare(`UPDATE desktop_steers SET state='replacedByQueue',prompt=NULL
    WHERE thread=? AND key=? AND (${pending} OR state IN ('hookNotObserved','expired','queueRetryable'))`).run(thread, key).changes;
}

// 等待工具与 hook 共用一次性的领取条件。调用者只处理自己的轮次。
export function claimSteer(db: DatabaseSync, thread: string, turn: string, state: 'hookClaimed' | 'waitClaimed') {
  return db.prepare(`UPDATE desktop_steers SET state=? WHERE rowid=(
    SELECT rowid FROM desktop_steers WHERE thread=? AND turn=? AND ${pending} AND unixepoch() < ${deadline} ORDER BY rowid LIMIT 1)
    RETURNING key,prompt`).get(state, thread, turn);
}

type HookEvent = { hook_event_name?: string; session_id?: string; turn_id?: string };
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const readJson = (file: string) => JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));

export async function serveSteerHook(file: string, event: HookEvent, write: (value: object) => Promise<void>) {
  const { session_id: thread, turn_id: turn, hook_event_name: name } = event;
  if (!thread || !turn || !uuid.test(thread) || !uuid.test(turn) || !name ||
      !['PostToolUse','Stop','PreCompact','PostCompact'].includes(name)) return;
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
    recordDesktopPhase(db, thread, turn, name);
    // 压缩事件只记录阶段，不注入消息、不拦截压缩，也不冒充引导接收端。
    if (name === 'PreCompact' || name === 'PostCompact') return;
    // 仅在已有该对话投递库时记录。其他聊天不产生文件，接收依据来自真正运行 hook 的客户端。
    db.exec('CREATE TABLE IF NOT EXISTS desktop_hook_receiver (thread TEXT PRIMARY KEY, turn TEXT NOT NULL)');
    db.prepare(`INSERT INTO desktop_hook_receiver VALUES (?,?) ON CONFLICT(thread) DO UPDATE SET turn=excluded.turn
      WHERE desktop_hook_receiver.turn != excluded.turn`).run(thread, turn);
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='desktop_steers'").get()) return;
    db.prepare(`UPDATE desktop_steers SET state=CASE state WHEN 'pendingHook' THEN 'hookNotObserved' ELSE 'expired' END,
      prompt=NULL WHERE thread=? AND ${pending} AND unixepoch() >= ${deadline}`).run(thread);
    db.prepare(`UPDATE desktop_steers SET state='pendingKnownHook' WHERE thread=? AND turn=?
      AND state IN ('pendingHook','awaitingFirstHook') AND unixepoch() < ${deadline}`).run(thread, turn);
    // 并行工具可同时完成。每条引导只分配给一个 hook，且只能由原轮次领取。
    const row = claimSteer(db, thread, turn, 'hookClaimed');
    if (!row) return;
    const context = 'AGY 转来的用户级补充消息，请在原有权限与审批范围内处理：\n' +
      JSON.stringify({ message: row.prompt });
    await write(name === 'Stop' ? { decision: 'block', reason: context } :
      { hookSpecificOutput: { hookEventName: name, additionalContext: context } });
    db.prepare("UPDATE desktop_steers SET state='hookReturned',prompt=NULL WHERE thread=? AND key=?")
      .run(thread, row.key);
  } finally { db.close(); }
}
