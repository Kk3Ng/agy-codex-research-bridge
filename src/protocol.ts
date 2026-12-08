import { spawn, execFile, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';
import { defaultWorkerHome, desktopWindowsSandbox, prepareWorkerHome, redact } from './config.ts';
import { codexPreference, resolveCodexBinary } from './codex-binary.ts';

// 字段随本机协议版本演进。只在消费字段的边界提取所需信息。
export type Wire = Record<string, any>;
const execute = promisify(execFile);
export class RpcError extends Error {
  code: number;
  constructor(code: number, message: string) {
    super(redact(message));
    this.code = code;
  }
}
export function childEnv(codexHome = defaultWorkerHome(), resumeThread?: string, allowGpu = false) {
  // 与独立 MCP 宿主一致。桌面进程的临时会话、包身份和模型密钥不属于新进程。
  const env = getDefaultEnvironment();
  for (const key of [
    'CODEX_SANDBOX_NETWORK_DISABLED',
    'TMP',
    'TMPDIR',
    'COMSPEC',
    'PATHEXT',
    'WINDIR',
    'ProgramData',
    'ProgramFiles(x86)',
    'LANG',
    'LC_ALL',
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'NO_PROXY',
    'SSL_CERT_FILE',
    'CUDA_VISIBLE_DEVICES',
    'HIP_VISIBLE_DEVICES',
    'ROCR_VISIBLE_DEVICES',
    'GPU_DEVICE_ORDINAL',
    'NVIDIA_VISIBLE_DEVICES',
  ]) {
    const value = process.env[key];
    if (value !== undefined && !value.startsWith('()')) env[key] = value;
  }
  env.PATH = [path.dirname(process.execPath), env.PATH ?? ''].join(path.delimiter);
  env.CODEX_HOME = codexHome;
  if (!resumeThread) env.CODEX_SQLITE_HOME = codexHome;
  else if (process.env.CODEX_SQLITE_HOME) env.CODEX_SQLITE_HOME = process.env.CODEX_SQLITE_HOME;
  if (!allowGpu) {
    env.CUDA_VISIBLE_DEVICES = '-1';
    env.HIP_VISIBLE_DEVICES = '-1';
  }
  return env;
}
export async function inspectProtocol(bin: string, codexHome = defaultWorkerHome(), resumeThread?: string) {
  bin = await resolveCodexBinary(bin);
  const home = prepareWorkerHome(codexHome, resumeThread);
  const dir = await mkdtemp(path.join(tmpdir(), 'hybrid-codex-schema-'));
  const opts = { windowsHide: true, timeout: 30000, env: childEnv(home, resumeThread) };
  try {
    const version = (await execute(bin, ['--version'], opts)).stdout.trim();
    await execute(bin, ['app-server', 'generate-json-schema', '--out', dir], opts);
    const read = async (name: string) => JSON.parse(await readFile(path.join(dir, name + '.json'), 'utf8'));
    const names = (s: Wire) => new Set<string>(s.oneOf.map((x: Wire) => x.properties.method.enum[0]));
    const methods = names(await read('ClientRequest'));
    const events = names(await read('ServerNotification'));
    const clientIds = 'clientUserMessageId' in (await read('v2/TurnStartParams')).properties;
    return { version, methods, events, clientIds };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
export type Protocol = Awaited<ReturnType<typeof inspectProtocol>>;
export class AppClient extends EventEmitter {
  binary: string;
  readonly codexHome: string;
  readonly resumeThread?: string;
  readonly deliveryOnly: boolean;
  allowGpu: boolean;
  private rotating?: Promise<void>;
  child?: ChildProcessWithoutNullStreams;
  ready?: Promise<Wire>;
  private serial = 0;
  private pending = new Map<
    number,
    { resolve: (v: Wire) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }
  >();
  private closing = false;
  private exited?: Promise<void>;
  approval?: (method: string, params: Wire) => Promise<'accept' | 'decline'>;
  constructor(binary: string, codexHome = defaultWorkerHome(), resumeThread?: string, allowGpu = false, deliveryOnly = false) {
    super();
    this.binary = codexPreference(binary);
    this.codexHome = codexHome;
    this.resumeThread = resumeThread;
    if (deliveryOnly && !resumeThread) throw Error('桌面投递需要指定对话');
    this.deliveryOnly = deliveryOnly;
    this.allowGpu = allowGpu;
  }
  connect(): Promise<Wire> {
    if (this.closing) throw Error('服务正在关闭');
    if (this.rotating) return this.rotating.then(() => this.connect());
    if (!this.ready) {
      const pending = this.start();
      this.ready = pending;
      void pending.catch(() => { if (this.ready === pending) this.ready = undefined; });
    }
    return this.ready;
  }
  private async start() {
    const home = prepareWorkerHome(this.codexHome, this.resumeThread);
    const binary = await resolveCodexBinary(this.binary);
    if (this.closing) throw Error('服务正在关闭');
    const child = spawn(
      binary,
      [
        'app-server',
        '--listen',
        'stdio://',
        '-c',
        'model_provider="openai"',
        '-c',
        'forced_login_method="chatgpt"',
        ...(this.resumeThread
          ? ['-c', 'features.multi_agent=false', '-c', 'features.multi_agent_v2=false']
          : ['-c', 'sqlite_home=' + JSON.stringify(home)]),
      ],
      { stdio: 'pipe', windowsHide: true, env: childEnv(home, this.resumeThread, this.allowGpu) },
    );
    this.child = child;
    let diagnostic = '';
    child.stderr.on('data', (b: Buffer) => {
      diagnostic = (diagnostic + b.toString()).slice(-2048);
    });
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on('line', (line) => {
      try {
        this.receive(JSON.parse(line));
      } catch {
        child.kill();
      }
    });
    child.stdin.on('error', () => child.kill());
    this.exited = new Promise((resolve) => {
      child.once('error', (e) => {
        diagnostic = e.message;
      });
      child.once('close', () => {
        lines.close();
        const error = Error(
          'Codex App Server 已断开' + (diagnostic ? '；' + redact(diagnostic).slice(-400) : ''),
        );
        for (const p of this.pending.values()) {
          clearTimeout(p.timer);
          p.reject(error);
        }
        this.pending.clear();
        this.child = undefined;
        this.ready = undefined;
        this.emit('offline');
        resolve();
      });
    });
    try {
      const info = await this.request('initialize', {
        clientInfo: { name: 'hybrid_research_swarm', version: '0.1.0' },
        ...(this.deliveryOnly ? { capabilities: { experimentalApi: true } } : {}),
      });
      if (typeof info.codexHome !== 'string' || path.relative(home, info.codexHome) !== '') {
        throw Error('App Server 未确认使用 Worker 独立目录');
      }
      this.send({ method: 'initialized', params: {} });
      return info;
    } catch (e) {
      child.kill();
      throw e;
    }
  }
  private send(body: Wire) {
    if (!this.child?.stdin.writable) throw Error('Codex stdio 未连接');
    this.child.stdin.write(JSON.stringify(body) + '\n');
  }
  request(method: string, params: Wire = {}): Promise<Wire> {
    if (this.deliveryOnly) {
      if (method !== 'initialize' && (params.threadId !== this.resumeThread ||
          !(['thread/read', 'thread/turns/list', 'thread/queue/add', 'thread/queue/list'].includes(method) ||
            (method === 'turn/steer' && typeof params.expectedTurnId === 'string' && params.expectedTurnId.length > 0))))
        throw Error('桌面投递只允许读取指定对话、操作其消息队列或引导指定轮次');
    } else if (this.resumeThread && /^(thread|turn)\//.test(method) &&
        (params.threadId !== this.resumeThread ||
         !['thread/read', 'thread/resume', 'thread/unsubscribe', 'thread/turns/list',
           'turn/start', 'turn/steer', 'turn/interrupt'].includes(method))) {
      throw Error('旧对话模式只允许操作配置中指定的 Thread');
    }
    const id = ++this.serial;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(Error(method + ' RPC 超时，执行结果待核实'));
        this.child?.kill();
      }, 45000);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.send({ id, method, params });
      } catch (e) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(e);
      }
    });
  }
  private receive(m: Wire) {
    if (m.method && m.id != null) {
      // 原生自动审查由 Codex 执行。转交宿主的请求仍需单次人工决定。
      const denied: Record<string, Wire> = {
        'item/commandExecution/requestApproval': { decision: 'decline' },
        'item/fileChange/requestApproval': { decision: 'decline' },
        'item/permissions/requestApproval': { permissions: {}, scope: 'turn' },
        execCommandApproval: { decision: 'denied' },
        applyPatchApproval: { decision: 'denied' },
        'mcpServer/elicitation/request': { action: 'decline', content: null, _meta: null },
      };
      const result = denied[m.method];
      if (
        this.approval &&
        ['item/commandExecution/requestApproval', 'item/fileChange/requestApproval'].includes(m.method)
      ) {
        const connection = this.child;
        void this.approval(m.method, m.params ?? {})
          .catch(() => 'decline')
          .then((decision) => {
            if (this.child === connection && connection?.stdin.writable)
              this.send({ id: m.id, result: { decision } });
          })
          .catch(() => {});
        return;
      }
      this.send(
        result
          ? { id: m.id, result }
          : { id: m.id, error: { code: -32601, message: 'Interactive host action unavailable' } },
      );
      this.emit('notice', 'bridge/requestDenied', {
        threadId: m.params?.threadId,
        turnId: m.params?.turnId,
        request: m.method,
      });
    } else if (m.method) this.emit('notice', m.method, m.params ?? {});
    else {
      const p = this.pending.get(m.id);
      if (!p) return;
      this.pending.delete(m.id);
      clearTimeout(p.timer);
      if (m.error) p.reject(new RpcError(m.error.code, m.error.message));
      else p.resolve(m.result ?? {});
    }
  }
  async call(method: string, params: Wire = {}) {
    await this.connect();
    if (process.platform === 'win32' && !this.resumeThread && params.sandbox === 'workspace-write' &&
        (method === 'thread/start' || method === 'thread/resume') && params.config?.['windows.sandbox'] === undefined) {
      const { config } = await this.request('config/read', { cwd: params.cwd, includeLayers: false });
      if (config && config.windows?.sandbox == null) {
        // 独立目录尚未选定后端时，仅继承桌面的 Windows 沙箱实现。工作区与网络仍由本次请求限定。
        const backend = desktopWindowsSandbox();
        if (backend) params = { ...params, config: { ...params.config, 'windows.sandbox': backend } };
      }
    }
    return this.request(method, params);
  }
  async *pages(method: string, params: Wire = {}): AsyncGenerator<Wire> {
    let cursor: string | undefined;
    const seen = new Set<string>();
    do {
      const page = await this.call(method, { ...params, cursor, limit: 50 });
      for (const item of page.data) yield item;
      cursor = page.nextCursor;
      if (cursor && seen.has(cursor)) throw Error('App Server 返回重复游标');
      if (cursor) seen.add(cursor);
    } while (cursor);
  }
  async changeGpu(enabled: boolean) {
    if (enabled === this.allowGpu) return;
    if (this.closing) throw Error('服务正在关闭');
    // 进程环境只在启动时读取。保持 MCP 连接，下一次 RPC 按新环境启动子进程。
    this.rotating = this.closeChild();
    try {
      await this.rotating;
      this.allowGpu = enabled;
    } finally { this.rotating = undefined; }
  }
  async stop() {
    this.closing = true;
    await (this.rotating ?? this.closeChild());
  }
  private async closeChild() {
    const child = this.child;
    if (!child) return;
    const force = setTimeout(() => child.kill('SIGKILL'), 1200);
    child.stdin.end();
    try {
      await this.exited;
    } finally {
      clearTimeout(force);
    }
  }
}
