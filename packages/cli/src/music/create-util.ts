/** Shared helpers of `acp music-create`: path recording identical to scripts/music_make_song.py `rel()`, Python `str.strip()`, BOM-safe JSON reads,
 * atomic writes, local-time stamps and the defaults file. Nothing here talks to a model, the Runtime or the network. */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MusicCreateDefaults } from '@acp/contract/music';
import { PlatformError } from '@acp/contract';
import { machineConfig } from '../machine-config.ts';

/** Real path of this checkout (Python: ROOT = Path(__file__).resolve().parent.parent). */
export const REPO_ROOT = realpathSync.native(fileURLToPath(new URL('../../../../', import.meta.url)));

export const toPosix = (p: string): string => p.replaceAll('\\', '/');
export const sha256 = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex');
export const sha256File = (path: string): string => sha256(readFileSync(path));

/** A refusal: the input or a rule said no (exit 2). `fix` tells the caller what to do next. */
export const refuse = (message: string, fix: string): never => { throw new PlatformError('VALIDATION_FAILED', message, fix, 422); };

/** Python Path.resolve() (non-strict): the real path of the longest existing prefix (junctions and symlinks resolved) plus the remaining segments. */
export function pyResolve(path: string): string {
  const absolute = resolve(path), rest: string[] = [];
  let current = absolute;
  for (;;) {
    try {
      const real = realpathSync.native(current);
      return rest.length ? resolve(real, ...[...rest].reverse()) : real;
    } catch {
      const parent = dirname(current);
      if (parent === current) return absolute;
      rest.push(basename(current));
      current = parent;
    }
  }
}

/** The path as the Python script records it: relative posix when under the checkout, otherwise the absolute posix path (junctions resolved first). */
export function rel(path: string, repo: string = REPO_ROOT): string {
  const resolved = toPosix(pyResolve(path)), base = toPosix(repo).replace(/\/+$/, '');
  const fold = (s: string) => process.platform === 'win32' ? s.toLowerCase() : s;
  if (fold(resolved) === fold(base)) return '.';
  if (fold(resolved).startsWith(fold(base) + '/')) return resolved.slice(base.length + 1);
  return resolved;
}
/** Inverse of rel(): a recorded path back to a native absolute path. */
export const fromRecorded = (recorded: string, repo: string = REPO_ROOT): string => isAbsolute(recorded) ? recorded : resolve(repo, recorded);
/** Normalized key for comparing two paths (real path, posix, case-folded on Windows). */
export const pathKey = (path: string): string => { const p = toPosix(pyResolve(path)); return process.platform === 'win32' ? p.toLowerCase() : p; };

/** Python str.strip() whitespace: JS trim() differs on \uFEFF (JS strips, Python keeps) and on \x1c-\x1f and \x85 (Python strips, JS keeps). */
const PY_WHITESPACE = new Set<string>([
  ...[0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x1c, 0x1d, 0x1e, 0x1f, 0x20, 0x85, 0xa0, 0x1680, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000],
  ...Array.from({ length: 11 }, (_, i) => 0x2000 + i), // U+2000..U+200A
].map(code => String.fromCodePoint(code)));
export function pyStrip(text: string): string {
  let start = 0, end = text.length;
  while (start < end && PY_WHITESPACE.has(text[start]!)) start++;
  while (end > start && PY_WHITESPACE.has(text[end - 1]!)) end--;
  return text.slice(start, end);
}
/** Python str.splitlines() line boundaries. */
export const pySplitLines = (text: string): string[] => {
  const lines = text.split(/\r\n|[\n\r\v\f\x1c\x1d\x1e\x85\u2028\u2029]/);
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  return lines;
};
/** Python f"{x:.2f}": exact binary value, ties (only x = odd/8 can tie at 2 decimals) round half to even; JS toFixed rounds those ties up. */
export function pyFixed2(x: number): string {
  const eighths = x * 8;
  if (Number.isFinite(x) && Number.isInteger(eighths) && Math.abs(eighths % 2) === 1) {
    const floor = Math.floor(x * 100);
    return ((floor % 2 === 0 ? floor : floor + 1) / 100).toFixed(2);
  }
  return x.toFixed(2);
}

