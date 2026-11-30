import path from 'node:path';
import { mkdirSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { defaultWorkerHome } from '../src/config.ts';
const root = fileURLToPath(new URL('../', import.meta.url));
if (process.argv.includes('--help')) {
  console.log(
    'node scripts/setup.ts [安装目录] [官方 codex 可执行文件绝对路径]\n生成配置、独立工作目录及 AGY 注册片段。',
  );
  process.exit(0);
}
const dir = path.resolve(process.argv[2] ?? path.join(homedir(), '.hybrid-research-swarm'));
const cfg = path.join(dir, 'bridge.json'),
  registration = path.join(dir, 'mcp-entry.json');
mkdirSync(dir, { recursive: true, mode: 0o700 });
const roots = ['worker-a', 'worker-b', 'worker-c'].map((n) => path.join(dir, 'research', n));
const writeNew = (file: string, obj: unknown) =>
  writeFileSync(file, JSON.stringify(obj, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
if (!existsSync(cfg)) {
  let bin = process.argv[3];
  if (!bin && process.platform === 'win32') {
    try {
      bin = execFileSync('where.exe', ['codex.exe'], { encoding: 'utf8', windowsHide: true })
        .trim()
        .split(/\r?\n/)[0];
    } catch {}
  }
  if (!bin && process.platform !== 'win32') {
    try {
      bin = execFileSync('which', ['codex'], { encoding: 'utf8' }).trim();
    } catch {}
  }
  for (const r of roots) mkdirSync(r, { recursive: true, mode: 0o700 });
  writeNew(cfg, {
    codex: bin ?? 'codex',
    codexHome: defaultWorkerHome(),
    stateDir: path.join(dir, 'state'),
    roots,
    allowWrite: false,
    maxConcurrent: 2,
    maxQueue: 8,
    allowGoals: false,
  });
}
const entry = {
  mcpServers: {
    'hybrid-research': {
      command: process.execPath,
      args: [path.join(root, 'src', 'main.ts'), cfg],
      timeoutSeconds: 180,
    },
  },
};
if (!existsSync(registration)) writeNew(registration, entry);
else if (JSON.stringify(JSON.parse(readFileSync(registration, 'utf8'))) !== JSON.stringify(entry))
  throw Error('已有不同的注册片段，请保留后另选安装目录');
const agy = path.join(dir, 'agy-workspace'),
  custom = path.join(agy, '.agents'),
  skill = path.join(custom, 'skills', 'research-orchestration');
mkdirSync(skill, { recursive: true, mode: 0o700 });
const localMcp = path.join(custom, 'mcp_config.json');
if (!existsSync(localMcp)) writeNew(localMcp, entry);
else if (JSON.stringify(JSON.parse(readFileSync(localMcp, 'utf8'))) !== JSON.stringify(entry))
  throw Error('独立工作区已有不同 MCP 配置，请另选安装目录');
const bundled = readFileSync(path.join(root, 'skills', 'research-orchestration', 'SKILL.md'));
const target = path.join(skill, 'SKILL.md');
if (!existsSync(target)) writeFileSync(target, bundled, { flag: 'wx', mode: 0o600 });
else if (!readFileSync(target).equals(bundled))
  throw Error('独立工作区已有不同 Skill，已保留；请选择新安装目录或手动合并');
console.log('桥接配置 ' + cfg + '\nAGY 注册片段 ' + registration + '\n请在 AGY 中打开 ' + agy);
