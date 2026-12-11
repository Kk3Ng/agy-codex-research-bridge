import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { AppClient, RpcError, type Wire } from './protocol.ts';
import { message, parseThreadLink, redact } from './config.ts';
import { hookObserved, hookReceiptInfo, initSteers, reserveQueueReplacement, steerRow } from './desktop-steering.ts';
import { localDesktopExecution, type Execution } from './desktop-runtime.ts';

export type DesktopTarget = { threadId: string; key: string; expectedProject?: string };
export type DesktopMessage = DesktopTarget & { prompt: string; wake?: 'auto' | 'none'; delivery?: 'steer' | 'queue'; expectedTurnId?: string; replacePendingSteer?: boolean };

export function openReceipts(stateDir: string) {
  const db = new DatabaseSync(path.join(stateDir, 'desktop-deliveries.sqlite'));
  db.exec(`PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS deliveries (
        thread TEXT NOT NULL, key TEXT NOT NULL, digest TEXT NOT NULL, message TEXT NOT NULL,
        receipt TEXT, PRIMARY KEY(thread,key))`);
  return db;
}

// 每次投递只申请一条本地回执。多个 AGY 进程可并行投递，桌面始终持有原生对话。
export async function deliverMessage(app: AppClient, stateDir: string, threadId: string, key: string, prompt: string, replacePendingSteer = false) {
  const db = openReceipts(stateDir);
  try {
    const digest = createHash('sha256').update(prompt).digest('hex');
    let dispatch = !replacePendingSteer && !!db.prepare('INSERT OR IGNORE INTO deliveries VALUES (?,?,?,?,NULL)')
      .run(threadId, key, digest, randomUUID()).changes;
    const row = db.prepare('SELECT digest,message,receipt FROM deliveries WHERE thread=? AND key=?')
      .get(threadId, key);
    if (!row) throw Error('改投需要原引导的 key 和正文');
    if (row.digest !== digest) throw Error('同一投递 key 已用于其他消息；新任务请换 key');
    const steer = dispatch ? undefined : steerRow(db, threadId, key);
    if (replacePendingSteer && !steer) throw Error('这个 key 没有对应的当前轮引导');
    if (steer && steer.state !== 'replacedByQueue') {
      if (!replacePendingSteer && steer.state !== 'queueRetryable') throw Error('此 key 已用于当前轮引导，重试须沿用 steer');
      dispatch = reserveQueueReplacement(db, threadId, key);
      if (!dispatch && steerRow(db, threadId, key)?.state !== 'replacedByQueue')
        throw Error('原引导已领取或原生结果待核实，不能重复入队。请查原 key');
    }
    const accepted = (receipt: string) => ({ threadId, key, state: 'accepted', queuedSubmissionId: receipt });
    if (typeof row.receipt === 'string') return accepted(row.receipt);
    const save = (queued: Wire) => {
      if (queued?.clientUserMessageId !== row.message || typeof queued.id !== 'string' || !queued.id)
        throw Error('原生队列回执未确认，请沿用同一 key 核对');
      db.prepare('UPDATE deliveries SET receipt=? WHERE thread=? AND key=?').run(queued.id, threadId, key);
      return accepted(queued.id);
    };
    if (!dispatch) {
      // 上次可能已入队但尚未落回执。只能核对，不能盲目重发已被桌面消费的消息。
      for await (const queued of app.pages('thread/queue/list', { threadId }))
        if (queued.clientUserMessageId === row.message) return save(queued);
      const latest = db.prepare('SELECT receipt FROM deliveries WHERE thread=? AND key=?').get(threadId, key);
      if (typeof latest?.receipt === 'string') return accepted(latest.receipt);
      throw Error('投递正在进行或结果待核实。请沿用同一 key 重查，或在原对话查看；不要换 key 重发');
    }
    let result: Wire;
    try {
      result = await app.call('thread/queue/add', {
        threadId, clientUserMessageId: row.message, input: [{ type: 'text', text: prompt }],
      });
    } catch (error) {
      if (error instanceof RpcError && [-32601, -32602, -32600].includes(error.code)) {
        if (steer) db.prepare("UPDATE desktop_steers SET state='queueRetryable' WHERE thread=? AND key=? AND state='replacedByQueue'").run(threadId, key);
        else db.prepare('DELETE FROM deliveries WHERE thread=? AND key=? AND message=? AND receipt IS NULL')
          .run(threadId, key, row.message);
      }
      throw error;
    }
    return save(result.queuedSubmission);
  } finally { db.close(); }
}

