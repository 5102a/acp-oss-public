/** Align frozen lyrics to actual audio with local Whisper and PCM-bound clips.
 * New runs produce an unreviewed draft; modelReview explicitly requests the historical dual-model protocol.
 * Existing attempts and unknown model receipts are reused without rewriting or automatic resubmission. */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { copyFileSync, constants, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
export interface LyricsAlignmentHttp { get(path: string): Promise<any>; download(id: string): Promise<Buffer>; put?(path: string, body: unknown): Promise<unknown> }
import { lyricsAlignmentLineFinalOk, MUSIC_LYRICS_ALIGNMENT_PREHUMAN_SCHEMA, MusicLyricsAlignmentSummary, PlatformError } from '@acp/contract';
import {
  LYRICS_ALIGN_EVIDENCE_SCHEMA, LYRICS_ALIGN_LIMITS, LYRICS_ALIGN_METHOD, LYRICS_ALIGN_DRAFT_METHOD, LYRICS_ALIGNER_VERSION, LYRICS_CLIP_INSTRUCTION, LYRICS_CONFIDENCE_LOW_BELOW, anchorLines, asrTimedUnits, assertTimeline, buildSungLines, clipRange,
  geminiClipTranscriber, initialTimeline, insideActivity, lineConfidence, lyricsConfidencePolicy, qwenClipTranscriber, renderLrc, renderSrt, resubmissionAudit, verifyTimeline, vocalActivityRegions,
  type ClipRange, type ClipRef, type ClipTranscriber, type GeminiTransport, type SideResult, type SungLine,
} from './lyrics-align-dual.ts';
import { snapshotHash } from '../execution/json-snapshot.ts';
import type { OmniGatewayReviewer } from '../media/omni-gateway-reviewer.ts';

export const LYRICS_ALIGN_RESULT_SCHEMA = 'music-lyrics-align-v1';
const SLUG = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;
const ASR_SCHEMA = 'acp-lyrics-align-asr-v1', ASR_MODEL = 'medium', ASR_DEVICE = 'cpu';
const MODELS = { gemini: 'reviewer-primary', qwen: 'reviewer-secondary' } as const;
const sha = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
const fileSha = (path: string) => sha(readFileSync(path));
const isSha = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const posix = (p: string) => p.split(sep).join('/');
const stripBom = (s: string) => s.charCodeAt(0) === 0xFEFF ? s.slice(1) : s;
const readJson = (path: string) => JSON.parse(stripBom(readFileSync(path, 'utf8')));
const atomicWrite = (path: string, data: string | Buffer) => { mkdirSync(dirname(path), { recursive: true }); const tmp = `${path}.${process.pid}.tmp`; writeFileSync(tmp, data); renameSync(tmp, path); };

export class Refusal extends Error { constructor(readonly missing: string, message: string) { super(message); } }
const refuse = (missing: string, message: string): never => { throw new Refusal(missing, message); };

export interface LyricsAlignArgs { slug?: string; attempt?: number; resolve?: string;
  modelReview?: boolean;
  /** Strict two-pass stage: one boundary candidate, blind + optional recheck, no hidden Qwen resample or fresh attempt. */
  reviewRoundLimit?: number;
  /** Pre-human mode: the finish run directory (finish.json) whose registered master is aligned before the user listens. */
  finishRun?: string;
  /** Pre-human mode only: the song (default: the finish run's evaluation manifest). */
  song?: string }
export interface LyricsAlignDeps {
  http: LyricsAlignmentHttp;
  releasesDir: string;
  ffmpeg?: string; ffprobe?: string;
  /** Runs (or is replaced in tests by) the local Whisper observation; must write request.output_path. */
  asr(request: { audio_path: string; audio_sha256: string; output_path: string; model_name: string; device: string }): void | Promise<void>;
  /** Model clients; created only after every refusal check passed. */
  models(): Promise<{ gemini: GeminiTransport; qwen: Pick<OmniGatewayReviewer, 'reviewAudio'>; identities: Readonly<Record<string, readonly string[]>> }>;
  beforeAttempt?(attempt: number, existing: boolean): void;
  beforeSubmit?(): void;
  authorizeResolution?(record: any): any;
  beforeResolutionWrite?(): void;
  verifyResolution?(path: string, binding: { song_id: string; version_id: string; human_acceptance_id: string; audio_sha256: string; attempt_evidence_sha256: string }): void;
  now?(): string;
}
export interface LyricsAlignResult {
  schema: typeof LYRICS_ALIGN_RESULT_SCHEMA; state: 'verified' | 'needs_review' | 'refused'; slug: string | null; attempt?: number; reused?: boolean;
  /** Pre-human mode: the finish run, the master it aligned, the attempt directory and the page push of align:<song_id>:<version_id>. */
  finish_run?: string; song_id?: string; version_id?: string; attempt_dir?: string; page_push?: { run_key: string; state: 'pushed' | 'failed' | 'skipped'; reason?: string };
  missing?: string[]; message?: string; evidence?: { path: string; sha256: string }; manifest?: { path: string; backup: string | null; written: boolean };
  resolution?: { path: string; sha256: string };
  outputs?: { lrc: { path: string; sha256: string }; srt: { path: string; sha256: string } };
  summary?: Record<string, unknown>; needs_user?: unknown[]; next?: string; external_submission: false;
  /** The automatic ASR alignment (no model review): released as is; the lines the aligner is not sure about are listed on the song page (product spec 1.10). */
  automatic?: { state: 'auto_aligned_unreviewed'; reviewed: false; confidence_low_below: number; low_confidence_lines: number[] };
}

export function lyricsAlignArgs(flags: Record<string, string | boolean>): LyricsAlignArgs {
  const value = (name: string) => { if (flags[name] === true) refuse(name, `--${name} 需要一个值`); return typeof flags[name] === 'string' ? String(flags[name]).trim() || undefined : undefined; };
  const attempt = value('attempt');
  if (attempt !== undefined && !/^[1-9]\d*$/.test(attempt)) refuse('attempt', '--attempt 须为正整数');
  const reviewRoundLimit = value('review-round-limit');
  if (reviewRoundLimit !== undefined && reviewRoundLimit !== '2') refuse('review_round_limit', '--review-round-limit 当前仅支持严格上限 2（blind + 必要 recheck）');
  const resolution = value('resolve'), finishRun = value('finish-run'), song = value('song');
  if (flags['model-review'] !== undefined && flags['model-review'] !== true) refuse('model-review', '--model-review 是无参数开关');
  if (finishRun !== undefined && (value('slug') !== undefined || resolution !== undefined)) refuse('finish-run', '--finish-run（试听前预对齐）不能与 --slug 或 --resolve 同时使用');
  if (song !== undefined && finishRun === undefined) refuse('song', '--song 只用于 --finish-run 模式');
  return { slug: value('slug'), ...(attempt !== undefined ? { attempt: Number(attempt) } : {}), ...(resolution !== undefined ? { resolve: resolution } : {}),
    ...(finishRun !== undefined ? { finishRun } : {}), ...(song !== undefined ? { song } : {}), ...(flags['model-review'] === true ? { modelReview: true } : {}), ...(reviewRoundLimit === undefined ? {} : { reviewRoundLimit: 2 }) };
}

type AlignmentReviewPolicy = { path: string; sha256: string; document: Record<string, unknown>; release(): void };
type AlignmentReviewStage = {policy: AlignmentReviewPolicy | null; release(): void};
function inheritedAlignmentPolicy(evidencePaths: string[]): {sha256: string; document: Record<string, unknown>} | null {
  let inherited: {sha256: string; document: Record<string, unknown>} | null = null;
  for (const path of evidencePaths) {
    if (!existsSync(path)) continue;
    const policy = readJson(path).protocol?.review_policy;
    if (!policy) continue;
    if (!isSha(policy.sha256) || !policy.document || sha(JSON.stringify(policy.document, null, 2) + '\n') !== policy.sha256)
      refuse('review_round_limit', '继承证据的两轮策略文档与摘要不符；不新增模型请求或重写旧记录');
    if (inherited && inherited.sha256 !== policy.sha256) refuse('review_round_limit', '历史证据包含互相冲突的阶段策略；保留原记录先对账');
    inherited = policy;
  }
  return inherited;
}
/** A new opt-in policy never reinterprets old attempts. Its only engine round contains at most two actual dual-review passes. */
function openAlignmentReviewPolicy(stageDir: string, requested: number | undefined, attempt: number, historyReader: () => number[], evidencePaths: (attempts: number[]) => string[], binding: {song_id: string; version_id: string; audio_sha256: string}): AlignmentReviewStage {
  const path = join(stageDir, 'alignment-review-policy.json');
  if (requested !== undefined && requested !== 2) refuse('review_round_limit', 'reviewRoundLimit 当前仅支持严格上限 2');
  mkdirSync(stageDir, {recursive: true});
  const lockPath = join(stageDir, '.alignment-review-policy.lock'), mine = String(process.pid);
  if (existsSync(lockPath)) {
    const owner = readFileSync(lockPath, 'utf8'); let live = true;
    if (!/^[1-9]\d*$/.test(owner)) refuse('review_round_limit', '同阶段锁归属不明；不另开模型请求');
    try { process.kill(Number(owner), 0); } catch (error: any) { if (error?.code === 'ESRCH') live = false; }
    if (live) refuse('review_round_limit', '同阶段对齐仍在执行；只等待原进程，不另开模型请求');
    if (readFileSync(lockPath, 'utf8') === owner) unlinkSync(lockPath);
  }
  try { writeFileSync(lockPath, mine, {flag: 'wx'}); } catch { return refuse('review_round_limit', '同阶段对齐已被其他执行者占用；不另开模型请求'); }
  const release = () => { if (existsSync(lockPath) && readFileSync(lockPath, 'utf8') === mine) unlinkSync(lockPath); };
  try {
    // Every caller locks first, including legacy: its await points cannot race a new strict policy into existence.
    const history = historyReader(), inherited = inheritedAlignmentPolicy(evidencePaths(history));
    if (requested === undefined && !existsSync(path) && !inherited) return {policy: null, release};
    if (attempt > 1) refuse('review_round_limit', '本阶段两轮上限只允许原 attempt-1 的 blind + 必要 recheck；不得用新 attempt 重置');
    if (!existsSync(path) && history.length && !inherited) refuse('review_round_limit', '已有未冻结限额的对齐历史，不能补写两轮上限或重置账本；保留原记录先对账');
    const document = {schema: 'music-lyrics-align-review-policy-v1', max_review_rounds: 2, max_engine_rounds: 1, max_attempts: 1,
      qwen_degenerate_retry: false, binding, instruction_sha256: sha(LYRICS_CLIP_INSTRUCTION), models: {...MODELS}};
    const bytes = JSON.stringify(document, null, 2) + '\n';
    if (inherited && inherited.sha256 !== sha(bytes)) refuse('review_round_limit', '继承的阶段策略与当前母带/版本/模型/指令不一致；不新增请求或覆盖策略');
    if (existsSync(path)) { if (readFileSync(path, 'utf8') !== bytes) refuse('review_round_limit', '对齐阶段限额/母带/版本/模型/指令已冻结，不能修改或重置'); }
    else writeFileSync(path, bytes, {flag: 'wx'});
    return {policy: {path, sha256: fileSha(path), document, release}, release};
  } catch (error) { release(); throw error; }
}
function assertCachedReviewPolicy(policy: AlignmentReviewPolicy | null, evidence: any): void {
  if (policy && (evidence.protocol?.review_policy?.sha256 !== policy.sha256 || evidence.rounds?.length > 1))
    refuse('review_round_limit', '缓存证据未绑定本阶段的真实两轮策略；不改写旧证据或新增模型请求');
}
const alignmentProtocolLimits = (policy: AlignmentReviewPolicy | null) => policy ? {...LYRICS_ALIGN_LIMITS, max_rounds: 1, review_round_limit: 2, max_attempts: 1, qwen_degenerate_retry: false} : LYRICS_ALIGN_LIMITS;
const alignmentPolicyEvidence = (policy: AlignmentReviewPolicy | null) => policy ? {review_policy: {sha256: policy.sha256, document: policy.document}} : {};

export const asrScript = fileURLToPath(new URL('../../../../scripts/music_publisher/lyrics_align_asr.py', import.meta.url));
const alignEngine = fileURLToPath(new URL('../../../../scripts/align_engine.py', import.meta.url));
/** Content-addressed ASR cache key: same audio, model, device and the exact aligner scripts give the same observation file (computed once, shared by attempts). */
export function asrCacheKey(audioSha: string): string {
  return sha(JSON.stringify({ schema: ASR_SCHEMA, audio_sha256: audioSha, model_name: ASR_MODEL, device: ASR_DEVICE, script_sha256: fileSha(asrScript), align_engine_sha256: fileSha(alignEngine) })).slice(0, 24);
}

/** Vocal stem and master in one timebase, proven by the on-chain lineage: the finalized version's own assets, the mix/master node report binding the vocal input to the
 *  master output with identical sample rate and frame count, and a vocal filter chain without any time shift. */
type Lineage = { verified: boolean; reason: string | null; vocal: { path: string; sha256: string } | null; checks: Record<string, unknown> };
function vocalLineage(directory: string, manifest: any, version: any, masterSha: string): Lineage {
  return vocalLineageOf(directory, manifest.release_assets?.vocal_audio?.wav_24bit, manifest.release_assets?.production_reports?.mix_master, version, masterSha);
}
function vocalLineageOf(directory: string, vocalRef: any, reportRef: any, version: any, masterSha: string): Lineage {
  const checks: Record<string, unknown> = {};
  try {
    if (!vocalRef?.path || !isSha(vocalRef.sha256) || !reportRef?.path || !isSha(reportRef.sha256)) throw new Error('清单缺少人声分轨或混音母带报告引用');
    const vocalPath = contained(directory, vocalRef.path), reportPath = contained(directory, reportRef.path);
    if (fileSha(vocalPath) !== vocalRef.sha256 || fileSha(reportPath) !== reportRef.sha256) throw new Error('人声分轨或混音报告字节与清单不符');
    const asset = (role: string, label: string) => (version.assets ?? []).filter((a: any) => a.role === role && a.label === label);
    const [vocalAsset] = asset('stem', 'vocal'), [reportAsset] = asset('qc_report', 'mix_master_report'), [masterAsset] = asset('master', 'master');
    checks.version_assets = { vocal: vocalAsset?.sha256 ?? null, mix_master_report: reportAsset?.sha256 ?? null, master: masterAsset?.sha256 ?? null };
    if (vocalAsset?.sha256 !== vocalRef.sha256 || reportAsset?.sha256 !== reportRef.sha256 || masterAsset?.sha256 !== masterSha) throw new Error('人声分轨/混音报告/母带不是定稿版本的链上资产');
    const report = readJson(reportPath), files = report?.receipt?.files ?? {};
    if (report?.inputs?.vocal?.sha256 !== vocalRef.sha256 || report?.outputs?.master?.sha256 !== masterSha) throw new Error('混音母带报告没有把该人声分轨绑定到该母带');
    const v = files.vocal_wav, m = files.master;
    if (v?.sha256 !== vocalRef.sha256 || m?.sha256 !== masterSha || v.sample_rate !== m.sample_rate || v.frames !== m.frames || !Number.isInteger(v.frames)) throw new Error('人声分轨与母带的采样率或样本数不一致');
    const filter = String(report?.receipt?.filters?.vocal ?? '');
    if (!filter.startsWith('asetpts=PTS-STARTPTS') || /adelay|atrim|apad|atempo|asetrate|aloop|areverse|rubberband/.test(filter)) throw new Error('人声滤镜链含时间偏移类处理');
    Object.assign(checks, { report_schema: report.schema, frames: v.frames, sample_rate: v.sample_rate, vocal_filter: filter });
    return { verified: true, reason: null, vocal: { path: vocalPath, sha256: vocalRef.sha256 }, checks };
  } catch (error) { return { verified: false, reason: String(error instanceof Error ? error.message : error), vocal: null, checks }; }
}
function contained(directory: string, value: string): string {
  const path = resolve(directory, value);
  if (!path.startsWith(resolve(directory) + sep)) refuse('path', `路径越出发行目录：${value}`);
  return path;
}

function probe(ffprobe: string, path: string): { sample_rate: number; channels: number; frames: number } {
  const out = JSON.parse(execFileSync(ffprobe, ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=sample_rate,channels,duration_ts', '-of', 'json', path], { encoding: 'utf8', windowsHide: true }));
  const s = out.streams?.[0];
  const result = { sample_rate: Number(s?.sample_rate), channels: Number(s?.channels), frames: Number(s?.duration_ts) };
  if (!Number.isInteger(result.sample_rate) || !Number.isInteger(result.channels) || !Number.isInteger(result.frames) || result.frames <= 0) refuse('master_probe', '母带无法读取采样率/声道/样本数');
  return result;
}
function probeFormat(ffprobe: string, path: string): { sample_rate: number; channels: number; codec: string } {
  let s: any;
  try { s = JSON.parse(execFileSync(ffprobe, ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=sample_rate,channels,codec_name', '-of', 'json', path], { encoding: 'utf8', windowsHide: true })).streams?.[0]; }
  catch { throw new Refusal('played_pcm', `无法读取音频：${path}`); }
  return { sample_rate: Number(s?.sample_rate), channels: Number(s?.channels), codec: String(s?.codec_name ?? '') };
}
const decodeS32 = (ffmpeg: string, path: string) => execFileSync(ffmpeg, ['-v', 'error', '-nostdin', '-i', path, '-f', 's32le', '-c:a', 'pcm_s32le', '-'], { maxBuffer: 2 * 1024 * 1024 * 1024, windowsHide: true });

/** Exact master clip [start_sample, end_sample) as FLAC (24-bit kept). Accepted only when decoding it reproduces the master's PCM slice; an existing file is re-verified, never replaced. */
export function makeClipCutter(o: { ffmpeg: string; master: string; masterPcm: Buffer; channels: number; sampleRate: number; releaseDir: string }) {
  const frameBytes = 4 * o.channels;
  return (range: ClipRange, path: string): ClipRef & { audio: Buffer } => {
    const slice = o.masterPcm.subarray(range.start_sample * frameBytes, range.end_sample * frameBytes), pcm_sha256 = sha(slice);
    if (!existsSync(path)) {
      mkdirSync(dirname(path), { recursive: true });
      const tmp = `${path}.${process.pid}.tmp.flac`;
      execFileSync(o.ffmpeg, ['-v', 'error', '-nostdin', '-y', '-i', o.master, '-af', `atrim=start_sample=${range.start_sample}:end_sample=${range.end_sample}`, '-c:a', 'flac', tmp], { windowsHide: true });
      if (sha(decodeS32(o.ffmpeg, tmp)) !== pcm_sha256) { unlinkSync(tmp); refuse('clip_exact', `片段解码后与母带样本不一致：${path}`); }
      renameSync(tmp, path);
    } else if (sha(decodeS32(o.ffmpeg, path)) !== pcm_sha256) refuse('clip_exact', `已存在的片段与母带样本不一致：${path}`);
    const audio = readFileSync(path);
    return { path: posix(relative(o.releaseDir, path)), sha256: sha(audio), pcm_sha256, start_sample: range.start_sample, end_sample: range.end_sample,
      start_sec: Math.round(range.start_sample / o.sampleRate * 1e6) / 1e6, end_sec: Math.round(range.end_sample / o.sampleRate * 1e6) / 1e6, bytes: audio.length, audio };
  };
}

const evidenceName = (attempt: number) => `lyrics-alignment-dual-attempt-${attempt}.json`;
function existingAttempts(metadataDir: string): number[] {
  const out = new Set<number>();
  if (existsSync(metadataDir)) for (const name of readdirSync(metadataDir)) { const m = /^lyrics-alignment-dual-attempt-(\d+)\.json$/.exec(name); if (m) out.add(Number(m[1])); }
  const work = join(metadataDir, 'lyrics-alignment');
  if (existsSync(work)) for (const name of readdirSync(work)) { const m = /^attempt-(\d+)$/.exec(name); if (m) out.add(Number(m[1])); }
  return [...out].sort((a, b) => a - b);
}

/** lyrics_alignment.alignment_basis of an automatic timeline (same value as release-prepare). */
export const AUTO_ALIGNMENT_BASIS = 'dual_model_auto_alignment_open_lines_unruled';
/** The state of an automatic ASR draft in the manifest (product spec 1.10): released as is, never shown as verified. release_contract.py accepts it with its draft evidence. */
export const AUTO_UNREVIEWED_STATE = 'auto_aligned_unreviewed';
/** Lines of a draft evidence record below its own confidence threshold, in line order. */
export const lowConfidenceLines = (evidence: any): any[] => {
  const below = evidence?.confidence_policy?.low_below;
  return typeof below !== 'number' ? [] : (Array.isArray(evidence.lines) ? evidence.lines : []).filter((l: any) => typeof l?.confidence === 'number' && l.confidence < below);
};
const automaticInfo = (lines: any[]) => ({ state: AUTO_UNREVIEWED_STATE as 'auto_aligned_unreviewed', reviewed: false as const, confidence_low_below: LYRICS_CONFIDENCE_LOW_BELOW,
  low_confidence_lines: lines.filter(l => typeof l?.confidence === 'number' && l.confidence < LYRICS_CONFIDENCE_LOW_BELOW).map(l => l.line_index as number).sort((a, b) => a - b) });
const draftNext = (lines: any[]) => {
  const low = automaticInfo(lines).low_confidence_lines;
  return `已生成实际音频的自动对齐（未做模型审核），可直接用于发行；${low.length ? `第 [${low.join(', ')}] 句把握不高，已列在歌曲页，可以顺便听一下（不必逐句确认）` : '每一句把握都够高，不需要用户逐句确认'}`;
};
/** Historical dual-model open lines remain auto_aligned; the ASR draft is auto_aligned_unreviewed (released with per-line confidence, no per-line ruling). */
const evidenceAlignment = (evidence: any, evidenceRef: { path: string; sha256: string }, now: string) => {
  const verified = evidence.state === 'verified', draft = evidence.method === LYRICS_ALIGN_DRAFT_METHOD;
  const open = (Array.isArray(evidence.lines) ? evidence.lines : []).filter((l: any) => !lyricsAlignmentLineFinalOk(l)).map((l: any) => l.line_index).sort((a: number, b: number) => a - b);
  return {
    state: verified ? 'verified' : draft ? AUTO_UNREVIEWED_STATE : 'auto_aligned', method: evidence.method, audio_sha256: evidence.audio.sha256, evidence: evidenceRef, attempt: evidence.attempt, models: evidence.models,
    lines_total: evidence.summary.lines_total,
    ...(draft ? { alignment_basis: 'asr_alignment_not_reviewed', low_confidence_lines: lowConfidenceLines(evidence).map((l: any) => l.line_index).sort((a: number, b: number) => a - b) }
      : verified ? {} : { alignment_basis: AUTO_ALIGNMENT_BASIS, model_unverified_lines: open,
        disputed: evidence.needs_user.map((l: any) => ({ line_index: l.line_index, text: l.text, start: l.start, end: l.end, status: l.status, reason: l.reason })) }),
    updated_at: now };
};
/** Manifest change: the LRC/SRT references of one evidence record and its lyrics_alignment. The previous manifest is kept as a .bak next to it. */
function applyManifest(manifestPath: string, evidence: any, alignment: Record<string, unknown>, now: string): { backup: string | null; written: boolean } {
  const manifest = readJson(manifestPath);
  const next = structuredClone(manifest);
  next.release_assets ??= {}; next.release_assets.lyrics_and_subtitles ??= {};
  next.release_assets.lyrics_and_subtitles.lrc = { path: evidence.outputs.lrc.path, sha256: evidence.outputs.lrc.sha256 };
  next.release_assets.lyrics_and_subtitles.srt = { path: evidence.outputs.srt.path, sha256: evidence.outputs.srt.sha256 };
  next.lyrics_alignment = alignment;
  const same = (a: any, b: any) => JSON.stringify({ ...a, updated_at: null }) === JSON.stringify({ ...b, updated_at: null });
  if (same(manifest.lyrics_alignment ?? {}, alignment) && JSON.stringify(manifest.release_assets?.lyrics_and_subtitles) === JSON.stringify(next.release_assets.lyrics_and_subtitles)) return { backup: null, written: false };
  next.updated_at = now;
  const stamp = now.replace(/[-:]/g, '').replace(/\..*$/, '');
  let backup = `${manifestPath}.${stamp}.bak`;
  for (let n = 2; existsSync(backup); n++) backup = `${manifestPath}.${stamp}-${n}.bak`;
  copyFileSync(manifestPath, backup, constants.COPYFILE_EXCL);
  atomicWrite(manifestPath, JSON.stringify(next, null, 2) + '\n');
  return { backup, written: true };
}
/** Deliverable at its fixed name; a different existing file is moved into the attempt's backup folder first (never silently lost). */
function placeDeliverable(path: string, text: string, backupDir: string): { sha256: string } {
  const bytes = Buffer.from(text, 'utf8');
  if (existsSync(path) && fileSha(path) !== sha(bytes)) { mkdirSync(backupDir, { recursive: true }); copyFileSync(path, join(backupDir, `${Date.now()}-${path.split(sep).at(-1)}`), constants.COPYFILE_EXCL); }
  atomicWrite(path, bytes);
  return { sha256: sha(bytes) };
}

/** Refusals shared by the alignment and the resolution: a human-finalized binding and the release master's bytes being that binding's audio. */
function releaseContext(slug: string | undefined, releasesDir: string) {
  if (!slug || !SLUG.test(slug)) refuse('slug', '需要 --slug <发行目录名>（字母、数字、下划线、连字符）');
  const releaseDir = resolve(releasesDir, slug!), metadataDir = join(releaseDir, 'metadata'), manifestPath = join(metadataDir, 'release_manifest.json');
  if (!existsSync(manifestPath)) refuse('manifest', `发行目录没有 metadata/release_manifest.json：${releaseDir}`);
  const manifest = readJson(manifestPath), binding = manifest?.acp_binding;
  if (binding?.state !== 'human_finalized' || typeof binding.human_acceptance_id !== 'string' || !binding.human_acceptance_id || typeof binding.song_id !== 'string' || typeof binding.version_id !== 'string')
    refuse('human_finalized', '发行清单的 acp_binding 不是用户真人定稿（state=human_finalized 且有 human_acceptance_id）：先由用户在页面认可定稿，再 release-prepare');
  const masterRef = manifest.release_assets?.master_audio?.wav_24bit;
  if (!masterRef?.path || !isSha(masterRef.sha256)) refuse('master', '发行清单没有 release_assets.master_audio.wav_24bit {path,sha256}');
  const masterPath = contained(releaseDir, masterRef.path);
  if (!existsSync(masterPath)) refuse('master', `发行母带文件不存在：${masterPath}`);
  const masterSha = fileSha(masterPath);
  if (masterSha !== masterRef.sha256 || masterSha !== binding.audio_sha256) refuse('master_sha', `发行母带字节（${masterSha.slice(0, 12)}…）与清单登记或真人定稿的音频（${String(binding.audio_sha256).slice(0, 12)}…）不一致`);
  return { releaseDir, metadataDir, manifestPath, manifest, binding, masterPath, masterSha };
}

/** Whisper alignment of the sung lines to the master (vocal stem when its lineage is proven, else the master) and the dual-model clip verification.
 *  Shared by the release mode (--slug, root = the release directory) and the pre-human mode (--finish-run, root = the attempt directory): every path
 *  recorded in the evidence is relative to `root`. */
async function alignAndVerify(o: { root: string; masterPath: string; masterSha: string; lineage(version: any): Lineage; version: any; sung: ReturnType<typeof buildSungLines>;
  asrDir: string; workDir: string; deps: LyricsAlignDeps; ffmpeg: string; ffprobe: string; reviewPolicy: AlignmentReviewPolicy | null; modelReview?: boolean }) {
  const { root: releaseDir, masterPath, masterSha, sung, asrDir, workDir, deps, ffmpeg, ffprobe } = o;
  // ---- alignment: Whisper on the vocal stem (lineage-verified) and on the master; the better-anchored one gives the times (master timebase) -------------
  const master = probe(ffprobe, masterPath), durationSec = master.frames / master.sample_rate;
  const lineage = o.lineage(o.version);
  const observe = async (role: 'vocal_stem' | 'master', audioPath: string, audioSha: string) => {
    const output = join(asrDir, `asr-${asrCacheKey(audioSha)}.json`);
    mkdirSync(asrDir, { recursive: true });
    if (!existsSync(output)) await deps.asr({ audio_path: audioPath, audio_sha256: audioSha, output_path: output, model_name: ASR_MODEL, device: ASR_DEVICE });
    if (!existsSync(output)) refuse('asr', `Whisper 观察没有生成：${output}`);
    const record = readJson(output);
    if (record.schema !== ASR_SCHEMA || record.source_audio_sha256 !== audioSha || record.implementation?.model_name !== ASR_MODEL || !isSha(record.implementation?.checkpoint_sha256) || record.lyrics_text_given_to_asr !== false) refuse('asr', `Whisper 观察记录不符：${output}`);
    const units = asrTimedUnits(record.segments.flatMap((s: any) => s.words ?? [])), anchors = anchorLines(sung.lines, units);
    return { role, audio_sha256: audioSha, path: posix(relative(releaseDir, output)), sha256: fileSha(output), record, units, anchors, strong: anchors.reduce((a, x) => a + x.strong, 0) };
  };
  const sources = [...(lineage.verified ? [await observe('vocal_stem', lineage.vocal!.path, lineage.vocal!.sha256)] : []), await observe('master', masterPath, masterSha)];
  const chosen = [...sources].sort((a, b) => b.strong - a.strong)[0]!;
  const activitySource = sources.find(s => s.role === 'vocal_stem') ?? chosen;
  const activity = vocalActivityRegions(activitySource.record.envelope.db, activitySource.record.envelope.hop_sec);
  const initial = initialTimeline(sung.lines, chosen.anchors, activity.regions, durationSec);
  assertTimeline(initial.timing, durationSec);

  const masterPcm = decodeS32(ffmpeg, masterPath);
  if (masterPcm.length !== master.frames * 4 * master.channels) refuse('master_decode', '母带解码样本数与 ffprobe 不一致');
  const cutClip = makeClipCutter({ ffmpeg, master: masterPath, masterPcm, channels: master.channels, sampleRate: master.sample_rate, releaseDir });
  if (!o.modelReview) {
    if (existsSync(join(workDir, 'requests'))) refuse('model_review_history', '该attempt已有模型请求日志；保留原请求与unknown状态，不改写为自动对齐草稿');
    const lines = sung.lines.map((line, i) => { const active = insideActivity(activity.regions, initial.timing[i]!); return { ...line, ...initial.timing[i]!, initial_start: initial.timing[i]!.start, initial_end: initial.timing[i]!.end,
      timing_origin: initial.origin[i], adjusted: false, vocal_active: active, status: 'needs_review', round: 0,
      reason: 'automatic_alignment_not_reviewed', consensus_status: 'not_requested', final: {},
      confidence: lineConfidence(chosen.anchors[i]!, initial.origin[i]!, initial.timing[i]!, active) }; });
    const clips = lines.map(line => { const { audio: _audio, ...clip } = cutClip(clipRange(line, master.sample_rate, master.frames), join(workDir, 'clips', `line-${line.line_index}.flac`)); return { line_index: line.line_index, start: line.start, end: line.end, clip }; });
    return { master, durationSec, sources, chosen, activitySource, activity, initial,
      verified: { timing: initial.timing, rounds: [] as Awaited<ReturnType<typeof verifyTimeline>>['rounds'] },
      rounds: [{ round: 0, lines: clips, adjustments: [], blind: { gemini: {}, qwen: {} }, recheck: { gemini: {}, qwen: {} }, aligned: [], consensus: null }],
      lines, needsUser: lines.map(line => ({ line_index: line.line_index, text: line.text, start: line.start, end: line.end, status: line.status, reason: line.reason })), state: 'needs_review' as const,
      summary: { lines_total: lines.length, verified: 0, adjusted: 0, disputed: lines.length, failed: 0, rounds_used: 0, requests: { gemini: 0, qwen: 0 }, new_requests: 0, unknown_outcomes: 0, dual_review_passes_used: 0 },
      lineage, relPath: (p: string) => posix(relative(releaseDir, p)), transcriptsOf: (_round: number, _index: number) => ({}) };
  }

  // ---- dual-model clip verification --------------------------------------------------------------------------------------------------------------------
  mkdirSync(workDir, { recursive: true });
  let models: Awaited<ReturnType<LyricsAlignDeps['models']>>;
  try { models = await deps.models(); } catch (e) { if (e instanceof Refusal || e instanceof PlatformError) throw e; throw new Refusal('model_transport', `模型传输未就绪，未发出任何请求：${String(e instanceof Error ? e.message : e).slice(0, 300)}`); }
  const qwenReviewer: Pick<OmniGatewayReviewer, 'reviewAudio'> = o.reviewPolicy ? {
    // Override only this caller's hook: a degenerate 2xx must not silently consume another review pass.
    reviewAudio: (input, hooks, options) => models.qwen.reviewAudio(input, {...hooks, retryDegenerate: () => false}, options),
  } : models.qwen;
  const verified = await verifyTimeline({ workDir, lines: sung.lines, initial: initial.timing, durationSec, sampleRate: master.sample_rate, totalFrames: master.frames, cutClip,
    gemini: geminiClipTranscriber({ transport: models.gemini, journalDir: join(workDir, 'requests', 'gemini'), identities: models.identities, beforeSubmit: deps.beforeSubmit }),
    qwen: qwenClipTranscriber({ reviewer: qwenReviewer, journalDir: join(workDir, 'requests', 'qwen'), beforeSubmit: deps.beforeSubmit }), units: chosen.units, regions: activity.regions,
    ...(o.reviewPolicy ? {maxRounds: 1} : {}) });

  // ---- evidence, deliverables, manifest ------------------------------------------------------------------------------------------------------------------
  const relPath = (p: string) => posix(relative(releaseDir, p));
  const receiptRef = (r: SideResult) => { const abs = r.outcome.receipt_path, receipt = readJson(abs);
    return { request_id: r.request_id, receipt: { path: relPath(abs), sha256: fileSha(abs) }, status: r.outcome.status, reasons: r.outcome.reasons, reused: r.outcome.reused,
      returned_model: r.outcome.returned_model, response_id: r.outcome.response_id, request_sha256: receipt.request_sha256 ?? receipt.request_sha256s ?? null,
      response_sha256: receipt.response_sha256 ?? receipt.responses?.map((x: any) => x.response_sha256) ?? null, gateway_proof: receipt.gateway_proof ?? null,
      heard_lyrics: r.outcome.heard_lyrics, uncertain: r.outcome.uncertain, tier: r.tier, score: r.score }; };
  const sides = (x: Record<string, SideResult>) => Object.fromEntries(Object.entries(x).map(([k, v]) => [k, receiptRef(v)]));
  const rounds = verified.rounds.map(r => ({ round: r.round, lines: r.lines, adjustments: r.adjustments, blind: { gemini: sides(r.blind.gemini), qwen: sides(r.blind.qwen) },
    recheck: { gemini: sides(r.recheck.gemini), qwen: sides(r.recheck.qwen) }, aligned: r.aligned, consensus: r.record }));
  const transcriptsOf = (round: number, index: number) => {
    const r = verified.rounds.find(x => x.round === round)!, pick = (side: 'gemini' | 'qwen') => ({ blind: r.blind[side][String(index)]?.outcome.heard_lyrics ?? null, recheck: r.recheck[side][String(index)]?.outcome.heard_lyrics ?? null,
      blind_tier: r.blind[side][String(index)]?.tier ?? null, recheck_tier: r.recheck[side][String(index)]?.tier ?? null });
    return { gemini: pick('gemini'), qwen: pick('qwen') };
  };
  const lines = verified.final.map(f => {
    const line = sung.lines[f.line_index]!, t = verified.timing[f.line_index]!, init = initial.timing[f.line_index]!;
    const finalTier = (side: 'gemini' | 'qwen') => f.resolved[side].recheck?.tier ?? f.resolved[side].initial.tier;
    return { line_index: f.line_index, text: line.text, section_id: line.section_id, line_id: line.line_id, repeat: line.repeat, start: t.start, end: t.end,
      initial_start: init.start, initial_end: init.end, timing_origin: initial.origin[f.line_index], adjusted: init.start !== t.start || init.end !== t.end,
      vocal_active: insideActivity(activity.regions, t), status: f.status, round: f.round, reason: f.reason, consensus_status: f.resolved.status,
      final: { gemini: { tier: finalTier('gemini') }, qwen: { tier: finalTier('qwen') } } };
  });
  const needsUser = lines.filter(l => l.status !== 'verified').map(l => ({ line_index: l.line_index, text: l.text, start: l.start, end: l.end, status: l.status, reason: l.reason, transcripts: transcriptsOf(l.round, l.line_index) }));
  const state: 'verified' | 'needs_review' = lines.length === sung.lines.length && lines.every(lyricsAlignmentLineFinalOk) ? 'verified' : 'needs_review';
  const allSides = verified.rounds.flatMap(r => (['gemini', 'qwen'] as const).flatMap(side => [...Object.values(r.blind[side]), ...Object.values(r.recheck[side])].map(x => [side, x] as ['gemini' | 'qwen', SideResult])));
  const summary = { lines_total: sung.lines.length, verified: lines.filter(l => l.status === 'verified').length, adjusted: lines.filter(l => l.adjusted).length,
    disputed: lines.filter(l => l.status === 'disputed').length, failed: lines.filter(l => l.status === 'failed').length, rounds_used: verified.rounds.length,
    requests: { gemini: allSides.filter(([s]) => s === 'gemini').length, qwen: allSides.filter(([s]) => s === 'qwen').length },
    new_requests: allSides.filter(([, x]) => !x.outcome.reused).length, unknown_outcomes: allSides.filter(([, x]) => x.outcome.status === 'unknown').length,
    dual_review_passes_used: verified.rounds.reduce((n, round) => n + (Object.keys(round.blind.gemini).length || Object.keys(round.blind.qwen).length ? 1 : 0)
      + (Object.keys(round.recheck.gemini).length || Object.keys(round.recheck.qwen).length ? 1 : 0), 0) };
  return { master, durationSec, sources, chosen, activitySource, activity, initial, verified, rounds, lines, needsUser, state, summary, lineage, relPath, transcriptsOf };
}

export async function runLyricsAlign(args: LyricsAlignArgs, deps: LyricsAlignDeps): Promise<LyricsAlignResult> {
  if (args.resolve !== undefined) return runLyricsAlignResolve(args, deps);
  if (args.finishRun !== undefined) return runLyricsAlignFinishRun(args, deps);
  const base: LyricsAlignResult = { schema: LYRICS_ALIGN_RESULT_SCHEMA, state: 'refused', slug: args.slug ?? null, external_submission: false };
  const now = deps.now?.() ?? new Date().toISOString(), ffmpeg = deps.ffmpeg ?? 'ffmpeg', ffprobe = deps.ffprobe ?? 'ffprobe';
  let reviewPolicy: AlignmentReviewPolicy | null = null;
  let releaseReviewStage = () => {};
  try {
    // ---- refusals: human finalization and the master bytes ------------------------------------------------------------------------------------------------
    const { releaseDir, metadataDir, manifestPath, manifest, binding, masterPath, masterSha } = releaseContext(args.slug, deps.releasesDir);

    // ---- Runtime: finalization, lyrics, v3 report ---------------------------------------------------------------------------------------------------------
    const song = await deps.http.get(`/songs/${encodeURIComponent(binding.song_id)}`), fin = song?.finalization;
    if (fin?.kind !== 'human' || song.finalized_version_id !== binding.version_id || fin.version_id !== binding.version_id || fin.human_acceptance_id !== binding.human_acceptance_id || fin.candidate?.sha256 !== masterSha)
      refuse('human_finalized', 'Runtime 的真人定稿与发行清单的 acp_binding 不一致（kind/版本/认可记录/母带）');
    const reportRef = fin.lyrics_fidelity_report ?? binding.lyrics_fidelity_report;
    if (reportRef && (!reportRef.material_id || !isSha(reportRef.sha256) || (binding.lyrics_fidelity_report && binding.lyrics_fidelity_report.sha256 !== reportRef.sha256))) refuse('lyrics_report', '定稿绑定的可选母带歌词报告不一致');
    const version = await deps.http.get(`/songs/${encodeURIComponent(binding.song_id)}/versions/${encodeURIComponent(binding.version_id)}`);
    if (binding.version_sha256 && version.content_sha256 !== binding.version_sha256) refuse('version_sha256', '定稿版本内容摘要与清单不一致');

    // ---- attempt ------------------------------------------------------------------------------------------------------------------------------------------
    const attempts = existingAttempts(metadataDir), latest = attempts.at(-1) ?? 0;
    const attempt = args.attempt ?? (latest || 1);
    if (attempt > LYRICS_ALIGN_LIMITS.max_rounds) refuse('attempt', `--attempt ${attempt} 超过每类任务最多 ${LYRICS_ALIGN_LIMITS.max_rounds} 次：先诊断流水线`);
    if (attempt > latest + 1) refuse('attempt', `尝试编号须连续：已有到第 ${latest} 次，下一次是 --attempt ${latest + 1}`);
    deps.beforeAttempt?.(attempt, attempts.includes(attempt));
    const reviewStage = openAlignmentReviewPolicy(join(metadataDir, 'lyrics-alignment'), args.reviewRoundLimit, attempt, () => existingAttempts(metadataDir), nums => nums.map(n => join(metadataDir, evidenceName(n))),
      {song_id: binding.song_id, version_id: binding.version_id, audio_sha256: masterSha});
    reviewPolicy = reviewStage.policy; releaseReviewStage = reviewStage.release;
    Object.assign(base, { attempt });
    const evidencePath = join(metadataDir, evidenceName(attempt)), evidenceRel = posix(relative(releaseDir, evidencePath));
    if (existsSync(evidencePath)) {
      const evidence = readJson(evidencePath), ref = { path: evidenceRel, sha256: fileSha(evidencePath) };
      assertCachedReviewPolicy(reviewPolicy, evidence);
      if (evidence.audio?.sha256 !== masterSha) refuse('evidence_audio', `第 ${attempt} 次的证据绑定的是另一份母带；用新的 --attempt`);
      for (const out of [evidence.outputs.lrc, evidence.outputs.srt]) { const p = contained(releaseDir, out.path); if (!existsSync(p) || fileSha(p) !== out.sha256) refuse('outputs_changed', `${out.path} 已不是第 ${attempt} 次证据记录的文件；用新的 --attempt 重新生成`); }
      // The latest attempt's manifest entry is restored, except when it already carries the user's resolution of this very record (re-running never undoes it).
      const resolvedHere = manifest.lyrics_alignment?.evidence?.sha256 === ref.sha256 && manifest.lyrics_alignment?.resolution_evidence;
      if (resolvedHere) {
        if (!deps.verifyResolution) refuse('human_identity', '本地裁决副本不能证明真实人工身份；须由目标Runtime核对原事件');
        deps.verifyResolution!(contained(releaseDir, manifest.lyrics_alignment.resolution_evidence.path), { song_id: binding.song_id, version_id: binding.version_id, human_acceptance_id: binding.human_acceptance_id, audio_sha256: masterSha, attempt_evidence_sha256: ref.sha256 });
      }
      const manifestChange = attempt === Math.max(...attempts) && !resolvedHere ? applyManifest(manifestPath, evidence, evidenceAlignment(evidence, ref, now), now) : { backup: null, written: false };
      if (resolvedHere) return { ...base, state: manifest.lyrics_alignment.state, reused: true, evidence: ref, resolution: manifest.lyrics_alignment.resolution_evidence, manifest: { path: manifestPath, ...manifestChange },
        outputs: { lrc: evidence.outputs.lrc, srt: evidence.outputs.srt }, summary: evidence.summary, needs_user: manifest.lyrics_alignment.disputed ?? [], next: '该尝试已有证据记录且清单已带用户裁决（幂等返回，未发出新请求，未改清单）' };
      return { ...base, state: evidence.state, reused: true, evidence: ref, manifest: { path: manifestPath, ...manifestChange }, outputs: { lrc: evidence.outputs.lrc, srt: evidence.outputs.srt },
        summary: evidence.summary, needs_user: evidence.needs_user, next: '该尝试已有证据记录（幂等返回，未发出新请求）' };
    }

    let report: any = null;
    if (reportRef) {
      const reportBytes = await deps.http.download(reportRef.material_id);
      if (sha(reportBytes) !== reportRef.sha256) refuse('lyrics_report', '下载的歌词报告字节与登记摘要不符');
      report = JSON.parse(stripBom(reportBytes.toString('utf8')));
      if (report.audio?.sha256 !== masterSha || report.version_id !== binding.version_id || report.lyrics_sha256 !== snapshotHash(version.lyrics) || report.verdict !== 'pass')
        refuse('lyrics_report', '歌词报告不是该母带、该定稿歌词的通过报告');
    }
    const sung = buildSungLines(version.lyrics, report);

    // ---- alignment (Whisper) and the dual-model clip verification: alignAndVerify -----------------------------------------------------------------------
    const workDir = join(metadataDir, 'lyrics-alignment', `attempt-${attempt}`);
    const core = await alignAndVerify({ root: releaseDir, masterPath, masterSha, lineage: (version: any) => vocalLineage(releaseDir, manifest, version, masterSha), version,
      sung, asrDir: join(metadataDir, 'lyrics-alignment', 'asr'), workDir, deps, ffmpeg, ffprobe, reviewPolicy, modelReview: args.modelReview });
    const { master, durationSec, sources, chosen, activitySource, activity, initial, verified, rounds, lines, needsUser, state, summary, lineage, relPath } = core;

    const title = String(manifest.release_info?.title ?? ''), artist = String(manifest.release_info?.artist ?? '');
    const lrcText = renderLrc(sung.lines, verified.timing, { title, artist, durationSec }), srtText = renderSrt(sung.lines, verified.timing);
    atomicWrite(join(workDir, 'timeline.lrc'), lrcText); atomicWrite(join(workDir, 'timeline.srt'), srtText);
    const lrcPath = join(releaseDir, 'lyrics', `${args.slug}_lyrics.lrc`), srtPath = join(releaseDir, 'lyrics', `${args.slug}_lyrics.srt`), backups = join(workDir, 'replaced-deliverables');
    const outputs = { lrc: { path: relPath(lrcPath), ...placeDeliverable(lrcPath, lrcText, backups) }, srt: { path: relPath(srtPath), ...placeDeliverable(srtPath, srtText, backups) } };
    const evidence = {
      schema: LYRICS_ALIGN_EVIDENCE_SCHEMA, method: args.modelReview ? LYRICS_ALIGN_METHOD : LYRICS_ALIGN_DRAFT_METHOD, aligner_version: LYRICS_ALIGNER_VERSION, slug: args.slug, attempt, created_at: now, state,
      audio: { path: posix(relative(releaseDir, masterPath)), sha256: masterSha, sample_rate: master.sample_rate, channels: master.channels, frames: master.frames, duration_sec: durationSec },
      binding: { song_id: binding.song_id, version_id: binding.version_id, human_acceptance_id: binding.human_acceptance_id, state: binding.state },
      lyrics: { version_lyrics_sha256: snapshotHash(version.lyrics), report: report ? { material_id: reportRef.material_id, sha256: reportRef.sha256, rule_version: report.rule_version, verdict: report.verdict } : null,
        observations: sung.evidence, structural_repeats: sung.repeats, sung_lines: sung.lines },
      aligner: { engine: 'scripts/align_engine.py PrecisionLyricsAligner (existing local checkpoint, official SHA check)', asr_script: { path: 'scripts/music_publisher/lyrics_align_asr.py', sha256: fileSha(asrScript) },
        align_engine_sha256: fileSha(alignEngine), whisper: chosen.record.implementation, parameters: chosen.record.parameters,
        sources: sources.map(s => ({ role: s.role, audio_sha256: s.audio_sha256, observation: { path: s.path, sha256: s.sha256 }, strong_anchors: s.strong, expected_syllables: s.anchors.reduce((a, x) => a + x.units, 0) })),
        chosen_source: chosen.role, timebase: chosen.role === 'master' ? 'master' : 'vocal_stem_same_timebase_as_master', vocal_stem_lineage: { verified: lineage.verified, reason: lineage.reason, checks: lineage.checks },
        vocal_activity: { source: activitySource.role, threshold_db: activity.threshold_db, regions: activity.regions },
        initial: initial.timing.map((t, i) => ({ line_index: i, start: t.start, end: t.end, origin: initial.origin[i], anchors: chosen.anchors[i] })) },
      models: args.modelReview ? { ...MODELS } : {},
      ...(args.modelReview ? {} : { confidence_policy: lyricsConfidencePolicy() }),
      protocol: !args.modelReview ? { model_review_required: false, consensus: 'not_requested', ...alignmentPolicyEvidence(reviewPolicy) } : { consensus: 'dual-model-consensus-v1', scoring: 'lyrics-intelligibility-v3 syllables (line ceiling) + no complete neighbouring line', limits: alignmentProtocolLimits(reviewPolicy), ...alignmentPolicyEvidence(reviewPolicy),
        instruction: LYRICS_CLIP_INSTRUCTION, instruction_sha256: sha(LYRICS_CLIP_INSTRUCTION), expected_text_in_requests: false, ...resubmissionAudit(verified.rounds) },
      rounds, lines, needs_user: needsUser, summary, outputs,
    };
    if (existsSync(evidencePath)) refuse('evidence_exists', `证据记录已存在，不覆盖：${evidencePath}`);
    writeFileSync(evidencePath, JSON.stringify(evidence, null, 2) + '\n', { flag: 'wx' });
    const evidenceRef = { path: evidenceRel, sha256: fileSha(evidencePath) };
    const manifestChange = applyManifest(manifestPath, evidence, evidenceAlignment(evidence, evidenceRef, now), now);
    return { ...base, state, evidence: evidenceRef, manifest: { path: manifestPath, ...manifestChange }, outputs, summary, needs_user: needsUser, ...(args.modelReview ? {} : { automatic: automaticInfo(lines) }),
      next: !args.modelReview ? draftNext(lines)
        : state === 'verified' ? '歌词时间轴已由两模型逐句共识核验；运行 acp music-eval release-preflight 复核发行门禁'
        : summary.unknown_outcomes ? reviewPolicy ? '存在结果未知的原请求：保留回执，只对账原 attempt-1，不重提或增加审查轮；清单按 auto_aligned 记录'
          : `有 ${summary.unknown_outcomes} 个模型请求结果未知（未自动重提）；确认后可用 --attempt ${attempt + 1} 重新请求；清单已按自动对齐（auto_aligned）记录`
          : 'needs_user 中的句子两模型未达成共识或均判不通过：清单已标为自动对齐（auto_aligned，列出 model_unverified_lines），不再等待用户逐句裁决，也不标为已核验；运行 acp music-eval release-preflight 复核发行门禁' };
  } catch (e) {
    if (e instanceof Refusal) return { ...base, state: 'refused', missing: [e.missing], message: e.message };
    throw e;
  } finally { releaseReviewStage(); }
}

// ---- pre-human mode: the finish run's registered master, before the user listens ----------------------------------------------------------------------------
export const PREHUMAN_TARGET_KIND = 'prehuman_master';
const FINISH_STEPS_SCHEMA = 'music-finish-steps-v2';
/** Verdicts of the finish run's master lyrics report that may be aligned before listening (the user decides a needs_human report on the page). */
const PREHUMAN_REPORT_VERDICTS = new Set(['pass', 'needs_human']);
/** Sung-line key on the page: the lyrics line_id, with `#<line_index>` appended for a structural repeat (unique within one evidence record). */
export const sungLineKey = (line: { line_id: string; line_index: number; repeat?: boolean }) => line.repeat ? `${line.line_id}#${line.line_index}` : line.line_id;
/** Open lines = not final ok by both models (exactly what release_contract.py counts as open). */
export function prehumanDisputed(evidence: any): Array<{ line_id: string; line_index: number; text: string; start: number; end: number; heard: { gemini: string; qwen: string }; reason: string }> {
  if (evidence.method === LYRICS_ALIGN_DRAFT_METHOD) return [];
  const transcripts = new Map<number, any>((evidence.needs_user ?? []).map((l: any) => [l.line_index, l.transcripts]));
  const heard = (t: any) => String(t?.recheck ?? t?.blind ?? '').slice(0, 4000);
  return (evidence.lines ?? []).filter((l: any) => !lyricsAlignmentLineFinalOk(l)).map((l: any) => {
    const t = transcripts.get(l.line_index) ?? evidence.prehuman?.open_transcripts?.[String(l.line_index)];
    return { line_id: sungLineKey(l), line_index: l.line_index, text: String(l.text).slice(0, 4000), start: l.start, end: l.end,
      heard: { gemini: heard(t?.gemini), qwen: heard(t?.qwen) }, reason: String(l.reason ?? l.status ?? '').slice(0, 400) };
  });
}
const prehumanAttempts = (alignDir: string) => existsSync(alignDir)
  ? readdirSync(alignDir).map(name => /^attempt-(\d+)$/.exec(name)).filter((m): m is RegExpExecArray => !!m).map(m => Number(m[1])).sort((a, b) => a - b) : [];
/** Where a pre-human attempt lives: <run_dir>/lyrics-align/attempt-<n>/ laid out like a release directory (metadata/…, lyrics/…), so release-prepare copies
 *  metadata/ and lyrics/ into the release unchanged and every path in the evidence stays valid there. */
export function prehumanAttemptPaths(runDir: string, attempt: number) {
  const root = join(resolve(runDir), 'lyrics-align', `attempt-${attempt}`);
  return { root, evidence: join(root, 'metadata', evidenceName(attempt)), workDir: join(root, 'metadata', 'lyrics-alignment', `attempt-${attempt}`), asrDir: join(root, 'metadata', 'lyrics-alignment', 'asr') };
}
/** Latest pre-human attempt of a finish run that completed with an evidence record (release-prepare reads it). */
export function latestPrehumanAttempt(runDir: string): { attempt: number; root: string; evidencePath: string } | null {
  for (const attempt of prehumanAttempts(join(resolve(runDir), 'lyrics-align')).reverse()) {
    const paths = prehumanAttemptPaths(runDir, attempt);
    if (existsSync(paths.evidence)) return { attempt, root: paths.root, evidencePath: paths.evidence };
  }
  return null;
}

/** `--finish-run <run_dir> [--song <song_id>] [--attempt n]`: align the finish run's registered master before the user listens and show the open lines on the page. */
export async function runLyricsAlignFinishRun(args: LyricsAlignArgs, deps: LyricsAlignDeps): Promise<LyricsAlignResult> {
  const runDir = resolve(String(args.finishRun));
  const base: LyricsAlignResult = { schema: LYRICS_ALIGN_RESULT_SCHEMA, state: 'refused', slug: null, finish_run: runDir, external_submission: false };
  const now = deps.now?.() ?? new Date().toISOString(), ffmpeg = deps.ffmpeg ?? 'ffmpeg', ffprobe = deps.ffprobe ?? 'ffprobe';
  let reviewPolicy: AlignmentReviewPolicy | null = null;
  let releaseReviewStage = () => {};
  try {
    // ---- the finish run: register (the master), files (vocal lineage), lyrics (the master's report) -----------------------------------------------------
    const finishPath = join(runDir, 'finish.json');
    if (!existsSync(finishPath)) refuse('finish_run', `--finish-run 目录缺少 finish.json：${runDir}`);
    let finish: any; try { finish = readJson(finishPath); } catch { refuse('finish_run', `finish.json 不是有效 JSON：${finishPath}`); }
    if (finish?.schema !== FINISH_STEPS_SCHEMA) refuse('finish_run', `finish.json 不是链上后期运行（需要 ${FINISH_STEPS_SCHEMA}）`);
    const step = (name: string) => finish.steps?.[name]?.result ?? refuse('finish_run', `finish.json 缺少步骤 ${name}：先完成 finish`);
    const register = step('register'), files = step('files'), lyricsStep = finish.steps?.lyrics?.result;
    if (typeof register.version_id !== 'string' || typeof register.material_id !== 'string' || !isSha(register.sha256)) refuse('finish_run', 'finish.json 的 register 步骤没有 {version_id, material_id, sha256}');
    const versionId: string = register.version_id, masterSha: string = register.sha256;
    // ---- the song: --song, else the evaluation manifest's master track of this version -----------------------------------------------------------------
    let songId = args.song;
    const evalPath = join(runDir, 'evaluation', 'manifest.json');
    if (existsSync(evalPath)) {
      const tracks: any[] = (() => { try { return readJson(evalPath).tracks ?? []; } catch { return []; } })();
      const masterTrack = tracks.find(t => t?.role === 'master' && t?.sha256 === masterSha) ?? tracks.find(t => t?.id === 'master' && t?.sha256 === masterSha);
      if (masterTrack?.song_id && songId && masterTrack.song_id !== songId) refuse('song', `--song ${songId} 与 finish 运行评测清单的歌曲 ${masterTrack.song_id} 不一致`);
      songId ??= typeof masterTrack?.song_id === 'string' ? masterTrack.song_id : undefined;
    }
    if (!songId) refuse('song', '无法确定歌曲：传 --song <song_id>，或 finish 运行需有 evaluation/manifest.json 的母带轨（song_id）');
    Object.assign(base, { song_id: songId, version_id: versionId });
    // ---- Runtime: the version's master asset is the registered master; the downloaded bytes are that master --------------------------------------------
    const version = await deps.http.get(`/songs/${encodeURIComponent(songId!)}/versions/${encodeURIComponent(versionId)}`);
    if (version?.version_id !== versionId || (version.song_id !== undefined && version.song_id !== songId)) refuse('version', 'Runtime 的版本与 finish 运行登记的版本不一致');
    const masterAssets = (version.assets ?? []).filter((a: any) => a.role === 'master');
    if (masterAssets.length !== 1 || masterAssets[0].material_id !== register.material_id || masterAssets[0].sha256 !== masterSha) refuse('master', 'Runtime 版本的母带资产不是 finish 运行登记的母带');
    const projectId = typeof version.project_id === 'string' ? version.project_id : null;

    // ---- attempt ------------------------------------------------------------------------------------------------------------------------------------------
    const alignDir = join(runDir, 'lyrics-align'), attempts = prehumanAttempts(alignDir), latest = attempts.at(-1) ?? 0;
    const attempt = args.attempt ?? (latest || 1);
    if (attempt > LYRICS_ALIGN_LIMITS.max_rounds) refuse('attempt', `--attempt ${attempt} 超过每类任务最多 ${LYRICS_ALIGN_LIMITS.max_rounds} 次：先诊断流水线`);
    if (attempt > latest + 1) refuse('attempt', `尝试编号须连续：已有到第 ${latest} 次，下一次是 --attempt ${latest + 1}`);
    deps.beforeAttempt?.(attempt, attempts.includes(attempt));
    const reviewStage = openAlignmentReviewPolicy(alignDir, args.reviewRoundLimit, attempt, () => prehumanAttempts(alignDir), nums => nums.map(n => prehumanAttemptPaths(runDir, n).evidence),
      {song_id: songId!, version_id: versionId, audio_sha256: masterSha});
    reviewPolicy = reviewStage.policy; releaseReviewStage = reviewStage.release;
    const paths = prehumanAttemptPaths(runDir, attempt), root = paths.root;
    Object.assign(base, { attempt, attempt_dir: root });
    const relPathOf = (p: string) => posix(relative(root, p));
    const push = async (evidence: any, evidenceSha: string): Promise<NonNullable<LyricsAlignResult['page_push']>> => {
      const runKey = `align:${songId}:${versionId}`;
      if (attempt < Math.max(attempt, ...prehumanAttempts(alignDir))) return { run_key: runKey, state: 'skipped', reason: '不是最新一次尝试：页面保留最新尝试' };
      if (!deps.http.put) return { run_key: runKey, state: 'skipped', reason: '离线客户端：未推送页面' };
      if (!projectId) return { run_key: runKey, state: 'skipped', reason: '版本没有 project_id' };
      const draft = evidence.method === LYRICS_ALIGN_DRAFT_METHOD;
      const timeline = evidence.lines.map((line: any) => ({ line_id: sungLineKey(line), line_index: line.line_index, text: line.text,
        start: line.start, end: line.end, verification: lyricsAlignmentLineFinalOk(line) ? 'dual_model' : 'automatic', ...(draft && typeof line.confidence === 'number' ? { confidence: line.confidence } : {}) }));
      const below = evidence.confidence_policy?.low_below;
      const parsed = MusicLyricsAlignmentSummary.safeParse({ schema: MUSIC_LYRICS_ALIGNMENT_PREHUMAN_SCHEMA, master_version_id: versionId, master: { material_id: register.material_id, sha256: masterSha },
        attempt, evidence_sha256: evidenceSha, state: draft ? AUTO_UNREVIEWED_STATE : evidence.state, disputed: prehumanDisputed(evidence), timeline,
        ...(draft && typeof below === 'number' ? { confidence_low_below: below, low_confidence: timeline.filter((line: any) => typeof line.confidence === 'number' && line.confidence < below)
          .map((line: any) => ({ line_id: line.line_id, line_index: line.line_index, text: line.text, start: line.start, end: line.end, confidence: line.confidence })) } : {}) });
      if (!parsed.success) return { run_key: runKey, state: 'skipped', reason: `页面摘要不合约：${parsed.error.issues[0]?.message ?? ''}`.slice(0, 300) };
      try { await deps.http.put(`/music/pipeline/runs/${runKey}`, { kind: 'lyrics_alignment', project_id: projectId, song_id: songId, version_id: versionId, state: parsed.data.state, summary: parsed.data }); return { run_key: runKey, state: 'pushed' }; }
      catch (e) { return { run_key: runKey, state: 'failed', reason: String(e instanceof Error ? e.message : e).slice(0, 300) }; }
    };
    if (existsSync(paths.evidence)) {
      const evidence = readJson(paths.evidence), ref = { path: paths.evidence, sha256: fileSha(paths.evidence) };
      assertCachedReviewPolicy(reviewPolicy, evidence);
      if (evidence.audio?.sha256 !== masterSha || evidence.target?.kind !== PREHUMAN_TARGET_KIND || evidence.target?.version_id !== versionId || evidence.target?.song_id !== songId)
        refuse('evidence_audio', `第 ${attempt} 次的证据绑定的是另一份母带或版本；用新的 --attempt`);
      for (const out of [evidence.outputs.lrc, evidence.outputs.srt]) { const p = contained(root, out.path); if (!existsSync(p) || fileSha(p) !== out.sha256) refuse('outputs_changed', `${out.path} 已不是第 ${attempt} 次证据记录的文件；用新的 --attempt 重新生成`); }
      return { ...base, state: evidence.state, reused: true, evidence: ref, outputs: { lrc: evidence.outputs.lrc, srt: evidence.outputs.srt }, summary: evidence.summary,
        needs_user: evidence.needs_user, page_push: await push(evidence, ref.sha256), next: '该尝试已有证据记录（幂等返回，未发出新请求）' };
    }

    // ---- master bytes and the lyrics report -----------------------------------------------------------------------------------------------------------------
    const masterBytes = await deps.http.download(register.material_id);
    if (sha(masterBytes) !== masterSha) refuse('master_sha', `下载的母带字节（${sha(masterBytes).slice(0, 12)}…）不是 finish 运行登记的母带`);
    const masterPath = join(root, 'audio', `master-${masterSha.slice(0, 12)}.wav`);
    if (!existsSync(masterPath) || fileSha(masterPath) !== masterSha) atomicWrite(masterPath, masterBytes);
    const reportRef = lyricsStep?.report_material;
    let report: any = null;
    if (reportRef) {
      if (lyricsStep.version_id !== versionId || !reportRef.material_id || !isSha(reportRef.sha256)) refuse('lyrics_report', 'finish 运行的 lyrics 步骤没有绑定该母带版本的歌词报告');
      const reportBytes = await deps.http.download(reportRef.material_id);
      if (sha(reportBytes) !== reportRef.sha256) refuse('lyrics_report', '下载的歌词报告字节与登记摘要不符');
      report = JSON.parse(stripBom(reportBytes.toString('utf8')));
      if (report.audio?.sha256 !== masterSha || report.version_id !== versionId || report.lyrics_sha256 !== snapshotHash(version.lyrics) || !PREHUMAN_REPORT_VERDICTS.has(report.verdict))
        refuse('lyrics_report', '歌词报告不是该母带、该版本歌词的 pass / needs_human 报告');
    }
    let sung: ReturnType<typeof buildSungLines>;
    try { sung = buildSungLines(version.lyrics, report); } catch (e) { throw new Refusal('lyrics_report', String(e instanceof Error ? e.message : e)); }
    const vocalRef = files.vocal, mixReportRef = files.mix_report;
    // ASR observations are content-addressed: one shared cache per finish run, copied into the attempt (its evidence lists them by path).
    const sharedAsr = join(alignDir, 'asr');
    const asr: LyricsAlignDeps['asr'] = async request => {
      const shared = join(sharedAsr, request.output_path.split(sep).at(-1)!);
      mkdirSync(sharedAsr, { recursive: true });
      // The real Whisper run is asynchronous: wait for it, or the attempt refuses while Whisper is still writing the shared file.
      if (!existsSync(shared)) await deps.asr({ ...request, output_path: shared });
      if (existsSync(shared)) copyFileSync(shared, request.output_path);
    };
    const core = await alignAndVerify({ root, masterPath, masterSha, lineage: (v: any) => vocalLineageOf(runDir, vocalRef, mixReportRef, v, masterSha), version, sung: sung!,
      asrDir: paths.asrDir, workDir: paths.workDir, deps: { ...deps, asr }, ffmpeg, ffprobe, reviewPolicy, modelReview: args.modelReview });
    const { master, durationSec, sources, chosen, activitySource, activity, initial, verified, rounds, lines, needsUser, state, summary, lineage, transcriptsOf } = core;

    const title = String(version.brief?.title ?? finish.steps?.source?.result?.brief?.title ?? ''), artist = String(version.usage?.subject?.identity ?? '');
    const lrcText = renderLrc(sung!.lines, verified.timing, { title, artist, durationSec }), srtText = renderSrt(sung!.lines, verified.timing);
    const stem = `lyrics-timeline-${masterSha.slice(0, 12)}`, lrcPath = join(root, 'lyrics', `${stem}.lrc`), srtPath = join(root, 'lyrics', `${stem}.srt`), backups = join(paths.workDir, 'replaced-deliverables');
    const outputs = { lrc: { path: relPathOf(lrcPath), ...placeDeliverable(lrcPath, lrcText, backups) }, srt: { path: relPathOf(srtPath), ...placeDeliverable(srtPath, srtText, backups) } };
    // Lines left open that the models still called "verified" (a tier below ok) carry their transcripts too, so the page can show both models.
    const openTranscripts = Object.fromEntries(lines.filter(l => !lyricsAlignmentLineFinalOk(l) && l.status === 'verified').map(l => [String(l.line_index), transcriptsOf(l.round, l.line_index)]));
    const evidence = {
      schema: LYRICS_ALIGN_EVIDENCE_SCHEMA, method: args.modelReview ? LYRICS_ALIGN_METHOD : LYRICS_ALIGN_DRAFT_METHOD, aligner_version: LYRICS_ALIGNER_VERSION, slug: null, attempt, created_at: now, state,
      target: { kind: PREHUMAN_TARGET_KIND, song_id: songId, version_id: versionId, material_id: register.material_id, sha256: masterSha },
      audio: { path: relPathOf(masterPath), sha256: masterSha, sample_rate: master.sample_rate, channels: master.channels, frames: master.frames, duration_sec: durationSec },
      binding: { song_id: songId, version_id: versionId, human_acceptance_id: null, state: PREHUMAN_TARGET_KIND },
      finish_run: { path: posix(runDir), register: { version_id: versionId, material_id: register.material_id, sha256: masterSha } },
      lyrics: { version_lyrics_sha256: snapshotHash(version.lyrics), report: report ? { material_id: reportRef.material_id, sha256: reportRef.sha256, rule_version: report.rule_version, verdict: report.verdict } : null,
        observations: sung!.evidence, structural_repeats: sung!.repeats, sung_lines: sung!.lines },
      aligner: { engine: 'scripts/align_engine.py PrecisionLyricsAligner (existing local checkpoint, official SHA check)', asr_script: { path: 'scripts/music_publisher/lyrics_align_asr.py', sha256: fileSha(asrScript) },
        align_engine_sha256: fileSha(alignEngine), whisper: chosen.record.implementation, parameters: chosen.record.parameters,
        sources: sources.map(s => ({ role: s.role, audio_sha256: s.audio_sha256, observation: { path: s.path, sha256: s.sha256 }, strong_anchors: s.strong, expected_syllables: s.anchors.reduce((a, x) => a + x.units, 0) })),
        chosen_source: chosen.role, timebase: chosen.role === 'master' ? 'master' : 'vocal_stem_same_timebase_as_master', vocal_stem_lineage: { verified: lineage.verified, reason: lineage.reason, checks: lineage.checks },
        vocal_activity: { source: activitySource.role, threshold_db: activity.threshold_db, regions: activity.regions },
        initial: initial.timing.map((t, i) => ({ line_index: i, start: t.start, end: t.end, origin: initial.origin[i], anchors: chosen.anchors[i] })) },
      models: args.modelReview ? { ...MODELS } : {},
      ...(args.modelReview ? {} : { confidence_policy: lyricsConfidencePolicy() }),
      protocol: !args.modelReview ? { model_review_required: false, consensus: 'not_requested', ...alignmentPolicyEvidence(reviewPolicy) } : { consensus: 'dual-model-consensus-v1', scoring: 'lyrics-intelligibility-v3 syllables (line ceiling) + no complete neighbouring line', limits: alignmentProtocolLimits(reviewPolicy), ...alignmentPolicyEvidence(reviewPolicy),
        instruction: LYRICS_CLIP_INSTRUCTION, instruction_sha256: sha(LYRICS_CLIP_INSTRUCTION), expected_text_in_requests: false, ...resubmissionAudit(verified.rounds) },
      rounds, lines, needs_user: needsUser, prehuman: { open_transcripts: openTranscripts }, summary, outputs,
    };
    if (existsSync(paths.evidence)) refuse('evidence_exists', `证据记录已存在，不覆盖：${paths.evidence}`);
    mkdirSync(dirname(paths.evidence), { recursive: true });
    writeFileSync(paths.evidence, JSON.stringify(evidence, null, 2) + '\n', { flag: 'wx' });
    const evidenceRef = { path: paths.evidence, sha256: fileSha(paths.evidence) };
    return { ...base, state, evidence: evidenceRef, outputs, summary, needs_user: needsUser, ...(args.modelReview ? {} : { automatic: automaticInfo(lines) }), page_push: await push(evidence, evidenceRef.sha256),
      next: !args.modelReview ? draftNext(lines)
        : state === 'verified' ? '歌词时间轴已由两模型逐句共识核验；release-prepare 会把它复制进发行目录'
        : summary.unknown_outcomes ? reviewPolicy ? '存在结果未知的原请求：保留回执，只对账原 attempt-1，不重提或增加审查轮；release-prepare 按 auto_aligned 复制'
          : `有 ${summary.unknown_outcomes} 个模型请求结果未知（未自动重提）；确认后可用 --attempt ${attempt + 1} 重新请求；否则 release-prepare 按自动对齐复制进发行目录`
          : '两模型未达成共识的句子按自动对齐处理：release-prepare 会把时间轴标为 auto_aligned 复制进发行目录（不再让用户逐句裁决，也不标为已核验）' };
  } catch (e) {
    if (e instanceof Refusal) return { ...base, state: 'refused', missing: [e.missing], message: e.message };
    throw e;
  } finally { releaseReviewStage(); }
}

// ---- user resolution of the lines the models left open ---------------------------------------------------------------------------------------------------------
export const LYRICS_ALIGN_RESOLUTION_SCHEMA = 'acp-lyrics-alignment-resolution-v1';
export const USER_LYRICS_ALIGN_RESOLUTION_SCHEMA = 'user-lyrics-alignment-resolution-v1';
export const LYRICS_ALIGN_RESOLUTION_SCOPE = 'timing_only_not_diction';
/** The only accepted source of a resolution: the user's direct reply in the current conversation, recorded verbatim (answers_verbatim) by the agent. */
export const USER_RESOLUTION_SOURCE = 'direct_user_reply_in_current_conversation';
const USER_DECISIONS = new Set(['timing_correct', 'timing_wrong']);
/** How a played clip is proven to be the attempt's window of that line (recorded verbatim in every resolution record). */
export const PLAYED_CLIP_PCM_CHECK = 'Each played file is decoded by ffmpeg to interleaved s32le; its sample rate and channels must equal the master and its frame count must equal the '
  + 'line\'s window [start_sample, end_sample) = clipRange(final start/end, pad 0.25 s), which must also be the attempt round clip the models heard (same samples and PCM sha256). '
  + 'Every sample must equal the master slice exactly (lossless, e.g. the attempt\'s own FLAC clip) or with the low 16 bits cleared (truncated_to_16bit: a 16-bit WAV made by '
  + 'ffmpeg s32->s16 without dither). The clip is tied to its line by clips_played[].line_index or the file-name prefix 句NN (NN = line_index); time stamps in the name '
  + '(...-<start>s-<end>s.<ext>) must equal the window to 0.01 s.';

const int32 = (b: Buffer) => { const out = new Int32Array(b.length >> 2); new Uint8Array(out.buffer).set(b.subarray(0, out.length * 4)); return out; };
/** lossless | truncated_to_16bit | null (not this window). */
export function playedPcmRule(played: Buffer, master: Buffer): 'lossless' | 'truncated_to_16bit' | null {
  if (played.length !== master.length || played.length % 4) return null;
  if (played.equals(master)) return 'lossless';
  const p = int32(played), m = int32(master);
  for (let i = 0; i < p.length; i++) if (p[i] !== (m[i]! & -65536)) return null;
  return 'truncated_to_16bit';
}
const resolutionName = (attempt: number, resolutionSha: string) => `lyrics-alignment-resolution-attempt-${attempt}-${resolutionSha.slice(0, 12)}.json`;
/** Immutable sha-named copy: written once, an existing file must already hold the same bytes. */
function placeCopy(bytes: Buffer, path: string): void {
  if (existsSync(path)) { if (fileSha(path) !== sha(bytes)) refuse('copy_conflict', `已存在的副本与原文件字节不同：${path}`); return; }
  mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, bytes, { flag: 'wx' });
}

/** `--resolve <user-resolution.json>`: the user's timing decision on the lines the latest attempt left open (disputed or failed by both). Accepted only when it binds the
 *  latest attempt's evidence bytes (the record the manifest points to), decides exactly those lines (timing_correct | timing_wrong) and every played clip is that line's
 *  final-timeline window of this master (PLAYED_CLIP_PCM_CHECK). Copies the resolution and the played clips (sha-named) into metadata/lyrics-alignment/user-resolutions/,
 *  writes the immutable record metadata/lyrics-alignment-resolution-attempt-<n>-<sha12>.json and the manifest's lyrics_alignment (verified only when every open line is
 *  timing_correct). Runtime authenticates and persists the validated record before any compatible copy is written. No model request or page action. */
export async function runLyricsAlignResolve(args: LyricsAlignArgs, deps: Pick<LyricsAlignDeps, 'releasesDir' | 'ffmpeg' | 'ffprobe' | 'now' | 'authorizeResolution' | 'beforeResolutionWrite'>): Promise<LyricsAlignResult> {
  const base: LyricsAlignResult = { schema: LYRICS_ALIGN_RESULT_SCHEMA, state: 'refused', slug: args.slug ?? null, external_submission: false };
  const now = deps.now?.() ?? new Date().toISOString(), ffmpeg = deps.ffmpeg ?? 'ffmpeg', ffprobe = deps.ffprobe ?? 'ffprobe';
  try {
    if (!deps.authorizeResolution) refuse('human_identity', '时码裁决须由目标Runtime认证真实人工身份，source字符串不构成授权');
    const { releaseDir, metadataDir, manifestPath, manifest, binding, masterPath, masterSha } = releaseContext(args.slug, deps.releasesDir);
    const relPath = (p: string) => posix(relative(releaseDir, p));
    // ---- the latest attempt's evidence, as the manifest lists it ------------------------------------------------------------------------------------------
    const attempts = existingAttempts(metadataDir), latest = attempts.at(-1);
    if (!latest) refuse('attempt_evidence', '该发行还没有 lyrics-align 尝试证据：先运行 acp music-eval lyrics-align --slug <slug>');
    if (args.attempt !== undefined && args.attempt !== latest) refuse('attempt', `只接受最新一次尝试（第 ${latest} 次）的用户裁决`);
    const evidencePath = join(metadataDir, evidenceName(latest!));
    if (!existsSync(evidencePath)) refuse('attempt_evidence', `第 ${latest} 次尝试没有完成的证据记录：${evidencePath}`);
    const evidenceBytes = readFileSync(evidencePath), evidenceSha = sha(evidenceBytes), evidence = JSON.parse(stripBom(evidenceBytes.toString('utf8')));
    const evidenceRef = { path: relPath(evidencePath), sha256: evidenceSha };
    if (evidence.schema !== LYRICS_ALIGN_EVIDENCE_SCHEMA || ![LYRICS_ALIGN_METHOD, LYRICS_ALIGN_DRAFT_METHOD].includes(evidence.method) || evidence.attempt !== latest) refuse('attempt_evidence', '尝试证据的 schema/method/attempt 不符');
    if (evidence.audio?.sha256 !== masterSha) refuse('evidence_audio', `第 ${latest} 次的证据绑定的是另一份母带`);
    if (evidence.binding?.song_id !== binding.song_id || evidence.binding?.version_id !== binding.version_id || evidence.binding?.human_acceptance_id !== binding.human_acceptance_id)
      refuse('evidence_binding', '尝试证据绑定的定稿与发行清单的 acp_binding 不一致');
    if (manifest.lyrics_alignment?.evidence?.sha256 !== evidenceSha || manifest.lyrics_alignment?.evidence?.path !== evidenceRef.path)
      refuse('manifest_evidence', '发行清单的 lyrics_alignment 没有指向最新一次尝试的证据：先重跑该尝试（幂等）恢复清单');
    const listed = manifest.release_assets?.lyrics_and_subtitles ?? {};
    for (const kind of ['lrc', 'srt'] as const) {
      const out = evidence.outputs?.[kind], p = contained(releaseDir, out?.path ?? '');
      if (listed[kind]?.path !== out.path || listed[kind]?.sha256 !== out.sha256 || !existsSync(p) || fileSha(p) !== out.sha256) refuse('outputs_changed', `${out.path} 已不是第 ${latest} 次证据记录的文件`);
    }
    if (evidence.state === 'verified') refuse('nothing_to_resolve', `第 ${latest} 次尝试已全部由两模型核验，没有需要用户裁决的句子`);
    const lines: any[] = Array.isArray(evidence.lines) ? evidence.lines : [];
    const open = lines.filter(l => !lyricsAlignmentLineFinalOk(l)), openIdx = open.map(l => l.line_index as number);
    const needsIdx = (evidence.needs_user ?? []).map((l: any) => l.line_index).sort((a: number, b: number) => a - b);
    if (!open.length || JSON.stringify(needsIdx) !== JSON.stringify([...openIdx].sort((a, b) => a - b))) refuse('attempt_evidence', '尝试证据的 needs_user 与未核验句子不一致');

    // ---- the user's resolution ------------------------------------------------------------------------------------------------------------------------------
    const resolutionPath = resolve(args.resolve!);
    if (!existsSync(resolutionPath)) refuse('resolution', `用户裁决文件不存在：${resolutionPath}`);
    const resolutionBytes = readFileSync(resolutionPath), resolutionSha = sha(resolutionBytes);
    let resolution: any;
    try { resolution = JSON.parse(stripBom(resolutionBytes.toString('utf8'))); } catch { throw new Refusal('resolution', '用户裁决文件不是有效 JSON'); }
    if (resolution?.schema !== USER_LYRICS_ALIGN_RESOLUTION_SCHEMA) refuse('resolution_schema', `用户裁决须为 ${USER_LYRICS_ALIGN_RESOLUTION_SCHEMA}`);
    if (resolution.scope !== LYRICS_ALIGN_RESOLUTION_SCOPE) refuse('resolution_scope', `用户裁决的范围须为 ${LYRICS_ALIGN_RESOLUTION_SCOPE}（只裁决时码）`);
    // The source label preserves the original form; only the Runtime event supplies human authority.
    if (resolution.source !== USER_RESOLUTION_SOURCE) refuse('resolution_source', `用户裁决的 source 须为 ${USER_RESOLUTION_SOURCE}（只记录用户在当前对话中的直接回复）`);
    const verbatim = resolution.answers_verbatim;
    if (typeof resolution.answered_at !== 'string' || !resolution.answered_at.trim() || !verbatim || typeof verbatim !== 'object' || Array.isArray(verbatim) || !Object.keys(verbatim).length
      || !Object.values(verbatim).every(answer => typeof answer === 'string' && answer.trim().length > 0)) refuse('resolution', '用户裁决缺少 answered_at，或 answers_verbatim 不是用户逐字回复（非空字符串）');
    if (!Array.isArray(resolution.line_decisions) || !resolution.line_decisions.length) refuse('resolution_decision', '用户裁决缺少逐句 line_decisions');
    if (resolution.release_slug !== args.slug || resolution.song_id !== binding.song_id) refuse('resolution_binding', '用户裁决的 release_slug/song_id 不是该发行');
    const bound = resolution.attempt_evidence ?? {};
    if (bound.sha256 !== evidenceSha || typeof bound.path !== 'string' || !(bound.path === evidenceRef.path || bound.path.split('\\').join('/').endsWith(`/${args.slug}/${evidenceRef.path}`)))
      refuse('resolution_evidence', `用户裁决绑定的不是当前最新一次尝试的证据（第 ${latest} 次，${evidenceSha.slice(0, 12)}…）`);
    const decisions: any[] = Array.isArray(resolution.line_decisions) ? resolution.line_decisions : [];
    const decided = new Map<number, string>();
    for (const d of decisions) {
      if (!Number.isInteger(d?.line_index) || !USER_DECISIONS.has(d?.decision)) refuse('resolution_decision', `每条裁决须为 {line_index, decision ∈ timing_correct|timing_wrong}：${JSON.stringify(d)}`);
      if (decided.has(d.line_index)) refuse('resolution_decision', `第 ${d.line_index} 句有重复裁决`);
      decided.set(d.line_index, d.decision);
    }
    const sameSet = (a: number[], b: number[]) => JSON.stringify([...a].sort((x, y) => x - y)) === JSON.stringify([...b].sort((x, y) => x - y));
    if (!sameSet([...decided.keys()], openIdx)) refuse('resolution_coverage', `用户裁决须恰好覆盖第 ${latest} 次未核验的句子 [${openIdx.join(', ')}]，实际为 [${[...decided.keys()].join(', ')}]`);

    // ---- windows of the final timeline, and the played clips --------------------------------------------------------------------------------------------
    const master = probe(ffprobe, masterPath);
    if (master.sample_rate !== evidence.audio.sample_rate || master.channels !== evidence.audio.channels || master.frames !== evidence.audio.frames) refuse('master_probe', '母带格式与尝试证据不符');
    const masterPcm = decodeS32(ffmpeg, masterPath), frameBytes = 4 * master.channels;
    if (masterPcm.length !== master.frames * frameBytes) refuse('master_decode', '母带解码样本数与 ffprobe 不一致');
    const windows = new Map(open.map(l => {
      const entry = (evidence.rounds ?? []).find((r: any) => r.round === l.round)?.lines?.find((x: any) => x.line_index === l.line_index);
      const range = clipRange({ start: l.start, end: l.end }, master.sample_rate, master.frames);
      if (!entry || entry.start !== l.start || entry.end !== l.end || entry.clip?.start_sample !== range.start_sample || entry.clip?.end_sample !== range.end_sample)
        refuse('window', `第 ${l.line_index} 句的最终时间轴与第 ${l.round} 轮模型所听片段不一致`);
      const slice = masterPcm.subarray(range.start_sample * frameBytes, range.end_sample * frameBytes);
      if (sha(slice) !== entry.clip.pcm_sha256) refuse('window', `第 ${l.line_index} 句片段的母带样本与证据登记不符`);
      return [l.line_index as number, { line: l, range, slice, clip: entry.clip }];
    }));
    const resolutionDir = dirname(resolutionPath), played = new Map<number, any>();
    for (const c of Array.isArray(resolution.clips_played) ? resolution.clips_played : []) {
      if (typeof c?.file !== 'string' || !isSha(c?.sha256)) refuse('played_clip', `clips_played 条目须为 {file, sha256}：${JSON.stringify(c)}`);
      const file = resolve(resolutionDir, c.file);
      if (dirname(file) !== resolutionDir || !existsSync(file)) refuse('played_clip', `试听片段须在用户裁决文件同目录且存在：${c.file}`);
      const bytes = readFileSync(file);
      if (sha(bytes) !== c.sha256) refuse('played_clip', `试听片段字节与登记 SHA 不符：${c.file}`);
      const name = c.file.split(/[\\/]/).at(-1)!, label = /^句(\d+)/.exec(name), times = /-(\d+(?:\.\d+)?)s-(\d+(?:\.\d+)?)s\.[A-Za-z0-9]+$/.exec(name);
      const index = Number.isInteger(c.line_index) ? c.line_index as number : label ? Number(label[1]) : NaN;
      if (Number.isInteger(c.line_index) && label && Number(label[1]) !== c.line_index) refuse('played_clip', `试听片段文件名的句号与 line_index 不一致：${c.file}`);
      const w = windows.get(index);
      if (!w) refuse('played_clip', `试听片段不对应任何待裁决的句子：${c.file}`);
      if (played.has(index)) refuse('played_clip', `第 ${index} 句有多个试听片段`);
      const startSec = w!.range.start_sample / master.sample_rate, endSec = w!.range.end_sample / master.sample_rate;
      if (times && (Math.abs(Number(times[1]) - startSec) > 0.01 || Math.abs(Number(times[2]) - endSec) > 0.01)) refuse('played_clip', `试听片段文件名的时码与第 ${index} 句的窗口（${startSec.toFixed(2)}–${endSec.toFixed(2)}s）不符：${c.file}`);
      const format = probeFormat(ffprobe, file);
      if (format.sample_rate !== master.sample_rate || format.channels !== master.channels) refuse('played_pcm', `试听片段的采样率/声道与母带不同：${c.file}`);
      const pcm = decodeS32(ffmpeg, file), rule = playedPcmRule(pcm, w!.slice);
      if (!rule) refuse('played_pcm', `试听片段的样本不是第 ${index} 句窗口 [${w!.range.start_sample}, ${w!.range.end_sample}) 的母带样本（无损或 16 位截断）：${c.file}`);
      played.set(index, { file, name, bytes, sha256: c.sha256, rule, frames: pcm.length / frameBytes, sample_rate: format.sample_rate, channels: format.channels, codec: format.codec, label: { line_index: label ? Number(label[1]) : null, start_sec: times ? Number(times[1]) : null, end_sec: times ? Number(times[2]) : null } });
    }
    const missingClips = openIdx.filter(i => !played.has(i));
    if (missingClips.length) refuse('played_clip', `以下待裁决句子没有试听片段：[${missingClips.join(', ')}]`);

    // ---- copies, record, manifest ---------------------------------------------------------------------------------------------------------------------------
    const copyDir = join(metadataDir, 'lyrics-alignment', 'user-resolutions'), resolutionCopy = join(copyDir, `${resolutionSha}.json`);
    const playedRefs = new Map([...played].map(([i, p]) => {
      const ext = (/\.[A-Za-z0-9]+$/.exec(p.name)?.[0] ?? '.audio').toLowerCase(), copy = join(copyDir, 'clips', `${p.sha256}${ext}`);
      return [i, { path: relPath(copy), sha256: p.sha256, original_file: p.name, pcm_rule: p.rule, frames: p.frames, sample_rate: p.sample_rate, channels: p.channels, codec: p.codec, label: p.label }];
    }));
    const timingWrong = openIdx.filter(i => decided.get(i) === 'timing_wrong'), humanResolved = openIdx.filter(i => decided.get(i) === 'timing_correct');
    const state: 'verified' | 'needs_review' = timingWrong.length ? 'needs_review' : 'verified';
    const recordPath = join(metadataDir, resolutionName(latest!, resolutionSha));
    const record = {
        schema: LYRICS_ALIGN_RESOLUTION_SCHEMA, method: evidence.method, slug: args.slug, attempt: latest, created_at: now, state,
        audio: { path: relPath(masterPath), sha256: masterSha, sample_rate: master.sample_rate, channels: master.channels, frames: master.frames },
        binding: { song_id: binding.song_id, version_id: binding.version_id, human_acceptance_id: binding.human_acceptance_id, state: binding.state },
        attempt_evidence: { ...evidenceRef, schema: evidence.schema, state: evidence.state }, models: evidence.models,
        user_resolution: { copy: { path: relPath(resolutionCopy), sha256: resolutionSha }, original_path: posix(resolutionPath), schema: resolution.schema, source: resolution.source,
          answered_at: resolution.answered_at, question: resolution.question ?? null, answers_verbatim: resolution.answers_verbatim, scope: resolution.scope, note: resolution.note ?? null },
        pcm_check: PLAYED_CLIP_PCM_CHECK,
        model_verified_lines: lines.filter(lyricsAlignmentLineFinalOk).map(l => l.line_index),
        lines: open.map(l => { const w = windows.get(l.line_index)!;
          return { line_index: l.line_index, text: l.text, start: l.start, end: l.end, model_status: l.status, model_reason: l.reason, model_final: l.final, round: l.round,
            window: { start_sample: w.range.start_sample, end_sample: w.range.end_sample, start_sec: w.clip.start_sec, end_sec: w.clip.end_sec, pcm_sha256: w.clip.pcm_sha256, model_clip: { path: w.clip.path, sha256: w.clip.sha256 } },
            user_decision: decided.get(l.line_index), played_clip: playedRefs.get(l.line_index) }; }),
        human_resolved_lines: humanResolved, timing_wrong_lines: timingWrong, outputs: evidence.outputs,
    };
    const authorized = deps.authorizeResolution!(record);
    deps.beforeResolutionWrite?.();
    placeCopy(resolutionBytes, resolutionCopy);
    for (const [index, playedClip] of played) { deps.beforeResolutionWrite?.(); placeCopy(playedClip.bytes, join(releaseDir, playedRefs.get(index)!.path)); }
    deps.beforeResolutionWrite?.();
    placeCopy(Buffer.from(JSON.stringify(authorized, null, 2) + '\n'), recordPath);
    const recordRef = { path: relPath(recordPath), sha256: fileSha(recordPath) };
    const alignment = { state, method: evidence.method, audio_sha256: masterSha, evidence: evidenceRef, attempt: latest, models: evidence.models, lines_total: evidence.summary.lines_total,
      human_resolved_lines: humanResolved, resolution_evidence: recordRef,
      ...(state === 'verified' ? {} : { disputed: open.filter(l => decided.get(l.line_index) === 'timing_wrong').map(l => ({ line_index: l.line_index, text: l.text, start: l.start, end: l.end, status: 'timing_wrong', reason: 'user_timing_wrong' })) }),
      updated_at: now };
    deps.beforeResolutionWrite?.();
    const manifestChange = applyManifest(manifestPath, evidence, alignment, now);
    const summary = { lines_total: evidence.summary.lines_total, model_verified: lines.filter(lyricsAlignmentLineFinalOk).length, human_resolved: humanResolved.length, timing_wrong: timingWrong.length };
    return { ...base, state, attempt: latest, evidence: evidenceRef, resolution: recordRef, manifest: { path: manifestPath, ...manifestChange }, outputs: { lrc: evidence.outputs.lrc, srt: evidence.outputs.srt }, summary,
      needs_user: (alignment as any).disputed ?? [],
      next: state === 'verified' ? '待裁决句子已由真实用户确认时码，时间轴已验收；运行 acp music-eval release-preflight 复核发行门禁'
        : `用户判定第 [${timingWrong.join(', ')}] 句时码不对：修正时间轴（新的 --attempt）或返修，状态保持 needs_review` };
  } catch (e) {
    if (e instanceof Refusal) return { ...base, state: 'refused', missing: [e.missing], message: e.message };
    throw e;
  }
}
