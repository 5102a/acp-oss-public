import { appendFileSync, existsSync, lstatSync, mkdirSync, realpathSync, renameSync, statSync } from 'node:fs';
import { basename, delimiter, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { PlatformError } from '@acp/contract';
import type { CommandSpec } from './command-spec.ts';
import { machineConfig } from './machine-config.ts';
import { ensureSandbox, instanceNameOf, mcpIoRoot, sandboxDir } from './mcp-sandbox.ts';
import { bodyPathFields, flagPathMeta, positionalPathMeta, type PathMeta } from './path-kinds.ts';
import type { FinalizeContext } from './result-protocol.ts';
import { isMcpSurface, pathPolicyModeOf, PATH_POLICY_ENV, type PathPolicyMode } from './surface.ts';

/**
 * Host-path confinement of the MCP surface (docs/plans/mcp-capability-boundary-plan-20261107.md, A1). The MCP server marks both of its execution paths with ACP_SURFACE=mcp (surface.ts); this
 * module acts only when run-cli.ts hands it an environment that carries the marker, so a command typed in a shell is byte for byte what it was: no confinement, no sandbox, no new field.
 *
 * Two entry points, both called by run-cli.ts for every command: confineInvocation (the flags and positional arguments, right after the strict argument check) and confineBody (the parsed JSON
 * body, wrapped around the body reader). Both read the classification of path-kinds.ts (injectable here for tests) and judge every string with these rules:
 *
 *   refused in EVERY mode, before anything runs: a syntax that is never a legitimate path (NUL, file: URL, UNC and device namespaces, NTFS alternate data streams, drive-relative `C:x`,
 *     reserved DOS device names, a segment that ends in a dot or a space), the `exe` and `forbidden` kinds, and an invalid ACP_MCP_PATH_POLICY value.
 *     (All syntax rules apply to values at a classified path position. A string that merely looks like a path is refused outright only for a file: URL or a UNC / device prefix
 *     (unclassifiedHardReason); otherwise it is judged by the mode, below.)
 *   by mode (audit: a `path_policy_warnings` entry and the call runs unchanged; enforce: PATH_NOT_ALLOWED, exit 2, before anything runs):
 *     out_file / out_dir           inside the caller's own sandbox, or inside a `work_root` value of the same invocation
 *     in_file / in_dir (data)      inside the sandbox, the platform workspace (minus its protected places), or ACP_MCP_ALLOWED_ROOTS
 *     in_file / in_dir (authority) inside the root the entry names (default: the workspace); never the sandbox
 *     work_root                    strictly inside the platform workspace (or the root the entry names)
 *     rel_under_job_root           relative and never escaping
 *     a `..` segment               a violation at every classified path position (never trusted: links are resolved before `..` would be, so only the plain path is judged)
 *     unclassified                a string flag, positional argument or body string that LOOKS like a host path (drive path, leading slash, UNC, file:, `~/`, a `..` segment)
 *   Containment is judged on real paths: the nearest existing ancestor goes through realpath (junctions and symlinks count where they lead) and the not-yet-existing rest is appended.
 *   Relative values: a classified value other than a work root is a sandbox path (enforce rewrites it before dispatch, so an --out echo shows the sandbox path); an input that is not in
 *   the sandbox but exists relative to the working directory is a violation (the read would move to the sandbox); a work root is relative to the working directory.
 */

type Env = Readonly<Record<string, string | undefined>>;
type Json = Record<string, unknown>;

export type PathPolicySource = 'flag' | 'positional' | 'body';
export interface PathPolicyWarning {
  source: PathPolicySource;
  name: string;
  /** The classified kind, or `unclassified` for a value that only looks like a path. */
  kind: string;
  rule: string;
  /** What enforce does with it: refuse the call, or (relative outputs) rewrite the value into the sandbox. */
  would: 'refuse' | 'rewrite';
  /** The offending value, cut to 160 characters. */
  value?: string;
}

/** Where the classification comes from (path-kinds.ts by default); tests inject their own. */
export interface PathPolicyLookups {
  flagMeta(command: string, flag: string): PathMeta | undefined;
  positionalMeta(command: string, name: string): PathMeta | undefined;
  bodyFields(command: string): Readonly<Record<string, PathMeta>> | undefined;
}
export const DEFAULT_PATH_LOOKUPS: PathPolicyLookups = { flagMeta: flagPathMeta, positionalMeta: positionalPathMeta, bodyFields: bodyPathFields };

const AUDIT_FILE = 'path-policy-audit.jsonl';
const AUDIT_ROTATE_BYTES = 5 * 1024 * 1024;
const MAX_ENTRIES = 50;
const MAX_BODY_DEPTH = 64;
const MAX_BODY_STRINGS = 100_000;

// ---- path syntax -------------------------------------------------------------------------------------------------------------------------------

const RULE_TEXT: Readonly<Record<string, string>> = {
  nul_byte: '路径含空字符',
  file_url: 'file: URL 不是主机路径',
  unc_or_device_path: 'UNC 或设备命名空间路径（网络共享，或以 \\\\?\\、\\\\.\\ 开头）',
  alternate_data_stream: 'NTFS 备用数据流（路径里除盘符外不能有冒号）',
  drive_relative_path: '盘符相对路径（盘符后面没有分隔符）',
  reserved_device_name: 'Windows 保留设备名（CON、PRN、AUX、NUL、COM1-9、LPT1-9，带不带扩展名都算）',
  trailing_dot_or_space: '路径段以点或空格结尾',
  parent_segment: '路径含 .. 段',
  executable_not_allowed: '可执行文件参数不接受调用方指定，改用默认值',
  host_setting_not_allowed: '主机设置参数不接受调用方指定，改用默认值',
  outside_sandbox: '写出路径不在你的沙箱里（也不在本次调用自己的运行目录里）',
  outside_allowed_roots: '读取路径不在沙箱、平台工作区或 ACP_MCP_ALLOWED_ROOTS 之内',
  protected_location: '平台工作区里的受保护位置（数据库、配置、素材存储、密钥与凭据、日志、工具链、其他实例的沙箱、顶层状态文件）',
  relative_input_not_in_sandbox: '相对路径的输入文件改从沙箱读取，沙箱里没有这个文件',
  authority_in_sandbox: '权威文件不认沙箱：只认平台自己写出的位置',
  authority_outside_root: '权威文件不在它要求的平台目录里',
  work_root_outside_workspace: '运行目录不在平台工作区里（工作区的根目录本身也不行）',
  not_relative_under_job_root: '必须是相对路径，且不能跳出任务根目录',
  unresolvable_path: '路径无法解析（悬空链接、链接循环或无权限的目录）',
  unclassified_path: '这个值看起来是主机路径，但参数没有路径分类',
  relative_output_moves_to_sandbox: '相对路径的写出现在落在工作目录，切到 enforce 后会改落到沙箱',
  body_too_large_to_scan: '请求体嵌套太深或字符串太多，无法逐项检查',
};

/** Rules that are refused in every mode. */
const HARD_RULES: ReadonlySet<string> = new Set(['nul_byte', 'file_url', 'unc_or_device_path', 'alternate_data_stream', 'drive_relative_path', 'reserved_device_name', 'trailing_dot_or_space', 'executable_not_allowed', 'host_setting_not_allowed']);

export type UnsafePathRule = 'nul_byte' | 'file_url' | 'unc_or_device_path' | 'alternate_data_stream' | 'drive_relative_path' | 'reserved_device_name' | 'trailing_dot_or_space';
const RESERVED_DEVICE = /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[1-9¹²³]|LPT[1-9¹²³])$/i;