/** Reads JSON, tolerating one UTF-8 BOM (Python: encoding utf-8-sig). */
export function readJson(path: string): any {
  const raw = readFileSync(path, 'utf8');
  return JSON.parse(raw.charCodeAt(0) === 0xFEFF ? raw.slice(1) : raw);
}
export const tryReadJson = (path: string): any | undefined => { try { return readJson(path); } catch { return undefined; } };
/** Text exactly as stored (no BOM removal, like Python read_text(encoding='utf-8')). */
export const readText = (path: string): string => readFileSync(path, 'utf8');

/** Write-to-temp then rename: UTF-8 without BOM, LF, never a half-written file. */
export function writeFileAtomic(path: string, data: string | Buffer): string {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${Date.now().toString(36)}.tmp`;
  try { writeFileSync(tmp, data); renameSync(tmp, path); }
  catch (e) { try { rmSync(tmp, { force: true }); } catch { /* best effort */ } throw e; }
  return path;
}
/** JSON.stringify(v,null,2)+'\n' (the Python script wrote json.dumps(v, ensure_ascii=False, indent=2) + '\n'). */
export const jsonText = (value: unknown): string => JSON.stringify(value, null, 2) + '\n';
export const writeJsonAtomic = (path: string, value: unknown): string => writeFileAtomic(path, jsonText(value));

export function canonical(value: any): any {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(k => [k, canonical(value[k])]));
  return value;
}
export function deepEqual(a: unknown, b: unknown): boolean { return JSON.stringify(canonical(a)) === JSON.stringify(canonical(b)); }

const two = (n: number) => String(n).padStart(2, '0');
/** Python datetime.now().astimezone().isoformat(timespec='seconds'): local time with the UTC offset. */
export function localIsoSeconds(d: Date): string {
  const offset = -d.getTimezoneOffset(), sign = offset >= 0 ? '+' : '-', abs = Math.abs(offset);
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}T${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}${sign}${two(Math.floor(abs / 60))}:${two(abs % 60)}`;
}
/** The default seed: local date YYYYMMDD followed by 01 (the Python script used the local date, not UTC). */
export const localDateSeed = (d: Date): number => Number(`${d.getFullYear()}${two(d.getMonth() + 1)}${two(d.getDate())}01`);

// ---- defaults and flags --------------------------------------------------------------------------------------------------------------
export const defaultsPath = (repo: string = REPO_ROOT): string => resolve(repo, 'docs', 'music-create-defaults.json');
export function loadDefaults(repo: string = REPO_ROOT): ReturnType<typeof MusicCreateDefaults.parse> {
  const path = defaultsPath(repo);
  if (!existsSync(path)) return refuse(`缺少默认值文件 ${path}`, '恢复 docs/music-create-defaults.json');
  const parsed = MusicCreateDefaults.safeParse(readJson(path));
  if (!parsed.success) return refuse(`docs/music-create-defaults.json 不符合契约：${parsed.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('；')}`, '核对 MusicCreateDefaults 契约（acp schema get MusicCreateDefaults）');
  return parsed.data;
}

export type Flags = Record<string, string | boolean>;
export function flagString(flags: Flags, name: string): string | undefined {
  const v = flags[name];
  return typeof v === 'string' ? v : undefined;
}
export function requireFlag(flags: Flags, name: string): string {
  return flagString(flags, name) ?? refuse(`缺少 --${name}`, `加上 --${name} <值>`);
}
export function flagInt(flags: Flags, name: string): number | undefined {
  const v = flagString(flags, name);
  if (v === undefined) return undefined;
  if (!/^\d+$/.test(v) || !Number.isSafeInteger(Number(v))) return refuse(`--${name} 须为非负整数`, `如 --${name} 2`);
  return Number(v);
}
export const flagBool = (flags: Flags, name: string): boolean => flags[name] === true;

/** Dependencies every command accepts; tests inject them, the CLI uses the defaults. */
export interface MusicCreateDeps {
  repo?: string;
  now?: () => Date;
  env?: NodeJS.ProcessEnv;
}
export const defaultMusicCreateRunsDir = (deps?: MusicCreateDeps): string => join(machineConfig(deps?.env).dataDir, 'music-auto');
export const nowOf = (deps: MusicCreateDeps | undefined): Date => (deps?.now ?? (() => new Date()))();
export const repoOf = (deps: MusicCreateDeps | undefined): string => deps?.repo ?? REPO_ROOT;
