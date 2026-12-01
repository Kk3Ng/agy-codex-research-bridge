import path from 'node:path';
import {
  existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { homedir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { defaultWorkerHome, desktopHome, inside, projectServerName, readConfig, threadId } from '../src/config.ts';
const root = fileURLToPath(new URL('../', import.meta.url));
if (process.argv.includes('--help')) {
  console.log(
    'node scripts/setup.ts [--project AGY项目目录] [--workdir 研究目录] [--resume-thread UUID或对话链接 | --new-thread] [--allow-write] [--allow-auto-review] [--allow-gpu] [--allow-gpu-control] [--install-dir 外部配置目录] [--codex 可执行文件]\n旧版隔离安装：node scripts/setup.ts 安装目录 [可执行文件] [--allow-write] [--allow-auto-review] [--allow-gpu] [--allow-gpu-control]',
  );
  process.exit(0);
}
const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    project: { type: 'string' },
    workdir: { type: 'string' },
    'resume-thread': { type: 'string' },
    'new-thread': { type: 'boolean' },
    'allow-write': { type: 'boolean' },
    'allow-auto-review': { type: 'boolean' },
    'allow-gpu': { type: 'boolean' },
    'allow-gpu-control': { type: 'boolean' },
    'install-dir': { type: 'string' },
    codex: { type: 'string' },
  },
});
const legacy = positionals.length > 0;
if ((legacy && Object.keys(values).some((key) => !['allow-write', 'allow-auto-review', 'allow-gpu', 'allow-gpu-control'].includes(key))) || positionals.length > 2 ||
    (values['resume-thread'] !== undefined && values['new-thread'])) throw Error('安装参数冲突，见 --help');
const digest = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 24);
const readJson = (p: string) => JSON.parse(readFileSync(p, 'utf8').replace(/^\uFEFF/, ''));
const npmCaller = process.env.npm_lifecycle_event === 'setup' ? process.env.INIT_CWD : undefined;
const project = realpathSync.native(path.resolve(values.project ?? npmCaller ?? process.cwd()));
if (!statSync(project).isDirectory()) throw Error('项目路径必须是目录');
const projectKey = process.platform === 'win32' ? project.toLowerCase() : project;
const defaultBase = path.join(homedir(), '.hybrid-research-swarm', 'projects', digest(projectKey));
const base = path.resolve(positionals[0] ?? values['install-dir'] ?? defaultBase);
const agy = legacy ? path.join(base, 'agy-workspace') : project;
const custom = path.join(agy, '.agents');
const localMcp = path.join(custom, 'mcp_config.json');
const skill = path.join(custom, 'skills', 'research-orchestration');
const target = path.join(skill, 'SKILL.md');
for (const file of [localMcp, target]) {
  for (let part = file; part !== agy; part = path.dirname(part)) {
    if (lstatSync(part, { throwIfNoEntry: false })?.isSymbolicLink()) throw Error('注册路径含符号链接或目录联接');
  }
}
const registry = existsSync(localMcp) ? readJson(localMcp) : {};
if (!registry || typeof registry !== 'object' || Array.isArray(registry) ||
    ('mcpServers' in registry && (!registry.mcpServers || typeof registry.mcpServers !== 'object' ||
      Array.isArray(registry.mcpServers)))) throw Error('已有 MCP 配置格式无法合并');