/** Why a value can never be a legitimate host path, or undefined when its syntax is acceptable. The same on every platform. */
export function unsafePathReason(raw: string): UnsafePathRule | undefined {
  if (raw.includes('\0')) return 'nul_byte';
  if (/^file:/i.test(raw)) return 'file_url';
  if (/^[\\/]{2}/.test(raw) || /^\\\?\?\\/.test(raw)) return 'unc_or_device_path';
  let rest = raw;
  if (/^[A-Za-z]:/.test(raw)) {
    if (!/^[A-Za-z]:[\\/]/.test(raw)) return 'drive_relative_path';
    rest = raw.slice(2);
  }
  if (rest.includes(':')) return 'alternate_data_stream';
  for (const segment of rest.split(/[\\/]+/)) {
    if (segment === '' || segment === '.' || segment === '..') continue;
    if (/[. ]$/.test(segment)) return 'trailing_dot_or_space';
    // Windows ignores trailing spaces in the base name: `con .txt` is the console device too.
    if (RESERVED_DEVICE.test(segment.split('.')[0]!.replace(/ +$/, ''))) return 'reserved_device_name';
  }
  return undefined;
}

const PARENT_SEGMENT = /(?:^|[\\/])\.\.(?:[\\/]|$)/;
export const hasParentSegment = (value: string): boolean => PARENT_SEGMENT.test(value);