export async function deliverSteer(app: AppClient, dir: string, threadId: string, input: DesktopMessage, allowHook: boolean) {
  if (input.prompt.length > 4000) throw Error('当前轮引导最多 4000 字符');
  const db = openReceipts(dir);
  const key = input.key, digest = createHash('sha256').update(input.prompt).digest('hex');
  const receipt = () => {
    const row = db.prepare('SELECT digest FROM deliveries WHERE thread=? AND key=?').get(threadId, key);
    if (!row) return;
    if (row.digest !== digest) throw Error('同一投递 key 已用于其他消息');
    const steer = steerRow(db, threadId, key);
    if (!steer || steer.state === 'replacedByQueue' || steer.state === 'queueRetryable')
      throw Error('此 key 已用于队列投递，重试须沿用 queue 和原正文');
    if (input.expectedTurnId && input.expectedTurnId !== steer.turn) throw Error('此 key 已绑定其他轮次');
    return { threadId, key, delivery: 'steer' as const, turnId: steer.turn, state: steer.state, ...hookReceiptInfo(steer) };
  };
  try {
    initSteers(db);
    const saved = receipt();
    if (saved) return saved;
    const [turn] = await recentDesktopTurns(app, threadId, 1, 'summary');
    if (input.expectedTurnId && turn?.id && turn.id !== input.expectedTurnId)
      return { threadId, key, delivery: 'steer', state: 'turnChanged', turnId: input.expectedTurnId };
    if (typeof turn?.id !== 'string' || (turn.status !== 'inProgress' && !await detachedSnapshot(app, threadId, turn)))
      return { threadId, key, delivery: 'steer', state: 'noActiveTurn', turnId: input.expectedTurnId ?? null };
    const clientId = randomUUID();
    db.exec('BEGIN IMMEDIATE');
    try {
      const existing = receipt();
      if (existing) { db.exec('COMMIT'); return existing; }
      db.prepare('INSERT INTO deliveries VALUES (?,?,?,?,NULL)').run(threadId, key, digest, clientId);
      db.prepare("INSERT INTO desktop_steers(thread,key,turn,state) VALUES (?,?,?,'nativeUnconfirmed')").run(threadId, key, turn.id);
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }

    let state = 'nativeUnconfirmed';
    try {
      const result = await app.call('turn/steer', { threadId, expectedTurnId: turn.id, clientUserMessageId: clientId,
        input: [{ type: 'text', text: input.prompt }] });
      if (result.turnId === turn.id) state = 'nativeAccepted';
    } catch (error) {
      // 只有明确的原生拒绝才可改走 hook。超时或响应遗失时保留原 key 防止双投。
      if (error instanceof RpcError) {
        if (/no active turn|turn.*(mismatch|not active)/i.test(error.message)) state = 'turnEnded';
        else if (error.code === -32601 || /thread not found|thread .*not loaded/i.test(error.message))
          state = allowHook ? 'pendingHook' : 'unavailable';
        else state = 'nativeRejected';
      }
    }
    const waiting = state === 'pendingHook';
    if (waiting) state = hookObserved(db, threadId, turn.id) ? 'pendingKnownHook' : 'awaitingFirstHook';
    db.prepare('UPDATE desktop_steers SET state=?,prompt=? WHERE thread=? AND key=?')
      .run(state, waiting ? input.prompt : null, threadId, key);
    return receipt()!;
  } finally { db.close(); }
}

