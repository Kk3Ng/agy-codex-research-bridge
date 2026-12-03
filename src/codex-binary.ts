import { execFile } from 'node:child_process';
import { statSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const execute = promisify(execFile);
export const windowsStore = 'windows-store';
const packagedCli = /[\\/]WindowsApps[\\/]OpenAI\.Codex_\d+(?:\.\d+){3}_(?:x64|x86|arm64|neutral)__2p2nqsd0c76g0[\\/]app[\\/]resources[\\/]codex\.exe$/i;

export function codexPreference(binary: string) {
  return process.platform === 'win32' && path.isAbsolute(binary) && packagedCli.test(binary) ? windowsStore : binary;
}

export async function resolveCodexBinary(preference: string) {
  if (preference !== windowsStore) return preference;
  if (process.platform !== 'win32') throw Error('windows-store 需要 Windows');
  const shell = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  // 查询当前用户已登记的包。旧目录可能仍存在，也可能仍有进程从旧版本运行。
  const query = "[Console]::OutputEncoding = [Text.UTF8Encoding]::new(); " +
    "Get-AppxPackage -Name OpenAI.Codex -ErrorAction Stop | Where-Object PackageFamilyName -eq 'OpenAI.Codex_2p2nqsd0c76g0' | Select-Object -First 1 -ExpandProperty InstallLocation";
  const { stdout } = await execute(shell, ['-NoProfile', '-NonInteractive', '-Command', query],
    { windowsHide: true, timeout: 10000, encoding: 'utf8' });
  const location = stdout.trim();
  const binary = path.join(location, 'app', 'resources', 'codex.exe');
  if (!path.isAbsolute(location) || !statSync(binary, { throwIfNoEntry: false })?.isFile())
    throw Error('未找到当前用户的 Codex 商店版命令行，请确认桌面应用安装完成，或通过 --codex 指定独立 CLI');
  return binary;
}

export async function discoverCodexBinary() {
  const windows = process.platform === 'win32';
  try {
    const { stdout } = await execute(windows ? 'where.exe' : 'which', [windows ? 'codex.exe' : 'codex'], { windowsHide: true });
    const first = stdout.trim().split(/\r?\n/)[0];
    if (path.isAbsolute(first)) return codexPreference(first);
  } catch { /* PATH 中可能没有桌面附带的 CLI。 */ }
  if (windows) {
    try { await resolveCodexBinary(windowsStore); return windowsStore; }
    catch { /* 安装器也支持稍后配置 CLI。 */ }
  }
}
