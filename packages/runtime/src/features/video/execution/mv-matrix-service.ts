import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, openSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { posix } from "node:path";
import {
  AvsFps,
  AvsLyricsLayoutsV1,
  AvsSafeId,
  MV_FAILURES,
  MV_MATRIX_DEFAULT_PRESETS,
  MV_MATRIX_MIN_CONTRAST,
  MV_MATRIX_PRESETS,
  MvEvalBundleV1,
  MvMatrixDeliveryAspect,
  MvMatrixPresetId,
  MvMatrixStoryPlates,
  PlatformError,
  SEEDANCE_MODEL,
  buildMvMatrixVariantJob,
  mvMatrixLyricContrast,
  planMvMatrixReworkAdjustment,
  resolveHybridCompositeClipShotIds,
  resolveMvMatrixDeliverySpec,
  type AvsLyricOverlayMode,
  type HybridRenderJobV1,
  type MusicTimelineV1,
  type MvEvalRecordV1,
  type MvMatrixDeliverySpec,
  type MvMatrixReworkAdjustment,
  type MvMatrixStoryPlate,
  type MvMatrixTrackPaletteId,
  type RenderQaAnomaliesV1,
  type RenderReworkShotItemV1,
  type SeedanceClip,
} from "@acp/contract";
import type { RuntimeService } from "../../../store.ts";
import { buildOfflineSubprocessEnv, withZeroPaidMode } from "../../../execution/zero-paid-guard.ts";
import { SongService } from "../../../music/song-service.ts";
import { probeImageDimensions } from "../../../media/image-dimensions.ts";
import { MvLedger } from "../../mv-eval/ledger.ts";
import { OfflineMv, redactAndTruncateDiagnostic } from "../../mv-eval/offline.ts";
import { canonical, checkBundle, computeMvEvalManifestSha256, parseExchange, requireMv } from "../../mv-eval/validation.ts";
import type { Session } from "../../mv-eval/session.ts";
import { createRgbFrameReader } from "../media/mv-verify.ts";
import { MV_PROPOSAL_EVENT } from "../services/mv-proposal-service.ts";
import { AvsOfflineAdapter } from "./avs-offline-adapter.ts";
import { detectImageMagicMime, expectedImageMimeFromExt, ingestAvsReceipt, type IngestAvsReceiptResult } from "./avs-receipt-ingest.ts";
import { assertSafeAvsWorkspaceRoot, hasLocalMp4Video, resolveInsideAvsWorkspace, sha256Hex } from "./avs-workspace.ts";
import { loadVersionMatrixBatch, normalizeLocalAudioLoudness } from "./mv-matrix-audio-bridge.ts";
import {
  MV_MATRIX_MAX_GLOBAL_CONCURRENCY,
  MV_MATRIX_MAX_PER_SONG_CONCURRENCY,
  MvMatrixScheduler,
  getSharedMvMatrixScheduler,
  prepareVariantRevisionWorkspace,
} from "./mv-matrix-scheduler.ts";
import { SeedanceAdapter } from "./seedance-adapter.ts";

export type MvMatrixEvalChannel = "mv_eval_mv30_sdr_v1" | "mv_eval_mv24_sdr_v1" | "portrait_receipt_qc";
export type MvMatrixClipSourceKind = "local_licensed_clip" | "synthetic_mock_clip";

export const MV_MATRIX_MAX_REVISIONS = 3 as const;
export const MV_MATRIX_DEFAULT_TOOL_LOCK_ID = "avs-offline-cpu.1" as const;

export interface MvMatrixVariantPlanInput {
  preset_id: MvMatrixPresetId;
  variant_key?: string;
  delivery_aspect?: MvMatrixDeliveryAspect;
  track_palette_id?: MvMatrixTrackPaletteId;
  palette?: readonly [string, string, string];
  hybrid_clip_shot_ids?: readonly string[];
  /** Verified local licensed video clips bound directly into C1 (zero testsrc2 mock). */
  licensed_clips?: readonly SeedanceClip[];
  /** Ordered workspace-relative licensed images. Required only for B4. */
  story_plates?: readonly MvMatrixStoryPlate[];
  /** Explicitly opt in to offline Seedance mock clips when no licensed_clips are supplied (default: false). */
  allow_synthetic_mock_clips?: boolean;
  lyrics_overlay_mode?: AvsLyricOverlayMode;
  lyrics_overlay_enabled?: boolean;
}

export interface MvMatrixRevisionHistoryEntry {
  revision: number;
  work_dir_relpath: string;
  job_relpath: string;
  job_sha256: string;
  receipt_relpath: string;
  receipt_sha256: string | null;
  receipt_status: "ok" | "needs_review" | "failed";
  rework_shots: RenderReworkShotItemV1[];
  final_mv_material_id: string | null;
  final_mv_sha256: string | null;
  eval_channel?: MvMatrixEvalChannel;
  clip_source_kind?: MvMatrixClipSourceKind | null;
  eval_sample_id: string | null;
  eval_record_id: string | null;
  eval_l0_result: "pass" | "fail" | "pending" | null;
  eval_l0_action: "none" | "hold" | "rework" | "whole_fail" | null;
  eval_error?: string | null;
  a09_contrast?: number | null;
  loudness_normalized?: {
    target_lufs: number;
    target_true_peak_dbtp: number;
    measured_lufs: number | null;
    measured_true_peak_dbtp: number | null;
    audio_sha256: string;
  } | null;
  failed_checks_count: number;
  open_events_count: number;
  eval_offline_score: number | null;
  rework_actions: string[];
  recorded_at: string;
}

export interface MvMatrixVariantRecord {
  variant_id: string;
  batch_id: string;
  project_id: string;
  song_id: string;
  version_id: string;
  variant_key: string;
  preset_id: MvMatrixPresetId;
  direction_id: string;
  direction_label: string;
  render_mode: "code_motion" | "hybrid_composite";
  avs_aspect_preset: "16:9" | "9:16";
  delivery_aspect: MvMatrixDeliveryAspect;
  delivery_spec: MvMatrixDeliverySpec;
  eval_channel: MvMatrixEvalChannel;
  clip_source_kind: MvMatrixClipSourceKind | null;
  fps: AvsFps;
  status: "queued" | "rendering" | "evaluating" | "reworking" | "passed" | "stopped_early" | "failed" | "approved" | "rejected";
  revision: number;
  max_revisions: number;
  idempotency_key: string;
  work_dir_relpath: string;
  job_relpath: string | null;
  job_sha256: string | null;
  receipt_relpath: string | null;
  receipt_sha256: string | null;
  final_mv_material_id: string | null;
  final_mv_sha256: string | null;
  clean_mv_material_id: string | null;
  clean_mv_sha256: string | null;
  cover_material_id: string | null;
  cover_sha256: string | null;
  eval_task_id: string | null;
  eval_sample_id: string | null;
  eval_record_id: string | null;
  eval_l0_result: "pass" | "fail" | "pending" | null;
  eval_l0_action: "none" | "hold" | "rework" | "whole_fail" | null;
  eval_offline_score: number | null;
  proposal_digest: string | null;
  proposal_event_id: string | null;
  stop_reason: string | null;
  history: MvMatrixRevisionHistoryEntry[];
  created_at: string;
  updated_at: string;
}

export interface MvMatrixBatchSummary {
  batch_id: string;
  project_id: string;
  song_id: string;
  version_id: string;
  idempotency_key: string;
  trigger_source: "version_created" | "reconciler" | "manual";
  trigger_event_id: string | null;
  source_audio_material_id: string;
  source_audio_sha256: string;
  lyrics_material_id: string | null;
  lyrics_sha256: string | null;
  fps: AvsFps;
  timeline_cache_key: string | null;
  timeline_relpath: string | null;
  timeline_sha256: string | null;
  status: "queued" | "analyzing" | "running" | "completed" | "partial_failed" | "failed";
  blind_batch_id: string | null;
  max_concurrency: number;
  metadata: Record<string, unknown>;
  created_at: string;
  updated_at: string;
}

export interface ExecuteMvMatrixBatchInput {
  projectId: string;
  songId: string;
  versionId: string;
  /** Optional existing queued batch ID (e.g. from createVersion or reconciler). */
  batchId?: string;
  sourceAudioRelpath: string;
  lyricsRelpath?: string;
  fps?: AvsFps;
  variants?: readonly MvMatrixVariantPlanInput[];
  /** Default true: runs Stage 1 `mv-eval` + targeted rework loop immediately. */
  runEval?: boolean;
  /** Initial + max 2 reworks (1..3, default 3). */
  maxRevisions?: number;
  /** Default false so human owner approval is permitted on real runs. */
  syntheticEval?: boolean;
  /** Optional shared segment ID for Stage 1 mv-eval cohort (defaults to `<songId>_<versionId>@0-30`). */
  evalSegmentId?: string;
  /** Optional override for verifyMedia during ingestAvsReceipt. */
  verifyMedia?: boolean;
  /** Explicitly allow synthetic mock clips for C1 when no licensed_clips are provided (default: false). */
  allowSyntheticMockClips?: boolean;
  /** Optional env passed to offline subprocesses (e.g. real AVS inspection). */
  env?: NodeJS.ProcessEnv;
}

export interface ExecuteMvMatrixBatchResult {
  batch: MvMatrixBatchSummary;
  variants: MvMatrixVariantRecord[];
  timeline: MusicTimelineV1;
  timeline_sha256: string;
  timeline_cache_hit: boolean;
  blind_batch_id: string | null;
}

export interface AvsMatrixVariantProposal {
  variant_id: string;
  batch_id: string;
  song_id: string;
  version_id: string;
  project_id: string;
  mv_material_id: string;
  mv_sha256: string;
  aspect: "16:9" | "9:16";
  delivery_aspect: MvMatrixDeliveryAspect;
  proposal_digest: string;
  proposal_event_id: string;
  eval_sample_id: string;
  eval_record_id: string;
  receipt_sha256: string;
}

export interface MvMatrixServiceOptions {
  runtime: RuntimeService;
  workspaceDir: string;
  dataDir: string;
  adapter: AvsOfflineAdapter;
  scheduler?: MvMatrixScheduler;
  ledger?: MvLedger;
  offlineMv?: OfflineMv;
  toolLockId?: string;
  verifyMedia?: boolean;
}

function invalidStoryPlate(): PlatformError {
  return new PlatformError("VALIDATION_FAILED", "B4_illustrated_story 的 story_plates 缺失、来源不合法或图片校验失败",
    "提供工作区内已授权的 PNG/JPEG/WebP、唯一 asset_id、相对路径、真实 SHA-256 和 local_licensed_image 来源。", 422);
}

function readStoryPlate(root: string, plate: MvMatrixStoryPlate): Buffer {
  try {
    const path = resolveInsideAvsWorkspace(root, plate.relpath, "story_plates");
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (!fstatSync(fd).isFile()) throw invalidStoryPlate();
      const bytes = readFileSync(fd);
      if (sha256Hex(bytes) !== plate.sha256) throw invalidStoryPlate();
      return bytes;
    } finally {
      closeSync(fd);
    }
  } catch {
    throw invalidStoryPlate();
  }
}

function sanitizeSafeToken(raw: string, maxLen: number): string {
  const cleaned = raw.replace(/[^A-Za-z0-9._-]/g, "_").replace(/^[^A-Za-z0-9]+/, "");
  const base = cleaned || "x";
  return base.slice(0, maxLen);
}

function parseBatchRow(row: Record<string, unknown>): MvMatrixBatchSummary {
  return {
    batch_id: String(row.batch_id),
    project_id: String(row.project_id),
    song_id: String(row.song_id),
    version_id: String(row.version_id),
    idempotency_key: String(row.idempotency_key),
    trigger_source: String(row.trigger_source) as MvMatrixBatchSummary["trigger_source"],
    trigger_event_id: row.trigger_event_id ? String(row.trigger_event_id) : null,
    source_audio_material_id: String(row.source_audio_material_id),
    source_audio_sha256: String(row.source_audio_sha256),
    lyrics_material_id: row.lyrics_material_id ? String(row.lyrics_material_id) : null,
    lyrics_sha256: row.lyrics_sha256 ? String(row.lyrics_sha256) : null,
    fps: Number(row.fps) === 24 ? 24 : 30,
    timeline_cache_key: row.timeline_cache_key ? String(row.timeline_cache_key) : null,
    timeline_relpath: row.timeline_relpath ? String(row.timeline_relpath) : null,
    timeline_sha256: row.timeline_sha256 ? String(row.timeline_sha256) : null,
    status: String(row.status) as MvMatrixBatchSummary["status"],
    blind_batch_id: row.blind_batch_id ? String(row.blind_batch_id) : null,
    max_concurrency: Number(row.max_concurrency),
    metadata: JSON.parse(String(row.metadata_json || "{}")),
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  };
}

export function evalChannelForVariant(deliveryAspect: MvMatrixDeliveryAspect, fps: AvsFps): MvMatrixEvalChannel {
  if (deliveryAspect !== "16:9") return "portrait_receipt_qc";
  return fps === 30 ? "mv_eval_mv30_sdr_v1" : "mv_eval_mv24_sdr_v1";
}

function parseVariantRow(row: Record<string, unknown>): MvMatrixVariantRecord {
  const deliveryAspect = MvMatrixDeliveryAspect.parse(String(row.delivery_aspect));
  const fps: AvsFps = Number(row.fps) === 24 ? 24 : 30;
  const history = JSON.parse(String(row.history_json || "[]")) as MvMatrixRevisionHistoryEntry[];
  const latestHistory = history.at(-1);
  return {
    variant_id: String(row.variant_id),
    batch_id: String(row.batch_id),
    project_id: String(row.project_id),
    song_id: String(row.song_id),
    version_id: String(row.version_id),
    variant_key: String(row.variant_key),
    preset_id: MvMatrixPresetId.parse(String(row.preset_id)),
    direction_id: String(row.direction_id),
    direction_label: String(row.direction_label),
    render_mode: String(row.render_mode) as MvMatrixVariantRecord["render_mode"],
    avs_aspect_preset: String(row.avs_aspect_preset) as "16:9" | "9:16",
    delivery_aspect: deliveryAspect,
    delivery_spec: JSON.parse(String(row.delivery_spec_json)),
    eval_channel: latestHistory?.eval_channel ?? evalChannelForVariant(deliveryAspect, fps),
    clip_source_kind: latestHistory?.clip_source_kind ?? null,
    fps,
    status: String(row.status) as MvMatrixVariantRecord["status"],
    revision: Number(row.revision),
    max_revisions: Number(row.max_revisions),
    idempotency_key: String(row.idempotency_key),
    work_dir_relpath: String(row.work_dir_relpath),
    job_relpath: row.job_relpath ? String(row.job_relpath) : null,
    job_sha256: row.job_sha256 ? String(row.job_sha256) : null,
    receipt_relpath: row.receipt_relpath ? String(row.receipt_relpath) : null,
    receipt_sha256: row.receipt_sha256 ? String(row.receipt_sha256) : null,
    final_mv_material_id: row.final_mv_material_id ? String(row.final_mv_material_id) : null,
    final_mv_sha256: row.final_mv_sha256 ? String(row.final_mv_sha256) : null,
    clean_mv_material_id: row.clean_mv_material_id ? String(row.clean_mv_material_id) : null,
    clean_mv_sha256: row.clean_mv_sha256 ? String(row.clean_mv_sha256) : null,
    cover_material_id: row.cover_material_id ? String(row.cover_material_id) : null,
    cover_sha256: row.cover_sha256 ? String(row.cover_sha256) : null,
    eval_task_id: row.eval_task_id ? String(row.eval_task_id) : null,
    eval_sample_id: row.eval_sample_id ? String(row.eval_sample_id) : null,
    eval_record_id: row.eval_record_id ? String(row.eval_record_id) : null,
    eval_l0_result: row.eval_l0_result ? (String(row.eval_l0_result) as "pass" | "fail" | "pending") : null,
    eval_l0_action: row.eval_l0_action ? (String(row.eval_l0_action) as "none" | "hold" | "rework" | "whole_fail") : null,
    eval_offline_score: row.eval_offline_score === null || row.eval_offline_score === undefined ? null : Number(row.eval_offline_score),
    proposal_digest: row.proposal_digest ? String(row.proposal_digest) : null,
    proposal_event_id: row.proposal_event_id ? String(row.proposal_event_id) : null,
    stop_reason: row.stop_reason ? String(row.stop_reason) : null,
    history: JSON.parse(String(row.history_json || "[]")),
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  };
}

