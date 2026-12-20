/**
 * SyncNet timing probe (P5-B). Wraps an out-of-repo SyncNet tool directory (its own Python 3.12 venv, CPU torch,
 * upstream syncnet_python unmodified). The tool's python, score_clip.py and both weight files are pinned by SHA-256 in
 * runtime-data/config/syncnet-tool.json and the run is refused on any drift. Child processes run isolated (-I), below
 * normal priority, one at a time machine-wide, with a timeout. The verdict thresholds live in this file and the report
 * always says timing_certified:false: SyncNet is a deterministic probe, not a certification of lip-sync quality.
 */
import type { MVSyncNetReport } from '@acp/contract';
import { spawn, execFileSync } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { constants as osConstants, setPriority } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { mediaFileSHA } from '../../../media/production-media.ts';
import { probeMedia } from './mv-verify.ts';

/** Deterministic gate (pilot 2026-10-17, run_syncnet.py:17-22). 6 positive and 3 shifted clips only: keep calibrating. */
export const SYNCNET_THRESHOLDS = {
  pass_offset_frames: [-3, 1], pass_lse_c_min: 2.0, fail_lse_c_below: 1.5, fail_offset_outside_frames: [-4, 2],
} as const;
export type SyncNetVerdict = 'pass' | 'grey' | 'fail';
export function syncnetVerdict(offsetFrames: number, lseC: number): SyncNetVerdict {
  const [failLow, failHigh] = SYNCNET_THRESHOLDS.fail_offset_outside_frames, [passLow, passHigh] = SYNCNET_THRESHOLDS.pass_offset_frames;
  if (lseC < SYNCNET_THRESHOLDS.fail_lse_c_below || offsetFrames < failLow || offsetFrames > failHigh) return 'fail';
  if (offsetFrames >= passLow && offsetFrames <= passHigh && lseC >= SYNCNET_THRESHOLDS.pass_lse_c_min) return 'pass';
  return 'grey';
}
/** --min-track = max(40, min(100, floor(0.8 x frames at 25 fps))); a clip shorter than the minimum cannot yield a track. */
export function syncnetMinTrack(scoredSeconds: number): number {
  const frames25 = Math.round(scoredSeconds * 25);
  return Math.max(40, Math.min(100, Math.floor(0.8 * frames25)));
}

