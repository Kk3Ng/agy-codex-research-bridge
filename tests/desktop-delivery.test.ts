import { expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { AppClient, RpcError, type Wire } from '../src/protocol.ts';
import { deliverMessage, desktopStatus, followDelivery } from '../src/desktop-delivery.ts';

it('仅投递连接无法订阅、启动或中断原对话，也不能向其他对话写入', () => {
  const thread = randomUUID(), app = new AppClient('fixture', tmpdir(), thread, false, true);
  for (const method of ['thread/resume', 'thread/unsubscribe', 'turn/start', 'turn/interrupt', 'thread/queue/start'])
    expect(() => app.request(method, { threadId: thread })).toThrow('桌面投递');
  expect(() => app.request('thread/queue/add', { threadId: randomUUID() })).toThrow('桌面投递');
});

it('空闲时按对话合并唤醒，忙碌或仅后台投递时不打开；仅转发匹配轮次的答复', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'agy-wake-'));
  const thread = randomUUID(), app = new AppClient('fixture', dir, thread, false, true);
  const open = vi.fn(async (_id: string) => {});
  let queued: Wire[] = [], turns: Wire[] = [];
  const rpc = vi.spyOn(app, 'call').mockImplementation(async (method, p = {}) => {
    if (method === 'thread/queue/list') return { data: queued };
    if (method === 'thread/turns/list') return { data: turns };
    expect(method).toBe('thread/queue/add');
    const entry = { id: randomUUID(), clientUserMessageId: p.clientUserMessageId };
    queued.push(entry);
    return { queuedSubmission: entry };
  });
  const check = (key: string, wake: 'auto' | 'none' = 'auto') => followDelivery(app, dir, thread, key, wake, open, 0);
  try {
    await deliverMessage(app, dir, thread, 'one', '检查数据');
    await deliverMessage(app, dir, thread, 'two', '检查配置');
    const clientId = queued[0].clientUserMessageId;
    turns = [{ id: 'older', status: 'inProgress', items: [] }];
    expect(await check('one')).toMatchObject({ execution: 'queued', anotherTurnRunning: true });
    turns = [];
    expect(await check('one', 'none')).toMatchObject({ execution: 'queued' });
    expect(open).not.toHaveBeenCalled();
    open.mockRejectedValueOnce(Error('没有注册链接'));
    expect(await check('one')).toMatchObject({ execution: 'queued', wake: 'failed' });
    const results = await Promise.all([check('one'), check('two')]);
    expect(results.map(r => 'wake' in r && r.wake).sort()).toEqual(['alreadyRequested','openRequested']);
    expect(open).toHaveBeenCalledTimes(2);
    expect(open).toHaveBeenCalledWith(thread);
    queued = [];
    turns = [{ status: 'completed', items: [{ type: 'agentMessage', text: '别的任务' }] }];
    expect(await check('one')).toMatchObject({ execution: 'unconfirmed' });
    turns.push({ id: 'correct', status: 'completed', items: [{ type: 'userMessage', clientId },
      { type: 'agentMessage', text: '选哪个划分？', questions: [{ title: '数据划分', options: ['A','B'] }] }] });
    expect(await desktopStatus(app, dir, thread, 'one')).toMatchObject({ execution: 'completed', turnId: 'correct',
      latestReply: '选哪个划分？', questions: [{ title: '数据划分', options: ['A','B'] }] });
    rpc.mockResolvedValueOnce({ data: [] }).mockRejectedValueOnce(new RpcError(-32600, 'list_turns is not supported yet'))
      .mockResolvedValueOnce({ thread: { id: thread, turns: [...turns].reverse() } });
    expect(await desktopStatus(app, dir, thread, 'one')).toMatchObject({ turnId: 'correct', latestReply: '选哪个划分？' });
    rpc.mockRejectedValueOnce(Error('查询失败'));
    expect(await check('one')).toMatchObject({ execution: 'unconfirmed' });
    expect(open).toHaveBeenCalledTimes(2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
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