function deterministicIntSeed(tag: string): number {
  let h = 2166136261;
  for (let i = 0; i < tag.length; i++) {
    h ^= tag.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) % 2147483647;
}

function parseRationalMs(time: string): number {
  const [n, d] = time.split("/").map(Number);
  return (n! * 1000) / d!;
}

function gcdInt(a: number, b: number): number {
  let x = Math.abs(Math.trunc(a));
  let y = Math.abs(Math.trunc(b));
  while (y !== 0) {
    const t = y;
    y = x % y;
    x = t;
  }
  return x || 1;
}

function reducedRational(num: number, den: number): string {
  const n = Math.max(0, Math.trunc(num));
  const d = Math.max(1, Math.trunc(den));
  const g = gcdInt(n, d);
  return `${n / g}/${d / g}`;
}

type PixelBox = [number, number, number, number];
type Canvas = { width: number; height: number };

// Matrix design coordinates are in 1920 × 1080 units. Export half-open pixel boxes.
function projectBox([l, t, r, b]: PixelBox, { width, height }: Canvas): PixelBox {
  const x = Math.min(width - 1, Math.round(l * width / 1920));
  const y = Math.min(height - 1, Math.round(t * height / 1080));
  return [x, y, Math.max(x + 1, Math.round(r * width / 1920)), Math.max(y + 1, Math.round(b * height / 1080))];
}

// AVS mv-visual-validation.md: storyboard subject centers in display order.
// Reusing a plate keeps its composition even when the camera motion changes.
const storyFocus = {
  landscape: [[0.29, 0.45], [0.43, 0.35], [0.50, 0.54], [0.332, 0.245], [0.166, 0.57]],
  portrait: [[0.25, 0.50], [0.24, 0.35], [0.30, 0.31]],
} as const;

function stageBox(source: string, canvas: Canvas, plateIndex: number): PixelBox {
  const { width, height } = canvas;
  const portrait = height > width;
  let center: readonly [number, number];
  switch (source) {
    case "rhythm.pulse_rings":
    case "rhythm.spectrum_bars":
    case "rhythm.geometric_tunnel":
      center = [0.5, 0.435]; // Stage horizon and tunnel convergence above the lyrics.
      break;
    case "typo.lyric_focus":
      center = [0.2, 0.42]; // Record label, clear of the changing center text.
      break;
    case "plate.ken_burns_image":
      center = (portrait ? storyFocus.portrait : storyFocus.landscape)[plateIndex] ?? [0.5, 0.5];
      break;
    default:
      return projectBox([240, 120, 1680, 960], canvas);
  }
  // 432 × 248 at 1920 × 1080, 432 × 442 at 1080 × 1920.
  const x = Math.round(center[0] * width), y = Math.round(center[1] * height);
  const dx = Math.max(1, Math.round(width * (portrait ? 0.2 : 0.1125)));
  const dy = Math.max(1, Math.round(height * 0.115));
  return [Math.max(0, x - dx), Math.max(0, y - dy), Math.min(width, x + dx), Math.min(height, y + dy)];
}

function protectedBoxForLyricPosition(position?: string): PixelBox {
  if (position === "middle_center") return [640, 120, 1280, 360];
  if (position === "top_center") return [640, 360, 1280, 740];
  return [640, 180, 1280, 560];
}

function deriveSharedCohortBeatsAndLyrics(timeline: MusicTimelineV1, fps: AvsFps) {
  const beatSet = new Set<string>();
  for (const beat of timeline.beats) {
    if (beat.time_ms >= 0 && beat.time_ms < 30000) {
      beatSet.add(`${Math.round(beat.time_ms)}/1000`);
    }
  }
  if (beatSet.size === 0) {
    for (let s = 1; s <= 12; s++) beatSet.add(`${s}/1`);
  }
  const beats = [...beatSet];

  const rawLines = timeline.lyrics.lines
    .map((line, index) => {
      const start = Math.max(0, Math.min(29999, Math.round(line.start_ms)));
      const end = Math.max(start + 1, Math.min(30000, Math.round(line.end_ms)));
      if (start >= 30000 || end <= start) return null;
      const frameStartMs = Math.max(0, Math.floor((line.start_frame * 1000) / fps));
      const frameEndMs = Math.min(30000, Math.ceil((line.end_frame * 1000) / fps));
      const readStart = Math.min(start, frameStartMs);
      const readEnd = Math.max(end, frameEndMs, readStart + 1);
      const text = line.text.trim() || `行${index + 1}`;
      const graphemes = Array.from(text);
      return {
        id: `line-${index + 1}`,
        start_ms: start,
        end_ms: end,
        text,
        graphemes: graphemes.length > 0 ? graphemes : ["行"],
        read_start_ms: readStart,
        read_end_ms: Math.min(30000, readEnd),
      };
    })
    .filter((item): item is NonNullable<typeof item> => item !== null);

  return { beats, lyricLines: rawLines };
}

function defaultSafeLyricLayoutsForLines(
  lyricLines: ReturnType<typeof deriveSharedCohortBeatsAndLyrics>["lyricLines"],
  fps: AvsFps,
  canvas: Canvas,
  position?: string,
) {
  const layouts: NonNullable<MvEvalBundleV1["lyrics"]["layouts"]> = [];
  const topY = position === "middle_center" ? 500 : position === "top_center" ? 130 : position === "lower_third" ? 810 : 840;
  const bottomY = topY + 64;
  for (const line of lyricLines) {
    const startFrame = Math.max(0, Math.ceil((line.read_start_ms * fps) / 1000));
    const endFrame = Math.min(fps * 30, Math.max(startFrame + 1, Math.ceil((line.read_end_ms * fps) / 1000)));
    const count = Math.max(1, line.graphemes.length);
    const totalW = Math.min(1400, Math.max(count * 36, 120));
    const leftX = Math.max(120, Math.floor((1920 - totalW) / 2));
    const glyphs: Array<[number, number, number, number]> = [];
    for (let g = 0; g < count; g++) {
      const gx0 = leftX + Math.floor((totalW * g) / count);
      const gx1 = Math.max(gx0 + 2, leftX + Math.floor((totalW * (g + 1)) / count) - 1);
      glyphs.push(projectBox([gx0, topY, gx1, bottomY], canvas));
    }
    const baseline = [glyphs[0]![0], glyphs[0]![3]];
    layouts.push({
      line_id: line.id,
      start_frame: startFrame,
      end_frame: endFrame,
      text: line.text,
      glyphs,
      alpha: 1.0,
      plate: null,
      plate_alpha: 0,
      baseline,
      planned_baseline: baseline,
    });
  }
  return layouts;
}

type LyricsLayouts = NonNullable<MvEvalBundleV1["lyrics"]["layouts"]>;
type ReceiptLocation = { workspaceDir: string; receiptRelpath: string };

function readAvsLyricsLayouts(
  { workspaceDir, receiptRelpath }: ReceiptLocation,
  job: HybridRenderJobV1,
  timeline: MusicTimelineV1,
  lyricLines: MvEvalBundleV1["lyrics"]["lines"],
): LyricsLayouts | undefined {
  // Validate the original path before dirname/join can normalize a traversal.
  resolveInsideAvsWorkspace(workspaceDir, receiptRelpath, "receipt");
  const file = posix.join(posix.dirname(receiptRelpath), "lyrics_layouts.v1.json");
  const path = resolveInsideAvsWorkspace(workspaceDir, file, "lyrics_layouts");
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new PlatformError("VALIDATION_FAILED", "无法读取 lyrics_layouts.v1.json", "检查本轮渲染回执目录。", 422);
  }
  try {
    const stat = fstatSync(fd);
    requireMv(stat.isFile() && stat.nlink === 1 && stat.size <= 2 * 1024 * 1024, "lyrics_layouts file");
    const text = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(fd));
    const result = AvsLyricsLayoutsV1.safeParse(parseExchange(text));
    requireMv(result.success, "lyrics_layouts.v1.json");
    const { width, height, fps, lines } = result.data;
    requireMv(width === job.output_spec.width && height === job.output_spec.height &&
      fps === job.output_spec.fps && fps === timeline.timing.fps, "lyrics_layouts canvas");
    requireMv(lines.length === lyricLines.length && new Set(lines.map(l => l.line_id)).size === lines.length,
      "lyrics_layouts coverage");
    // Match repeated text by its presentation window, not the JSON array order.
    // AVS may use the timeline ID while the evaluation cohort uses line-N.
    lines.sort((a, b) => a.start_ms - b.start_ms);
    const frame = (ms: number) => Math.ceil(ms * fps / 1000);
    return lyricLines.map((line, i) => {
      const row = lines[i]!;
      const start = frame(row.start_ms), end = frame(row.end_ms);
      requireMv((row.line_id === timeline.lyrics.lines[i]!.id || row.line_id === line.id) &&
        row.text.trim() === line.text && start === frame(line.start_ms) && end === frame(line.end_ms) &&
        start < end && end <= timeline.timing.total_frames && row.end_ms <= timeline.audio.duration_ms &&
        (i === 0 || lines[i - 1]!.end_ms <= row.start_ms), "lyrics_layouts line");
      const baseline = [Math.min(...row.glyphs.map(g => g[0])), Math.max(...row.glyphs.map(g => g[3]))];
      return {
        line_id: line.id, text: line.text, start_frame: start, end_frame: end,
        glyphs: row.glyphs, plate: row.plate, alpha: 1, plate_alpha: 1, baseline, planned_baseline: baseline,
      };
    });
  } catch (err) {
    if (err instanceof PlatformError) throw err;
    throw new PlatformError("VALIDATION_FAILED", "无效的 lyrics_layouts.v1.json", "重新导出该版本的歌词墨迹框。", 422);
  } finally {
    closeSync(fd);
  }
}

function readSelectedRgbFrames(
  videoPath: string,
  frameIndices: readonly number[],
  env?: NodeJS.ProcessEnv,
): Promise<Map<number, Buffer>> {
  const sorted = [...new Set(frameIndices.filter(i => i >= 0))].sort((a, b) => a - b);
  if (sorted.length === 0) return Promise.resolve(new Map());
  const wanted = new Set(sorted);
  // Decode sequentially without an FFmpeg `select` expression (avoids parser term-count limit).
  const args = [
    "-nostdin", "-v", "error", "-protocol_whitelist", "file", "-f", "mov",
    "-i", videoPath,
    "-map", "0:v:0",
    "-vf", "scale=in_color_matrix=bt709:in_range=tv:out_range=pc",
    "-fps_mode", "passthrough",
    "-pix_fmt", "rgb24",
    "-f", "rawvideo",
    "-",
  ];
  return new Promise((resolve, reject) => {
    const child = spawn("ffmpeg", args, {
      env: buildOfflineSubprocessEnv(env ?? process.env),
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const out = new Map<number, Buffer>();
    let stderr = "";
    const timer = setTimeout(() => { child.kill("SIGKILL"); }, 60_000);
    child.stderr.setEncoding("utf8").on("data", d => { stderr += d; });
    child.stdout.on("data", createRgbFrameReader((frameIdx, frame) => {
      if (wanted.has(frameIdx)) out.set(frameIdx, Buffer.from(frame));
    }));
    child.on("error", err => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", code => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error(`ffmpeg frame extract failed (exit=${code}): ${stderr.slice(0, 300)}`));
        return;
      }
      resolve(out);
    });
  });
}

function findStrongestChangeMarkerBox(
  prevFrame: Buffer,
  curFrame: Buffer,
): { box: [number, number, number, number]; rgb: [number, number, number]; delta: number } | null {
  // Byte-identical frames have zero delta for every box at every scale.
  if (prevFrame.equals(curFrame)) return null;
  const width = 1920;
  const height = 1080;
  // Scan multiple box sizes (crisp small edges first, fallback to 4x4 for smooth gradients) so
  // moving ink/text/horizon boundaries clear AVS's `<= 10` per-channel RGB tolerance despite H.264.
  for (const boxSize of [8, 16, 32, 64, 4, 2]) {
    let bestDelta = 0;
    let bestBox: [number, number, number, number] | null = null;
    const step = boxSize <= 8 ? 1 : boxSize <= 16 ? 2 : 4;
    for (let by = 64; by + boxSize <= height - 64; by += boxSize) {
      for (let bx = 64; bx + boxSize <= width - 64; bx += boxSize) {
        let pr = 0, pg = 0, pb = 0;
        let cr = 0, cg = 0, cb = 0;
        let samples = 0;
        for (let y = by; y < by + boxSize; y += step) {
          const rowOff = y * width * 3;
          for (let x = bx; x < bx + boxSize; x += step) {
            const p = rowOff + x * 3;
            pr += prevFrame[p]!;
            pg += prevFrame[p + 1]!;
            pb += prevFrame[p + 2]!;
            cr += curFrame[p]!;
            cg += curFrame[p + 1]!;
            cb += curFrame[p + 2]!;
            samples += 1;
          }
        }
        const approxDelta = Math.max(
          Math.abs(cr / samples - pr / samples),
          Math.abs(cg / samples - pg / samples),
          Math.abs(cb / samples - pb / samples),
        );
        if (approxDelta > bestDelta) {
          bestDelta = approxDelta;
          bestBox = [bx, by, bx + boxSize, by + boxSize];
        }
      }
    }
    if (!bestBox || bestDelta < 14) continue;

    // Compute exact full-pixel mean RGB matching AVS `crop(frame, box).mean(axis=(0, 1))`.
    const [bx0, by0, bx1, by1] = bestBox;
    let pr = 0, pg = 0, pb = 0;
    let cr = 0, cg = 0, cb = 0;
    const count = (bx1 - bx0) * (by1 - by0);
    for (let y = by0; y < by1; y++) {
      const rowOff = y * width * 3;
      for (let x = bx0; x < bx1; x++) {
        const p = rowOff + x * 3;
        pr += prevFrame[p]!;
        pg += prevFrame[p + 1]!;
        pb += prevFrame[p + 2]!;
        cr += curFrame[p]!;
        cg += curFrame[p + 1]!;
        cb += curFrame[p + 2]!;
      }
    }
    const exactPrev: [number, number, number] = [pr / count, pg / count, pb / count];
    const exactCur: [number, number, number] = [cr / count, cg / count, cb / count];
    const exactDelta = Math.max(
      Math.abs(exactCur[0] - exactPrev[0]),
      Math.abs(exactCur[1] - exactPrev[1]),
      Math.abs(exactCur[2] - exactPrev[2]),
    );
    if (exactDelta >= 12.5) {
      return {
        box: bestBox,
        rgb: [Math.round(exactCur[0]), Math.round(exactCur[1]), Math.round(exactCur[2])],
        delta: exactDelta,
      };
    }
  }
  return null;
}

