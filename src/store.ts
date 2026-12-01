import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { redact, type ApprovalsReviewer, type WorkerSpeed } from './config.ts';

export type Worker = {
  id: string;
  thread: string;
  cwd: string;
  model: string;
  effort: string;
  speed: WorkerSpeed | null;
  mode: string;
  approvalsReviewer: ApprovalsReviewer;
  closed: number;
  goalSlot: number;
};
export type Task = {
  id: string;
  worker: string;
  key: string;
  digest: string;
  prompt: string;
  state: string;
  turn: string | null;
  created: number;
  started: number | null;
  ended: number | null;
  timeout: number | null;
  answer: string;
  problem: string | null;
  usage: string | null;
  stopReason: string | null;
};
export type WorkerSettings = Pick<Worker, 'model' | 'effort' | 'speed' | 'mode' | 'approvalsReviewer'>;
export const finished = ['completed', 'interrupted', 'failed'];
export class Store {
  db: DatabaseSync;
  private lock: DatabaseSync;
  private threadLock?: DatabaseSync;
  constructor(dir: string, codexHome: string, resumeThread?: string) {
    this.lock = new DatabaseSync(path.join(dir, 'owner.sqlite'));
    try {
      this.lock.exec('BEGIN EXCLUSIVE');
    } catch {
      this.lock.close();
      throw Error('该状态目录已有桥接实例');
    }
    if (resumeThread) {
      // 同一用户的不同 AGY 项目也可能选中同一条旧对话，SQLite 锁随进程退出释放。
      const key = createHash('sha256').update(JSON.stringify([codexHome, resumeThread])).digest('hex');
      try {
        this.threadLock = new DatabaseSync(path.join(tmpdir(), 'agy-codex-' + key + '.sqlite'));
        this.threadLock.exec('BEGIN EXCLUSIVE');
      } catch {
        this.threadLock?.close();
        this.lock.close();
        throw Error('旧对话已由其他桥接实例接管，或无法取得会话锁');
      }
    }
    this.db = new DatabaseSync(path.join(dir, 'swarm.sqlite'));
    this.db.exec(
      'PRAGMA busy_timeout=3000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;',
    );
    this.db.exec(
      [
        'CREATE TABLE IF NOT EXISTS workers(id TEXT PRIMARY KEY,thread TEXT UNIQUE NOT NULL,cwd TEXT NOT NULL,model TEXT NOT NULL,effort TEXT NOT NULL,mode TEXT NOT NULL,closed INTEGER DEFAULT 0,goalSlot INTEGER DEFAULT 0)',
        "CREATE TABLE IF NOT EXISTS tasks(id TEXT PRIMARY KEY,worker TEXT NOT NULL REFERENCES workers(id),key TEXT NOT NULL,digest TEXT NOT NULL,prompt TEXT NOT NULL,state TEXT NOT NULL,turn TEXT,created INTEGER NOT NULL,started INTEGER,ended INTEGER,timeout INTEGER,answer TEXT NOT NULL DEFAULT '',problem TEXT,usage TEXT,stopReason TEXT, UNIQUE(worker,key), UNIQUE(worker,turn))",
        "CREATE UNIQUE INDEX IF NOT EXISTS one_dispatch ON tasks(worker) WHERE state IN ('preparing','starting','running','stopping','uncertain')",
        'CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY,task TEXT NOT NULL REFERENCES tasks(id),at INTEGER NOT NULL,kind TEXT NOT NULL,detail TEXT NOT NULL)',
        'CREATE INDEX IF NOT EXISTS task_events ON events(task,seq)',
        'CREATE TABLE IF NOT EXISTS artifacts(task TEXT NOT NULL REFERENCES tasks(id),path TEXT NOT NULL,PRIMARY KEY(task,path))',
        'CREATE TABLE IF NOT EXISTS answers(task TEXT NOT NULL REFERENCES tasks(id),item TEXT NOT NULL,text TEXT NOT NULL,PRIMARY KEY(task,item))',
        'CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY,value TEXT NOT NULL)',
        'CREATE TABLE IF NOT EXISTS pending_worker_settings(worker TEXT PRIMARY KEY REFERENCES workers(id), settings TEXT NOT NULL)',
        'CREATE TABLE IF NOT EXISTS approvals(id TEXT PRIMARY KEY,task TEXT NOT NULL REFERENCES tasks(id),kind TEXT NOT NULL,details TEXT NOT NULL,expires INTEGER NOT NULL,decision TEXT)',
      ].join(';'),
    );
    const bound = this.db.prepare("SELECT value FROM meta WHERE key='codexHome'").get()?.value;
    const oldTarget = this.db.prepare("SELECT value FROM meta WHERE key='resumeThread'").get()?.value;
    if (
      this.db.prepare('SELECT 1 FROM workers LIMIT 1').get() &&
      (typeof bound !== 'string' || path.relative(bound, codexHome) !== '' ||
       (oldTarget ?? '') !== (resumeThread ?? '') ||
       (resumeThread && this.db.prepare('SELECT 1 FROM workers WHERE thread<>? LIMIT 1').get(resumeThread)))
    ) {
      this.close();
      throw Error(
        '此调度库包含其他 Codex 目录的 Worker。请为新 Worker 配置新的 stateDir，原库及历史仍保留。',
      );
    }
    this.db.prepare("INSERT OR REPLACE INTO meta(key,value) VALUES('codexHome',?)").run(codexHome);
    const columns = this.db.prepare('PRAGMA table_info(workers)').all().map(column => column.name);
    if (!columns.includes('approvalsReviewer')) {
      this.db.exec("ALTER TABLE workers ADD COLUMN approvalsReviewer TEXT NOT NULL DEFAULT 'user' CHECK (approvalsReviewer IN ('user','auto_review'))");
    }
    if (!columns.includes('speed'))
      this.db.exec("ALTER TABLE workers ADD COLUMN speed TEXT CHECK (speed IN ('normal','fast'))");
    this.db.prepare("INSERT OR REPLACE INTO meta(key,value) VALUES('resumeThread',?)").run(resumeThread ?? '');
    this.db.exec("UPDATE tasks SET state='uncertain' WHERE state IN ('starting','running','stopping')");
    this.db.exec("UPDATE tasks SET state='queued' WHERE state='preparing'");
    this.db.exec("UPDATE approvals SET decision='decline' WHERE decision IS NULL");
  }
  tx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }
  workers() {
    return this.db.prepare('SELECT * FROM workers ORDER BY rowid').all() as Worker[];
  }
  worker(id: string) {
    const w = this.db.prepare('SELECT * FROM workers WHERE id=?').get(id) as Worker | undefined;
    if (!w) throw Error('未知 Worker');
    return w;
  }
  pendingSettings(id: string): WorkerSettings | null {
    const row = this.db.prepare('SELECT settings FROM pending_worker_settings WHERE worker=?').get(id);
    return row ? { speed: null, ...JSON.parse(String(row.settings)) } : null;
  }
  task(id: string) {
    const t = this.db.prepare('SELECT * FROM tasks WHERE id=?').get(id) as Task | undefined;
    if (!t) throw Error('未知 Task');
    return t;
  }
  tasks() {
    return this.db.prepare('SELECT * FROM tasks ORDER BY created,rowid').all() as Task[];
  }
  active() {
    return this.db
      .prepare(
        "SELECT * FROM tasks WHERE state IN ('preparing','starting','running','stopping','uncertain') ORDER BY created,rowid",
      )
      .all() as Task[];
  }
  event(id: string, kind: string, detail: string = '') {
    this.db
      .prepare('INSERT INTO events(task,at,kind,detail) VALUES(?,?,?,?)')
      .run(id, Date.now(), kind, redact(detail).slice(0, 800));
  }
  pause(reason: string) {
    this.db.prepare("INSERT OR REPLACE INTO meta VALUES('paused',?)").run(redact(reason));
  }
  paused() {
    return this.db.prepare("SELECT value FROM meta WHERE key='paused'").get()?.value ?? null;
  }
  close() {
    this.db.close();
    this.lock.close();
    this.threadLock?.close();
  }
}
