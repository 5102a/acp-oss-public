/**
 * Local MV verification helpers (P5-B): ffprobe/ffmpeg wrappers, full-decode, loudness, PCM identity and the
 * verify-cuts PSNR check (port of the prototype verify_cuts.py). No model, no network.
 */
import { execFile } from 'node:child_process';
import { constants as osConstants, setPriority } from 'node:os';
import { AVS_FPS_VALUES, MV_FPS, MV_OUTPUT_SIZE, MV_SAMPLE_RATE, type AvsFps, type MVAspectRatio, type MVAssemblyCrop } from '@acp/contract';
import { buildOfflineSubprocessEnv } from '../../../execution/zero-paid-guard.ts';

export const MV_SUPPORTED_FPS = AVS_FPS_VALUES;
export function samplesPerFrameForFps(fps: AvsFps = MV_FPS): number {
  return MV_SAMPLE_RATE / fps;
}

type ExecResult = { stdout: string; stderr: string };
type ExecBinary = { stdout: Buffer; stderr: string };
const EXEC_BASE = { windowsHide: true, maxBuffer: 256 * 1024 * 1024 } as const;

/**
 * Assemble 1080p RGB24 frames in a single pass, even when the pipe delivers tiny chunks.
 * The two buffers rotate. Consumers must copy any frame they retain beyond the callback.
 */
export function createRgbFrameReader(onFrame: (index: number, current: Buffer, previous: Buffer | null) => void) {
  const frameBytes = 1920 * 1080 * 3;
  let current = Buffer.alloc(frameBytes);
  let previous = Buffer.alloc(frameBytes);
  let filled = 0;
  let index = 0;
  return (chunk: Buffer) => {
    let offset = 0;
    while (offset < chunk.length) {
      const size = Math.min(frameBytes - filled, chunk.length - offset);
      chunk.copy(current, filled, offset, offset + size);
      offset += size;
      filled += size;
      if (filled === frameBytes) {
        onFrame(index, current, index === 0 ? null : previous);
        [previous, current] = [current, previous];
        index += 1;
        filled = 0;
      }
    }
  };
}

/** Runs ffmpeg/ffprobe without a shell under a stripped credential-free/proxy-free env. Text output is decoded as UTF-8 (never the console code page). */
export function runTool(file: 'ffmpeg' | 'ffprobe', args: string[], options: { timeoutMs?: number; crashRetries?: number; lowPriority?: boolean; env?: NodeJS.ProcessEnv } = {}): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    const child = execFile(file, args, { ...EXEC_BASE, encoding: 'utf8', timeout: options.timeoutMs ?? 600_000, env: buildOfflineSubprocessEnv(options.env ?? process.env) }, (error, stdout, stderr) => {
      // A read-only probe (ffprobe, or an ffmpeg decode to the null muxer) that dies with a Windows crash status (0xC0000005 access violation, 0xC0000374 heap corruption; no stderr) is run again (at most 4 more times, 0.25 s apart):
      // this ffprobe build crashes on about 1 call in 20 and reads the same file fine on the next try, so it is a transient process crash, not a bad film.
      const exit = (error as { code?: unknown } | null)?.code;
      if (error && (file === 'ffprobe' || (args.includes('null') && args.at(-1) === '-')) && (options.crashRetries ?? 0) < 4 && typeof exit === 'number' && exit >= 0xC0000000 && !String(stderr).trim()) { setTimeout(() => runTool(file, args, { ...options, crashRetries: (options.crashRetries ?? 0) + 1 }).then(resolve, reject), 250); return; }
      if (error) reject(new Error(`${file} 失败：${String(stderr || error.message).split(/\r?\n/).filter(Boolean).slice(-8).join(' | ')}`));
      else resolve({ stdout, stderr });
    });
    // Background reads (the preview media info) run below normal priority so they cannot starve the Runtime; best effort, the child may already be gone.
    if (options.lowPriority && child.pid !== undefined) { try { setPriority(child.pid, osConstants.priority.PRIORITY_BELOW_NORMAL); } catch { /* keep normal priority */ } }
  });
}
function runToolBinary(args: string[], options: { timeoutMs?: number; env?: NodeJS.ProcessEnv } = {}): Promise<ExecBinary> {
  return new Promise((resolve, reject) => {
    execFile('ffmpeg', args, { ...EXEC_BASE, encoding: 'buffer', timeout: options.timeoutMs ?? 600_000, env: buildOfflineSubprocessEnv(options.env ?? process.env) }, (error, stdout, stderr) => {
      const text = Buffer.from(stderr).toString('utf8');
      if (error) reject(new Error(`ffmpeg 失败：${text.split(/\r?\n/).filter(Boolean).slice(-8).join(' | ')}`));
      else resolve({ stdout: Buffer.from(stdout), stderr: text });
    });
  });
}