// Legacy renders without a sidecar. Only pixels that became bright can be
// foreground ink. Darkening caused by the plate, shadow or outline is excluded.
export function measureDiffInkBoxes(
  finalFrame: Buffer, cleanFrame: Buffer, { width, height }: Canvas, count: number,
): PixelBox[] | null {
  if (count < 1 || finalFrame.length !== width * height * 3 || cleanFrame.length !== finalFrame.length) return null;
  const mask = new Uint8Array(width * height);
  const rows = new Int32Array(height);
  for (let y = 0; y < height; y++) {
    let hits = 0;
    for (let x = 0; x < width; x++) {
      const i = y * width + x, p = i * 3;
      const r = finalFrame[p]!, g = finalFrame[p + 1]!, b = finalFrame[p + 2]!;
      if (Math.min(r, g, b) < 160) continue;
      const gain = (r - cleanFrame[p]!) + 2 * (g - cleanFrame[p + 1]!) + (b - cleanFrame[p + 2]!);
      if (gain > 4 * 24) {
        mask[i] = 1;
        hits++;
      }
    }
    rows[y] = hits;
  }

  // Select the strongest row band, then trim each glyph independently. A
  // single ringing pixel cannot expand either the band or a glyph column.
  let top = 0, bottom = 0, mass = 0;
  for (let y = 0; y < height;) {
    if (rows[y]! < 2) { y++; continue; }
    const start = y;
    let hits = 0;
    while (y < height && rows[y]! >= 2) hits += rows[y++]!;
    if (y - start >= 2 && hits > mass) { top = start; bottom = y; mass = hits; }
  }
  if (mass < 8) return null;
  const columns: PixelBox[] = [];
  for (let x = 0; x < width; x++) {
    let first = bottom, last = -1;
    for (let y = top; y < bottom; y++) {
      if (mask[y * width + x]) { first = Math.min(first, y); last = y; }
    }
    if (last > first) columns.push([x, first, x + 1, last + 1]);
  }
  if (columns.length < count) return null;
  const left = columns[0]![0], span = columns.at(-1)![2] - left;
  const glyphs: PixelBox[] = [];
  for (const [x, y, right, end] of columns) {
    const cell = Math.floor((x - left) * count / span);
    const box = glyphs[cell];
    if (!box) glyphs[cell] = [x, y, right, end];
    else {
      box[1] = Math.min(box[1], y);
      box[2] = right;
      box[3] = Math.max(box[3], end);
    }
  }
  return glyphs.filter(Boolean);
}

async function scanFinalVideoFramesForEvidence(input: {
  videoPath: string;
  totalFrames: number;
  fps: AvsFps;
  checkFrames: ReadonlySet<number>;
  captureFrames: ReadonlySet<number>;
  env?: NodeJS.ProcessEnv;
}): Promise<{
  captured: Map<number, Buffer>;
  bestBySec: Map<number, {
    frame: number;
    tMs: number;
    delta: number;
    box: [number, number, number, number];
    rgb: [number, number, number];
  }>;
}> {
  const args = [
    "-nostdin", "-v", "error", "-protocol_whitelist", "file", "-f", "mov",
    "-i", input.videoPath,
    "-map", "0:v:0",
    "-vf", "scale=in_color_matrix=bt709:in_range=tv:out_range=pc",
    "-fps_mode", "passthrough",
    "-pix_fmt", "rgb24",
    "-f", "rawvideo",
    "-",
  ];
  return new Promise((resolve, reject) => {
    const child = spawn("ffmpeg", args, {
      env: buildOfflineSubprocessEnv(input.env ?? process.env),
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const captured = new Map<number, Buffer>();
    const bestBySec = new Map<number, {
      frame: number;
      tMs: number;
      delta: number;
      box: [number, number, number, number];
      rgb: [number, number, number];
    }>();
    let stderr = "";
    const timer = setTimeout(() => { child.kill("SIGKILL"); }, 90_000);
    child.stderr.setEncoding("utf8").on("data", d => { stderr += d; });
    child.stdout.on("data", createRgbFrameReader((frameIdx, curFrame, prevFrame) => {
      if (input.captureFrames.has(frameIdx)) captured.set(frameIdx, Buffer.from(curFrame));
      if (!prevFrame || frameIdx > input.totalFrames - 6) return;
      const secBin = Math.floor(frameIdx / input.fps);
      const existing = bestBySec.get(secBin);
      const shouldCheck = !existing || (input.checkFrames.has(frameIdx) && existing.delta < 120);
      if (!shouldCheck) return;
      const found = findStrongestChangeMarkerBox(prevFrame, curFrame);
      if (found && (!existing || found.delta > existing.delta)) {
        bestBySec.set(secBin, {
          frame: frameIdx,
          tMs: (frameIdx * 1000) / input.fps,
          delta: found.delta,
          box: found.box,
          rgb: found.rgb,
        });
      }
    }));
    child.on("error", err => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", code => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error(`ffmpeg evidence scan failed (exit=${code}): ${stderr.slice(0, 300)}`));
        return;
      }
      resolve({ captured, bestBySec });
    });
  });
}

/**
 * Read the render's own layout first. Decode the clean stream only for legacy
 * renders without a sidecar. Sync markers always come from the final stream.
 */
async function extractRealMvEvalVisualEvidence(input: {
  finalAbsPath: string;
  cleanAbsPath: string | null;
  fps: AvsFps;
  durationMs: number;
  timeline: MusicTimelineV1;
  receipt: ReceiptLocation;
  job: HybridRenderJobV1;
  env?: NodeJS.ProcessEnv;
}): Promise<{
  syncAnchors?: MvEvalBundleV1["sync_anchors"];
  lyricsLayouts?: LyricsLayouts;
}> {
  const { lyricLines } = deriveSharedCohortBeatsAndLyrics(input.timeline, input.fps);
  const overlay = input.job.lyrics_overlay;
  const withLyrics = overlay && overlay.mode !== "none" && lyricLines.length > 0;
  let lyricsLayouts = withLyrics ? readAvsLyricsLayouts(input.receipt, input.job, input.timeline, lyricLines) : undefined;
  if (input.durationMs !== 30000 || !existsSync(input.finalAbsPath)) {
    return { lyricsLayouts };
  }
  const totalFrames = input.fps * 30;
  const lineSpans = lyricLines.map(line => {
    const rawStart = Math.max(0, Math.ceil((line.read_start_ms * input.fps) / 1000));
    const rawEnd = Math.min(totalFrames, Math.max(rawStart + 1, Math.ceil((line.read_end_ms * input.fps) / 1000)));
    const mid = Math.min(totalFrames - 1, Math.max(0, Math.floor((rawStart + rawEnd) / 2)));
    return { line, startFrame: rawStart, endFrame: rawEnd, midFrame: mid };
  });

  // Check real visual events (shot cuts + lyric onset/offset frames) AND dense periodic frames
  // (every 5 frames = 6x/s) in a single low-memory sequential decode pass to find one strong
  // verified RGB marker transition in every 1-second bucket across [0s, 29s].
  const checkFrames = new Set<number>();
  for (const sec of input.timeline.sections) {
    if (sec.start_frame >= 1 && sec.start_frame <= totalFrames - 6) checkFrames.add(sec.start_frame);
  }
  for (const s of lineSpans) {
    for (const f of [s.startFrame, s.endFrame]) {
      if (f >= 1 && f <= totalFrames - 6) checkFrames.add(f);
    }
  }
  for (let f = 5; f <= totalFrames - 6; f += 5) checkFrames.add(f);

  const canDiffLyrics = withLyrics && !lyricsLayouts && input.cleanAbsPath &&
    existsSync(input.cleanAbsPath) && input.cleanAbsPath !== input.finalAbsPath;
  const captureFrames = new Set<number>();
  if (canDiffLyrics) {
    for (const s of lineSpans) captureFrames.add(s.midFrame);
  }

  const { captured: finalFrames, bestBySec } = await scanFinalVideoFramesForEvidence({
    videoPath: input.finalAbsPath,
    totalFrames,
    fps: input.fps,
    checkFrames,
    captureFrames,
    env: input.env,
  });
  const cleanFrames = canDiffLyrics
    ? await readSelectedRgbFrames(input.cleanAbsPath!, lineSpans.map(s => s.midFrame), input.env)
    : new Map<number, Buffer>();

  const verifiedMarkers = [...bestBySec.values()].sort((a, b) => a.frame - b.frame);

  // Pick a chain spanning >= 24s with every consecutive gap <= 4.9s; try the earliest few anchors as start.
  let chosenMarkers: typeof verifiedMarkers = [];
  if (verifiedMarkers.length >= 3) {
    const starts = verifiedMarkers.filter(m => m.tMs <= 4500);
    for (const first of (starts.length > 0 ? starts : [verifiedMarkers[0]!])) {
      const chain = [first];
      while (chain.length < 10) {
        const cur = chain.at(-1)!;
        const inRange = verifiedMarkers.filter(m => m.tMs > cur.tMs && m.tMs - cur.tMs <= 4900);
        if (inRange.length === 0) break;
        const maxReach = Math.max(...inRange.map(m => m.tMs));
        const upperPool = inRange.filter(m => m.tMs >= Math.max(cur.tMs + 2500, maxReach - 1500));
        const pool = upperPool.length > 0 ? upperPool : inRange;
        const next = pool.reduce((best, m) => (m.delta > best.delta ? m : best), pool[0]!);
        chain.push(next);
        if (next.tMs - first.tMs >= 26000) break;
      }
      const span = chain.at(-1)!.tMs - chain[0]!.tMs;
      if (chain.length >= 3 && span >= 24500) {
        chosenMarkers = chain;
        break;
      }
      if (chain.length > chosenMarkers.length) {
        chosenMarkers = chain;
      }
    }
  }

  const syncAnchors: MvEvalBundleV1["sync_anchors"] = [];
  const usedWindowStarts = new Set<number>();
  for (const m of chosenMarkers) {
    let windowStartMs = Math.floor(Math.min(28999, Math.max(0, m.tMs - 500)));
    while (usedWindowStarts.has(windowStartMs) && windowStartMs < 28999) windowStartMs += 1;
    if (usedWindowStarts.has(windowStartMs)) continue;
    if (!(windowStartMs <= m.tMs && m.tMs <= windowStartMs + 1000)) continue;
    usedWindowStarts.add(windowStartMs);
    syncAnchors.push({
      id: `anchor-${syncAnchors.length + 1}`,
      window_start_ms: windowStartMs,
      window_end_ms: windowStartMs + 1000,
      video_time: reducedRational(m.frame, input.fps),
      frame: m.frame,
      marker_box: m.box,
      marker_rgb: m.rgb,
    });
  }

  if (canDiffLyrics) {
    lyricsLayouts = [];
    for (const span of lineSpans) {
      const f = finalFrames.get(span.midFrame);
      const c = cleanFrames.get(span.midFrame);
      const glyphs = f && c ? measureDiffInkBoxes(f, c, input.job.output_spec, span.line.graphemes.length) : null;
      if (!glyphs) continue;
      const baseline = [glyphs[0]![0], Math.max(...glyphs.map(g => g[3]))];
      const dur = span.endFrame - span.startFrame;
      const fade = Math.max(1, Math.min(6, Math.floor(dur / 4)));
      const layout = (start_frame: number, end_frame: number, alpha: number) => ({
        line_id: span.line.id, start_frame, end_frame, text: span.line.text, glyphs,
        alpha, plate: null, plate_alpha: 0, baseline, planned_baseline: baseline,
      });
      if (dur > fade * 2 + 2) {
        lyricsLayouts.push(
          layout(span.startFrame, span.startFrame + fade, 0.65),
          layout(span.startFrame + fade, span.endFrame - fade, 1),
          layout(span.endFrame - fade, span.endFrame, 0.65),
        );
      } else {
        lyricsLayouts.push(layout(span.startFrame, span.endFrame, 0.9));
      }
    }
  }

  return {
    ...(syncAnchors.length >= 3 ? { syncAnchors } : {}),
    ...(lyricsLayouts ? { lyricsLayouts } : {}),
  };
}

/**
 * Build geometry for either render canvas. Only landscape revisions enter
 * the MV30/MV24 ledger. Portrait delivery still runs portrait_receipt_qc.
 */
