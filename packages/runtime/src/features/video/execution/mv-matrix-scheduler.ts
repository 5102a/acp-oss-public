import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { AvsSafeId, PlatformError } from "@acp/contract";
import { assertSafeAvsWorkspaceRoot, resolveInsideAvsWorkspace } from "./avs-workspace.ts";

/** Hard concurrency caps mandated by W1-P2: global <= 2 slots, per-song <= 2 slots. */
export const MV_MATRIX_MAX_GLOBAL_CONCURRENCY = 2 as const;
export const MV_MATRIX_MAX_PER_SONG_CONCURRENCY = 2 as const;

export interface MvMatrixSchedulerSnapshot {
  maxGlobal: number;
  maxPerSong: number;
  activeGlobal: number;
  peakGlobal: number;
  activeBySong: Record<string, number>;
  peakBySong: Record<string, number>;
  totalScheduled: number;
  totalCompleted: number;
  queued: number;
}

interface PendingSlot {
  songId: string;
  taskLabel: string;
  resolve: () => void;
}

/**
 * Controlled FIFO concurrency scheduler for zero-paid MV matrix rendering.
 * Enforces hard upper bounds: global max 2 slots, per-song max <= 2 slots.
 */
export class MvMatrixScheduler {
  readonly maxGlobal: number;
  readonly maxPerSong: number;
  private activeGlobal = 0;
  private peakGlobal = 0;
  private readonly activeBySong = new Map<string, number>();
  private readonly peakBySong = new Map<string, number>();
  private readonly queue: PendingSlot[] = [];
  private totalScheduled = 0;
  private totalCompleted = 0;

  constructor(options: { maxGlobal?: number; maxPerSong?: number } = {}) {
    const maxGlobal = options.maxGlobal ?? MV_MATRIX_MAX_GLOBAL_CONCURRENCY;
    const maxPerSong = options.maxPerSong ?? MV_MATRIX_MAX_PER_SONG_CONCURRENCY;
    if (!Number.isInteger(maxGlobal) || maxGlobal < 1 || maxGlobal > MV_MATRIX_MAX_GLOBAL_CONCURRENCY) {
      throw new PlatformError(
        "VALIDATION_FAILED",
        `MV 矩阵全局并发上限必须在 1..${MV_MATRIX_MAX_GLOBAL_CONCURRENCY} 之间，收到 ${maxGlobal}`,
        "将全局最大并发槽位保持在 1 或 2。",
        422,
      );
    }
    if (!Number.isInteger(maxPerSong) || maxPerSong < 1 || maxPerSong > MV_MATRIX_MAX_PER_SONG_CONCURRENCY) {
      throw new PlatformError(
        "VALIDATION_FAILED",
        `MV 矩阵单曲并发上限必须在 1..${MV_MATRIX_MAX_PER_SONG_CONCURRENCY} 之间，收到 ${maxPerSong}`,
        "将单曲最大并发槽位保持在 1 或 2。",
        422,
      );
    }
    this.maxGlobal = maxGlobal;
    this.maxPerSong = Math.min(maxPerSong, maxGlobal);
  }

  private canStart(songId: string): boolean {
    if (this.activeGlobal >= this.maxGlobal) return false;
    const songActive = this.activeBySong.get(songId) ?? 0;
    return songActive < this.maxPerSong;
  }

  private acquireNow(songId: string): void {
    this.activeGlobal += 1;
    if (this.activeGlobal > this.peakGlobal) this.peakGlobal = this.activeGlobal;
    const nextSongActive = (this.activeBySong.get(songId) ?? 0) + 1;
    this.activeBySong.set(songId, nextSongActive);
    const prevPeak = this.peakBySong.get(songId) ?? 0;
    if (nextSongActive > prevPeak) this.peakBySong.set(songId, nextSongActive);
    this.totalScheduled += 1;
  }

  private acquire(songId: string, taskLabel: string): Promise<void> {
    if (this.canStart(songId)) {
      this.acquireNow(songId);
      return Promise.resolve();
    }
    return new Promise<void>(resolve => {
      this.queue.push({ songId, taskLabel, resolve });
    });
  }

  private release(songId: string): void {
    this.activeGlobal = Math.max(0, this.activeGlobal - 1);
    const current = (this.activeBySong.get(songId) ?? 1) - 1;
    if (current <= 0) this.activeBySong.delete(songId);
    else this.activeBySong.set(songId, current);
    this.totalCompleted += 1;
    this.drainQueue();
  }

  private drainQueue(): void {
    for (let i = 0; i < this.queue.length; ) {
      const candidate = this.queue[i]!;
      if (this.canStart(candidate.songId)) {
        this.queue.splice(i, 1);
        this.acquireNow(candidate.songId);
        candidate.resolve();
        continue;
      }
      i += 1;
    }
  }

  async schedule<T>(songId: string, taskLabel: string, work: () => Promise<T>): Promise<T> {
    if (!songId.trim()) {
      throw new PlatformError("VALIDATION_FAILED", "调度 MV 矩阵任务必须提供 songId", "传入有效的歌曲 ID。", 422);
    }
    await this.acquire(songId, taskLabel);
    try {
      return await work();
    } finally {
      this.release(songId);
    }
  }

