import { expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { AppClient, RpcError, type Wire } from '../src/protocol.ts';
import { deliverMessage, deliverSteer, desktopStatus } from '../src/desktop-delivery.ts';
import { serveSteerHook, targetStateDir } from '../src/desktop-steering.ts';

it('原生优先，桌面独占时仅原轮 hook 领取；换轮、超时及并发重试都不会重复发送', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'agy-steering-'));
  const threadId = randomUUID(), turnId = randomUUID(), file = path.join(root, 'global.json');
  const dir = targetStateDir(file, 'thread:' + threadId);
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, JSON.stringify({allowDesktopDelivery:true, allowBackgroundSteer:true}));
  const app = new AppClient('fixture', root, threadId, false, true);
  const turn: Wire = { id: turnId, status: 'inProgress', items: [] };
  let result: 'accept' | 'foreign' | 'lost' = 'accept', steerCalls = 0;
  vi.spyOn(app, 'call').mockImplementation(async (method, p = {}) => {
    expect(p.threadId).toBe(threadId);
    if (method === 'thread/turns/list') return {data:[turn]};
    if (method === 'thread/read') return {thread:{id:threadId,status:{type:'notLoaded'}}};
    expect(method).toBe('turn/steer');
    expect(p.expectedTurnId).toBe(turnId);
    steerCalls++;
    if (result === 'foreign') throw new RpcError(-32600, 'thread not found');
    if (result === 'lost') throw Error('connection closed');
    return {turnId};
  });
  const send = (key: string) => deliverSteer(app, dir, threadId, {threadId,key,prompt:'把 A 改为 B',expectedTurnId:turnId}, true);
  const check = (key: string) => desktopStatus(app,dir,threadId,key);
  const event = {session_id:threadId,turn_id:turnId,hook_event_name:'PostToolUse'};
  const output = vi.fn(async (_value: object) => {});
  try {
    const [a,b] = await Promise.all([send('native'),send('native')]);
    expect([a.state,b.state]).toContain('nativeAccepted');
    expect((await send('native')).state).toBe('nativeAccepted');
    expect(steerCalls).toBe(1);
    await expect(deliverMessage(app,dir,threadId,'native','把 A 改为 B')).rejects.toThrow('steer');
    turn.status='interrupted'; result='foreign';
    expect((await send('background')).state).toBe('pendingHook');
    expect(await check('background')).toMatchObject({state:'pendingHook',execution:'unconfirmed'});
    await serveSteerHook(file,{...event,session_id:randomUUID()},output);
    await serveSteerHook(file,{...event,turn_id:randomUUID()},output);
    expect(output).not.toHaveBeenCalled();
    await Promise.all([serveSteerHook(file,event,output),serveSteerHook(file,event,output)]);
    expect(output).toHaveBeenCalledTimes(1);
    expect(output).toHaveBeenCalledWith({hookSpecificOutput:{hookEventName:'PostToolUse',additionalContext:expect.stringContaining('把 A 改为 B')}});
    expect((await send('background')).state).toBe('hookReturned');
    await send('stop');
    await serveSteerHook(file,{...event,hook_event_name:'Stop'},output);
    expect(output).toHaveBeenLastCalledWith({decision:'block',reason:expect.stringContaining('把 A 改为 B')});
    result='lost';
    expect((await send('timeout')).state).toBe('nativeUnconfirmed');
    expect((await send('timeout')).state).toBe('nativeUnconfirmed');
    await serveSteerHook(file,event,output);
    expect(output).toHaveBeenCalledTimes(2);
    turn.status='completed';
    expect((await send('late')).state).toBe('noActiveTurn');
    turn.id=randomUUID();turn.status='inProgress';
    expect((await send('late')).state).toBe('turnChanged');
    expect(steerCalls).toBe(4);
  } finally { rmSync(root, {recursive:true,force:true}); }
});

it('未确认的旧桌面接收端有领取期限，迟到的 hook 不会重复投递已手动处理的消息', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'agy-hook-receiver-'));
  const file = path.join(root, 'global.json'), profile = path.join(root, 'profile.json');
  const dir = path.join(root, 'state'), threadId = randomUUID(), turnId = randomUUID();
  mkdirSync(dir);
  writeFileSync(profile, JSON.stringify({ stateDir: dir, projectDir: root, resumeThread: threadId }));
  writeFileSync(file, JSON.stringify({ allowDesktopDelivery: true, allowBackgroundSteer: true,
    profiles: [{ threadId, file: profile, projectDir: root }] }));
  const app = new AppClient('fixture', root, threadId, false, true);
  let activeTurnId = turnId;
  vi.spyOn(app, 'call').mockImplementation(async method => {
    if (method === 'thread/turns/list') return { data: [{ id: activeTurnId, status: 'interrupted' }] };
    if (method === 'thread/read') return { thread: { id: threadId, status: { type: 'notLoaded' } } };
    throw new RpcError(-32600, 'thread not found');
  });
  const send = (key: string) => deliverSteer(app, dir, threadId, { threadId, key, prompt: key }, true);
  const check = (key: string) => desktopStatus(app, dir, threadId, key);
  const event = { session_id: threadId, turn_id: turnId, hook_event_name: 'PostToolUse' };
  const output = vi.fn(async (_value: object) => {});
  const db = new DatabaseSync(path.join(dir, 'desktop-deliveries.sqlite'));
  const age = (key: string, seconds: number) => db.prepare(
    'UPDATE desktop_steers SET created=unixepoch()-? WHERE key=?').run(seconds, key);
  try {
    expect(await send('missed')).toMatchObject({ state: 'pendingHook', receiver: 'unconfirmed', expiresAt: expect.any(String) });
    await serveSteerHook(file, { ...event, turn_id: randomUUID() }, output);
    age('missed', 120);
    expect(await check('missed')).toMatchObject({ state: 'hookNotObserved' });
    expect(await send('missed')).toMatchObject({ state: 'hookNotObserved' });
    await serveSteerHook(file, event, output);
    expect(output).not.toHaveBeenCalled();
    expect(db.prepare('SELECT state,prompt FROM desktop_steers WHERE key=?').get('missed'))
      .toMatchObject({ state: 'hookNotObserved', prompt: null });
    expect(await send('long-tool')).toMatchObject({ state: 'pendingHook', receiver: 'observedThisTurn' });
    age('long-tool', 300);
    await serveSteerHook(file, event, output);
    expect(output).toHaveBeenCalledTimes(1);
    expect(await check('long-tool')).toMatchObject({ state: 'hookReturned' });
    activeTurnId = randomUUID();
    expect(await send('first')).toMatchObject({ receiver: 'unconfirmed' });
    await send('second');
    await serveSteerHook(file, { ...event, turn_id: activeTurnId }, output);
    age('second', 300);
    expect(await check('second')).toMatchObject({ state: 'pendingHook', receiver: 'observedThisTurn' });
    age('second', 86400);
    await serveSteerHook(file, { ...event, turn_id: activeTurnId }, output);
    expect(await check('second')).toMatchObject({ state: 'expired' });
    expect(output).toHaveBeenCalledTimes(2);
  } finally { db.close(); rmSync(root, { recursive: true, force: true }); }
});