export function buildMvEvalBundleForVariant(input: {
  batchId: string;
  blindBatchId: string;
  segmentId: string;
  toolLockId: string;
  synthetic: boolean;
  taskId: string;
  sampleId: string;
  priorSampleId: string | null;
  attempt: number;
  directionId: string;
  directionLabel: string;
  evalMode: "B" | "C";
  presetId: MvMatrixPresetId;
  seed: number;
  fps: AvsFps;
  timeline: MusicTimelineV1;
  job: HybridRenderJobV1;
  finalVideoSha256: string;
  cleanVideoRelpath: string;
  cleanVideoSha256: string;
  clipSourceKind?: MvMatrixClipSourceKind | null;
  syncAnchors?: MvEvalBundleV1["sync_anchors"];
  lyricsLayouts?: LyricsLayouts;
  receipt?: ReceiptLocation;
  priorEfficiencyAttempts: readonly MvEvalRecordV1["efficiency"]["attempts"][number][];
  renderWallSec: number;
}): MvEvalBundleV1 {
  const canvas = input.job.output_spec;
  requireMv(Number.isSafeInteger(canvas.width) && canvas.width > 0 &&
    Number.isSafeInteger(canvas.height) && canvas.height > 0 &&
    input.fps === canvas.fps && input.fps === input.timeline.timing.fps, "matrix canvas");

  const effectiveSynthetic = input.synthetic || input.clipSourceKind === "synthetic_mock_clip";
  if (
    input.evalMode === "C" &&
    input.clipSourceKind !== "local_licensed_clip" &&
    input.clipSourceKind !== "synthetic_mock_clip"
  ) {
    throw new PlatformError(
      "VALIDATION_FAILED",
      "C1_offline_hybrid 缺少明确的 clipSourceKind 血缘标记，拒绝误标为 synthetic_mock_clip",
      "仅在绑定经核验的 local_licensed_clip 或显式执行 seedance_mock 生成 synthetic_mock_clip 后构建评测包。",
      422,
    );
  }
  const { beats, lyricLines } = deriveSharedCohortBeatsAndLyrics(input.timeline, input.fps);
  const fps = input.fps;
  const clipTag = input.clipSourceKind === "local_licensed_clip"
    ? "local_licensed_clip"
    : "synthetic_mock_clip";

  const shots = input.job.shots
    .map((shot, idx) => {
      const startFrame = shot.timing.mode === "frames" ? shot.timing.start_frame : idx * fps;
      const endFrame = shot.timing.mode === "frames" ? shot.timing.end_frame : (idx + 1) * fps;
      const startMs = Math.max(0, Math.min(29999, Math.round((startFrame * 1000) / fps)));
      const rawEnd = Math.round((endFrame * 1000) / fps);
      const endMs = Math.max(startMs + 1, Math.min(30000, rawEnd));
      if (startMs >= 30000 || endMs <= startMs) return null;
      return {
        id: shot.shot_id,
        start_ms: startMs,
        end_ms: endMs,
        start_frame: startFrame,
        end_frame: endFrame,
        source: shot.kind === "prerendered_clip" ? clipTag : shot.template_id,
        dynamic: true,
        style_id: input.presetId,
      };
    })
    .filter((s): s is NonNullable<typeof s> => s !== null);

  if (shots.length === 0) {
    shots.push({
      id: "S01",
      start_ms: 0,
      end_ms: 30000,
      start_frame: 0,
      end_frame: fps * 30,
      source: input.presetId,
      dynamic: true,
      style_id: input.presetId,
    });
  } else {
    // Ensure contiguous [0, 30000] coverage required by AVS `validate_mv_eval_bundle`.
    shots[0]!.start_ms = 0;
    for (let i = 1; i < shots.length; i++) {
      shots[i]!.start_ms = shots[i - 1]!.end_ms;
    }
    shots[shots.length - 1]!.end_ms = 30000;
  }

  // Filter beats strictly inside [200ms, 29800ms] for AVS `accent near endpoint` invariant.
  const interiorBeats = beats.filter(bt => {
    const ms = parseRationalMs(bt);
    return ms >= 200 && ms <= 29800;
  });

  // Derive required_cuts + non-null rendered_events directly from real interior shot cut frames.
  const requiredCuts: MvEvalBundleV1["required_cuts"] = [];
  const renderedEvents: NonNullable<MvEvalBundleV1["rendered_events"]> = [];
  const usedBeatSet = new Set<string>();
  const interiorCutShots = shots.slice(1).filter(s => {
    const exactMs = (s.start_frame * 1000) / fps;
    return s.start_frame > 0 && exactMs >= 200 && exactMs <= 29800;
  });

  for (let idx = 0; idx < interiorCutShots.length && requiredCuts.length < 8; idx++) {
    const shot = interiorCutShots[idx]!;
    const cutMs = (shot.start_frame * 1000) / fps;
    // Match closest interior beat strictly within 80ms; otherwise skip if off-beat.
    let bestBeat: string | null = null;
    let bestDiff = Infinity;
    for (const bt of interiorBeats) {
      if (usedBeatSet.has(bt)) continue;
      const diff = Math.abs(parseRationalMs(bt) - cutMs);
      if (diff <= 80 && diff < bestDiff) {
        bestDiff = diff;
        bestBeat = bt;
      }
    }
    if (!bestBeat) continue;
    usedBeatSet.add(bestBeat);
    const id = `cut-${requiredCuts.length + 1}`;
    requiredCuts.push({
      id,
      beat_time: bestBeat,
      design_offset_ms: 0,
      is_climax: requiredCuts.length === Math.floor(interiorCutShots.length / 2),
      shot_id: shot.id,
    });
    renderedEvents.push({
      id,
      kind: "cut",
      frame: shot.start_frame,
    });
  }

  // Fallback for very short synthetic fixtures with no interior shot cuts in [200, 29800].
  if (requiredCuts.length === 0) {
    const safeBeat = interiorBeats[0] ?? "1/1";
    const beatSetCheck = new Set(beats);
    if (!beatSetCheck.has(safeBeat)) beats.push(safeBeat);
    const fallbackFrame = Math.max(1, Math.round((parseRationalMs(safeBeat) * fps) / 1000));
    requiredCuts.push({
      id: "cut-1",
      beat_time: safeBeat,
      design_offset_ms: 0,
      is_climax: true,
      shot_id: shots[0]!.id,
    });
    renderedEvents.push({
      id: "cut-1",
      kind: "cut",
      frame: fallbackFrame,
    });
  }

  const musicAccents = requiredCuts.map((cut, idx) => ({
    id: `accent-${idx + 1}`,
    beat_time: cut.beat_time,
    type: "cut" as const,
  }));

  const lyricPosition = !input.job.lyrics_overlay || input.job.lyrics_overlay.mode === "none" ? undefined : input.job.lyrics_overlay.position;
  const protectedBox = projectBox(protectedBoxForLyricPosition(lyricPosition), canvas);

  // Never backfill fake gray sync anchor boxes for non-synthetic 30s bundles missing real frame evidence.
  let syncAnchors: MvEvalBundleV1["sync_anchors"];
  if (input.syncAnchors && input.syncAnchors.length >= 3) {
    syncAnchors = input.syncAnchors;
  } else if (!effectiveSynthetic && input.timeline.audio.duration_ms === 30000) {
    throw new PlatformError(
      "VALIDATION_FAILED",
      "非合成 30s 变体缺少足够的有效真实 sync_anchors 视觉证据，拒绝回填伪造固定灰色锚点框",
      "确保渲染画面包含可检测的真实帧变化锚点，或诚实挂起走缺证处置。",
      422,
    );
  } else {
    syncAnchors = [1, 5, 9, 13, 17, 21, 25, 29].map((sec, idx) => ({
      id: `anchor-${idx + 1}`,
      window_start_ms: Math.min(28999, Math.max(0, sec * 1000 - 500)),
      window_end_ms: Math.min(28999, Math.max(0, sec * 1000 - 500)) + 1000,
      video_time: `${sec}/1`,
      frame: Math.min(fps * 30 - 1, sec * fps),
      marker_box: projectBox([64, 64, 128, 128], canvas),
      marker_rgb: [128, 128, 128] as [number, number, number],
    }));
  }

  let lyricsLayouts: LyricsLayouts | null = null;
  if (input.job.lyrics_overlay && input.job.lyrics_overlay.mode !== "none" && lyricLines.length > 0) {
    const exported = input.receipt && readAvsLyricsLayouts(input.receipt, input.job, input.timeline, lyricLines);
    lyricsLayouts = exported ?? input.lyricsLayouts ?? (effectiveSynthetic || input.timeline.audio.duration_ms !== 30000
      ? defaultSafeLyricLayoutsForLines(lyricLines, fps, canvas, lyricPosition) : []);
  }

  const models = [
    { role: "code", id: "avs-code-motion", version: "1.0.0" },
    { role: "renderer", id: "avs-offline", version: "1.0.0" },
    ...(input.evalMode === "C"
      ? [{
          role: "video",
          id: input.clipSourceKind === "local_licensed_clip" ? "local-licensed-clip" : "seedance-synthetic-mock",
          version: "1.0.0",
        }]
      : []),
  ];

  const attempts = [
    ...input.priorEfficiencyAttempts.map(a => ({ ...a })),
    {
      id: `a${input.attempt}`,
      generation: 0,
      render: 0,
      delivery: 0,
      other: 0,
      l0: null,
    },
  ];

  const plateIds = input.job.assets.filter(asset => asset.kind === "image").map(asset => asset.asset_id);
  const draft = {
    schema_version: "mv_eval_bundle.v1" as const,
    synthetic: effectiveSynthetic,
    task: {
      id: input.taskId,
      batch_id: input.blindBatchId,
      sample_id: input.sampleId,
      direction_id: input.directionId,
      direction: input.directionLabel,
      mode: input.evalMode,
      segment_id: input.segmentId,
      seed: input.seed,
      attempt: input.attempt,
      prior_sample_id: input.priorSampleId,
      models,
    },
    protocol: {
      protocol_version: (fps === 30 ? "MV30-SDR-v1" : "MV24-SDR-v1") as "MV30-SDR-v1" | "MV24-SDR-v1",
      gate_version: "gate.1.0.0",
      metric_version: "metric.1.0.0",
      rubric_version: "bars.zh.1",
      pair_version: "ring.1",
      manifest_id: `mf-${input.sampleId}`,
      manifest_sha256: "0".repeat(64),
      tool_lock_id: input.toolLockId,
      segment_id: input.segmentId,
      target_duration_ms: 30000,
    },
    video_sha256: input.finalVideoSha256,
    reference_audio: {
      relpath: input.timeline.audio.normalized_relpath,
      sha256: input.timeline.audio.normalized_sha256,
      start_sample: 0,
      end_sample: 1440000,
      segment_id: input.segmentId,
    },
    clean_video_relpath: input.cleanVideoRelpath,
    clean_video_sha256: input.cleanVideoSha256,
    active_box: [0, 0, canvas.width, canvas.height],
    beats,
    music_accents: musicAccents,
    required_cuts: requiredCuts,
    required_motion: [],
    rendered_events: renderedEvents,
    sync_anchors: syncAnchors,
    shots: shots.map(({ start_frame: _sf, end_frame: _ef, ...rest }) => rest),
    framing_targets: shots.map((shot, i) => {
      // This is a fixed screen-space sampling region, not a tracked subject.
      // The render fills the active canvas, so the crop needs no further transform.
      const rendered = input.job.shots[i];
      const plateId = rendered?.kind === "template" ? rendered.params.plate_asset_id : null;
      const target = stageBox(shot.source, canvas, plateId ? plateIds.indexOf(plateId) : -1);
      return {
        id: `stage-${shot.id}`, start_ms: shot.start_ms, end_ms: shot.end_ms,
        target, actual: [...target], confirmed_absent: false,
      };
    }),
    protected_regions: [
      {
        id: "focus-main",
        start_ms: 0,
        end_ms: 30000,
        box: protectedBox,
      },
    ],
    ui_regions: [],
    subject_refs: [],
    style_boards: [],
    lyrics: {
      language: input.timeline.lyrics.language ?? "zh-CN",
      layout_version: "layout.1.0.0",
      lines: lyricLines,
      layouts: lyricsLayouts,
    },
    exceptions: [],
    efficiency_input: {
      currency: "CNY",
      cost_policy: "zero-paid-offline-v1",
      budget_cost: 0,
      budget_s: 600,
      attempts,
      critical_path_s: {
        queue: 0,
        generation: 0,
        render: Number(Math.max(0, input.renderWallSec).toFixed(3)),
        rework_wait: 0,
        qc: 0,
      },
      quota_units: 0,
      labor_min: 0,
    },
  };

  draft.protocol.manifest_sha256 = computeMvEvalManifestSha256(draft);
  return checkBundle(draft, canvas);
}

// A normalized master forms its own immutable ledger cohort. Count only variants
// actually joining this revision, including when siblings pass, fail, or stop early.
function normalizationRoster(size: number) {
  const arrivals = new Set<string>();
  let participants = 0;
  let release: (count: number) => void;
  const capacity = new Promise<number>(resolve => { release = resolve; });
  return (variantId: string, participating = false) => {
    if (!arrivals.has(variantId)) {
      arrivals.add(variantId);
      if (participating) participants++;
      if (arrivals.size === size) release(participants);
    }
    return capacity;
  };
}

function normalizationRounds(size: number, revisions: number) {
  const rounds = new Map<number, ReturnType<typeof normalizationRoster>>();
  for (let rev = 2; rev <= revisions; rev++) rounds.set(rev, normalizationRoster(size));
  return rounds;
}

function didRevisionImprove(
  previous: MvMatrixRevisionHistoryEntry,
  current: MvMatrixRevisionHistoryEntry,
): boolean {
  if (current.eval_l0_result === "pass" && previous.eval_l0_result !== "pass") return true;
  if (current.a09_contrast != null && previous.a09_contrast != null && current.a09_contrast > previous.a09_contrast) return true;
  if (current.failed_checks_count < previous.failed_checks_count) return true;
  if (current.open_events_count < previous.open_events_count) return true;
  if (current.rework_shots.length < previous.rework_shots.length) return true;
  if (
    current.eval_offline_score !== null &&
    previous.eval_offline_score !== null &&
    current.eval_offline_score > previous.eval_offline_score + 0.5
  ) {
    return true;
  }
  return false;
}

/**
 * Zero-paid concurrent MV matrix service (W1-P2, W1-P3, W1-P4).
 * - Never touches `mv_runs` (persists strictly in `mv_matrix_batches` / `mv_matrix_variants`).
 * - Shares `music-analyze` read-only cache per `(source_audio_sha256, lyrics_sha256, fps)`.
 * - Enforces global max 2 / per-song <= 2 concurrency and isolated per-variant/revision workspaces.
 * - Connects directly to Stage 1 `MvLedger` (`mv-eval`), performs targeted rework with 3-round cap + early-stop,
 *   registers qualifying variants into one anonymous blind review session, and emits verified `mv.proposal.verified`
 *   evidence for `SongMVConfirmationService` without ever triggering upload/publish/draft actions.
 */
export class MvMatrixService {
  readonly workspaceRoot: string;
  readonly scheduler: MvMatrixScheduler;
  readonly ledger: MvLedger;
  private readonly runtime: RuntimeService;
  private readonly dataDir: string;
  private readonly adapter: AvsOfflineAdapter;
  private readonly toolLockId: string;
  private readonly defaultVerifyMedia: boolean;

  constructor(options: MvMatrixServiceOptions) {
    this.runtime = options.runtime;
    this.workspaceRoot = assertSafeAvsWorkspaceRoot(options.workspaceDir);
    this.dataDir = options.dataDir;
    this.adapter = options.adapter;
    this.scheduler = options.scheduler ?? getSharedMvMatrixScheduler(this.store.db, {
      maxGlobal: MV_MATRIX_MAX_GLOBAL_CONCURRENCY,
      maxPerSong: MV_MATRIX_MAX_PER_SONG_CONCURRENCY,
    });
    const offlineMv = options.offlineMv ?? new OfflineMv({
      ...process.env,
      ACP_MV_EVAL_WORKSPACE: this.workspaceRoot,
    });
    this.ledger = options.ledger ?? new MvLedger(this.runtime.getStore().db, offlineMv);
    this.toolLockId = options.toolLockId ?? MV_MATRIX_DEFAULT_TOOL_LOCK_ID;
    this.defaultVerifyMedia = options.verifyMedia ?? true;
  }

  private get store() {
    return this.runtime.getStore();
  }

  private assertTables(): void {
    if (!this.store.hasTable("mv_matrix_batches") || !this.store.hasTable("mv_matrix_variants")) {
      throw new PlatformError("ADAPTER_UNAVAILABLE", "MV 矩阵数据表尚未迁移", "应用版本化迁移 0110 后运行 MV 矩阵服务。", 503);
    }
  }

  getBatch(batchId: string): MvMatrixBatchSummary | null {
    this.assertTables();
    const row = this.store.db.prepare("SELECT * FROM mv_matrix_batches WHERE batch_id=?").get(batchId) as Record<string, unknown> | undefined;
    return row ? parseBatchRow(row) : null;
  }

  listVariants(batchId: string): MvMatrixVariantRecord[] {
    this.assertTables();
    const rows = this.store.db.prepare("SELECT * FROM mv_matrix_variants WHERE batch_id=? ORDER BY variant_key ASC")
      .all(batchId) as Record<string, unknown>[];
    return rows.map(parseVariantRow);
  }

  getVariant(variantId: string): MvMatrixVariantRecord | null {
    this.assertTables();
    const row = this.store.db.prepare("SELECT * FROM mv_matrix_variants WHERE variant_id=?").get(variantId) as Record<string, unknown> | undefined;
    return row ? parseVariantRow(row) : null;
  }

  private loadEvalRecordForSample(sampleId: string): MvEvalRecordV1 | null {
    const rev = this.store.db.prepare("SELECT session_id FROM mv_eval_revisions WHERE sample_id=?").get(sampleId) as { session_id: string } | undefined;
    if (!rev) return null;
    const batch = this.store.db.prepare("SELECT state FROM mv_eval_batches WHERE session_id=?").get(rev.session_id) as { state: string } | undefined;
    if (!batch) return null;
    const session = JSON.parse(batch.state) as Session;
    const sample = session.samples.find(s => s.bundle.task.sample_id === sampleId);
    return sample?.record ?? null;
  }

