import path from 'node:path';
import { homedir } from 'node:os';
import { readFileSync, realpathSync } from 'node:fs';
import { z } from 'zod';
import { Bridge } from './bridge.ts';
import { AppClient, inspectProtocol, type Protocol } from './protocol.ts';
import { defaultWorkerHome, desktopHome, overlaps, parseThreadLink, readConfig, validateConfig, workspace, type Config } from './config.ts';
import { deliverMessage, deliverSteer, desktopStatus, followDelivery, type DesktopMessage, type DesktopTarget } from './desktop-delivery.ts';
import { targetStateDir } from './desktop-steering.ts';
import { codexPreference, resolveCodexBinary } from './codex-binary.ts';
import type { GlobalRoutes, Target } from './mcp.ts';

export const globalName = 'agy-codex-global';
export const globalRegistry = () => path.join(homedir(), '.gemini', 'config', 'mcp_config.json');
export const globalBase = () => path.join(homedir(), '.hybrid-research-swarm', 'global');
export const globalSettings = z.object({
  codex: z.string().min(1).transform(codexPreference),
  profiles: z.array(z.object({
    file: z.string().refine(path.isAbsolute), projectDir: z.string().refine(path.isAbsolute),
    threadId: z.string().optional(),
  }).strict()).default([]),
  allowWrite: z.boolean().default(false),
  allowAutoReview: z.boolean().default(false),
  allowDesktopDelivery: z.boolean().default(false),
  allowBackgroundSteer: z.boolean().default(false),
}).strict();
export function readGlobal(file: string) {
  return globalSettings.parse(JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')));
}
function projectPath(value: string) {
  if (!path.isAbsolute(value)) throw Error('项目目录必须是本机绝对路径');
  return realpathSync.native(path.resolve(value));
}
function projectKey(value: string) {
  return process.platform === 'win32' ? value.toLowerCase() : value;
}
type Entry = { opened: Promise<Bridge>; calls: number; closing?: Promise<void> };
export class GlobalBridge implements GlobalRoutes {
  private file: string;
  private settings: z.infer<typeof globalSettings>;
  private entries = new Map<string, Entry>();
  private protocols = new Map<string, Promise<Protocol>>();
  private stopping = false;
  private sweep: NodeJS.Timeout;
  constructor(file: string) {
    this.file = realpathSync.native(file);
    this.settings = readGlobal(this.file);
    this.sweep = setInterval(() => {
      for (const [key, entry] of this.entries)
        void this.releaseIdle(key, entry).catch((e) => console.error(String(e)));
    }, 5000);
    this.sweep.unref();
  }
  private async protocol(config: Config) {
    const bin = await resolveCodexBinary(config.codex);
    let result = this.protocols.get(bin);
    if (!result) {
      result = inspectProtocol(bin, config.codexHome, config.resumeThread);
      this.protocols.set(bin, result);
      void result.catch(() => this.protocols.delete(bin));
    }
    return result;
  }
  get allowDesktopDelivery() { return this.settings.allowDesktopDelivery; }
  private profileFor(thread: string | undefined, project: string | undefined) {
    // 只读取安装器显式登记的私有配置。工作目录内的文件不能给全局服务增加权限。
    const saved = this.settings.profiles.find(p => thread ? p.threadId === thread :
      !p.threadId && projectKey(p.projectDir) === projectKey(project!));
    const profile = saved ? readConfig(saved.file) : undefined;
    if (saved && (profile?.resumeThread !== saved.threadId || !profile?.projectDir ||
        path.relative(saved.projectDir, profile.projectDir) !== '')) throw Error('已迁移项目的配置目标有变，请核对私有配置');
    return profile;
  }
  private async threadDirectory(app: AppClient, threadId: string) {
    const { thread } = await app.call('thread/read', { threadId, includeTurns: false });
    if (thread?.id !== threadId || thread.ephemeral || typeof thread.cwd !== 'string')
      throw Error('无法确认目标 Codex 对话或其工作目录');
    return projectPath(thread.cwd);
  }
  private targetConfig(key: string, app: AppClient, cwd: string): Config {
    if ([path.join(homedir(), '.gemini'), path.join(homedir(), '.hybrid-research-swarm'),
      path.dirname(this.file), ...this.settings.profiles.map(p => path.dirname(p.file))].some(p => overlaps(p, cwd)))
      throw Error('请选择研究项目目录，桥接与 AGY 的配置目录不可作为项目');
    return validateConfig({
      codex: app.binary, codexHome: app.codexHome, resumeThread: app.resumeThread,
      stateDir: targetStateDir(this.file, key),
      projectDir: cwd, roots: [cwd], maxConcurrent: app.resumeThread ? 1 : 2,
      allowWrite: this.settings.allowWrite, allowAutoReview: this.settings.allowAutoReview,
    }, this.file);
  }
  private async withDesktop<T>(input: Pick<DesktopTarget, 'threadId' | 'expectedProject'>, run: (app: AppClient, stateDir: string, thread: string, cwd: string) => Promise<T>) {
    if (!this.allowDesktopDelivery || this.stopping) throw Error('全局桌面投递未启用或服务正在关闭');
    const thread = parseThreadLink(input.threadId);
    const profile = this.profileFor(thread, undefined);
    const app = new AppClient(profile?.codex ?? this.settings.codex, profile?.codexHome ?? desktopHome(), thread, false, true);
    try {
      const cwd = await this.threadDirectory(app, thread);
      if (input.expectedProject && path.relative(cwd, projectPath(input.expectedProject)) !== '')
        throw Error('原对话的工作目录与 expectedProject 不一致');
      const cfg = profile ?? this.targetConfig('thread:' + thread, app, cwd);
      workspace(cfg, cwd);
      return await run(app, cfg.stateDir, thread, cwd);
    } finally { await app.stop(); }
  }
  async desktopWaitTarget(threadId: string) {
    if (!this.settings.allowBackgroundSteer) throw Error('全局后台引导尚未启用');
    return this.withDesktop({ threadId }, async (_app, dir, _thread, cwd) => ({ dir, cwd }));
  }
  async sendDesktop(input: DesktopMessage) {
    if (input.replacePendingSteer && input.delivery !== 'queue') throw Error('改投须明确指定 delivery=queue');
    return this.withDesktop(input, async (app, dir, thread) => {
      if (input.delivery === 'steer') {
        // 已由本实例持有的原对话可直接使用拥有轮次的连接，无需重新接管。
        const entry = this.entries.get('thread:' + thread);
        const send = (owner: AppClient) => deliverSteer(owner, dir, thread, input, this.settings.allowBackgroundSteer);
        return entry && !entry.closing ? this.use({ threadId: thread }, b => send(b.app)) : send(app);
      }
      if (input.expectedTurnId) throw Error('expectedTurnId 仅用于 steer');
      const receipt = await deliverMessage(app, dir, thread, input.key, input.prompt, input.replacePendingSteer);
      const progress = await followDelivery(app, dir, thread, input.key, input.wake ?? 'none');
      return { ...progress, ...receipt };
    });
  }
  async desktopStatus(input: DesktopTarget) {
    return this.withDesktop(input, (app, dir, thread) => desktopStatus(app, dir, thread, input.key));
  }
  private async open(key: string, thread: string | undefined, project: string | undefined) {
    const profile = this.profileFor(thread, project);
    const home = profile?.codexHome ?? (thread ? desktopHome() : defaultWorkerHome());
    const app = new AppClient(profile?.codex ?? this.settings.codex, home, thread, profile?.allowGpu);
    let bridge: Bridge | undefined;
    try {
      const cfg = profile ?? this.targetConfig(key, app, thread ? await this.threadDirectory(app, thread) : project!);
      const protocol = await this.protocol(cfg);
      checkMethods(cfg, protocol);
      bridge = new Bridge(cfg, app, protocol);
      await bridge.start();
      return bridge;
    } catch (error) {
      if (bridge) await bridge.stop();
      else await app.stop();
      throw error;
    }
  }
  async use<T>(target: Target, fn: (bridge: Bridge) => Promise<T>): Promise<T> {
    if (!!target.threadId === !!target.projectDir) throw Error('每次调用须指定 threadId 或 projectDir，二选一');
    const thread = target.threadId ? parseThreadLink(target.threadId) : undefined;
    const project = target.projectDir ? projectPath(target.projectDir) : undefined;
    const key = thread ? 'thread:' + thread : 'project:' + projectKey(project!);
    let entry = this.entries.get(key);
    while (entry?.closing) {
      await entry.closing;
      entry = this.entries.get(key);
    }
    if (this.stopping) throw Error('全局 MCP 正在关闭');
    if (!entry) {
      entry = { opened: this.open(key, thread, project), calls: 0 };
      this.entries.set(key, entry);
    }
    entry.calls++;
    try {
      return await fn(await entry.opened);
    } finally {
      entry.calls--;
      await this.releaseIdle(key, entry);
    }
  }
  private async releaseIdle(key: string, entry: Entry) {
    let bridge: Bridge;
    try { bridge = await entry.opened; }
    catch { if (this.entries.get(key) === entry) this.entries.delete(key); return; }
    if (entry.calls || entry.closing || this.stopping || this.entries.get(key) !== entry ||
        bridge.writerHoldUntil > Date.now()) return;
    if (bridge.store.db.prepare("SELECT 1 FROM tasks WHERE state NOT IN ('completed','failed','interrupted') LIMIT 1").get() ||
        bridge.store.workers().some(w => w.goalSlot)) return;
    // AGY 可以为另一个聊天启动独立 stdio 进程。空闲即归还原生 Thread 锁。
    entry.closing = bridge.stop().finally(() => this.entries.delete(key));
    await entry.closing;
  }
  async stop() {
    this.stopping = true;
    clearInterval(this.sweep);
    await Promise.allSettled([...this.entries.values()].map(entry => entry.closing ?? entry.opened.then(b => b.stop())));
    this.entries.clear();
  }
}

export function checkMethods(c: Config, protocol: Protocol) {
  const required = [...(c.resumeThread ? ['thread/read', 'thread/turns/list'] : ['thread/start', 'thread/name/set']),
    'thread/resume', 'turn/start', 'thread/unsubscribe', 'account/read', 'model/list', 'account/rateLimits/read'];
  for (const method of required) {
    if (!protocol.methods.has(method)) throw Error('本机协议缺少 ' + method);
  }
}
