import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { AppClient, RpcError, type Protocol, type Wire } from './protocol.ts';
import { checkedPath, overlaps, message, redact, runtimeChanges, workspace, type ApprovalsReviewer, type Config, type RuntimeChanges, type WorkerSpeed } from './config.ts';
import {
  account,
  catalog,
  quota,
  reportFields,
  taskInput,
  threadParams,
  turnPermissions,
  turns,
  verifyThread,
} from './native.ts';
import { finished, Store, type Worker, type WorkerSettings, type Task } from './store.ts';

export type Assignment = { worker: string; key: string; prompt: string; timeoutSeconds?: number };
type WriterWait = { seconds: number; signal?: AbortSignal };
const quotaError =
  /usageLimitExceeded|rateLimitExceeded|sessionBudgetExceeded|usage limit|rate limit|\b429\b/i;
class Precondition extends Error {}
export class Bridge {
  writerHoldUntil = 0;
  config: Config;
  app: AppClient;
  proto: Protocol;
  store: Store;
  private loaded = new Set<string>();
  private reconfiguring = new Set<string>();
  private lifecycle = Promise.resolve();
  private pending = new Set<Promise<void>>();
  private dispatching = new Set<string>();
  private early = new Map<string, [string, Wire][]>();
  private wake = new EventEmitter();
  private timers = new Map<string, NodeJS.Timeout>();
  private attempts = new Map<string, number>();
  private retries = new Map<string, number>();
  private retryTimer?: NodeJS.Timeout;
  private recoveryPass = 0;
  private approving = new Map<string, () => void>();
  private closing = false;
  private overrides: RuntimeChanges = {};
  private gpuSwitchQueued = false;
  private gpuProblem: string | null = null;
  constructor(c: Config, app: AppClient, proto: Protocol) {
    this.config = c;
    this.app = app;
    this.proto = proto;
    this.store = new Store(c.stateDir, c.codexHome, c.resumeThread);
    const saved = this.store.db.prepare("SELECT value FROM meta WHERE key='runtimeSettings'").get();
    if (saved) this.overrides = runtimeChanges.parse(JSON.parse(String(saved.value)));
    if (!c.allowGpuControl && this.overrides.gpuEnabled !== undefined) {
      delete this.overrides.gpuEnabled;
      this.store.db.prepare("UPDATE meta SET value=? WHERE key='runtimeSettings'").run(JSON.stringify(this.overrides));
    }
    this.app.allowGpu = this.requestedGpu;
    this.wake.setMaxListeners(0);
    if (c.humanApprovalSeconds) app.approval = (name, p) => this.approve(name, p);
    app.on('notice', (name, p) => this.notice(name, p));
    app.on('offline', () => {
      this.loaded.clear();
      this.early.clear();
      this.store.db.exec(
        "UPDATE tasks SET state='uncertain' WHERE state IN ('starting','running','stopping')",
      );
      for (const settle of this.approving.values()) settle();
      this.wake.emit('change');
      this.scheduleRecovery();
      this.pump();
    });
  }
  private approve(name: string, p: Wire): Promise<'accept' | 'decline'> {
    const row = this.store.db
      .prepare(
        "SELECT t.id FROM tasks t JOIN workers w ON w.id=t.worker WHERE w.thread=? AND t.turn=? AND t.state='running'",
      )
      .get(p.threadId ?? '', p.turnId ?? '');
    if (
      !row ||
      name !== 'item/commandExecution/requestApproval' ||
      typeof p.command !== 'string' ||
      !p.command.trim() ||
      this.closing
    )
      return Promise.resolve('decline');
    const id = randomUUID(),
      task = String(row.id),
      expires = Date.now() + this.config.humanApprovalSeconds! * 1000;
    const details = redact(JSON.stringify(p));
    if (details.length > 16000 || details.includes('[已脱敏]')) return Promise.resolve('decline');
    this.store.db
      .prepare('INSERT INTO approvals(id,task,kind,details,expires) VALUES(?,?,?,?,?)')
      .run(id, task, name, details, expires);
    this.store.event(task, 'approval/pending', id);
    this.wake.emit('change');
    return new Promise((resolve) => {
      const settle = () => {
        const r = this.store.db.prepare('SELECT decision FROM approvals WHERE id=?').get(id);
        const accept =
          !this.closing &&
          Boolean(this.app.child) &&
          this.store.task(task).state === 'running' &&
          Date.now() < expires &&
          r?.decision === 'accept';
        const decision = accept ? 'accept' : 'decline';
        clearInterval(timer);
        this.approving.delete(id);
        this.store.db.prepare('UPDATE approvals SET decision=? WHERE id=?').run(decision, id);
        this.store.event(task, 'approval/' + decision, id);
        resolve(decision);
      };
      const timer = setInterval(() => {
        const row = this.store.db.prepare('SELECT decision FROM approvals WHERE id=?').get(id);
        if (row?.decision || Date.now() >= expires || this.store.task(task).state !== 'running') settle();
      }, 250);
      this.approving.set(id, settle);
    });
  }
  private scheduleRecovery() {
    if (
      this.closing ||
      this.retryTimer ||
      this.recoveryPass >= 3 ||
      !this.store.active().some((t) => t.state === 'uncertain')
    )
      return;
    this.retryTimer = setTimeout(
      () => {
        this.retryTimer = undefined;
        this.recoveryPass++;
        this.own(this.serial(() => this.reconcile()).finally(() => this.scheduleRecovery()));
      },
      1000 * 2 ** this.recoveryPass,
    );
  }
  private serial<T>(fn: () => Promise<T>) {
    const r = this.lifecycle.then(fn);
    this.lifecycle = r.then(
      () => {},
      () => {},
    );
    return r;
  }
  private own(p: Promise<void>) {
    this.pending.add(p);
    void p.catch((e) => console.error(message(e))).finally(() => this.pending.delete(p));
  }
  private pause(reason: string) {
    this.store.pause(reason);
    this.wake.emit('change');
  }
  private get requestedGpu() {
    return this.config.allowGpuControl ? this.overrides.gpuEnabled ?? this.config.allowGpu : this.config.allowGpu;
  }
  private get concurrency() { return Math.min(this.overrides.maxConcurrent ?? Infinity, this.config.maxConcurrent); }
  private get queueLimit() { return Math.min(this.overrides.maxQueue ?? Infinity, this.config.maxQueue); }
  private runtimeSettings() {
    const defaultSeconds = this.overrides.defaultTaskSeconds ?? this.config.maxTaskSeconds;
    return {
      gpuEnabled: this.app.allowGpu, requestedGpu: this.requestedGpu,
      gpuPending: this.app.allowGpu !== this.requestedGpu, gpuProblem: this.gpuProblem,
      maxConcurrent: this.concurrency, maxQueue: this.queueLimit,
      defaultTaskSeconds: defaultSeconds === undefined ? null : Math.min(defaultSeconds, this.config.maxTaskSeconds ?? Infinity),
      limits: { allowGpuControl: this.config.allowGpuControl, maxConcurrent: this.config.maxConcurrent,
        maxQueue: this.config.maxQueue, maxTaskSeconds: this.config.maxTaskSeconds ?? null },
    };
  }
  private canSwitchGpu() {
    return !this.store.active().length && !this.store.workers().some(w => w.goalSlot);
  }
  private async applyGpuIfIdle() {
    if (this.closing || this.requestedGpu === this.app.allowGpu || !this.canSwitchGpu()) return;
    try {
      await this.app.changeGpu(this.requestedGpu);
    } catch (e) {
      this.gpuProblem = message(e);
    }
  }
  projectSettings(changes?: RuntimeChanges, expectedProject?: string) {
    return this.serial(async () => {
      this.checkProject(expectedProject);
      if (!changes) return this.runtimeSettings();
      const patch = runtimeChanges.parse(changes);
      if (!Object.keys(patch).length) throw Error('请指定至少一项运行参数');
      if (patch.gpuEnabled !== undefined && !this.config.allowGpuControl)
        throw Error('此项目未授权 AGY 切换 GPU');
      if ((patch.maxConcurrent ?? 0) > this.config.maxConcurrent || (patch.maxQueue ?? 0) > this.config.maxQueue ||
          (patch.defaultTaskSeconds ?? 0) > (this.config.maxTaskSeconds ?? Infinity))
        throw Error('运行参数超过本项目授权上限，请查看 limits');
      const next = { ...this.overrides, ...patch };
      this.store.db.prepare("INSERT OR REPLACE INTO meta(key,value) VALUES('runtimeSettings',?)").run(JSON.stringify(next));
      this.overrides = next;
      this.gpuProblem = null;
      await this.applyGpuIfIdle();
      this.pump();
      return this.runtimeSettings();
    });
  }
  private checkProject(expectedProject?: string) {
    if (expectedProject && (!path.isAbsolute(expectedProject) || !this.config.projectDir ||
        path.relative(this.config.projectDir, realpathSync.native(expectedProject)) !== ''))
      throw Error('此 MCP 与当前 AGY 项目不匹配，请选择安装命令输出的项目专属服务');
  }
  async health(expectedProject?: string) {
    this.checkProject(expectedProject);
    const auth = await account(this.app);
    return {
      version: this.proto.version,
      appServerPid: this.app.child?.pid,
      codexHome: this.config.codexHome,
      auth,
      models: auth.type === 'chatgpt' ? await catalog(this.app) : [],
      roots: this.config.roots,
      projectDir: this.config.projectDir ?? null,
      defaultCwd: this.config.roots[0],
      resumeThread: this.config.resumeThread ?? null,
      capabilities: Object.fromEntries(
        [
          'thread/start',
          'thread/resume',
          'turn/steer',
          'turn/interrupt',
          'thread/goal/set',
          'thread/goal/get',
          'thread/goal/clear',
          'thread/compact/start',
          'skills/list',
          'mcpServerStatus/list',
        ].map((k) => [k, this.proto.methods.has(k)]),
      ),
      goalsEnabled: this.nativeGoals,
      allowWrite: this.config.allowWrite,
      allowAutoReview: this.config.allowAutoReview,
      allowGpu: this.app.allowGpu,
      runtime: this.runtimeSettings(),
      maxConcurrent: this.concurrency,
      maxQueue: this.queueLimit,
      maxTasks: this.config.maxTasks,
      paused: this.store.paused(),
    };
  }
  private async checkAuth() {
    if ((await account(this.app)).type !== 'chatgpt')
      throw new Precondition(
        this.config.resumeThread ? '请先在原 Codex 桌面账号中登录 ChatGPT' :
          'Worker 独立目录需要 ChatGPT 登录。请在项目目录运行 npm run login -- <bridge.json路径>',
      );
  }
  private validate(w: Pick<Worker, 'cwd' | 'mode' | 'approvalsReviewer'>) {
    if (
      workspace(this.config, w.cwd) !== w.cwd ||
      (w.mode === 'workspace-write' && !this.config.allowWrite)
    )
      throw new Precondition('工作目录或写授权已变更');
    if (w.mode !== 'workspace-write' && w.mode !== 'read-only') throw new Precondition('未知沙箱配置');
    if (w.approvalsReviewer === 'auto_review' && (!this.config.allowAutoReview || w.mode !== 'workspace-write'))
      throw new Precondition('自动审批需要项目启用 allowAutoReview，并使用已授权的 workspace-write 模式');
    if (w.approvalsReviewer !== 'auto_review' && w.approvalsReviewer !== 'user') throw new Precondition('未知审批人');
  }
  private async checkModel(model: string, effort: string, speed: WorkerSpeed | null) {
    const m = (await catalog(this.app)).find((v) => v.model === model);
    if (!m?.efforts.includes(effort)) throw Error('模型或 effort 不可用；请查看 codex_health 的模型目录');
    if (speed && !m.speeds.includes(speed)) throw Error('当前账号的该模型不支持请求的速度，请查看 codex_health.models 的 speeds');
  }
  private hasWork(w: Worker) {
    return w.goalSlot || this.store.db.prepare(
      "SELECT 1 FROM tasks WHERE worker=? AND state NOT IN ('failed','interrupted','completed') LIMIT 1",
    ).get(w.id);
  }
  private get nativeGoals() {
    return !this.config.resumeThread && this.config.allowGoals && !this.config.maxTasks && !this.config.maxTaskSeconds;
  }
  private isolation(w: Pick<Worker, 'id' | 'cwd' | 'mode'>) {
    if (
      this.store
        .workers()
        .some(
          (v) =>
            !v.closed &&
            v.id !== w.id &&
            overlaps(v.cwd, w.cwd) &&
            (v.mode === 'workspace-write' || w.mode === 'workspace-write'),
        )
    )
      throw new Precondition('工作目录重叠；请使用独立目录或 Git worktree');
  }
  create(id: string, cwd: string, model: string, effort: string, mode: string, approvalsReviewer: ApprovalsReviewer = 'user', speed: WorkerSpeed | null = null, wait?: WriterWait) {
    return this.serial(async () => {
      if (wait?.seconds && !this.config.resumeThread) throw Error('等待写入权仅用于接续指定的旧对话');
      const w = { id, cwd: workspace(this.config, cwd), model, effort, speed, mode, approvalsReviewer };
      this.validate(w);
      this.isolation(w);
      const existing = this.store.workers().find((v) => v.id === id);
      if (existing) {
        if (
          existing.cwd !== w.cwd ||
          existing.model !== model ||
          existing.effort !== effort ||
          existing.speed !== speed ||
          existing.mode !== mode ||
          existing.approvalsReviewer !== approvalsReviewer
        )
          throw Error('Worker 名称已绑定其他配置，请用 codex_worker 的 configure 改配');
        if (wait?.seconds) {
          if (existing.closed) throw Error('已关闭的 Worker 请使用 resume 接管');
          if (!this.hasWork(existing)) await this.requireIdle(existing.thread);
          await this.load(existing, wait);
          this.writerHoldUntil = Date.now() + 30_000;
        }
        return existing;
      }
      await this.checkAuth();
      await this.checkModel(model, effort, speed);
      const target = this.config.resumeThread;
      if (target) {
        if (this.store.workers().some((v) => v.thread === target))
          throw Error('指定旧对话已绑定 Worker，请沿用原 Worker 名称');
        await this.requireIdle(target);
      }
      const params = threadParams(w, this.nativeGoals);
      const r = target
        ? await this.resumeNative(target, params, wait)
        : await this.app.call('thread/start', params);
      try {
        verifyThread(this.config, w, r, target);
        // 当前版本的空 Thread 在首次命名后即可落盘，无需花费一次模型调用。
        if (!target) await this.app.call('thread/name/set', { threadId: r.thread.id, name: 'Research · ' + id });
      } catch (e) {
        await this.app.call('thread/unsubscribe', { threadId: target ?? r.thread.id });
        throw e;
      }
      this.store.db
        .prepare('INSERT INTO workers(id,thread,cwd,model,effort,speed,mode,approvalsReviewer) VALUES(?,?,?,?,?,?,?,?)')
        .run(id, r.thread.id, w.cwd, model, effort, speed, mode, approvalsReviewer);
      this.loaded.add(id);
      if (wait?.seconds) this.writerHoldUntil = Date.now() + 30_000;
      return this.store.worker(id);
    });
  }
  private async requireIdle(threadId: string) {
    const { thread } = await this.app.call('thread/read', { threadId, includeTurns: false });
    if (thread?.id !== threadId || thread.ephemeral || !['idle', 'notLoaded'].includes(thread.status?.type))
      throw new Precondition('旧对话不存在、正在运行或状态无法确认');
    // 独立 App Server 的 notLoaded 只代表本进程。再检查持久历史的末轮。
    const { data } = await this.app.call('thread/turns/list', {
      threadId, sortDirection: 'desc', limit: 1, itemsView: 'notLoaded',
    });
    if (!Array.isArray(data) || (data.length && !finished.includes(data[0].status)))
      throw new Precondition('旧对话的上一轮尚未结束或状态无法确认');
  }
  private async resumeNative(threadId: string, params: Wire, wait?: WriterWait) {
    const deadline = Date.now() + (wait?.seconds ?? 0) * 1000;
    let backoff = 500, contended = false;
    for (;;) {
      wait?.signal?.throwIfAborted();
      if (this.closing) throw new Precondition('桥接正在关闭');
      let reply: Wire;
      try {
        reply = await this.app.call('thread/resume', { ...params, threadId, excludeTurns: true });
      } catch (e) {
        if (!this.config.resumeThread || !(e instanceof RpcError) ||
            !/already has (?:an active|a live local) writer/i.test(e.message)) throw e;
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new Precondition('原对话仍由其他 Codex 连接持有写入权。请让持有方结束当前轮并释放该对话，再用同一 threadId 和 waitForWriterSeconds 接续。');
        contended = true;
        await delay(Math.min(remaining, backoff), undefined, { signal: wait?.signal });
        backoff = Math.min(4000, backoff * 2);
        continue;
      }
      try {
        wait?.signal?.throwIfAborted();
        // 等待期间旧持有方可能开始了另一轮。取得写入权后再查一次原生末轮。
        if (contended) await this.requireIdle(threadId);
        return reply;
      } catch (e) {
        await this.app.call('thread/unsubscribe', { threadId });
        throw e;
      }
    }
  }
  private async load(w: Worker, wait?: WriterWait) {
    this.validate(w);
    this.isolation(w);
    if (this.loaded.has(w.id)) return;
    const r = await this.resumeNative(w.thread, threadParams(w, this.nativeGoals), wait);
    try {
      verifyThread(this.config, w, r, w.thread);
    } catch (e) {
      // 清掉被拒绝的原生配置，下一次恢复才能按操作者选择重新加载。
      await this.app.call('thread/unsubscribe', { threadId: w.thread });
      throw e;
    }
    this.loaded.add(w.id);
  }
  private async applyWorkerSettings(w: Worker, settings: WorkerSettings) {
    const next = { ...w, ...settings };
    this.validate(next);
    if (!w.closed) {
      this.isolation(next);
      if (this.config.resumeThread) await this.requireIdle(w.thread);
      // 原生会话已加载时，须先退订才能让 resume 使用新参数。
      if (this.loaded.has(w.id)) {
        await this.app.call('thread/unsubscribe', { threadId: w.thread });
        this.loaded.delete(w.id);
      }
      await this.load(next);
    }
    try {
      this.store.tx(() => {
        this.store.db.prepare('UPDATE workers SET model=?,effort=?,speed=?,mode=?,approvalsReviewer=? WHERE id=?')
          .run(next.model, next.effort, next.speed, next.mode, next.approvalsReviewer, w.id);
        this.store.db.prepare('DELETE FROM pending_worker_settings WHERE worker=?').run(w.id);
      });
    } catch (e) {
      if (this.loaded.delete(w.id)) await this.app.call('thread/unsubscribe', { threadId: w.thread });
      throw e;
    }
    return this.store.worker(w.id);
  }
  configure(id: string, changes: Partial<WorkerSettings>, when: 'idle' | 'next-turn' = 'idle') {
    return this.serial(async () => {
      const w = this.store.worker(id);
      const pending = this.store.pendingSettings(id);
      const prior = pending ?? w;
      const next: WorkerSettings = {
        model: changes.model ?? prior.model,
        effort: changes.effort ?? prior.effort,
        speed: changes.speed ?? prior.speed,
        mode: changes.mode ?? prior.mode,
        approvalsReviewer: changes.approvalsReviewer ?? (changes.mode === 'read-only' ? 'user' : prior.approvalsReviewer),
      };
      if (!changes.model && !changes.effort && !changes.speed && !changes.mode && !changes.approvalsReviewer)
        throw Error('请指定 model、effort、speed、mode 或 approvalsReviewer');
      this.validate({ ...w, ...next });
      if (w.model === next.model && w.effort === next.effort && w.speed === next.speed && w.mode === next.mode &&
          w.approvalsReviewer === next.approvalsReviewer) {
        if (pending) this.store.db.prepare('DELETE FROM pending_worker_settings WHERE worker=?').run(id);
        return w;
      }
      if (w.goalSlot || (when === 'idle' && this.hasWork(w)))
        throw Error('有待处理任务时可用 when: next-turn；活动 Goal 须先结束');
      this.reconfiguring.add(id);
      try {
        await this.checkAuth();
        await this.checkModel(next.model, next.effort, next.speed);
        if (when === 'next-turn' && this.hasWork(w)) {
          this.isolation({ ...w, ...next });
          this.store.db.prepare('INSERT OR REPLACE INTO pending_worker_settings(worker,settings) VALUES(?,?)')
            .run(id, JSON.stringify(next));
          return { ...w, pendingSettings: next };
        }
        return await this.applyWorkerSettings(w, next);
      } finally {
        this.reconfiguring.delete(id);
        this.pump();
      }
    });
  }
  async worker(action: string, id?: string, wait?: WriterWait) {
    if (wait?.seconds && (action !== 'resume' || !this.config.resumeThread))
      throw Error('等待写入权仅用于恢复指定的旧对话');
    if (action === 'list') return this.store.workers();
    if (action === 'get') {
      const w = this.store.worker(id!);
      return {
        ...w,
        pendingSettings: this.store.pendingSettings(w.id),
        tasks: this.store.db
          .prepare('SELECT id,state,turn,created FROM tasks WHERE worker=? ORDER BY rowid DESC LIMIT 20')
          .all(w.id),
      };
    }
    return this.serial(async () => {
      const w = this.store.worker(id!);
      if (action === 'close') {
        if (this.hasWork(w))
          throw Error('先清除 Goal 并完成或中断待处理任务');
        this.store.db.prepare('UPDATE workers SET closed=1 WHERE id=?').run(w.id);
        try {
          if (this.loaded.has(w.id)) await this.app.call('thread/unsubscribe', { threadId: w.thread });
          this.loaded.delete(w.id);
          this.writerHoldUntil = 0;
        } catch (e) {
          this.store.db.prepare('UPDATE workers SET closed=? WHERE id=?').run(w.closed, w.id);
          throw e;
        }
      } else {
        await this.checkAuth();
        if (this.config.resumeThread && !this.store.active().some((t) => t.worker === w.id))
          await this.requireIdle(w.thread);
        await this.load(w, wait);
        this.store.db.prepare('UPDATE workers SET closed=0 WHERE id=?').run(w.id);
        await this.reconcile(w.id);
        if (wait?.seconds) this.writerHoldUntil = Date.now() + 30_000;
      }
      return this.store.worker(w.id);
    });
  }
  submit(items: Assignment[]) {
    const result = this.store.tx(() =>
      items.map((a) => {
        const w = this.store.worker(a.worker);
        const timeout = Math.min(a.timeoutSeconds ?? this.overrides.defaultTaskSeconds ?? Infinity, this.config.maxTaskSeconds ?? Infinity);
        const digest = createHash('sha256')
          .update(JSON.stringify([a.prompt, a.timeoutSeconds ?? null]))
          .digest('hex');
        const old = this.store.db
          .prepare('SELECT id,digest FROM tasks WHERE worker=? AND key=?')
          .get(w.id, a.key);
        if (old) {
          if (old.digest !== digest) throw Error('同一幂等键已用于其他输入');
          return String(old.id);
        }
        if (this.store.paused()) throw Error('队列已暂停：' + this.store.paused());
        if (this.reconfiguring.has(w.id)) throw Error('Worker 正在改配，请在 configure 返回后重新提交');
        if (w.closed) throw Error('Worker 已关闭');
        this.validate(w);
        if (
          this.config.maxTasks &&
          Number(this.store.db.prepare('SELECT count(*) AS n FROM tasks').get()!.n) >= this.config.maxTasks
        )
          throw Error('已达到状态库的任务预算');
        const waiting = this.store.db
          .prepare("SELECT worker FROM tasks WHERE state NOT IN ('failed','interrupted','completed')")
          .all() as { worker: string }[];
        const demand = new Set([...waiting.map((t) => t.worker), w.id]);
        const reservedIdle = this.store.workers().filter((x) => x.goalSlot && !demand.has(x.id)).length;
        const available = Math.max(0, this.concurrency - reservedIdle);
        if (waiting.length + 1 - Math.min(demand.size, available) > this.queueLimit)
          throw Error('任务队列已满');
        const id = randomUUID();
        this.store.db
          .prepare(
            'INSERT INTO tasks(id,worker,key,digest,prompt,state,created,timeout) VALUES(?,?,?,?,?,?,?,?)',
          )
          .run(
            id,
            w.id,
            a.key,
            digest,
            a.prompt,
            'queued',
            Date.now(),
            Number.isFinite(timeout) ? timeout : null,
          );
        this.store.event(id, 'queued');
        return id;
      }),
    );
    this.pump();
    return result.map((id) => this.status(id));
  }
  pump() {
    if (this.closing) return;
    if (this.requestedGpu !== this.app.allowGpu) {
      if (!this.gpuSwitchQueued && !this.gpuProblem && this.canSwitchGpu()) {
        this.gpuSwitchQueued = true;
        this.own(this.serial(() => this.applyGpuIfIdle()).finally(() => {
          this.gpuSwitchQueued = false;
          this.pump();
        }));
      }
      return;
    }
    if (this.store.paused()) return;
    const slots = new Set([
      ...this.store.active().map((t) => t.worker),
      ...this.store
        .workers()
        .filter((w) => w.goalSlot)
        .map((w) => w.id),
    ]);
    const occupied = new Set(this.store.active().map((t) => t.worker));
    for (const t of this.store.db
      .prepare("SELECT * FROM tasks WHERE state='queued' ORDER BY created,rowid")
      .all() as Task[]) {
      if (occupied.has(t.worker)) continue;
      occupied.add(t.worker); // 同一 Worker 后续任务不能越过正在退避的队首。
      if (this.reconfiguring.has(t.worker) || (!slots.has(t.worker) && slots.size >= this.concurrency)) continue;
      if ((this.retries.get(t.id) ?? 0) > Date.now()) continue;
      slots.add(t.worker);
      this.store.db
        .prepare("UPDATE tasks SET state='preparing',started=COALESCE(started,?) WHERE id=?")
        .run(Date.now(), t.id);
      this.dispatching.add(t.id);
      this.own(
        this.dispatch(t.id).finally(() => {
          this.dispatching.delete(t.id);
          this.pump();
        }),
      );
    }
  }
  private async dispatch(id: string) {
    const t = this.store.task(id);
    let sent = false;
    try {
      await this.checkAuth();
      const q = await quota(this.app);
      if (q.blocked) {
        this.pause('官方额度已达上限');
        throw new Precondition('官方额度已达上限');
      }
      if (this.config.resumeThread) await this.requireIdle(this.config.resumeThread);
      const w = await this.serial(async () => {
        const worker = this.store.worker(t.worker);
        const next = this.store.pendingSettings(worker.id);
        if (next) return this.applyWorkerSettings(worker, next);
        await this.load(worker);
        return worker;
      });
      const current = this.store.task(id);
      if (current.timeout && current.started && Date.now() - current.started >= current.timeout * 1000) {
        this.finish(id, 'interrupted', '任务执行超时');
        return;
      }
      if (this.closing || this.store.paused() || current.stopReason || current.state !== 'preparing') {
        if (current.stopReason) this.finish(id, 'interrupted', current.stopReason);
        else this.store.db.prepare("UPDATE tasks SET state='queued' WHERE id=?").run(id);
        return;
      }
      this.validate(w);
      this.store.db.prepare("UPDATE tasks SET state='starting' WHERE id=?").run(id);
      sent = true;
      const r = await this.app.call('turn/start', {
        threadId: w.thread,
        model: w.model,
        effort: w.effort,
        ...turnPermissions(w),
        input: taskInput(t.prompt, id),
        ...(this.proto.clientIds ? { clientUserMessageId: id } : {}),
      });
      if (!r.turn?.id) throw Error('缺少原生 Turn ID');
      this.bind(t, r.turn.id);
      if (this.store.task(id).stopReason && !finished.includes(this.store.task(id).state))
        await this.interrupt(id, this.store.task(id).stopReason!);
    } catch (e) {
      const error = message(e);
      const stopReason = this.store.task(id).stopReason;
      if (quotaError.test(error)) this.pause(error);
      if (sent && (!(e instanceof RpcError) || ![-32601, -32602].includes(e.code))) {
        this.uncertain(id, error);
      } else if (!sent && stopReason) {
        this.finish(id, 'interrupted', stopReason);
      } else if (!sent && this.closing) {
        this.store.db.prepare("UPDATE tasks SET state='queued' WHERE id=?").run(id);
      } else if (
        !sent &&
        !this.store.paused() &&
        !(e instanceof Precondition) &&
        (!(e instanceof RpcError) || e.code === -32001) &&
        (this.attempts.get(id) ?? 0) < 2
      ) {
        const n = (this.attempts.get(id) ?? 0) + 1;
        this.attempts.set(id, n);
        const delay = 1000 * 2 ** n;
        this.retries.set(id, Date.now() + delay);
        this.store.db.prepare("UPDATE tasks SET state='queued',problem=? WHERE id=?").run(error, id);
        this.store.event(id, 'preflight/retry', error);
        const timer = setTimeout(() => {
          this.timers.delete(id);
          this.pump();
        }, delay);
        this.timers.set(id, timer);
      } else this.finish(id, 'failed', error);
    }
  }
  private bind(t: Task, turn: string) {
    this.store.db
      .prepare("UPDATE tasks SET turn=?,state='running',problem=NULL WHERE id=?")
      .run(turn, t.id);
    this.store.event(t.id, 'turn/bound', turn);
    this.arm(t.id);
    const key = this.store.worker(t.worker).thread + '/' + turn;
    const events = this.early.get(key) ?? [];
    this.early.delete(key);
    for (const [name, p] of events) this.notice(name, p);
  }
  private arm(id: string) {
    clearTimeout(this.timers.get(id));
    this.timers.delete(id);
    const t = this.store.task(id);
    if (!t.timeout || !t.started || finished.includes(t.state)) return;
    const timer = setTimeout(
      () => {
        this.own(this.interrupt(id, '任务执行超时').then(() => {}));
      },
      Math.max(1, t.started + t.timeout * 1000 - Date.now()),
    );
    this.timers.set(id, timer);
  }
  private uncertain(id: string, why: string) {
    if (finished.includes(this.store.task(id).state)) return;
    this.store.db.prepare("UPDATE tasks SET state='uncertain',problem=? WHERE id=?").run(redact(why), id);
    this.store.event(id, 'uncertain', why);
    this.wake.emit('change');
    this.scheduleRecovery();
  }
  private finish(id: string, state: string, why: string | null = null) {
    const old = this.store.task(id);
    if (finished.includes(old.state)) return;
    clearTimeout(this.timers.get(id));
    this.timers.delete(id);
    this.attempts.delete(id);
    this.retries.delete(id);
    this.store.db
      .prepare('UPDATE tasks SET state=?,ended=?,problem=?,prompt=? WHERE id=?')
      .run(state, Date.now(), why ? redact(why) : null, '', id);
    this.store.event(id, state, why ?? '');
    this.wake.emit('change');
    queueMicrotask(() => this.pump());
  }
  private artifact(t: Task, file: string) {
    const w = this.store.worker(t.worker);
    try {
      const cwd = workspace(this.config, w.cwd),
        p = checkedPath(cwd, path.resolve(cwd, file));
      if (statSync(p).isFile())
        this.store.db.prepare('INSERT OR IGNORE INTO artifacts VALUES(?,?)').run(t.id, p);
    } catch {
      /* 文件可能已移动，保留原生事件作为依据。 */
    }
  }
  private item(t: Task, i: Wire) {
    if (i.type === 'agentMessage' && i.phase !== 'commentary' && typeof i.text === 'string') {
      this.store.db
        .prepare(
          'INSERT INTO answers(task,item,text) VALUES(?,?,?) ON CONFLICT(task,item) DO UPDATE SET text=excluded.text',
        )
        .run(t.id, i.id ?? 'legacy', redact(i.text));
      this.store.db
        .prepare(
          'UPDATE tasks SET answer=(SELECT group_concat(text,char(10)||char(10)) FROM (SELECT text FROM answers WHERE task=? ORDER BY rowid)) WHERE id=?',
        )
        .run(t.id, t.id);
      const paths = reportFields(i.text).artifacts;
      if (Array.isArray(paths)) for (const f of paths) if (typeof f === 'string') this.artifact(t, f);
    }
    if (i.type === 'fileChange' && i.status === 'completed')
      for (const f of i.changes ?? []) this.artifact(t, f.path);
  }
  private complete(t: Task, turn: Wire) {
    for (const i of turn.items ?? []) this.item(t, i);
    const err = turn.error ? redact(JSON.stringify(turn.error)) : null;
    if (err && quotaError.test(err)) this.pause(err);
    const reason = this.store.task(t.id).stopReason;
    const state = reason && turn.status === 'completed' ? 'interrupted' : turn.status;
    if (finished.includes(state)) this.finish(t.id, state, reason ?? err);
  }
  private notice(name: string, p: Wire) {
    if (name === 'account/rateLimits/updated') {
      const s = p.rateLimits;
      if (
        s &&
        (s.rateLimitReachedType ||
          s.spendControlReached ||
          [s.primary, s.secondary].some((w) => w?.usedPercent >= 100))
      )
        this.pause('官方额度通知已达上限');
      return;
    }
    if (
      ![
        'turn/started',
        'turn/completed',
        'item/completed',
        'error',
        'model/rerouted',
        'thread/tokenUsage/updated',
        'bridge/requestDenied',
        'thread/goal/updated',
        'thread/goal/cleared',
        'thread/compacted',
      ].includes(name)
    )
      return;
    const w = this.store.db.prepare('SELECT * FROM workers WHERE thread=?').get(p.threadId ?? '') as
      | Worker
      | undefined;
    if (!w) return;
    if (name === 'thread/goal/updated' || name === 'thread/goal/cleared') {
      if (this.config.resumeThread) return;
      const reserve = name.endsWith('updated') && p.goal?.status === 'active' ? 1 : 0;
      this.store.db.prepare('UPDATE workers SET goalSlot=? WHERE id=?').run(reserve, w.id);
      this.pump();
      return;
    }
    const turn = p.turnId ?? p.turn?.id;
    if (!turn) return;
    let t = this.store.db.prepare('SELECT * FROM tasks WHERE worker=? AND turn=?').get(w.id, turn) as
      | Task
      | undefined;
    if (!t) {
      const active = this.store.active().find((v) => v.worker === w.id);
      if (active && !active.turn) {
        const key = w.thread + '/' + turn,
          list = this.early.get(key) ?? [];
        list.push([name, p]);
        this.early.set(key, list);
      } else if (name === 'turn/started' && w.goalSlot && !active) {
        const id = randomUUID();
        this.store.db
          .prepare(
            "INSERT INTO tasks(id,worker,key,digest,prompt,state,created,started,turn) VALUES(?,?,?,'','','running',?,?,?)",
          )
          .run(id, w.id, 'native:' + turn, Date.now(), Date.now(), turn);
        this.store.event(id, 'goal/continuation', turn);
      }
      return;
    }
    if (name === 'thread/tokenUsage/updated') {
      this.store.db.prepare('UPDATE tasks SET usage=? WHERE id=?').run(JSON.stringify(p.tokenUsage), t.id);
      return;
    }
    if (finished.includes(t.state)) return;
    if (name === 'item/completed') {
      this.item(t, p.item);
      this.store.event(t.id, name, p.item.type);
      return;
    }
    if (name === 'error' && quotaError.test(JSON.stringify(p.error)))
      this.pause('官方限额：' + message(p.error?.message));
    if (name === 'model/rerouted')
      this.own(this.interrupt(t.id, '模型改道 ' + p.fromModel + ' → ' + p.toModel).then(() => {}));
    if (name === 'turn/completed') this.complete(t, p.turn);
    else this.store.event(t.id, name, p.request ?? p.error?.message ?? '');
  }
  async reconcile(worker?: string) {
    for (const t of this.store
      .active()
      .filter(
        (t) => t.state === 'uncertain' && (!worker || worker === t.worker) && !this.dispatching.has(t.id),
      )) {
      const w = this.store.worker(t.worker);
      try {
        await this.checkAuth();
        await this.load(w);
        let found = false;
        for await (const turn of turns(this.app, this.proto, w.thread)) {
          // 查历史期间也可能收到同一 Turn 的实时完成通知。
          if (this.store.task(t.id).state !== 'uncertain') break;
          if (
            t.turn
              ? turn.id !== t.turn
              : !turn.items?.some(
                  (i: Wire) =>
                    i.type === 'userMessage' &&
                    (i.clientId === t.id ||
                      i.content?.some((v: Wire) => v.text?.startsWith('[research-task ' + t.id + ']\n'))),
                )
          )
            continue;
          found = true;
          this.bind(t, turn.id);
          if (turn.status === 'inProgress') {
            for (const item of turn.items ?? []) this.item(t, item);
            const live = await this.app.call('thread/read', { threadId: w.thread, includeTurns: false });
            if (live.thread.status?.type !== 'active')
              this.uncertain(t.id, '原生历史显示运行中，但线程没有活动执行器');
            else if (t.stopReason) await this.interrupt(t.id, t.stopReason);
          } else this.complete(t, turn);
          break;
        }
        if (!found && this.store.task(t.id).state === 'uncertain')
          this.uncertain(t.id, '原生历史尚不能确认此提交；保留同一 Task ID');
      } catch (e) {
        this.uncertain(t.id, message(e));
      }
    }
    if (!this.store.active().some((t) => t.state === 'uncertain')) this.recoveryPass = 0;
    this.pump();
  }
  async start() {
    await this.serial(async () => {
      for (const w of this.store.workers().filter((w) => w.goalSlot && !w.closed)) {
        try {
          await this.checkAuth();
          await this.load(w);
          const r = await this.app.call('thread/goal/get', { threadId: w.thread });
          if (r.goal?.status !== 'active')
            this.store.db.prepare('UPDATE workers SET goalSlot=0 WHERE id=?').run(w.id);
        } catch (e) {
          console.error('Goal 恢复待核实：' + message(e));
        }
      }
      await this.reconcile();
    });
    this.scheduleRecovery();
    this.pump();
  }
  status(id: string) {
    const t = this.store.db
      .prepare(
        'SELECT t.id,t.worker,w.thread,t.turn,t.state,t.created,t.started,t.ended,t.problem,t.stopReason FROM tasks t JOIN workers w ON w.id=t.worker WHERE t.id=?',
      )
      .get(id) as
      | (Pick<
          Task,
          'id' | 'worker' | 'turn' | 'state' | 'created' | 'started' | 'ended' | 'problem' | 'stopReason'
        > & { thread: string })
      | undefined;
    if (!t) throw Error('未知 Task');
    return {
      id: t.id,
      worker: t.worker,
      thread: t.thread,
      turn: t.turn,
      state: t.state === 'preparing' ? 'starting' : t.state,
      created: t.created,
      started: t.started,
      ended: t.ended,
      problem: t.problem,
      stopReason: t.stopReason,
      queuePaused: this.store.paused(),
      approval:
        this.store.db
          .prepare('SELECT id,kind,expires FROM approvals WHERE task=? AND decision IS NULL AND expires>?')
          .get(id, Date.now()) ?? null,
    };
  }
  async wait(ids: string[], ms: number, signal?: AbortSignal) {
    const snapshot = () => ids.map((id) => this.status(id));
    const done = () =>
      snapshot().some((t) => finished.includes(t.state) || t.state === 'uncertain' || t.approval) ||
      Boolean(this.store.paused());
    if (!done() && ms > 0 && !signal?.aborted)
      await new Promise<void>((resolve) => {
        const end = () => {
          clearTimeout(timer);
          this.wake.off('change', onChange);
          signal?.removeEventListener('abort', end);
          resolve();
        };
        const onChange = () => {
          if (this.closing || done()) end();
        };
        const timer = setTimeout(end, Math.min(ms, 30000));
        this.wake.on('change', onChange);
        signal?.addEventListener('abort', end, { once: true });
      });
    return snapshot();
  }
  result(id: string, view: string, offset: number, limit: number) {
    const t = this.store.task(id),
      status = this.status(id);
    if (view === 'events') {
      const rows = this.store.db
        .prepare('SELECT seq,at,kind,detail FROM events WHERE task=? AND seq>? ORDER BY seq LIMIT ?')
        .all(id, offset, limit + 1);
      return { events: rows.slice(0, limit), next: rows.length > limit ? rows[limit - 1].seq : null };
    }
    if (view === 'full')
      return {
        status,
        text: t.answer.slice(offset, offset + limit),
        next: offset + limit < t.answer.length ? offset + limit : null,
        length: t.answer.length,
      };
    const artifacts = this.store.db
      .prepare('SELECT path FROM artifacts WHERE task=? ORDER BY path LIMIT ? OFFSET ?')
      .all(id, limit + 1, offset);
    if (view === 'artifacts')
      return {
        artifacts: artifacts.slice(0, limit),
        next: artifacts.length > limit ? offset + limit : null,
      };
    const latest = this.store.db
      .prepare('SELECT text FROM answers WHERE task=? ORDER BY rowid DESC LIMIT 1')
      .get(id);
    const final = String(latest?.text ?? t.answer),
      d = reportFields(final);
    const brief = (v: unknown) =>
      Array.isArray(v)
        ? v.slice(0, 8).map((x) => {
            const encoded = JSON.stringify(x);
            return encoded.length <= 300 ? x : encoded.slice(0, 300) + '…';
          })
        : [];
    return {
      status,
      summary: (d.summary ?? final).slice(0, 1200),
      evidence: brief(d.evidence),
      problems: brief(d.problems),
      artifacts: artifacts.slice(0, 8),
      length: t.answer.length,
      usage: t.usage ? JSON.parse(t.usage) : null,
    };
  }
  async interrupt(id: string, reason = '按请求中断') {
    const t = this.store.task(id);
    if (finished.includes(t.state)) return this.status(id);
    this.store.db.prepare('UPDATE tasks SET stopReason=? WHERE id=?').run(reason, id);
    if (t.state === 'queued') this.finish(id, 'interrupted', reason);
    else if (t.turn) {
      this.store.db.prepare("UPDATE tasks SET state='stopping' WHERE id=?").run(id);
      try {
        await this.app.call('turn/interrupt', {
          threadId: this.store.worker(t.worker).thread,
          turnId: t.turn,
        });
      } catch (e) {
        this.uncertain(id, message(e));
      }
    }
    return this.status(id);
  }
  async steer(id: string, text: string) {
    const t = this.store.task(id);
    if (t.state !== 'running' || !t.turn) throw Error('只有运行中的已绑定 Turn 可以追加指令');
    const r = await this.app.call('turn/steer', {
      threadId: this.store.worker(t.worker).thread,
      expectedTurnId: t.turn,
      input: [{ type: 'text', text }],
    });
    this.store.event(id, 'steered');
    return { turn: r.turnId };
  }
  async usage(resume: boolean) {
    const q = await quota(this.app);
    if (q.blocked) this.pause('官方额度已达上限');
    if (resume) {
      if (q.blocked || q.ordinaryUsageAllowed !== true) throw Error('官方未确认普通额度已恢复');
      this.store.db.exec("DELETE FROM meta WHERE key='paused'");
      this.pump();
    }
    return { ...q, paused: this.store.paused() };
  }
  goal(action: string, id: string, objective?: string, tokenBudget?: number) {
    return this.serial(async () => {
      if (this.config.resumeThread) throw Error('旧对话模式不管理原生 Goal');
      const w = this.store.worker(id),
        method = 'thread/goal/' + action;
      if (!this.proto.methods.has(method)) throw Error('本机公开协议未提供 ' + method);
      if (w.closed) throw Error('请先恢复 Worker');
      await this.checkAuth();
      await this.load(w);
      if (action === 'set') {
        if (this.requestedGpu !== this.app.allowGpu || this.store.pendingSettings(id))
          throw Error('请先完成待生效的设置再启动 Goal');
        if (!this.config.allowGoals || this.config.maxTasks || this.config.maxTaskSeconds)
          throw Error('此部署未启用原生 Goal，或配置了与自动续轮冲突的硬任务预算');
        if (this.store.paused() || (await quota(this.app)).blocked) throw Error('额度已暂停');
        const slots = new Set([
          ...this.store.active().map((t) => t.worker),
          ...this.store
            .workers()
            .filter((v) => v.goalSlot)
            .map((v) => v.id),
        ]);
        if (!slots.has(w.id) && slots.size >= this.concurrency)
          throw Error('没有可用 Goal 并发槽');
        this.store.db.prepare('UPDATE workers SET goalSlot=1 WHERE id=?').run(w.id);
      }
      try {
        const r = await this.app.call(method, {
          threadId: w.thread,
          ...(action === 'set' ? { objective, tokenBudget, origin: 'automatic' } : {}),
        });
        if (action === 'clear' || (action === 'get' && r.goal?.status !== 'active'))
          this.store.db.prepare('UPDATE workers SET goalSlot=0 WHERE id=?').run(w.id);
        this.pump();
        return r;
      } catch (e) {
        if (action === 'set' && e instanceof RpcError && !w.goalSlot)
          this.store.db.prepare('UPDATE workers SET goalSlot=0 WHERE id=?').run(w.id);
        throw e;
      }
    });
  }
  async stop() {
    this.closing = true;
    this.wake.emit('change');
    for (const settle of this.approving.values()) settle();
    for (const timer of this.timers.values()) clearTimeout(timer);
    clearTimeout(this.retryTimer);
    await this.app.stop();
    await this.lifecycle;
    await Promise.allSettled(this.pending);
    this.store.close();
  }
}