export interface PinnedFile { path: string; sha256: string }
export interface SyncNetToolConfig {
  schema: 'syncnet-tool-config-v1'; tool_root: string;
  venv_python: PinnedFile; score_clip: PinnedFile; weights: { syncnet_model: PinnedFile; s3fd: PinnedFile };
  timeout_ms: number; pinned_at: string;
}
export const SYNCNET_TOOL_DEFAULTS = {
  venv_python: 'venv/Scripts/python.exe', score_clip: 'wrapper/score_clip.py',
  syncnet_model: 'src/data/syncnet_v2.model', s3fd: 'src/detectors/s3fd/weights/sfd_face.pth',
} as const;
const HEX = /^[a-f0-9]{64}$/;
const pinned = (value: any, where: string): PinnedFile => {
  if (!value || typeof value.path !== 'string' || !value.path || typeof value.sha256 !== 'string' || !HEX.test(value.sha256)) throw new Error(`syncnet-tool.json 的 ${where} 须有 path 和 64 位小写 sha256`);
  return { path: value.path, sha256: value.sha256 };
};
export function parseSyncNetToolConfig(raw: unknown): SyncNetToolConfig {
  const v = raw as any;
  if (!v || v.schema !== 'syncnet-tool-config-v1' || typeof v.tool_root !== 'string' || !v.tool_root) throw new Error('不是 syncnet-tool-config-v1 配置');
  const timeout = v.timeout_ms === undefined ? 1_200_000 : v.timeout_ms;
  if (!Number.isInteger(timeout) || timeout < 1000 || timeout > 6 * 3_600_000) throw new Error('timeout_ms 必须是 1 秒到 6 小时的整数');
  return { schema: 'syncnet-tool-config-v1', tool_root: v.tool_root, venv_python: pinned(v.venv_python, 'venv_python'), score_clip: pinned(v.score_clip, 'score_clip'),
    weights: { syncnet_model: pinned(v.weights?.syncnet_model, 'weights.syncnet_model'), s3fd: pinned(v.weights?.s3fd, 'weights.s3fd') }, timeout_ms: timeout, pinned_at: String(v.pinned_at ?? '') };
}
export function readSyncNetToolConfig(configPath: string): SyncNetToolConfig {
  if (!existsSync(configPath)) throw new Error(`缺少 SyncNet 工具配置：${configPath}（用 pinSyncNetTool 生成并写入 runtime-data/config/syncnet-tool.json）`);
  return parseSyncNetToolConfig(JSON.parse(readFileSync(configPath, 'utf8').replace(/^\uFEFF/, '')));
}
/** Hashes the tool files in place and returns the config to store. Never writes anything itself. */
export function pinSyncNetTool(toolRoot: string, options: { timeout_ms?: number; now?: () => Date } = {}): SyncNetToolConfig {
  const root = resolve(toolRoot), pin = (relative: string): PinnedFile => { const path = resolve(root, relative); if (!existsSync(path)) throw new Error(`SyncNet 工具缺少文件：${path}`); return { path, sha256: mediaFileSHA(path) }; };
  return { schema: 'syncnet-tool-config-v1', tool_root: root, venv_python: pin(SYNCNET_TOOL_DEFAULTS.venv_python), score_clip: pin(SYNCNET_TOOL_DEFAULTS.score_clip),
    weights: { syncnet_model: pin(SYNCNET_TOOL_DEFAULTS.syncnet_model), s3fd: pin(SYNCNET_TOOL_DEFAULTS.s3fd) }, timeout_ms: options.timeout_ms ?? 1_200_000, pinned_at: (options.now?.() ?? new Date()).toISOString() };
}
export interface SyncNetDrift { what: string; path: string; expected: string; actual: string }
const verifiedCache = new Map<string, string>();
const fileDigest = (path: string): string => {
  const stat = statSync(path), key = `${path}|${stat.size}|${stat.mtimeMs}`;
  let digest = verifiedCache.get(key);
  if (!digest) { digest = mediaFileSHA(path); verifiedCache.set(key, digest); }
  return digest;
};
/** Doctor check: every pinned file exists and still has its pinned SHA-256. */
export function verifySyncNetTool(config: SyncNetToolConfig): { ok: boolean; drift: SyncNetDrift[] } {
  const drift: SyncNetDrift[] = [];
  const check = (what: string, file: PinnedFile) => {
    if (!existsSync(file.path)) { drift.push({ what, path: file.path, expected: file.sha256, actual: 'missing' }); return; }
    const actual = fileDigest(file.path);
    if (actual !== file.sha256) drift.push({ what, path: file.path, expected: file.sha256, actual });
  };
  check('venv_python', config.venv_python); check('score_clip', config.score_clip);
  check('weights.syncnet_model', config.weights.syncnet_model); check('weights.s3fd', config.weights.s3fd);
  return { ok: drift.length === 0, drift };
}
export const configDigest = (config: SyncNetToolConfig): string => createHash('sha256').update(JSON.stringify(config)).digest('hex');

// --- machine-wide serialization -------------------------------------------------------------------------------------

const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch (error: any) { return error?.code === 'EPERM'; } };
export interface LockOptions { poll_ms?: number; wait_ms?: number }
/** Runs `fn` while holding an exclusive lock file; a lock whose owner process is gone is taken over. */
export async function withFileLock<T>(lockPath: string, fn: () => Promise<T>, options: LockOptions = {}): Promise<T> {
  mkdirSync(dirname(lockPath), { recursive: true });
  const token = randomUUID(), poll = options.poll_ms ?? 200, deadline = Date.now() + (options.wait_ms ?? 3 * 3_600_000);
  for (;;) {
    try {
      const fd = openSync(lockPath, 'wx');
      try { writeSync(fd, JSON.stringify({ pid: process.pid, token, at: new Date().toISOString() })); } finally { closeSync(fd); }
      break;
    } catch (error: any) {
      if (error?.code !== 'EEXIST') throw error;
      let owner: { pid?: number } = {};
      try { owner = JSON.parse(readFileSync(lockPath, 'utf8')); } catch { /* being written, or torn: treat as held */ owner = { pid: process.pid }; }
      if (typeof owner.pid === 'number' && owner.pid !== process.pid && !alive(owner.pid)) { try { renameSync(lockPath, `${lockPath}.stale-${token}`); rmSync(`${lockPath}.stale-${token}`, { force: true }); } catch { /* another waiter won */ } continue; }
      if (Date.now() > deadline) throw new Error(`等待 SyncNet 全局锁超时：${lockPath}`);
      await new Promise(done => setTimeout(done, poll));
    }
  }
  try { return await fn(); }
  finally { try { if (JSON.parse(readFileSync(lockPath, 'utf8')).token === token) unlinkSync(lockPath); } catch { /* already gone */ } }
}

