import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
const dir = path.resolve(process.argv[2] ?? process.cwd());
const mcpFile = [path.join(dir, '.agents', 'mcp_config.json'), path.join(dir, 'agy-workspace', '.agents', 'mcp_config.json')]
  .find(existsSync);
if (!mcpFile) throw Error('找不到注册文件，请传入 AGY 项目或旧版安装目录');
const entry = JSON.parse(readFileSync(mcpFile, 'utf8').replace(/^\uFEFF/, '')).mcpServers['hybrid-research'];
const transport = new StdioClientTransport({ command: entry.command, args: entry.args, stderr: 'inherit' });
const client = new Client({ name: 'hybrid-install-check', version: '1' });
let pid: number | null = null,
  nativePid: number | null = null;
try {
  await client.connect(transport);
  pid = transport.pid;
  const tools = (await client.listTools()).tools.map((x) => x.name);
  const r = await client.callTool({ name: 'codex_health', arguments: {} });
  const body = (r.content as { text: string }[])[0].text;
  if (r.isError) throw Error(body);
  const health = JSON.parse(body);
  nativePid = health.appServerPid;
  console.log(
    JSON.stringify(
      {
        version: health.version,
        auth: health.auth,
        codexHome: health.codexHome,
        tools,
        roots: health.roots,
        defaultCwd: health.defaultCwd,
        allowWrite: health.allowWrite,
        allowGpu: health.allowGpu,
        resumeThread: health.resumeThread,
        modelCount: health.models.length,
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