// 独立 App Server 会把另一个进程仍在执行的最新轮次投影成 interrupted。
// 只能以该 ID 尝试原生引导或等待拥有者的同轮 hook，不能据此宣布已经中断。
async function detachedSnapshot(app: AppClient, threadId: string, turn: Wire | undefined) {
  if (turn?.status !== 'interrupted' || Number.isFinite(turn.completedAt) || turn.error != null) return false;
  const r = await app.call('thread/read', { threadId, includeTurns: false });
  if (r.thread?.id !== threadId) throw Error('无法确认原聊天的实时状态');
  return r.thread.status?.type !== 'idle';
}

async function desktopExecution(app: AppClient, dir: string, threadId: string, turn: Wire | undefined): Promise<Execution> {
  if (!turn) return { execution: 'unconfirmed' };
  if (turn.status === 'inProgress' || (turn.status === 'interrupted' && !Number.isFinite(turn.completedAt) && turn.error == null)) {
    const local = await localDesktopExecution(app.codexHome, dir, threadId, turn.id);
    if (local && (local.execution !== 'unconfirmed' || turn.status !== 'inProgress')) return local;
  }
  if (turn.status === 'inProgress') return { execution: 'running' };
  try {
    if (!await detachedSnapshot(app, threadId, turn))
      return { execution: turn.status ?? 'unconfirmed' };
  } catch { /* 状态查询失败时保留投递记录，待下一次核对。 */ }
  return { execution: 'unconfirmed',
    detail: '独立查询连接尚未确认该轮结束，原聊天可能仍在运行或整理上下文。请沿用原 key 查询，并结合原聊天进展判断。' };
}

async function openChat(threadId: string) {
  const url = 'codex://threads/' + parseThreadLink(threadId);
  const exec = promisify(execFile);
  const options = { windowsHide: true, timeout: 8000 };
  if (process.platform === 'win32') {
    const shell = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    await exec(shell, ['-NoProfile', '-NonInteractive', '-Command', `Start-Process -ErrorAction Stop -FilePath '${url}'`], options);
  } else {
    await exec(process.platform === 'darwin' ? '/usr/bin/open' : 'xdg-open', [url], options);
  }
}

// 只返回这条投递对应的输出。新一轮、队列消失、打开链接都不能单独证明它已执行。
export async function desktopStatus(app: AppClient, stateDir: string, threadId: string, key: string) {
  const file = path.join(stateDir, 'desktop-deliveries.sqlite');
  if (!existsSync(file)) throw Error('该对话没有这个投递 key');
  const db = new DatabaseSync(file, { readOnly: true });
  let row;
  let steer;
  try {
    db.exec('PRAGMA busy_timeout=5000');
    row = db.prepare('SELECT message,receipt FROM deliveries WHERE thread=? AND key=?').get(threadId, key);
    steer = steerRow(db, threadId, key);
  }
  finally { db.close(); }
  if (!row) throw Error('该对话没有这个投递 key');
  if (steer && steer.state !== 'replacedByQueue') {
    const turns = await recentDesktopTurns(app, threadId, 8, steer.state === 'nativeUnconfirmed' ? 'full' : 'summary');
    const turn = turns.find(t => t.id === steer.turn);
    const progress = await desktopExecution(app, stateDir, threadId, turn);
    const currentTurn = { turnId: turns[0]?.id ?? null,
      ...(turn === turns[0] ? progress : await desktopExecution(app, stateDir, threadId, turns[0])) };
    let state = steer.state;
    if (state === 'nativeUnconfirmed' && turn?.items?.some((i: Wire) => i.type === 'userMessage' && i.clientId === row.message))
      state = 'nativeAccepted';
    if (state === 'pendingHook' && ['completed','failed','interrupted'].includes(progress.execution)) state = 'turnEnded';
    return { threadId, key, delivery: 'steer', turnId: steer.turn, state, ...hookReceiptInfo({ ...steer, state }),
      ...progress, currentTurn };
  }
  const base = { threadId, key, queuedSubmissionId: row.receipt };
  let queued = false;
  for await (const entry of app.pages('thread/queue/list', { threadId })) {
    if (entry.clientUserMessageId === row.message) { queued = true; break; }
  }
  const turns = await recentDesktopTurns(app, threadId, queued ? 1 : 8, queued ? 'summary' : 'full');
  if (queued) {
    const progress = await desktopExecution(app, stateDir, threadId, turns[0]);
    const anotherTurnRunning = turns[0] && progress.execution === 'unconfirmed' ? null : ['running','compacting'].includes(progress.execution);
    return { ...base, execution: 'queued' as const, anotherTurnRunning,
      currentTurn: { turnId: turns[0]?.id ?? null, ...progress },
      ...(progress.detail ? { detail: progress.detail } : {}) };
  }
  const turn = turns.find((t: Wire) => t.items?.some((i: Wire) =>
    i.type === 'userMessage' && (i.clientId === row.message || i.id === row.message)));
  const progress = await desktopExecution(app, stateDir, threadId, turn);
  const currentTurn = { turnId: turns[0]?.id ?? null,
    ...(turn === turns[0] ? progress : await desktopExecution(app, stateDir, threadId, turns[0])) };
  if (!turn) return { ...base, execution: 'unconfirmed' as const, currentTurn };
  const outputs = turn.items.filter((i: Wire) => i.type === 'agentMessage');
  const last = outputs.at(-1);
  const questions = last?.questions?.map((q: Wire) => ({
    title: redact(q.title).slice(0, 1000), options: q.options?.map((o: string) => redact(o).slice(0, 500)),
  }));
  return { ...base, ...progress, turnId: turn.id, currentTurn,
    ...(last?.text ? { latestReply: redact(last.text).slice(-4000) } : {}), ...(questions?.length ? { questions } : {}) };
}

