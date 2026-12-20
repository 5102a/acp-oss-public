import { machineConfig } from '../machine-config.ts';
/** `acp mv` shared core: the dependency-injection interface (MvDeps), result / refusal types, small file helpers.
 * Everything that touches the world (the Runtime through the SDK, clock, sleeps, ffmpeg, the local media engine, process liveness) goes through MvDeps so the
 * orchestrators can be tested with fakes. Nothing in here talks to RunningHub, OMP or a model. */
import { createHash } from 'node:crypto';
import { appendFileSync, closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { PlatformError } from '@acp/contract';
import { RuntimeUnavailable } from '../runtime-retry.ts';
import { MV_EXIT, type MVAssemblyReceipt, type MVSubtitleMap, type MVSyncNetReport } from '@acp/contract/video';
import { EXIT_CODE } from '../exit-codes.ts';
import type { LeaseApi } from '../drive-lease.ts';
import type { MvApi, MvSongs } from './mv-api.ts';


export type Flags = Record<string, string | boolean>;
export type Json = Record<string, any>;
/** The command line that runs `acp mv <sub>` again with the same flags (--base-url included). mv commands are idempotent (ledgers and idempotency keys), so this is how every waiting result continues. */
export const sameCommand = (sub: string, flags: Flags): string => `acp mv ${sub}` + Object.entries(flags).map(([key, value]) => value === true ? ` --${key}` : ` --${key} ${JSON.stringify(String(value))}`).join('');

/** The Runtime URL a command talks to: --base-url, else ACP_URL, else the local default (the choice createDeps makes). */
export const baseUrlOf = (flags: Flags): string => ((typeof flags['base-url'] === 'string' ? flags['base-url'] : undefined) ?? machineConfig().runtimeUrl).replace(/\/+$/, '');
/** The read-only first step for a job the Runtime cannot settle by itself (reconciling without a task id, or an exhausted observation): it prints the provider identities that `graph reconcile-cloud` / `mv reconcile --identities-file` need. */
export const providerTasksCommand = (jobId: string, flags: Flags): string => `acp graph provider-tasks ${jobId} --base-url ${JSON.stringify(baseUrlOf(flags))}`;

// ---- dependencies ------------------------------------------------------------------------------------------------------

/** Registers `bytes` as a project material (the SDK's binary upload: POST /materials/register-binary with sha256, size and name in the query); returns the descriptor's identity. */
export async function uploadMaterial(api: Pick<MvApi, 'registerBinaryMaterial'>, meta: { project_id: string; name: string; mime_type: string; type_id: 'image' | 'audio' | 'video' | 'structured-data'; source: string }, bytes: Buffer): Promise<{ material_id: string; sha256: string }> {
  const descriptor = await api.registerBinaryMaterial({ type_id: meta.type_id, mime_type: meta.mime_type, retention_class: 'project', project_id: meta.project_id, name: meta.name, source: meta.source }, bytes);
  return { material_id: String(descriptor.material_id), sha256: String(descriptor.sha256) };
}
/** Material bytes through the Runtime download route (never the CAS directly). */
export async function downloadMaterial(api: Pick<MvApi, 'downloadMaterial'>, materialId: string): Promise<Buffer> {
  const { bytes } = await api.downloadMaterial(materialId);
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/** The local media engine (P5-B), as seen by the commands. Production wiring imports it from `@acp/runtime/production-media`. */
export interface MvEngine {
  analyzeSongForWindows(input: { master_path: string; vocal_path: string | null; srt_text: string; duration_samples: number }): Promise<any>;
  enumerateWindows(analysis: any, options?: Record<string, number>): { candidates: any[]; considered: number; song_mean_short_term_lufs: number | null; vocal_segments: { start_frame: number; end_frame: number }[] };
  fullSongWindow(durationSamples: number): { start_frame: number; end_frame: number; start_sample: number; end_sample: number };
  parseSrt(text: string): Array<{ index: number; text: string; start_sample: number; end_sample: number }>;
  measureVocalEnvelope(vocalPath: string): Promise<any>;
  vocalSegmentsInFrames(envelope: any): { start_frame: number; end_frame: number }[];
  prepareAudioBundle(root: string, input: unknown, outputRelative: string): Promise<any>;
  decodeCanonicalAudio(source: string, target: string): Promise<{ samples: number; pcm_sha256: string }>;
  mediaFileSHA(path: string): string;
  probeMedia(path: string, options?: { countFrames?: boolean }): Promise<{ duration_seconds: number; video: Array<{ width: number; height: number; fps: number; frames: number | null }>; audio: Array<{ sample_rate: number; channels: number }> }>;
  fullDecode(path: string): Promise<void>;
  verifyPcmEqual(a: { path: string; start_sample?: number; samples?: number }, b: { path: string; start_sample?: number; samples?: number }): Promise<{ equal: boolean; a_sha256: string; b_sha256: string }>;
  pcmDigest(slice: { path: string; start_sample?: number; samples?: number }): Promise<string>;
  resolveCrop(width: number, height: number, aspect: '16:9' | '9:16'): { x: number; y: number; width: number; height: number };
  /** `h3 check-prompt` (CPU only): the validator result `{passed, error_count, errors}`. `input` is the check-prompt request (text, duration_seconds, reference_counts, source_dialogues). */
  checkPrompt(input: Record<string, unknown>): Promise<{ passed: boolean; error_count: number; errors: unknown[] }>;
  pinSyncNetTool(toolRoot: string): any;
  readSyncNetToolConfig(path: string): any;
  verifySyncNetTool(config: any): { ok: boolean; drift: Array<Record<string, unknown>> };
  // ---- added by P5-C2 (subtitles, SyncNet scoring, assembly, QC) -------------------------------------------------------------------------------
  /** P5-B `scoreShotVersion`: raw window + delivered clip of a sing/speak version. */
  scoreShotVersion(input: Record<string, any>): Promise<{ raw: MVSyncNetReport; deliver: MVSyncNetReport; status: MVSyncNetReport['verdict'] }>;
  /** P5-B `scoreAssemblySegments`: the finished film, once per lip segment. */
  scoreAssemblySegments(input: Record<string, any>): Promise<MVSyncNetReport[]>;
  /** P5-B `shiftSubtitles`: whole-song SRT -> window-local ASS/SRT plus the sentence map. */
  shiftSubtitles(input: Record<string, any>): { ass: string; srt: string; ass_sha256: string; srt_sha256: string; map: MVSubtitleMap };
  /** P5-B `renderMVAssembly`: `root` is the run_root, `outputRelative` a new directory inside it. */
  renderMVAssembly(root: string, input: unknown, outputRelative: string): Promise<MVAssemblyReceipt>;
  verifyCuts(input: Record<string, any>): Promise<{ ok: boolean; checks: Array<Record<string, any>>; skipped_blend_frames: number[]; [key: string]: unknown }>;
  measureLoudness(path: string): Promise<{ integrated_lufs: number | null; true_peak_dbtp: number | null; lra: number | null }>;
  /** `scanAssemblyContent`: picture checks shot by shot (a hard cut inside a shot, judder, a brightness jump within one scene). Optional: a stand-in engine without it skips the check. */
  scanContent?(path: string, size: { width: number; height: number }, pieces: Array<{ id: string; frames: number; scene: string | null }>): Promise<{ scan: Record<string, any>; findings: string[] }>;
  renderPromoVideo(root: string, input: unknown, outputRelative: string): Promise<Record<string, any>>;
}

export interface MvPaths {
  /** The Runtime data directory (runtime-data/canvas-node-v2-real); only ever read for configuration. */
  dataDir: string;
  /** dataDir/config, or legacy sibling config (syncnet-tool.json, runninghub-owned-workflows.json). */
  configDir: string;
  /** Releases beside the selected config directory (read for release_manifest.json SHAs only). */
  releasesDir: string;
  repoRoot: string;
  /** Out-of-repo SyncNet install used by `--write-syncnet-config`. */
  syncnetToolRoot: string;
  /** System font directory (the default subtitle font Microsoft YaHei lives here). */
  fontsDir: string;
}

export interface MvDeps {
  /** Every Runtime call: the SDK (see mv-api.ts). Errors are PlatformErrors with the Runtime's own code, status and request id. */
  api: MvApi;
  /** The song and its versions (the standalone SDK song client). */
  songs: MvSongs;
  engine: MvEngine;
  /** Subprocess runner (ffmpeg, ffprobe, --version probes). Never a shell. */
  run(cmd: string, args: string[], options?: { timeout_ms?: number }): Promise<{ code: number; stdout: string; stderr: string }>;
  now(): string;
  sleep(ms: number): Promise<void>;
  /** One NDJSON progress line on stdout (poll loops only). */
  emit(line: Record<string, unknown>): void;
  pid: number;
  pidAlive(pid: number): boolean;
  token(): string;
  freeBytes(path: string): number;
  paths: MvPaths;
  /** The Runtime's drive-lease methods (SDK `system`): `mv auto` holds `mv:<song>:<aspect>` while it drives a run. Absent in stand-ins: the local run.lock alone then guards the run. */
  leases?: Partial<LeaseApi>;
}

// ---- results -----------------------------------------------------------------------------------------------------------

/** 6 = the Runtime stayed unreachable for the whole wait budget; 26 = it is draining, run the same command later (both: nothing was lost). */
export type MvExit = typeof MV_EXIT[keyof typeof MV_EXIT] | 6 | 26;
export interface MvNext { actor: 'cli' | 'agent' | 'user' | 'none'; action: string; detail: string | null; command?: string }
export interface MvResult extends Json { schema: string; ok: boolean; state: string; exit_code: MvExit; next: MvNext }

export const done = (next: Partial<MvNext> = {}): MvNext => ({ actor: 'none', action: 'none', detail: null, ...next });

/** A rule refusal: stdout carries {code,message,fix} plus the state the run is left in. */
export class MvRefusal extends Error {
  readonly code: string; readonly fix: string; readonly extra: Json; readonly state: string; readonly next: MvNext | undefined;
  constructor(code: string, message: string, fix: string, extra: Json = {}, state = 'refused', next?: MvNext) { super(message); this.code = code; this.fix = fix; this.extra = extra; this.state = state; this.next = next; }
}
/** run.lock is held by a live process (exit 24). */
export class MvLocked extends Error {
  readonly holder: { pid: number; at: string }; readonly lockPath: string;
  constructor(holder: { pid: number; at: string }, lockPath: string) { super(`run.lock 被进程 ${holder.pid} 持有`); this.holder = holder; this.lockPath = lockPath; }
}

export function mvRefusalExitCode(code: string): MvExit {
  switch (code) {
    case 'PAID_AUTHORIZATION_REQUIRED': return EXIT_CODE.PAID_AUTHORIZATION_REQUIRED;
    case 'PAID_CAP_EXCEEDED': return EXIT_CODE.PAID_CAP_EXCEEDED;
    case 'PAID_SAFETY_STOP': return EXIT_CODE.PAID_SAFETY_STOP;
    default: return MV_EXIT.refused;
  }
}
export function refusalResult(schema: string, error: MvRefusal): MvResult {
  // A refusal whose state is `awaiting_*` is not an error: the next move is the user's (their button on the page), so it ends with exit 21 like every other wait for the user.
  const waiting = error.state.startsWith('awaiting_');
  // extra first: a detail key named code/state/message/fix must never overwrite the refusal itself.
  return { ...error.extra, schema, ok: waiting, state: error.state, code: error.code, message: error.message, fix: error.fix, exit_code: waiting ? 21 : mvRefusalExitCode(error.code),
    next: error.next ?? { actor: 'agent', action: 'fix_and_retry', detail: error.fix } };
}
/** The Runtime drive lease of this run is held by another driver (`mv auto` could not take it, or lost it): nothing was advanced. */
export class MvLeased extends Error {
  readonly lease: { scope: string; holder: string; expires_at: string; retry_after_seconds: number }; readonly lost: boolean;
  constructor(message: string, lease: MvLeased['lease'], lost = false) { super(message); this.lease = lease; this.lost = lost; }
}
export function leasedResult(schema: string, error: MvLeased, again: string): MvResult {
  return { schema, ok: true, state: 'in_progress', code: error.lost ? 'MV_RUN_LEASE_LOST' : 'MV_RUN_LEASED', message: error.message, lease: error.lease, exit_code: 24,
    fix: `等 ${error.lease.retry_after_seconds} 秒后重跑同一条命令；acp leases get ${error.lease.scope} 看现在的持有者。不要并发驱动同一次运行。`,
    next: { actor: 'agent', action: 'wait_and_rerun', detail: `${error.message}。等它结束或租约到期后重跑同一条命令；没有做任何改动。`, command: again } };
}
export function lockedResult(schema: string, error: MvLocked): MvResult {
  return { schema, ok: true, state: 'in_progress', code: 'MV_RUN_LOCKED', message: error.message, holder: error.holder, lock: error.lockPath, exit_code: 24,
    next: { actor: 'none', action: 'wait', detail: `另一个 mv 进程（pid ${error.holder.pid}）正在驱动这次运行；等它结束，或用 mv status 查看进展。进程已死时锁会被自动接管。` } };
}

// ---- helpers -----------------------------------------------------------------------------------------------------------

const X264_PRESETS: readonly string[] = ['ultrafast', 'superfast', 'veryfast', 'faster', 'fast', 'medium', 'slow', 'slower', 'veryslow', 'placebo'];
/**
 * The x264 `-preset` of the encodes this CLI makes itself (the fetch derives and the clip cuts): `production` unless ACP_MV_X264_PRESET names a valid x264 preset.
 * The override exists for test harnesses that only need a decodable file of the right size and frame count (ultrafast: about a quarter of the time of slow); a production run sets nothing.
 * A value that is not an x264 preset is ignored, so a typo can never change what a production run produces.
 */
export function x264Preset(production: string, env: NodeJS.ProcessEnv = process.env): string {
  const wanted = env.ACP_MV_X264_PRESET?.trim().toLowerCase();
  return wanted && X264_PRESETS.includes(wanted) ? wanted : production;
}

/**
 * The AAC `-b:a` of the same encodes: `production` unless ACP_MV_AAC_BITRATE is a bitrate like `128k` (two or three digits and `k`). Same purpose and same rule as x264Preset: the native AAC
 * encoder needs about 400 ms for seven seconds of audio at 320k and about 100 ms at 128k, which is most of what a review encode costs once x264 runs at its fastest preset.
 */
export function aacBitrate(production: string, env: NodeJS.ProcessEnv = process.env): string {
  const wanted = env.ACP_MV_AAC_BITRATE?.trim().toLowerCase();
  return wanted && /^[1-9]\d{1,2}k$/.test(wanted) ? wanted : production;
}

/**
 * `probe` (an ffprobe, a clean-decode check ...) answered once per file state within this process: the key is the absolute path with the size, the modification and change times and the file id (`stat` before and after the
 * probe must agree, so a file written while it was probed is not cached), and whether decoded frame counts were asked for. A file that was rewritten, replaced or touched is a new key;
 * a file that cannot be read is not cached and the probe reports it. Callers get their own copy. Each wrapped probe has its own answers (at most 256).
 */
export function memoizedByFile<R>(probe: (path: string, options?: { countFrames?: boolean }) => Promise<R>): (path: string, options?: { countFrames?: boolean }) => Promise<R> {
  const probeCache = new Map<string, unknown>();
  const stamp = (path: string): string | undefined => { try { const s = statSync(path, { bigint: true }); return [resolve(path), s.size, s.mtimeNs, s.ctimeNs, s.ino].join('|'); } catch { return undefined; } };
  return async (path, options) => {
    const before = stamp(path), key = before === undefined ? undefined : `${before}|${options?.countFrames ? 'frames' : 'header'}`;
    if (key !== undefined && probeCache.has(key)) return structuredClone(probeCache.get(key)) as R;
    const result = await probe(path, options);
    if (key !== undefined && stamp(path) === before) {
      probeCache.set(key, structuredClone(result));
      if (probeCache.size > 256) probeCache.delete(probeCache.keys().next().value as string);
    }
    return result;
  };
}

export const sha256Hex = (data: Buffer | string): string => createHash('sha256').update(data).digest('hex');
const sortKeys = (value: unknown): unknown => Array.isArray(value) ? value.map(sortKeys)
  : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value as Json).filter(([, v]) => v !== undefined).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([k, v]) => [k, sortKeys(v)])) : value;
