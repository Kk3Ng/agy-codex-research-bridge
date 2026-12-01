import { expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { projectServerName, readConfig } from '../src/config.ts';

it('默认使用 AGY 项目；自定义目录和原 Thread 可独立切换，切回后沿用原状态', () => {
  const temp = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'agy-project-')));
  const project = path.join(temp, 'project'), data = path.join(temp, 'data');
  const desktop = path.join(temp, 'desktop'), control = path.join(temp, 'control');
  const custom = path.join(project, '.agents'), registry = path.join(custom, 'mcp_config.json');
  const setup = path.resolve(import.meta.dirname, '../scripts/setup.ts');
  const run = (...args: string[]) => execFileSync(process.execPath, [setup, '--install-dir', control, ...args], {
    cwd: project, env: { ...process.env, INIT_CWD: project, CODEX_HOME: desktop }, stdio: 'pipe',
  });
  const get = () => {
    const registered = JSON.parse(readFileSync(registry, 'utf8'));
    expect(registered.mcpServers.other).toEqual({ command: 'other' });
    return readConfig(registered.mcpServers[projectServerName(project)].args[1]);
  };
  try {
    mkdirSync(custom, { recursive: true });
    mkdirSync(data);
    mkdirSync(desktop);
    writeFileSync(registry, JSON.stringify({ mcpServers: { other: { command: 'other' } } }));
    run();
    const original = get();
    expect(original).toMatchObject({ allowWrite: false, allowGpu: false, allowAutoReview: false });
    expect(original.roots).toEqual([project]);
    expect(original.resumeThread).toBeUndefined();
    expect(existsSync(path.join(project, 'worker-a'))).toBe(false);
    // 模拟旧版生成的项目注册与可手动导入的片段。
    const service = projectServerName(project);
    const registered = JSON.parse(readFileSync(registry, 'utf8'));
    const oldEntry = registered.mcpServers[service];
    const fragment = path.join(path.dirname(oldEntry.args[1]), 'mcp-entry.json');
    writeFileSync(fragment, JSON.stringify({ mcpServers: { 'hybrid-research': oldEntry } }));
    delete registered.mcpServers[service];
    registered.mcpServers['hybrid-research'] = { ...oldEntry, disabled: true };
    writeFileSync(registry, JSON.stringify(registered));
    run();
    const migrated = JSON.parse(readFileSync(registry, 'utf8')).mcpServers;
    expect(migrated[service]).toMatchObject({ disabled: true, args: oldEntry.args });
    expect(migrated['hybrid-research']).toBeUndefined();
    expect(JSON.parse(readFileSync(fragment, 'utf8')).mcpServers[service]).toEqual(oldEntry);
    expect(get()).toEqual(original);
    expect(projectServerName(data)).not.toBe(service);
    const id = randomUUID();
    run('--workdir', data, '--resume-thread', 'codex://threads/' + id);
    const attached = get();
    expect(attached).toMatchObject({ roots: [data], resumeThread: id, codexHome: desktop });
    expect(attached.stateDir).not.toBe(original.stateDir);
    run();
    expect(get()).toEqual(attached);
    expect(() => run('--resume-thread', 'latest')).toThrow();
    expect(get()).toEqual(attached);
    run('--new-thread');
    expect(get().roots).toEqual([data]);
    expect(get().resumeThread).toBeUndefined();
    run('--workdir', project);
    expect(get()).toEqual(original);
    run('--allow-write', '--allow-gpu-control');
    expect(get()).toMatchObject({ stateDir: original.stateDir, allowWrite: true, allowGpu: false, allowGpuControl: true });
    run('--allow-gpu', '--allow-auto-review');
    run();
    expect(get()).toEqual({ ...original, allowWrite: true, allowGpu: true, allowGpuControl: true, allowAutoReview: true });
    run('--codex', process.execPath);
    expect(get()).toMatchObject({ codex: process.execPath, stateDir: original.stateDir });
  } finally { rmSync(temp, { recursive: true, force: true }); }
});

it('旧 .swarm 安装支持权限参数，遇到旧注册项时给出迁移提示并保留原文件', () => {
  const temp = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'agy-legacy-')));
  const setup = path.resolve(import.meta.dirname, '../scripts/setup.ts');
  const legacy = path.join(temp, '.swarm');
  const run = (...args: string[]) => execFileSync(process.execPath, [setup, ...args], { cwd: temp, stdio: 'pipe' });
  try {
    run(legacy, '--allow-write');
    const file = path.join(legacy, 'bridge.json');
    const cfg = readConfig(file);
    expect(cfg).toMatchObject({ allowWrite: true, allowGpu: false });
    run(legacy, '--allow-gpu');
    expect(readConfig(file)).toEqual({ ...cfg, allowGpu: true });
    const project = path.join(temp, 'project');
    mkdirSync(path.join(project, '.agents'), { recursive: true });
    const registration = path.join(project, '.agents', 'mcp_config.json');
    const old = readFileSync(path.join(legacy, 'mcp-entry.json'), 'utf8');
    writeFileSync(registration, old);
    expect(() => run('--project', project, '--install-dir', path.join(temp, 'control'), '--allow-write'))
      .toThrow('检测到旧 .swarm/bridge.json');
    expect(readFileSync(registration, 'utf8')).toBe(old);
  } finally { rmSync(temp, { recursive: true, force: true }); }
});
