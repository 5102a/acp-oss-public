import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import {
  AvsFps,
  AvsSafeId,
  MV_FAILURES,
  MV_MATRIX_DEFAULT_PRESETS,
  MV_MATRIX_PRESETS,
  MvEvalBundleV1,
  MvMatrixDeliveryAspect,
  MvMatrixPresetId,
  PlatformError,
  SEEDANCE_MODEL,
  buildMvMatrixVariantJob,
  planMvMatrixReworkAdjustment,
  resolveHybridCompositeClipShotIds,
  resolveMvMatrixDeliverySpec,
  type AvsLyricOverlayMode,
  type HybridRenderJobV1,
  type MusicTimelineV1,
  type MvEvalRecordV1,
  type MvMatrixDeliverySpec,
  type MvMatrixReworkAdjustment,
  type MvMatrixTrackPaletteId,
  type RenderReworkShotItemV1,
  type SeedanceClip,
} from "@acp/contract";
import type { RuntimeService } from "../../../store.ts";
import { withZeroPaidMode } from "../../../execution/zero-paid-guard.ts";
import { SongService } from "../../../music/song-service.ts";
import { MvLedger } from "../../mv-eval/ledger.ts";
import { OfflineMv } from "../../mv-eval/offline.ts";
import { canonical, checkBundle, computeMvEvalManifestSha256 } from "../../mv-eval/validation.ts";
import type { Session } from "../../mv-eval/session.ts";
import { MV_PROPOSAL_EVENT } from "../services/mv-proposal-service.ts";
import { AvsOfflineAdapter } from "./avs-offline-adapter.ts";
import { ingestAvsReceipt, type IngestAvsReceiptResult } from "./avs-receipt-ingest.ts";
import { assertSafeAvsWorkspaceRoot, resolveInsideAvsWorkspace, sha256Hex } from "./avs-workspace.ts";
import { loadVersionMatrixBatch } from "./mv-matrix-audio-bridge.ts";
import {
  MV_MATRIX_MAX_GLOBAL_CONCURRENCY,
  MV_MATRIX_MAX_PER_SONG_CONCURRENCY,
  MvMatrixScheduler,
  prepareVariantRevisionWorkspace,
} from "./mv-matrix-scheduler.ts";
import { SeedanceAdapter } from "./seedance-adapter.ts";

export const MV_MATRIX_MAX_REVISIONS = 3 as const;
export const MV_MATRIX_DEFAULT_TOOL_LOCK_ID = "avs-offline-cpu.1" as const;

export interface MvMatrixVariantPlanInput {
  preset_id: MvMatrixPresetId;
  variant_key?: string;
  delivery_aspect?: MvMatrixDeliveryAspect;
  track_palette_id?: MvMatrixTrackPaletteId;
  palette?: readonly [string, string, string];
  hybrid_clip_shot_ids?: readonly string[];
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
  eval_sample_id: string | null;
  eval_record_id: string | null;
  eval_l0_result: "pass" | "fail" | "pending" | null;
  eval_l0_action: "none" | "hold" | "rework" | "whole_fail" | null;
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

function parseVariantRow(row: Record<string, unknown>): MvMatrixVariantRecord {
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
    delivery_aspect: MvMatrixDeliveryAspect.parse(String(row.delivery_aspect)),
    delivery_spec: JSON.parse(String(row.delivery_spec_json)),
    fps: Number(row.fps) === 24 ? 24 : 30,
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

function deriveSharedCohortBeatsAndLyrics(timeline: MusicTimelineV1) {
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
      const text = line.text.trim() || `行${index + 1}`;
      const graphemes = Array.from(text);
      return {
        id: `line-${index + 1}`,
        start_ms: start,
        end_ms: end,
        text,
        graphemes: graphemes.length > 0 ? graphemes : ["行"],
        read_start_ms: start,
        read_end_ms: end,
      };
    })
    .filter((item): item is NonNullable<typeof item> => item !== null);

  return { beats, lyricLines: rawLines };
}

