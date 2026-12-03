import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { prepareWorkerHome, readConfig } from '../src/config.ts';
import { childEnv } from '../src/protocol.ts';
import { resolveCodexBinary } from '../src/codex-binary.ts';

const config = readConfig(path.resolve(process.argv[2] ?? '.swarm/bridge.json'));
if (config.resumeThread) throw Error('旧对话模式沿用桌面 Codex 的登录，请在原桌面账号登录');
const home = prepareWorkerHome(config.codexHome);
const result = spawnSync(await resolveCodexBinary(config.codex), ['login', '-c', 'forced_login_method="chatgpt"'], {
  env: childEnv(home),
  stdio: 'inherit',
  windowsHide: true,
});
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