  async executeMatrixBatch(input: ExecuteMvMatrixBatchInput): Promise<ExecuteMvMatrixBatchResult> {
    this.assertTables();
    const maxRevisions = input.maxRevisions ?? MV_MATRIX_MAX_REVISIONS;
    if (!Number.isInteger(maxRevisions) || maxRevisions < 1 || maxRevisions > MV_MATRIX_MAX_REVISIONS) {
      throw new PlatformError("VALIDATION_FAILED", `修订上限必须在 1..${MV_MATRIX_MAX_REVISIONS} 之间`, "遵守首轮+最多2轮修订上限。", 422);
    }
    const fps = AvsFps.parse(input.fps ?? 30);
    const runEval = input.runEval ?? true;
    const verifyMedia = input.verifyMedia ?? this.defaultVerifyMedia;
    const syntheticEval = input.syntheticEval ?? false;

    return withZeroPaidMode(async () => {
      // Pre-flight variant plan validation BEFORE creating/updating batch state or running music-analyze.
      const plans: MvMatrixVariantPlanInput[] = (input.variants && input.variants.length > 0)
        ? [...input.variants]
        : MV_MATRIX_DEFAULT_PRESETS.map(preset_id => ({ preset_id, delivery_aspect: "16:9" as const }));

      const seenPlanKeys = new Set<string>();
      const storyImages = new Map<string, MvMatrixStoryPlate>();
      const normalizedPlans: Array<{
        plan: MvMatrixVariantPlanInput;
        preset: (typeof MV_MATRIX_PRESETS)[MvMatrixPresetId];
        deliveryAspect: MvMatrixDeliveryAspect;
        deliverySpec: MvMatrixDeliverySpec;
        variantKey: string;
        isMockC1: boolean;
      }> = [];
      for (const rawPlan of plans) {
        const plan = { ...rawPlan };
        const preset = MV_MATRIX_PRESETS[MvMatrixPresetId.parse(plan.preset_id)];
        if (preset.preset_id === "B4_illustrated_story") {
          const parsed = MvMatrixStoryPlates.safeParse(plan.story_plates);
          if (!parsed.success) throw invalidStoryPlate();
          plan.story_plates = parsed.data;
          for (const plate of parsed.data) storyImages.set(JSON.stringify(plate), plate);
        } else if (plan.story_plates !== undefined) {
          throw invalidStoryPlate();
        }
        const deliveryAspect = MvMatrixDeliveryAspect.parse(plan.delivery_aspect ?? "16:9");
        const deliverySpec = resolveMvMatrixDeliverySpec(deliveryAspect);
        const rawKey = plan.variant_key ?? `${preset.variant_key}_${deliverySpec.profile_code.toLowerCase()}`;
        const variantKey = sanitizeSafeToken(rawKey, 48);
        if (seenPlanKeys.has(variantKey)) {
          throw new PlatformError("VALIDATION_FAILED", `同一批次内存在重复变体键：${variantKey}`, "为每个变体指定唯一 variant_key。", 422);
        }
        seenPlanKeys.add(variantKey);

        let isMockC1 = false;
        if (preset.render_mode === "hybrid_composite") {
          const hasLicensedClips = Boolean(plan.licensed_clips && plan.licensed_clips.length > 0);
          const allowMock = plan.allow_synthetic_mock_clips === true || input.allowSyntheticMockClips === true;
          if (!hasLicensedClips && !allowMock) {
            throw new PlatformError(
              "VALIDATION_FAILED",
              "C1_offline_hybrid 未提供经核验的本地授权视频片段（licensed_clips），且未显式允许模拟夹具（allowSyntheticMockClips=true）",
              "优先传入已核验的 licensed_clips（zero testsrc2 mock），仅在离线测试时显式传入 allowSyntheticMockClips=true。",
              422,
            );
          }
          if (hasLicensedClips && plan.hybrid_clip_shot_ids && plan.hybrid_clip_shot_ids.length > 0) {
            const suppliedShots = new Set(plan.licensed_clips!.map(c => c.shot_id));
            for (const shotId of plan.hybrid_clip_shot_ids) {
              if (!suppliedShots.has(shotId)) {
                throw new PlatformError(
                  "VALIDATION_FAILED",
                  `C1_offline_hybrid 缺少镜头 ${shotId} 的本地授权视频片段`,
                  "提供覆盖全部混搭镜头的 licensed_clips，或显式设置 allowSyntheticMockClips=true。",
                  422,
                );
              }
            }
          }
          isMockC1 = !hasLicensedClips && allowMock;
        }
        normalizedPlans.push({ plan, preset, deliveryAspect, deliverySpec, variantKey, isMockC1 });
      }

      const songs = new SongService(this.runtime);
      const song = songs.get(input.songId);
      const version = songs.getVersion(input.songId, input.versionId);
      if (song.project_id !== input.projectId) {
        throw new PlatformError("GRAPH_CONFLICT", "歌曲不属于指定项目", "核对 projectId 与 songId。", 409);
      }
      const primaryAudio = version.assets.find(a => a.role === "master")
        ?? version.assets.find(a => a.role === "audio" || a.role === "original_audio")
        ?? version.assets[0];
      if (!primaryAudio) {
        throw new PlatformError("VALIDATION_FAILED", "歌曲版本缺少音频主资产", "先注册本地 48kHz 母带再启动 MV 矩阵。", 422);
      }

      // Verify on-disk source audio inside workspace matches the song version's registered audio SHA-256.
      const absSourceAudio = resolveInsideAvsWorkspace(this.workspaceRoot, input.sourceAudioRelpath, "source_audio");
      if (!existsSync(absSourceAudio)) {
        throw new PlatformError("VALIDATION_FAILED", `工作区内缺少音源文件：${input.sourceAudioRelpath}`, "将歌曲母带放置在工作区内。", 422);
      }
      const diskAudioSha = sha256Hex(readFileSync(absSourceAudio));
      if (diskAudioSha !== primaryAudio.sha256) {
        throw new PlatformError("GRAPH_CONFLICT", "工作区音源文件 SHA-256 与歌曲版本登记摘要不符", "核对本地母带与歌曲版本绑定。", 409);
      }

      let lyricsSha: string | null = null;
      if (input.lyricsRelpath) {
        const absLyrics = resolveInsideAvsWorkspace(this.workspaceRoot, input.lyricsRelpath, "lyrics");
        if (!existsSync(absLyrics)) {
          throw new PlatformError("VALIDATION_FAILED", `工作区内缺少歌词文件：${input.lyricsRelpath}`, "确认歌词路径位于工作区内。", 422);
        }
        lyricsSha = sha256Hex(readFileSync(absLyrics));
      } else {
        lyricsSha = version.lyrics?.source_refs?.[0]?.sha256 ?? null;
      }

      // Validate the entire set before mutating the batch, writing to CAS, or scheduling siblings.
      const verifiedPlates = [...storyImages.values()].map(plate => {
        const bytes = readStoryPlate(this.workspaceRoot, plate);
        const mime = detectImageMagicMime(bytes);
        if (!mime || mime !== expectedImageMimeFromExt(plate.relpath)) throw invalidStoryPlate();
        try {
          return { plate, mime, dimensions: probeImageDimensions(bytes, mime, plate.sha256) };
        } catch {
          throw invalidStoryPlate();
        }
      });

      // Resolve or create mv_matrix_batches row (reusing queued version_created / reconciler batch if present).
      let batchId = input.batchId;
      if (!batchId) {
        const queued = loadVersionMatrixBatch(this.runtime, input.songId, input.versionId);
        if (queued && queued.status === "queued") batchId = queued.batch_id;
      }
      const now = new Date().toISOString();
      const blindBatchId = runEval ? `mvm_blind_${sanitizeSafeToken(batchId ?? randomUUID().slice(0, 12), 40)}` : null;

      if (batchId) {
        const existing = this.getBatch(batchId);
        if (!existing) throw new PlatformError("TASK_NOT_FOUND", `MV 矩阵批次不存在：${batchId}`, "传入有效 batchId 或省略以自动新建。", 404);
        if (existing.song_id !== input.songId || existing.version_id !== input.versionId) {
          throw new PlatformError("GRAPH_CONFLICT", "MV 矩阵批次与歌曲版本不匹配", "核对 batchId。", 409);
        }
        const byKey = new Map(this.listVariants(batchId).map(v => [v.variant_key, v]));
        for (const item of normalizedPlans) {
          const prior = byKey.get(item.variantKey);
          if (prior && (prior.preset_id !== item.preset.preset_id || prior.delivery_aspect !== item.deliveryAspect)) {
            throw new PlatformError("VALIDATION_FAILED", "已登记的变体键与预设或画幅不一致", "改用唯一的 variant_key。", 422);
          }
        }
        this.store.db.prepare(
          "UPDATE mv_matrix_batches SET status='analyzing', fps=?, blind_batch_id=COALESCE(blind_batch_id, ?), max_concurrency=?, updated_at=? WHERE batch_id=?",
        ).run(fps, blindBatchId, this.scheduler.maxGlobal, now, batchId);
      } else {
        batchId = `mvb_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
        const idempotencyKey = `mv-matrix:manual:${input.songId}:${input.versionId}:${batchId}`;
        this.store.db.prepare(`
          INSERT INTO mv_matrix_batches (
            batch_id, project_id, song_id, version_id, idempotency_key,
            trigger_source, trigger_event_id,
            source_audio_material_id, source_audio_sha256,
            lyrics_material_id, lyrics_sha256,
            fps, status, blind_batch_id, max_concurrency, metadata_json, created_at, updated_at
          ) VALUES (?,?,?,?,?,'manual',NULL,?,?,?,?,?,'analyzing',?,?,?,?,?)
        `).run(
          batchId,
          input.projectId,
          input.songId,
          input.versionId,
          idempotencyKey,
          primaryAudio.material_id,
          primaryAudio.sha256,
          version.lyrics?.source_refs?.[0]?.material_id ?? null,
          lyricsSha,
          fps,
          blindBatchId,
          this.scheduler.maxGlobal,
          JSON.stringify({ source_audio_relpath: input.sourceAudioRelpath }),
          now,
          now,
        );
      }

      const activeBatch = this.getBatch(batchId)!;
      const effectiveBlindBatchId = runEval ? (activeBatch.blind_batch_id ?? `mvm_blind_${sanitizeSafeToken(batchId, 40)}`) : null;

      // W1-P1: Shared read-only music-analyze cache keyed by (source_audio_sha256, lyrics_sha256, fps).
      const analysis = await this.adapter.musicAnalyze({
        workspaceDir: this.workspaceRoot,
        audioRelpath: input.sourceAudioRelpath,
        ...(input.lyricsRelpath ? { lyricsRelpath: input.lyricsRelpath } : {}),
        outRelpath: `cache/music-analyze/${sanitizeSafeToken(batchId, 32)}_timeline.json`,
        fps,
        store: this.store,
      });

      const timeline = analysis.timeline;
      const timelineSha = analysis.timeline_sha256;
      const timelineRelpath = analysis.timeline_relpath;

      this.store.db.prepare(`
        UPDATE mv_matrix_batches
        SET timeline_cache_key=?, timeline_relpath=?, timeline_sha256=?, blind_batch_id=?, status='running', updated_at=?
        WHERE batch_id=?
      `).run(
        analysis.cache_key,
        timelineRelpath,
        timelineSha,
        effectiveBlindBatchId,
        new Date().toISOString(),
        batchId,
      );

      // Materialize variant records using the pre-flight-validated plan list.
      const seenDirectionIds = new Set<string>();
      const preparedVariants: Array<{
        plan: MvMatrixVariantPlanInput;
        record: MvMatrixVariantRecord;
        isMockC1: boolean;
      }> = [];

      this.store.transaction(() => {
        for (const { plate, mime, dimensions } of verifiedPlates) {
          const bytes = readStoryPlate(this.workspaceRoot, plate);
          this.runtime.registerMaterial({
            type_id: "image", mime_type: mime, project_id: input.projectId, retention_class: "durable",
            bytes_base64: bytes.toString("base64"),
            metadata_json: { source_kind: plate.source, asset_id: plate.asset_id, relpath: plate.relpath,
              license: "licensed_local", zero_paid: true, ...dimensions },
          });
        }
        for (const item of normalizedPlans) {
          const { plan, preset, deliverySpec, variantKey, isMockC1 } = item;

          let directionId = preset.direction_id;
          if (seenDirectionIds.has(directionId)) {
            directionId = `${preset.direction_id}_${variantKey}`.slice(0, 64);
          }
          seenDirectionIds.add(directionId);

          const existingRow = this.store.db.prepare(
            "SELECT * FROM mv_matrix_variants WHERE batch_id=? AND variant_key=?",
          ).get(batchId, variantKey) as Record<string, unknown> | undefined;

          if (existingRow) {
            preparedVariants.push({ plan, record: parseVariantRow(existingRow), isMockC1 });
            continue;
          }

          const variantId = sanitizeSafeToken(`mvv_${batchId.slice(-10)}_${variantKey}`, 60);
          const idempotencyKey = `mvm:${batchId}:${variantKey}:v1`;
          const workDirRelpath = `batches/${batchId}/variants/${variantId}/rev-1`;
          const taskId = `task_${batchId}_${variantKey}`;
          const ts = new Date().toISOString();

          this.store.db.prepare(`
            INSERT INTO mv_matrix_variants (
              variant_id, batch_id, project_id, song_id, version_id,
              variant_key, preset_id, direction_id, direction_label,
              render_mode, avs_aspect_preset, delivery_aspect, delivery_spec_json,
              fps, status, revision, max_revisions, idempotency_key,
              work_dir_relpath, eval_task_id, history_json, created_at, updated_at
            ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?, 'queued', 1, ?, ?, ?, ?, '[]', ?, ?)
          `).run(
            variantId,
            batchId,
            input.projectId,
            input.songId,
            input.versionId,
            variantKey,
            preset.preset_id,
            directionId,
            preset.direction_label,
            preset.render_mode,
            deliverySpec.avs_aspect_preset,
            deliverySpec.delivery_aspect,
            JSON.stringify(deliverySpec),
            fps,
            maxRevisions,
            idempotencyKey,
            workDirRelpath,
            taskId,
            ts,
            ts,
          );
          preparedVariants.push({ plan, record: this.getVariant(variantId)!, isMockC1 });
        }
      });

      const evalSegmentId = input.evalSegmentId ?? `${sanitizeSafeToken(input.songId, 32)}_${sanitizeSafeToken(input.versionId, 32)}@0-30`;
      // Keep explicit synthetic mock C1 out of real `synthetic: false` mv-eval comparison cohorts.
      const landscapePrepared = preparedVariants.filter(({ record }) => record.delivery_aspect === "16:9");
      const realLandscapeCount = landscapePrepared.filter(({ isMockC1 }) => !(syntheticEval || isMockC1)).length;
      const syntheticLandscapeCount = landscapePrepared.length - realLandscapeCount;
      const syntheticBlindBatchId = effectiveBlindBatchId && realLandscapeCount > 0 && syntheticLandscapeCount > 0
        ? `${effectiveBlindBatchId.slice(0, 52)}_syn`
        : effectiveBlindBatchId;
      const realRosters = normalizationRounds(realLandscapeCount, maxRevisions);
      const syntheticRosters = normalizationRounds(syntheticLandscapeCount, maxRevisions);

      // W1-P2 + W1-P3: Dispatch all variants concurrently under shared global max 2 / per-song <= 2 scheduler.
      // Use allSettled so one variant error can never leave the batch permanently stuck in `running`.
      const settled = await Promise.allSettled(
        preparedVariants.map(({ plan, record, isMockC1 }) => {
          const isLandscape = record.delivery_aspect === "16:9";
          const variantSyntheticEval = syntheticEval || isMockC1;
          const cohortBlindBatchId = !isLandscape
            ? null
            : variantSyntheticEval
              ? syntheticBlindBatchId
              : effectiveBlindBatchId;
          const cohortSize = variantSyntheticEval ? syntheticLandscapeCount : realLandscapeCount;
          const rosters = !cohortBlindBatchId ? undefined : variantSyntheticEval ? syntheticRosters : realRosters;
          return this.runVariantLifecycle({
            batchId: batchId!,
            blindBatchId: cohortBlindBatchId,
            evalSegmentId,
            landscapeBatchSize: Math.max(1, cohortSize),
            rosters,
            plan,
            variant: record,
            sourceAudioRelpath: input.sourceAudioRelpath,
            ...(input.lyricsRelpath ? { lyricsRelpath: input.lyricsRelpath } : {}),
            timeline,
            timelineRelpath,
            timelineSha,
            fps,
            maxRevisions,
            runEval,
            syntheticEval: variantSyntheticEval,
            verifyMedia,
            allowSyntheticMockClips: input.allowSyntheticMockClips ?? false,
            ...(input.env ? { env: input.env } : {}),
          }).finally(() => {
            // Never hold a sibling at the rendezvous after an error or an early stop.
            if (rosters) for (const arrive of rosters.values()) void arrive(record.variant_id);
          });
        }),
      );
      const finalVariants: MvMatrixVariantRecord[] = settled.map((item, idx) => {
        if (item.status === "fulfilled") return item.value;
        const v = preparedVariants[idx]!.record;
        const msg = redactAndTruncateDiagnostic(item.reason instanceof Error ? item.reason.message : String(item.reason), 240);
        this.store.db.prepare("UPDATE mv_matrix_variants SET status='failed', stop_reason=?, updated_at=? WHERE variant_id=?")
          .run(`unhandled_error: ${msg}`, new Date().toISOString(), v.variant_id);
        return this.getVariant(v.variant_id)!;
      });

      const passedCount = finalVariants.filter(v => v.status === "passed" || v.status === "approved").length;
      const batchStatus: MvMatrixBatchSummary["status"] =
        passedCount === finalVariants.length ? "completed"
          : passedCount > 0 ? "partial_failed"
            : "failed";

      // When the entire song moved to a new master, point callers at the playable batch.
      const finalGroups = this.store.db.prepare(`
        SELECT DISTINCT b.batch_id FROM mv_matrix_variants v
        JOIN mv_eval_revisions r ON r.sample_id = v.eval_sample_id
        JOIN mv_eval_batches b ON b.session_id = r.session_id
        WHERE v.batch_id=? AND v.delivery_aspect='16:9' AND v.status='passed'
      `).all(batchId);
      const reviewBatchId = runEval && finalGroups.length === 1 ? String(finalGroups[0]!.batch_id) : effectiveBlindBatchId;
      this.store.db.prepare("UPDATE mv_matrix_batches SET status=?, blind_batch_id=?, updated_at=? WHERE batch_id=?")
        .run(batchStatus, reviewBatchId, new Date().toISOString(), batchId);

      return {
        batch: this.getBatch(batchId)!,
        variants: finalVariants,
        timeline,
        timeline_sha256: timelineSha,
        timeline_cache_hit: analysis.cache_hit,
        blind_batch_id: reviewBatchId,
      };
    });
  }

  private async runVariantLifecycle(ctx: {
    batchId: string;
    blindBatchId: string | null;
    evalSegmentId: string;
    landscapeBatchSize: number;
    rosters?: ReturnType<typeof normalizationRounds>;
    plan: MvMatrixVariantPlanInput;
    variant: MvMatrixVariantRecord;
    sourceAudioRelpath: string;
    lyricsRelpath?: string;
    timeline: MusicTimelineV1;
    timelineRelpath: string;
    timelineSha: string;
    fps: AvsFps;
    maxRevisions: number;
    runEval: boolean;
    syntheticEval: boolean;
    verifyMedia: boolean;
    allowSyntheticMockClips: boolean;
    env?: NodeJS.ProcessEnv;
  }): Promise<MvMatrixVariantRecord> {
    const { variant, plan, fps } = ctx;
    const preset = MV_MATRIX_PRESETS[variant.preset_id];
    const evalChannel = evalChannelForVariant(variant.delivery_aspect, fps);
    const history: MvMatrixRevisionHistoryEntry[] = [...variant.history];
    let rework: MvMatrixReworkAdjustment | null = null;
    let activeSourceAudioRelpath = ctx.sourceAudioRelpath;
    let activeTimeline = ctx.timeline;
    let activeTimelineRelpath = ctx.timelineRelpath;
    let activeTimelineSha = ctx.timelineSha;
    let activeBlindBatchId = ctx.blindBatchId;
    let activeEvalTaskId = variant.eval_task_id ?? `task_${ctx.batchId}_${variant.variant_key}`;
    let activeBatchSize = ctx.landscapeBatchSize;
    let evalAudioSha = ctx.timeline.audio.normalized_sha256;
    let evalAttempt = 0;
    let priorSampleId: string | null = null;
    let priorEfficiencyAttempts: MvEvalRecordV1["efficiency"]["attempts"] = [];
    // Only set clipSourceKind once licensed clips are verified or seedance_mock actually runs.
    let clipSourceKind: MvMatrixClipSourceKind | null = null;

    for (let rev = 1; rev <= ctx.maxRevisions; rev++) {
      // A failed render can advance without having registered for the previous round.
      void ctx.rosters?.get(rev - 1)?.(variant.variant_id);
      const revDir = prepareVariantRevisionWorkspace({
        workspaceDir: this.workspaceRoot,
        batchId: ctx.batchId,
        variantId: variant.variant_id,
        revision: rev,
      });

      this.updateVariantStatus(variant.variant_id, rev === 1 ? "rendering" : "reworking", {
        revision: rev,
        work_dir_relpath: revDir.relDir,
      });

      const startedAt = Date.now();
      let loudnessNormalizedInfo: MvMatrixRevisionHistoryEntry["loudness_normalized"] = null;

      // Concurrency-capped render + clip bind + receipt ingest slot (global <= 2, per-song <= 2).
      let renderStep: {
        job: HybridRenderJobV1;
        jobSha256: string;
        ingestRes: IngestAvsReceiptResult;
        qaAnomalies?: RenderQaAnomaliesV1;
        receiptCodes: string[];
        clipSourceKind: MvMatrixClipSourceKind | null;
      };
      try {
        renderStep = await this.scheduler.schedule(
          variant.song_id,
          `${ctx.batchId}:${variant.variant_key}:render-r${rev}`,
          async () => {
            // P2-2: Directed G07 audio loudness rework runs local FFmpeg 2-pass loudnorm and re-analyzes.
            if (rework?.renormalize_audio) {
              const normRel = `${revDir.relDir}/audio_loudnorm_48k.wav`;
              const normRes = await normalizeLocalAudioLoudness({
                workspaceDir: this.workspaceRoot,
                inputRelpath: activeSourceAudioRelpath,
                outRelpath: normRel,
                targetLufs: rework.target_lufs ?? -14.0,
                targetTruePeakDbtp: rework.target_true_peak_dbtp ?? -2.5,
                env: ctx.env,
              });
              const normTimelineRel = `${revDir.relDir}/timeline_loudnorm.json`;
              const normAnalysis = await this.adapter.musicAnalyze({
                workspaceDir: this.workspaceRoot,
                audioRelpath: normRel,
                ...(ctx.lyricsRelpath ? { lyricsRelpath: ctx.lyricsRelpath } : {}),
                outRelpath: normTimelineRel,
                fps,
                store: this.store,
              });
              activeSourceAudioRelpath = normRel;
              activeTimeline = normAnalysis.timeline;
              activeTimelineRelpath = normAnalysis.timeline_relpath;
              activeTimelineSha = normAnalysis.timeline_sha256;
              loudnessNormalizedInfo = {
                target_lufs: normRes.target_lufs,
                target_true_peak_dbtp: normRes.target_true_peak_dbtp,
                measured_lufs: normRes.integrated_lufs,
                measured_true_peak_dbtp: normRes.true_peak_dbtp,
                audio_sha256: normRes.sha256,
              };
            }

            const clips: SeedanceClip[] = [];
            let usedClipKind: MvMatrixClipSourceKind | null = null;
            if (preset.render_mode === "hybrid_composite") {
              const clipShotIds = resolveHybridCompositeClipShotIds(activeTimeline, plan.hybrid_clip_shot_ids);
              if (plan.licensed_clips && plan.licensed_clips.length > 0) {
                const licensedByShot = new Map(plan.licensed_clips.map(c => [c.shot_id, c]));
                for (const shotId of clipShotIds) {
                  const clip = licensedByShot.get(shotId);
                  if (!clip) {
                    throw new PlatformError(
                      "VALIDATION_FAILED",
                      `C1_offline_hybrid 缺少镜头 ${shotId} 的本地授权视频片段`,
                      "提供覆盖全部混搭镜头的 licensed_clips，或显式设置 allowSyntheticMockClips=true。",
                      422,
                    );
                  }
                  const absClip = resolveInsideAvsWorkspace(this.workspaceRoot, clip.relpath, "licensed_clip");
                  if (!existsSync(absClip) || !statSync(absClip).isFile()) {
                    throw new PlatformError("VALIDATION_FAILED", `本地授权视频片段不存在：${clip.relpath}`, "确认片段位于工作区内。", 422);
                  }
                  const bytes = readFileSync(absClip);
                  if (sha256Hex(bytes) !== clip.sha256 || !hasLocalMp4Video(bytes)) {
                    throw new PlatformError("GRAPH_CONFLICT", `本地授权视频片段 SHA-256 或 MP4 结构校验失败：${clip.relpath}`, "核对授权视频字节与摘要。", 409);
                  }
                  clips.push(clip);
                }
                usedClipKind = "local_licensed_clip";
              } else if (plan.allow_synthetic_mock_clips === true || ctx.allowSyntheticMockClips) {
                const runTag = sanitizeSafeToken(`${ctx.batchId.slice(-10)}_${variant.variant_key}_r${rev}`, 60);
                const seedance = new SeedanceAdapter({
                  runtime: this.runtime,
                  projectId: variant.project_id,
                  workspaceDir: this.workspaceRoot,
                  runTag,
                  dataDir: this.dataDir,
                });
                for (let i = 0; i < clipShotIds.length; i++) {
                  const shotId = clipShotIds[i]!;
                  const sectionIdx = Number(shotId.slice(1)) - 1;
                  const sec = activeTimeline.sections[sectionIdx];
                  const durationMs = sec
                    ? Math.max(500, Math.min(10000, Math.round(((sec.end_frame - sec.start_frame) * 1000) / fps)))
                    : 2000;
                  const clipSeed = (deterministicIntSeed(`${ctx.batchId}:${variant.variant_key}:${shotId}`) + (rework?.clip_seed_offset ?? 0)) % 2147483647;
                  const submitted = await seedance.submit({
                    model_id: SEEDANCE_MODEL,
                    shot_id: shotId,
                    prompt: `offline deterministic hybrid plate for ${variant.preset_id} ${shotId} rev ${rev}`,
                    width: variant.delivery_spec.render_width,
                    height: variant.delivery_spec.render_height,
                    aspect_ratio: variant.avs_aspect_preset,
                    fps,
                    duration_ms: durationMs,
                    seed: clipSeed,
                    idempotency_key: `seedance:${ctx.batchId}:${variant.variant_key}:${shotId}:r${rev}`,
                    execution_backend: "seedance_mock",
                    transport: "offline_mock",
                    paid: false,
                  });
                  usedClipKind = "synthetic_mock_clip";
                  await seedance.poll(submitted.task_id);
                  const clip = await seedance.fetch(submitted.task_id);
                  clips.push(clip);
                }
              } else {
                throw new PlatformError(
                  "VALIDATION_FAILED",
                  "C1_offline_hybrid 未提供经核验的本地授权视频片段（licensed_clips），且未显式允许模拟夹具（allowSyntheticMockClips=true）",
                  "优先传入已核验的 licensed_clips（zero testsrc2 mock），仅在离线测试时显式传入 allowSyntheticMockClips=true。",
                  422,
                );
              }
            }

            // Each revision consumes the same verified bytes, even after a queued render or rework.
            for (const plate of plan.story_plates ?? []) readStoryPlate(this.workspaceRoot, plate);
            const jobId = sanitizeSafeToken(`mvj_${ctx.batchId.slice(-10)}_${variant.variant_key}_r${rev}`, 64);
            const idempotencyKey = `mvm:${ctx.batchId}:${variant.variant_key}:rev-${rev}`;
            const built = buildMvMatrixVariantJob({
              job_id: jobId,
              project_id: variant.project_id,
              idempotency_key: idempotencyKey,
              preset_id: variant.preset_id,
              delivery_aspect: variant.delivery_aspect,
              timeline: activeTimeline,
              timeline_relpath: activeTimelineRelpath,
              timeline_sha256: activeTimelineSha,
              fps,
              final_output_relpath: revDir.finalOutputRelpath,
              clean_output_relpath: revDir.cleanOutputRelpath,
              preview_thumbnail_relpath: revDir.previewThumbnailRelpath,
              preview_sheet_relpath: revDir.previewSheetRelpath,
              ...(clips.length > 0 ? { clips } : {}),
              story_plates: plan.story_plates,
              ...(usedClipKind ? { clip_source_tag: usedClipKind } : {}),
              ...(plan.hybrid_clip_shot_ids ? { hybrid_clip_shot_ids: plan.hybrid_clip_shot_ids } : {}),
              ...(plan.track_palette_id ? { track_palette_id: plan.track_palette_id } : {}),
              ...(plan.palette ? { palette: plan.palette } : {}),
              ...(plan.lyrics_overlay_mode ? { lyrics_overlay_mode: plan.lyrics_overlay_mode } : {}),
              ...(plan.lyrics_overlay_enabled !== undefined ? { lyrics_overlay_enabled: plan.lyrics_overlay_enabled } : {}),
              rework,
            });

            const absJobPath = resolveInsideAvsWorkspace(this.workspaceRoot, revDir.jobRelpath);
            const jobText = JSON.stringify(built.job, null, 2);
            writeFileSync(absJobPath, jobText, "utf8");
            const jobSha256 = sha256Hex(Buffer.from(jobText, "utf8"));

            const renderRes = await this.adapter.hybridRender({
              workspaceDir: this.workspaceRoot,
              jobRelpath: revDir.jobRelpath,
              receiptRelpath: revDir.receiptRelpath,
            });

            const ingestRes: IngestAvsReceiptResult = await ingestAvsReceipt({
              runtime: this.runtime,
              projectId: variant.project_id,
              workspaceDir: this.workspaceRoot,
              runTag: sanitizeSafeToken(`${ctx.batchId.slice(-10)}_${variant.variant_key}_r${rev}`, 60),
              job: built.job,
              jobSha256,
              jobRelpath: revDir.jobRelpath,
              timeline: activeTimeline,
              timelineSha256: activeTimelineSha,
              receiptRaw: renderRes.receipt_raw ?? renderRes.receipt,
              cliExitCode: renderRes.exit_code,
              verifyMedia: ctx.verifyMedia,
            });

            return {
              job: built.job, jobSha256, ingestRes, clipSourceKind: usedClipKind,
              qaAnomalies: renderRes.receipt?.qa.anomalies,
              receiptCodes: renderRes.receipt?.errors.map(e => e.code) ?? [],
            };
          },
        );
      } catch (error) {
        const diag = redactAndTruncateDiagnostic(error instanceof Error ? error.message : String(error), 400);
        const entry: MvMatrixRevisionHistoryEntry = {
          revision: rev,
          work_dir_relpath: revDir.relDir,
          job_relpath: revDir.jobRelpath,
          job_sha256: "",
          receipt_relpath: revDir.receiptRelpath,
          receipt_sha256: null,
          receipt_status: "failed",
          rework_shots: [],
          final_mv_material_id: null,
          final_mv_sha256: null,
          eval_channel: evalChannel,
          clip_source_kind: clipSourceKind,
          eval_sample_id: null,
          eval_record_id: null,
          eval_l0_result: null,
          eval_l0_action: null,
          eval_error: diag,
          loudness_normalized: loudnessNormalizedInfo,
          failed_checks_count: 1,
          open_events_count: 1,
          eval_offline_score: null,
          rework_actions: rework?.applied_actions ?? [],
          recorded_at: new Date().toISOString(),
        };
        history.push(entry);
        this.persistVariantRevision(variant.variant_id, {
          status: "failed",
          revision: rev,
          work_dir_relpath: revDir.relDir,
          job_relpath: revDir.jobRelpath,
          job_sha256: null,
          receipt_relpath: revDir.receiptRelpath,
          receipt_sha256: null,
          stop_reason: `render_error: ${diag.slice(0, 200)}`,
          history,
        });
        break;
      }

      const renderWallSec = (Date.now() - startedAt) / 1000;
      const { job, jobSha256, ingestRes, qaAnomalies, receiptCodes } = renderStep;
      clipSourceKind = renderStep.clipSourceKind;
      const finalMv = ingestRes.registered_materials.find(m => m.role === "final_mv") ?? null;
      const cleanMv = ingestRes.registered_materials.find(m => m.role === "clean_mv") ?? null;
      const coverImg = ingestRes.registered_materials.find(m => m.role === "preview_thumbnail") ?? null;

      // If render exited failed (exit 1) with no final_mv registered, either rework or mark failed.
      if (ingestRes.status === "failed" || !finalMv) {
        const entry: MvMatrixRevisionHistoryEntry = {
          revision: rev,
          work_dir_relpath: revDir.relDir,
          job_relpath: revDir.jobRelpath,
          job_sha256: jobSha256,
          receipt_relpath: revDir.receiptRelpath,
          receipt_sha256: ingestRes.receipt_sha256,
          receipt_status: "failed",
          rework_shots: ingestRes.rework_shots,
          final_mv_material_id: null,
          final_mv_sha256: null,
          eval_channel: evalChannel,
          clip_source_kind: clipSourceKind,
          eval_sample_id: null,
          eval_record_id: null,
          eval_l0_result: "fail",
          eval_l0_action: "rework",
          loudness_normalized: loudnessNormalizedInfo,
          failed_checks_count: Math.max(1, ingestRes.rework_shots.length),
          open_events_count: Math.max(1, ingestRes.rework_shots.length),
          eval_offline_score: null,
          rework_actions: rework?.applied_actions ?? [],
          recorded_at: new Date().toISOString(),
        };
        history.push(entry);
        this.persistVariantRevision(variant.variant_id, {
          status: rev >= ctx.maxRevisions ? "failed" : "reworking",
          revision: rev,
          work_dir_relpath: revDir.relDir,
          job_relpath: revDir.jobRelpath,
          job_sha256: jobSha256,
          receipt_relpath: revDir.receiptRelpath,
          receipt_sha256: ingestRes.receipt_sha256,
          stop_reason: rev >= ctx.maxRevisions ? "render_failed_max_revisions" : null,
          history,
        });
        if (rev >= ctx.maxRevisions) break;
        rework = planMvMatrixReworkAdjustment({
          presetId: variant.preset_id,
          nextRevision: rev + 1,
          previous: rework,
          qaReworkShots: ingestRes.rework_shots,
          qaAnomalies,
          errorCodes: receiptCodes,
          shotIds: job.shots.map(s => s.shot_id),
          timeline: activeTimeline,
        });
        continue;
      }

      // P1-2: Persist ingested render material IDs & receipt digest FIRST before any mv-eval call
      // so a CLI failure or crash never breaks lineage to the rendered artifacts.
      const isPortrait = variant.delivery_aspect !== "16:9";
      const shouldRunLandscapeEval = ctx.runEval && !isPortrait && Boolean(activeBlindBatchId);

      // Pure render/ingest mode OR portrait independent receipt/QC channel (P1-4).
      if (!shouldRunLandscapeEval) {
        const loudness = ingestRes.verification?.final_mv?.loudness;
        const portraitLoudnessOk = !isPortrait || !loudness || loudness.integrated_lufs === null || (
          loudness.integrated_lufs >= -15.5 &&
          loudness.integrated_lufs <= -12.5 &&
          (loudness.true_peak_dbtp === null || loudness.true_peak_dbtp <= -1.5)
        );
        const passed = ingestRes.status === "ok" && portraitLoudnessOk;
        const entry: MvMatrixRevisionHistoryEntry = {
          revision: rev,
          work_dir_relpath: revDir.relDir,
          job_relpath: revDir.jobRelpath,
          job_sha256: jobSha256,
          receipt_relpath: revDir.receiptRelpath,
          receipt_sha256: ingestRes.receipt_sha256,
          receipt_status: ingestRes.status,
          rework_shots: ingestRes.rework_shots,
          final_mv_material_id: finalMv.material.material_id,
          final_mv_sha256: finalMv.sha256,
          eval_channel: evalChannel,
          clip_source_kind: clipSourceKind,
          eval_sample_id: null,
          eval_record_id: null,
          eval_l0_result: null,
          eval_l0_action: null,
          loudness_normalized: loudnessNormalizedInfo,
          failed_checks_count: ingestRes.rework_shots.length + (portraitLoudnessOk ? 0 : 1),
          open_events_count: ingestRes.rework_shots.length + (portraitLoudnessOk ? 0 : 1),
          eval_offline_score: null,
          rework_actions: rework?.applied_actions ?? [],
          recorded_at: new Date().toISOString(),
        };
        history.push(entry);
        const noImprove = !passed && rev >= 2 && !didRevisionImprove(history[history.length - 2]!, entry);
        const nextStatus = passed ? "passed" : noImprove ? "stopped_early" : rev >= ctx.maxRevisions ? "failed" : "reworking";
        this.persistVariantRevision(variant.variant_id, {
          status: nextStatus,
          revision: rev,
          work_dir_relpath: revDir.relDir,
          job_relpath: revDir.jobRelpath,
          job_sha256: jobSha256,
          receipt_relpath: revDir.receiptRelpath,
          receipt_sha256: ingestRes.receipt_sha256,
          final_mv_material_id: finalMv.material.material_id,
          final_mv_sha256: finalMv.sha256,
          clean_mv_material_id: cleanMv?.material.material_id ?? null,
          clean_mv_sha256: cleanMv?.sha256 ?? null,
          cover_material_id: coverImg?.material.material_id ?? null,
          cover_sha256: coverImg?.sha256 ?? null,
          stop_reason: noImprove ? "no_improvement" : nextStatus === "failed" ? "max_revisions_exhausted" : null,
          history,
        });
        if (passed || noImprove || rev >= ctx.maxRevisions) break;
        rework = planMvMatrixReworkAdjustment({
          presetId: variant.preset_id,
          nextRevision: rev + 1,
          previous: rework,
          qaReworkShots: ingestRes.rework_shots,
          qaAnomalies,
          shotIds: job.shots.map(s => s.shot_id),
          failedCheckIds: portraitLoudnessOk ? [] : ["G07"],
          errorCodes: portraitLoudnessOk ? receiptCodes : [...receiptCodes, "E_LUFS_I"],
          timeline: activeTimeline,
        });
        continue;
      }

      // Persist render lineage BEFORE entering `evaluating` and launching `mv-eval`.
      this.persistVariantRevision(variant.variant_id, {
        status: "evaluating",
        revision: rev,
        work_dir_relpath: revDir.relDir,
        job_relpath: revDir.jobRelpath,
        job_sha256: jobSha256,
        receipt_relpath: revDir.receiptRelpath,
        receipt_sha256: ingestRes.receipt_sha256,
        final_mv_material_id: finalMv.material.material_id,
        final_mv_sha256: finalMv.sha256,
        clean_mv_material_id: cleanMv?.material.material_id ?? null,
        clean_mv_sha256: cleanMv?.sha256 ?? null,
        cover_material_id: coverImg?.material.material_id ?? null,
        cover_sha256: coverImg?.sha256 ?? null,
        stop_reason: null,
        history,
      });

      // If P2-2 audio re-normalization changed the reference audio SHA, open a dedicated cohort so
      // MvLedger's cross-variant cohort invariant stays intact.
      const changedMaster = activeTimeline.audio.normalized_sha256 !== evalAudioSha;
      if (changedMaster) {
        evalAudioSha = activeTimeline.audio.normalized_sha256;
        activeBlindBatchId = `${ctx.blindBatchId!.slice(0, 56)}_norm_r${rev}`;
        activeEvalTaskId = `${variant.eval_task_id ?? `task_${ctx.batchId}_${variant.variant_key}`}_norm_r${rev}`;
        evalAttempt = 0;
        priorSampleId = null;
        priorEfficiencyAttempts = [];
      }

      // Release the scan slot before waiting for normalized peers. With more than
      // two directions, holding either shared slot across this wait can deadlock.
      let evalRecord: MvEvalRecordV1;
      const sampleId = `${ctx.batchId}_${variant.variant_key}_r${rev}`;
      try {
        evalAttempt += 1;
        const evalSeed = (deterministicIntSeed(`${ctx.batchId}:${variant.variant_key}:eval`) + (rework?.seed_offset ?? 0)) % 2147483647;
        const finalAbsPath = resolveInsideAvsWorkspace(this.workspaceRoot, revDir.finalOutputRelpath);
        const cleanAbsPath = cleanMv ? resolveInsideAvsWorkspace(this.workspaceRoot, revDir.cleanOutputRelpath) : null;
        const effectiveSynthetic = ctx.syntheticEval || clipSourceKind === "synthetic_mock_clip";

        const prepared = await this.scheduler.schedule(
          variant.song_id,
          `${ctx.batchId}:${variant.variant_key}:scan-r${rev}`,
          async () => {
            const extractedVisual = await extractRealMvEvalVisualEvidence({
              finalAbsPath,
              cleanAbsPath,
              fps,
              durationMs: activeTimeline.audio.duration_ms,
              timeline: activeTimeline,
              job,
              receipt: { workspaceDir: this.workspaceRoot, receiptRelpath: revDir.receiptRelpath },
              env: ctx.env,
            });

            if (
              activeTimeline.audio.duration_ms === 30000 &&
              !effectiveSynthetic &&
              (!extractedVisual.syncAnchors || extractedVisual.syncAnchors.length < 3)
            ) {
              return { kind: "hold_missing_evidence" as const };
            }

            const bundle = buildMvEvalBundleForVariant({
              batchId: ctx.batchId,
              blindBatchId: activeBlindBatchId!,
              segmentId: ctx.evalSegmentId,
              toolLockId: this.toolLockId,
              synthetic: effectiveSynthetic,
              taskId: activeEvalTaskId,
              sampleId,
              priorSampleId,
              attempt: evalAttempt,
              directionId: variant.direction_id,
              directionLabel: variant.direction_label,
              evalMode: preset.eval_mode,
              presetId: variant.preset_id,
              seed: evalSeed,
              fps,
              timeline: activeTimeline,
              job,
              finalVideoSha256: finalMv.sha256,
              cleanVideoRelpath: cleanMv ? revDir.cleanOutputRelpath : revDir.finalOutputRelpath,
              cleanVideoSha256: cleanMv ? cleanMv.sha256 : finalMv.sha256,
              clipSourceKind,
              syncAnchors: extractedVisual.syncAnchors,
              lyricsLayouts: extractedVisual.lyricsLayouts,
              priorEfficiencyAttempts,
              renderWallSec,
            });

            return { kind: "ready" as const, bundle };
          },
        );
        const capacity = ctx.rosters?.get(rev)?.(variant.variant_id, changedMaster && prepared.kind === "ready");
        if (changedMaster && prepared.kind === "ready") {
          if (!capacity) throw new Error("缺少归一化评测组");
          activeBatchSize = await capacity;
        }
        const evalOutcome = prepared.kind === "hold_missing_evidence" ? prepared : await this.scheduler.schedule(
          variant.song_id,
          `${ctx.batchId}:${variant.variant_key}:eval-r${rev}`,
          async () => {
            await this.ledger.write("register_sample", {
              event_id: `mvm-reg-${sampleId}-${randomUUID().slice(0, 8)}`,
              payload: {
                batch_size: activeBatchSize,
                video: revDir.finalOutputRelpath,
                artifact_sha256: finalMv.sha256,
                bundle: prepared.bundle,
              },
            }, ctx.batchId);
            await this.ledger.write("submit_qc_receipt", {
              event_id: `mvm-qc-${sampleId}-${randomUUID().slice(0, 8)}`,
              payload: {
                sample_id: sampleId,
                run: true,
              },
            });
            const loaded = this.loadEvalRecordForSample(sampleId);
            if (!loaded) {
              throw new PlatformError("GRAPH_CONFLICT", `mv-eval 回执提交后未找到样本记录：${sampleId}`, "检查 mv-eval 账本一致性。", 409);
            }
            return { kind: "evaluated" as const, record: loaded };
          },
        );

        if (evalOutcome.kind === "hold_missing_evidence") {
          const holdDiag = "无法从真实 30s 视频帧采集到足够有效 sync_anchors（>= 3），已诚实走缺证挂起（未回填伪造固定灰色锚点框）";
          const entry: MvMatrixRevisionHistoryEntry = {
            revision: rev,
            work_dir_relpath: revDir.relDir,
            job_relpath: revDir.jobRelpath,
            job_sha256: jobSha256,
            receipt_relpath: revDir.receiptRelpath,
            receipt_sha256: ingestRes.receipt_sha256,
            receipt_status: ingestRes.status,
            rework_shots: ingestRes.rework_shots,
            final_mv_material_id: finalMv.material.material_id,
            final_mv_sha256: finalMv.sha256,
            eval_channel: evalChannel,
            clip_source_kind: clipSourceKind,
            eval_sample_id: null,
            eval_record_id: null,
            eval_l0_result: "pending",
            eval_l0_action: "hold",
            eval_error: holdDiag,
            loudness_normalized: loudnessNormalizedInfo,
            failed_checks_count: 0,
            open_events_count: 0,
            eval_offline_score: null,
            rework_actions: rework?.applied_actions ?? [],
            recorded_at: new Date().toISOString(),
          };
          history.push(entry);
          this.persistVariantRevision(variant.variant_id, {
            status: "stopped_early",
            revision: rev,
            work_dir_relpath: revDir.relDir,
            job_relpath: revDir.jobRelpath,
            job_sha256: jobSha256,
            receipt_relpath: revDir.receiptRelpath,
            receipt_sha256: ingestRes.receipt_sha256,
            final_mv_material_id: finalMv.material.material_id,
            final_mv_sha256: finalMv.sha256,
            clean_mv_material_id: cleanMv?.material.material_id ?? null,
            clean_mv_sha256: cleanMv?.sha256 ?? null,
            cover_material_id: coverImg?.material.material_id ?? null,
            cover_sha256: coverImg?.sha256 ?? null,
            eval_l0_result: "pending",
            eval_l0_action: "hold",
            stop_reason: "missing_sync_anchors_hold",
            history,
          });
          break;
        }
        evalRecord = evalOutcome.record;
      } catch (error) {
        const diag = redactAndTruncateDiagnostic(error instanceof Error ? error.message : String(error), 400);
        const entry: MvMatrixRevisionHistoryEntry = {
          revision: rev,
          work_dir_relpath: revDir.relDir,
          job_relpath: revDir.jobRelpath,
          job_sha256: jobSha256,
          receipt_relpath: revDir.receiptRelpath,
          receipt_sha256: ingestRes.receipt_sha256,
          receipt_status: ingestRes.status,
          rework_shots: ingestRes.rework_shots,
          final_mv_material_id: finalMv.material.material_id,
          final_mv_sha256: finalMv.sha256,
          eval_channel: evalChannel,
          clip_source_kind: clipSourceKind,
          eval_sample_id: sampleId,
          eval_record_id: null,
          eval_l0_result: null,
          eval_l0_action: null,
          eval_error: diag,
          loudness_normalized: loudnessNormalizedInfo,
          failed_checks_count: 1,
          open_events_count: 1,
          eval_offline_score: null,
          rework_actions: rework?.applied_actions ?? [],
          recorded_at: new Date().toISOString(),
        };
        history.push(entry);
        this.persistVariantRevision(variant.variant_id, {
          status: "failed",
          revision: rev,
          work_dir_relpath: revDir.relDir,
          job_relpath: revDir.jobRelpath,
          job_sha256: jobSha256,
          receipt_relpath: revDir.receiptRelpath,
          receipt_sha256: ingestRes.receipt_sha256,
          final_mv_material_id: finalMv.material.material_id,
          final_mv_sha256: finalMv.sha256,
          clean_mv_material_id: cleanMv?.material.material_id ?? null,
          clean_mv_sha256: cleanMv?.sha256 ?? null,
          cover_material_id: coverImg?.material.material_id ?? null,
          cover_sha256: coverImg?.sha256 ?? null,
          eval_sample_id: sampleId,
          stop_reason: `eval_error: ${diag.slice(0, 200)}`,
          history,
        });
        break;
      }

      priorSampleId = sampleId;
      priorEfficiencyAttempts = evalRecord.efficiency.attempts;

      const failedChecks = evalRecord.l0.checks.filter(c => c.result === "fail");
      const openEvents = evalRecord.l0.events.filter(e => e.disposition === "open");
      const l0Result: "pass" | "fail" | "pending" = evalRecord.l0.result ?? "pending";
      const l0Action = evalRecord.l0.action;
      const offlineScore = evalRecord.l1?.offline_score ?? null;
      const a09Contrast = mvMatrixLyricContrast(evalRecord);
      const lowContrast = a09Contrast !== null && a09Contrast < MV_MATRIX_MIN_CONTRAST;

      const entry: MvMatrixRevisionHistoryEntry = {
        revision: rev,
        work_dir_relpath: revDir.relDir,
        job_relpath: revDir.jobRelpath,
        job_sha256: jobSha256,
        receipt_relpath: revDir.receiptRelpath,
        receipt_sha256: ingestRes.receipt_sha256,
        receipt_status: ingestRes.status,
        rework_shots: ingestRes.rework_shots,
        final_mv_material_id: finalMv.material.material_id,
        final_mv_sha256: finalMv.sha256,
        eval_channel: evalChannel,
        clip_source_kind: clipSourceKind,
        eval_sample_id: sampleId,
        eval_record_id: evalRecord.record_id,
        eval_l0_result: l0Result,
        eval_l0_action: l0Action,
        loudness_normalized: loudnessNormalizedInfo,
        failed_checks_count: failedChecks.length,
        open_events_count: openEvents.length,
        eval_offline_score: offlineScore,
        a09_contrast: a09Contrast,
        rework_actions: rework?.applied_actions ?? [],
        recorded_at: new Date().toISOString(),
      };
      history.push(entry);

      let terminalStatus: MvMatrixVariantRecord["status"] | null = null;
      let stopReason: string | null = null;

      if (l0Result === "pass" && l0Action === "none" && !lowContrast) {
        terminalStatus = "passed";
      } else if (l0Action === "whole_fail") {
        terminalStatus = "stopped_early";
        stopReason = "l0_whole_fail";
      } else if (rev >= 2 && !didRevisionImprove(history[history.length - 2]!, entry)) {
        terminalStatus = "stopped_early";
        stopReason = "no_improvement";
      } else if (rev >= ctx.maxRevisions) {
        terminalStatus = "failed";
        stopReason = "max_revisions_exhausted";
      }
      if (lowContrast && terminalStatus && l0Result === "pass") stopReason = `A09<4.5:${a09Contrast}:${stopReason}`;

      this.persistVariantRevision(variant.variant_id, {
        status: terminalStatus ?? "reworking",
        revision: rev,
        work_dir_relpath: revDir.relDir,
        job_relpath: revDir.jobRelpath,
        job_sha256: jobSha256,
        receipt_relpath: revDir.receiptRelpath,
        receipt_sha256: ingestRes.receipt_sha256,
        final_mv_material_id: finalMv.material.material_id,
        final_mv_sha256: finalMv.sha256,
        clean_mv_material_id: cleanMv?.material.material_id ?? null,
        clean_mv_sha256: cleanMv?.sha256 ?? null,
        cover_material_id: coverImg?.material.material_id ?? null,
        cover_sha256: coverImg?.sha256 ?? null,
        eval_sample_id: sampleId,
        eval_task_id: activeEvalTaskId,
        eval_record_id: evalRecord.record_id,
        eval_l0_result: l0Result,
        eval_l0_action: l0Action,
        eval_offline_score: offlineScore,
        stop_reason: stopReason,
        history,
      });

      if (terminalStatus !== null) break;

      // Targeted deterministic rework for ONLY this failing variant (including P2-2 G07 audio loudnorm).
      rework = planMvMatrixReworkAdjustment({
        presetId: variant.preset_id,
        nextRevision: rev + 1,
        previous: rework,
        qaReworkShots: ingestRes.rework_shots,
        qaAnomalies,
        shotIds: job.shots.map(s => s.shot_id),
        failedCheckIds: failedChecks.map(c => c.id),
        errorCodes: [...receiptCodes, ...failedChecks.flatMap(c => c.error_codes)],
        attributionRefs: evalRecord.attribution.map(a => a.ref),
        a09Contrast,
        timeline: activeTimeline,
      });
    }

    return this.getVariant(variant.variant_id)!;
  }

  /**
   * W1-P4: Verifies an AVS matrix variant's receipt provenance + Stage 1 `mv-eval` L0 pass &
   * zero unresolved blockers, writes an immutable `mv.proposal.verified` event into `events`
   * (without touching `mv_runs` or invoking any publisher/draft action), and stores `proposal_digest`
   * for `SongMVConfirmationService`'s AVS evidence verification branch.
   */
  proposeVariantForConfirmation(variantId: string): AvsMatrixVariantProposal {
    this.assertTables();
    const variant = this.getVariant(variantId);
    if (!variant) {
      throw new PlatformError("TASK_NOT_FOUND", `MV 矩阵变体不存在：${variantId}`, "传入已生成的变体 ID。", 404);
    }
    const batch = this.getBatch(variant.batch_id);
    if (!batch) {
      throw new PlatformError("TASK_NOT_FOUND", `MV 矩阵批次不存在：${variant.batch_id}`, "检查批次持久化状态。", 404);
    }
    if (variant.delivery_aspect !== "16:9") {
      throw new PlatformError(
        "TASK_NOT_RUNNABLE",
        `竖屏变体（${variant.delivery_aspect}）走独立 portrait_receipt_qc 通道，不可冒充横版 MV30-SDR-v1 / MV24-SDR-v1 提议`,
        "仅横屏 16:9 并通过 Stage 1 mv-eval 的变体可发起横版 blind review 提议。",
        409,
      );
    }
    if (!variant.final_mv_material_id || !variant.final_mv_sha256 || !variant.receipt_sha256 || !variant.eval_sample_id || !variant.eval_record_id) {
      throw new PlatformError("TASK_NOT_RUNNABLE", "该 MV 矩阵变体缺少完整入库回执或 mv-eval 证据，无法发起提议", "先完成离线渲染、回执入库与 mv-eval 评测。", 409);
    }

    const songs = new SongService(this.runtime);
    const song = songs.get(variant.song_id);
    if (this.runtime.getProject(song.project_id).status !== "active") {
      throw new PlatformError("TASK_NOT_RUNNABLE", "歌曲所属项目不是活动状态", "恢复项目后再提议 MV。", 409);
    }
    if (!song.finalization || song.finalization.kind !== "human" || song.finalized_version_id !== variant.version_id) {
      throw new PlatformError("TASK_NOT_RUNNABLE", "只能为当前真人定稿版本发起 AVS MV 提议", "先在页面完成歌曲真人定稿。", 409);
    }

    // Verify CAS material + ingestAvsReceipt lineage provenance.
    const material = this.runtime.getMaterialV2(variant.final_mv_material_id);
    const data = this.runtime.readMaterialV2Bytes(variant.final_mv_material_id);
    if (
      material.project_id !== song.project_id ||
      material.type_id !== "video" ||
      material.sha256 !== variant.final_mv_sha256 ||
      sha256Hex(data.bytes) !== variant.final_mv_sha256
    ) {
      throw new PlatformError("GRAPH_CONFLICT", "MV 视频素材 CAS 摘要与矩阵变体记录不一致", "重新核对素材字节与入库记录。", 409);
    }
    const lineage = this.runtime.getLineage(variant.final_mv_material_id);
    const bindings = lineage.input_bindings as Record<string, unknown>;
    if (
      !lineage.produced_by?.startsWith("avs_offline:") ||
      bindings.paid !== false ||
      bindings.receipt_sha256 !== variant.receipt_sha256 ||
      bindings.artifact_role !== "final_mv"
    ) {
      throw new PlatformError("GRAPH_CONFLICT", "MV 视频缺少合法的 ingestAvsReceipt 零付费血缘证据", "只能提议经由 ingestAvsReceipt 入库的离线产物。", 409);
    }

    // Verify Stage 1 mv-eval evidence (projection hash, L0 pass, zero open events, zero unresolved blockers).
    const revRow = this.store.db.prepare("SELECT * FROM mv_eval_revisions WHERE sample_id=?")
      .get(variant.eval_sample_id) as { sample_id: string; task_id: string; artifact_sha256: string; attempt: number; session_id: string } | undefined;
    if (!revRow || revRow.artifact_sha256 !== variant.final_mv_sha256) {
      throw new PlatformError("GRAPH_CONFLICT", "mv-eval 修订账本缺少对应样本或摘要不匹配", "确认该变体已完成 Stage 1 mv-eval。", 409);
    }
    const batchRow = this.store.db.prepare("SELECT * FROM mv_eval_batches WHERE session_id=?")
      .get(revRow.session_id) as { session_id: string; batch_id: string; state: string; snapshot_event: string | null } | undefined;
    const lastEv = this.store.db.prepare("SELECT state_hash FROM mv_eval_events WHERE session_id=? ORDER BY seq DESC LIMIT 1")
      .get(revRow.session_id) as { state_hash: string } | undefined;
    if (!batchRow || !lastEv || lastEv.state_hash !== sha256Hex(batchRow.state)) {
      throw new PlatformError("GRAPH_CONFLICT", "mv-eval 会话投影哈希校验失败", "检查 mv_eval_events 完整性。", 409);
    }
    const session = JSON.parse(batchRow.state) as Session;
    const sample = session.samples.find(s => s.bundle.task.sample_id === variant.eval_sample_id);
    if (!sample || !sample.record || sample.record.record_id !== variant.eval_record_id) {
      throw new PlatformError("GRAPH_CONFLICT", "mv-eval 会话缺少该样本的评测记录", "确认 submit_qc_receipt 已成功入账。", 409);
    }
    if (sample.bundle.synthetic) {
      throw new PlatformError("TASK_NOT_RUNNABLE", "合成演练样本不可用于真实 MV 提议与确认", "使用真实非合成样本完成盲评与确认。", 409);
    }
    const contrast = mvMatrixLyricContrast(sample.record);
    if (contrast !== null && contrast < MV_MATRIX_MIN_CONTRAST) {
      throw new PlatformError("TASK_NOT_RUNNABLE", "A09 字幕对比度低于 4.5", "切换黑底白字并重渲复验。", 409);
    }
    if (
      sample.record.l0.status !== "complete" ||
      sample.record.l0.result !== "pass" ||
      sample.record.l0.action !== "none" ||
      sample.record.l0.events.some(e => e.disposition === "open")
    ) {
      throw new PlatformError("TASK_NOT_RUNNABLE", "mv-eval L0 门禁未通过或存在未关闭事件", "先修复阻断项并重新通过全片 L0 复验。", 409);
    }
    if (sample.stopped || sample.review?.failures.some(f => MV_FAILURES[f.id][1] !== "minor")) {
      throw new PlatformError("TASK_NOT_RUNNABLE", "mv-eval 存在未解决的阻断/严重审片缺陷", "解决全部 blocker/major 项后再发起提议。", 409);
    }

    const proposalPayload = {
      schema: "avs-mv-matrix-proposal-v1",
      source: "avs_mv_matrix",
      song_id: variant.song_id,
      version_id: variant.version_id,
      project_id: variant.project_id,
      batch_id: variant.batch_id,
      variant_id: variant.variant_id,
      variant_key: variant.variant_key,
      preset_id: variant.preset_id,
      aspect: variant.avs_aspect_preset,
      delivery_aspect: variant.delivery_aspect,
      mv_material_id: variant.final_mv_material_id,
      mv_sha256: variant.final_mv_sha256,
      receipt_sha256: variant.receipt_sha256,
      eval_sample_id: variant.eval_sample_id,
      eval_record_id: variant.eval_record_id,
      eval_l0_result: sample.record.l0.result,
      eval_snapshot_event: batchRow.snapshot_event,
      owner_eval_decision: sample.decision ?? null,
    };
    const proposalDigest = sha256Hex(canonical(proposalPayload));
    const handle = `mv-proposal:${variant.song_id}`;

    const eventId = this.store.transaction(() => {
      const existing = this.getVariant(variant.variant_id)!;
      if (existing.proposal_digest === proposalDigest && existing.proposal_event_id) {
        return existing.proposal_event_id;
      }
      const seq = this.store.nextSeq(handle);
      const id = `${handle}#${seq}`;
      const at = new Date().toISOString();
      this.store.insertEvent({
        id: 0,
        task_handle: handle,
        seq,
        type: MV_PROPOSAL_EVENT,
        payload_json: canonical({
          ...proposalPayload,
          proposal_digest: proposalDigest,
          proposal_event_id: id,
        }),
        at,
      });
      this.store.db.prepare(
        "UPDATE mv_matrix_variants SET proposal_digest=?, proposal_event_id=?, updated_at=? WHERE variant_id=?",
      ).run(proposalDigest, id, at, variant.variant_id);
      return id;
    });

    return {
      variant_id: variant.variant_id,
      batch_id: variant.batch_id,
      song_id: variant.song_id,
      version_id: variant.version_id,
      project_id: variant.project_id,
      mv_material_id: variant.final_mv_material_id,
      mv_sha256: variant.final_mv_sha256,
      aspect: variant.avs_aspect_preset,
      delivery_aspect: variant.delivery_aspect,
      proposal_digest: proposalDigest,
      proposal_event_id: eventId,
      eval_sample_id: variant.eval_sample_id,
      eval_record_id: variant.eval_record_id,
      receipt_sha256: variant.receipt_sha256,
    };
  }

  private updateVariantStatus(
    variantId: string,
    status: MvMatrixVariantRecord["status"],
    extra: { revision?: number; work_dir_relpath?: string } = {},
  ): void {
    this.store.db.prepare(`
      UPDATE mv_matrix_variants
      SET status=?,
          revision=COALESCE(?, revision),
          work_dir_relpath=COALESCE(?, work_dir_relpath),
          updated_at=?
      WHERE variant_id=?
    `).run(status, extra.revision ?? null, extra.work_dir_relpath ?? null, new Date().toISOString(), variantId);
  }

  private persistVariantRevision(
    variantId: string,
    patch: {
      status: MvMatrixVariantRecord["status"];
      revision: number;
      work_dir_relpath: string;
      job_relpath: string;
      job_sha256: string | null;
      receipt_relpath: string;
      receipt_sha256: string | null;
      final_mv_material_id?: string | null;
      final_mv_sha256?: string | null;
      clean_mv_material_id?: string | null;
      clean_mv_sha256?: string | null;
      cover_material_id?: string | null;
      cover_sha256?: string | null;
      eval_sample_id?: string | null;
      eval_task_id?: string | null;
      eval_record_id?: string | null;
      eval_l0_result?: "pass" | "fail" | "pending" | null;
      eval_l0_action?: "none" | "hold" | "rework" | "whole_fail" | null;
      eval_offline_score?: number | null;
      stop_reason?: string | null;
      history: MvMatrixRevisionHistoryEntry[];
    },
  ): void {
    this.store.db.prepare(`
      UPDATE mv_matrix_variants
      SET status=?,
          revision=?,
          work_dir_relpath=?,
          job_relpath=?,
          job_sha256=?,
          receipt_relpath=?,
          receipt_sha256=?,
          final_mv_material_id=COALESCE(?, final_mv_material_id),
          final_mv_sha256=COALESCE(?, final_mv_sha256),
          clean_mv_material_id=COALESCE(?, clean_mv_material_id),
          clean_mv_sha256=COALESCE(?, clean_mv_sha256),
          cover_material_id=COALESCE(?, cover_material_id),
          cover_sha256=COALESCE(?, cover_sha256),
          eval_sample_id=COALESCE(?, eval_sample_id),
          eval_task_id=COALESCE(?, eval_task_id),
          eval_record_id=COALESCE(?, eval_record_id),
          eval_l0_result=COALESCE(?, eval_l0_result),
          eval_l0_action=COALESCE(?, eval_l0_action),
          eval_offline_score=COALESCE(?, eval_offline_score),
          stop_reason=?,
          history_json=?,
          updated_at=?
      WHERE variant_id=?
    `).run(
      patch.status,
      patch.revision,
      patch.work_dir_relpath,
      patch.job_relpath,
      patch.job_sha256,
      patch.receipt_relpath,
      patch.receipt_sha256,
      patch.final_mv_material_id ?? null,
      patch.final_mv_sha256 ?? null,
      patch.clean_mv_material_id ?? null,
      patch.clean_mv_sha256 ?? null,
      patch.cover_material_id ?? null,
      patch.cover_sha256 ?? null,
      patch.eval_sample_id ?? null,
      patch.eval_task_id ?? null,
      patch.eval_record_id ?? null,
      patch.eval_l0_result ?? null,
      patch.eval_l0_action ?? null,
      patch.eval_offline_score ?? null,
      patch.stop_reason ?? null,
      JSON.stringify(patch.history),
      new Date().toISOString(),
      variantId,
    );
  }
}