export type VideoStreamInfo = { width: number; height: number; fps: number; r_frame_rate: string; frames: number | null; codec: string; pix_fmt: string };
export type AudioStreamInfo = { codec: string; sample_rate: number; channels: number; samples: number | null };
export type MediaProbe = {
  duration_seconds: number;
  duration_ms: number;
  video_codec: string | null;
  audio_codec: string | null;
  pix_fmt: string | null;
  avg_fps: number | null;
  format_comment: string | null;
  video: VideoStreamInfo[];
  audio: AudioStreamInfo[];
};
const rate = (value: string | undefined): number => {
  const raw = String(value ?? '0/1').trim();
  const parts = raw.split('/');
  if (parts.length === 2) {
    const n = Number(parts[0]);
    const d = Number(parts[1]);
    return Number.isFinite(n) && Number.isFinite(d) && d !== 0 ? n / d : 0;
  }
  const n = Number(raw);
  return Number.isFinite(n) ? n : 0;
};
function readFormatComment(tags: unknown): string | null {
  if (!tags || typeof tags !== 'object' || Array.isArray(tags)) return null;
  for (const [key, value] of Object.entries(tags as Record<string, unknown>)) {
    if (key.toLowerCase() === 'comment' && typeof value === 'string' && value.length > 0) return value;
  }
  return null;
}

/** ffprobe with decoded frame counts (`-count_frames`), so a truncated stream cannot pass on its header alone. */
export async function probeMedia(path: string, options: { countFrames?: boolean; localMp4?: boolean; env?: NodeJS.ProcessEnv } = {}): Promise<MediaProbe> {
  const args = ['-v', 'error', '-show_streams', '-show_format', '-of', 'json'];
  if (options.localMp4) args.push("-protocol_whitelist", "file", "-f", "mov");
  if (options.countFrames) args.splice(2, 0, '-count_frames');
  // A crashing ffprobe build can also exit 0 with a cut-off document: that is read again (at most 3 more times) before it counts as unreadable.
  let data: any;
  for (let attempt = 0; ; attempt++) {
    const { stdout } = await runTool('ffprobe', [...args, path], { env: options.env });
    try { data = JSON.parse(stdout); break; } catch (error) { if (attempt >= 3) throw error; }
  }
  const streams: any[] = data.streams ?? [];
  const rawDuration = Number(data.format?.duration ?? 0);
  const durationSeconds = Number.isFinite(rawDuration) && rawDuration >= 0 ? rawDuration : 0;
  const video: VideoStreamInfo[] = streams.filter(s => s.codec_type === 'video').map(s => ({ width: Number(s.width), height: Number(s.height), fps: rate(s.avg_frame_rate), r_frame_rate: String(s.r_frame_rate), frames: s.nb_read_frames !== undefined ? Number(s.nb_read_frames) : (s.nb_frames !== undefined ? Number(s.nb_frames) : null), codec: String(s.codec_name), pix_fmt: String(s.pix_fmt) }));
  const audio: AudioStreamInfo[] = streams.filter(s => s.codec_type === 'audio').map(s => ({ codec: String(s.codec_name), sample_rate: Number(s.sample_rate), channels: Number(s.channels), samples: s.duration_ts !== undefined && String(s.time_base) === `1/${s.sample_rate}` ? Number(s.duration_ts) : null }));
  const primaryVideo = video[0];
  const primaryAudio = audio[0];
  return {
    duration_seconds: durationSeconds,
    duration_ms: Math.round(durationSeconds * 1000),
    video_codec: primaryVideo && primaryVideo.codec !== 'undefined' && primaryVideo.codec.length > 0 ? primaryVideo.codec : null,
    audio_codec: primaryAudio && primaryAudio.codec !== 'undefined' && primaryAudio.codec.length > 0 ? primaryAudio.codec : null,
    pix_fmt: primaryVideo && primaryVideo.pix_fmt !== 'undefined' && primaryVideo.pix_fmt.length > 0 ? primaryVideo.pix_fmt : null,
    avg_fps: primaryVideo ? primaryVideo.fps : null,
    format_comment: readFormatComment(data.format?.tags),
    video,
    audio,
  };
}

