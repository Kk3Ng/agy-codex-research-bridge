import { expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { GlobalBridge, globalName } from '../src/global.ts';
import { mcp } from '../src/mcp.ts';
import * as protocol from '../src/protocol.ts';
import { projectServerName } from '../src/config.ts';

it('全局安装可合并空文件、迁移旧项目和重复运行，保留其他服务并拒绝损坏的配置', () => {
  const dir = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'agy-global-setup-')));
  const project = path.join(dir, 'project'), home = path.join(dir, 'user');
  const registry = path.join(home, '.gemini/config/mcp_config.json');
  const local = path.join(project, '.agents/mcp_config.json');
  const load = (file: string) => JSON.parse(readFileSync(file, 'utf8'));
  const setup = (...args: string[]) => execFileSync(process.execPath,
    [path.resolve('scripts/setup.ts'), ...args], { env: { ...process.env, USERPROFILE: home, HOME: home,
      CODEX_HOME: path.join(home, '.codex') }, stdio: 'pipe' });
  try {
    mkdirSync(path.dirname(registry), { recursive: true });
    mkdirSync(path.join(home, '.codex'));
    mkdirSync(path.dirname(local), { recursive: true });
    writeFileSync(registry, '');
    writeFileSync(local, JSON.stringify({ mcpServers: { other: { command: 'keep' } } }));
    const thread = randomUUID();
    setup('--project', project, '--resume-thread', thread, '--codex', process.execPath);
    const original = load(local).mcpServers[projectServerName(project)].args[1];
    setup('--global', '--codex', process.execPath);
    const first = load(registry);
    const globalFile = first.mcpServers[globalName].args[2];
    expect(load(globalFile).allowDesktopDelivery).toBe(false);
    setup('--global', '--allow-desktop-delivery');
    expect(load(globalFile).allowDesktopDelivery).toBe(true);
    const hookFile = path.join(home, '.codex/hooks.json');
    const custom = { hooks: [{ type: 'command', command: 'custom-stop' }] };
    writeFileSync(hookFile, JSON.stringify({ hooks: { Stop: [custom] } }));
    setup('--global', '--allow-background-steer');
    setup('--global', '--allow-background-steer');
    const codexConfig = path.join(home,'.codex/config.toml');
    writeFileSync(codexConfig, '# keep comment\n[mcp_servers.other]\ncommand = "other"\n');
    setup('--global', '--enable-experiment-wait');
    const registeredWait = readFileSync(codexConfig,'utf8');
    expect(registeredWait).toContain('# keep comment');
    expect(registeredWait).toContain('[mcp_servers.agy_experiment]');
    setup('--global', '--enable-experiment-wait');
    expect(readFileSync(codexConfig,'utf8')).toBe(registeredWait);
    expect(load(globalFile).allowBackgroundSteer).toBe(true);
    const hooks = load(hookFile).hooks;
    expect(hooks.Stop).toHaveLength(2);
    expect(hooks.Stop[0]).toEqual(custom);
    expect(hooks.PostToolUse).toHaveLength(1);
    expect(hooks.PreCompact).toHaveLength(1);
    expect(hooks.PostCompact).toHaveLength(1);
    const command = hooks.PostToolUse[0].hooks[0].command;
    expect(hooks.Stop[1].hooks[0].command).toBe(command);
    if (process.platform === 'win32') {
      // Windows 的原生 Codex 使用 PowerShell 时也必须能启动绝对路径带空格的 Node。
      execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
        input: '{}', stdio: 'pipe',
      });
    }
    writeFileSync(registry, JSON.stringify({ ...first, flag: 1, mcpServers: { ...first.mcpServers, other: { command: 'keep' } } }));
    const migrate = () => setup('--global', '--migrate-project', project, '--allow-write', '--allow-auto-review');
    migrate();
    const registered = load(registry);
    expect(registered).toMatchObject({ flag: 1, mcpServers: { other: { command: 'keep' } } });
    const config = registered.mcpServers[globalName].args[2];
    expect(load(config)).toMatchObject({ allowWrite: true, allowAutoReview: true,
      profiles: [{ file: original, projectDir: project, threadId: thread }] });
    expect(load(original).allowWrite).toBe(false);
    expect(load(local).mcpServers).toEqual({ other: { command: 'keep' } });
    migrate();
    expect(load(registry)).toEqual(registered);
    expect(load(config).profiles).toHaveLength(1);
    expect(existsSync(path.join(path.dirname(registry), 'skills/research-orchestration/SKILL.md'))).toBe(true);
    writeFileSync(registry, '{');
    expect(() => migrate()).toThrow();
    expect(readFileSync(registry, 'utf8')).toBe('{');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it('两个全局 MCP 客户端按指定链接交错接管，空闲释放后可跨客户端续用同一 Worker', async () => {
  const dir = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'agy-global-target-')));
  const file = path.join(dir, 'settings/global.json');
  const projects = [path.join(dir, 'a'), path.join(dir, 'b')];
  const ids = [randomUUID(), randomUUID()];
  const calls: string[] = [];
  const active = new Map<string, { app: protocol.AppClient; turn: string }>();
  const clients: Client[] = [], routes: GlobalBridge[] = [];
  try {
    for (const p of [path.dirname(file), ...projects, path.join(dir, 'desktop')]) mkdirSync(p);
    writeFileSync(file, JSON.stringify({ codex: 'codex', allowWrite: true, allowAutoReview: true, allowDesktopDelivery: true }));
    vi.stubEnv('CODEX_HOME', path.join(dir, 'desktop'));
    vi.spyOn(protocol, 'inspectProtocol').mockResolvedValue({ version: 'test', events: new Set(), clientIds: false,
      methods: new Set(['thread/start','thread/name/set','thread/read','thread/turns/list','thread/resume',
        'turn/start','thread/unsubscribe','account/read','account/rateLimits/read','model/list']) });
    vi.spyOn(protocol.AppClient.prototype, 'call').mockImplementation(async function (this: protocol.AppClient, name, p = {}) {
      calls.push(name);
      if (name === 'account/read') return { account: { type: 'chatgpt' } };
      if (name === 'account/rateLimits/read') return { ordinaryUsageAllowed: true, rateLimits: { primary: { usedPercent: 0 } } };
      if (name === 'model/list') return { data: [{ model: 'fixture', supportedReasoningEfforts: [{ reasoningEffort: 'high' }] }] };
      expect(p.threadId).toBe(this.resumeThread);
      if (name === 'thread/read') return { thread: { id: p.threadId, cwd: projects[ids.indexOf(p.threadId)], status: { type: 'notLoaded' } } };
      if (name === 'thread/turns/list') return { data: [] };
      if (name === 'thread/queue/list') return { data: [] };
      if (name === 'thread/queue/add') {
        expect(this.deliveryOnly).toBe(true);
        return { queuedSubmission: { id: randomUUID(), clientUserMessageId: p.clientUserMessageId } };
      }
      if (name === 'thread/unsubscribe') return { status: 'unsubscribed' };
      if (name === 'thread/resume') return { ...p, thread: { id: p.threadId }, reasoningEffort: 'high', sandbox: { type: 'workspaceWrite' } };
      if (name === 'turn/start') {
        const turn = randomUUID();
        active.set(p.threadId, { app: this, turn });
        return { turn: { id: turn, status: 'inProgress' } };
      }
      throw Error('unexpected ' + name);
    });
    for (let i = 0; i < 2; i++) {
      const route = new GlobalBridge(file), client = new Client({ name: 'test', version: '1' });
      routes.push(route); clients.push(client);
      const [a, b] = InMemoryTransport.createLinkedPair();
      await mcp(route).connect(b); await client.connect(a);
    }
    const tool = (await clients[0].listTools()).tools.find(t => t.name === 'codex_send_to_desktop');
    expect(tool?.inputSchema.properties?.delivery).toMatchObject({ enum: ['queue','steer'] });
    const call = async (i: number, name: string, args: Record<string, unknown>) => {
      const r = await clients[i].callTool({ name, arguments: args });
      const body = (r.content as { text: string }[])[0].text;
      if (r.isError) throw Error(body);
      return JSON.parse(body);
    };
    expect(await call(0, 'codex_health', {})).toMatchObject({ scope: 'global' });
    await expect(call(0, 'codex_worker', { action: 'list' })).rejects.toThrow('二选一');
    await expect(call(0, 'codex_health', { threadId: 'latest' })).rejects.toThrow('UUID');
    await expect(call(0, 'codex_health', { threadId: ids[0], projectDir: projects[1] })).rejects.toThrow('二选一');
    expect(calls).toEqual([]);
    const create = { model: 'fixture', effort: 'high', worker: 'main' };
    const workers = await Promise.all(ids.map((id, i) => call(i, 'codex_create_worker',
      { ...create, threadId: 'codex://threads/' + id.toUpperCase() })));
    for (let i = 0; i < 2; i++) {
      expect(workers[i]).toMatchObject({ thread: ids[i], cwd: projects[i], mode: 'workspace-write', approvalsReviewer: 'auto_review' });
      expect(await call(1-i, 'codex_worker', { action: 'get', worker: 'main', threadId: ids[i] })).toMatchObject({ thread: ids[i] });
    }
    expect(await call(1, 'codex_worker', { action: 'list', projectDir: projects[0] })).toEqual([]);
    const tasks = await Promise.all(ids.map((threadId, i) => call(i, 'codex_submit', { threadId,
      assignments: [{ worker: 'main', key: 'round-1', prompt: 'fixture' }] })));
    await vi.waitFor(() => expect(active.size).toBe(2));
    for (const [threadId, { app, turn }] of active) {
      app.emit('notice', 'turn/completed', { threadId, turn: { id: turn, status: 'completed', items: [] } });
    }
    await Promise.all(ids.map((threadId, i) => call(i, 'codex_wait', { threadId, tasks: [tasks[i][0].id], ms: 500 })));
    for (let i = 0; i < 2; i++) {
      const task = tasks[i][0].id;
      const repeated = await call(1-i, 'codex_submit', { threadId: ids[i],
        assignments: [{ worker: 'main', key: 'round-1', prompt: 'fixture' }] });
      expect(repeated[0]).toMatchObject({ id: task, thread: ids[i], state: 'completed' });
      await expect(call(i, 'codex_result', { threadId: ids[1-i], task })).rejects.toThrow('未知 Task');
    }
    expect(calls.filter(name => name === 'turn/start')).toHaveLength(2);
    const target = { threadId: ids[0], worker: 'main' };
    await call(0, 'codex_worker', { ...target, action: 'resume', waitForWriterSeconds: 1 });
    await expect(call(1, 'codex_worker', { ...target, action: 'get' })).rejects.toThrow('已有桥接实例');
    const message = { threadId: 'codex://threads/' + ids[0], expectedProject: projects[0], key: 'round-2', prompt: '请检查实验结果', wake: 'none' };
    const beforeDelivery = calls.length;
    await expect(call(1, 'codex_send_to_desktop', { ...message, expectedProject: projects[1] })).rejects.toThrow('工作目录');
    const receipt = await call(1, 'codex_send_to_desktop', message);
    expect(receipt).toMatchObject({ state: 'accepted', threadId: ids[0] });
    expect(await call(0, 'codex_send_to_desktop', message)).toEqual(receipt);
    await expect(call(0, 'codex_send_to_desktop', { ...message, prompt: '另一项任务' })).rejects.toThrow('其他消息');
    expect(await call(0, 'codex_desktop_status', { threadId: ids[0], key: message.key })).toMatchObject({ execution: 'unconfirmed' });
    await expect(call(0, 'codex_desktop_status', { threadId: ids[1], key: message.key })).rejects.toThrow('没有这个投递 key');
    const deliveryCalls = calls.slice(beforeDelivery);
    expect(deliveryCalls.filter(m => m === 'thread/queue/add')).toHaveLength(1);
    expect(deliveryCalls.every(m => ['thread/read','thread/queue/add','thread/queue/list','thread/turns/list'].includes(m))).toBe(true);
    await call(0, 'codex_worker', { ...target, action: 'close' });
    expect(await call(1, 'codex_worker', { ...target, action: 'get' })).toMatchObject({ thread: ids[0], closed: 1 });
    await expect(call(0, 'codex_health', { threadId: randomUUID() })).rejects.toThrow('工作目录');
    expect(calls).not.toContain('thread/start');
    expect(calls).not.toContain('thread/name/set');
  } finally {
    await Promise.all(clients.map(c => c.close()));
    await Promise.all(routes.map(r => r.stop()));
    vi.restoreAllMocks(); vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  }
});
