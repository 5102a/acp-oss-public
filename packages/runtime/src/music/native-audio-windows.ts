/** Windowed full-coverage native-audio observation: deterministic window planning and the exact-PCM clip tools (2026-10-17).
 *
 * Used ONLY as the fallback after a full-song observation of the same master came back as a provider (safety-filter) block. The windows
 * are contiguous, non-overlapping and cover [0, total_samples) of the very listening copy the full request used; every cut point is the lowest
 * short-term RMS energy within a fixed radius of an equal-split target (ties: nearest to the target, then earliest), so planning is a pure
 * function of the decoded samples. Dependency-free on purpose (no workspace imports): the service, the verifier and the tests share it.
 * Decoding and clip encoding use the ffmpeg the lyrics arbitration service already runs (ACP_ARBITRATION_FFMPEG, default `ffmpeg` on PATH);
 * a clip is accepted only when decoding it reproduces exactly the planned PCM slice. */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";

export const WINDOW_TARGET_MAX_SEC = 60;
export const WINDOW_SEARCH_RADIUS_SEC = 4;
export const WINDOW_SPLIT_MIN_SEC = 20;
const ENERGY_FRAME_SEC = 0.05;
const ENERGY_HOP_SEC = 0.01;

export type SampleWindow = { start_sample: number; end_sample: number };

const sha = (bytes: Buffer | Uint8Array) => createHash("sha256").update(bytes).digest("hex");
export const pcmSha256 = (pcm: Int16Array): string => sha(Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength));

/** Prefix sums of the per-sample-frame energy (mean over channels of x^2, x in [-1, 1)): energy of any range is two lookups. */
export function energyPrefix(pcm: Int16Array, channels: number): Float64Array {
  const frames = Math.floor(pcm.length / channels), prefix = new Float64Array(frames + 1);
  for (let i = 0; i < frames; i++) {
    let sum = 0;
    for (let c = 0; c < channels; c++) { const x = pcm[i * channels + c]! / 32768; sum += x * x; }
    prefix[i + 1] = prefix[i]! + sum / channels;
  }
  return prefix;
}

function energyAround(prefix: Float64Array, center: number, half: number): number {
  const a = Math.max(0, center - half), b = Math.min(prefix.length - 1, center + half);
  return b > a ? (prefix[b]! - prefix[a]!) / (b - a) : 0;
}

/** Lowest-energy sample position in [lo, hi]. Candidates sit on a hop grid starting at lo (hi is always a candidate). Strict comparisons only:
 *  lower energy wins, then the position nearest to `target`, then the earlier one. */
function lowestEnergyCut(prefix: Float64Array, sampleRate: number, lo: number, hi: number, target: number): number {
  const hop = Math.max(1, Math.round(ENERGY_HOP_SEC * sampleRate)), half = Math.max(1, Math.round(ENERGY_FRAME_SEC * sampleRate / 2));
  let best = lo, bestEnergy = Infinity;
  const consider = (position: number) => {
    const energy = energyAround(prefix, position, half);
    if (energy < bestEnergy || (energy === bestEnergy && (Math.abs(position - target) < Math.abs(best - target) || (Math.abs(position - target) === Math.abs(best - target) && position < best)))) { best = position; bestEnergy = energy; }
  };
  for (let position = lo; position <= hi; position += hop) consider(position);
  if ((hi - lo) % hop !== 0) consider(hi);
  return best;
}

/** n = ceil(total / 60 s) windows of equal-split length total/n (<= 60 s). Every inner cut is moved to the lowest-energy point within +-4 s of its target, but never so far
 *  that a window would exceed 60 s (hard limit), so each window is <= 60 s and the last one is too. A song of at most 60 s is a single window. */
export function planWindows(prefix: Float64Array, sampleRate: number, totalSamples: number): SampleWindow[] {
  if (!Number.isInteger(sampleRate) || sampleRate <= 0 || !Number.isInteger(totalSamples) || totalSamples <= 0 || prefix.length !== totalSamples + 1) throw new Error("window_plan_input_invalid");
  const maxLen = WINDOW_TARGET_MAX_SEC * sampleRate, radius = Math.round(WINDOW_SEARCH_RADIUS_SEC * sampleRate), n = Math.ceil(totalSamples / maxLen);
  const cuts: number[] = [];
  let previous = 0;
  for (let i = 1; i < n; i++) {
    const target = Math.round(i * totalSamples / n);
    const lo = Math.max(target - radius, totalSamples - (n - i) * maxLen, previous + 1), hi = Math.min(target + radius, previous + maxLen, totalSamples - (n - i));
    if (lo > hi) throw new Error("window_plan_infeasible");
    previous = lowestEnergyCut(prefix, sampleRate, lo, hi, target);
    cuts.push(previous);
  }
  const edges = [0, ...cuts, totalSamples];
  return edges.slice(0, -1).map((start, index) => ({ start_sample: start, end_sample: edges[index + 1]! }));
}

