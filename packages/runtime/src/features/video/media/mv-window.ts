/**
 * MV excerpt window selection (P5-B). Enumerates complete-phrase windows whose edges sit in SRT gaps, scores them with
 * EBU R128 short-term loudness (a climax proxy), the vocal-stem envelope and optional hook annotations, and returns at
 * most three candidates. Port of prepare_classic_cd.py select_excerpt (lines 62-95) and the prototype analyze_song.py.
 * Pure functions are separated from the ffmpeg-backed analysis so they can be tested without media.
 */
import { MV_EXCERPT_FRAMES, MV_FPS, MV_SAMPLES_PER_FRAME } from '@acp/contract';
import { execFile } from 'node:child_process';
import { parseSrt, type SrtCue } from './mv-subtitles.ts';

const F = MV_SAMPLES_PER_FRAME, SR = 48000;

/** Scoring weights of the heuristic ranking. The climax (loudness above the song average) dominates; hooks need real evidence. */
export const WINDOW_SCORE_WEIGHTS = { climax_per_lu: 3, hook: 10, length_per_second: 0.5, handles_per_second: 0.5, boundary_edge: 2.5, boundary_loud_within_db: 25 } as const;
export interface LoudnessPoint { t: number; momentary: number; short_term: number }
export interface VocalEnvelope { hop_seconds: number; db: ArrayLike<number> }
export interface WindowAnalysis {
  duration_samples: number;
  cues: SrtCue[];
  loudness: LoudnessPoint[];
  vocal: VocalEnvelope | null;
  /** Hook/chorus windows with real arrangement or listening evidence, in seconds; they raise the score, never gate it. */
  hooks?: { start_seconds: number; end_seconds: number }[];
  sections?: { label: string; start_seconds: number; end_seconds: number }[];
}
export interface EnumerateOptions {
  min_seconds?: number; max_seconds?: number; target_seconds?: number; handle_seconds?: number; max_candidates?: number;
  /** Candidates overlapping an already chosen one by more than this share of their length are skipped. */
  max_overlap_share?: number;
}
export interface WindowCandidate {
  rank: number; start_frame: number; end_frame: number; start_sample: number; end_sample: number; duration_seconds: number;
  first_cue: number; last_cue: number; cue_count: number; lead_seconds: number; tail_seconds: number;
  mean_short_term_lufs: number | null; max_short_term_lufs: number | null; loudness_vs_song_lu: number | null;
  vocal_coverage: number | null; boundary_vocal_db: { start: number | null; end: number | null };
  hook_overlap_seconds: number; section_labels: string[];
  score: number; score_parts: { climax: number; hook: number; length: number; handles: number; boundary: number };
}
export interface EnumerateResult { candidates: WindowCandidate[]; considered: number; song_mean_short_term_lufs: number | null; vocal_segments: { start_frame: number; end_frame: number }[] }

// --- measurement parsing ---------------------------------------------------------------------------------------------