/** Decodes every stream to nothing; any decoder error fails (`-v error` prints nothing on a clean file). */
export async function fullDecode(path: string): Promise<void> {
  const { stderr } = await runTool('ffmpeg', ['-v', 'error', '-nostdin', '-i', path, '-f', 'null', '-'], { timeoutMs: 1_800_000 });
  if (stderr.trim()) throw new Error(`完整解码有错误：${stderr.trim().split(/\r?\n/).slice(0, 3).join(' | ')}`);
}

export type Loudness = { integrated_lufs: number | null; true_peak_dbtp: number | null; lra: number | null };
/** EBU R128 summary of the first audio stream (integrated loudness, loudness range, true peak). */
export async function measureLoudness(path: string, options: { env?: NodeJS.ProcessEnv } = {}): Promise<Loudness> {
  const { stderr } = await runTool('ffmpeg', ['-hide_banner', '-nostdin', '-nostats', '-i', path, '-map', '0:a:0', '-af', 'ebur128=peak=true:framelog=quiet', '-f', 'null', '-'], { timeoutMs: 1_800_000, env: options.env });
  const summary = stderr.slice(stderr.lastIndexOf('Summary:'));
  const pick = (re: RegExp): number | null => { const m = summary.match(re); if (!m) return null; const v = Number(m[1]); return Number.isFinite(v) ? v : null; };
  return { integrated_lufs: pick(/\bI:\s+(-?[\d.]+|-inf)\s+LUFS/), lra: pick(/\bLRA:\s+(-?[\d.]+)\s+LU\b/), true_peak_dbtp: pick(/\bPeak:\s+(-?[\d.]+|-inf)\s+dBFS/) };
}

export type PcmSlice = { path: string; start_sample?: number; samples?: number };
function pcmFilters(slice: PcmSlice): string {
  const filters = ['aresample=48000', 'aformat=channel_layouts=stereo'];
  if (slice.start_sample !== undefined || slice.samples !== undefined) {
    const start = slice.start_sample ?? 0;
    filters.push(`atrim=start_sample=${start}${slice.samples !== undefined ? `:end_sample=${start + slice.samples}` : ''}`, 'asetpts=PTS-STARTPTS');
  }
  return filters.join(',');
}
/** SHA-256 of the decoded 24-bit stereo 48 kHz PCM of an (optionally sample-sliced) first audio stream. */
export async function pcmDigest(slice: PcmSlice): Promise<string> {
  const { stdout } = await runTool('ffmpeg', ['-v', 'error', '-nostdin', '-i', slice.path, '-map', '0:a:0', '-vn', '-af', pcmFilters(slice), '-c:a', 'pcm_s24le', '-f', 'hash', '-hash', 'sha256', '-']);
  const sha = stdout.match(/SHA256=([0-9a-f]{64})/);
  if (!sha) throw new Error('无法计算 PCM 摘要');
  return sha[1]!;
}
/** PCM full-identity check: the two decoded streams must hash the same (the prototype's "pcm equal to master slice"). */
export async function verifyPcmEqual(a: PcmSlice, b: PcmSlice): Promise<{ equal: boolean; a_sha256: string; b_sha256: string }> {
  const [da, db] = await Promise.all([pcmDigest(a), pcmDigest(b)]);
  return { equal: da === db, a_sha256: da, b_sha256: db };
}
/**
 * Like verifyPcmEqual, but samples inside `exclude` (slice-relative [from, to) sample ranges, e.g. where dialogue is
 * mixed over the music bed) are ignored. Returns the first mismatching sample outside the excluded ranges, if any.
 */