const generic = 'hybrid-research';
const serverName = legacy ? generic : projectServerName(project);
const previousName = registry.mcpServers?.[serverName] ? serverName : generic;
const previous = registry.mcpServers?.[previousName];
const main = path.join(root, 'src', 'main.ts');
let previousConfig;
if (!legacy && previous) {
  const previousFile = previous.args?.[1];
  if (typeof previousFile === 'string' && /(?:^|[\\/])\.swarm[\\/]bridge\.json$/i.test(previousFile))
    throw Error('检测到旧 .swarm/bridge.json 注册项，已保留。沿用旧状态可对原 .swarm 目录运行 setup.ts 并传权限开关。迁移到项目注册时，先完成任务、停用旧服务并备份注册文件，仅移除旧 hybrid-research 条目后再运行项目安装。');
  if (previous.command !== process.execPath || previous.args?.[0] !== main || previous.args.length !== 2 ||
      typeof previousFile !== 'string' || !inside(base, previousFile))
    throw Error('已有不同来源的 hybrid-research 注册项，已保留');
  previousConfig = readJson(previousFile);
  if (previousConfig.projectDir !== project) throw Error('已有注册项属于其他项目，已保留');
}
const workdir = realpathSync.native(path.resolve(project, values.workdir ?? previousConfig?.roots[0] ?? project));
if (!statSync(workdir).isDirectory()) throw Error('研究目录必须存在');
const requestedThread = values['resume-thread'] ?? previousConfig?.resumeThread;
const resumeThread = values['new-thread'] || requestedThread === undefined
  ? undefined
  : threadId.parse(requestedThread.replace(/^codex:\/\/threads\//i, '')).toLowerCase();
const dir = legacy ? base : path.join(base, digest(JSON.stringify([workdir, resumeThread ?? null])));
if (!legacy && (inside(workdir, dir) || inside(project, dir))) throw Error('--install-dir 必须放在项目与研究目录以外');
const cfg = path.join(dir, 'bridge.json'),
  registration = path.join(dir, 'mcp-entry.json');
mkdirSync(dir, { recursive: true, mode: 0o700 });
const roots = legacy ? ['worker-a', 'worker-b', 'worker-c'].map((n) => path.join(dir, 'research', n)) : [workdir];
const writeNew = (file: string, obj: unknown) =>
  writeFileSync(file, JSON.stringify(obj, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
const savedConfig = existsSync(cfg) ? readJson(cfg) : undefined;
let candidate = savedConfig;
const requestedBinary = values.codex ?? positionals[1];
if (!candidate) {
  let bin = requestedBinary ?? previousConfig?.codex;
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
  if (legacy) for (const r of roots) mkdirSync(r, { recursive: true, mode: 0o700 });
  candidate = {
    codex: bin ?? 'codex',
    codexHome: resumeThread ? desktopHome() : defaultWorkerHome(),
    ...(!legacy ? { projectDir: project, resumeThread } : {}),
    stateDir: path.join(dir, 'state'),
    roots,
    allowWrite: false,
    allowAutoReview: false,
    allowGpu: false,
    maxConcurrent: resumeThread ? 1 : 2,
    maxQueue: 8,
    allowGoals: false,
  };
}
candidate = {
  ...candidate,
  ...(requestedBinary !== undefined ? { codex: requestedBinary } : {}),
  ...(values['allow-write'] ? { allowWrite: true } : {}),
  ...(values['allow-auto-review'] ? { allowAutoReview: true } : {}),
  ...(values['allow-gpu'] ? { allowGpu: true } : {}),
  ...(values['allow-gpu-control'] ? { allowGpuControl: true } : {}),
};
function validateProfile(file: string) {
  const profile = readConfig(file);
  if (!legacy && (profile.projectDir !== project || profile.roots[0] !== workdir || profile.resumeThread !== resumeThread))
    throw Error('现有配置与所选项目、研究目录或 Thread ID 不匹配');
}
const entry = {
  mcpServers: {
    [serverName]: {
      command: process.execPath,
      args: [main, cfg],
      timeoutSeconds: 180,
    },
  },
};
const savedEntry = existsSync(registration) ? readJson(registration) : undefined;
if (savedEntry && !isDeepStrictEqual(savedEntry, entry) &&
    !isDeepStrictEqual(savedEntry, { mcpServers: { [generic]: entry.mcpServers[serverName] } }))
  throw Error('已有不同的注册片段，请保留后另选安装目录');
mkdirSync(skill, { recursive: true, mode: 0o700 });
const bundled = readFileSync(path.join(root, 'skills', 'research-orchestration', 'SKILL.md'));
if (!existsSync(target)) writeFileSync(target, bundled, { flag: 'wx', mode: 0o600 });
else {
  const current = readFileSync(target, 'utf8').replace(/\r\n/g, '\n');
  if (current !== bundled.toString().replace(/\r\n/g, '\n')) {
    // 只升级与已发布版本完全一致的 Skill。
    const bundledVersions = [
      '10963d8c7d83af7d03fc0f3cf43b3f4b52b0bb6c70e6007bd37568dfccfb609c',
      'fb2db4b4f2e6db0e64f78c1fd39819b73111d07b54c68a4123b89be8b9d071ae',
      'b11dbf849b0695bf618586eba8551c619e40b5b9ac733c544858c7fdf6354e2a',
      'd20b3019ff307a0e4e53c377c851da9f3ef0ee01ade0592782bc97cc7b64b3a6',
      '45db47dba16e3bd6ef5e50afe44d457f2ffcceb1816e7ee8c6feb1383d0f8983',
      '9dbf35b33c813b40d68551204b36c3915c1928a9691e023aabe1832599883b9c',
    ];
    if (!bundledVersions.includes(createHash('sha256').update(current).digest('hex')))
      throw Error('项目已有自定义 Skill，已保留；请手动合并');
    const temporary = target + '.' + randomUUID() + '.tmp';
    try {
      writeFileSync(temporary, bundled, { flag: 'wx', mode: 0o600 });
      renameSync(temporary, target);
    } finally { rmSync(temporary, { force: true }); }
  }
}
if (legacy && previous && !isDeepStrictEqual(previous, entry.mcpServers[serverName]))
  throw Error('已有不同 MCP 配置，请另选安装目录');
if (!isDeepStrictEqual(candidate, savedConfig)) {
  const temporary = cfg + '.' + randomUUID() + '.tmp';
  try {
    writeNew(temporary, candidate);
    validateProfile(temporary);
    if (savedConfig) {
      if (!isDeepStrictEqual(readJson(cfg), savedConfig)) throw Error('桥接配置已变更，请重新运行安装');
      renameSync(temporary, cfg);
    } else {
      writeNew(cfg, candidate);
    }
  } finally { rmSync(temporary, { force: true }); }
} else {
  validateProfile(cfg);
}
if (!savedEntry) writeNew(registration, entry);
else if (!isDeepStrictEqual(savedEntry, entry)) {
  const temporary = registration + '.' + randomUUID() + '.tmp';
  try {
    writeNew(temporary, entry);
    renameSync(temporary, registration);
  } finally { rmSync(temporary, { force: true }); }
}
const desired = { ...previous, ...entry.mcpServers[serverName] };
if (previousName !== serverName || !isDeepStrictEqual(previous, desired)) {
  const servers = { ...registry.mcpServers, [serverName]: desired };
  if (previousName !== serverName) delete servers[previousName];
  const merged = { ...registry, mcpServers: servers };
  if (!existsSync(localMcp)) writeNew(localMcp, merged);
  else {
    const temporary = localMcp + '.' + randomUUID() + '.tmp';
    try {
      writeNew(temporary, merged);
      if (!isDeepStrictEqual(readJson(localMcp), registry)) throw Error('MCP 配置已被修改，请重试');
      renameSync(temporary, localMcp);
    } finally { rmSync(temporary, { force: true }); }
  }
}
console.log('桥接配置 ' + cfg + '\nAGY 工作区 ' + agy + '\n研究目录 ' + roots.join(', ') +
  '\n会话 ' + (resumeThread ?? '独立新 Worker') + '\nAGY MCP 服务 ' + serverName +
  '\n在 AGY 中选择此名称的服务，先核对 codex_health 的 projectDir、defaultCwd 和 resumeThread。');
