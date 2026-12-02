import { expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { AppClient, RpcError, type Wire } from '../src/protocol.ts';
import { deliverMessage } from '../src/desktop-delivery.ts';

it('仅投递连接无法订阅、启动或中断原对话，也不能向其他对话写入', () => {
  const thread = randomUUID(), app = new AppClient('fixture', tmpdir(), thread, false, true);
  for (const method of ['thread/resume', 'thread/unsubscribe', 'turn/start', 'turn/interrupt', 'thread/queue/start'])
    expect(() => app.request(method, { threadId: thread })).toThrow('桌面投递');
  expect(() => app.request('thread/queue/add', { threadId: randomUUID() })).toThrow('桌面投递');
});

it('并发投递、断线和丢失回执不会重复入队；明确拒绝后可用原 key 重试', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'agy-receipts-'));
  const thread = randomUUID(), app = new AppClient('fixture', dir, thread, false, true);
  const send = (key: string) => deliverMessage(app, dir, thread, key, '执行测试');
  let queued: Wire[] = [], calls = 0;
  let release!: () => void;
  const hold = new Promise<void>(r => { release = r; });
  const rpc = vi.spyOn(app, 'call').mockImplementation(async (method, params = {}) => {
    if (method === 'thread/queue/list') return { data: queued };
    expect(method).toBe('thread/queue/add');
    calls++;
    const row = { id: randomUUID(), clientUserMessageId: params.clientUserMessageId };
    queued.push(row);
    await hold;
    return { queuedSubmission: row };
  });
  try {
    const first = send('concurrent');
    const retry = await send('concurrent');
    release();
    expect(await first).toEqual(retry);
    queued = [];
    expect(await send('concurrent')).toEqual(retry);
    expect(calls).toBe(1);
    rpc.mockRejectedValueOnce(Error('连接丢失'));
    await expect(send('unknown')).rejects.toThrow('连接丢失');
    await expect(send('unknown')).rejects.toThrow('待核实');
    rpc.mockRejectedValueOnce(new RpcError(-32601, 'method not found'));
    await expect(send('unsupported')).rejects.toThrow('method not found');
    expect(await send('unsupported')).toMatchObject({ state: 'accepted', threadId: thread });
  } finally { release(); rmSync(dir, { recursive: true, force: true }); }
});