export async function verifyPcmEqualOutside(a: PcmSlice, b: PcmSlice, exclude: ReadonlyArray<readonly [number, number]>): Promise<{ equal: boolean; samples: number; first_mismatch_sample: number | null; compared_samples: number }> {
  const read = async (slice: PcmSlice) => (await runToolBinary(['-v', 'error', '-nostdin', '-i', slice.path, '-map', '0:a:0', '-vn', '-af', pcmFilters(slice), '-c:a', 'pcm_s24le', '-f', 's24le', '-'])).stdout;
  const [x, y] = await Promise.all([read(a), read(b)]);
  const samples = Math.min(x.length, y.length) / 6;
  if (x.length !== y.length) return { equal: false, samples, first_mismatch_sample: Math.floor(samples), compared_samples: 0 };
  const skip = [...exclude].sort((p, q) => p[0] - q[0]);
  let compared = 0, at = 0;
  for (const [from, to] of [...skip, [samples, samples] as const]) {
    const end = Math.min(from, samples);
    if (end > at) {
      const left = x.subarray(at * 6, end * 6), right = y.subarray(at * 6, end * 6);
      if (!left.equals(right)) { for (let i = 0; i < left.length; i++) if (left[i] !== right[i]) return { equal: false, samples, first_mismatch_sample: at + Math.floor(i / 6), compared_samples: compared + Math.floor(i / 6) }; }
      compared += end - at;
    }
    at = Math.max(at, Math.min(to, samples));
  }
  return { equal: true, samples, first_mismatch_sample: null, compared_samples: compared };
}

// --- crop geometry -------------------------------------------------------------------------------------------------

export type CropRect = { x: number; y: number; width: number; height: number };
const even = (n: number) => Math.max(2, Math.floor(n / 2) * 2);
/**
 * Crop that fills `aspect` without padding. `center` takes the largest centred window of the right ratio (H3 768x1344 ->
 * 756x1344 for 9:16, 1344x768 -> 1344x756 for 16:9); `rect` is used verbatim after bounds checks. The result is always even-sized.
 */
export function resolveCrop(sourceWidth: number, sourceHeight: number, aspect: MVAspectRatio, crop: MVAssemblyCrop = { mode: 'center' }): CropRect {
  if (crop.mode === 'rect') {
    if (crop.x + crop.width > sourceWidth || crop.y + crop.height > sourceHeight) throw new Error('裁切矩形越出源画面');
    return { x: crop.x, y: crop.y, width: crop.width, height: crop.height };
  }
  const target = MV_OUTPUT_SIZE[aspect], ratio = target.width / target.height;
  let width = sourceWidth, height = sourceHeight;
  if (sourceWidth / sourceHeight > ratio) width = even(sourceHeight * ratio); else height = even(sourceWidth / ratio);
  width = Math.min(width, sourceWidth); height = Math.min(height, sourceHeight);
  return { x: Math.floor((sourceWidth - width) / 2), y: Math.floor((sourceHeight - height) / 2), width, height };
}

