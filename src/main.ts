import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { readConfig, message } from './config.ts';
import { AppClient, inspectProtocol } from './protocol.ts';
import { Bridge } from './bridge.ts';
import { mcp } from './mcp.ts';

process.umask(0o077);
async function main() {
  const file = process.env.SWARM_CONFIG ?? process.argv[2];
  if (!file) throw Error('需要 SWARM_CONFIG 或配置文件路径参数，见 npm run setup');
  const c = readConfig(file);
  const protocol = await inspectProtocol(c.codex, c.codexHome, c.resumeThread);
  for (const method of [
    ...(c.resumeThread ? ['thread/read', 'thread/turns/list'] : ['thread/start', 'thread/name/set']),
    'thread/resume',
    'turn/start',
    'thread/unsubscribe',
    'account/read',
    'model/list',
    'account/rateLimits/read',
  ]) {
    if (!protocol.methods.has(method)) throw Error('本机协议缺少 ' + method);
  }
  const bridge = new Bridge(c, new AppClient(c.codex, c.codexHome, c.resumeThread, c.allowGpu), protocol),
    server = mcp(bridge);
  let stopping: Promise<void> | undefined;
  const stop = () =>
    (stopping ??= bridge.stop().catch((e) => {
      console.error(message(e));
      process.exitCode = 1;
    }));
  const disconnect = () => {
    void server.close().finally(stop);
  };
  process.once('SIGINT', disconnect);
  process.once('SIGTERM', disconnect);
  process.stdin.once('end', disconnect);
  server.server.onclose = () => {
    void stop();
  };
  await server.connect(new StdioServerTransport());
  await bridge.start();
}
main().catch((e) => {
  console.error(message(e));
  process.exitCode = 1;
});