// --- one run -----------------------------------------------------------------------------------------------------------

export interface SyncNetRun {
  config: SyncNetToolConfig; config_path?: string;
  video: string; audio: string; audio_start_seconds: number; video_start_seconds?: number; duration_seconds?: number;
  target: MVSyncNetReport['target']; out_json: string; lock_path?: string;
  /** Test hook for the clock. */
  now?: () => Date;
}
export interface SyncNetRaw { status?: string; av_offset_frames?: number | null; confidence?: number | null; min_dist?: number | null; face?: { coverage?: number }; [key: string]: unknown }

function killTree(pid: number | undefined): void {
  if (!pid) return;
  try { if (process.platform === 'win32') execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); else process.kill(pid, 'SIGKILL'); } catch { /* already exited */ }
}
function runTool(config: SyncNetToolConfig, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolveRun, reject) => {
    const child = spawn(config.venv_python.path, ['-I', config.score_clip.path, ...args], { cwd: config.tool_root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    try { if (child.pid) setPriority(child.pid, osConstants.priority.PRIORITY_BELOW_NORMAL); } catch { /* best effort: the child may already be gone */ }
    const out: Buffer[] = [], err: Buffer[] = [];
    child.stdout.on('data', chunk => out.push(chunk)); child.stderr.on('data', chunk => err.push(chunk));
    const timer = setTimeout(() => { killTree(child.pid); reject(new Error(`SyncNet 超时（${config.timeout_ms} ms），已结束进程树`)); }, config.timeout_ms);
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('close', code => { clearTimeout(timer); resolveRun({ code: code ?? -1, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') }); });
  });
}

/** Scores one clip. A missing face track is a normal outcome (`not_measurable`); a crash or timeout throws. */
export async function scoreSyncNet(run: SyncNetRun): Promise<MVSyncNetReport> {
  const drift = verifySyncNetTool(run.config);
  if (!drift.ok) throw new Error(`SyncNet 工具与钉住的版本不一致，拒绝运行：${drift.drift.map(item => `${item.what}（${item.actual === 'missing' ? '缺失' : '哈希变化'}）`).join('、')}`);
  const videoStart = run.video_start_seconds ?? 0;
  const info = await probeMedia(run.video);
  const available = Math.max(0, info.duration_seconds - videoStart), scored = run.duration_seconds === undefined ? available : Math.min(available, run.duration_seconds);
  if (!(scored > 0)) throw new Error('SyncNet 评分区间为空');
  const minTrack = syncnetMinTrack(scored);
  const lock = run.lock_path ?? join(dirname(run.config_path ?? run.config.tool_root), '..', 'locks', 'syncnet.lock');
  mkdirSync(dirname(run.out_json), { recursive: true });
  rmSync(run.out_json, { force: true });
  const args = ['--video', run.video, '--audio', run.audio, '--audio-start', run.audio_start_seconds.toFixed(6), '--min-track', String(minTrack), '--out', run.out_json];
  if (videoStart > 0) args.push('--video-start', videoStart.toFixed(6));
  if (run.duration_seconds !== undefined) args.push('--duration', run.duration_seconds.toFixed(6));
  const result = await withFileLock(resolve(lock), () => runTool(run.config, args));
  if (![0, 2].includes(result.code)) throw new Error(`SyncNet 异常退出 ${result.code}：${result.stderr.split(/\r?\n/).filter(Boolean).slice(-6).join(' | ')}`);
  if (!existsSync(run.out_json)) throw new Error('SyncNet 没有写出结果文件');
  const raw = JSON.parse(readFileSync(run.out_json, 'utf8')) as SyncNetRaw;
  const measured = raw.status === 'ok' && typeof raw.av_offset_frames === 'number' && typeof raw.confidence === 'number';
  if (!measured && raw.status !== 'no_face_track') throw new Error(`SyncNet 结果状态未知：${String(raw.status)}`);
  return {
    schema: 'mv-syncnet-report-v1', target: run.target, status: measured ? 'ok' : 'no_face_track',
    verdict: measured ? syncnetVerdict(raw.av_offset_frames as number, raw.confidence as number) : 'not_measurable',
    av_offset_frames: measured ? raw.av_offset_frames as number : null, lse_c: measured ? raw.confidence as number : null, lse_d: measured && typeof raw.min_dist === 'number' ? raw.min_dist : null,
    face_coverage: typeof raw.face?.coverage === 'number' ? raw.face.coverage : null, min_track_frames: minTrack,
    thresholds: { pass_offset_frames: [-3, 1], pass_lse_c_min: 2.0, fail_lse_c_below: 1.5, fail_offset_outside_frames: [-4, 2] },
    timing_certified: false,
    inputs: { video_sha256: mediaFileSHA(run.video), audio_sha256: mediaFileSHA(run.audio), audio_start_seconds: run.audio_start_seconds, video_start_seconds: videoStart, duration_seconds: run.duration_seconds ?? null },
    tool: { config_sha256: configDigest(run.config), python_sha256: run.config.venv_python.sha256, script_sha256: run.config.score_clip.sha256, model_sha256: run.config.weights.syncnet_model.sha256, s3fd_sha256: run.config.weights.s3fd.sha256 },
    raw_result_sha256: mediaFileSHA(run.out_json), measured_at: (run.now?.() ?? new Date()).toISOString(),
  };
}

// --- shot / assembly scopes ------------------------------------------------------------------------------------------------

/** The ledger's SyncNet value for a version: what ships (the delivered clip) decides, the raw window is the fallback. */
export function shotSyncNetStatus(deliver: Pick<MVSyncNetReport, 'verdict'>, raw: Pick<MVSyncNetReport, 'verdict'> | null): MVSyncNetReport['verdict'] {
  return deliver.verdict !== 'not_measurable' || !raw ? deliver.verdict : raw.verdict;
}
export interface ScoreShotVersionInput {
  config: SyncNetToolConfig; config_path?: string; lock_path?: string; shot_id: string; version: number;
  raw_video: string; deliver_video: string; vocal_audio: string;
  /** Song seconds at the first frame of the raw clip / of the delivered clip. */
  raw_audio_start_seconds: number; deliver_audio_start_seconds: number; out_dir: string;
}
/** Sing/speak shots are scored twice per version: the complete generation window (raw) and the delivered clip. */
export async function scoreShotVersion(input: ScoreShotVersionInput) {
  const base = { config: input.config, ...(input.config_path ? { config_path: input.config_path } : {}), ...(input.lock_path ? { lock_path: input.lock_path } : {}) };
  const raw = await scoreSyncNet({ ...base, video: input.raw_video, audio: input.vocal_audio, audio_start_seconds: input.raw_audio_start_seconds,
    target: { kind: 'shot_raw', shot_id: input.shot_id, version: input.version, assembly: null }, out_json: join(input.out_dir, `syncnet-raw-v${input.version}.json`) });
  const deliver = await scoreSyncNet({ ...base, video: input.deliver_video, audio: input.vocal_audio, audio_start_seconds: input.deliver_audio_start_seconds,
    target: { kind: 'shot_deliver', shot_id: input.shot_id, version: input.version, assembly: null }, out_json: join(input.out_dir, `syncnet-deliver-v${input.version}.json`) });
  return { raw, deliver, status: shotSyncNetStatus(deliver, raw) };
}
export interface ScoreAssemblyInput {
  config: SyncNetToolConfig; config_path?: string; lock_path?: string; assembly: number; video: string; vocal_audio: string; out_dir: string;
  /** Lip segments of the final film: where they start on the output timeline and in the song (frames at 24 fps). */
  segments: { shot_id: string; output_start_frame: number; frames: number; song_start_frame: number }[];
}
/** The finished film is scored once per lip segment, to catch drift introduced by assembly. */
export async function scoreAssemblySegments(input: ScoreAssemblyInput): Promise<MVSyncNetReport[]> {
  const reports: MVSyncNetReport[] = [];
  for (const segment of input.segments) {
    reports.push(await scoreSyncNet({
      config: input.config, ...(input.config_path ? { config_path: input.config_path } : {}), ...(input.lock_path ? { lock_path: input.lock_path } : {}),
      video: input.video, audio: input.vocal_audio, video_start_seconds: segment.output_start_frame / 24, duration_seconds: segment.frames / 24, audio_start_seconds: segment.song_start_frame / 24,
      target: { kind: 'assembly_segment', shot_id: segment.shot_id, version: null, assembly: input.assembly }, out_json: join(input.out_dir, `syncnet-a${input.assembly}-${segment.shot_id}.json`),
    }));
  }
  return reports;
}
