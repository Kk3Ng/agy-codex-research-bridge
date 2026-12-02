import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { mcp } from '../src/mcp.ts';
import { Bridge } from '../src/bridge.ts';
import { AppClient, RpcError, type Wire, type Protocol, childEnv } from '../src/protocol.ts';
import { type Config, redact, workerHome } from '../src/config.ts';
import { verifyThread } from '../src/native.ts';

class Fake extends AppClient {
  history = new Map<string, Wire[]>();
  settings = new Map<string, Wire>();
  calls: { name: string; p: Wire }[] = [];
  auth = 'chatgpt';
  exhausted = false;
  effortMismatch = false;
  disconnect = false;
  early = false;
  goal: Wire | null = null;
  constructor() {
    super('fake');
  }
  override async call(name: string, p: Wire = {}): Promise<Wire> {
    this.calls.push({ name, p });
    switch (name) {
      case 'account/read':
        return { account: { type: this.auth } };
      case 'account/rateLimits/read':
        return {
          ordinaryUsageAllowed: !this.exhausted,
          rateLimits: { primary: { usedPercent: this.exhausted ? 100 : 10 } },
        };
      case 'model/list':
        return { data: ['fixture', 'alternate'].map((model) => ({
          model, supportedReasoningEfforts: ['high', 'xhigh'].map((reasoningEffort) => ({ reasoningEffort })),
          serviceTiers: model === 'fixture' ? [{ id: 'priority', name: 'Fast' }] : [],
        })) };
      case 'thread/start':
      case 'thread/resume': {
        const id = p.threadId ?? randomUUID();
        if (p.threadId && !this.history.has(id)) throw new RpcError(-32602, 'missing thread');
        if (!p.threadId) this.history.set(id, []);
        const response = {
          ...p,
          thread: { id },
          sandbox: { type: p.sandbox === 'read-only' ? 'readOnly' : 'workspaceWrite' },
          reasoningEffort: this.effortMismatch ? 'low' : p.config.model_reasoning_effort,
        };
        this.settings.set(id, response);
        return response;
      }
      case 'thread/turns/list':
        return { data: this.history.get(p.threadId) ?? [] };
      case 'thread/read':
        return { thread: { status: { type: 'active' } } };
      case 'turn/start': {
        const turn = {
          id: randomUUID(),
          status: 'inProgress',
          items: [{ type: 'userMessage', clientId: p.clientUserMessageId, content: p.input }],
        };
        this.history.get(p.threadId)!.push(turn);
        if (this.disconnect) throw Error('connection lost after send');
        if (this.early) this.end(p.threadId, turn.id, 'early');
        return { turn };
      }
      case 'turn/interrupt':
        this.end(p.threadId, p.turnId, '', 'interrupted');
        return {};
      case 'turn/steer':
        return { turnId: p.expectedTurnId };
      case 'thread/unsubscribe':
        return { status: 'unsubscribed' };
      case 'thread/name/set':
        return {};
      case 'thread/goal/set':
        this.goal = { objective: p.objective, status: 'active' };
        return { goal: this.goal };
      case 'thread/goal/get':
        return { goal: this.goal };
      case 'thread/goal/clear':
        this.goal = null;
        return {};
      default:
        throw Error('unexpected ' + name);
    }
  }
  end(thread: string, turnId: string, answer: string, status = 'completed') {
    const turn = this.history.get(thread)!.find((t) => t.id === turnId)!;
    turn.items.push({ type: 'agentMessage', phase: 'final_answer', text: answer });
    turn.status = status;
    this.emit('notice', 'turn/completed', { threadId: thread, turn });
  }
  override async stop() {}
}
const proto: Protocol = {
  version: 'fixture',
  methods: new Set(['thread/turns/list', 'thread/goal/set', 'thread/goal/get', 'thread/goal/clear']),
  events: new Set(),
  clientIds: true,
};
let dir: string, cfg: Config, app: Fake, b: Bridge;
beforeEach(() => {
  dir = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'hybrid-test-')));
  for (const d of ['a', 'b', 'c', 'state']) mkdirSync(path.join(dir, d));
  cfg = {
    codex: 'codex',
    codexHome: path.join(dir, 'codex-home'),
    roots: ['a', 'b', 'c'].map((s) => path.join(dir, s)),
    stateDir: path.join(dir, 'state'),
    allowWrite: true,
    allowAutoReview: false,
    allowGpu: false,
    allowGpuControl: false,
    maxConcurrent: 2,
    maxQueue: 4,
    allowGoals: true,
  };
  app = new Fake();
  b = new Bridge(cfg, app, proto);
});
afterEach(async () => {
  await b.stop();
  rmSync(dir, { recursive: true, force: true });
});
const create = (id = 'a', mode = 'read-only') => b.create(id, path.join(dir, id), 'fixture', 'high', mode);
const submit = (worker = 'a', key = 'one', prompt = 'example', timeoutSeconds?: number) =>
  b.submit([{ worker, key, prompt, timeoutSeconds }])[0];