/**
 * Whether an unclassified string LOOKS like a host path: an absolute drive path, a leading slash or backslash (so UNC too), `~/`, a `file:` URL, or a `..` path segment. http(s) URLs are not paths,
 * and neither is prose: a bare ellipsis (`wait...`, `a .. b`) has no separator beside its dots, and a value with a line break or beyond 2048 characters is text, not a path.
 */
export function looksLikeHostPath(value: string): boolean {
  if (value.length === 0 || value.length > 2048 || /[\r\n]/.test(value)) return false;
  if (/^https?:\/\//i.test(value)) return false;
  if (/^file:/i.test(value) || /^[A-Za-z]:[\\/]/.test(value) || /^[\\/]{2}/.test(value) || /^~[\\/]/.test(value)) return true;
  // One leading slash: a path when another separator follows (`/etc/passwd`, `/`), or a single segment without spaces that has an extension (`/x.json`).
  // A slash command and its words (`/做歌 继续`, `/做MV`) is prose.
  if (/^[\\/]/.test(value)) {
    const rest = value.slice(1);
    return rest === '' || /[\\/]/.test(rest) || (!/\s/.test(rest) && /\.[^.]+$/.test(rest));
  }
  return PARENT_SEGMENT.test(value);
}

/**
 * The syntax rules that hold for an unclassified value too, in every mode: a `file:` URL, a backslash UNC or device path (`\\server`, `\\?\`, `\\.\`) is never data. A forward `//x` counts as a
 * UNC path on a flag or positional argument, but not inside a body (where it is more often a comment or a protocol-relative link).
 */
export function unclassifiedHardReason(value: string, source: PathPolicySource): UnsafePathRule | undefined {
  if (/^file:/i.test(value)) return 'file_url';
  if (/^\\\\/.test(value) || (source !== 'body' && /^[\\/]{2}/.test(value))) return 'unc_or_device_path';
  return undefined;
}

// ---- containment -------------------------------------------------------------------------------------------------------------------------------

const normalizeCase = (path: string): string => (process.platform === 'win32' ? path.toLowerCase() : path);
const withoutVerbatimPrefix = (path: string): string => (/^\\\\\?\\[A-Za-z]:\\/.test(path) ? path.slice(4) : path);

function trimTrailingSeparators(path: string): string {
  const root = parse(path).root;
  let out = path;
  while (out.length > root.length && /[\\/]$/.test(out)) out = out.slice(0, -1);
  return out;
}

/** Whether `candidate` is `root` or below it (separator boundary, case-insensitive on Windows). Both must already be absolute real paths. */
export function isInside(root: string, candidate: string): boolean {
  const base = normalizeCase(trimTrailingSeparators(root)), value = normalizeCase(trimTrailingSeparators(candidate));
  if (value === base) return true;
  return value.startsWith(base.endsWith(sep) ? base : base + sep);
}

/**
 * The real path of an absolute path that may not exist yet: the nearest existing ancestor goes through realpath (a junction or symlink is followed to where it leads) and the rest is appended.
 * Undefined when that cannot be settled: a dangling link (writing through it would land elsewhere), a loop, or a folder that cannot be read. A caller treats undefined as outside.
 */
export function realResolve(path: string): string | undefined {
  let current = resolve(path);
  const tail: string[] = [];
  for (let guard = 0; guard < 4096; guard++) {
    try { return join(withoutVerbatimPrefix(realpathSync.native(current)), ...[...tail].reverse()); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return undefined;
      let exists = true;
      try { lstatSync(current); } catch { exists = false; }
      if (exists) return undefined;
      const parent = dirname(current);
      if (parent === current) return undefined;
      tail.push(basename(current));
      current = parent;
    }
  }
  return undefined;
}

// ---- the roots ---------------------------------------------------------------------------------------------------------------------------------

const DB_FILE = /\.(?:sqlite3?|db)(?:-wal|-shm|-journal)?$/i;
/** A folder with this name anywhere below a workspace root is never data an MCP caller reads: other instances' sandboxes (mcp-io), secrets, the material object store (materials-v2), OMP process receipts, toolchains. */
const PROTECTED_ANYWHERE: ReadonlySet<string> = new Set(['mcp-io', 'secrets', 'secret', 'materials-v2', 'local-omp-process-receipts', 'toolchains']);
/** Folders directly under a data root: configuration, releases (reachable only through the `releases` root), logs, DB backups, the legacy material store and upload staging, SOP operator files, service receipts and staging. */
const PROTECTED_TOP_LEVEL: ReadonlySet<string> = new Set(['config', 'releases', 'logs', 'backups', 'materials', 'uploads', 'sop', 'service_runs', 'service_staging', 'comfyui-staging']);
/** A path segment that names a credential or withheld material (`web-human-token`, `llm-secrets`, `listening-map.private.json`, `.env`, `id.pem`). */
const SECRET_SEGMENT = /(?:^|[-_.\s])(?:tokens?|credentials?|passwords?|secrets?|private|cookies?|api-?keys?)(?:[-_.\s]|$)|^\.env(?:\.|$)|\.(?:pem|pfx|p12|kdbx)$/i;
/** A path segment that names an operator or authority pin (`t8-supplied-abc-operator.json`, `t8-plan-authorities.json`). Not readable as plain data; an authority input may be one. */
const OPERATOR_SEGMENT = /(?:^|[-_.\s])(?:operators?|authorit(?:y|ies))(?:[-_.\s]|$)/i;

interface PolicyContext {
  env: Env;
  cwd: string;
  sandbox: string;
  sandboxReal: string;
  /** The folders a data read or a work root may be in: the data folder and `<repo>/runtime-data` (real paths). */
  workspace: readonly string[];
  /** Data roots whose top level is the Runtime's own state: the workspace folders plus `<repo>/runtime-data/canvas-node-v2-real`. */
  dataRoots: readonly string[];
  allowed: readonly string[];
  releases: string;
  receipts: readonly string[];
  /** configDir, releasesDir, serviceReceiptDir, stagingDir (real): nothing under them is plain data. */
  protectedDirs: readonly string[];
}

const realOr = (path: string): string => realResolve(path) ?? resolve(path);

function computeContext(env: Env): PolicyContext {
  const machine = machineConfig(env), runtimeData = join(machine.repoRoot, 'runtime-data');
  const workspace = [...new Set([realOr(machine.dataDir), realOr(runtimeData)])];
  const allowed: string[] = [];
  for (const entry of (env.ACP_MCP_ALLOWED_ROOTS ?? '').split(delimiter)) {
    const trimmed = entry.trim();
    if (trimmed && isAbsolute(trimmed) && unsafePathReason(trimmed) === undefined && !hasParentSegment(trimmed)) allowed.push(realOr(trimmed));
  }
  return {
    env, cwd: process.cwd(), sandbox: sandboxDir(env), sandboxReal: realOr(sandboxDir(env)), workspace,
    dataRoots: [...new Set([...workspace, realOr(join(runtimeData, 'canvas-node-v2-real'))])], allowed,
    releases: realOr(machine.releasesDir), receipts: [...new Set([realOr(machine.serviceReceiptDir), realOr(join(machine.dataDir, 'service_runs'))])],
    protectedDirs: [realOr(machine.configDir), realOr(machine.releasesDir), realOr(machine.serviceReceiptDir), realOr(machine.stagingDir)],
  };
}

const segmentsBelow = (root: string, path: string): string[] => relative(root, path).split(/[\\/]+/).filter(Boolean).map(segment => segment.toLowerCase());
const isFile = (path: string): boolean => { try { return !statSync(path).isDirectory(); } catch { return false; } };

/** Why a path below a workspace root is still off limits to a plain data read, or undefined. */
function dataProtection(ctx: PolicyContext, real: string): string | undefined {
  if (ctx.protectedDirs.some(dir => isInside(dir, real))) return 'platform_directory';
  for (const root of ctx.dataRoots) {
    if (!isInside(root, real)) continue;
    const segments = segmentsBelow(root, real);
    if (segments.length === 0) continue;
    if (PROTECTED_TOP_LEVEL.has(segments[0]!)) return 'protected_folder';
    if (segments.length === 1 && isFile(real)) return 'top_level_state_file';
    if (segments.some(segment => PROTECTED_ANYWHERE.has(segment) || SECRET_SEGMENT.test(segment) || OPERATOR_SEGMENT.test(segment))) return 'protected_name';
    if (DB_FILE.test(segments.at(-1)!)) return 'database_file';
  }
  return undefined;
}

/** What stays off limits to an authority input inside its root: databases, secrets and credentials, and the sandboxes. Configuration, policies and receipts are exactly what an authority input is. */
function authorityProtection(ctx: PolicyContext, real: string): string | undefined {
  for (const root of ctx.dataRoots) {
    if (!isInside(root, real)) continue;
    const segments = segmentsBelow(root, real);
    if (segments.some(segment => segment === 'mcp-io' || segment === 'secrets' || segment === 'secret' || SECRET_SEGMENT.test(segment))) return 'protected_name';
    if (DB_FILE.test(segments.at(-1) ?? '')) return 'database_file';
  }
  return undefined;
}

/** What stays off limits inside a folder the registrant added with ACP_MCP_ALLOWED_ROOTS: databases, secrets, other sandboxes and the platform's own configuration folders. */
function allowedRootProtection(ctx: PolicyContext, root: string, real: string): string | undefined {
  if (ctx.protectedDirs.some(dir => isInside(dir, real))) return 'platform_directory';
  const segments = segmentsBelow(root, real);
  if (segments.some(segment => segment === 'mcp-io' || segment === 'secrets' || segment === 'secret' || SECRET_SEGMENT.test(segment))) return 'protected_name';
  return DB_FILE.test(segments.at(-1) ?? '') ? 'database_file' : undefined;
}

/** The folders the fix texts name. */
export function describeAllowedRoots(env: Env): { sandbox: string; workspace: string[]; allowed: string[] } {
  const ctx = computeContext(env);
  return { sandbox: ctx.sandbox, workspace: [...ctx.workspace], allowed: [...ctx.allowed] };
}

// ---- judging one value -------------------------------------------------------------------------------------------------------------------------

interface Item { source: PathPolicySource; name: string; value: string; meta: PathMeta | undefined; apply: (value: string) => void }
/** rule: the violation, if any. rewrite: the sandbox-absolute value enforce hands to the command instead. real: the resolved path. sandboxed: the value the command will use lands in the sandbox. */
interface Verdict { rule?: string; rewrite?: string; real?: string; sandboxed?: boolean }

interface State {
  env: Env;
  mode: PathPolicyMode;
  ctx: PolicyContext;
  invocation: FinalizeContext;
  /** Real paths of the work_root values of this invocation that passed their own rule. */
  workRoots: string[];
  entries: PathPolicyWarning[];
  seen: Set<string>;
}
const STATES = new WeakMap<object, State>();

function stateOf(invocation: FinalizeContext, env: Env): State {
  const existing = STATES.get(invocation);
  if (existing) return existing;
  const mode = pathPolicyModeOf(env);
  if (mode === undefined)
    throw new PlatformError('VALIDATION_FAILED', `${PATH_POLICY_ENV} 的值无效：${JSON.stringify(env[PATH_POLICY_ENV])}`,
      `${PATH_POLICY_ENV} 只能是 audit 或 enforce（不设等同 audit）；写错的值不会被当成任何一档。由登记这个 MCP 的人改正后重启 MCP。`, 422);
  const state: State = { env, mode, ctx: computeContext(env), invocation, workRoots: [], entries: [], seen: new Set() };
  STATES.set(invocation, state);
  return state;
}

/** Only a table entry that really is a PathMeta counts (a flag called `constructor` must not find an inherited member). */
const metaOrUndefined = (value: unknown): PathMeta | undefined => (typeof value === 'object' && value !== null && Object.hasOwn(value, 'path_kind') && typeof (value as PathMeta).path_kind === 'string' ? value as PathMeta : undefined);

const isOutKind = (kind: string): boolean => kind === 'out_file' || kind === 'out_dir';
const isInKind = (kind: string): boolean => kind === 'in_file' || kind === 'in_dir';

/** Whether `real` is inside the root an authority input or a work root names (`workspace` when it names none). */
function inRoot(ctx: PolicyContext, root: string | undefined, real: string, trust: 'data' | 'authority', strict: boolean): boolean {
  if (root === 'releases') return isInside(ctx.releases, real) && authorityProtection(ctx, real) === undefined;
  if (root === 'service_receipts') return ctx.receipts.some(dir => isInside(dir, real));
  // A work root is a folder below a data root, never a data root itself (`runtime-data`, the data folder, `canvas-node-v2-real`): that would be the whole workspace.
  const same = (a: string, b: string): boolean => normalizeCase(trimTrailingSeparators(a)) === normalizeCase(trimTrailingSeparators(b));
  const below = ctx.workspace.some(dir => isInside(dir, real)) && (!strict || !ctx.dataRoots.some(dir => same(dir, real)));
  return below && (trust === 'authority' ? authorityProtection(ctx, real) : dataProtection(ctx, real)) === undefined;
}

function judge(item: Item, st: State, workRoots: readonly string[]): Verdict {
  const { meta, value } = item, { ctx } = st;
  // An empty string names nothing (no file, nothing to run).
  if (value === '') return {};
  if (!meta) return looksLikeHostPath(value) ? { rule: unclassifiedHardReason(value, item.source) ?? 'unclassified_path' } : {};
  const kind = meta.path_kind;
  if (kind === 'not_a_path') return {};
  if (kind === 'exe') return { rule: 'executable_not_allowed' };
  if (kind === 'forbidden') return { rule: 'host_setting_not_allowed' };
  // No classified flag reads a lone `-` as stdin or stdout (`--input-file -` is handled before judging): it is a file called `-`, judged like any relative path.
  const bad = unsafePathReason(value);
  if (bad) return { rule: bad };
  // A path under a job root is relative and never goes up (not even a `..` that comes back down: the segment is never trusted).
  if (kind === 'rel_under_job_root') return isAbsolute(value) || /^[\\/]/.test(value) || hasParentSegment(value) ? { rule: 'not_relative_under_job_root' } : {};
  if (hasParentSegment(value)) return { rule: 'parent_segment' };
  const out = isOutKind(kind), inKind = isInKind(kind), relativeGiven = !isAbsolute(value);
  let target = value, rewrite: string | undefined, rule: string | undefined;
  if (relativeGiven && kind !== 'work_root') {
    target = join(ctx.sandbox, value);
    if (st.mode === 'enforce') rewrite = target;
    // Today an input like this is read from the working directory; once enforced it is read from the sandbox, where the file is not.
    if (inKind && !existsSync(target) && existsSync(resolve(ctx.cwd, value))) rule = 'relative_input_not_in_sandbox';
  } else if (relativeGiven) target = resolve(ctx.cwd, value);
  const real = realResolve(target);
  if (real === undefined) return { rule: 'unresolvable_path' };
  const sandboxed = isInside(ctx.sandboxReal, real) && (!relativeGiven || st.mode === 'enforce');
  const done = (violation?: string): Verdict => ({ ...(violation ?? rule ? { rule: violation ?? rule } : {}), ...(rewrite ? { rewrite } : {}), real, ...(sandboxed ? { sandboxed } : {}) });
  if (out) {
    if (!(isInside(ctx.sandboxReal, real) || (workRoots.some(root => isInside(root, real)) && dataProtection(ctx, real) === undefined))) return done('outside_sandbox');
    // Audit leaves a relative output where the command puts it (the working directory); enforce moves it into the sandbox. Say so now, so the switch does not move files silently.
    if (relativeGiven && st.mode === 'audit' && !isInside(ctx.sandboxReal, resolve(ctx.cwd, value))) return done(rule ?? 'relative_output_moves_to_sandbox');
    return done();
  }
  if (inKind && meta.trust !== 'authority') {
    if (isInside(ctx.sandboxReal, real)) return done();
    if (ctx.workspace.some(root => isInside(root, real))) return done(dataProtection(ctx, real) === undefined ? undefined : 'protected_location');
    const root = ctx.allowed.find(candidate => isInside(candidate, real));
    if (root !== undefined) return done(allowedRootProtection(ctx, root, real) === undefined ? undefined : 'protected_location');
    return done('outside_allowed_roots');
  }
  if (inKind) {
    if (isInside(ctx.sandboxReal, real)) return done('authority_in_sandbox');
    return done(inRoot(ctx, meta.root, real, 'authority', false) ? undefined : 'authority_outside_root');
  }
  return done(inRoot(ctx, meta.root, real, 'data', true) ? undefined : 'work_root_outside_workspace');
}

const shorten = (value: string): string => (value.length > 160 ? `${value.slice(0, 157)}...` : value);
/** Audit-only rules where enforce does not refuse but rewrites the value into the sandbox. */
const REWRITE_RULES: ReadonlySet<string> = new Set(['relative_output_moves_to_sandbox']);
const warningOf = (item: Item, rule: string): PathPolicyWarning => ({ source: item.source, name: item.name, kind: item.meta?.path_kind ?? 'unclassified', rule, would: REWRITE_RULES.has(rule) ? 'rewrite' : 'refuse', value: shorten(item.value) });

function refusal(st: State, key: string, entries: readonly PathPolicyWarning[], hard: boolean): PlatformError {
  const { ctx } = st;
  const lines = entries.slice(0, 5).map(entry => `${entry.source === 'flag' ? '--' : ''}${entry.name}（${entry.kind}）：${RULE_TEXT[entry.rule] ?? entry.rule}`);
  const message = `acp ${key} 的路径参数${hard ? '被拒绝' : '不在 MCP 面允许的范围内'}：${lines.join('；')}${entries.length > 5 ? `；另有 ${entries.length - 5} 项` : ''}`;
  const roots = `沙箱 ${ctx.sandbox}；平台工作区 ${ctx.workspace.join('、')}${ctx.allowed.length ? `；ACP_MCP_ALLOWED_ROOTS ${ctx.allowed.join('、')}` : ''}`;
  const fix = hard
    ? `去掉或改正这些参数。路径不能含空字符、file: URL、UNC 与设备路径、冒号（备用数据流）、Windows 保留设备名、以点或空格结尾的路径段和 .. 段；可执行文件和主机设置类参数不接受调用方指定，直接用默认值。（${roots}）`
    : `写出的文件只能放在你自己的沙箱 ${ctx.sandbox} 里（相对路径会自动落在沙箱）；读取的数据文件只能来自沙箱、平台工作区${ctx.allowed.length ? '或 ACP_MCP_ALLOWED_ROOTS' : ''}；`
      + `权威文件（回执、权利声明、委托等）只认平台自己写出的位置，沙箱不算；运行目录只能在平台工作区之内。允许的位置：${roots}。需要别的位置时，有 shell 的会话直接运行 CLI，只挂 MCP 的智能体请用户处理。`;
  return PlatformError.fromEnvelope({ code: 'PATH_NOT_ALLOWED', message, fix, details: { violations: entries.slice(0, 20), mode: st.mode, sandbox: ctx.sandbox, workspace_roots: [...ctx.workspace], allowed_roots: [...ctx.allowed] } }, 422);
}

/**
 * Judges `items` (the work roots first, so an output may sit inside the run folder given beside it), then acts: a hard violation is refused in every mode; in enforce any violation is refused and
 * otherwise the rewrites are applied; in audit the violations only become warnings. Violations of an earlier call of the same invocation (flags, then body) are kept.
 */
function evaluate(st: State, key: string, items: readonly Item[], extra: readonly PathPolicyWarning[] = []): void {
  const verdicts = new Map<Item, Verdict>();
  const workRoots = [...st.workRoots];
  for (const item of items) {
    if (item.meta?.path_kind !== 'work_root') continue;
    const verdict = judge(item, st, []);
    verdicts.set(item, verdict);
    if (!verdict.rule && verdict.real !== undefined) workRoots.push(verdict.real);
  }
  st.workRoots = workRoots;
  const violations: PathPolicyWarning[] = [...extra];
  for (const item of items) {
    let verdict = verdicts.get(item);
    if (!verdict) { verdict = judge(item, st, workRoots); verdicts.set(item, verdict); }
    if (verdict.rule) violations.push(warningOf(item, verdict.rule));
  }
  const hard = violations.filter(entry => HARD_RULES.has(entry.rule));
  if (hard.length > 0) throw refusal(st, key, hard, true);
  if (st.mode === 'enforce') {
    if (violations.length > 0) throw refusal(st, key, violations, false);
    for (const item of items) {
      const verdict = verdicts.get(item)!;
      if (verdict.rewrite !== undefined) item.apply(verdict.rewrite);
    }
  }
  // The sandbox exists as soon as a value that the command will really use points into it (and, for an output, its folder, so the command can write there).
  for (const item of items) {
    const verdict = verdicts.get(item)!;
    if (!verdict.sandboxed || verdict.real === undefined) continue;
    try { ensureSandbox(st.env); if (isOutKind(item.meta?.path_kind ?? '')) mkdirSync(dirname(verdict.real), { recursive: true }); } catch { /* the command reports what it cannot write */ }
  }
  if (st.mode === 'audit') {
    for (const entry of violations) {
      const id = `${entry.source}|${entry.name}|${entry.rule}|${entry.value ?? ''}`;
      if (st.seen.has(id) || st.entries.length >= MAX_ENTRIES) continue;
      st.seen.add(id); st.entries.push(entry);
    }
    if (st.entries.length > 0) st.invocation.pathPolicyWarnings = [...st.entries];
  }
}

// ---- the two entry points ----------------------------------------------------------------------------------------------------------------------

/**
 * The flags and positional arguments of one command line, on the MCP surface (a no-op without the marker). Call it right after the strict argument check. In enforce mode the relative path values
 * of classified flags and positional arguments are rewritten in place to sandbox-absolute paths before dispatch.
 */
export function confineInvocation(key: string, spec: CommandSpec | undefined, parsed: { flags: Record<string, string | boolean>; positional: string[] }, env: Env, invocation: FinalizeContext, lookups: PathPolicyLookups = DEFAULT_PATH_LOOKUPS): void {
  if (!isMcpSurface(env)) return;
  const st = stateOf(invocation, env);
  const items: Item[] = [];
  for (const [name, value] of Object.entries(parsed.flags)) {
    if (typeof value !== 'string') continue;
    const type = spec?.flags[name]?.type;
    if (type === 'bool' || type === 'int') continue;
    // `--input-file <path>` is the body source of every command; `-` (stdin) is how the MCP server hands the body over.
    if (name === 'input-file' && value === '-') continue;
    const meta = metaOrUndefined(lookups.flagMeta(key, name)) ?? (name === 'input-file' ? { path_kind: 'in_file', trust: 'data', content: 'json' } as const : undefined);
    items.push({ source: 'flag', name, value, meta, apply: next => { parsed.flags[name] = next; } });
  }
  const names = spec?.positional.names ?? [];
  parsed.positional.forEach((value, index) => {
    const name = names[index] ?? names.at(-1) ?? `arg${index + 1}`;
    let meta = metaOrUndefined(lookups.positionalMeta(key, name));
    // `service inspect <x>` reads its positional as a receipt only when it ends in .json (anything else, such as a port, is ignored by the command).
    if (meta && key === 'service inspect' && !value.toLowerCase().endsWith('.json')) meta = undefined;
    items.push({ source: 'positional', name, value, meta, apply: next => { parsed.positional[index] = next; } });
  });
  evaluate(st, key, items);
}

const put = (container: Json | unknown[], key: string | number, value: unknown): void => {
  if (Array.isArray(container)) container[key as number] = value;
  else Object.defineProperty(container, key, { value, writable: true, enumerable: true, configurable: true });
};

/**
 * The parsed JSON body of one command (a no-op without the marker). A string whose dot path (`a.b[].c`) is classified is judged by its kind; every other string is judged by its shape. In enforce
 * mode the relative values of classified fields are rewritten the way flags are. Returns the body to use: the same object in audit mode, a rewritten copy in enforce mode.
 */
export function confineBody(key: string, body: Json, env: Env, invocation: FinalizeContext, lookups: PathPolicyLookups = DEFAULT_PATH_LOOKUPS): Json {
  if (!isMcpSurface(env)) return body;
  const st = stateOf(invocation, env);
  const fields = lookups.bodyFields(key) ?? {};
  const root: Json = { ...body };
  const items: Item[] = [];
  let overflow = false, strings = 0;
  const visit = (container: Json | unknown[], path: string, depth: number): void => {
    if (depth > MAX_BODY_DEPTH) { overflow = true; return; }
    const isArray = Array.isArray(container);
    for (const index of isArray ? container.map((_, at) => at) : Object.keys(container)) {
      if (overflow) return;
      const child = (container as Record<string | number, unknown>)[index];
      const childPath = isArray ? `${path}[]` : path ? `${path}.${index}` : String(index);
      if (typeof child === 'string') {
        if (++strings > MAX_BODY_STRINGS) { overflow = true; return; }
        items.push({ source: 'body', name: childPath, value: child, meta: Object.hasOwn(fields, childPath) ? metaOrUndefined(fields[childPath]) : undefined, apply: next => { put(container, index, next); } });
      } else if (typeof child === 'object' && child !== null) {
        const copy: Json | unknown[] = Array.isArray(child) ? [...child] : { ...(child as Json) };
        put(container, index, copy);
        visit(copy, childPath, depth + 1);
      }
    }
  };
  visit(root, '', 0);
  const extra: PathPolicyWarning[] = overflow ? [{ source: 'body', name: '(body)', kind: 'unclassified', rule: 'body_too_large_to_scan', would: 'refuse' }] : [];
  evaluate(st, key, items, extra);
  return st.mode === 'enforce' ? root : body;
}

// ---- audit log ---------------------------------------------------------------------------------------------------------------------------------

/**
 * One JSON line per call that produced warnings, appended to `<dataDir>/mcp-io/path-policy-audit.jsonl` ({at, instance, command, mode, warnings}); the file rotates to `.1` above 5 MB.
 * Best effort: it never fails the call, and a call without warnings (or off the MCP surface) writes nothing.
 */
export function writePathPolicyAudit(command: string, env: Env, invocation: FinalizeContext): void {
  try {
    if (!isMcpSurface(env)) return;
    const st = STATES.get(invocation);
    if (!st || st.entries.length === 0) return;
    const dir = mcpIoRoot(env), file = join(dir, AUDIT_FILE);
    mkdirSync(dir, { recursive: true });
    try { if (statSync(file).size > AUDIT_ROTATE_BYTES) renameSync(file, `${file}.1`); } catch { /* no file yet */ }
    appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), instance: instanceNameOf(env), command, mode: st.mode, warnings: st.entries })}\n`, 'utf8');
  } catch { /* an audit line must not matter */ }
}
