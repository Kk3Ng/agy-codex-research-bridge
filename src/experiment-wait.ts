import { statSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { checkedPath, inside } from './config.ts';
import { openReceipts } from './desktop-delivery.ts';
import { claimSteer, initSteers } from './desktop-steering.ts';

type Target = { cwd: string; dir: string };
const options = z.object({
  timeoutSeconds: z.number().int().min(1).max(3600).default(900),
  untilFile: z.string().min(1).max(1024).optional().describe('当前项目内本次实验独有的完成标记文件，相对路径。'),
}).strict();

function fileReady(cwd: string, relative: string) {
  const file = path.resolve(cwd, relative);
  if (path.isAbsolute(relative) || !inside(cwd, file) || file === cwd) throw Error('完成标记须在当前项目内');
  try {
    if (!statSync(checkedPath(cwd, file)).isFile()) throw Error('完成标记须为普通文件');
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

export async function waitForExperiment({ cwd, dir }: Target, thread: string, turn: string,
  input: z.infer<typeof options>, signal: AbortSignal) {
  signal.throwIfAborted();
  const db = openReceipts(dir);
  try {
    db.exec('PRAGMA busy_timeout=1000');
    initSteers(db);
    const delivered = db.prepare(`SELECT key FROM desktop_steers WHERE thread=? AND turn=?
      AND state IN ('nativeAccepted','hookClaimed','hookReturned','waitClaimed')`);
    const previous = new Set(delivered.all(thread, turn).map(row => row.key));
    const until = performance.now() + input.timeoutSeconds * 1000;
    const version = db.prepare('PRAGMA data_version');
    let lastVersion;
    for (;;) {
      signal.throwIfAborted();
      const ready = input.untilFile ? fileReady(cwd, input.untilFile) : false;
      const current = version.get()!.data_version;
      if (current !== lastVersion) {
        lastVersion = current;
        const row = claimSteer(db, thread, turn, 'waitClaimed');
        if (row) {
          db.prepare("UPDATE desktop_steers SET prompt=NULL WHERE thread=? AND key=? AND state='waitClaimed'").run(thread, row.key);
          return { reason: 'steer', key: row.key, message: row.prompt };
        }
        // 原生接口或同时结束的另一个工具已领走引导，同样唤醒等待，正文仅交付一次。
        if (delivered.all(thread, turn).some(row => !previous.has(row.key))) return { reason: 'steerHandledElsewhere' };
      }
      if (ready) return { reason: 'fileReady', file: input.untilFile };
      const remaining = until - performance.now();
      if (remaining <= 0) return { reason: 'timeout' };
      await delay(Math.min(500, remaining), undefined, { signal });
    }
  } finally { db.close(); }
}

export function experimentServer(target: (id: string) => Promise<Target>, shutdown: AbortSignal) {
  const server = new McpServer({ name: 'agy-experiment', version: '0.1.0' });
  server.registerTool('wait_for_experiment', {
    description: '在 Codex 桌面原轮等待后台实验。收到 AGY 引导、完成标记出现或到期即返回。训练独立运行。reason=steer 时在现有授权内处理 message，再决定是否继续等待。timeout 只表示到期，进入下一阶段前核对实验结果。',
    inputSchema: options,
  }, async (input, extra) => {
    // 轮次身份来自 Codex 随调用发送的元数据，工具参数不开放指定其他聊天。
    const raw = extra._meta?.['x-codex-turn-metadata'];
    const meta = typeof raw === 'string' ? JSON.parse(raw) : raw;
    const identity = z.object({ thread_id: z.uuid().optional(), session_id: z.uuid().optional(), turn_id: z.uuid() }).parse(meta);
    const thread = identity.thread_id ?? identity.session_id;
    if (!thread) throw Error('Codex 未提供本次调用的聊天 ID');
    const result = await waitForExperiment(await target(thread), thread, identity.turn_id, input,
      AbortSignal.any([extra.signal, shutdown]));
    return { content: [{ type: 'text', text: JSON.stringify(result) }] };
  });
  return server;
}