/** One split of a provider-blocked window into two halves of at least 20 s each (same cut rule, around the midpoint); null when the window is shorter than 40 s. */
export function splitWindow(prefix: Float64Array, sampleRate: number, window: SampleWindow): [SampleWindow, SampleWindow] | null {
  const length = window.end_sample - window.start_sample, minimum = WINDOW_SPLIT_MIN_SEC * sampleRate;
  if (length < 2 * minimum) return null;
  const target = window.start_sample + Math.floor(length / 2), radius = Math.round(WINDOW_SEARCH_RADIUS_SEC * sampleRate);
  const lo = Math.max(target - radius, window.start_sample + minimum), hi = Math.min(target + radius, window.end_sample - minimum);
  const cut = lowestEnergyCut(prefix, sampleRate, lo, hi, target);
  return [{ start_sample: window.start_sample, end_sample: cut }, { start_sample: cut, end_sample: window.end_sample }];
}

/** The exact line appended to the fixed observation instruction of one window request: it is window k of n of ONE song and must be transcribed completely. */
export function windowInstructionLine(k: number, n: number, half: 1 | 2 | null): string {
  const base = `这是同一首歌的第${k}段，共${n}段`;
  return half === null ? `${base}；本段必须被完整转录，不得省略任何听到的歌词。` : `${base}的${half === 1 ? "前" : "后"}半部分；本段必须被完整转录，不得省略任何听到的歌词。`;
}

export const windowId = (k: number, half: 1 | 2 | null) => (half === null ? `w${k}` : `w${k}.${half}`);

const ffmpeg = () => process.env.ACP_ARBITRATION_FFMPEG ?? "ffmpeg";

/** Whole-stream decode to interleaved s16le at the stream's own rate / channel count. The copy of the bytes keeps the result 2-byte aligned. */
export function decodePcm16(bytes: Buffer, sampleRate: number, channels: number): Int16Array {
  const raw = execFileSync(ffmpeg(), ["-hide_banner", "-loglevel", "error", "-nostdin", "-i", "pipe:0", "-map", "0:a:0", "-f", "s16le", "-acodec", "pcm_s16le", "-ar", String(sampleRate), "-ac", String(channels), "pipe:1"],
    { input: bytes, maxBuffer: 512 * 1024 * 1024, timeout: 60_000, windowsHide: true });
  if (raw.length % 2 !== 0) throw new Error("pcm_decode_misaligned");
  const pcm = new Int16Array(raw.length / 2);
  for (let i = 0; i < pcm.length; i++) pcm[i] = raw.readInt16LE(i * 2);
  return pcm;
}

/** FLAC (s16, bitexact flags like the listening copy) of an exact PCM slice. Encoded through a temp file so STREAMINFO carries the real total sample count. */
export function encodeFlac16(pcm: Int16Array, sampleRate: number, channels: number): Buffer {
  const dir = mkdtempSync(join(tmpdir(), "acp-native-window-"));
  try {
    const file = join(dir, "clip.flac");
    execFileSync(ffmpeg(), ["-hide_banner", "-loglevel", "error", "-nostdin", "-y", "-f", "s16le", "-ar", String(sampleRate), "-ac", String(channels), "-i", "pipe:0", "-map_metadata", "-1", "-c:a", "flac", "-sample_fmt", "s16",
      "-fflags", "+bitexact", "-flags:a", "+bitexact", file], { input: Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength), maxBuffer: 65536, timeout: 60_000, windowsHide: true });
    return readFileSync(file);
  } finally {
    const target = resolve(dir);
    if (target.startsWith(resolve(tmpdir()) + sep) && target.includes("acp-native-window-")) rmSync(target, { recursive: true, force: true });
  }
}

/** Interleaved samples [start, end) of frame-indexed windows. */
export const sliceFrames = (pcm: Int16Array, channels: number, window: SampleWindow): Int16Array => pcm.subarray(window.start_sample * channels, window.end_sample * channels);

/** Combined observation of the leaf windows (in order): text joined with "\n", reasons = union, coverage/audio flags = all. A window with no text is legitimate
 *  (an instrumental passage) so "no_observed_lyrics" is judged on the joined text only, exactly as for a full-song observation. */
export function combineWindowObservations<T extends { heard_lyrics: string; coverage_complete: boolean; audio_supported: boolean; uncertain: boolean; uncertainty_reasons: string[] }>(observations: T[]) {
  const heard_lyrics = observations.map(observation => observation.heard_lyrics).join("\n");
  const reasons = new Set<string>();
  for (const observation of observations) for (const reason of observation.uncertainty_reasons) reasons.add(reason);
  if (!heard_lyrics.trim()) reasons.add("no_observed_lyrics");
  const coverage_complete = observations.every(observation => observation.coverage_complete), audio_supported = observations.every(observation => observation.audio_supported);
  return { heard_lyrics, coverage_complete, audio_supported, uncertain: reasons.size > 0 || observations.some(observation => observation.uncertain), uncertainty_reasons: [...reasons] };
}
