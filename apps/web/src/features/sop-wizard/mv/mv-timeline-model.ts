/**
 * Geometry of the music timeline (mockup 13): where each shot block, each vocal / instrumental band and each time tick sits, as percentages of the window. Pure; MvTimeline.tsx
 * and the read-only window band call it, tests/web-sop-wizard-mv-timeline.test.ts covers it. Times are song frames at 24 fps (MV_FPS), the window is absolute song time.
 */
import { MV_FPS, type MvFrameRange, type MvStoryboardShot, type MvStoryboardView } from "@acp/contract/video";
import { formatClock } from "../../mv/mv-model.ts";

export const FRAMES_PER_SECOND = MV_FPS;

export interface TimelineWindow { start: number; end: number; total: number }
export interface TimelineBlock { id: string; start: number; end: number; left: number; width: number }
export interface TimelineBand { kind: "vocal" | "gap"; start: number; end: number; left: number; width: number }
export interface TimelineTick { frame: number; left: number; label: string }
export const frameTime = (frame: number): string => {
  const ms = Math.round(frame / MV_FPS * 1000), seconds = Math.floor(ms / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}.${String(ms % 1000).padStart(3, "0")}`;
};
export function windowSegments(storyboard: Pick<MvStoryboardView, "window" | "shots" | "vocal_segments" | "lyric_cues">): Array<Omit<TimelineBand, "kind"> & { kind: "vocal" | "gap" | "unknown"; lyrics: string[] }> {
  const window = timelineWindow(storyboard);
  if (!window) return [];
  const bands = timelineBands(storyboard.vocal_segments, window);
  const cues = storyboard.lyric_cues ?? [];
  const edges = [...new Set([window.start, window.end, ...bands.flatMap(band => [band.start, band.end]), ...cues.flatMap(cue => [Math.max(window.start, cue.start_frame), Math.min(window.end, cue.end_frame)])])].filter(frame => frame >= window.start && frame <= window.end).sort((a, b) => a - b);
  return edges.slice(0, -1).map((start, index) => {
    const end = edges[index + 1]!, band = bands.find(item => item.start <= start && item.end >= end);
    return { kind: band?.kind ?? "unknown", start, end, left: percent(start - window.start, window), width: percent(end - start, window), lyrics: band?.kind === "gap" ? [] : cues.filter(cue => cue.start_frame < end && cue.end_frame > start).map(cue => cue.text) };
  });
}

/** The window the timeline covers: the storyboard's window when it has one, else the span of its shots. Null for no shots and no window. */
export function timelineWindow(storyboard: Pick<MvStoryboardView, "window" | "shots">): TimelineWindow | null {
  if (storyboard.window && storyboard.window.end_frame > storyboard.window.start_frame) {
    const { start_frame: start, end_frame: end } = storyboard.window;
    return { start, end, total: end - start };
  }
  if (!storyboard.shots.length) return null;
  const start = Math.min(...storyboard.shots.map(shot => shot.start_frame)), end = Math.max(...storyboard.shots.map(shot => shot.end_frame));
  return end > start ? { start, end, total: end - start } : null;
}
const percent = (frames: number, window: TimelineWindow): number => Math.max(0, Math.min(100, frames / window.total * 100));

/** One block per shot, positioned inside the window (a shot that sticks out is clipped to it). */
export function timelineBlocks(shots: ReadonlyArray<Pick<MvStoryboardShot, "id" | "start_frame" | "end_frame">>, window: TimelineWindow): TimelineBlock[] {
  return shots.map(shot => {
    const start = Math.max(window.start, shot.start_frame), end = Math.min(window.end, shot.end_frame);
    const left = percent(start - window.start, window), width = percent(Math.max(0, end - start), window);
    return { id: shot.id, start, end, left, width: Math.min(width, 100 - left) };
  });
}

/**
 * The vocal and instrumental bands across the window. `vocal` null/undefined = the Runtime has no vocal segments: no bands (the page says so instead of guessing);
 * an empty list = nobody sings in the window, one gap band.
 */
export function timelineBands(vocal: ReadonlyArray<MvFrameRange> | null | undefined, window: TimelineWindow): TimelineBand[] {
  if (!vocal) return [];
  const clipped = vocal.map(range => ({ start: Math.max(window.start, range.start_frame), end: Math.min(window.end, range.end_frame) }))
    .filter(range => range.end > range.start).sort((a, b) => a.start - b.start);
  const merged: Array<{ start: number; end: number }> = [];
  for (const range of clipped) {
    const last = merged[merged.length - 1];
    if (last && range.start <= last.end) last.end = Math.max(last.end, range.end); else merged.push({ ...range });
  }
  const bands: TimelineBand[] = [];
  let cursor = window.start;
  const push = (kind: TimelineBand["kind"], start: number, end: number): void => { if (end > start) bands.push({ kind, start, end, left: percent(start - window.start, window), width: percent(end - start, window) }); };
  for (const range of merged) { push("gap", cursor, range.start); push("vocal", range.start, range.end); cursor = range.end; }
  push("gap", cursor, window.end);
  return bands;
}

/** Axis ticks: about `count` evenly spaced labels, whole seconds, in absolute song time (「1:02」), never more than one per second. */
export function timelineTicks(window: TimelineWindow, count = 8): TimelineTick[] {
  const seconds = window.total / FRAMES_PER_SECOND;
  if (seconds <= 0) return [];
  const step = Math.max(1, Math.round(seconds / Math.max(1, count - 1)));
  const first = Math.ceil(window.start / FRAMES_PER_SECOND);
  const ticks: TimelineTick[] = [];
  for (let second = first; second * FRAMES_PER_SECOND <= window.end; second += step) {
    const frame = second * FRAMES_PER_SECOND;
    ticks.push({ frame, left: percent(frame - window.start, window), label: formatClock(second) });
  }
  return ticks;
}
/** The lyric line a shot shows on the lyric row: its lines joined, else 「（间奏）」 when no vocal overlaps it, else nothing. */
export function shotLyricText(shot: Pick<MvStoryboardShot, "lyrics">, hasVocal: boolean): string {
  const text = shot.lyrics.map(line => line.trim()).filter(Boolean).join(" ");
  return text || (hasVocal ? "" : "（间奏）");
}
/** Counts for the 「对口型与费用」 card: lip-sync shots on the toggles in effect and the mix of shot kinds. */
export function lipSummary(shots: ReadonlyArray<Pick<MvStoryboardShot, "id" | "picture" | "performance">>, toggles: Record<string, boolean>, warnShots: ReadonlySet<string>): {
  total: number; on: number; warned: number; off: number; dots: Array<{ id: string; state: "on" | "warn" | "off" }>;
} {
  const dots = shots.map(shot => ({ id: shot.id, state: !toggles[shot.id] ? "off" as const : warnShots.has(shot.id) ? "warn" as const : "on" as const }));
  return { total: shots.length, on: dots.filter(dot => dot.state === "on").length, warned: dots.filter(dot => dot.state === "warn").length, off: dots.filter(dot => dot.state === "off").length, dots };
}