  snapshot(): MvMatrixSchedulerSnapshot {
    return {
      maxGlobal: this.maxGlobal,
      maxPerSong: this.maxPerSong,
      activeGlobal: this.activeGlobal,
      peakGlobal: this.peakGlobal,
      activeBySong: Object.fromEntries(this.activeBySong.entries()),
      peakBySong: Object.fromEntries(this.peakBySong.entries()),
      totalScheduled: this.totalScheduled,
      totalCompleted: this.totalCompleted,
      queued: this.queue.length,
    };
  }
}

const SHARED_SCHEDULERS_BY_KEY = new Map<string, MvMatrixScheduler>();
const SHARED_SCHEDULERS_BY_DB = new WeakMap<DatabaseSync, MvMatrixScheduler>();

function resolveDbSchedulerKey(db: DatabaseSync): string | null {
  try {
    const rows = db.prepare("PRAGMA database_list").all() as Array<{ name?: string; file?: string }>;
    const main = rows.find(r => r.name === "main");
    const file = main?.file?.trim();
    if (!file) return null;
    if (existsSync(file)) {
      try {
        return `sqlite:${realpathSync(file)}`;
      } catch {
        return `sqlite:${resolve(file)}`;
      }
    }
    return `sqlite:${resolve(file)}`;
  } catch {
    return null;
  }
}

/**
 * Returns the process-shared `MvMatrixScheduler` for a SQLite database (keyed by canonical main
 * database path for file-backed DBs, or by `DatabaseSync` instance for `:memory:` DBs), or by an
 * explicit string key. Guarantees that multiple `MvMatrixService` instances sharing the same DB
 * strictly honor `globalMax <= 2 / perSongMax <= 2` across both `hybrid-render` and `mv-eval`.
 */
export function getSharedMvMatrixScheduler(
  target: DatabaseSync | string,
  options: { maxGlobal?: number; maxPerSong?: number } = {},
): MvMatrixScheduler {
  if (typeof target === "string") {
    const existing = SHARED_SCHEDULERS_BY_KEY.get(target);
    if (existing) return existing;
    const created = new MvMatrixScheduler(options);
    SHARED_SCHEDULERS_BY_KEY.set(target, created);
    return created;
  }
  const key = resolveDbSchedulerKey(target);
  if (key) {
    const existing = SHARED_SCHEDULERS_BY_KEY.get(key);
    if (existing) return existing;
    const created = new MvMatrixScheduler(options);
    SHARED_SCHEDULERS_BY_KEY.set(key, created);
    return created;
  }
  const existing = SHARED_SCHEDULERS_BY_DB.get(target);
  if (existing) return existing;
  const created = new MvMatrixScheduler(options);
  SHARED_SCHEDULERS_BY_DB.set(target, created);
  return created;
}

export interface VariantRevisionWorkspace {
  relDir: string;
  absDir: string;
  jobRelpath: string;
  receiptRelpath: string;
  finalOutputRelpath: string;
  cleanOutputRelpath: string;
  previewThumbnailRelpath: string;
  previewSheetRelpath: string;
}

/**
 * Resolves and prepares an isolated per-variant, per-revision directory inside the AVS workspace:
 * `batches/<batch_id>/variants/<variant_id>/rev-<n>/`.
 * All paths pass `assertSafeAvsWorkspaceRoot` and `resolveInsideAvsWorkspace` (blocking traversal and symlinks).
 */
export function prepareVariantRevisionWorkspace(input: {
  workspaceDir: string;
  batchId: string;
  variantId: string;
  revision: number;
}): VariantRevisionWorkspace {
  const workspaceReal = assertSafeAvsWorkspaceRoot(input.workspaceDir);
  const batchId = AvsSafeId.parse(input.batchId);
  const variantId = AvsSafeId.parse(input.variantId);
  if (!Number.isInteger(input.revision) || input.revision < 1 || input.revision > 3) {
    throw new PlatformError("VALIDATION_FAILED", `修订轮次必须在 1..3 之间，收到 ${input.revision}`, "遵守首轮+最多2轮修订上限。", 422);
  }
  const relDir = `batches/${batchId}/variants/${variantId}/rev-${input.revision}`;
  const absDir = resolveInsideAvsWorkspace(workspaceReal, relDir);
  mkdirSync(absDir, { recursive: true });
  // Re-verify post-mkdir to guard against symlinked intermediate components.
  const verifiedAbs = resolveInsideAvsWorkspace(workspaceReal, relDir);
  return {
    relDir,
    absDir: verifiedAbs,
    jobRelpath: `${relDir}/job.json`,
    receiptRelpath: `${relDir}/receipt.json`,
    finalOutputRelpath: `${relDir}/final.mp4`,
    cleanOutputRelpath: `${relDir}/clean.mp4`,
    previewThumbnailRelpath: `${relDir}/thumb.png`,
    previewSheetRelpath: `${relDir}/sheet.png`,
  };
}