const FRAME_LOG = /t:\s*([\d.]+)\s+TARGET.*?M:\s*(-?[\d.]+|-inf)\s+S:\s*(-?[\d.]+|-inf)/;
/** Parses ffmpeg's per-frame ebur128 log (-af ebur128=peak=none at info level). -inf becomes -120 LUFS. */
export function parseEbur128Log(stderr: string): LoudnessPoint[] {
  const points: LoudnessPoint[] = [];
  for (const line of stderr.split(/\r?\n/)) {
    const m = FRAME_LOG.exec(line);
    if (m) points.push({ t: Number(m[1]), momentary: m[2] === '-inf' ? -120 : Number(m[2]), short_term: m[3] === '-inf' ? -120 : Number(m[3]) });
  }
  return points;
}
/** Windowed RMS in dB: 40 ms windows every 10 ms by default (the prototype's rms_db). */
export function rmsEnvelopeDb(samples: Float32Array, sampleRate: number, hopSeconds = 0.01, windowSeconds = 0.04): VocalEnvelope {
  const hop = Math.max(1, Math.round(sampleRate * hopSeconds)), win = Math.max(1, Math.round(sampleRate * windowSeconds));
  const count = Math.max(0, Math.floor((samples.length - win) / hop));
  const db = new Float32Array(count);
  for (let n = 0; n < count; n++) {
    let sum = 0; const from = n * hop;
    for (let i = 0; i < win; i++) { const v = samples[from + i]!; sum += v * v; }
    db[n] = 20 * Math.log10(Math.sqrt(sum / win + 1e-12));
  }
  return { hop_seconds: hopSeconds, db };
}
/** Vocal-active spans: envelope above (peak - thresholdBelowPeakDb) for at least minMs (analyze_song.py: 35 dB, 60 ms). */
export function vocalActiveSegments(envelope: VocalEnvelope, thresholdBelowPeakDb = 35, minMs = 60): { start_seconds: number; end_seconds: number }[] {
  let peak = -Infinity;
  for (let i = 0; i < envelope.db.length; i++) peak = Math.max(peak, envelope.db[i]!);
  const limit = peak - thresholdBelowPeakDb, minHops = Math.ceil(minMs / 1000 / envelope.hop_seconds), spans: { start_seconds: number; end_seconds: number }[] = [];
  let open = -1;
  for (let i = 0; i <= envelope.db.length; i++) {
    const active = i < envelope.db.length && envelope.db[i]! > limit;
    if (active && open < 0) open = i;
    else if (!active && open >= 0) { if (i - open >= minHops) spans.push({ start_seconds: open * envelope.hop_seconds, end_seconds: i * envelope.hop_seconds }); open = -1; }
  }
  return spans;
}
/** Active spans merged across gaps shorter than `bridgeSeconds` (breaths between words) and snapped to whole frames. */
export function vocalSegmentsInFrames(envelope: VocalEnvelope, options: { bridge_seconds?: number; threshold_below_peak_db?: number } = {}): { start_frame: number; end_frame: number }[] {
  const spans = vocalActiveSegments(envelope, options.threshold_below_peak_db ?? 35), bridge = options.bridge_seconds ?? 0.35, merged: { start_seconds: number; end_seconds: number }[] = [];
  for (const span of spans) { const last = merged.at(-1); if (last && span.start_seconds - last.end_seconds <= bridge) last.end_seconds = span.end_seconds; else merged.push({ ...span }); }
  const frames = merged.map(span => ({ start_frame: Math.floor(span.start_seconds * MV_FPS), end_frame: Math.ceil(span.end_seconds * MV_FPS) }));
  return frames.reduce<{ start_frame: number; end_frame: number }[]>((out, range) => { const last = out.at(-1); if (last && range.start_frame <= last.end_frame) last.end_frame = Math.max(last.end_frame, range.end_frame); else out.push({ ...range }); return out; }, []);
}

// --- enumeration -----------------------------------------------------------------------------------------------------

const overlap = (a0: number, a1: number, b0: number, b1: number) => Math.max(0, Math.min(a1, b1) - Math.max(a0, b0));
function envelopeMeanDb(envelope: VocalEnvelope, centerSeconds: number, radiusSeconds = 0.05): number | null {
  const from = Math.max(0, Math.floor((centerSeconds - radiusSeconds) / envelope.hop_seconds)), to = Math.min(envelope.db.length, Math.ceil((centerSeconds + radiusSeconds) / envelope.hop_seconds));
  if (to <= from) return null;
  let sum = 0;
  for (let i = from; i < to; i++) sum += 10 ** (envelope.db[i]! / 10);
  return 10 * Math.log10(sum / (to - from) + 1e-12);
}

/**
 * Candidate windows: every run of consecutive cues no longer than max_seconds whose two edges can sit on whole frames
 * inside the silent SRT gap before the first cue and after the last. Edges start at ~handle_seconds from the lyrics, are
 * widened or narrowed (never into a cue) to fit min..max, and are nudged to the quietest nearby frame of the vocal stem.
 */