// --- verify-cuts --------------------------------------------------------------------------------------------------

/** Share of the frame height where burned-in subtitles live, per aspect ratio; masked out of the PSNR comparison. */
export const MV_SUBTITLE_MASK_BANDS: Record<MVAspectRatio, { y0: number; y1: number }> = {
  '9:16': { y0: 640 / 960, y1: 800 / 960 },
  // Provisional: no 16:9 subtitle safe area has been confirmed yet (P5 design section 6, item 5).
  '16:9': { y0: 0.72, y1: 0.97 },
};
const COMPARE_SIZE: Record<MVAspectRatio, { width: number; height: number }> = { '9:16': { width: 270, height: 480 }, '16:9': { width: 480, height: 270 } };

export interface VerifyCutsSegment {
  id: string; source_path: string; head_frames: number; deliver_frames: number; tail_frames: number;
  crop?: MVAssemblyCrop; transition_in: { render: 'cut' | 'dissolve' | 'fade'; duration_frames: number };
}
export interface VerifyCutsInput { final_video: string; aspect_ratio: MVAspectRatio; segments: VerifyCutsSegment[]; psnr_floor?: number; mask?: { y0: number; y1: number } | null }
export interface VerifyCutsCheck { segment: string; edge: 'first' | 'last'; output_frame: number; source_frame: number; psnr: number; adjacent_source_frame: number | null; adjacent_psnr: number | null; ok: boolean; off_by_one: boolean }
export interface VerifyCutsReport { schema: 'mv-verify-cuts-v1'; ok: boolean; psnr_floor: number; compare_size: { width: number; height: number }; mask: { y0: number; y1: number } | null; total_frames: number; checks: VerifyCutsCheck[]; skipped_blend_frames: number[] }

async function extractFrames(path: string, indices: number[], size: { width: number; height: number }, crop?: CropRect): Promise<Map<number, Uint8Array>> {
  const sorted = [...new Set(indices)].sort((a, b) => a - b), frameBytes = size.width * size.height * 3;
  const select = sorted.map(n => `eq(n,${n})`).join('+');
  const chain = [`select='${select}'`, ...(crop ? [`crop=${crop.width}:${crop.height}:${crop.x}:${crop.y}`] : []), `scale=${size.width}:${size.height}:flags=area`, 'format=rgb24'].join(',');
  const { stdout } = await runToolBinary(['-v', 'error', '-nostdin', '-i', path, '-vf', chain, '-fps_mode', 'passthrough', '-f', 'rawvideo', '-']);
  if (stdout.length !== frameBytes * sorted.length) throw new Error(`抽帧数量不符：期望 ${sorted.length} 帧，得到 ${stdout.length / frameBytes} 帧（${path}）`);
  const frames = new Map<number, Uint8Array>();
  sorted.forEach((n, i) => frames.set(n, new Uint8Array(stdout.buffer, stdout.byteOffset + i * frameBytes, frameBytes)));
  return frames;
}
function psnr(a: Uint8Array, b: Uint8Array, size: { width: number; height: number }, mask: { y0: number; y1: number } | null): number {
  const row = size.width * 3, from = mask ? Math.floor(mask.y0 * size.height) : size.height, to = mask ? Math.ceil(mask.y1 * size.height) : size.height;
  let sum = 0, count = 0;
  for (let y = 0; y < size.height; y++) {
    if (y >= from && y < to) continue;
    for (let i = y * row; i < (y + 1) * row; i++) { const d = a[i]! - b[i]!; sum += d * d; }
    count += row;
  }
  const mse = sum / count;
  return mse === 0 ? 99 : 10 * Math.log10((255 * 255) / mse);
}

/**
 * Frame-accurate cut check. For every segment the first and last frame that are not part of a dissolve/fade blend are
 * compared (PSNR on a shrunken, subtitle-masked copy) with the matching frame of the source clip, and must beat both
 * neighbouring source frames (by 0.5 dB), so an off-by-one cut is caught. Blended frames are skipped on purpose.
 */
