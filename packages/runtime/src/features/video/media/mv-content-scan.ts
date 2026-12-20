/**
 * Deterministic picture checks of an assembled MV, shot by shot (`acp mv qc`). FFmpeg decodes the film once to small grey frames; the rest is plain
 * arithmetic, so the same film always gives the same result. Each check covers a defect that reached a delivered film unnoticed before (2026-11-14):
 *  - a hard cut inside one generated shot: the scene-change score of a frame that is not a shot boundary (《失声之前》 a4 S21 frame 3566, 11.4; the
 *    11-12 run's S09 frame 1195, 15.2). Calibrated on five films: real cuts score 6–42, camera moves and lighting inside a shot stayed at or below 4.8;
 *  - judder: during motion a frame barely differs from the previous one, at a fixed spacing (a 4- or 5-frame rhythm: a lower frame rate stretched to
 *    24 fps; a4 S12/S16/S17/S25, 14–22 % of the moving frames; motion noise is irregular);
 *  - a brightness jump at a cut between two shots of the same scene (a4 S24→S25, −33).
 * Cross-fades, morphs and brightness swings inside a shot are not judged here: the numbers cannot tell them from designed light and camera changes.
 */
import { spawn } from 'node:child_process';

export interface ContentScanPiece {
  id: string; frames: number;
  /** The shot's scene identity (its scene reference); a brightness jump is only reported between two shots of the same scene. */
  scene?: string | null;
}
export const CONTENT_SCAN_THRESHOLDS = {
  /** Scene score (0–100) of a frame inside a shot: a cut at or above cut_fail fails QC, cut_hint..cut_fail is shown for eyes. */
  cut_fail: 8, cut_hint: 5.5,
  /** ...and the frame's difference must be this many times the median difference of the 12 frames around it. Fast motion right after a repeated
   *  frame also scores high, but its jump is no bigger than the motion around it (ratio ≈ 1); the real in-shot cuts measured 6.2 and 10. */
  cut_motion_ratio: 3,
  /** A candidate whose picture is back 6 frames later (difference to the frame before it below this share of the jump) is a flash, not a cut. */
  flash_return: 0.5, flash_after: 6,
  /** Judder: a dip is a frame whose difference is below dip_ratio × the 9-frame median while that median is above moving_diff (grey levels). */
  moving_diff: 0.8, dip_ratio: 0.6, judder_hint: 0.1, judder_min_moving: 24, judder_min_dips: 5,
  /** Share of the gaps between dips that equal the most common gap or twice it: a frame-rate conversion repeats at a fixed spacing. */
  judder_periodic: 0.6,
  /** Mean-luma change across a cut between two shots of the same scene. */
  cut_luma_hint: 20,
} as const;
export type ContentScanThresholds = typeof CONTENT_SCAN_THRESHOLDS;

export interface FrameSeries {
  width: number; height: number; frames: number;
  /** Mean luma (0–255) of every frame. */
  luma: number[];
  /** Mean absolute difference to the previous frame, in grey levels (0 for the first frame). */
  diff: number[];
  /** FFmpeg scdet's score on the grey frames, 0–100: min(mafd, |mafd − previous mafd|), mafd in percent of full scale. */
  score: number[];
  /** For every frame scoring at least `candidate_score`: mean absolute difference between the frame before it and the frame `flash_after` later. */
  after: Record<number, number>;
}