export function enumerateWindows(analysis: WindowAnalysis, options: EnumerateOptions = {}): EnumerateResult {
  const min = (options.min_seconds ?? 20) * SR, max = (options.max_seconds ?? 35) * SR, target = (options.target_seconds ?? 28) * SR, handle = Math.round((options.handle_seconds ?? 1.5) * SR);
  if (min < MV_EXCERPT_FRAMES.min * F || max > MV_EXCERPT_FRAMES.max * F || min > max) throw new RangeError('片段窗口时长只能在 20–35 秒内');
  const { cues, duration_samples: duration } = analysis;
  const songLevels = analysis.loudness.filter(p => p.short_term > -100).map(p => p.short_term);
  const songMean = songLevels.length ? songLevels.reduce((s, v) => s + v, 0) / songLevels.length : null;
  const vocalSegments = analysis.vocal ? vocalSegmentsInFrames(analysis.vocal) : [];
  let peak: number | null = null;
  if (analysis.vocal) { peak = -Infinity; for (let k = 0; k < analysis.vocal.db.length; k++) peak = Math.max(peak, analysis.vocal.db[k]!); }
  const all: WindowCandidate[] = [];
  let considered = 0;
  for (let i = 0; i < cues.length; i++) {
    const first = cues[i]!, left = i ? cues[i - 1]!.end_sample : 0;
    for (let j = i; j < cues.length; j++) {
      const last = cues[j]!;
      if (last.end_sample - first.start_sample > max) break;
      const right = cues[j + 1]?.start_sample ?? duration;
      // Frame-aligned legal edges: start in [lmin, lmax] (before the first cue), end in [rmin, rmax] (after the last).
      const lmin = Math.ceil(left / F), lmax = Math.floor(first.start_sample / F), rmin = Math.ceil(last.end_sample / F), rmax = Math.min(Math.floor(right / F), Math.floor(duration / F));
      if (lmin > lmax || rmin > rmax) continue;
      considered++;
      let start = Math.min(lmax, Math.max(lmin, Math.round((first.start_sample - handle) / F)));
      let end = Math.max(rmin, Math.min(rmax, Math.round((last.end_sample + handle) / F)));
      const grow = (need: number) => { // widen: half from the front, rest from the back, then any front slack left
        let take = Math.min(Math.ceil(need / 2), start - lmin); start -= take; need -= take;
        take = Math.min(need, rmax - end); end += take; need -= take;
        start -= Math.min(need, start - lmin);
      };
      const shrink = (extra: number) => {
        let take = Math.min(Math.ceil(extra / 2), lmax - start); start += take; extra -= take;
        take = Math.min(extra, end - rmin); end -= take; extra -= take;
        start += Math.min(extra, lmax - start);
      };
      if ((end - start) * F < min) grow(Math.ceil(min / F) - (end - start));
      if ((end - start) * F > max) shrink((end - start) - Math.floor(max / F));
      const length = (end - start) * F;
      if (length < min || length > max) continue;
      // Quietest nearby frame for each edge, staying inside the legal gap.
      if (analysis.vocal) {
        const quiet = (from: number, lo: number, hi: number): number => {
          let best = from, bestDb = Infinity;
          for (let f = Math.max(lo, from - 12); f <= Math.min(hi, from + 12); f++) { const db = envelopeMeanDb(analysis.vocal!, (f * F) / SR) ?? Infinity; if (db < bestDb - 0.5 || (Math.abs(db - bestDb) <= 0.5 && Math.abs(f - from) < Math.abs(best - from))) { best = f; bestDb = db; } }
          return best;
        };
        const quietStart = quiet(start, lmin, lmax), quietEnd = quiet(end, rmin, rmax);
        if ((quietEnd - quietStart) * F >= min && (quietEnd - quietStart) * F <= max) { start = quietStart; end = quietEnd; }
      }
      const s0 = start * F, s1 = end * F;
      if (cues.some(c => (c.start_sample < s0 && c.end_sample > s0) || (c.start_sample < s1 && c.end_sample > s1))) throw new Error('内部错误：窗口边缘切断了一句歌词');
      const t0 = s0 / SR, t1 = s1 / SR, seconds = (s1 - s0) / SR;
      const inside = analysis.loudness.filter(p => p.t >= t0 + Math.min(3, seconds / 2) && p.t <= t1 && p.short_term > -100).map(p => p.short_term);
      const mean = inside.length ? inside.reduce((s, v) => s + v, 0) / inside.length : null;
      const hook = (analysis.hooks ?? []).reduce((sum, h) => sum + overlap(t0, t1, h.start_seconds, h.end_seconds), 0);
      const lead = (first.start_sample - s0) / SR, tail = (s1 - last.end_sample) / SR;
      const boundary = { start: analysis.vocal ? envelopeMeanDb(analysis.vocal, t0) : null, end: analysis.vocal ? envelopeMeanDb(analysis.vocal, t1) : null };
      const vocalFrames = vocalSegments.reduce((sum, r) => sum + overlap(start, end, r.start_frame, r.end_frame), 0);
      const w = WINDOW_SCORE_WEIGHTS;
      const parts = {
        climax: w.climax_per_lu * (mean !== null && songMean !== null ? mean - songMean : 0),
        hook: w.hook * (hook / seconds),
        length: -w.length_per_second * Math.abs(s1 - s0 - target) / SR,
        handles: -w.handles_per_second * (Math.abs(lead - 1.5) + Math.abs(tail - 1.5)),
        boundary: peak === null ? 0 : -[boundary.start, boundary.end].reduce((sum: number, db) => sum + (db !== null && db > peak! - w.boundary_loud_within_db ? w.boundary_edge : 0), 0),
      };
      all.push({
        rank: 0, start_frame: start, end_frame: end, start_sample: s0, end_sample: s1, duration_seconds: seconds,
        first_cue: first.index, last_cue: last.index, cue_count: j - i + 1, lead_seconds: lead, tail_seconds: tail,
        mean_short_term_lufs: mean, max_short_term_lufs: inside.length ? Math.max(...inside) : null, loudness_vs_song_lu: mean !== null && songMean !== null ? mean - songMean : null,
        vocal_coverage: analysis.vocal ? vocalFrames / (end - start) : null, boundary_vocal_db: boundary,
        hook_overlap_seconds: hook, section_labels: [...new Set((analysis.sections ?? []).filter(s => overlap(t0, t1, s.start_seconds, s.end_seconds) > seconds * 0.25).map(s => s.label))],
        score: parts.climax + parts.hook + parts.length + parts.handles + parts.boundary, score_parts: parts,
      });
    }
  }
  all.sort((a, b) => b.score - a.score || a.start_frame - b.start_frame);
  const maxShare = options.max_overlap_share ?? 0.5, chosen: WindowCandidate[] = [];
  for (const candidate of all) {
    if (chosen.length >= (options.max_candidates ?? 3)) break;
    if (chosen.some(other => overlap(candidate.start_frame, candidate.end_frame, other.start_frame, other.end_frame) > maxShare * (candidate.end_frame - candidate.start_frame))) continue;
    chosen.push({ ...candidate, rank: chosen.length + 1 });
  }
  return { candidates: chosen, considered, song_mean_short_term_lufs: songMean, vocal_segments: vocalSegments };
}

