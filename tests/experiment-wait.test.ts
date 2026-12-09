import { expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { openReceipts } from '../src/desktop-delivery.ts';
import { initSteers, reserveQueueReplacement, steerRow } from '../src/desktop-steering.ts';
import { experimentServer, waitForExperiment } from '../src/experiment-wait.ts';

it('实验运行中引导唤醒原轮，完成标记与引导同时到达时优先交付引导', async () => {
  const cwd = mkdtempSync(path.join(tmpdir(), 'agy-wait-'));
  const thread = randomUUID(), turn = randomUUID();
  const db = openReceipts(cwd);
  const abort = new AbortController();
  const client = new Client({name:'codex-test',version:'1'});
  const server = experimentServer(async id => { expect(id).toBe(thread); return {cwd,dir:cwd}; }, abort.signal);
  const [a,b] = InMemoryTransport.createLinkedPair();
  const steer = (id: string, key: string) => db.prepare(
    "INSERT INTO desktop_steers(thread,turn,key,prompt,state) VALUES (?,?,?,?,'awaitingFirstHook')").run(thread,id,key,key);
  try {
    await server.connect(b); await client.connect(a);
    initSteers(db);
    const args = {name:'wait_for_experiment',arguments:{untilFile:'done',timeoutSeconds:5}};
    expect((await client.callTool(args)).isError).toBe(true);
    const meta = { 'x-codex-turn-metadata': {thread_id:thread,turn_id:turn} };
    const wait = () => client.callTool({...args,_meta:meta});
    const pending = wait();
    steer(randomUUID(), 'other turn');
    // 其他轮次的指令先到，当前轮仍要等自己的引导。
    await new Promise(resolve => setTimeout(resolve, 50));
    steer(turn, 'stop before phase 2');
    writeFileSync(path.join(cwd,'done'),'ok');
    const result = await pending;
    expect(result.isError).toBeFalsy();
    expect(JSON.parse((result.content as {text:string}[])[0].text)).toEqual({
      reason:'steer',key:'stop before phase 2',message:'stop before phase 2'});
    expect(steerRow(db,thread,'stop before phase 2')?.state).toBe('waitClaimed');
    expect(reserveQueueReplacement(db,thread,'stop before phase 2')).toBe(false);
    expect(JSON.parse(((await wait()).content as {text:string}[])[0].text).reason).toBe('fileReady');
    expect(steerRow(db,thread,'other turn')?.state).toBe('pendingHook');
    expect((await client.callTool({...args,_meta:meta,arguments:{untilFile:'../escape'}})).isError).toBe(true);
  } finally { abort.abort(); await client.close(); await server.close(); db.close(); rmSync(cwd,{recursive:true,force:true}); }
});

it('区分自然完成、取消、超时及并行 hook 已领取；取消不消费下次引导', async () => {
  const cwd = mkdtempSync(path.join(tmpdir(),'agy-wait-exit-'));
  const db = openReceipts(cwd);
  const thread = randomUUID(), turn = randomUUID();
  const abort = new AbortController();
  const wait = (seconds: number, untilFile?: string) => waitForExperiment({cwd,dir:cwd},thread,turn,
    {timeoutSeconds:seconds,untilFile},abort.signal);
  try {
    const done = wait(5,'done');
    writeFileSync(path.join(cwd,'done'),'ok');
    expect(await done).toEqual({reason:'fileReady',file:'done'});
    const external = wait(5);
    db.prepare("INSERT INTO desktop_steers(thread,turn,key,state) VALUES (?,?,?,'hookReturned')").run(thread,turn,'elsewhere');
    expect(await external).toEqual({reason:'steerHandledElsewhere'});
    expect(await wait(1)).toEqual({reason:'timeout'});
    const cancelled = wait(5);
    abort.abort();
    await expect(cancelled).rejects.toThrow();
    db.prepare("INSERT INTO desktop_steers(thread,turn,key,state,prompt) VALUES (?,?,?,'awaitingFirstHook','later')").run(thread,turn,'later');
    await expect(wait(5)).rejects.toThrow();
    expect(steerRow(db,thread,'later')?.state).toBe('pendingHook');
  } finally { abort.abort(); db.close(); rmSync(cwd,{recursive:true,force:true}); }
});

it('等待被引导唤醒后，独立的后台进程仍能完成并写出标记', async () => {
  const cwd = mkdtempSync(path.join(tmpdir(), 'agy-background-job-'));
  const thread = randomUUID(), turn = randomUUID();
  const db = openReceipts(cwd);
  const run = spawn(process.execPath, ['-e', `
    process.once('message', () => {
      require('node:fs').writeFileSync('job-finished', 'ok');
      process.disconnect();
    });
    process.send('running');
  `], {cwd, stdio:['ignore','ignore','ignore','ipc'], windowsHide:true});
  const exited = once(run, 'exit');
  const signal = new AbortController();
  const wait = () => waitForExperiment({cwd,dir:cwd}, thread, turn, {timeoutSeconds:5,untilFile:'job-finished'}, signal.signal);
  try {
    await once(run, 'message');
    const first = wait();
    db.prepare("INSERT INTO deliveries VALUES (?,?,?,?,'queued')").run(thread,'next','digest',randomUUID());
    db.prepare("INSERT INTO desktop_steers(thread,turn,key,state,prompt) VALUES (?,?,?,'awaitingFirstHook','change')").run(thread,turn,'now');
    expect(await first).toMatchObject({reason:'steer',message:'change'});
    expect(run.exitCode).toBeNull();
    const second = wait();
    run.send('finish');
    expect(await second).toEqual({reason:'fileReady',file:'job-finished'});
    expect((await exited)[0]).toBe(0);
  } finally {
    signal.abort();
    if (run.exitCode === null && run.signalCode === null) { run.kill(); await exited; }
    db.close();
    rmSync(cwd, {recursive:true,force:true});
  }
});