async function recentDesktopTurns(app: AppClient, threadId: string, limit: number, itemsView: 'summary' | 'full'): Promise<Wire[]> {
  try {
    const page = await app.call('thread/turns/list', { threadId, sortDirection: 'desc', limit, itemsView });
    if (!Array.isArray(page.data)) throw Error('Codex 没有返回可核对的轮次列表');
    return page.data;
  } catch (error) {
    // 同一版 Codex 的部分本地对话只提供旧的整段历史接口。
    if (!(error instanceof RpcError) || (error.code !== -32601 && !/list_turns is not supported/i.test(error.message)))
      throw error;
    const { thread } = await app.call('thread/read', { threadId, includeTurns: true });
    if (thread?.id !== threadId || !Array.isArray(thread.turns)) throw Error('无法核对原生对话历史');
    return thread.turns.slice(-limit).reverse();
  }
}

export async function followDelivery(app: AppClient, stateDir: string, threadId: string, key: string,
  wake: DesktopMessage['wake'], open = openChat, graceMs = 4000) {
  try {
    if (wake !== 'none') await delay(graceMs);
    const status = await desktopStatus(app, stateDir, threadId, key);
    if (wake === 'none' || !('anotherTurnRunning' in status) || status.anotherTurnRunning !== false) return status;
    const db = openReceipts(stateDir);
    try {
      // 同一对话的并发请求共享一次唤醒；仍未执行时允许稍后再次打开。
      const now = Date.now();
      db.exec('CREATE TABLE IF NOT EXISTS desktop_wake_requests (thread TEXT PRIMARY KEY, requested_at INTEGER NOT NULL)');
      if (!db.prepare(`INSERT INTO desktop_wake_requests VALUES (?,?) ON CONFLICT(thread)
          DO UPDATE SET requested_at=excluded.requested_at WHERE desktop_wake_requests.requested_at <= ?`)
        .run(threadId, now, now - 60000).changes)
        return { ...status, wake: 'alreadyRequested' };
      try { await open(threadId); }
      catch (error) {
        db.prepare('DELETE FROM desktop_wake_requests WHERE thread=? AND requested_at=?').run(threadId, now);
        return { ...status, wake: 'failed', detail: message(error) };
      }
    } finally { db.close(); }
    return { ...status, wake: 'openRequested' };
  } catch (error) {
    // 已取得回执后，状态查询失败不能被解释为需要重新投递。
    return { execution: 'unconfirmed', detail: message(error) };
  }
}