const running = async (id: string) => {
  await vi.waitFor(() => expect(b.status(id).state).toBe('running'));
  return b.status(id);
};
describe('调度及原生会话', () => {
  it('同名 Worker 绑定同一线程；模型清单和原生返回均须匹配', async () => {
    const a = await create();
    expect((await create()).thread).toBe(a.thread);
    expect((await create('b')).thread).not.toBe(a.thread);
    await expect(b.create('c', cfg.roots[2], 'unlisted', 'high', 'read-only')).rejects.toThrow('不可用');
    app.effortMismatch = true;
    await expect(create('c')).rejects.toThrow('回读');
  });
  it('拒绝 API key 认证和重复领取状态库', async () => {
    app.auth = 'apiKey';
    await expect(create()).rejects.toThrow('ChatGPT');
    expect(() => new Bridge(cfg, new Fake(), proto)).toThrow('已有');
    expect(app.calls.some((x) => x.name === 'turn/start')).toBe(false);
  });
  it('指定旧对话时只恢复原 ID，跨重启仍向同一对话提交，绝不新建或改名', async () => {
    const target = randomUUID();
    await b.stop();
    cfg.resumeThread = target;
    app.history.set(target, []);
    const nativeCall = app.call.bind(app);
    let idle = false;
    vi.spyOn(app, 'call').mockImplementation(async (method, params = {}) => {
      if (method === 'thread/read') return { thread: { id: params.threadId, status: { type: idle ? 'notLoaded' : 'active' } } };
      return nativeCall(method, params);
    });
    b = new Bridge(cfg, app, proto);
    await expect(create()).rejects.toThrow('状态');
    idle = true;
    app.history.get(target)!.push({ id: 'original', status: 'inProgress', items: [] });
    await expect(create()).rejects.toThrow('上一轮');
    app.history.get(target)![0].status = 'completed';
    expect((await create()).thread).toBe(target);
    await expect(b.create('other', cfg.roots[0], 'fixture', 'high', 'read-only')).rejects.toThrow('已绑定');
    await expect(b.configure('a', { effort: 'xhigh' })).resolves.toMatchObject({ thread: target, effort: 'xhigh' });
    await b.stop();
    b = new Bridge(cfg, app, proto);
    const result = await running(submit().id);
    expect(result.thread).toBe(target);
    expect(app.calls.find((c) => c.name === 'turn/start')?.p.effort).toBe('xhigh');
    expect(app.history.get(target)!.map((t) => t.id)).toEqual(['original', result.turn]);
    expect(app.calls.filter((c) => c.name === 'thread/resume').every((c) => c.p.threadId === target)).toBe(true);
    expect(app.calls.some((c) => ['thread/start', 'thread/name/set'].includes(c.name))).toBe(false);
    const secondState = path.join(dir, 'other-state');
    mkdirSync(secondState);
    expect(() => new Bridge({ ...cfg, stateDir: secondState }, app, proto)).toThrow('会话锁');
    await b.stop();
    expect(() => new Bridge({ ...cfg, resumeThread: randomUUID() }, app, proto)).toThrow('新的 stateDir');
    b = new Bridge(cfg, app, proto);
  });
  it('旧 Thread 缺失或请求指向其他会话时拒绝操作', async () => {
    cfg.resumeThread = randomUUID();
    await expect(create()).rejects.toThrow();
    expect(app.calls.some((c) => c.name === 'thread/start')).toBe(false);
    const client = new AppClient('unused', cfg.codexHome, cfg.resumeThread);
    expect(() => client.request('thread/start', {})).toThrow('旧对话模式');
    expect(() => client.request('thread/resume', { threadId: randomUUID() })).toThrow('旧对话模式');
  });
  it('只等指定对话释放原生写入权，超时或取消均不创建替代线程', async () => {
    await b.stop();
    const target = randomUUID();
    cfg.resumeThread = target;
    app.history.set(target, []);
    b = new Bridge(cfg, app, proto);
    const call = app.call.bind(app);
    let conflicts = 1, busyAfterRelease = false, resumed = false;
    vi.spyOn(app, 'call').mockImplementation(async (method, params = {}) => {
      if (method === 'thread/read') return { thread: { id: target, status: { type: busyAfterRelease && resumed ? 'active' : 'idle' } } };
      if (method === 'thread/resume') {
        expect(params.threadId).toBe(target);
        if (conflicts-- > 0) throw new RpcError(-32600, 'thread ' + target + ' already has an active writer');
        resumed = true;
      }
      return call(method, params);
    });
    const claim = (seconds: number, signal?: AbortSignal) =>
      b.create('a', cfg.roots[0], 'fixture', 'high', 'read-only', 'user', null, { seconds, signal });
    await expect(claim(0)).rejects.toThrow('仍由其他');
    conflicts = 50;
    await expect(claim(1)).rejects.toThrow('仍由其他');
    const abort = new AbortController();
    const pending = claim(5, abort.signal);
    setTimeout(() => abort.abort(), 50);
    await expect(pending).rejects.toThrow(/abort/i);
    expect(b.store.workers()).toHaveLength(0);
    conflicts = 1;
    busyAfterRelease = true;
    await expect(claim(3)).rejects.toThrow('正在运行');
    expect(b.store.workers()).toHaveLength(0);
    busyAfterRelease = false;
    conflicts = 1;
    expect(await claim(3)).toMatchObject({ thread: target });
    expect(b.writerHoldUntil).toBeGreaterThan(Date.now());
    expect(app.calls.some(c => ['turn/start', 'turn/interrupt', 'thread/start'].includes(c.name))).toBe(false);
    await b.worker('close', 'a');
    expect(b.writerHoldUntil).toBe(0);
  });
  it.runIf(process.platform === 'win32')('独立写 Worker 仅在缺少后端时继承桌面 windows.sandbox', async () => {
    vi.stubEnv('CODEX_HOME', dir);
    try {
      writeFileSync(path.join(dir, 'config.toml'), 'windows.sandbox = "unelevated"\nmodel = "desktop-only"\n');
      const client = new AppClient('fixture', cfg.codexHome);
      vi.spyOn(client, 'connect').mockResolvedValue({});
      const request = vi.spyOn(client, 'request').mockResolvedValue({});
      const params = { cwd: cfg.roots[0], sandbox: 'workspace-write', config: { model_reasoning_effort: 'xhigh' } };
      for (const method of ['thread/start','thread/resume']) {
        request.mockResolvedValueOnce({ config: {} });
        await client.call(method, params);
        expect(request).toHaveBeenLastCalledWith(method, { ...params, config: { ...params.config, 'windows.sandbox': 'unelevated' } });
      }
      request.mockResolvedValueOnce({ config: { windows: { sandbox: 'elevated' } } });
      await client.call('thread/start', params);
      expect(request).toHaveBeenLastCalledWith('thread/start', params);
      request.mockClear();
      await client.call('thread/start', { ...params, sandbox: 'read-only' });
      expect(request).toHaveBeenCalledTimes(1);
    } finally { vi.unstubAllEnvs(); }
  });
  it('完成后在原线程切换模型、强度和读写模式，关闭期间也可以更新配置', async () => {
    const w = await create();
    const first = await running(submit().id);
    await expect(b.configure('a', { effort: 'xhigh' })).rejects.toThrow('待处理任务');
    app.end(w.thread, first.turn!, 'done');
    const desired = { model: 'alternate', effort: 'xhigh', mode: 'workspace-write' };
    const mark = app.calls.length;
    expect(await b.configure('a', desired)).toMatchObject({ thread: w.thread, ...desired });
    expect(app.calls.slice(mark).filter((c) => c.name.startsWith('thread/')).map((c) => c.name))
      .toEqual(['thread/unsubscribe', 'thread/resume']);
    const next = await running(submit('a', 'round2').id);
    expect(app.calls.filter((c) => c.name === 'turn/start').at(-1)?.p).toMatchObject({
      threadId: w.thread, model: 'alternate', effort: 'xhigh', sandboxPolicy: { type: 'workspaceWrite' },
    });
    app.end(w.thread, next.turn!, 'done');
    await b.worker('close', 'a');
    expect(await b.configure('a', { mode: 'read-only' })).toMatchObject({ closed: 1, thread: w.thread });
    await b.stop();
    b = new Bridge(cfg, app, proto);
    expect(await b.worker('resume', 'a')).toMatchObject({ closed: 0, thread: w.thread, ...desired, mode: 'read-only' });
    expect(app.settings.get(w.thread)?.sandbox.type).toBe('readOnly');
    expect(app.calls.filter((c) => c.name === 'thread/start')).toHaveLength(1);
  });
  it('运行中连续预约更改并跨重启保存，下一次派发在同一线程应用全部设置', async () => {
    const w = await create();
    const first = await running(submit().id);
    await b.configure('a', { effort: 'xhigh' }, 'next-turn');
    await b.configure('a', { mode: 'workspace-write' }, 'next-turn');
    expect(await b.worker('get', 'a')).toMatchObject({ effort: 'high', mode: 'read-only',
      pendingSettings: { effort: 'xhigh', mode: 'workspace-write' } });
    expect(app.calls.some(c => c.name === 'thread/unsubscribe')).toBe(false);
    app.end(w.thread, first.turn!, 'done');
    await b.stop();
    b = new Bridge(cfg, app, proto);
    await running(submit('a', 'next').id);
    expect(app.calls.filter(c => c.name === 'turn/start').at(-1)?.p).toMatchObject({
      threadId: w.thread, effort: 'xhigh', sandboxPolicy: { type: 'workspaceWrite' } });
    expect(await b.worker('get', 'a')).toMatchObject({ pendingSettings: null, effort: 'xhigh' });
  });
  it('速度默认继承，原线程可从 Fast 预约切回 Normal，模型和思考强度独立', async () => {
    const w = await create();
    expect(w.speed).toBeNull();
    expect(app.settings.get(w.thread)).not.toHaveProperty('serviceTier');
    expect(app.settings.get(w.thread)?.config).not.toHaveProperty(['features.fast_mode']);
    await expect(b.configure('a', { model: 'alternate', speed: 'fast' })).rejects.toThrow('速度');
    expect(await b.configure('a', { speed: 'fast' })).toMatchObject({ thread: w.thread, model: w.model, effort: 'high', speed: 'fast' });
    expect(app.settings.get(w.thread)?.serviceTier).toBe('priority');
    const first = await running(submit().id);
    expect(app.calls.findLast(c => c.name === 'turn/start')?.p.serviceTier).toBe('priority');
    await b.configure('a', { speed: 'normal' }, 'next-turn');
    expect(await b.worker('get', 'a')).toMatchObject({ speed: 'fast', pendingSettings: { speed: 'normal' } });
    app.end(w.thread, first.turn!, 'ok');
    await b.stop();
    b = new Bridge(cfg, app, proto);
    await running(submit('a', 'second').id);
    expect(app.calls.findLast(c => c.name === 'turn/start')?.p).toMatchObject({ threadId: w.thread, effort: 'high', serviceTier: 'default' });
    expect(await b.worker('get', 'a')).toMatchObject({ speed: 'normal', pendingSettings: null });
  });
  it.each([['fast', 'priority'], ['normal', 'default']] as const)(
    '宿主关闭档位功能时，重启后仍在原 Thread 以 %s 派发', async (speed, tier) => {
      const w = await b.create('a', cfg.roots[0], 'fixture', 'high', 'read-only', 'user', speed);
      expect(app.settings.get(w.thread)?.config['features.fast_mode']).toBe(true);
      await b.stop();
      const restarted = new Fake();
      restarted.history = app.history;
      const call = restarted.call.bind(restarted);
      vi.spyOn(restarted, 'call').mockImplementation(async (method, params = {}) => {
        const r = await call(method, params);
        if (method === 'thread/resume' && !params.config?.['features.fast_mode']) return { ...r, serviceTier: null };
        return r;
      });
      b = new Bridge(cfg, restarted, proto);
      const task = await running(submit().id);
      expect(task.thread).toBe(w.thread);
      expect(restarted.calls.find(c => c.name === 'turn/start')?.p).toMatchObject({ threadId: w.thread, serviceTier: tier });
      restarted.end(w.thread, task.turn!, 'done');
    },
  );
  it('原生回读忽略速度时拒绝派发，旧数据库及旧预约均沿用原生速度', async () => {
    const w = await create();
    b.store.db.exec('ALTER TABLE workers DROP COLUMN speed');
    b.store.db.prepare('INSERT INTO pending_worker_settings(worker,settings) VALUES(?,?)')
      .run(w.id, JSON.stringify({ model:w.model, effort:'xhigh', mode:w.mode, approvalsReviewer:w.approvalsReviewer }));
    await b.stop();
    b = new Bridge(cfg, app, proto);
    expect(b.store.worker(w.id).speed).toBeNull();
    expect(b.store.pendingSettings(w.id)?.speed).toBeNull();
    const original = app.call.bind(app);
    vi.spyOn(app, 'call').mockImplementation(async (name, p = {}) => {
      const response = await original(name, p);
      return name === 'thread/resume' ? { ...response, serviceTier: 'default' } : response;
    });
    await expect(b.configure(w.id, { speed:'fast' })).rejects.toThrow('速度档位');
    expect(b.store.worker(w.id).speed).toBeNull();
    expect(app.calls.some(c => c.name === 'turn/start')).toBe(false);
  });
  it('GPU 在共享进程的任务结束后切换，排队任务使用新设置，并支持取消和恢复', async () => {
    cfg.allowGpuControl = true;
    const a = await create(), peer = await create('b');
    const one = await running(submit().id), two = await running(submit('b').id);
    const queued = submit('a', 'second').id;
    const change = vi.spyOn(app, 'changeGpu');
    expect(await b.projectSettings({ gpuEnabled: true })).toMatchObject({ gpuEnabled: false, gpuPending: true });
    expect(await b.projectSettings({ gpuEnabled: false })).toMatchObject({ gpuPending: false });
    await b.projectSettings({ gpuEnabled: true, maxConcurrent: 1 });
    app.end(a.thread, one.turn!, 'ok');
    expect(change).not.toHaveBeenCalled();
    expect(b.status(queued).state).toBe('queued');
    app.end(peer.thread, two.turn!, 'ok');
    await running(queued);
    expect(change).toHaveBeenCalledOnce();
    expect(await b.projectSettings()).toMatchObject({ gpuEnabled: true, gpuPending: false });
    await b.stop();
    b = new Bridge(cfg, app, proto);
    expect(await b.projectSettings()).toMatchObject({ gpuEnabled: true, maxConcurrent: 1 });
    await b.stop();
    cfg.allowGpuControl = false;
    b = new Bridge(cfg, app, proto);
    expect(await b.projectSettings()).toMatchObject({ gpuEnabled: false });
    await expect(b.projectSettings({ gpuEnabled: true })).rejects.toThrow('授权');
  });
  it('参数更新原子检查部署上限，默认时限只作用于后续提交，允许清除默认值', async () => {
    await create();
    cfg.maxTaskSeconds = 180;
    await b.projectSettings({ defaultTaskSeconds: 120, maxQueue: 2 });
    await expect(b.projectSettings({ defaultTaskSeconds: 30, maxQueue: cfg.maxQueue + 1 })).rejects.toThrow('上限');
    await expect(b.projectSettings({ maxConcurrent: cfg.maxConcurrent + 1 })).rejects.toThrow('上限');
    const first = submit().id;
    await b.projectSettings({ defaultTaskSeconds: 60 });
    const next = submit('a', 'next').id;
    expect(b.store.task(first).timeout).toBe(120);
    expect(b.store.task(next).timeout).toBe(60);
    expect(await b.projectSettings({ defaultTaskSeconds: null })).toMatchObject({ defaultTaskSeconds: 180 });
    await expect(b.projectSettings({ defaultTaskSeconds: 181 })).rejects.toThrow('上限');
  });
  it('改配核对项目授权、目录冲突和原生返回，失败后仍使用之前的设置', async () => {
    const w = await create();
    cfg.allowWrite = false;
    await expect(b.configure('a', { mode: 'workspace-write' })).rejects.toThrow('授权');
    cfg.allowWrite = true;
    await b.create('neighbor', w.cwd, w.model, w.effort, 'read-only');
    await expect(b.configure('a', { mode: 'workspace-write' })).rejects.toThrow('重叠');
    await expect(b.configure('a', { effort: 'unsupported' })).rejects.toThrow('不可用');
    app.effortMismatch = true;
    await expect(b.configure('a', { effort: 'xhigh' })).rejects.toThrow('回读');
    expect(b.store.worker('a')).toEqual(w);
    app.effortMismatch = false;
    await running(submit().id);
    expect(app.calls.filter((c) => c.name === 'turn/start').at(-1)?.p).toMatchObject({
      threadId: w.thread, model: w.model, effort: w.effort, sandboxPolicy: { type: 'readOnly' },
    });
  });
  it('同一 Worker 只在授权后启用原生自动审查，回合内冻结，切回只读同步恢复人工审批', async () => {
    const w = await create('a', 'workspace-write');
    const reviewer = { approvalsReviewer: 'auto_review' } as const;
    await expect(b.configure('a', reviewer)).rejects.toThrow('allowAutoReview');
    cfg.allowAutoReview = true;
    const changed = await b.configure('a', reviewer);
    expect(changed).toMatchObject({ thread: w.thread, ...reviewer });
    expect(app.settings.get(w.thread)).toMatchObject({ approvalPolicy: 'on-request', ...reviewer });
    const task = await running(submit().id);
    expect(app.calls.filter((c) => c.name === 'turn/start').at(-1)?.p).toMatchObject({
      threadId: w.thread, approvalPolicy: 'on-request', ...reviewer,
      sandboxPolicy: { type: 'workspaceWrite', writableRoots: [w.cwd], networkAccess: false },
    });
    await expect(b.configure('a', { approvalsReviewer: 'user' })).rejects.toThrow('待处理任务');
    app.end(w.thread, task.turn!, 'done');
    await b.stop();
    b = new Bridge(cfg, app, proto);
    expect(await b.worker('resume', 'a')).toMatchObject({ thread: w.thread, ...reviewer });
    expect(await b.configure('a', { mode: 'read-only' })).toMatchObject({ approvalsReviewer: 'user' });
    expect(app.settings.get(w.thread)).toMatchObject({ sandbox: { type: 'readOnly' }, approvalsReviewer: 'user' });
    await expect(b.configure('a', reviewer)).rejects.toThrow('workspace-write');
  });
  it('原生拒绝自动审查时不派发，旧数据库升级后沿用人工审批', async () => {
    const w = await create('a', 'workspace-write');
    await b.worker('close', 'a');
    b.store.db.exec('ALTER TABLE workers DROP COLUMN approvalsReviewer');
    await b.stop();
    cfg.allowAutoReview = true;
    b = new Bridge(cfg, app, proto);
    expect(b.store.worker('a')).toMatchObject({ thread: w.thread, approvalsReviewer: 'user' });
    await b.configure('a', { approvalsReviewer: 'auto_review' });
    const original = app.call.bind(app);
    vi.spyOn(app, 'call').mockImplementation(async (name, p = {}) => {
      const r = await original(name, p);
      return name === 'thread/resume' ? { ...r, approvalsReviewer: 'user' } : r;
    });
    await expect(b.worker('resume', 'a')).rejects.toThrow('回读');
    expect(b.store.worker('a').closed).toBe(1);
    expect(app.calls.some((c) => c.name === 'turn/start')).toBe(false);
  });
  it('写模式允许当前原生 Thread 的可视化目录，拒绝兄弟会话、上级目录、目录联接和额外授权根', async () => {
    const w = await create('a', 'workspace-write');
    const parent = path.join(cfg.codexHome, 'visualizations', '2026', '09', '11');
    const own = path.join(parent, w.thread);
    mkdirSync(own, { recursive: true });
    const check = (root: string) => verifyThread(cfg, w, {
      ...app.settings.get(w.thread), sandbox: { type: 'workspaceWrite', writableRoots: [root], networkAccess: false },
    }, w.thread);
    expect(() => check(own)).not.toThrow();
    for (const root of [path.join(parent, randomUUID()), parent, dir, cfg.codexHome])
      expect(() => check(root)).toThrow();
    const linkedDay = path.join(path.dirname(parent), '12');
    symlinkSync(parent, linkedDay, 'junction');
    expect(() => check(path.join(linkedDay, w.thread))).toThrow('联接');
  });
  it('改配尚未完成时提交不会拿到旧参数', async () => {
    await create();
    const gate = Promise.withResolvers<Wire>();
    const entered = Promise.withResolvers<void>();
    vi.spyOn(app, 'call').mockImplementationOnce(async () => { entered.resolve(); return gate.promise; });
    const change = b.configure('a', { effort: 'xhigh' });
    await entered.promise;
    try {
      expect(() => submit()).toThrow('正在改配');
    } finally {
      gate.resolve({ account: { type: 'chatgpt' } });
      await change;
    }
    expect(b.store.tasks()).toHaveLength(0);
  });
  it('派发前网络中断仅重做预检，单个任务只发送一次', async () => {
    await create();
    vi.spyOn(app, 'call').mockRejectedValueOnce(Error('ECONNRESET'));
    const a = submit();
    await vi.waitFor(() => expect(b.status(a.id).state).toBe('queued'));
    await vi.waitFor(() => expect(b.status(a.id).state).toBe('running'), { timeout: 3500 });
    expect(app.calls.filter((c) => c.name === 'turn/start')).toHaveLength(1);
  });
  it('阻止通过白名单目录内的联接指向其他目录', async () => {
    symlinkSync(cfg.roots[1], path.join(cfg.roots[0], 'linked'), 'junction');
    await expect(
      b.create('linked', path.join(cfg.roots[0], 'linked'), 'fixture', 'high', 'read-only'),
    ).rejects.toThrow('链接');
  });
  it('独立 App Server 仅继承宿主允许的环境', () => {
    vi.stubEnv('CODEX_HOME', path.join(dir, 'desktop'));
    vi.stubEnv('CODEX_SQLITE_HOME', path.join(dir, 'desktop'));
    vi.stubEnv('CODEX_WINDOWS_REGISTERED_CORE', '1');
    vi.stubEnv('PRIVATE_FIXTURE_VALUE', 'fixture');
    try {
      const env = childEnv(cfg.codexHome);
      expect([env.CODEX_HOME, env.CODEX_SQLITE_HOME]).toEqual([cfg.codexHome, cfg.codexHome]);
      expect(() => workerHome(path.join(dir, 'desktop', 'child'))).toThrow('桌面');
      expect(env.CODEX_WINDOWS_REGISTERED_CORE).toBeUndefined();
      expect(env.PRIVATE_FIXTURE_VALUE).toBeUndefined();
      expect(env.PATH).toBeTruthy();
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it('GPU 默认屏蔽，显式授权后保留宿主的设备范围和空掩码', () => {
    vi.stubEnv('CUDA_VISIBLE_DEVICES', '2');
    vi.stubEnv('HIP_VISIBLE_DEVICES', '');
    vi.stubEnv('ROCR_VISIBLE_DEVICES', '0');
    try {
      expect(childEnv()).toMatchObject({ CUDA_VISIBLE_DEVICES: '-1', HIP_VISIBLE_DEVICES: '-1' });
      expect(childEnv(cfg.codexHome, undefined, true)).toMatchObject({
        CUDA_VISIBLE_DEVICES: '2', HIP_VISIBLE_DEVICES: '', ROCR_VISIBLE_DEVICES: '0',
      });
      vi.stubEnv('CUDA_VISIBLE_DEVICES', undefined);
      expect(childEnv(cfg.codexHome, undefined, true).CUDA_VISIBLE_DEVICES).toBeUndefined();
    } finally { vi.unstubAllEnvs(); }
  });
  it('旧调度库不会在新历史目录中重发任务或更换 Thread ID', async () => {
    const a = await create();
    b.store.db.prepare("DELETE FROM meta WHERE key='codexHome'").run();
    await b.stop();
    expect(() => new Bridge(cfg, new Fake(), proto)).toThrow('新的 stateDir');
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(path.join(cfg.stateDir, 'swarm.sqlite'), { readOnly: true });
    try {
      expect(db.prepare('SELECT thread FROM workers WHERE id=?').get(a.id)?.thread).toBe(a.thread);
    } finally {
      db.close();
    }
    cfg.stateDir = path.join(dir, 'new-state');
    mkdirSync(cfg.stateDir);
    b = new Bridge(cfg, new Fake(), proto);
  });
  it('完整结果保留多个回答片段，重复通知不会重复追加', async () => {
    await create();
    const a = submit(),
      s = await running(a.id);
    const item = { id: 'part1', type: 'agentMessage', phase: 'partial_answer', text: '原始证据' };
    for (let i = 0; i < 2; i++)
      app.emit('notice', 'item/completed', { threadId: s.thread, turnId: s.turn, item });
    app.end(s.thread, s.turn!, '最终结论');
    expect((b.result(a.id, 'full', 0, 100) as Wire).text).toBe('原始证据\n\n最终结论');
  });
  it('并行分派，串行复用同一 Thread，拒绝其他 Thread 的事件', async () => {
    await create();
    await create('b');
    const one = submit(),
      two = submit('b'),
      three = submit('a', 'next');
    const s = await running(one.id);
    await running(two.id);
    expect(b.status(three.id).state).toBe('queued');
    app.emit('notice', 'turn/completed', {
      threadId: two.thread,
      turn: { id: s.turn, status: 'completed', items: [] },
    });
    expect(b.status(one.id).state).toBe('running');
    app.end(one.thread, s.turn!, 'A');
    const next = await running(three.id);
    expect(next.thread).toBe(s.thread);
    expect((b.result(one.id, 'summary', 0, 20) as Wire).summary).toBe('A');
  });
  it('批量接收回滚、重复提交复用 ID、同键不同内容报错', async () => {
    await create();
    expect(() =>
      b.submit([
        { worker: 'a', key: 'k', prompt: 'p' },
        { worker: 'z', key: 'j', prompt: 'p' },
      ]),
    ).toThrow();
    expect(b.store.tasks()).toHaveLength(0);
    const first = submit();
    expect(submit().id).toBe(first.id);
    expect(() => submit('a', 'one', 'different')).toThrow('幂等键');
  });
  it('处理回包之前已收到的完成事件', async () => {
    await create();
    app.early = true;
    const a = submit();
    await vi.waitFor(() => expect(b.status(a.id).state).toBe('completed'));
    expect(b.result(a.id, 'full', 0, 2) as Wire).toMatchObject({ text: 'ea', next: 2 });
  });
  it('等待有限且可取消，steer 和 interrupt 精确绑定 Turn', async () => {
    await create();
    const a = submit(),
      s = await running(a.id);
    expect((await b.wait([a.id], 1))[0].state).toBe('running');
    const abort = new AbortController();
    const wait = b.wait([a.id], 30000, abort.signal);
    abort.abort();
    await wait;
    await b.steer(a.id, 'more');
    expect(app.calls.at(-1)?.p.expectedTurnId).toBe(s.turn);
    const waiting = b.wait([a.id], 2000);
    await b.interrupt(a.id);
    expect((await waiting)[0].state).toBe('interrupted');
  });
  it('取消排队任务、限制单线程排队和生命周期预算', async () => {
    cfg.maxConcurrent = 1;
    cfg.maxQueue = 1;
    cfg.maxTasks = 2;
    await create();
    const a = submit();
    const queued = submit('a', 'two');
    await b.interrupt(queued.id);
    expect(b.status(queued.id).state).toBe('interrupted');
    expect(() => submit('a', 'three')).toThrow('预算');
    await running(a.id);
  });
  it('关闭后可在桥接服务重启时恢复同一已完成 Thread', async () => {
    await create();
    const a = submit();
    const s = await running(a.id);
    app.end(s.thread, s.turn!, 'done');
    await b.worker('close', 'a');
    await b.stop();
    const fresh = new Fake();
    fresh.history = app.history;
    b = new Bridge(cfg, fresh, proto);
    expect(await b.worker('resume', 'a')).toMatchObject({ thread: s.thread });
    expect(submit().id).toBe(a.id);
    expect(fresh.calls.some((c) => c.name === 'turn/start')).toBe(false);
  });
  it('发送后断线按原生 clientId 对账，无重复执行', async () => {
    await create();
    app.disconnect = true;
    const a = submit();
    await vi.waitFor(() => expect(b.status(a.id).state).toBe('uncertain'));
    await b.reconcile();
    expect(b.status(a.id).turn).toBe(app.history.get(a.thread)![0].id);
    expect(app.calls.filter((v) => v.name === 'turn/start')).toHaveLength(1);
  });
  it('无法确认的派发冻结同一 Worker，拒绝猜测最新会话', async () => {
    await create();
    app.disconnect = true;
    const a = submit();
    await vi.waitFor(() => expect(b.status(a.id).state).toBe('uncertain'));
    app.history.set(a.thread, []);
    await b.reconcile();
    const next = submit('a', 'next');
    expect(b.status(next.id).state).toBe('queued');
    expect(b.status(a.id).turn).toBeNull();
  });
  it('额度不足暂停，重新启动后仍暂停且须官方确认恢复', async () => {
    await create();
    app.exhausted = true;
    const a = submit();
    await vi.waitFor(() => expect(b.status(a.id).state).toBe('failed'));
    expect(() => submit('a', 'new')).toThrow('暂停');
    await expect(b.usage(true)).rejects.toThrow('恢复');
    app.exhausted = false;
    await b.usage(true);
    expect(submit('a', 'new').id).toBeTruthy();
  });
  it('任务超时会中断指定 Turn', async () => {
    await create();
    const a = submit('a', 'short', 'test', 1);
    await running(a.id);
    await vi.waitFor(
      () => expect(b.status(a.id)).toMatchObject({ state: 'interrupted', stopReason: '任务执行超时' }),
      { timeout: 2400 },
    );
  });
  it('运行中收到额度暂停通知会立刻唤醒已经在等待的调用', async () => {
    await create();
    const { id } = submit();
    await running(id);
    const controller = new AbortController();
    const waiting = b.wait([id], 30000, controller.signal);
    try {
      app.emit('notice', 'account/rateLimits/updated', { rateLimits: { primary: { usedPercent: 100 } } });
      await expect(Promise.race([waiting, new Promise(resolve => setTimeout(resolve, 200))]))
        .resolves.toMatchObject([{ state: 'running', queuePaused: expect.any(String) }]);
    } finally { controller.abort(); }
  });
  it('在派发预检中取消后，即使原生请求失败也保留取消状态', async () => {
    await create();
    const preflight = Promise.withResolvers<Wire>();
    vi.spyOn(app, 'call').mockImplementationOnce(() => preflight.promise);
    const { id } = submit();
    await b.interrupt(id);
    preflight.reject(Error('connection lost'));
    await vi.waitFor(() => expect(b.status(id)).toMatchObject({ state: 'interrupted', problem: '按请求中断' }));
    expect(app.calls.filter(c => c.name === 'turn/start')).toHaveLength(0);
  });
  it('中断回包丢失后自动核对原生终态，接着派发同一 Worker 的下一项', async () => {
    await create();
    const first = submit();
    const t = await running(first.id);
    const next = submit('a', 'two');
    vi.spyOn(app, 'call').mockImplementationOnce(async () => {
      app.history.get(t.thread)![0].status = 'interrupted';
      throw Error('interrupt response lost');
    });
    expect((await b.interrupt(t.id)).state).toBe('uncertain');
    await vi.waitFor(() => expect(b.status(t.id).state).toBe('interrupted'), { timeout: 2600 });
    await running(next.id);
    expect(app.calls.filter(c => c.name === 'turn/start')).toHaveLength(2);
  });
  it('对账期间收到完成通知后，旧的运行中快照不会复活任务', async () => {
    await create();
    const t = await running(submit().id);
    app.emit('offline');
    const snapshot = structuredClone(app.history.get(t.thread));
    const original = app.call.bind(app);
    vi.spyOn(app, 'call').mockImplementation(async (name, p) => {
      if (name === 'thread/turns/list') {
        app.end(t.thread, t.turn!, 'done');
        return { data: snapshot };
      }
      return original(name, p);
    });
    await b.reconcile();
    expect(b.status(t.id).state).toBe('completed');
    expect(b.result(t.id, 'full', 0, 20)).toMatchObject({ text: 'done' });
  });
  it('直接经过原生 Goal RPC，限制保留的并发槽', async () => {
    await create();
    await create('b');
    cfg.maxConcurrent = 1;
    await b.goal('set', 'a', 'bounded', 300);
    expect((await b.goal('get', 'a')).goal.objective).toBe('bounded');
    const t = submit('b');
    expect(b.status(t.id).state).toBe('queued');
    await b.goal('clear', 'a');
    await running(t.id);
  });
  it('同层秘密脱敏、只索引目录内存在的文件、按页取事件', async () => {
    await create();
    const p = path.join(cfg.roots[0], 'evidence.txt');
    writeFileSync(p, '42');
    const a = submit();
    const s = await running(a.id);
    app.end(
      s.thread,
      s.turn!,
      JSON.stringify({
        summary: 'api_key=not-public',
        artifacts: ['evidence.txt', '../../private.txt'],
        evidence: [42],
      }),
    );
    const r = b.result(a.id, 'summary', 0, 10) as Wire;
    expect(r.summary).toContain('已脱敏');
    expect(r.artifacts).toEqual([{ path: p }]);
    const page = b.result(a.id, 'events', 0, 1) as Wire;
    expect(page.next).toBeTruthy();
    const next = b.result(a.id, 'events', page.next, 1) as Wire;
    expect(next.events[0].seq).toBeGreaterThan(page.events[0].seq);
  });
  it('阻止越界工作目录和相交写目录；API 凭证不会传给子进程', async () => {
    await create('a', 'workspace-write');
    await expect(b.create('b', cfg.roots[0], 'fixture', 'high', 'read-only')).rejects.toThrow('重叠');
    await expect(b.create('b', dir, 'fixture', 'high', 'read-only')).rejects.toThrow('越界');
    vi.stubEnv('OPENAI_API_KEY', 'only-fixture');
    try {
      expect(childEnv().OPENAI_API_KEY).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
    }
    expect(redact('Authorization: Bearer 1234')).not.toContain('1234');
  });
  it('模型被改道时主动中断并向调用方报告', async () => {
    await create();
    const a = submit(),
      s = await running(a.id);
    app.emit('notice', 'model/rerouted', {
      threadId: s.thread,
      turnId: s.turn,
      fromModel: 'fixture',
      toModel: 'other',
    });
    expect(b.status(s.id)).toMatchObject({ state: 'interrupted', problem: '模型改道 fixture → other' });
  });
  it('官方 MCP SDK 协商、参数验证、结果分页和工具错误回包', async () => {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const server = mcp(b),
      client = new Client({ name: 'fixture', version: '1' });
    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      expect((await client.listTools()).tools).toHaveLength(10);
      const call = (name: string, args: Wire) => client.callTool({ name, arguments: args });
      cfg.projectDir = cfg.roots[1];
      expect((await call('codex_health', { expectedProject: cfg.roots[0] })).isError).toBe(true);
      expect(app.calls).toHaveLength(0);
      expect((await call('codex_settings', { expectedProject: cfg.roots[0], changes: { maxQueue: 1 } })).isError).toBe(true);
      expect((await b.projectSettings()).maxQueue).toBe(cfg.maxQueue);
      expect((await call('codex_settings', { changes: { gpuEnabled: true } })).isError).toBe(true);
      expect((await call('codex_settings', { changes: { maxQueue: 1, defaultTaskSeconds: 60 } })).isError).toBeFalsy();
      expect((await call('codex_settings', { changes: { roots: [] } })).isError).toBe(true);
      const health = await call('codex_health', { expectedProject: cfg.projectDir });
      expect(JSON.parse((health.content as { text: string }[])[0].text))
        .toMatchObject({ projectDir: cfg.projectDir, defaultCwd: cfg.roots[0] });
      const created = await call('codex_create_worker', {
        worker: 'a',
        model: 'fixture',
        effort: 'high',
      });
      expect(created.isError).toBeFalsy();
      expect(JSON.parse((created.content as { text: string }[])[0].text).cwd).toBe(cfg.roots[0]);
      const fast = await call('codex_worker', { action: 'configure', worker: 'a', effort: 'xhigh', speed: 'fast' });
      expect(fast.isError).toBeFalsy();
      expect(JSON.parse((fast.content as { text: string }[])[0].text)).toMatchObject({ effort: 'xhigh', speed: 'fast' });
      expect((await call('codex_worker', { action: 'configure', worker: 'a', speed: 'turbo' })).isError).toBe(true);
      expect((await call('codex_worker', { action: 'get', worker: 'a', effort: 'high' })).isError).toBe(true);
      app.early = true;
      const submitted = await call('codex_submit', {
        assignments: [{ worker: 'a', key: '1', prompt: 'research' }],
      });
      const id = JSON.parse((submitted.content as { text: string }[])[0].text)[0].id;
      await call('codex_wait', { tasks: [id], ms: 1000 });
      const result = await call('codex_result', { task: id, view: 'full', limit: 2 });
      expect(JSON.parse((result.content as { text: string }[])[0].text)).toMatchObject({
        text: 'ea',
        next: 2,
      });
      expect((await call('codex_wait', { tasks: [id], ms: 999999 })).isError).toBe(true);
      expect((await call('codex_result', { task: 'missing' })).isError).toBe(true);
    } finally {
      await client.close();
      await server.close();
    }
  });
  it('配置变更后，已撤销的写权限不会继续沿用', async () => {
    await create('a', 'workspace-write');
    cfg.allowWrite = false;
    expect(() => submit()).toThrow('授权已变更');
  });
  it('空队列容量拒绝额外并发任务', async () => {
    cfg.maxConcurrent = 1;
    cfg.maxQueue = 0;
    await create();
    await create('b');
    submit();
    expect(() => submit('b')).toThrow('已满');
  });
  it('未发送派发的重启恢复保持可执行；完成后不再自动启动任务', async () => {
    await create();
    const a = { id: randomUUID() };
    b.store.db
      .prepare(
        "INSERT INTO tasks(id,worker,key,digest,prompt,state,created) VALUES(?,'a','one','fixture','test','preparing',?)",
      )
      .run(a.id, Date.now());
    await b.stop();
    const fresh = new Fake();
    fresh.history = app.history;
    b = new Bridge(cfg, fresh, proto);
    expect(b.status(a.id).state).toBe('queued');
    fresh.early = true;
    await b.start();
    await vi.waitFor(() => expect(b.status(a.id).state).toBe('completed'));
    await b.start();
    expect(fresh.calls.filter((v) => v.name === 'turn/start')).toHaveLength(1);
  });
  it('人工命令审批处理单次拒绝，缺少预览的文件审批按拒绝处理', async () => {
    await b.stop();
    cfg.humanApprovalSeconds = 5;
    app = new Fake();
    b = new Bridge(cfg, app, proto);
    await create();
    const a = submit(),
      s = await running(a.id);
    const decision = app.approval!('item/commandExecution/requestApproval', {
      threadId: s.thread,
      turnId: s.turn,
      command: 'echo test',
      cwd: cfg.roots[0],
    });
    expect(b.status(a.id).approval).toBeTruthy();
    const row = b.status(a.id).approval!;
    b.store.db.prepare("UPDATE approvals SET decision='decline' WHERE id=?").run(row.id);
    expect(await decision).toBe('decline');
    expect(
      await app.approval!('item/fileChange/requestApproval', { threadId: s.thread, turnId: s.turn }),
    ).toBe('decline');
  });
});
