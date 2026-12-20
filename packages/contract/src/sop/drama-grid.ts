/**
 * The frozen segment grid of an autopilot drama (docs/plans/production-autopilot-20261111.md sections 5 and 9.1).
 *
 * A grid is the ordered list of segment ids and the delivered frame count of each segment. It is fixed before the script stage and written into the P1 node params;
 * the model may not change a count, an id or a length (SOP_MODEL_CHANGED_FROZEN_SEGMENT_SCOPE / _FRAME_TIMING in the stage producer).
 *
 * Facts this solver stands on (verified against the code of the baseline, see the I3 report):
 * - H3 native sampling length is L = 17k + 5 with 22 <= L <= 362 (MV_H3_GRID; `timing()` of scripts/sop-video-plan.ts derives the sampled length from the delivered
 *   frames as 5 + 17 * ceil((delivered - 5) / 17)). A delivered count that already is 17k + 5 wastes no sampled frame, so every segment here is a legal length itself:
 *   there is no extra head or tail margin to add (the stage rules use fixed segment slots).
 * - The episode stage (deriveEpisodeSpec) accepts a segment sum of T or T + 1 frames and trims the last frame. The sum below is T or T + 1.
 * - Segment ids are S01.. in order; the first segment owns the unsuffixed slots (`video`, `first_frame`), later ones `video:S02` and so on.
 *
 * Pure: no I/O, no clock. 60 s, 90 s, 120 s and 180 s at 24 fps are open; any other pair throws unless a legal split exists.
 */
export const DRAMA_GRID_FPS = 24 as const;
export const DRAMA_GRID_SECONDS = [60, 90, 120, 180] as const;
export type DramaGridSeconds = (typeof DRAMA_GRID_SECONDS)[number];

/** Same grid as MV_H3_GRID (video/mv-direction.ts); repeated here because the SOP contract does not import the video contract. */
export const DRAMA_H3_GRID = { base: 5, step: 17, min_frames: 22, max_frames: 362 } as const;
/** Number of segments the plan fixes per episode length: 243x5+226 (60 s), 311x6+294 (90 s), 192x15 (120 s), 311x12+294x2 (180 s). Every length is a legal H3 length (17k+5) and
 * the sum is T or T+1, so the episode stage trims 0 or 1 frame. */
export const DRAMA_GRID_SEGMENT_COUNT: Readonly<Record<DramaGridSeconds, number>> = Object.freeze({ 60: 6, 90: 7, 120: 15, 180: 14 });
/** Short-shot pacing grid: 90 frames (3.75 s = 17*5+5) per segment across all open episode lengths (16/24/32/48 segments, 0 trim frames),
 * keeping every shot inside H3's <4 s physical stability window and letting cuts bypass complex pose/prop transitions. */
export type DramaShotPacing = "standard" | "short";
export const DRAMA_SHORT_GRID_SEGMENT_COUNT: Readonly<Record<DramaGridSeconds, number>> = Object.freeze({ 60: 16, 90: 24, 120: 32, 180: 48 });

export interface DramaSegmentGrid {
  segment_ids: string[];
  /** Delivered frames of each segment (the P1 duration_sec is frames / fps). */
  segment_frames: number[];
}

export function isDramaGridLength(frames: number): boolean {
  return Number.isInteger(frames) && frames >= DRAMA_H3_GRID.min_frames && frames <= DRAMA_H3_GRID.max_frames && (frames - DRAMA_H3_GRID.base) % DRAMA_H3_GRID.step === 0;
}

export function dramaSegmentId(index: number): string {
  if (!Number.isInteger(index) || index < 0 || index > 98) throw new RangeError(`segment index out of range: ${index}`);
  return `S${String(index + 1).padStart(2, "0")}`;
}

/** The output slots a per-segment stage (F1 or V1) owns for a grid: the first segment is unsuffixed, the others carry their id. */
export function dramaSegmentSlots(base: string, segmentIds: readonly string[]): string[] {
  return segmentIds.map((id, i) => (i === 0 ? base : `${base}:${id}`));
}

/**
 * Splits `seconds * fps` frames over the fixed number of segments so that every segment length is a legal H3 length and the sum is T or T + 1 (the last frame is trimmed
 * by the episode stage). Larger segments come first, the shorter remainder segment last. Throws RangeError when the episode length is not open or no legal split exists.
 */
export function solveSegmentGrid(seconds: DramaGridSeconds, fps: number = DRAMA_GRID_FPS, pacing: DramaShotPacing = "standard"): DramaSegmentGrid {
  const count = (pacing === "short" ? DRAMA_SHORT_GRID_SEGMENT_COUNT : DRAMA_GRID_SEGMENT_COUNT)[seconds];
  if (!count) throw new RangeError(`episode length ${String(seconds)} s is not open (60, 90, 120 or 180)`);
  if (!Number.isInteger(fps) || fps < 1 || fps > 120) throw new RangeError(`fps must be a positive integer: ${fps}`);
  const total = seconds * fps;
  // sum of (17 k_i + 5) over n segments equals target; target is T or T + 1.
  const target = [total, total + 1].find(t => (t - DRAMA_H3_GRID.base * count) % DRAMA_H3_GRID.step === 0 && t - DRAMA_H3_GRID.base * count >= 0);
  if (target === undefined) throw new RangeError(`no legal H3 split of ${total} frames into ${count} segments`);
  const units = (target - DRAMA_H3_GRID.base * count) / DRAMA_H3_GRID.step;
  const low = Math.floor(units / count), extra = units - low * count;
  // `extra` segments carry one more unit than the rest; they lead the list, the shorter ones close it.
  const chosen = Array.from({ length: count }, (_, i) => DRAMA_H3_GRID.step * (i < extra ? low + 1 : low) + DRAMA_H3_GRID.base);
  if (chosen.some(f => !isDramaGridLength(f)) || chosen.reduce((a, b) => a + b, 0) !== target || ![total, total + 1].includes(target)) throw new RangeError(`no legal H3 split of ${total} frames into ${count} segments`);
  return { segment_ids: chosen.map((_, i) => dramaSegmentId(i)), segment_frames: chosen };
}

/** Frames the episode stage trims from the last segment: 0 or 1. */
export function dramaGridTrimFrames(grid: DramaSegmentGrid, seconds: number, fps: number = DRAMA_GRID_FPS): number {
  return grid.segment_frames.reduce((a, b) => a + b, 0) - seconds * fps;
}
