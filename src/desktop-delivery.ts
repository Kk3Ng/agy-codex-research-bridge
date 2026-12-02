import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { AppClient, RpcError, type Wire } from './protocol.ts';

export type DesktopMessage = { threadId: string; key: string; prompt: string; expectedProject?: string };

// 每次投递只申请一条本地回执。多个 AGY 进程可并行投递，桌面始终持有原生对话。
export async function deliverMessage(app: AppClient, stateDir: string, threadId: string, key: string, prompt: string) {
  const db = new DatabaseSync(path.join(stateDir, 'desktop-deliveries.sqlite'));
  try {
    db.exec(`PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS deliveries (
        thread TEXT NOT NULL, key TEXT NOT NULL, digest TEXT NOT NULL, message TEXT NOT NULL,
        receipt TEXT, PRIMARY KEY(thread,key))`);
    const digest = createHash('sha256').update(prompt).digest('hex');
    const fresh = db.prepare('INSERT OR IGNORE INTO deliveries VALUES (?,?,?,?,NULL)')
      .run(threadId, key, digest, randomUUID()).changes;
    const row = db.prepare('SELECT digest,message,receipt FROM deliveries WHERE thread=? AND key=?')
      .get(threadId, key)!;
    if (row.digest !== digest) throw Error('同一投递 key 已用于其他消息；新任务请换 key');
    const accepted = (receipt: string) => ({ threadId, key, state: 'accepted', queuedSubmissionId: receipt });
    if (typeof row.receipt === 'string') return accepted(row.receipt);
    const save = (queued: Wire) => {
      if (queued?.clientUserMessageId !== row.message || typeof queued.id !== 'string' || !queued.id)
        throw Error('原生队列回执未确认，请沿用同一 key 核对');
      db.prepare('UPDATE deliveries SET receipt=? WHERE thread=? AND key=?').run(queued.id, threadId, key);
      return accepted(queued.id);
    };
    if (!fresh) {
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
      if (error instanceof RpcError && [-32601, -32602, -32600].includes(error.code))
        db.prepare('DELETE FROM deliveries WHERE thread=? AND key=? AND message=? AND receipt IS NULL')
          .run(threadId, key, row.message);
      throw error;
    }
    return save(result.queuedSubmission);
  } finally { db.close(); }
}
