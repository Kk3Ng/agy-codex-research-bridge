import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { parse as parseToml, stringify as stringifyToml } from 'smol-toml';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { desktopHome, inside, projectServerName, readConfig } from '../src/config.ts';
import { globalBase, globalName, globalRegistry, globalSettings } from '../src/global.ts';
import { installSkill } from './install-skill.ts';
import { codexPreference, discoverCodexBinary, resolveCodexBinary, windowsStore } from '../src/codex-binary.ts';

function checkPath(file: string, boundary: string) {
  for (let p = file; inside(boundary, p); p = path.dirname(p)) {
    if (lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink()) throw Error('安装路径含有目录联接或符号链接：' + p);
    if (p === boundary) break;
  }
}
function jsonFile(file: string) {
  const raw = existsSync(file) ? readFileSync(file, 'utf8') : undefined;
  const data = raw?.trim() ? JSON.parse(raw.replace(/^\uFEFF/, '')) : {};
  if (!data || typeof data !== 'object' || Array.isArray(data) || ('mcpServers' in data &&
    (!data.mcpServers || typeof data.mcpServers !== 'object' || Array.isArray(data.mcpServers))))
    throw Error('无法合并已有配置：' + file);
  return { file, raw, data };
}
function save(before: ReturnType<typeof jsonFile>, data: object, backup = false) {
  if (before.raw !== undefined && isDeepStrictEqual(before.data, data)) return;
  const dir = path.dirname(before.file);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const temporary = before.file + '.' + randomUUID() + '.tmp';
  const write = (file: string, contents: string) => writeFileSync(file, contents, { flag: 'wx', mode: 0o600 });
  try {
    write(temporary, JSON.stringify(data, null, 2) + '\n');
    if (before.raw === undefined) write(before.file, readFileSync(temporary, 'utf8'));
    else {
      if (readFileSync(before.file, 'utf8') !== before.raw) throw Error('配置已被修改，请重试：' + before.file);
      if (backup) {
        const backups = path.join(globalBase(), 'backups');
        mkdirSync(backups, { recursive: true, mode: 0o700 });
        const dest = path.join(backups, path.basename(before.file) + '.' + randomUUID() + '.bak');
        write(dest, before.raw);
        console.log('已备份 ' + before.file + ' → ' + dest);
      }
      renameSync(temporary, before.file);
    }
  } finally { rmSync(temporary, { force: true }); }
}