export const canonicalJson = (value: unknown): string => JSON.stringify(sortKeys(value));
export const canonicalSha = (value: unknown): string => sha256Hex(canonicalJson(value));

export function readJsonFile<T = any>(path: string): T {
  const text = readFileSync(path, 'utf8');
  return JSON.parse(text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text) as T;
}
/** tmp + rename in the same directory; '\n' line ends (Node writes exactly what it is given). */
export function writeJsonAtomic(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n');
  renameSync(tmp, path);
}
export function writeTextAtomic(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, path);
}
export function appendJsonl(path: string, value: unknown, fsync = false): void {
  mkdirSync(dirname(path), { recursive: true });
  if (!fsync) { appendFileSync(path, JSON.stringify(value) + '\n'); return; }
  const fd = openSync(path, 'a');
  try { writeSync(fd, JSON.stringify(value) + '\n'); fsyncSync(fd); } finally { closeSync(fd); }
}

export const flagString = (flags: Flags, name: string): string | undefined => { const v = flags[name]; return typeof v === 'string' && v ? v : undefined; };
export const flagInt = (flags: Flags, name: string): number | undefined => { const v = flagString(flags, name); return v === undefined ? undefined : Number(v); };
export function requireFlag(flags: Flags, name: string): string {
  const v = flagString(flags, name);
  if (v === undefined) throw new MvRefusal('MV_MISSING_FLAG', `缺少 --${name}`, `加上 --${name} <值>；运行 acp help mv`);
  return v;
}

