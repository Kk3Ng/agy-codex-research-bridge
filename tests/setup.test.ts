import { expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { readConfig } from '../src/config.ts';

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
    return readConfig(registered.mcpServers['hybrid-research'].args[1]);
  };
  try {
    mkdirSync(custom, { recursive: true });
    mkdirSync(data);
    mkdirSync(desktop);
    writeFileSync(registry, JSON.stringify({ mcpServers: { other: { command: 'other' } } }));
    run();
    const original = get();
    expect(original.roots).toEqual([project]);
    expect(original.resumeThread).toBeUndefined();
    expect(existsSync(path.join(project, 'worker-a'))).toBe(false);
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
  } finally { rmSync(temp, { recursive: true, force: true }); }
});