/** Decodes `path` to grey frames whose longer side is 320 pixels and measures every frame. */
export async function measureFrameSeries(path: string, size: { width: number; height: number }, options: { ffmpeg?: string; candidate_score?: number; after?: number } = {}): Promise<FrameSeries> {
  const long = 320, landscape = size.width >= size.height;
  const short = Math.max(2, Math.round(long * Math.min(size.width, size.height) / Math.max(size.width, size.height) / 2) * 2);
  const w = landscape ? long : short, h = landscape ? short : long, pixels = w * h;
  const candidateScore = options.candidate_score ?? CONTENT_SCAN_THRESHOLDS.cut_hint, afterFrames = options.after ?? CONTENT_SCAN_THRESHOLDS.flash_after;
  const child = spawn(options.ffmpeg ?? 'ffmpeg', ['-v', 'error', '-nostdin', '-i', path, '-an', '-vf', `scale=${w}:${h}:flags=area,format=gray`, '-f', 'rawvideo', '-'], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const luma: number[] = [], diff: number[] = [], score: number[] = [], after: Record<number, number> = {};
  const waiting: Array<{ frame: number; before: Buffer }> = [];
  let previous: Buffer | null = null, previousMafd = 0, pending: Buffer = Buffer.alloc(0), stderr = '';
  const meanAbs = (a: Buffer, b: Buffer): number => { let sum = 0; for (let i = 0; i < pixels; i++) sum += Math.abs(a[i]! - b[i]!); return sum / pixels; };
  const onFrame = (current: Buffer) => {
    const n = luma.length;
    let sum = 0;
    for (let i = 0; i < pixels; i++) sum += current[i]!;
    const sad = previous ? meanAbs(current, previous) : 0, mafd = sad * 100 / 256;
    const s = previous ? Math.min(100, mafd, Math.abs(mafd - previousMafd)) : 0;
    luma.push(sum / pixels); diff.push(sad); score.push(s);
    for (let i = waiting.length - 1; i >= 0; i--) if (n - waiting[i]!.frame === afterFrames) { after[waiting[i]!.frame] = meanAbs(current, waiting[i]!.before); waiting.splice(i, 1); }
    if (previous && s >= candidateScore) waiting.push({ frame: n, before: previous });
    previousMafd = previous ? mafd : 0; previous = current;
  };
  child.stderr.on('data', (chunk: Buffer) => { if (stderr.length < 4000) stderr += chunk.toString('utf8'); });
  child.stdout.on('data', (chunk: Buffer) => {
    pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
    while (pending.length >= pixels) { onFrame(Buffer.from(pending.subarray(0, pixels))); pending = pending.subarray(pixels); }
  });
  const code = await new Promise<number>((resolve, reject) => { child.on('error', reject); child.on('close', value => resolve(value ?? -1)); });
  if (code !== 0) throw new Error(`FFmpeg 解码失败（${code}）：${stderr.trim().split(/\r?\n/).slice(-3).join(' | ')}`);
  if (!luma.length) throw new Error('FFmpeg 没有解出任何画面');
  return { width: w, height: h, frames: luma.length, luma, diff, score, after };
}

const median = (values: number[]): number => { const sorted = [...values].sort((a, b) => a - b), mid = sorted.length >> 1; return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2; };
const round = (value: number, digits = 1): number => Number(value.toFixed(digits));

export interface ContentScanEvent { frame: number; shot_frame: number; score: number; kind: 'cut' | 'flash' | 'unclear'; severity: 'fail' | 'hint' }
export interface ContentScanShot {
  id: string; start_frame: number; end_frame: number;
  events: ContentScanEvent[];
  judder: { moving_frames: number; dips: number; ratio: number; periodic_share: number; gap: number | null; flagged: boolean; dip_frames: number[] };
  /** Mean luma of this shot's first frame minus the previous shot's last frame; null for the first shot. */
  cut_luma_delta: number | null;
  same_scene_as_previous: boolean;
}
export interface ContentScan { schema: 'mv-content-scan-v1'; frames: number; size: { width: number; height: number }; thresholds: ContentScanThresholds; shots: ContentScanShot[] }

/** Pure: the per-shot numbers. `pieces` are the shots in film order; their frame counts must add up to the film. */
export function analyzeContent(series: FrameSeries, pieces: readonly ContentScanPiece[], thresholds: ContentScanThresholds = CONTENT_SCAN_THRESHOLDS): ContentScan {
  const total = pieces.reduce((sum, piece) => sum + piece.frames, 0);
  if (total !== series.frames) throw new Error(`各镜头交付帧数合计 ${total}，成片实际 ${series.frames} 帧，对不上`);
  const shots: ContentScanShot[] = [];
  let start = 0;
  pieces.forEach((piece, index) => {
    const end = start + piece.frames, events: ContentScanEvent[] = [];
    // frame `start` is the cut into the shot; everything after it is inside the shot
    for (let n = start + 1; n < end; n++) {
      const s = series.score[n]!;
      if (s < thresholds.cut_hint) continue;
      const around: number[] = [];
      for (let k = Math.max(start + 1, n - 6); k <= Math.min(end - 1, n + 6); k++) if (k !== n) around.push(series.diff[k]!);
      if (series.diff[n]! < thresholds.cut_motion_ratio * Math.max(0.3, around.length ? median(around) : 0)) continue;
      const back = n + thresholds.flash_after < end ? series.after[n] : undefined;
      const kind = back === undefined ? 'unclear' : back < thresholds.flash_return * series.diff[n]! ? 'flash' : 'cut';
      events.push({ frame: n, shot_frame: n - start, score: round(s, 2), kind, severity: s >= thresholds.cut_fail && kind === 'cut' ? 'fail' : 'hint' });
    }
    const d = series.diff.slice(start + 1, end), dips: number[] = [];
    let moving = 0;
    for (let i = 4; i < d.length - 4; i++) {
      const local = median(d.slice(i - 4, i + 5));
      if (local <= thresholds.moving_diff) continue;
      moving++;
      if (d[i]! < thresholds.dip_ratio * local) dips.push(start + 1 + i);
    }
    const gaps = dips.slice(1).map((frame, i) => frame - dips[i]!), counts = new Map<number, number>();
    for (const gap of gaps) counts.set(gap, (counts.get(gap) ?? 0) + 1);
    const gap = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0]?.[0] ?? null;
    const periodic = gap === null ? 0 : gaps.filter(value => value === gap || value === 2 * gap).length / gaps.length;
    const ratio = moving ? dips.length / moving : 0;
    const flagged = moving >= thresholds.judder_min_moving && dips.length >= thresholds.judder_min_dips && ratio >= thresholds.judder_hint && periodic >= thresholds.judder_periodic;
    const previous = index > 0 ? pieces[index - 1]! : null;
    shots.push({ id: piece.id, start_frame: start, end_frame: end, events,
      judder: { moving_frames: moving, dips: dips.length, ratio: round(ratio, 3), periodic_share: round(periodic, 2), gap, flagged, dip_frames: dips.slice(0, 40) },
      cut_luma_delta: start === 0 ? null : round(series.luma[start]! - series.luma[start - 1]!),
      same_scene_as_previous: !!previous && !!piece.scene && previous.scene === piece.scene });
    start = end;
  });
  return { schema: 'mv-content-scan-v1', frames: series.frames, size: { width: series.width, height: series.height }, thresholds, shots };
}

