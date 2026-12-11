import { expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { AppClient, RpcError, type Wire } from '../src/protocol.ts';
import { deliverMessage, desktopStatus, followDelivery } from '../src/desktop-delivery.ts';
import * as runtime from '../src/desktop-runtime.ts';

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
    turns.unshift({id:'new-running',status:'inProgress',items:[]});
    expect(await desktopStatus(app,dir,thread,'one')).toMatchObject({execution:'completed',turnId:'correct',
      currentTurn:{turnId:'new-running',execution:'running'}});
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

it.each([
  { name: '桌面持有的当前轮', owner: 'notLoaded', status: 'interrupted', end: null, expected: 'unconfirmed' },
  { name: '压缩上下文期间的独立快照', owner: 'notLoaded', status: 'interrupted', end: null, compact: true, expected: 'unconfirmed' },
  { name: '实时状态更新快于历史', owner: 'active', status: 'interrupted', end: null, expected: 'unconfirmed' },
  { name: '旧页中未确认结束的轮次', owner: 'notLoaded', status: 'interrupted', end: null, older: true, expected: 'unconfirmed' },
  { name: '状态补查失败', owner: 'error', status: 'interrupted', end: null, expected: 'unconfirmed' },
  { name: '已记录结束时间的中断', owner: 'notLoaded', status: 'interrupted', end: 1800000000, expected: 'interrupted' },
  { name: '带明确错误的中断', owner: 'notLoaded', status: 'interrupted', end: null, error: { message: 'aborted' }, expected: 'interrupted' },
  { name: '当前连接确认空闲', owner: 'idle', status: 'interrupted', end: null, expected: 'interrupted' },
  { name: '正在压缩的运行轮次', owner: 'active', status: 'inProgress', end: null, compact: true, expected: 'running' },
  { name: '包含压缩历史的完成轮次', owner: 'notLoaded', status: 'completed', end: 1800000000, compact: true, expected: 'completed' },
])('$name 的投递状态', async scenario => {
  const dir = mkdtempSync(path.join(tmpdir(), 'agy-status-'));
  const thread = randomUUID(), turnId = randomUUID(), app = new AppClient('fixture', dir, thread, false, true);
  let clientId: string;
  const rpc = vi.spyOn(app, 'call').mockImplementation(async (method, p = {}) => {
    if (method === 'thread/queue/add') {
      clientId = p.clientUserMessageId;
      return { queuedSubmission: { id: randomUUID(), clientUserMessageId: clientId } };
    }
    if (method === 'thread/queue/list') return { data: [] };
    if (method === 'thread/read') {
      if (scenario.owner === 'error') throw Error('connection lost');
      return { thread: { id: thread, status: { type: scenario.owner } } };
    }
    expect(method).toBe('thread/turns/list');
    const turn = { id: turnId, status: scenario.status, completedAt: scenario.end, error: scenario.error,
      items: [{type:'userMessage',clientId}, {type:'agentMessage',text:'已收到任务'},
        ...(scenario.compact ? [{type:'contextCompaction',id:'compact'}] : [])] };
    return { data: [...(scenario.older ? [{id:randomUUID(),status:'inProgress',items:[]}] : []), turn] };
  });
  try {
    await deliverMessage(app, dir, thread, 'check', 'test');
    const result = await desktopStatus(app, dir, thread, 'check');
    expect(result).toMatchObject({ execution: scenario.expected, turnId, latestReply: '已收到任务' });
    if (scenario.expected === 'unconfirmed') expect(result).toHaveProperty('detail', expect.stringContaining('尚未确认'));
    expect(rpc.mock.calls.every(([method]) => ['thread/queue/add','thread/queue/list','thread/turns/list','thread/read'].includes(method))).toBe(true);
  } finally { rmSync(dir, {recursive:true,force:true}); }
});

it('排队消息遇到原轮状态不明时保留队列，确认空闲后才请求打开', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'agy-wake-state-'));
  const thread = randomUUID(), app = new AppClient('fixture', dir, thread, false, true);
  const open = vi.fn(async () => {});
  let entry: Wire, completedAt: number | null = null;
  vi.spyOn(app, 'call').mockImplementation(async (method, p = {}) => {
    if (method === 'thread/queue/add') {
      entry = {id:randomUUID(),clientUserMessageId:p.clientUserMessageId};
      return {queuedSubmission:entry};
    }
    if (method === 'thread/queue/list') return {data:[entry]};
    if (method === 'thread/turns/list') return {data:[{id:randomUUID(),status:'interrupted',completedAt,items:[]}]};
    expect(method).toBe('thread/read');
    return {thread:{id:thread,status:{type:'notLoaded'}}};
  });
  try {
    await deliverMessage(app,dir,thread,'queued','next');
    expect(await followDelivery(app,dir,thread,'queued','auto',open,0))
      .toMatchObject({execution:'queued',anotherTurnRunning:null});
    expect(open).not.toHaveBeenCalled();
    completedAt = 1800000000;
    expect(await followDelivery(app,dir,thread,'queued','auto',open,0))
      .toMatchObject({execution:'queued',anotherTurnRunning:false,wake:'openRequested'});
    expect(open).toHaveBeenCalledTimes(1);
  } finally { rmSync(dir,{recursive:true,force:true}); }
});

it('桌面原始状态纠正独立连接的 interrupted，压缩期间不唤醒或误判空闲', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'agy-local-status-'));
  const thread = randomUUID(), turnId = randomUUID(), app = new AppClient('fixture',dir,thread,false,true);
  const open = vi.fn(async () => {});
  let entry: Wire, queued = true;
  vi.spyOn(app,'call').mockImplementation(async (method,p = {}) => {
    if (method === 'thread/queue/add') {
      entry = {id:randomUUID(),clientUserMessageId:p.clientUserMessageId};
      return {queuedSubmission:entry};
    }
    if (method === 'thread/queue/list') return {data:queued ? [entry] : []};
    expect(method).toBe('thread/turns/list');
    return {data:[{id:turnId,status:'interrupted',completedAt:null,items:[{type:'userMessage',clientId:entry.clientUserMessageId}]}]};
  });
  const native = vi.spyOn(runtime,'localDesktopExecution').mockResolvedValue({execution:'compacting',statusSource:'desktopHistory+writerLock'});
  try {
    await deliverMessage(app,dir,thread,'phase','test');
    expect(await followDelivery(app,dir,thread,'phase','auto',open,0)).toMatchObject({execution:'queued',anotherTurnRunning:true,
      currentTurn:{turnId,execution:'compacting'}});
    expect(open).not.toHaveBeenCalled();
    queued = false;
    expect(await desktopStatus(app,dir,thread,'phase')).toMatchObject({execution:'compacting',turnId});
    native.mockResolvedValue({execution:'running'});
    expect(await desktopStatus(app,dir,thread,'phase')).toMatchObject({execution:'running',turnId});
    native.mockResolvedValue({execution:'interrupted'});
    expect(await desktopStatus(app,dir,thread,'phase')).toMatchObject({execution:'interrupted',turnId});
  } finally { native.mockRestore(); rmSync(dir,{recursive:true,force:true}); }
});
