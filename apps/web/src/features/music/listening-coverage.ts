/**
 * Playback coverage for the human listening step. The player records the
 * intervals that actually played (from play/timeupdate/seeking/pause/ended
 * events); seeks and paused time never count as heard. Merged windows become
 * the `heard` evidence posted with the user's acceptance.
 */
import type { PipelineHeard, PipelineListenWindow } from "./music-pipeline-client.ts";

export type ListenWindow = PipelineListenWindow;

/** Contract limit for `heard.windows`. */
export const MAX_HEARD_WINDOWS = 500;
/** Largest forward step between two playback ticks still treated as continuous playback. */
export const CONTINUITY_STEP_SEC = 3;
/** Float jitter tolerated when joining touching windows. */
const JOIN_EPSILON_SEC = 0.05;

/** Sort, clip to [0, duration] and merge overlapping or touching windows. Invalid windows are dropped. */
export function mergeListenWindows(windows: ReadonlyArray<readonly [number, number]>, durationSec?: number | null): ListenWindow[] {
  const limit = typeof durationSec === "number" && durationSec > 0 ? durationSec : Number.POSITIVE_INFINITY;
  const clean: ListenWindow[] = [];
  for (const window of windows) {
    if (!Array.isArray(window) || window.length !== 2) continue;
    const [rawStart, rawEnd] = window;
    if (!Number.isFinite(rawStart) || !Number.isFinite(rawEnd)) continue;
    const start = Math.max(0, rawStart), end = Math.min(limit, rawEnd);
    if (end > start) clean.push([start, end]);
  }
  clean.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: ListenWindow[] = [];
  for (const [start, end] of clean) {
    const last = merged[merged.length - 1];
    if (last && start <= last[1] + JOIN_EPSILON_SEC) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  return merged;
}

export function listenedSeconds(windows: ReadonlyArray<readonly [number, number]>, durationSec?: number | null): number {
  return mergeListenWindows(windows, durationSec).reduce((sum, [start, end]) => sum + (end - start), 0);
}

/** Heard fraction of the song in [0, 1]; 0 when the duration is unknown. */
export function coverageRatio(windows: ReadonlyArray<readonly [number, number]>, durationSec: number | null | undefined): number {
  if (!(typeof durationSec === "number" && durationSec > 0)) return 0;
  return Math.min(1, Math.max(0, listenedSeconds(windows, durationSec) / durationSec));
}

/** Whole percent shown to the user, rounded down so 100% means really complete. */
export function coveragePercent(ratio: number): number {
  if (!Number.isFinite(ratio) || ratio <= 0) return 0;
  return Math.min(100, Math.floor(ratio * 100 + 1e-9));
}

const roundMs = (value: number) => Math.round(value * 1000) / 1000;

/**
 * Build the `heard` payload. Windows are rounded to milliseconds; if more than
 * the contract limit remain, the shortest are dropped (under-reporting, never
 * claiming unheard gaps). The ratio is computed from the windows actually sent.
 */
export function buildHeard(windows: ReadonlyArray<readonly [number, number]>, durationSec: number): PipelineHeard {
  if (!(Number.isFinite(durationSec) && durationSec > 0)) throw new Error("音频时长未知，请先加载并播放音频");
  let merged = mergeListenWindows(windows, durationSec)
    .map(([start, end]) => [roundMs(start), Math.min(roundMs(end), durationSec)] as ListenWindow)
    .filter(([start, end]) => end > start);
  if (merged.length > MAX_HEARD_WINDOWS) {
    merged = [...merged].sort((a, b) => (b[1] - b[0]) - (a[1] - a[0])).slice(0, MAX_HEARD_WINDOWS).sort((a, b) => a[0] - b[0]);
  }
  const heardSeconds = merged.reduce((sum, [start, end]) => sum + (end - start), 0);
  const ratio = Math.min(1, Math.max(0, Math.floor((heardSeconds / durationSec) * 10000) / 10000));
  return { duration_sec: durationSec, windows: merged, coverage_ratio: ratio };
}

/**
 * Event-driven tracker. Feed it the media element's events; `windows()` returns
 * the merged heard intervals including the segment currently playing.
 */
export class ListeningTracker {
  private closed: ListenWindow[] = [];
  private openStart: number | null = null;
  private lastTime = 0;

  /** `play` / `playing`: playback (re)starts at `time`. */
  play(time: number): void {
    if (!Number.isFinite(time)) return;
    if (this.openStart === null) { this.openStart = time; this.lastTime = time; }
  }

  /** `timeupdate`: only ticks while actually playing extend the open segment. */
  timeUpdate(time: number, playing: boolean): void {
    if (!playing || !Number.isFinite(time)) return;
    if (this.openStart === null) { this.openStart = time; this.lastTime = time; return; }
    if (time >= this.lastTime && time - this.lastTime <= CONTINUITY_STEP_SEC) { this.lastTime = time; return; }
    // Jump without a seeking event (or backwards): keep what was heard, restart here.
    this.close();
    this.openStart = time; this.lastTime = time;
  }

  /** `seeking`: the jump itself is never heard. */
  seeking(): void { this.close(); }

  /** `seeked`: if still playing, continue counting from the new position. */
  seeked(time: number, playing: boolean): void {
    if (playing) this.play(time);
  }

  /** `pause` / `ended`: count up to the final position, then stop. */
  stop(time: number): void {
    if (this.openStart !== null && Number.isFinite(time) && time >= this.lastTime && time - this.lastTime <= CONTINUITY_STEP_SEC) this.lastTime = time;
    this.close();
  }

  windows(durationSec?: number | null): ListenWindow[] {
    const open: ListenWindow[] = this.openStart !== null && this.lastTime > this.openStart ? [[this.openStart, this.lastTime]] : [];
    return mergeListenWindows([...this.closed, ...open], durationSec);
  }

  reset(): void { this.closed = []; this.openStart = null; this.lastTime = 0; }

  private close(): void {
    if (this.openStart !== null && this.lastTime > this.openStart) {
      this.closed = mergeListenWindows([...this.closed, [this.openStart, this.lastTime]]);
    }
    this.openStart = null;
  }
}

/** m:ss for timestamps in the listening notes. */
export function formatClock(seconds: number | null | undefined): string {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0) return "--:--";
  const whole = Math.floor(seconds);
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}