const clock = (frame: number): string => { const seconds = frame / 24, minutes = Math.floor(seconds / 60); return `${minutes}:${(seconds - minutes * 60).toFixed(2).padStart(5, '0')}`; };
/** QC findings of a scan: a hard cut inside a shot is a failure; the rest are hints (`提示：…`) to look at. */
export function contentFindings(scan: ContentScan): string[] {
  const out: string[] = [];
  for (const shot of scan.shots) {
    for (const event of shot.events) {
      const where = `镜头 ${shot.id} 内部第 ${event.shot_frame} 帧（成片 ${clock(event.frame)}，第 ${event.frame} 帧）`;
      if (event.severity === 'fail') out.push(`${where}画面整体跳变（场景分数 ${event.score}）：一个镜头里出现了硬切，换这个镜头的其他版本或返修`);
      else out.push(`提示：${where}画面突变（场景分数 ${event.score}，${event.kind === 'flash' ? '几帧后画面恢复，像闪光' : event.kind === 'cut' ? '分数不高，可能是轻微的硬切' : '临近镜头末尾，无法区分硬切和闪光'}），请看这几帧`);
    }
    if (shot.judder.flagged)
      out.push(`提示：镜头 ${shot.id} 运动时每 ${shot.judder.gap} 帧左右就有一帧几乎没动（${shot.judder.dips}/${shot.judder.moving_frames} 帧，${Math.round(shot.judder.ratio * 100)}%），画面会一顿一顿的`);
    if (shot.same_scene_as_previous && shot.cut_luma_delta !== null && Math.abs(shot.cut_luma_delta) > scan.thresholds.cut_luma_hint)
      out.push(`提示：同一场景切进镜头 ${shot.id} 时（成片 ${clock(shot.start_frame)}）平均亮度${shot.cut_luma_delta < 0 ? '下降' : '上升'} ${Math.abs(shot.cut_luma_delta)}，前后两镜明暗接不上`);
  }
  return out;
}

/** `acp mv qc`: measures the film (the clean render, without subtitles) and checks it shot by shot. */
export async function scanAssemblyContent(path: string, size: { width: number; height: number }, pieces: readonly ContentScanPiece[]): Promise<{ scan: ContentScan; findings: string[] }> {
  const scan = analyzeContent(await measureFrameSeries(path, size), pieces);
  return { scan, findings: contentFindings(scan) };
}
