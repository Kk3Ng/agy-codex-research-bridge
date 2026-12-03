import { expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { codexPreference, resolveCodexBinary, windowsStore } from '../src/codex-binary.ts';
import { AppClient } from '../src/protocol.ts';

const query = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async importOriginal => {
  const original = await importOriginal<typeof import('node:child_process')>();
  const wrapper = Object.assign(vi.fn(), { [promisify.custom]: query });
  return { ...original, execFile: wrapper };
});

it('独立 CLI 路径、其他发行方和 PATH 命令保持原选择', async () => {
  for (const value of ['codex', process.execPath, 'D:/tools/codex.exe',
    'D:/WindowsApps/OpenAI.Codex_1.2.3.4_x64__other/app/resources/codex.exe']) {
    expect(codexPreference(value)).toBe(value);
    expect(await resolveCodexBinary(value)).toBe(value);
  }
  expect(query).not.toHaveBeenCalled();
});

it.runIf(process.platform === 'win32')('老配置按当前用户的商店注册解析；旧目录仍存在时也跟随更新，包暂不可用时可重试', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'store-cli-'));
  try {
    const packages = ['1.0.0.0', '1.1.0.0'].map(version =>
      path.join(dir, 'WindowsApps', 'OpenAI.Codex_' + version + '_x64__2p2nqsd0c76g0'));
    const binaries = packages.map(location => {
      const resources = path.join(location, 'app', 'resources');
      mkdirSync(resources, { recursive: true });
      const file = path.join(resources, 'codex.exe');
      writeFileSync(file, '');
      return file;
    });
    const client = new AppClient(binaries[0], dir, '00000000-0000-4000-8000-000000000000');
    expect(client.binary).toBe(windowsStore);
    query.mockResolvedValueOnce({ stdout: packages[0] }).mockResolvedValueOnce({ stdout: packages[1] });
    expect(await resolveCodexBinary(client.binary)).toBe(binaries[0]);
    expect(await resolveCodexBinary(client.binary)).toBe(binaries[1]);
    query.mockResolvedValueOnce({ stdout: '' }).mockRejectedValueOnce(Error('second lookup'));
    await expect(client.connect()).rejects.toThrow('未找到');
    await expect(client.connect()).rejects.toThrow('second lookup');
    await client.stop();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
