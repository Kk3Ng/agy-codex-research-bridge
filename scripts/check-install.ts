import { existsSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { projectServerName } from '../src/config.ts';
import { globalName, globalRegistry } from '../src/global.ts';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
const global = process.argv[2] === '--global';
const dir = path.resolve(global ? '.' : process.argv[2] ?? process.cwd());
const mcpFile = global ? globalRegistry() : [path.join(dir, '.agents', 'mcp_config.json'), path.join(dir, 'agy-workspace', '.agents', 'mcp_config.json')]
  .find(existsSync);
if (!mcpFile) throw Error('找不到注册文件，请传入 AGY 项目或旧版安装目录');
const project = path.dirname(path.dirname(mcpFile));
const servers = JSON.parse(readFileSync(mcpFile, 'utf8').replace(/^\uFEFF/, '')).mcpServers;
const scoped = !global && servers?.[projectServerName(project)];
const entry = global ? servers?.[globalName] : scoped ?? servers?.['hybrid-research'];
if (!entry) throw Error('未找到当前项目的桥接注册项');
const transport = new StdioClientTransport({ command: entry.command, args: entry.args, stderr: 'inherit' });
const client = new Client({ name: 'hybrid-install-check', version: '1' });
let pid: number | null = null,
  nativePid: number | null = null;
try {
  await client.connect(transport);
  pid = transport.pid;
  const tools = (await client.listTools()).tools.map((x) => x.name);
  const threadId = global ? process.argv[3] : undefined;
  const r = await client.callTool({ name: 'codex_health', arguments: threadId ? { threadId } : scoped ? { expectedProject: project } : {} });
  const body = (r.content as { text: string }[])[0].text;
  if (r.isError) throw Error(body);
  const health = JSON.parse(body);
  if (!global && health.projectDir && path.relative(health.projectDir, realpathSync.native(project)) !== '')
    throw Error('健康检查返回的项目目录与受检注册文件不匹配');
  nativePid = health.appServerPid;
  console.log(
    JSON.stringify(
      {
        version: health.version,
        scope: health.scope,
        auth: health.auth,
        codexHome: health.codexHome,
        tools,
        roots: health.roots,
        projectDir: health.projectDir,
        defaultCwd: health.defaultCwd,
        allowWrite: health.allowWrite,
        allowAutoReview: health.allowAutoReview,
        allowGpu: health.allowGpu,
        runtime: health.runtime,
        resumeThread: health.resumeThread,
        modelCount: health.models?.length,
      },
      null,
      2,
    ),
  );
} finally {
  await client.close();
}
for (const p of [pid, nativePid]) {
  if (!p) continue;
  try {
    process.kill(p, 0);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ESRCH') continue;
    throw e;
  }
  throw Error('stdio 关闭后受检子进程仍然存活，PID ' + p);
}
console.log('MCP 连接已关闭，受检桥接与 App Server 进程已退出。');