/** Errors that mean "the request may or may not have reached the Runtime" (no HTTP answer). */
export function isTransportError(error: unknown): boolean {
  if (error instanceof RuntimeUnavailable) return true;
  if (error instanceof PlatformError) return error.code === 'ADAPTER_UNAVAILABLE' && error.httpStatus === 503 && /fetch failed|ECONN|timeout|timed out|connection/i.test(error.message);
  const text = (e: any): string => `${e?.code ?? ''} ${e?.message ?? ''}`;
  for (let cause: any = error, depth = 0; cause && depth < 5; cause = cause.cause, depth++) if (/ECONNREFUSED|ECONNRESET|fetch failed|UND_ERR_\w+|ETIMEDOUT|aborted|timed out/i.test(text(cause))) return true;
  return false;
}
export const errorCode = (error: unknown): string | null => error instanceof PlatformError ? error.code : (error as any)?.code ?? null;
export const errorStatus = (error: unknown): number | null => error instanceof PlatformError ? error.httpStatus : typeof (error as any)?.status === 'number' ? (error as any).status : null;
export const errorText = (error: unknown): string => String((error as any)?.message ?? error).slice(0, 400);
/** A read of a record that may not exist yet: its value, or null when the Runtime answers 404; every other failure stays an error. */
export async function orNotFound<T>(read: Promise<T>): Promise<T | null> {
  try { return await read; } catch (error) { if (errorStatus(error) === 404) return null; throw error; }
}

/** `mv:<song>:<shot>` run tag: the basename of run_root, kept to the characters the contracts allow. */
export function runTagOf(runRoot: string): string {
  const base = runRoot.replace(/[\\/]+$/, '').split(/[\\/]/).pop() ?? 'mv';
  const clean = base.replace(/[^A-Za-z0-9_-]/g, '-').replace(/^[^A-Za-z0-9]+/, '').slice(0, 64);
  return clean || 'mv';
}
