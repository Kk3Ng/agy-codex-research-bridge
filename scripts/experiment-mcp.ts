import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { experimentServer } from '../src/experiment-wait.ts';
import { GlobalBridge } from '../src/global.ts';

process.umask(0o077);
const bridge = new GlobalBridge(process.argv[2]);
const closing = new AbortController();
const server = experimentServer(id => bridge.desktopWaitTarget(id), closing.signal);
server.server.onclose = () => { closing.abort(); void bridge.stop(); };
const disconnect = () => { closing.abort(); void server.close(); };
process.stdin.once('end', disconnect);
process.once('SIGTERM', disconnect);
process.once('SIGINT', disconnect);
await server.connect(new StdioServerTransport());