export async function verifyCuts(input: VerifyCutsInput): Promise<VerifyCutsReport> {
  const floor = input.psnr_floor ?? 30, size = COMPARE_SIZE[input.aspect_ratio];
  const mask = input.mask === undefined ? MV_SUBTITLE_MASK_BANDS[input.aspect_ratio] : input.mask;
  const final = await probeMedia(input.final_video, { countFrames: true });
  const totalFrames = final.video[0]?.frames ?? 0;
  if (final.video.length !== 1 || totalFrames <= 0) throw new Error('成片须恰有一条可数帧的视频轨');
  // Output positions and the frames each cut spends on a blend.
  const starts: number[] = []; let position = 0;
  for (const segment of input.segments) { starts.push(position); position += segment.deliver_frames; }
  if (position !== totalFrames) throw new Error(`成片帧数 ${totalFrames} 与镜头交付帧数之和 ${position} 不一致`);
  const half = (d: number) => ({ before: Math.floor(d / 2), after: d - Math.floor(d / 2) });
  type Plan = { segment: VerifyCutsSegment; edge: 'first' | 'last'; out: number; src: number; neighbours: number[] };
  const plans: Plan[] = [], skipped: number[] = [];
  input.segments.forEach((segment, i) => {
    const entry = segment.transition_in.render === 'cut' ? 0 : half(segment.transition_in.duration_frames).after;
    const next = input.segments[i + 1];
    const exit = !next || next.transition_in.render === 'cut' ? 0 : half(next.transition_in.duration_frames).before;
    const firstOut = starts[i]! + entry, lastOut = starts[i]! + segment.deliver_frames - 1 - exit;
    for (let f = starts[i]!; f < firstOut; f++) skipped.push(f);
    for (let f = lastOut + 1; f < starts[i]! + segment.deliver_frames; f++) skipped.push(f);
    if (lastOut < firstOut) return;
    const first = segment.head_frames + (firstOut - starts[i]!), last = segment.head_frames + (lastOut - starts[i]!);
    const sourceFrames = segment.head_frames + segment.deliver_frames + segment.tail_frames;
    // Both neighbours in the raw clip compete with the expected frame: a cut that is early or late by one frame matches one of them better.
    const around = (n: number) => [n - 1, n + 1].filter(m => m >= 0 && m < sourceFrames);
    plans.push({ segment, edge: 'first', out: firstOut, src: first, neighbours: around(first) });
    if (lastOut !== firstOut) plans.push({ segment, edge: 'last', out: lastOut, src: last, neighbours: around(last) });
  });
  const finalFrames = await extractFrames(input.final_video, plans.map(plan => plan.out), size);
  const checks: VerifyCutsCheck[] = [];
  for (const segment of input.segments) {
    const mine = plans.filter(plan => plan.segment === segment);
    if (!mine.length) continue;
    const info = await probeMedia(segment.source_path);
    const stream = info.video[0]; if (!stream) throw new Error(`镜头 ${segment.id} 无视频轨`);
    const crop = resolveCrop(stream.width, stream.height, input.aspect_ratio, segment.crop);
    const wanted = mine.flatMap(plan => [plan.src, ...plan.neighbours]);
    const sourceFrames = await extractFrames(segment.source_path, wanted, size, crop);
    for (const plan of mine) {
      const actual = finalFrames.get(plan.out)!, expected = sourceFrames.get(plan.src)!;
      const score = psnr(actual, expected, size, mask);
      // The best-matching neighbour is the one reported.
      let adjacent: number | null = null, neighbour: number | null = null;
      for (const n of plan.neighbours) { const value = psnr(actual, sourceFrames.get(n)!, size, mask); if (neighbour === null || value > neighbour) { neighbour = value; adjacent = n; } }
      const offByOne = neighbour !== null && neighbour > score + 0.5;
      checks.push({ segment: segment.id, edge: plan.edge, output_frame: plan.out, source_frame: plan.src, psnr: Math.round(score * 100) / 100, adjacent_source_frame: adjacent, adjacent_psnr: neighbour === null ? null : Math.round(neighbour * 100) / 100, ok: score > floor && !offByOne, off_by_one: offByOne });
    }
  }
  return { schema: 'mv-verify-cuts-v1', ok: checks.every(check => check.ok), psnr_floor: floor, compare_size: size, mask, total_frames: totalFrames, checks, skipped_blend_frames: skipped.sort((a, b) => a - b) };
}

