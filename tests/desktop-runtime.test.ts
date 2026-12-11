import { expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { desktopWriterHeld, localDesktopExecution, recordDesktopPhase } from '../src/desktop-runtime.ts';
import { serveSteerHook, targetStateDir } from '../src/desktop-steering.ts';

function fixture() {
  const home = mkdtempSync(path.join(tmpdir(), 'agy-runtime-')), thread = randomUUID(), turn = randomUUID();
  const file = path.join(home, 'thread_history_1.sqlite'), db = new DatabaseSync(file);
  db.exec(`CREATE TABLE thread_turns (thread_id TEXT, turn_id TEXT, rollout_ordinal INTEGER,
    status TEXT, started_at INTEGER, completed_at INTEGER, error_json TEXT);
    CREATE TABLE thread_items (thread_id TEXT,turn_id TEXT,item_type TEXT,started_at_ms INTEGER,completed_at_ms INTEGER);`);
  db.prepare('INSERT INTO thread_turns VALUES (?,?,1,?,1000,NULL,NULL)').run(thread, turn, 'inProgress');
  const receipt = new DatabaseSync(path.join(home, 'desktop-deliveries.sqlite'));
  const check = (held: boolean | undefined = true) => localDesktopExecution(home, home, thread, turn, async () => held);
  return { home, thread, turn, db, receipt, check,
    close() { db.close(); receipt.close(); rmSync(home, {recursive:true,force:true}); } };
}

it('实时拥有者与原始轮次同时确认运行；长时间无输出不等于中断', async () => {
  const f = fixture();
  try {
    expect(await f.check()).toMatchObject({execution:'running',statusSource:'desktopHistory+writerLock'});
    expect(await f.check(false)).toMatchObject({execution:'unconfirmed',detail:expect.stringContaining('没有持有')});
    expect(await localDesktopExecution(f.home,f.home,f.thread,f.turn,async () => undefined))
      .toMatchObject({execution:'unconfirmed',detail:expect.stringContaining('无法核实')});
    f.db.prepare('INSERT INTO thread_turns VALUES (?,?,2,?,1001,NULL,NULL)').run(f.thread,randomUUID(),'inProgress');
    expect(await f.check()).toMatchObject({execution:'unconfirmed',detail:expect.stringContaining('旧轮次')});
  } finally { f.close(); }
});

it('压缩开始与结束严格绑定原轮；旧压缩记录、后续完成和中断不会报成正在压缩', async () => {
  const f = fixture();
  try {
    recordDesktopPhase(f.receipt,f.thread,randomUUID(),'PreCompact');
    expect(await f.check()).toMatchObject({execution:'running'});
    recordDesktopPhase(f.receipt,f.thread,f.turn,'PreCompact');
    expect(await f.check()).toMatchObject({execution:'compacting'});
    recordDesktopPhase(f.receipt,f.thread,f.turn,'PostToolUse');
    expect(await f.check()).toMatchObject({execution:'compacting'}); // 并行工具结束不能取消压缩状态。
    recordDesktopPhase(f.receipt,f.thread,f.turn,'PostCompact');
    expect(await f.check()).toMatchObject({execution:'running'});
    recordDesktopPhase(f.receipt,f.thread,f.turn,'PreCompact');
    f.db.prepare('INSERT INTO thread_items VALUES (?,?,?,?,?)').run(f.thread,f.turn,'contextCompaction',1,Date.now()+1);
    expect(await f.check()).toMatchObject({execution:'running'}); // PostCompact 遗失时，真实完成记录仍可纠正。
    for (const status of ['interrupted','failed','completed']) {
      f.db.prepare('UPDATE thread_turns SET status=?,completed_at=2000').run(status);
      expect(await f.check(false)).toMatchObject({execution:status,statusSource:'desktopHistory'});
    }
  } finally { f.close(); }
});

it('没有终态证据的历史 interrupted 不冒充真实中断；不读取其他轮次、未知版本或损坏的数据库', async () => {
  const f = fixture();
  try {
    f.db.exec("UPDATE thread_turns SET status='interrupted'");
    expect(await f.check()).toBeUndefined();
    f.db.exec("UPDATE thread_turns SET error_json='{}'");
    expect(await f.check()).toMatchObject({execution:'interrupted'});
    expect(await localDesktopExecution(f.home,f.home,randomUUID(),f.turn)).toBeUndefined();
    expect(await localDesktopExecution(f.home,f.home,f.thread,randomUUID())).toBeUndefined();
    expect(await localDesktopExecution(f.home,f.home,'../bad',f.turn)).toBeUndefined();
    const newer = path.join(f.home,'thread_history_2.sqlite');
    writeFileSync(newer,'');
    expect(await f.check()).toBeUndefined();
    rmSync(newer);
    f.db.exec('DROP TABLE thread_turns');
    expect(await f.check()).toBeUndefined();
  } finally { f.close(); }
});

it('压缩 hook 只记阶段，不领取引导、不输出文本，不为其他聊天创建状态文件', async () => {
  const f = fixture(), file = path.join(f.home,'global.json');
  try {
    writeFileSync(file,JSON.stringify({allowDesktopDelivery:true,allowBackgroundSteer:true,profiles:[]}));
    const dir = targetStateDir(file,'thread:'+f.thread);
    mkdirSync(dir,{recursive:true});
    const db = new DatabaseSync(path.join(dir,'desktop-deliveries.sqlite')); db.close();
    for (const event of ['PreCompact','PostCompact']) {
      await serveSteerHook(file,{session_id:f.thread,turn_id:f.turn,hook_event_name:event},async () => {throw Error('不能输出');});
      const read = new DatabaseSync(path.join(dir,'desktop-deliveries.sqlite'),{readOnly:true});
      try {
        expect(read.prepare('SELECT event FROM desktop_runtime WHERE turn=?').get(f.turn)?.event).toBe(event);
        expect(read.prepare("SELECT name FROM sqlite_master WHERE name='desktop_hook_receiver'").get()).toBeUndefined();
      } finally { read.close(); }
    }
    await serveSteerHook(file,{session_id:randomUUID(),turn_id:f.turn,hook_event_name:'PreCompact'},async () => {});
  } finally { f.close(); }
});

it.runIf(process.platform === 'win32')('Windows 的未持有锁与不存在的锁均不能证明运行', async () => {
  const f = fixture();
  try {
    expect(await desktopWriterHeld(f.home,f.thread)).toBe(false);
    mkdirSync(path.join(f.home,'thread-writer-locks'));
    writeFileSync(path.join(f.home,'thread-writer-locks',f.thread+'.lock'),'');
    expect(await desktopWriterHeld(f.home,f.thread)).toBe(false);
  } finally { f.close(); }
});