/**
 * Builds a strict Draft 2020-12 + Zod + `checkBundle`-valid `mv_eval_bundle.v1` for a matrix variant revision.
 * Ensures cohort invariants match across every variant in the same matrix batch so all candidates
 * share a single Stage 1 `mv-eval` blind review session without cohort conflicts.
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
  priorEfficiencyAttempts: readonly MvEvalRecordV1["efficiency"]["attempts"][number][];
  renderWallSec: number;
}): MvEvalBundleV1 {
  const { beats, lyricLines } = deriveSharedCohortBeatsAndLyrics(input.timeline);
  const fps = input.fps;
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
        source: shot.kind === "prerendered_clip" ? "seedance_mock" : shot.template_id,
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
      source: input.presetId,
      dynamic: true,
      style_id: input.presetId,
    });
  }

  const cutCount = Math.min(Math.max(1, shots.length), beats.length, 8);
  const requiredCuts = Array.from({ length: cutCount }, (_, idx) => ({
    id: `cut-${idx + 1}`,
    beat_time: beats[idx]!,
    design_offset_ms: 0,
    is_climax: idx === Math.floor(cutCount / 2),
    shot_id: shots[idx % shots.length]!.id,
  }));
  const musicAccents = requiredCuts.map((cut, idx) => ({
    id: `accent-${idx + 1}`,
    beat_time: cut.beat_time,
    type: "cut" as const,
  }));

  const models = [
    { role: "code", id: "avs-code-motion", version: "1.0.0" },
    { role: "renderer", id: "avs-offline", version: "1.0.0" },
    ...(input.evalMode === "C" ? [{ role: "video", id: "seedance-offline-mock", version: "1.0.0" }] : []),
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

  const draft = {
    schema_version: "mv_eval_bundle.v1" as const,
    synthetic: input.synthetic,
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
    active_box: [0, 0, 1920, 1080] as [number, number, number, number],
    beats,
    music_accents: musicAccents,
    required_cuts: requiredCuts,
    required_motion: [],
    rendered_events: null,
    sync_anchors: [],
    shots,
    framing_targets: [],
    protected_regions: [],
    ui_regions: [],
    subject_refs: [],
    style_boards: [],
    lyrics: {
      language: input.timeline.lyrics.language ?? "zh-CN",
      layout_version: "layout.1.0.0",
      lines: lyricLines,
      layouts: null,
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
  return checkBundle(draft);
}

function didRevisionImprove(
  previous: MvMatrixRevisionHistoryEntry,
  current: MvMatrixRevisionHistoryEntry,
): boolean {
  if (current.eval_l0_result === "pass" && previous.eval_l0_result !== "pass") return true;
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
    this.scheduler = options.scheduler ?? new MvMatrixScheduler({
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

      // Prepare variant plan list (default: B1 + B2 + B3 + C1 differentiated matrix).
      const plans: MvMatrixVariantPlanInput[] = (input.variants && input.variants.length > 0)
        ? [...input.variants]
        : MV_MATRIX_DEFAULT_PRESETS.map(preset_id => ({ preset_id, delivery_aspect: "16:9" as const }));

      const seenVariantKeys = new Set<string>();
      const seenDirectionIds = new Set<string>();
      const preparedVariants: Array<{
        plan: MvMatrixVariantPlanInput;
        record: MvMatrixVariantRecord;
      }> = [];

      this.store.transaction(() => {
        for (let idx = 0; idx < plans.length; idx++) {
          const plan = plans[idx]!;
          const preset = MV_MATRIX_PRESETS[MvMatrixPresetId.parse(plan.preset_id)];
          const deliveryAspect = MvMatrixDeliveryAspect.parse(plan.delivery_aspect ?? "16:9");
          const deliverySpec = resolveMvMatrixDeliverySpec(deliveryAspect);
          const rawKey = plan.variant_key ?? `${preset.variant_key}_${deliverySpec.profile_code.toLowerCase()}`;
          const variantKey = sanitizeSafeToken(rawKey, 48);
          if (seenVariantKeys.has(variantKey)) {
            throw new PlatformError("VALIDATION_FAILED", `同一批次内存在重复变体键：${variantKey}`, "为每个变体指定唯一 variant_key。", 422);
          }
          seenVariantKeys.add(variantKey);

          let directionId = preset.direction_id;
          if (seenDirectionIds.has(directionId)) {
            directionId = `${preset.direction_id}_${variantKey}`.slice(0, 64);
          }
          seenDirectionIds.add(directionId);

          const existingRow = this.store.db.prepare(
            "SELECT * FROM mv_matrix_variants WHERE batch_id=? AND variant_key=?",
          ).get(batchId, variantKey) as Record<string, unknown> | undefined;

          if (existingRow) {
            preparedVariants.push({ plan, record: parseVariantRow(existingRow) });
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
          preparedVariants.push({ plan, record: this.getVariant(variantId)! });
        }
      });

      const evalSegmentId = input.evalSegmentId ?? `${sanitizeSafeToken(input.songId, 32)}_${sanitizeSafeToken(input.versionId, 32)}@0-30`;
      const totalBatchVariants = preparedVariants.length;

      // W1-P2 + W1-P3: Dispatch all variants concurrently under global max 2 / per-song <= 2 scheduler.
      const finalVariants = await Promise.all(
        preparedVariants.map(({ plan, record }) =>
          this.runVariantLifecycle({
            batchId: batchId!,
            blindBatchId: effectiveBlindBatchId,
            evalSegmentId,
            totalBatchVariants,
            plan,
            variant: record,
            timeline,
            timelineRelpath,
            timelineSha,
            fps,
            maxRevisions,
            runEval,
            syntheticEval,
            verifyMedia,
          }),
        ),
      );

      const passedCount = finalVariants.filter(v => v.status === "passed" || v.status === "approved").length;
      const batchStatus: MvMatrixBatchSummary["status"] =
        passedCount === finalVariants.length ? "completed"
          : passedCount > 0 ? "partial_failed"
            : "failed";

      this.store.db.prepare("UPDATE mv_matrix_batches SET status=?, updated_at=? WHERE batch_id=?")
        .run(batchStatus, new Date().toISOString(), batchId);

      return {
        batch: this.getBatch(batchId)!,
        variants: finalVariants,
        timeline,
        timeline_sha256: timelineSha,
        timeline_cache_hit: analysis.cache_hit,
        blind_batch_id: effectiveBlindBatchId,
      };
    });
  }

  private async runVariantLifecycle(ctx: {
    batchId: string;
    blindBatchId: string | null;
    evalSegmentId: string;
    totalBatchVariants: number;
    plan: MvMatrixVariantPlanInput;
    variant: MvMatrixVariantRecord;
    timeline: MusicTimelineV1;
    timelineRelpath: string;
    timelineSha: string;
    fps: AvsFps;
    maxRevisions: number;
    runEval: boolean;
    syntheticEval: boolean;
    verifyMedia: boolean;
  }): Promise<MvMatrixVariantRecord> {
    const { variant, plan, timeline, timelineRelpath, timelineSha, fps } = ctx;
    const preset = MV_MATRIX_PRESETS[variant.preset_id];
    const history: MvMatrixRevisionHistoryEntry[] = [...variant.history];
    let rework: MvMatrixReworkAdjustment | null = null;
    let evalAttempt = 0;
    let priorSampleId: string | null = null;
    let priorEfficiencyAttempts: MvEvalRecordV1["efficiency"]["attempts"] = [];

    for (let rev = 1; rev <= ctx.maxRevisions; rev++) {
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

      // Concurrency-capped render + Seedance + receipt ingest slot (global <= 2, per-song <= 2).
      const renderStep = await this.scheduler.schedule(
        variant.song_id,
        `${ctx.batchId}:${variant.variant_key}:rev-${rev}`,
        async () => {
          const clips: SeedanceClip[] = [];
          if (preset.render_mode === "hybrid_composite") {
            const clipShotIds = resolveHybridCompositeClipShotIds(timeline, plan.hybrid_clip_shot_ids);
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
              const sec = timeline.sections[sectionIdx];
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
              await seedance.poll(submitted.task_id);
              const clip = await seedance.fetch(submitted.task_id);
              clips.push(clip);
            }
          }

          const jobId = sanitizeSafeToken(`mvj_${ctx.batchId.slice(-10)}_${variant.variant_key}_r${rev}`, 64);
          const idempotencyKey = `mvm:${ctx.batchId}:${variant.variant_key}:rev-${rev}`;
          const built = buildMvMatrixVariantJob({
            job_id: jobId,
            project_id: variant.project_id,
            idempotency_key: idempotencyKey,
            preset_id: variant.preset_id,
            delivery_aspect: variant.delivery_aspect,
            timeline,
            timeline_relpath: timelineRelpath,
            timeline_sha256: timelineSha,
            fps,
            final_output_relpath: revDir.finalOutputRelpath,
            clean_output_relpath: revDir.cleanOutputRelpath,
            preview_thumbnail_relpath: revDir.previewThumbnailRelpath,
            preview_sheet_relpath: revDir.previewSheetRelpath,
            ...(clips.length > 0 ? { clips } : {}),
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
            timeline,
            timelineSha256: timelineSha,
            receiptRaw: renderRes.receipt_raw ?? renderRes.receipt,
            cliExitCode: renderRes.exit_code,
            verifyMedia: ctx.verifyMedia,
          });

          return { job: built.job, jobSha256, ingestRes };
        },
      );

      const renderWallSec = (Date.now() - startedAt) / 1000;
      const { job, jobSha256, ingestRes } = renderStep;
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
          eval_sample_id: null,
          eval_record_id: null,
          eval_l0_result: "fail",
          eval_l0_action: "rework",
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
          timeline,
        });
        continue;
      }

      // If eval is disabled (pure W1-P2 render/ingest run), finish cleanly on ingest ok/needs_review.
      if (!ctx.runEval || !ctx.blindBatchId) {
        const passed = ingestRes.status === "ok";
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
          eval_sample_id: null,
          eval_record_id: null,
          eval_l0_result: null,
          eval_l0_action: null,
          failed_checks_count: ingestRes.rework_shots.length,
          open_events_count: ingestRes.rework_shots.length,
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
          timeline,
        });
        continue;
      }

      // W1-P3: Direct Stage 1 `mv-eval` registration + QC evaluation on MvLedger.
      this.updateVariantStatus(variant.variant_id, "evaluating", { revision: rev });
      evalAttempt += 1;
      const sampleId = `${ctx.batchId}_${variant.variant_key}_r${rev}`;
      const evalSeed = (deterministicIntSeed(`${ctx.batchId}:${variant.variant_key}:eval`) + (rework?.seed_offset ?? 0)) % 2147483647;
      const bundle = buildMvEvalBundleForVariant({
        batchId: ctx.batchId,
        blindBatchId: ctx.blindBatchId,
        segmentId: ctx.evalSegmentId,
        toolLockId: this.toolLockId,
        synthetic: ctx.syntheticEval,
        taskId: variant.eval_task_id ?? `task_${ctx.batchId}_${variant.variant_key}`,
        sampleId,
        priorSampleId,
        attempt: evalAttempt,
        directionId: variant.direction_id,
        directionLabel: variant.direction_label,
        evalMode: preset.eval_mode,
        presetId: variant.preset_id,
        seed: evalSeed,
        fps,
        timeline,
        job,
        finalVideoSha256: finalMv.sha256,
        cleanVideoRelpath: cleanMv ? revDir.cleanOutputRelpath : revDir.finalOutputRelpath,
        cleanVideoSha256: cleanMv ? cleanMv.sha256 : finalMv.sha256,
        priorEfficiencyAttempts,
        renderWallSec,
      });

      await this.ledger.write("register_sample", {
        event_id: `mvm-reg-${sampleId}-${randomUUID().slice(0, 8)}`,
        payload: {
          batch_size: ctx.totalBatchVariants,
          video: revDir.finalOutputRelpath,
          artifact_sha256: finalMv.sha256,
          bundle,
        },
      });
      await this.ledger.write("submit_qc_receipt", {
        event_id: `mvm-qc-${sampleId}-${randomUUID().slice(0, 8)}`,
        payload: {
          sample_id: sampleId,
          run: true,
        },
      });

      const evalRecord = this.loadEvalRecordForSample(sampleId);
      if (!evalRecord) {
        throw new PlatformError("GRAPH_CONFLICT", `mv-eval 回执提交后未找到样本记录：${sampleId}`, "检查 mv-eval 账本一致性。", 409);
      }
      priorSampleId = sampleId;
      priorEfficiencyAttempts = evalRecord.efficiency.attempts;

      const failedChecks = evalRecord.l0.checks.filter(c => c.result === "fail");
      const openEvents = evalRecord.l0.events.filter(e => e.disposition === "open");
      const l0Result: "pass" | "fail" | "pending" = evalRecord.l0.result ?? "pending";
      const l0Action = evalRecord.l0.action;
      const offlineScore = evalRecord.l1?.offline_score ?? null;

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
        eval_sample_id: sampleId,
        eval_record_id: evalRecord.record_id,
        eval_l0_result: l0Result,
        eval_l0_action: l0Action,
        failed_checks_count: failedChecks.length,
        open_events_count: openEvents.length,
        eval_offline_score: offlineScore,
        rework_actions: rework?.applied_actions ?? [],
        recorded_at: new Date().toISOString(),
      };
      history.push(entry);

      let terminalStatus: MvMatrixVariantRecord["status"] | null = null;
      let stopReason: string | null = null;

      if (l0Result === "pass" && l0Action === "none") {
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
        eval_record_id: evalRecord.record_id,
        eval_l0_result: l0Result,
        eval_l0_action: l0Action,
        eval_offline_score: offlineScore,
        stop_reason: stopReason,
        history,
      });

      if (terminalStatus !== null) break;

      // Targeted deterministic rework for ONLY this failing variant.
      rework = planMvMatrixReworkAdjustment({
        presetId: variant.preset_id,
        nextRevision: rev + 1,
        previous: rework,
        qaReworkShots: ingestRes.rework_shots,
        failedCheckIds: failedChecks.map(c => c.id),
        errorCodes: failedChecks.flatMap(c => c.error_codes),
        attributionRefs: evalRecord.attribution.map(a => a.ref),
        timeline,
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
      job_sha256: string;
      receipt_relpath: string;
      receipt_sha256: string | null;
      final_mv_material_id?: string | null;
      final_mv_sha256?: string | null;
      clean_mv_material_id?: string | null;
      clean_mv_sha256?: string | null;
      cover_material_id?: string | null;
      cover_sha256?: string | null;
      eval_sample_id?: string | null;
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