function installExperimentWait(globalFile: string) {
  const file = path.join(desktopHome(), 'config.toml');
  checkPath(file, desktopHome());
  const raw = existsSync(file) ? readFileSync(file, 'utf8') : undefined;
  const parse = (value: string) => parseToml(value.replace(/^\uFEFF/, ''));
  const table = parse(raw ?? '').mcp_servers as Record<string, any> | undefined;
  const entry = { command: process.execPath, args: [fileURLToPath(new URL('./experiment-mcp.ts', import.meta.url)), globalFile],
    tool_timeout_sec: 3660 };
  const existing = table?.agy_experiment;
  if (existing !== undefined) {
    if (existing.command !== entry.command || !isDeepStrictEqual(existing.args, entry.args) ||
        existing.enabled === false || !(existing.tool_timeout_sec >= entry.tool_timeout_sec))
      throw Error('Codex 已有不同的 agy_experiment 配置，请先核对；已保留原配置');
    return;
  }
  const contents = (raw ?? '') + '\n' + stringifyToml({ mcp_servers: { agy_experiment: entry } });
  parse(contents);
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  if (raw === undefined) { writeFileSync(file, contents, { flag: 'wx', mode: 0o600 }); return; }
  const tmp = file + '.' + randomUUID() + '.tmp';
  try {
    writeFileSync(tmp, contents, { flag: 'wx', mode: 0o600 });
    if (readFileSync(file, 'utf8') !== raw) throw Error('Codex 配置已被修改，请重试');
    renameSync(tmp, file);
  } finally { rmSync(tmp, { force: true }); }
}
export async function setupGlobal(args: string[]) {
  const { values } = parseArgs({ args, options: {
    global: { type: 'boolean' }, help: { type: 'boolean' }, codex: { type: 'string' },
    'allow-write': { type: 'boolean' }, 'allow-auto-review': { type: 'boolean' },
    'allow-desktop-delivery': { type: 'boolean' }, 'allow-background-steer': { type: 'boolean' },
    'migrate-project': { type: 'string' }, 'enable-experiment-wait': { type: 'boolean' },
  } });
  if (values.help) {
    console.log('node scripts/setup.ts --global [--codex 原生可执行文件] [--allow-desktop-delivery] [--allow-background-steer] [--enable-experiment-wait] [--allow-write] [--allow-auto-review] [--migrate-project 已安装的AGY项目路径]');
    return;
  }
  const main = fileURLToPath(new URL('../src/main.ts', import.meta.url));
  const file = path.join(globalBase(), 'global.json');
  const registryPath = globalRegistry();
  const skill = path.join(path.dirname(registryPath), 'skills', 'research-orchestration');
  checkPath(registryPath, path.dirname(path.dirname(registryPath)));
  checkPath(path.join(skill, 'SKILL.md'), path.dirname(path.dirname(registryPath)));
  checkPath(file, path.dirname(globalBase()));
  const registry = jsonFile(registryPath);
  const entry = registry.data.mcpServers?.[globalName];
  if (entry && (entry.command !== process.execPath || !isDeepStrictEqual(entry.args, [main, '--global', file])))
    throw Error('已有不同来源的全局同名服务，已保留');
  const saved = jsonFile(file);
  const selected = values.codex ?? saved.data.codex ?? await discoverCodexBinary();
  if (!selected) throw Error('找不到原生 Codex，请传 --codex 加绝对路径');
  const preference = codexPreference(selected);
  const resolved = realpathSync.native(await resolveCodexBinary(preference));
  const settings = globalSettings.parse({ ...saved.data, codex: preference === windowsStore ? windowsStore : codexPreference(resolved),
    ...(values['allow-desktop-delivery'] ? { allowDesktopDelivery: true } : {}),
    ...(values['allow-background-steer'] ? { allowBackgroundSteer: true } : {}),
    ...(values['allow-write'] ? { allowWrite: true } : {}),
    ...(values['allow-auto-review'] ? { allowAutoReview: true } : {}) });
  if (settings.allowAutoReview && !settings.allowWrite) throw Error('--allow-auto-review 需要先启用 --allow-write');
  if (settings.allowBackgroundSteer && !settings.allowDesktopDelivery) throw Error('后台引导需要先启用 --allow-desktop-delivery');
  if (values['enable-experiment-wait'] && !settings.allowBackgroundSteer) throw Error('实验等待需要启用 --allow-background-steer');
  if (values['allow-background-steer']) {
    const hookFile = path.join(desktopHome(), 'hooks.json');
    checkPath(hookFile, desktopHome());
    const before = jsonFile(hookFile);
    const hooks = { ...before.data.hooks };
    if (before.data.hooks !== undefined && (!before.data.hooks || typeof before.data.hooks !== 'object' || Array.isArray(before.data.hooks)))
      throw Error('无法合并已有的 Codex hooks 配置');
    const script = fileURLToPath(new URL('./desktop-steer-hook.ts', import.meta.url));
    const quote = (arg: string) => {
      if (process.platform !== 'win32') return "'" + arg.replaceAll("'", "'\\''") + "'";
      if (/["%`$!\r\n]/.test(arg)) throw Error('安装路径含 shell 特殊字符，请为 hook 选择常规安装路径');
      return '"' + arg.replaceAll('\\', '/') + '"';
    };
    const oldCommand = [process.execPath, script, file].map(quote).join(' ');
    // Windows PowerShell 把引号开头的可执行路径当成字符串。保留盘符或 UNC 前缀在引号外，
    // 这样 PowerShell 和 cmd 都能直接启动同一个绝对路径，参数仍逐个引用。
    const command = process.platform === 'win32'
      ? oldCommand.replace(/^"([A-Za-z]:\/|\/\/)/, '$1"')
      : oldCommand;
    for (const event of ['PostToolUse','Stop','PreCompact','PostCompact']) {
      const groups = hooks[event] ?? [];
      if (!Array.isArray(groups)) throw Error('已有 hook 的事件配置格式不正确：' + event);
      const entry = (cmd: string) => ({ hooks: [{ type: 'command', command: cmd, timeout: 5,
        ...(event === 'PostToolUse' ? { additionalContextLimit: 8192 } : {}) }] });
      const keep = groups.filter(group => command === oldCommand || !isDeepStrictEqual(group, entry(oldCommand)));
      if (!keep.some(group => group.hooks?.some((h: {command?: string}) => h.command === command)))
        keep.push(entry(command));
      hooks[event] = keep;
    }
    save(before, { ...before.data, hooks }, true);
    console.log('请在 Codex /hooks 中核对并信任 AGY 的 PostToolUse、Stop、PreCompact 与 PostCompact 命令。');
  }
  let local: ReturnType<typeof jsonFile> | undefined, localName: string | undefined;
  if (values['migrate-project']) {
    const project = realpathSync.native(path.resolve(values['migrate-project']));
    const localPath = path.join(project, '.agents', 'mcp_config.json');
    checkPath(localPath, project);
    local = jsonFile(localPath);
    localName = projectServerName(project);
    const old = local.data.mcpServers?.[localName];
    if (old) {
      if (old.command !== process.execPath || old.args?.length !== 2 || old.args[0] !== main ||
        typeof old.args[1] !== 'string' || !path.isAbsolute(old.args[1]) || old.disabled ||
        Object.keys(old).some(k => !['command','args','timeoutSeconds','disabled'].includes(k)))
        throw Error('仅能迁移本安装器创建并启用的项目注册，请核实该项目配置');
      const configFile = realpathSync.native(old.args[1]);
      const profile = readConfig(configFile);
      if (inside(project, configFile) || !profile.projectDir || path.relative(profile.projectDir, project) !== '')
        throw Error('私有配置与项目不匹配');
      const database = path.join(profile.stateDir, 'swarm.sqlite');
      if (existsSync(database)) {
        const db = new DatabaseSync(database, { readOnly: true });
        try {
          if (db.prepare("SELECT 1 FROM tasks WHERE state NOT IN ('failed','completed','interrupted') LIMIT 1").get() ||
              db.prepare('SELECT 1 FROM workers WHERE goalSlot LIMIT 1').get())
            throw Error('请先完成或中断项目里的待办任务和 Goal，再迁移服务');
        } finally { db.close(); }
      }
      const previous = settings.profiles.find(p => profile.resumeThread ? p.threadId === profile.resumeThread :
        !p.threadId && path.relative(p.projectDir, project) === '');
      if (previous && previous.file !== configFile) throw Error('这个目标已有其他私有配置，请先核对');
      if (!previous) settings.profiles.push({ file: configFile, projectDir: project, threadId: profile.resumeThread });
      const localSkill = path.join(project, '.agents', 'skills', 'research-orchestration');
      checkPath(path.join(localSkill, 'SKILL.md'), project);
      if (existsSync(path.join(localSkill, 'SKILL.md'))) installSkill(localSkill);
    } else if (!settings.profiles.some(p => path.relative(p.projectDir, project) === '')) throw Error('找不到可迁移的项目注册');
  }
  installSkill(skill);
  save(saved, settings);
  if (values['enable-experiment-wait']) installExperimentWait(file);
  save(registry, { ...registry.data, mcpServers: { ...registry.data.mcpServers,
    [globalName]: { ...entry, command: process.execPath, args: [main, '--global', file], timeoutSeconds: 180 },
  } }, true);
  if (local && localName && local.data.mcpServers?.[localName]) {
    const servers = { ...local.data.mcpServers };
    delete servers[localName];
    save(local, { ...local.data, mcpServers: servers }, true);
  }
  console.log('全局 MCP ' + globalName + '\nAGY 注册 ' + registryPath + '\n桥接配置 ' + file);
}
