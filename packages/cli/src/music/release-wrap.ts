import { machineConfig } from '../machine-config.ts';
/** `acp music-eval release-<sub>`: wrappers of scripts/music_publisher/publish_cli.py (P6, docs/acp-cli/P6-release-spec.md).
 *
 * status, verify-kit, normalize, evidence, resolve, receipt-record, reconcile-evidence, audit-lyric-timing, qualification-report, publication-record,
 * agreement-record, agreement-end, handoff-close, readback. Each runs the one publish_cli command as a child process (`python -X utf8`, a timeout, below-normal priority),
 * forwards its stdout JSON as it is, and turns every failure into {code,message,fix}. `run` and `guard` are agent commands too, but gated: release-run.ts refuses them
 * unless the user's 「授权发行」 is on record and a fresh preflight passes, and they stop at the platform's final button, which only the user presses.
 *
 * Exit codes: 0 done; 2 refused (publish_cli's own refusal, a bad argument, audit-lyric-timing finding structural problems); 6 Python could not be started;
 * 10 a read command crashed; 25 a write command's outcome is unknown (killed, timed out, no JSON): look with release-status before trying again. */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { constants as osConstants, setPriority, tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { MusicReleaseReceiptInput, MusicReleasePublicationInput, MusicReleaseAgreementInput, MusicReleaseAgreementEndInput, MusicReleaseEvidenceInput, MUSIC_RELEASE_RECEIPT_STATUSES } from '@acp/contract/music';


export type WrapFlags = Record<string, string | boolean>;
export interface PublishCliRun { status: number | null; stdout: string; stderr: string; timed_out: boolean; spawn_error: string | null }
export type PublishCliRunner = (args: string[], options: { timeout_ms: number }) => Promise<PublishCliRun>;
export interface ReleaseWrapOutcome { json: unknown; exit_code: number }
export interface ReleaseWrapDeps { run?: PublishCliRunner; releases_dir?: string; tmp_dir?: string }

export const PUBLISH_CLI_PATH = fileURLToPath(new URL('../../../../scripts/music_publisher/publish_cli.py', import.meta.url));
export const DEFAULT_RELEASES_DIR = machineConfig().releasesDir;
export const RELEASE_PLATFORMS = ['netease', 'douyin', 'tencent', 'bilibili'] as const;
/** receipt-record statuses an agent may register: observations of what already happened. prepared / handoff_open belong to the guarded `run` handoff. */
export const RECEIPT_STATUSES = MUSIC_RELEASE_RECEIPT_STATUSES;
const HANDOFF_ONLY_STATUSES = ['prepared', 'handoff_open'];
const SLUG = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;

export interface WrapSpec {
  cli: string;
  /** slug = --slug (required); slug_or_all = --slug or --all; none = neither. */
  target: 'slug' | 'slug_or_all' | 'none';
  /** true = --platform is required; 'optional' = it may be left out (the publish_cli default is every platform). */
  platform?: boolean | 'optional';
  /** Switches handed through when given (--record, --headed). */
  bool_flags?: string[];
  /** The request body (--input-file), handed to publish_cli as a file. */
  body?: boolean;
  writes: boolean;
  /** --dry-run validates the arguments and files and writes nothing. */
  dry_run?: boolean;
  timeout_ms: number;
  extra?: string[];
}
export const RELEASE_WRAP: Record<string, WrapSpec> = {
  'release-status': { cli: 'status', target: 'slug_or_all', writes: false, timeout_ms: 180_000 },
  'release-verify-kit': { cli: 'verify-kit', target: 'slug_or_all', writes: false, timeout_ms: 180_000 },
  'release-resolve': { cli: 'resolve', target: 'slug', writes: false, timeout_ms: 180_000 },
  'release-normalize': { cli: 'normalize', target: 'slug', writes: true, timeout_ms: 600_000 },
  'release-evidence': { cli: 'evidence', target: 'slug', writes: true, timeout_ms: 300_000 },
  'release-audit-lyric-timing': { cli: 'audit-lyric-timing', target: 'slug', writes: true, timeout_ms: 300_000 },
  'release-receipt-record': { cli: 'receipt-record', target: 'slug', platform: true, body: true, writes: true, dry_run: true, timeout_ms: 180_000 },
  'release-publication-record': { cli: 'publication-record', target: 'slug', body: true, writes: true, dry_run: true, timeout_ms: 180_000 },
  'release-agreement-record': { cli: 'agreement-record', target: 'slug', body: true, writes: true, dry_run: true, timeout_ms: 180_000 },
  'release-agreement-end': { cli: 'agreement-end', target: 'slug', body: true, writes: true, dry_run: true, timeout_ms: 180_000 },
  'release-handoff-close': { cli: 'handoff-close', target: 'slug', platform: true, writes: true, timeout_ms: 180_000 },
  'release-reconcile-evidence': { cli: 'reconcile-evidence', target: 'none', body: true, writes: true, timeout_ms: 900_000 },
  'release-qualification-report': { cli: 'qualification-report', target: 'none', body: true, writes: true, timeout_ms: 300_000 },
  /** Opens the logged-in works lists and reads; clicks nothing. --record writes the result into the release records. */
  /** Closes the browser a runner left open on the stop page (its state file is <release>/metadata/browser-handoff/<platform>.json). Records no receipt, touches no handoff. */
  'release-close': { cli: 'close', target: 'slug', platform: true, writes: true, timeout_ms: 180_000 },
  'release-readback': { cli: 'readback', target: 'slug', platform: 'optional', bool_flags: ['record', 'headed'], writes: false, timeout_ms: 900_000 },
};
export const RELEASE_WRAP_SUBS: readonly string[] = Object.keys(RELEASE_WRAP);

export const refusal = (message: string, fix: string, exit_code = 2, code = 'VALIDATION_FAILED'): ReleaseWrapOutcome => ({ json: { code, message, fix }, exit_code });

/** The real child process: python -X utf8 publish_cli.py ..., stdin closed, killed after the timeout, CPU priority below normal (Whisper/ffmpeg children must not starve the Runtime). */
export const defaultPublishCliRunner: PublishCliRunner = (args, { timeout_ms }) => new Promise(done => {
  const out: Buffer[] = [], err: Buffer[] = [];
  let size = 0, settled = false, timedOut = false;
  const finish = (run: Partial<PublishCliRun>) => { if (!settled) { settled = true; clearTimeout(timer); done({ status: null, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8'), timed_out: timedOut, spawn_error: null, ...run }); } };
  const child = spawn(machineConfig().python, ['-X', 'utf8', PUBLISH_CLI_PATH, ...args], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, PYTHONIOENCODING: 'utf-8' } });
  try { if (child.pid !== undefined) setPriority(child.pid, osConstants.priority.PRIORITY_BELOW_NORMAL); } catch { /* best effort: the command still runs */ }
  const timer = setTimeout(() => { timedOut = true; child.kill(); }, timeout_ms);
  child.stdout.on('data', chunk => { size += chunk.length; if (size > 16 * 1024 * 1024) { timedOut = true; child.kill(); } else out.push(chunk); });
  child.stderr.on('data', chunk => { if (err.length < 64) err.push(chunk); });
  child.on('error', error => finish({ spawn_error: String(error.message ?? error) }));
  child.on('close', status => finish({ status }));
});

const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const isFile = (path: string) => { try { return statSync(path).isFile(); } catch { return false; } };

// ---- the body of the record commands: shape and files (also what --dry-run checks) -------------------------------------------------------------------------
interface Check { name: string; ok: boolean; detail: string }
const RESERVED: Record<string, string[]> = {
  'release-publication-record': ['slug', 'schema', 'record_id', 'recorded_at', 'idempotent_replay'],
  'release-agreement-record': ['slug', 'schema', 'record_id', 'recorded_at', 'signature_cryptographically_verified'],
  'release-agreement-end': ['slug', 'schema', 'record_id', 'recorded_at'],
};
const SHAPE: Record<string, z.ZodTypeAny> = {
  'release-receipt-record': MusicReleaseReceiptInput, 'release-publication-record': MusicReleasePublicationInput, 'release-agreement-record': MusicReleaseAgreementInput,
  'release-agreement-end': MusicReleaseAgreementEndInput, 'release-reconcile-evidence': MusicReleaseEvidenceInput, 'release-qualification-report': MusicReleaseEvidenceInput,
};
/** Where each command keeps its evidence file references inside the body (checked against the release folder). */
const EVIDENCE_REFS: Record<string, (body: any) => Array<[string, unknown]>> = {
  'release-receipt-record': body => (['submitted', 'rejected', 'published'].includes(body.status) ? [['evidence.file', body.evidence?.file]] : []),
  'release-publication-record': body => [['evidence', body.evidence]],
  'release-agreement-record': body => (Array.isArray(body.evidence) ? body.evidence : []).map((ref: unknown, i: number): [string, unknown] => [`evidence[${i}]`, ref]),
  'release-agreement-end': body => [['evidence', body.evidence]],
};
const isObject = (value: unknown): value is Record<string, any> => value !== null && typeof value === 'object' && !Array.isArray(value);
/** An evidence reference {path, sha256} must name a file inside the release folder with exactly that digest. */
function evidenceCheck(name: string, releaseDir: string, ref: any): Check {
  const path = resolve(releaseDir, String(ref.path)), rel = relative(releaseDir, path);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return { name, ok: false, detail: `${name}：证据路径越出发行目录：${ref.path}` };
  if (!isFile(path)) return { name, ok: false, detail: `${name}：证据文件不存在：${ref.path}` };
  if (sha256(readFileSync(path)) !== ref.sha256) return { name, ok: false, detail: `${name}：证据文件 SHA 与登记的不符：${ref.path}` };
  return { name, ok: true, detail: `${name}：证据文件 ${ref.path} 存在且 SHA 一致` };
}
/** Shape (the contract schema), reserved fields and evidence files of a record body. Nothing is written. */
function bodyChecks(sub: string, body: Record<string, unknown>, releaseDir: string | null): Check[] {
  const checks: Check[] = [];
  if (sub === 'release-receipt-record' && typeof body.status === 'string' && HANDOFF_ONLY_STATUSES.includes(body.status))
    return [{ name: 'status', ok: false, detail: `状态 ${body.status} 由 publish_cli run 在用户「授权发行」后的平台交接里登记，不能手工代登记；这里只登记已发生的结果：${RECEIPT_STATUSES.join('、')}` }];
  for (const key of RESERVED[sub] ?? []) if (key in body) checks.push({ name: `reserved:${key}`, ok: false, detail: `保留字段 ${key} 不能由输入给出` });
  const parsed = SHAPE[sub]!.safeParse(body);
  if (!parsed.success) for (const issue of parsed.error.issues) checks.push({ name: issue.path.join('.') || 'body', ok: false, detail: `${issue.path.join('.') || '输入'}：${issue.message}` });
  else checks.push({ name: 'shape', ok: true, detail: '输入符合契约' });
  if (releaseDir !== null && parsed.success) for (const [name, ref] of EVIDENCE_REFS[sub]?.(body) ?? []) checks.push(evidenceCheck(name, releaseDir, ref));
  return checks;
}

// ---- mapping a finished publish_cli run -------------------------------------------------------------------------------------------------------------
const UNKNOWN_FIX = '结果未知：先用 acp music-eval release-status --slug <slug> 看这条记录是否已写入，再决定是否重试；不要重复登记。';
export function mapRun(sub: string, spec: WrapSpec, run: PublishCliRun): ReleaseWrapOutcome {
  const name = `acp music-eval ${sub}`;
  if (run.spawn_error) return refusal(`${name}：无法启动 Python（${run.spawn_error}）；没有执行任何操作`, '检查 Python 是否可用，或设置环境变量 ACP_PYTHON 指向 python.exe。', 6, 'ADAPTER_UNAVAILABLE');
  const unknown = (why: string): ReleaseWrapOutcome => spec.writes
    ? refusal(`${name}：${why}`, UNKNOWN_FIX, 25, 'INTERNAL_ERROR')
    : refusal(`${name}：${why}`, '这是只读命令，没有改动任何东西；看 stderr 后重试：' + (run.stderr.trim().split(/\r?\n/).slice(-3).join(' | ') || '(无)'), 10, 'INTERNAL_ERROR');
  if (run.timed_out) return unknown('publish_cli 超时或输出过大，已被终止');
  if (run.status !== 0 && run.status !== 2) return unknown(`publish_cli 异常退出（退出码 ${run.status}）${run.stderr.trim() ? '：' + run.stderr.trim().split(/\r?\n/).slice(-2).join(' | ') : ''}`);
  let parsed: any;
  // publish_cli prints one JSON document last; anything a child wrote to stdout before it (a library warning) is skipped, never mistaken for the result.
  const lastDocument = (text: string): unknown => { try { return JSON.parse(text); } catch { const at = Math.max(text.lastIndexOf('\n{'), text.lastIndexOf('\n[')); if (at < 0) throw new Error('no JSON'); return JSON.parse(text.slice(at + 1)); } };
  try { parsed = lastDocument(run.stdout); } catch { return unknown('publish_cli 没有输出有效 JSON'); }
  if (isObject(parsed) && isObject(parsed.error)) {
    const code = String(parsed.error.code ?? 'ERROR'), message = String(parsed.error.message ?? '');
    if (code === 'UNEXPECTED_ERROR') return unknown(`publish_cli 出现未预期的错误：${message}`);
    return refusal(`${name}：${message}`, spec.writes ? `按提示改正输入后重试；写入类命令失败后先用 release-status 核对未留下半条记录（publish_cli 错误码 ${code}）。` : `按提示改正后重试（publish_cli 错误码 ${code}）。`);
  }
  return { json: parsed, exit_code: run.status === 0 ? 0 : 2 };
}

/** The parsed request of a body command: a JSON object. */
export function runReleaseWrap(sub: string, flags: WrapFlags, readBody: () => Record<string, unknown>, deps: ReleaseWrapDeps = {}): Promise<ReleaseWrapOutcome> {
  return runWrap(sub, flags, readBody, deps);
}
async function runWrap(sub: string, flags: WrapFlags, readBody: () => Record<string, unknown>, deps: ReleaseWrapDeps): Promise<ReleaseWrapOutcome> {
  const spec = RELEASE_WRAP[sub];
  if (!spec) return refusal(`未知的发行命令 ${sub}`, `可用：${RELEASE_WRAP_SUBS.join(' | ')}`);
  const name = `acp music-eval ${sub}`, str = (key: string) => (typeof flags[key] === 'string' && flags[key] ? String(flags[key]) : undefined);
  const releasesDir = resolve(str('releases-dir') ?? deps.releases_dir ?? DEFAULT_RELEASES_DIR);
  const args: string[] = [spec.cli];

  // ---- arguments ----------------------------------------------------------------------------------------------------------------------------------
  const slug = str('slug'), all = flags.all === true;
  if (spec.target === 'none') { if (slug !== undefined || all) return refusal(`${name} 不使用 --slug / --all`, `用法见 acp help music-eval ${sub}`); }
  else {
    if (spec.target === 'slug' && all) return refusal(`${name} 不支持 --all`, '写入类命令一次只处理一个发行包，用 --slug <slug>。');
    if (slug !== undefined && all) return refusal(`${name}：--slug 与 --all 只能给一个`, `用法见 acp help music-eval ${sub}`);
    if (slug === undefined && !all) return refusal(`${name} 需要 --slug <slug>${spec.target === 'slug_or_all' ? ' 或 --all' : ''}`, `用法见 acp help music-eval ${sub}`);
    if (slug !== undefined && !SLUG.test(slug)) return refusal(`--slug 只允许字母、数字、下划线和连字符（首字符为字母或数字）：${slug}`, `用法见 acp help music-eval ${sub}`);
    args.push(...(slug !== undefined ? ['--song', slug] : ['--all']));
  }
  const platform = str('platform');
  if (spec.platform === true) {
    if (platform === undefined || !(RELEASE_PLATFORMS as readonly string[]).includes(platform)) return refusal(`${name} 需要 --platform ${RELEASE_PLATFORMS.join('|')}`, `用法见 acp help music-eval ${sub}`);
    args.push('--platform', platform);
  } else if (spec.platform === 'optional') {
    if (platform !== undefined) {
      if (!(RELEASE_PLATFORMS as readonly string[]).includes(platform)) return refusal(`${name} 的 --platform 须为 ${RELEASE_PLATFORMS.join('|')}`, `不给 --platform 就查全部平台；用法见 acp help music-eval ${sub}`);
      args.push('--platform', platform);
    }
  } else if (platform !== undefined) return refusal(`${name} 不使用 --platform`, `用法见 acp help music-eval ${sub}`);
  for (const name of spec.bool_flags ?? []) if (flags[name] === true) args.push(`--${name}`);
  if (sub === 'release-handoff-close') {
    const reason = str('reason');
    if (reason === undefined) return refusal(`${name} 需要 --reason <未在平台提交等实际原因>`, '原因不能代替已提交/已发布登记；用法见 acp help music-eval release-handoff-close');
    args.push('--reason', reason);
    const handoff = str('handoff-id');
    if (handoff !== undefined) args.push('--handoff-id', handoff);
  } else if (str('reason') !== undefined || str('handoff-id') !== undefined) return refusal(`${name} 不使用 --reason / --handoff-id`, `用法见 acp help music-eval ${sub}`);
  const dryRun = flags['dry-run'] === true;
  if (dryRun && !spec.dry_run) return refusal(`${name} 不支持 --dry-run`, '此命令不支持 --dry-run，去掉后重试。');
  if (!spec.body && flags['input-file'] !== undefined) return refusal(`${name} 不使用 --input-file`, `用法见 acp help music-eval ${sub}`);
  args.push('--releases-dir', releasesDir, '--json');

  // ---- the body: parsed, checked, then handed over as a file ---------------------------------------------------------------------------------------
  let bodyFile: string | null = null, workDir: string | null = null;
  if (spec.body) {
    if (flags['input-file'] === undefined) return refusal(`${name} 需要 --input-file <JSON 文件>（- 表示 stdin）`, `用法见 acp help music-eval ${sub}`);
    let body: Record<string, unknown>;
    try { body = readBody(); } catch (e) { return refusal(`${name}：输入文件读不到或不是 JSON 对象：${String((e as Error).message ?? e).slice(0, 200)}`, '提供有效的 JSON 对象文件。'); }
    if (!isObject(body) || Object.keys(body).length === 0) return refusal(`${name}：输入必须是非空 JSON 对象`, `用法见 acp help music-eval ${sub}`);
    const directory = slug !== undefined ? join(releasesDir, slug) : null;
    const manifestExists = directory !== null && ['metadata/release_manifest.json', 'manifest.json'].some(p => isFile(join(directory, p)));
    const checks: Check[] = [];
    if (directory !== null) checks.push({ name: 'release', ok: manifestExists, detail: manifestExists ? `发行包 ${slug} 存在` : `没有发行包 ${slug}（${directory}）` });
    checks.push(...bodyChecks(sub, body, manifestExists ? directory : null));
    const failed = checks.filter(c => !c.ok);
    if (failed.length) return refusal(`${name}：${failed.map(c => c.detail).join('；')}`, spec.dry_run ? '改正输入后重试；--dry-run 可以先检查，不写任何文件。' : '改正输入后重试。');
    if (dryRun) return { json: { schema: 'music-release-wrap-dry-run-v1', command: name, publish_cli: spec.cli, slug: slug ?? null, platform: platform ?? null, releases_dir: releasesDir, valid: true, checks, writes: false,
      note: '只检查了参数、发行包和证据文件；台账规则（重复记录、冲突授权、未关闭交接等）要到真正执行时由 publish_cli 判断' }, exit_code: 0 };
    workDir = mkdtempSync(join(deps.tmp_dir ?? tmpdir(), 'acp-release-wrap-'));
    bodyFile = join(workDir, 'input.json');
    writeFileSync(bodyFile, JSON.stringify(body), 'utf8');
    args.push('--input-file', bodyFile);
  }
  try {
    const run = await (deps.run ?? defaultPublishCliRunner)(args, { timeout_ms: spec.timeout_ms });
    // readback --record writes the observed result into the release records: an unknown outcome must be checked before trying again.
    return mapRun(sub, sub === 'release-readback' && flags.record === true ? { ...spec, writes: true } : spec, run);
  } finally {
    if (workDir !== null && existsSync(workDir)) rmSync(workDir, { recursive: true, force: true });
  }
}
