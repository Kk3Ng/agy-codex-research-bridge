import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { z } from 'zod';
import { parse as parseToml } from 'smol-toml';
import { codexPreference, windowsStore } from './codex-binary.ts';

const absolute = z.string().refine(path.isAbsolute, '需要绝对路径');
export const defaultWorkerHome = () => path.join(homedir(), '.hybrid-research-swarm', 'codex-home');
export const desktopHome = () => path.resolve(process.env.CODEX_HOME || path.join(homedir(), '.codex'));
export function desktopWindowsSandbox() {
  const file = path.join(desktopHome(), 'config.toml');
  let contents: string;
  try { contents = readFileSync(file, 'utf8'); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return; throw e; }
  try {
    const value = z.object({ windows: z.object({ sandbox: z.enum(['unelevated', 'elevated', 'mxc']) }) })
      .safeParse(parseToml(contents.replace(/^\uFEFF/, '')));
    return value.success ? value.data.windows.sandbox : undefined;
  } catch { throw Error('无法解析桌面 config.toml 的 windows.sandbox，请检查 Windows 沙箱配置'); }
}
export function projectServerName(project: string) {
  const real = realpathSync.native(project);
  const key = process.platform === 'win32' ? real.toLowerCase() : real;
  return 'hybrid-research-' + createHash('sha256').update(key).digest('hex').slice(0, 12);
}
export const threadId = z.string().regex(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i);
export function parseThreadLink(value: string) {
  const id = value.trim().replace(/^codex:\/\/threads\//i, '');
  if (!threadId.safeParse(id).success) throw Error('threadId 需要完整 UUID 或 codex://threads/<UUID> 链接');
  return id.toLowerCase();
}
export const approvalsReviewer = z.enum(['user', 'auto_review']);
export type ApprovalsReviewer = z.infer<typeof approvalsReviewer>;
export const workerSpeed = z.enum(['normal', 'fast']);
export type WorkerSpeed = z.infer<typeof workerSpeed>;
export const runtimeChanges = z.object({
  gpuEnabled: z.boolean().optional(),
  maxConcurrent: z.number().int().min(1).max(32).optional(),
  maxQueue: z.number().int().min(0).max(1000).optional(),
  defaultTaskSeconds: z.number().int().positive().max(604800).nullable().optional(),
}).strict();
export type RuntimeChanges = z.infer<typeof runtimeChanges>;
const settings = z
  .object({
    codex: z.string().min(1).default('codex').transform(codexPreference),
    codexHome: absolute.default(defaultWorkerHome),
    resumeThread: threadId.optional(),
    projectDir: absolute.optional(),
    stateDir: absolute,
    roots: z.array(absolute).min(1),
    allowWrite: z.boolean().default(false),
    allowAutoReview: z.boolean().default(false),
    allowGpu: z.boolean().default(false),
    allowGpuControl: z.boolean().default(false),
    maxConcurrent: z.number().int().min(1).max(32).default(2),
    maxQueue: z.number().int().min(0).max(1000).default(8),
    maxTasks: z.number().int().positive().optional(),
    maxTaskSeconds: z.number().int().positive().max(604800).optional(),
    allowGoals: z.boolean().default(false),
    humanApprovalSeconds: z.number().int().min(5).max(600).optional(),
  })
  .strict();
export type Config = z.infer<typeof settings>;
export function inside(root: string, candidate: string) {
  const rel = path.relative(root, candidate);
  return !rel || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
}
export function overlaps(a: string, b: string) {
  return inside(a, b) || inside(b, a);
}
// 首次安装时目标可能还不存在，先解析已有父目录中的链接。
function canonicalLocation(p: string): string {
  if (existsSync(p)) return realpathSync.native(p);
  const parent = path.dirname(p);
  if (parent === p) throw Error('目录所在的卷不存在');
  return path.join(canonicalLocation(parent), path.basename(p));
}
export function workerHome(location: string) {
  if (!path.isAbsolute(location)) throw Error('Worker 的 Codex 目录必须使用绝对路径');
  const home = canonicalLocation(path.resolve(location));
  const desktop = [path.join(homedir(), '.codex'), process.env.CODEX_HOME].filter((p): p is string => !!p);
  if (desktop.some((p) => overlaps(canonicalLocation(path.resolve(p)), home))) {
    throw Error('Worker 的 Codex 目录必须与桌面 Codex 目录分开');
  }
  return home;
}
export function prepareWorkerHome(location: string, resumeThread?: string) {
  if (resumeThread) {
    threadId.parse(resumeThread);
    return realpathSync.native(location);
  }
  const home = workerHome(location);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  return workerHome(home);
}
export function checkedPath(root: string, candidate: string) {
  if (!inside(root, candidate)) throw Error('路径越界');
  let part = root;
  for (const segment of path.relative(root, candidate).split(path.sep).filter(Boolean)) {
    part = path.join(part, segment);
    if (lstatSync(part).isSymbolicLink()) throw Error('符号链接或目录联接不属于可索引路径');
  }
  const real = realpathSync.native(candidate);
  if (!inside(root, real)) throw Error('路径越界');
  return real;
}
export function readConfig(file: string): Config {
  return validateConfig(JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')), file);
}
export function validateConfig(input: unknown, file: string): Config {
  const c = settings.parse(input);
  if (c.codex !== 'codex' && c.codex !== windowsStore && !path.isAbsolute(c.codex)) throw Error('codex 必须是绝对路径、codex 或 windows-store');
  c.roots = c.roots.map((p) => realpathSync.native(p));
  if (c.roots.some((p) => !statSync(p).isDirectory())) throw Error('工作目录必须存在');
  mkdirSync(c.stateDir, { recursive: true, mode: 0o700 });
  c.stateDir = realpathSync.native(c.stateDir);
  c.codexHome = c.resumeThread ? realpathSync.native(c.codexHome) : workerHome(c.codexHome);
  if (overlaps(c.codexHome, c.stateDir) || c.roots.some((p) =>
    overlaps(c.codexHome, p) || overlaps(canonicalLocation(desktopHome()), p))) {
    throw Error('Worker 的 Codex 目录须与研究目录和调度库分开');
  }
  const protectCode = !c.projectDir || c.allowWrite;
  if (
    c.roots.some(
      (p) =>
        overlaps(p, c.stateDir) ||
        inside(p, realpathSync.native(file)) ||
        (protectCode && ['src', 'scripts', 'node_modules'].some((d) =>
          overlaps(p, path.resolve(import.meta.dirname, '..', d)),
        )),
    )
  ) {
    throw Error('研究根目录须与服务代码、配置文件和状态目录隔离');
  }
  return c;
}
export function workspace(c: Config, cwd: string) {
  if (!path.isAbsolute(cwd)) throw Error('cwd 必须是绝对路径');
  const root = c.roots.find((r) => inside(r, cwd));
  if (!root) throw Error('工作目录越界');
  const real = checkedPath(root, path.resolve(cwd));
  if (!statSync(real).isDirectory()) throw Error('工作目录必须是目录');
  return real;
}
export function redact(s: string) {
  return s
    .replace(/-----BEGIN [^\n]*PRIVATE KEY-----[\s\S]*?-----END [^\n]*PRIVATE KEY-----/g, '[已脱敏]')
    .replace(/\b(?:sk-[\w-]{12,}|AIza[\w-]{20,}|gh[pousr]_[\w]{12,}|ya29\.[\w.-]+)\b/g, '[已脱敏]')
    .replace(/(Bearer\s+)[^\s"']+/gi, '$1[已脱敏]')
    .replace(
      /((?:[\w-]*(?:token|password|secret|api[_-]?key))["']?\s*[:=]\s*["']?)[^\s,"'}]+/gi,
      '$1[已脱敏]',
    );
}
export const message = (error: unknown) => redact(error instanceof Error ? error.message : String(error));
