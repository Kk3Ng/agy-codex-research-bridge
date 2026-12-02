import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { readConfig, message } from './config.ts';
import { AppClient, inspectProtocol } from './protocol.ts';
import { Bridge } from './bridge.ts';
import { GlobalBridge, checkMethods } from './global.ts';
import { mcp } from './mcp.ts';

process.umask(0o077);
async function main() {
  const file = process.argv[2] ?? process.env.SWARM_CONFIG;
  if (!file) throw Error('需要 SWARM_CONFIG 或配置文件路径参数，见 npm run setup');
  async function scoped(configFile: string) {
    const c = readConfig(configFile);
    const protocol = await inspectProtocol(c.codex, c.codexHome, c.resumeThread);
    checkMethods(c, protocol);
    return new Bridge(c, new AppClient(c.codex, c.codexHome, c.resumeThread, c.allowGpu), protocol);
  }
  const bridge = file === '--global' ? new GlobalBridge(process.argv[3]) : await scoped(file);
  const server = mcp(bridge);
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
  if (bridge instanceof Bridge) await bridge.start();
}
main().catch((e) => {
  console.error(message(e));
  process.exitCode = 1;
});