/** The window of a full-song MV: frame 0 up to the last (possibly partial) frame. */
export function fullSongWindow(durationSamples: number): { start_frame: number; end_frame: number; start_sample: number; end_sample: number } {
  return { start_frame: 0, end_frame: Math.ceil(durationSamples / F), start_sample: 0, end_sample: durationSamples };
}

// --- ffmpeg-backed analysis --------------------------------------------------------------------------------------------

function ffmpeg(args: string[], encoding: 'buffer' | 'utf8'): Promise<{ stdout: Buffer | string; stderr: string }> {
  return new Promise((resolve, reject) => {
    execFile('ffmpeg', args, { windowsHide: true, encoding: encoding as 'buffer', maxBuffer: 1024 * 1024 * 1024, timeout: 900_000 }, (error, stdout, stderr) => {
      const text = Buffer.isBuffer(stderr) ? stderr.toString('utf8') : String(stderr);
      if (error) reject(new Error(`ffmpeg 失败：${text.split(/\r?\n/).filter(Boolean).slice(-6).join(' | ')}`)); else resolve({ stdout, stderr: text });
    });
  });
}
/** Short-term loudness of the master (EBU R128, ~10 points per second). */
export async function measureLoudnessSeries(masterPath: string): Promise<LoudnessPoint[]> {
  const { stderr } = await ffmpeg(['-hide_banner', '-nostats', '-nostdin', '-i', masterPath, '-map', '0:a:0', '-af', 'ebur128=peak=none', '-f', 'null', '-'], 'utf8');
  const points = parseEbur128Log(stderr);
  if (!points.length) throw new Error('ebur128 没有输出响度序列');
  return points;
}
/** Vocal-stem RMS envelope at 10 ms hops, decoded mono at 16 kHz. */
export async function measureVocalEnvelope(vocalPath: string): Promise<VocalEnvelope> {
  const { stdout } = await ffmpeg(['-v', 'error', '-nostdin', '-i', vocalPath, '-map', '0:a:0', '-vn', '-ac', '1', '-ar', '16000', '-f', 'f32le', '-'], 'buffer');
  const raw = stdout as Buffer, samples = new Float32Array(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength - (raw.byteLength % 4)));
  return rmsEnvelopeDb(samples, 16000);
}
export interface AnalyzeInput { master_path: string; vocal_path: string | null; srt_text: string; duration_samples: number; hooks?: WindowAnalysis['hooks']; sections?: WindowAnalysis['sections'] }
export async function analyzeSongForWindows(input: AnalyzeInput): Promise<WindowAnalysis> {
  const [loudness, vocal] = await Promise.all([measureLoudnessSeries(input.master_path), input.vocal_path ? measureVocalEnvelope(input.vocal_path) : Promise.resolve(null)]);
  return { duration_samples: input.duration_samples, cues: parseSrt(input.srt_text), loudness, vocal, ...(input.hooks ? { hooks: input.hooks } : {}), ...(input.sections ? { sections: input.sections } : {}) };
}