export interface VideoVerifyExpectation {
  width: number;
  height: number;
  fps?: AvsFps;
  expectedFrames?: number;
  expectedDurationMs?: number;
  sampleRateHz?: number;
  channels?: number;
  durationToleranceMs?: number;
  checkFullDecode?: boolean;
  measureLoudness?: boolean;
}
export interface VideoVerifyResult {
  ok: boolean;
  issues: string[];
  probe: MediaProbe;
  loudness: Loudness | null;
  full_decode: boolean;
}

/** Deterministic target-spec check for rendered MV files supporting 24/30 fps and 48kHz audio. */
export async function verifyRenderedVideo(path: string, expect: VideoVerifyExpectation): Promise<VideoVerifyResult> {
  const fps: AvsFps = expect.fps ?? MV_FPS;
  const doDecode = expect.checkFullDecode !== false;
  const issues: string[] = [];
  let decoded = false;
  if (doDecode) {
    await fullDecode(path);
    decoded = true;
  }
  const probe = await probeMedia(path, { countFrames: true });
  const v = probe.video[0];
  const a = probe.audio[0];
  if (probe.video.length !== 1 || !v) issues.push(`视频轨数量异常：期望 1，实际 ${probe.video.length}`);
  if (probe.audio.length !== 1 || !a) issues.push(`音轨数量异常：期望 1，实际 ${probe.audio.length}`);
  if (v) {
    if (v.width !== expect.width || v.height !== expect.height) {
      issues.push(`分辨率不符：期望 ${expect.width}x${expect.height}，实际 ${v.width}x${v.height}`);
    }
    if (Math.abs(v.fps - fps) > 0.01 || v.r_frame_rate !== `${fps}/1`) {
      issues.push(`帧率不符：期望 ${fps}/1，实际 ${v.r_frame_rate} (${v.fps})`);
    }
    if (expect.expectedFrames !== undefined && v.frames !== expect.expectedFrames) {
      issues.push(`总帧数不符：期望 ${expect.expectedFrames}，实际 ${v.frames}`);
    }
  }
  if (a) {
    const wantedSr = expect.sampleRateHz ?? MV_SAMPLE_RATE;
    if (a.sample_rate !== wantedSr) {
      issues.push(`音频采样率不符：期望 ${wantedSr}Hz，实际 ${a.sample_rate}Hz`);
    }
    if (expect.channels !== undefined && a.channels !== expect.channels) {
      issues.push(`音频声道数不符：期望 ${expect.channels}，实际 ${a.channels}`);
    }
  }
  if (expect.expectedDurationMs !== undefined) {
    const tolMs = expect.durationToleranceMs ?? Math.ceil(1000 / fps) + 40;
    const actualMs = Math.round(probe.duration_seconds * 1000);
    if (Math.abs(actualMs - expect.expectedDurationMs) > tolMs) {
      issues.push(`时长不符：期望 ${expect.expectedDurationMs}ms ± ${tolMs}ms，实际 ${actualMs}ms`);
    }
  }
  const loudness = expect.measureLoudness !== false && probe.audio.length === 1 ? await measureLoudness(path) : null;
  return { ok: issues.length === 0, issues, probe, loudness, full_decode: decoded };
}

export { MV_FPS };
