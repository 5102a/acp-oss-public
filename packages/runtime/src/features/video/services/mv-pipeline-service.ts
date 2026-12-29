import { requireMvPreflight } from "../../autopilot/mv/preflight.ts";
import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { CreateMvCastConfirmationInput, MvCastConfirmation } from "@acp/contract/video";
import { legacyWindowCues } from "./mv-window-cues.ts";
import { planVideoStageDimensions } from "@acp/adapter-comfyui";
import {
  AVS_RESOLUTION_BY_ASPECT, CloseMvRunInput, MV_EDITS_NOT_APPLIED_FIX, MV_RUN_CLOSURE_LABELS, MvRunClosure, mvLeaseScope,
  CreateMvClipSelectionInput, CreateMvSampleConfirmationInput, CreateMvStoryboardConfirmationInput, MV_CAPS, MV_PAGE_ACTOR, MV_REJECT_REASON_LABELS, MV_STAGE_KEYS, MV_STAGE_LABELS,
  MV_STAGE_OWNERS, MV_STALL_MINUTES, MvAspectView, MvClip, MvClipSelection, MvClipSetView, MvDraft, MvDraftListResponse, MvEstimate, MvPipelineView, MvSampleApproval,
  MvSampleConfirmation, MvSampleShot, MvSampleView, MvStageView, MvStoryboardConfirmation, MvStoryboardEdits, MvStoryboardShot, MvStoryboardView, PlatformError, PutMvProgressInput,
  PutMvStoryboardEditsInput, PutMvStoryboardInput, RecordMvDraftInput, RegisterMvClipsInput, RegisterMvSampleInput, mvAspectOfTag, mvAspectTag, mvDraftPlatformOf, mvEditsNotAppliedMessage, mvLipSyncShotWarnings, mvPaidShotId, mvUnappliedLipSyncEdits,
  type PaidCapsEntry, type MVAspectRatio, type MvAspectTag, type MvAspectUsage, type MvRejectReason, type MvShotWarning, type ErrorCode, type MvStageKey, type MvStoryboardShotEdit, type MusicMvCandidateSummary, type Song, type SongMVConfirmation, type GraphNode,
} from "@acp/contract";
import type { RuntimeService } from "../../../store.ts";
import { SongService } from "../../../music/song-service.ts";
import type { SingerService } from "../../../assets/singer-service.ts";
import { SongMVConfirmationService } from "./song-mv-confirmation-service.ts";
import { estimateDigest, mvEstimate, readMvCoinHistory } from "./mv-estimate.ts";
import { coinsOfNodeRuns } from "../../../execution/coin-history.ts";
import { paidGateFor } from "../../../execution/paid-submission-gate.ts";
import { MV_STAGE_STRIDE, mvSampleFacts, sampleGateReceipt } from "../execution/mv-final-stage.ts";
import type { AutomaticMvProgress } from '../execution/automatic-mv.ts';
import { verifyPreparedStoryboard } from "../../autopilot/mv/prepared-plan.ts";
import { SqliteAutopilotStore } from "../../autopilot/store.ts";
import { mvUnappliedVisualEdits } from "@acp/contract/video";

const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const canonical = (value: unknown): string => JSON.stringify(value, (_key, item) => item && typeof item === "object" && !Array.isArray(item)
  ? Object.fromEntries(Object.entries(item as Record<string, unknown>).filter(([, v]) => v !== undefined).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : item);
const refuse = (message: string, fix: string): never => { throw new PlatformError("TASK_NOT_RUNNABLE", message, fix, 409); };
const stale = (message: string): never => { throw new PlatformError("GRAPH_CONFLICT", message, "刷新页面，确认最新的内容后再操作。", 409); };
const invalid = (message: string, fix: string): never => { throw new PlatformError("VALIDATION_FAILED", message, fix, 422); };
const conflict = (code: ErrorCode, message: string, fix: string): never => { throw new PlatformError(code, message, fix, 409); };
const corrupt = (message: string): never => { throw new PlatformError("GRAPH_CONFLICT", message, "MV 流水线记录只追加不改写；从备份恢复原表行。", 409); };
function json<T = any>(text: unknown, what: string): T { try { return JSON.parse(String(text)) as T; } catch { return corrupt(`${what}记录已损坏`); } }
function parse<T>(schema: { safeParse(value: unknown): { success: true; data: T } | { success: false; error: { issues: Array<{ path: ReadonlyArray<PropertyKey>; message: string }> } } }, raw: unknown, hint: string): T {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new PlatformError("VALIDATION_FAILED", parsed.error.issues.map(issue => `${issue.path.join(".")}: ${issue.message}`).join("; "), hint, 400);
  return parsed.data;
}

/** The aspect of a path segment (`9x16` / `16x9`). */
export function aspectOfParam(tag: string): MVAspectRatio {
  if (tag !== "9x16" && tag !== "16x9") throw new PlatformError("VALIDATION_FAILED", `画幅只能是 9x16 或 16x9，收到 ${tag}`, "9x16 是抖音竖屏，16x9 是 B 站横屏。", 400);
  return mvAspectOfTag(tag);
}

type RunRow = { song_id: string; aspect: string; project_id: string; version_id: string; mv_project_id: string | null; run_root: string | null; singer_subject_id: string | null; phase: string;
  progress_json: string; proposal_json: string | null; proposal_at: string | null; created_at: string; updated_at: string };
type StoryboardRow = { storyboard_id: string; song_id: string; aspect: MVAspectRatio; version_id: string; plan_digest: string; estimate_digest: string; summary_json: string; estimate_json: string; created_at: string };
type StoryboardConfirmationRow = { confirmation_id: string; storyboard_id: string; song_id: string; aspect: string; plan_digest: string; estimate_digest: string; actor_json: string; created_at: string };
type SampleRow = { sample_id: string; song_id: string; aspect: string; version_id: string; plan_digest: string; sample_digest: string; mv_project_id: string; mv_material_id: string; mv_sha256: string; summary_json: string; created_at: string };
type SampleConfirmationRow = { confirmation_id: string; sample_id: string; song_id: string; aspect: string; sample_digest: string; decision: string; rejected_shots_json: string; reasons_json: string; note: string | null; actor_json: string; created_at: string };
type ApprovalRow = { approval_id: string; shot_id: string; final_width: number; final_height: number };
type ClipSetRow = { clip_set_id: string; song_id: string; aspect: string; mv_sha256: string; mv_project_id: string; clips_digest: string; clips_json: string; created_at: string };
type ClipSelectionRow = { selection_id: string; clip_set_id: string; song_id: string; aspect: string; selected_json: string; actor_json: string; created_at: string };
type DraftRow = { draft_record_id: string; song_id: string; aspect: string; platform: string; item: string; mv_sha256: string; material_sha256: string; state: string; platform_draft_id: string | null;
  draft_url: string | null; screenshot_material_id: string | null; reason: string; created_at: string };
type EditsRow = { edits_id: string; song_id: string; aspect: string; storyboard_id: string; plan_digest: string; shots_json: string; note: string | null; status: string; actor: string; created_at: string; updated_at: string };
type ClosureRow = { closure_id: string; song_id: string; aspect: string; reason: string; note: string; user_words: string; superseded_by: string | null; closed_by: string; created_at: string };

export interface MvPipelineOptions { singers?: SingerService; now?: () => number; automatic?: boolean }

/**
 * The full-MV pipeline records (docs/product-spec.md section 3, 2.6 and 7.2). Per song and aspect: the agent's progress, the frozen storyboard with its cost estimate, the
 * sample MV, the short clips and the platform drafts; and the user's decisions on them (storyboard, sample MV, clip ticks), which are written only by the web page buttons
 * (api/human-only.ts) with the fixed page identity. Everything is append-only except the progress row. Nothing here generates anything or talks to a provider.
 */
export class MvPipelineService {
  private readonly now: () => number;
  constructor(private readonly runtime: RuntimeService, private readonly options: MvPipelineOptions = {}) { this.now = options.now ?? (() => Date.now()); }
  private get db(): DatabaseSync { return this.runtime.getStore().db; }
  hasTables(): boolean {
    const names = ["mv_runs", "mv_storyboards", "mv_storyboard_confirmations", "mv_sample_proposals", "mv_sample_confirmations", "mv_sample_approvals", "mv_clip_sets", "mv_clip_selections", "mv_drafts"];
    const row = this.db.prepare(`SELECT COUNT(*) n FROM sqlite_master WHERE type='table' AND name IN (${names.map(() => '?').join(',')})`).get(...names);
    return Number(row?.n) === names.length;
  }
  private ready(): void { if (!this.hasTables()) throw new PlatformError("ADAPTER_UNAVAILABLE", "MV 流水线持久层未迁移", "应用版本化迁移 0054 后使用 MV 流水线接口。", 503); }
  private iso(): string { return new Date(this.now()).toISOString(); }
  /** created_at strictly increases per (table, song, aspect) so "newest" never depends on rowid ties. */
  private stamp(table: string, songId: string, aspect: MVAspectRatio): string {
    const newest = (this.db.prepare(`SELECT MAX(created_at) AS at FROM ${table} WHERE song_id=? AND aspect=?`).get(songId, aspect) as { at: string | null }).at;
    const now = this.iso();
    return newest && newest >= now ? new Date(Date.parse(newest) + 1).toISOString() : now;
  }

  /** The song, which must have a human finalization on `versionId` (every H3/paid MV artifact belongs to the finalized version). */
  private song(songId: string, versionId?: string): Song {
    const song = new SongService(this.runtime).get(songId);
    if (this.runtime.getProject(song.project_id).status !== "active") refuse("歌曲所属项目不是活动状态", "恢复项目后再继续 MV。");
    if (!song.finalization || song.finalization.kind !== "human" || !song.finalized_version_id) return refuse("这首歌还没有真人定稿", "先试听后「确认定稿」；MV 只做当前定稿版本。");
    if (versionId !== undefined && song.finalized_version_id !== versionId) return stale("MV 针对的不是当前定稿版本");
    return song;
  }

  /** Allows external finished songs (`MVExternalSourceLock`, `human_finalized: false`) for zero-paid AVS offline MV runs. */
  private songForStoryboard(songId: string, input: Pick<PutMvStoryboardInput, "version_id" | "render_mode" | "execution_backend" | "lip_sync_mode" | "external_source_lock">): { song: Song; versionId: string; isExternal: boolean } {
    const isOffline = input.render_mode === "code_motion" || input.execution_backend === "avs_local";
    if (!input.external_source_lock) {
      const song = this.song(songId, input.version_id);
      return { song, versionId: song.finalized_version_id!, isExternal: false };
    }
    if (!isOffline) {
      refuse("外部成品歌当前仅放行零付费离线 AVS 流程", "设置离线渲染模式与 execution_backend=avs_local。");
    }
    if (input.lip_sync_mode === "sing" && !input.external_source_lock.vocal) {
      invalid("外部单轨成品歌未提供人声分轨，不支持 lip_sync_mode=sing", "改为 lip_sync_mode=none 或 ambient（免口型氛围叙事模式）。");
    }
    if (input.external_source_lock.song_id !== songId) {
      invalid("external_source_lock.song_id 与目标歌曲不一致", "使用与当前歌曲匹配的 MVExternalSourceLock。");
    }
    const song = new SongService(this.runtime).get(songId);
    if (this.runtime.getProject(song.project_id).status !== "active") refuse("歌曲所属项目不是活动状态", "恢复项目后再继续 MV。");
    return { song, versionId: input.version_id, isExternal: true };
  }

  /** Resolves the song for existing storyboards/samples, allowing external offline AVS runs without human finalization. */
  private songForExisting(songId: string, storyboardSummary?: { render_mode?: string; execution_backend?: string; external_source?: boolean } | null): Song {
    if (storyboardSummary?.external_source && storyboardSummary.execution_backend === "avs_local") {
      const song = new SongService(this.runtime).get(songId);
      if (this.runtime.getProject(song.project_id).status !== "active") refuse("歌曲所属项目不是活动状态", "恢复项目后再继续 MV。");
      return song;
    }
    return this.song(songId);
  }

  // ---- progress -----------------------------------------------------------------------------------------------------------------------
  private runRow(songId: string, aspect: MVAspectRatio): RunRow | undefined {
    return this.db.prepare("SELECT * FROM mv_runs WHERE song_id=? AND aspect=?").get(songId, aspect) as RunRow | undefined;
  }
  private touchRun(song: Song, aspect: MVAspectRatio, patch: { version_id?: string; mv_project_id?: string | null; run_root?: string | null; singer_subject_id?: string | null; phase?: string; progress?: Record<string, unknown> }): void {
    const now = this.iso();
    const versionId = patch.version_id ?? song.finalized_version_id;
    if (!versionId) refuse("缺少 MV 版本 ID", "传入 version_id 或先定稿歌曲。");
    this.db.prepare(`INSERT INTO mv_runs (song_id,aspect,project_id,version_id,mv_project_id,run_root,singer_subject_id,phase,progress_json,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(song_id,aspect) DO UPDATE SET version_id=excluded.version_id, project_id=excluded.project_id,
        mv_project_id=COALESCE(excluded.mv_project_id, mv_project_id), run_root=COALESCE(excluded.run_root, run_root), singer_subject_id=COALESCE(excluded.singer_subject_id, singer_subject_id),
        phase=CASE WHEN ? THEN excluded.phase ELSE phase END, progress_json=CASE WHEN ? THEN
          CASE WHEN json_type(mv_runs.progress_json,'$.automatic')='object' THEN json_set(excluded.progress_json,'$.automatic',json_extract(mv_runs.progress_json,'$.automatic')) ELSE excluded.progress_json END
          ELSE progress_json END, updated_at=excluded.updated_at`)
      .run(song.song_id, aspect, song.project_id, versionId!, patch.mv_project_id ?? null, patch.run_root ?? null, patch.singer_subject_id ?? null,
        patch.phase ?? "awaiting_storyboard_confirmation", canonical(patch.progress ?? {}), now, now, patch.phase !== undefined ? 1 : 0, patch.progress !== undefined ? 1 : 0);
  }
  /** The agent reports where it is (best effort). Each report is a heartbeat: the stall mark counts from the last one. */
  putProgress(songId: string, tag: string, raw: unknown): MvAspectView {
    this.ready();
    const aspect = aspectOfParam(tag), input = parse(PutMvProgressInput, raw, "请求体见 PutMvProgressInput。"), song = this.song(songId, input.version_id);
    this.touchRun(song, aspect, { mv_project_id: input.mv_project_id, run_root: input.run_root, singer_subject_id: input.singer_subject_id, phase: input.phase,
      progress: { sample: input.sample, final: input.final, note: input.note } });
    return this.aspectView(song, aspect);
  }
  /** Called by the proposal service in the same transaction as the legacy mv:<song_id> run: the per-aspect proposal summary. */
  recordProposal(song: Song, aspect: MVAspectRatio, summary: MusicMvCandidateSummary): void {
    if (!this.hasTables()) return;
    this.runtime.assertProjectWritable(song.project_id);
    this.touchRun(song, aspect, {});
    this.db.prepare("UPDATE mv_runs SET proposal_json=?, proposal_at=?, phase='proposed', updated_at=? WHERE song_id=? AND aspect=?").run(canonical(summary), this.iso(), this.iso(), song.song_id, aspect);
  }

  // ---- storyboard ---------------------------------------------------------------------------------------------------------------------
  private storyboardRows(songId: string, aspect: MVAspectRatio, latestOnly = false): StoryboardRow[] {
    return this.db.prepare("SELECT * FROM mv_storyboards WHERE song_id=? AND aspect=? ORDER BY created_at DESC, rowid DESC" + (latestOnly ? " LIMIT 1" : "")).all(songId, aspect) as StoryboardRow[];
  }
  private storyboardConfirmation(storyboardId: string): MvStoryboardConfirmation | null {
    const row = this.db.prepare("SELECT * FROM mv_storyboard_confirmations WHERE storyboard_id=?").get(storyboardId) as StoryboardConfirmationRow | undefined;
    if (!row) return null;
    const saved = json<{ review?: unknown; actor?: unknown }>(row.actor_json, "分镜确认");
    return MvStoryboardConfirmation.parse({ ...(saved.review ? { review: saved.review } : {}), confirmation_id: row.confirmation_id, storyboard_id: row.storyboard_id, song_id: row.song_id, aspect: row.aspect, plan_digest: row.plan_digest,
      estimate_digest: row.estimate_digest, actor: saved.actor ?? saved, created_at: row.created_at });
  }
  private storyboardView(row: StoryboardRow, current: boolean, includeDetails = true): MvStoryboardView {
    const summary = json(row.summary_json, "分镜"), estimate = MvEstimate.parse(json(row.estimate_json, "费用估算"));
    const seen = new Set<string>();
    const keyframe_history = includeDetails && summary.preparation ? this.storyboardRows(row.song_id, row.aspect).filter(previous => previous.version_id === row.version_id).flatMap(previous => {
      const old = json<Pick<PutMvStoryboardInput, "run_root" | "shots">>(previous.summary_json, "历史分镜");
      return old.run_root !== summary.run_root ? [] : old.shots.flatMap(shot => {
        const key = `${shot.id}:${shot.keyframe?.material_id}`;
        if (!shot.keyframe || seen.has(key)) return [];
        seen.add(key); return [{ shot_id: shot.id, ...shot.keyframe, created_at: previous.created_at }];
      });
    }) : undefined;
    return MvStoryboardView.parse({ storyboard_id: row.storyboard_id, song_id: row.song_id, aspect: row.aspect, version_id: row.version_id, plan_digest: row.plan_digest, plan_version: summary.plan_version,
      scope: summary.scope, duration_seconds: summary.duration_seconds, run_root: summary.run_root, mv_project_id: summary.mv_project_id, singer: summary.singer,
      ...(summary.site ? { site: summary.site } : {}),
      ...(summary.execution_backend ? { execution_backend: summary.execution_backend } : {}),
      ...(summary.render_mode ? { render_mode: summary.render_mode } : {}),
      ...(summary.lip_sync_mode ? { lip_sync_mode: summary.lip_sync_mode } : {}),
      ...(summary.external_source !== undefined ? { external_source: Boolean(summary.external_source) } : {}),
      ...(summary.qa_summary ? { qa_summary: summary.qa_summary } : {}),
      sample: summary.sample, final: summary.final, shots: summary.shots, preparation: summary.preparation, keyframe_history, lip_sync: summary.lip_sync, estimate, estimate_digest: row.estimate_digest, created_at: row.created_at, current, confirmation: this.storyboardConfirmation(row.storyboard_id),
      mv_type: summary.mv_type, window: summary.window, vocal_segments: summary.vocal_segments, lyric_cues: summary.lyric_cues ?? legacyWindowCues(this.runtime, { ...row, run_root: summary.run_root, window: summary.window }), cast_confirmation: this.castConfirmation(row.storyboard_id), edits: this.pendingEditsOf(row, summary) });
  }
  private castConfirmation(storyboardId: string): MvCastConfirmation | null {
    const row = this.db.prepare("SELECT * FROM mv_cast_confirmations WHERE storyboard_id=?").get(storyboardId) as { actor_json: string; [key: string]: unknown } | undefined;
    if (!row) return null;
    const { actor_json, ...record } = row;
    return MvCastConfirmation.parse({ ...record, actor: json(actor_json, "人物与场景确认") });
  }
  confirmCast(songId: string, tag: string, raw: unknown): MvCastConfirmation {
    this.ready();
    const aspect = aspectOfParam(tag), input = parse(CreateMvCastConfirmationInput, raw, "只允许提交页面上人物与场景对应的 plan_digest。");
    const [latest] = this.storyboardRows(songId, aspect, true);
    if (!latest) return refuse("人物与场景还没有准备好", "等准备完成后在人物与场景页查看并确认。");
    const summary = json<{ render_mode?: string; execution_backend?: string; external_source?: boolean }>(latest.summary_json, "分镜");
    const song = this.songForExisting(songId, summary);
    if (latest.plan_digest !== input.plan_digest || (!(summary.external_source && summary.execution_backend === "avs_local") && latest.version_id !== song.finalized_version_id)) return stale("人物与场景对应的方案或定稿版本已变化");
    const existing = this.castConfirmation(latest.storyboard_id);
    if (existing) return existing;
    this.runtime.assertProjectWritable(song.project_id);
    if (this.aspectView(song, aspect).closure) return refuse("这次 MV 已结束，不能再确认人物与场景", "查看保留的制作记录，重做需新建制作。");
    const record = MvCastConfirmation.parse({ confirmation_id: `mvcast_${randomUUID()}`, storyboard_id: latest.storyboard_id, song_id: songId, aspect, plan_digest: latest.plan_digest, actor: MV_PAGE_ACTOR, created_at: this.iso() });
    this.db.prepare("INSERT INTO mv_cast_confirmations (confirmation_id,storyboard_id,song_id,aspect,plan_digest,actor_json,created_at) VALUES (?,?,?,?,?,?,?)")
      .run(record.confirmation_id, record.storyboard_id, songId, aspect, record.plan_digest, JSON.stringify(record.actor), record.created_at);
    return record;
  }
  /** The newest storyboard of the aspect with the user's confirmation, or null. */
  storyboard(songId: string, tag: string, includeDetails = true): MvStoryboardView | null {
    if (!this.hasTables()) return null;
    const [latest] = this.storyboardRows(songId, aspectOfParam(tag), true);
    return latest ? this.storyboardView(latest, true, includeDetails) : null;
  }

  /** The agent pushes the frozen plan; the Runtime plans the final size and estimates the cost from history, and stores both for the user to confirm. */
  putStoryboard(songId: string, tag: string, raw: unknown): MvStoryboardView {
    this.ready();
    const aspect = aspectOfParam(tag), input = parse(PutMvStoryboardInput, raw, "请求体见 PutMvStoryboardInput。");
    const { song, versionId, isExternal } = this.songForStoryboard(songId, input);
    const isOffline = input.render_mode === "code_motion" || input.execution_backend === "avs_local";
    verifyPreparedStoryboard(this.runtime, songId, aspect, input);
    const [latest] = this.storyboardRows(songId, aspect, true);
    if (latest && latest.plan_digest === input.plan_digest) return this.storyboardView(latest, true);
    const ids = input.shots.map(shot => shot.id);
    if (new Set(ids).size !== ids.length) invalid("分镜里镜头编号重复", "每个镜头编号只能出现一次。");
    for (const shot of input.shots) if (shot.keyframe) {
      const material = this.runtime.getMaterialV2(shot.keyframe.material_id);
      if (material.type_id !== "image" || !material.mime_type.startsWith("image/") || material.sha256 !== shot.keyframe.sha256)
        invalid(`镜头 ${shot.id} 的首帧类型或 SHA 不符`, "核对方案中登记的首帧图片。");
    }
    if (input.singer && this.options.singers) {
      const { card } = this.options.singers.ready(input.singer.subject_id);
      if (card.version !== input.singer.card_version) invalid(`歌手 ${input.singer.name} 的人物规范卡已是第 ${card.version} 版，方案按第 ${input.singer.card_version} 版写`, "按最新的人物规范卡重新写方案。");
    }
    let final: { width: number; height: number };
    if (isOffline) {
      const expected = AVS_RESOLUTION_BY_ASPECT[aspect];
      if (input.sample.width !== expected.width || input.sample.height !== expected.height) {
        invalid(`AVS 目标画幅 ${aspect} 尺寸须为 ${expected.width}x${expected.height}，实际为 ${input.sample.width}x${input.sample.height}`, "设置与 aspect 对应的标准交付分辨率（16:9 为 1920x1080，9:16 为 1080x1920）。");
      }
      final = { width: expected.width, height: expected.height };
    } else {
      // Every shot is generated once at ~1MP and the approved sample IS the final, so the planned final size must equal the sample size (an older ~0.5MP plan is refused here, before the user confirms anything).
      try { const size = planVideoStageDimensions(input.sample.width, input.sample.height, "final", MV_STAGE_STRIDE); final = { width: size.width, height: size.height }; }
      catch (error) { return invalid(`样片尺寸 ${input.sample.width}x${input.sample.height} 规划不出成片尺寸：${(error as Error).message}`, "样片须是约 1MP（短边 768，如 9:16 是 768x1344）并按 32 对齐。"); }
      if (final.width !== input.sample.width || final.height !== input.sample.height)
        invalid(`样片尺寸 ${input.sample.width}x${input.sample.height} 不是约 1MP 的规划尺寸 ${final.width}x${final.height}：样片即成片，两者必须相同`, "按规划尺寸生成样片（9:16 是 768x1344，16:9 是 1344x768）。");
    }
    this.assertEditsApplied(latest, input.shots);
    // The lip-sync warnings are the Runtime's own result over the pushed shots and vocal segments (never the caller's list): confirmation reads this stored list.
    const lipSync = { ...input.lip_sync, shot_warnings: isOffline ? [] : mvLipSyncShotWarnings(input.shots, input.vocal_segments ?? null) };
    const history = isOffline || !input.runninghub_workflow_id || !input.site ? [] : readMvCoinHistory(this.db, input.runninghub_workflow_id, input.site);
    const estimate = mvEstimate({ ...input, final }, history);
    const row: StoryboardRow = { storyboard_id: `mvsb_${randomUUID()}`, song_id: songId, aspect, version_id: versionId, plan_digest: input.plan_digest, estimate_digest: estimateDigest(estimate),
      summary_json: canonical({ plan_version: input.plan_version, scope: input.scope, duration_seconds: input.duration_seconds, run_root: input.run_root, mv_project_id: input.mv_project_id, singer: input.singer, preparation: input.preparation,
        site: input.site, runninghub_workflow_id: input.runninghub_workflow_id,
        execution_backend: isOffline ? "avs_local" : input.execution_backend,
        render_mode: input.render_mode,
        lip_sync_mode: input.lip_sync_mode,
        external_source: isExternal,
        qa_summary: input.qa_summary,
        sample: input.sample, final, shots: input.shots, lip_sync: lipSync,
        mv_type: input.mv_type, window: input.window, vocal_segments: input.vocal_segments, lyric_cues: input.lyric_cues }),
      estimate_json: canonical(estimate), created_at: this.stamp("mv_storyboards", songId, aspect) };
    // The agent's new storyboard is its answer to the user's page edits of the previous one: those read `applied` from now on (same transaction as the new row).
    this.runtime.getStore().transaction(() => {
      this.db.prepare("INSERT INTO mv_storyboards (storyboard_id,song_id,aspect,version_id,plan_digest,estimate_digest,summary_json,estimate_json,created_at) VALUES (?,?,?,?,?,?,?,?,?)")
        .run(row.storyboard_id, row.song_id, row.aspect, row.version_id, row.plan_digest, row.estimate_digest, row.summary_json, row.estimate_json, row.created_at);
      if (this.hasEdits()) this.db.prepare("UPDATE mv_storyboard_edits SET status='applied', updated_at=? WHERE song_id=? AND aspect=? AND status='pending'").run(this.iso(), songId, aspect);
    });
    this.touchRun(song, aspect, { version_id: versionId, mv_project_id: input.mv_project_id, run_root: input.run_root, singer_subject_id: input.singer?.subject_id ?? null, phase: "awaiting_storyboard_confirmation", progress: {} });
    return this.storyboardView(row, true);
  }

  // ---- the user's per-shot edits of a storyboard (migration 0089; docs/product-spec.md 3.3) --------------------------------------------------------------
  /** Migration 0089; checked once (migrations run before any service is made). */
  private editsTable?: boolean;
  private hasEdits(): boolean { return this.editsTable ??= Boolean(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='mv_storyboard_edits'").get()); }
  private pendingEditsRow(storyboardId: string): EditsRow | undefined {
    return this.hasEdits() ? this.db.prepare("SELECT * FROM mv_storyboard_edits WHERE storyboard_id=? AND status='pending'").get(storyboardId) as EditsRow | undefined : undefined;
  }
  /**
   * The user's pending page edits of the previous storyboard are a work order: a new storyboard may only be pushed when every shot that still exists has the lip-sync the user set.
   * Removed shots and note-only edits count as handled (the agent answers a note in the plan itself).
   */
  private assertEditsApplied(previous: StoryboardRow | undefined, shots: MvStoryboardShot[]): void {
    const pending = previous ? this.pendingEditsRow(previous.storyboard_id) : undefined;
    if (!pending) return;
    const edits = json<MvStoryboardShotEdit[]>(pending.shots_json, "分镜修改");
    const missed = mvUnappliedLipSyncEdits(edits, shots);
    if (missed.length) conflict("MV_STORYBOARD_EDITS_NOT_APPLIED", mvEditsNotAppliedMessage(missed), MV_EDITS_NOT_APPLIED_FIX);
    const visual = mvUnappliedVisualEdits(edits, shots, previous ? json<{ shots: MvStoryboardShot[] }>(previous.summary_json, "分镜").shots : undefined);
    if (visual.length) conflict("MV_STORYBOARD_EDITS_NOT_APPLIED", visual.join("；"), MV_EDITS_NOT_APPLIED_FIX);
    const byId = new Map(shots.map(shot => [shot.id, shot]));
    const templateMissed = edits.flatMap(edit => {
      const shot = byId.get(edit.shot_id);
      if (!shot) return [];
      const issues: string[] = [];
      if (edit.render_strategy && (shot.kind === "prerendered_clip" ? "ai_video" : "code_motion") !== edit.render_strategy) {
        issues.push("镜头 " + edit.shot_id + " 未按指定来源重排");
      }
      if (edit.template_id !== undefined && shot.template_id !== edit.template_id) issues.push(`镜头 ${edit.shot_id} 没有应用指定模板 ${edit.template_id}`);
      if (edit.seed !== undefined && shot.seed !== edit.seed) issues.push(`镜头 ${edit.shot_id} 没有应用指定种子 ${edit.seed}`);
      if (edit.template_params !== undefined && canonical(shot.template_params ?? {}) !== canonical(edit.template_params)) issues.push(`镜头 ${edit.shot_id} 没有应用指定模板参数`);
      return issues;
    });
    if (templateMissed.length) conflict("MV_STORYBOARD_EDITS_NOT_APPLIED", templateMissed.join("；"), MV_EDITS_NOT_APPLIED_FIX);
  }
  /** The storyboard's shots with the user's lip-sync edits applied: what the page shows once the user toggled, and what the warnings are computed over. */
  private effectiveShots(shots: MvStoryboardShot[], edits: MvStoryboardShotEdit[]): MvStoryboardShot[] {
    const byShot = new Map(edits.map(edit => [edit.shot_id, edit]));
    return shots.map(shot => { const edit = byShot.get(shot.id); return { ...shot, lip_sync: edit?.lip_sync ?? shot.lip_sync, ...(edit?.person_asset_id !== undefined ? { has_person: edit.person_asset_id !== null } : {}) }; });
  }
  private editsView(row: EditsRow, summary: { shots: MvStoryboardShot[]; vocal_segments?: Array<{ start_frame: number; end_frame: number }> }): MvStoryboardEdits {
    const shots = json<MvStoryboardShotEdit[]>(row.shots_json, "分镜修改");
    const shot_warnings: MvShotWarning[] = mvLipSyncShotWarnings(this.effectiveShots(summary.shots, shots), summary.vocal_segments ?? null);
    return MvStoryboardEdits.parse({ edits_id: row.edits_id, song_id: row.song_id, aspect: row.aspect, storyboard_id: row.storyboard_id, plan_digest: row.plan_digest, shots, note: row.note,
      status: row.status, shot_warnings, actor: row.actor, created_at: row.created_at, updated_at: row.updated_at });
  }
  private pendingEditsOf(storyboard: StoryboardRow, summary: { shots: MvStoryboardShot[]; vocal_segments?: Array<{ start_frame: number; end_frame: number }> }): MvStoryboardEdits | null {
    const row = this.pendingEditsRow(storyboard.storyboard_id);
    return row ? this.editsView(row, summary) : null;
  }
  /** The newest edits record of the aspect (pending, applied or cleared), or null when the user never edited. */
  storyboardEdits(songId: string, tag: string): MvStoryboardEdits | null {
    if (!this.hasTables() || !this.hasEdits()) return null;
    const row = this.db.prepare("SELECT * FROM mv_storyboard_edits WHERE song_id=? AND aspect=? ORDER BY created_at DESC, rowid DESC LIMIT 1").get(songId, aspectOfParam(tag)) as EditsRow | undefined;
    if (!row) return null;
    const board = this.db.prepare("SELECT * FROM mv_storyboards WHERE storyboard_id=?").get(row.storyboard_id) as StoryboardRow;
    return this.editsView(row, json(board.summary_json, "分镜"));
  }
  /**
   * The page's per-shot changes (human-only route): the lip-sync toggle and a note per shot, plus one note for the storyboard. They never change the frozen plan; the agent replans the
   * named shots from them. Only the newest, still unconfirmed storyboard can be edited. A change that equals what the storyboard already says is dropped, and an empty list without a note
   * clears the pending edits (they read `stale`). One pending record per storyboard: the PUT replaces it.
   */
  putStoryboardEdits(songId: string, tag: string, raw: unknown): MvStoryboardEdits {
    this.ready();
    if (!this.hasEdits()) throw new PlatformError("ADAPTER_UNAVAILABLE", "MV 分镜修改记录未迁移", "应用版本化迁移 0089 后再保存分镜修改。", 503);
    const aspect = aspectOfParam(tag), input = parse(PutMvStoryboardEditsInput, raw, "请求体见 PutMvStoryboardEditsInput（页面上看到的 storyboard_id、plan_digest 和逐镜修改）。");
    const [latest] = this.storyboardRows(songId, aspect, true);
    if (!latest) return refuse("还没有分镜", "由 Agent 提交分镜后再修改。");
    const summary = json<Pick<PutMvStoryboardInput, "shots" | "vocal_segments" | "preparation" | "mv_project_id" | "render_mode" | "execution_backend"> & { external_source?: boolean }>(latest.summary_json, "分镜");
    const song = this.songForExisting(songId, summary);
    if (latest.storyboard_id !== input.storyboard_id || latest.plan_digest !== input.plan_digest) return stale("页面上的分镜已不是最新一版");
    if (!(summary.external_source && summary.execution_backend === "avs_local") && latest.version_id !== song.finalized_version_id) return stale("这版分镜针对的不是当前定稿版本");
    if (this.storyboardConfirmation(latest.storyboard_id) && !summary.preparation) return refuse("这版分镜你已经确认了，不能再改", "确认之后分镜就定了；要改请让 Agent 重新出方案。");
    if (summary.preparation) {
      const store = new SqliteAutopilotStore(this.runtime.getStore()), production = store.getProduction(summary.preparation.production_id);
      const progress = this.db.prepare("SELECT progress_json FROM mv_runs WHERE song_id=? AND aspect=?").get(songId, aspect);
      const marker = progress ? json<{ automatic?: { state?: string } }>(String(progress.progress_json), "制作进度").automatic : undefined;
      if (!production || !["waiting_user", "delivered"].includes(production.state) || store.jobs(production.production_id).some(job => ["queued", "running", "unknown"].includes(job.state)) || ["queued", "running"].includes(marker?.state ?? "")) return refuse("请等待在途制作结束或完成对账后再修改镜头", "刷新制作页面。");
    }
    const prep = summary.preparation ? new SqliteAutopilotStore(this.runtime.getStore()).mvPreparation(summary.preparation.production_id) : null;
    if (summary.preparation && (!prep?.confirmed || !prep.assets_confirmed || prep.assets_digest !== summary.preparation.assets_digest || prep.outline_version_id !== summary.preparation.outline_version_id)) return stale("人物、场景或大纲已修改，请先确认最新内容");
    const known = new Map(summary.shots.map(shot => [shot.id, shot]));
    const unknown = input.shots.filter(edit => !known.has(edit.shot_id)).map(edit => edit.shot_id);
    if (unknown.length) invalid(`分镜里没有镜头 ${unknown.join("、")}`, `只能改分镜里的镜头：${[...known.keys()].join("、")}`);
    for (const edit of input.shots) {
      if (edit.render_strategy && summary.execution_backend !== "avs_local") invalid("仅离线分镜支持切换来源", "核对本地执行通道。");
      if ((edit.person_asset_id !== undefined || edit.supporting_person_asset_ids !== undefined || edit.scene_asset_id !== undefined || edit.regenerate_frame || edit.regenerate_video) && !summary.preparation) invalid("旧流程不接受逐镜资产引用与重新生成请求", "保留原有歌手流程，或新建制作。");
      if (edit.regenerate_video) {
        if (!this.storyboardConfirmation(latest.storyboard_id)) return refuse("请先确认分镜及费用", "在分镜页面查看并确认。");
        const target = `mv:${songId}:${mvAspectTag(aspect)}.${edit.shot_id}`, cap = paidGateFor(this.runtime.getStore())?.caps(summary.mv_project_id).find(entry => entry.target_key === target)?.cap;
        if (cap && (cap.in_flight > 0 || cap.used >= (cap.limit ?? MV_CAPS.shot_video_successful_versions))) return refuse(`镜头 ${edit.shot_id} 正在生成或已达到成功版本上限`, "等待原任务完成；不会自动重开额度。");
      }
      for (const [kind, id] of [["person", edit.person_asset_id], ["scene", edit.scene_asset_id], ...(edit.supporting_person_asset_ids ?? []).map(id => ["person", id] as const)] as const) if (id && !prep?.assets?.some(asset => asset.kind === kind && asset.asset_id === id && asset.current_version_id)) invalid("镜头只能使用本次已确认的人物与场景", "先返回人物与场景补选并确认。");
      const primary = edit.person_asset_id !== undefined ? edit.person_asset_id : known.get(edit.shot_id)?.assets?.person?.asset_id;
      const supporting = edit.supporting_person_asset_ids ?? (known.get(edit.shot_id)?.assets?.supporting_people ?? []).map(person => person.asset_id);
      if (supporting.length && (!primary || supporting.includes(primary))) invalid("配角须与主角同镜且不可重复", "先选择主角，再选择最多两名不同配角。");
    }
    const noPerson = input.shots.filter(edit => edit.lip_sync === true && (edit.person_asset_id !== undefined ? edit.person_asset_id === null : known.get(edit.shot_id)?.has_person === false)).map(edit => edit.shot_id);
    if (noPerson.length) invalid(`镜头 ${noPerson.join("、")} 没有人物，不能开启对口型`, "先选择并确认人物，再为镜头安排人物出镜。");
    const shots: MvStoryboardShotEdit[] = [];
    for (const edit of input.shots) {
      const lipSync = edit.lip_sync !== undefined && edit.lip_sync !== known.get(edit.shot_id)!.lip_sync ? edit.lip_sync : undefined;
      const before = known.get(edit.shot_id)!;
      const person = edit.person_asset_id !== undefined && edit.person_asset_id !== (before.assets?.person?.asset_id ?? null) ? edit.person_asset_id : undefined;
      const scene = edit.scene_asset_id !== undefined && edit.scene_asset_id !== before.assets?.scene.asset_id ? edit.scene_asset_id : undefined;
      const supporting = edit.supporting_person_asset_ids !== undefined && JSON.stringify(edit.supporting_person_asset_ids) !== JSON.stringify((before.assets?.supporting_people ?? []).map(person => person.asset_id)) ? edit.supporting_person_asset_ids : undefined;
      const strategy = edit.render_strategy !== (before.kind === "prerendered_clip" ? "ai_video" : "code_motion") ? edit.render_strategy : undefined;
      if (strategy || lipSync !== undefined || edit.note !== undefined || person !== undefined || supporting !== undefined || scene !== undefined || edit.regenerate_frame || edit.regenerate_video || edit.template_id !== undefined || edit.template_params !== undefined || edit.seed !== undefined) shots.push({ shot_id: edit.shot_id, ...(strategy ? { render_strategy: strategy } : {}), ...(person !== undefined ? { person_asset_id: person, ...(person === null ? { lip_sync: false } : {}) } : {}), ...(supporting !== undefined ? { supporting_person_asset_ids: supporting } : {}), ...(scene !== undefined ? { scene_asset_id: scene } : {}), ...(edit.regenerate_frame ? { regenerate_frame: true } : {}), ...(edit.regenerate_video ? { regenerate_video: true } : {}), ...(lipSync !== undefined ? { lip_sync: lipSync } : {}), ...(edit.note !== undefined ? { note: edit.note } : {}), ...(edit.template_id !== undefined ? { template_id: edit.template_id } : {}), ...(edit.template_params !== undefined ? { template_params: edit.template_params } : {}), ...(edit.seed !== undefined ? { seed: edit.seed } : {}) });
    }
    const note = input.note || null;
    return this.runtime.getStore().transaction(() => {
      this.runtime.assertProjectWritable(song.project_id);
      const pending = this.pendingEditsRow(latest.storyboard_id), cleared = shots.length === 0 && note === null, now = this.iso();
      if (pending && cleared) this.db.prepare("UPDATE mv_storyboard_edits SET status='stale', updated_at=? WHERE edits_id=?").run(now, pending.edits_id);
      else if (pending) this.db.prepare("UPDATE mv_storyboard_edits SET shots_json=?, note=?, updated_at=? WHERE edits_id=?").run(JSON.stringify(shots), note, now, pending.edits_id);
      else {
        const editsId = `mvedit_${randomUUID()}`, createdAt = this.stamp("mv_storyboard_edits", songId, aspect);
        this.db.prepare("INSERT INTO mv_storyboard_edits (edits_id,song_id,aspect,storyboard_id,plan_digest,shots_json,note,status,actor,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)")
          .run(editsId, songId, aspect, latest.storyboard_id, latest.plan_digest, JSON.stringify(shots), note, cleared ? "stale" : "pending", MV_PAGE_ACTOR.identity, createdAt, createdAt);
        return this.editsView(this.db.prepare("SELECT * FROM mv_storyboard_edits WHERE edits_id=?").get(editsId) as EditsRow, summary);
      }
      return this.editsView(this.db.prepare("SELECT * FROM mv_storyboard_edits WHERE edits_id=?").get(pending!.edits_id) as EditsRow, summary);
    });
  }

  /** 「确认分镜」 (human-only route): the plan and estimate the user saw; only the newest storyboard of the aspect can be confirmed. */
  confirmStoryboard(songId: string, tag: string, raw: unknown): MvStoryboardConfirmation {
    this.ready();
    const aspect = aspectOfParam(tag), input = parse(CreateMvStoryboardConfirmationInput, raw, "请求体只允许 plan_digest 与 estimate_digest（页面上看到的分镜和费用估算）。");
    const [latest] = this.storyboardRows(songId, aspect, true);
    if (!latest) return refuse("还没有分镜", "由 Agent 提交分镜后再确认。");
    const summary = json(latest.summary_json, "分镜");
    const song = this.songForExisting(songId, summary);
    if (latest.plan_digest !== input.plan_digest || latest.estimate_digest !== input.estimate_digest) return stale("页面上的分镜或费用估算已不是最新一版");
    if (!(summary.external_source && summary.execution_backend === "avs_local") && latest.version_id !== song.finalized_version_id) return stale("这版分镜针对的不是当前定稿版本");
    verifyPreparedStoryboard(this.runtime, songId, aspect, { ...summary, version_id: latest.version_id, plan_digest: latest.plan_digest } as PutMvStoryboardInput);
    const existing = this.storyboardConfirmation(latest.storyboard_id);
    if (existing) return existing;
    // The user's page edits are the agent's work order: while they are pending the storyboard on the page is not what will be made, so it cannot be confirmed (409, code below).
    if (this.pendingEditsRow(latest.storyboard_id))
      conflict("MV_STORYBOARD_EDITS_PENDING", "你在页面上改了分镜，要等 Agent 按修改重排分镜后才能确认", "等 Agent 重新提交分镜（页面上这一步会显示「等 Agent 按你的修改重排分镜」）；不想改了就把修改清空。");
    const warnings = json<{ lip_sync?: { shot_warnings?: MvShotWarning[] } }>(latest.summary_json, "分镜").lip_sync?.shot_warnings ?? [];
    if (warnings.length)
      conflict("MV_STORYBOARD_WARNINGS", `分镜还有 ${warnings.length} 条对口型提示没处理：${warnings.slice(0, 4).map(warning => warning.message).join("；")}${warnings.length > 4 ? "……" : ""}`, "关掉这些镜头的对口型，或让镜头里有人物；Agent 按修改重排后再确认。");
    if (!summary.preparation && summary.execution_backend !== "avs_local" && !this.castConfirmation(latest.storyboard_id)) return refuse("人物与场景还没有经你确认，不能进入分镜确认", "先到「人物与场景」查看并由你本人确认。");
    const review = summary.preparation?.preflight_policy ? requireMvPreflight(input.review, "frames", summary.shots.map((s: { id: string }) => ({ id: s.id }))) : undefined;
    const record = MvStoryboardConfirmation.parse({ ...(review ? { review } : {}), confirmation_id: `mvsbc_${randomUUID()}`, storyboard_id: latest.storyboard_id, song_id: songId, aspect, plan_digest: latest.plan_digest,
      estimate_digest: latest.estimate_digest, actor: { ...MV_PAGE_ACTOR }, created_at: this.iso() });
    this.db.prepare("INSERT INTO mv_storyboard_confirmations (confirmation_id,storyboard_id,song_id,aspect,plan_digest,estimate_digest,actor_json,created_at) VALUES (?,?,?,?,?,?,?,?)")
      .run(record.confirmation_id, record.storyboard_id, songId, aspect, record.plan_digest, record.estimate_digest, canonical(review ? { actor: record.actor, review } : record.actor), record.created_at);
    return record;
  }

  // ---- sample MV ----------------------------------------------------------------------------------------------------------------------
  private sampleRows(songId: string, aspect: MVAspectRatio): SampleRow[] {
    return this.db.prepare("SELECT * FROM mv_sample_proposals WHERE song_id=? AND aspect=? ORDER BY created_at DESC, rowid DESC").all(songId, aspect) as SampleRow[];
  }
  private sampleConfirmations(sampleId: string): SampleConfirmationRow[] {
    return this.db.prepare("SELECT * FROM mv_sample_confirmations WHERE sample_id=? ORDER BY created_at, rowid").all(sampleId) as SampleConfirmationRow[];
  }
  private sampleConfirmationOf(row: SampleConfirmationRow): MvSampleConfirmation {
    const approvals = (this.db.prepare("SELECT approval_id,shot_id,final_width,final_height FROM mv_sample_approvals WHERE confirmation_id=? ORDER BY rowid").all(row.confirmation_id) as ApprovalRow[])
      .map(item => MvSampleApproval.parse({ shot_id: item.shot_id, approval_id: item.approval_id, final_width: item.final_width, final_height: item.final_height }));
    return MvSampleConfirmation.parse({ confirmation_id: row.confirmation_id, sample_id: row.sample_id, song_id: row.song_id, aspect: row.aspect, sample_digest: row.sample_digest, decision: row.decision,
      rejected_shots: json(row.rejected_shots_json, "样片确认"), reasons: json(row.reasons_json, "样片确认"), note: row.note, approvals, actor: json(row.actor_json, "样片确认"), created_at: row.created_at });
  }
  private sampleReworkingShots(row: SampleRow): string[] {
    const store = this.runtime.getStore(), pointer = store.getGraphPointer(row.mv_project_id), summary = json(row.summary_json, '样片');
    if (!pointer) return [];
    // Older samples use their last archived graph before registration; new samples freeze the revision explicitly.
    const baseline = summary.graph_revision ?? this.db.prepare('SELECT revision FROM graph_revisions WHERE project_id=? AND created_at<=? ORDER BY revision DESC LIMIT 1').get(row.mv_project_id, row.created_at)?.revision;
    if (!Number.isSafeInteger(baseline)) return corrupt('样片原始图版本无法核对');
    if (pointer.current_revision <= Number(baseline)) return [];
    const before = store.getGraphRevision(row.mv_project_id, Number(baseline)), after = store.getGraphRevision(row.mv_project_id, pointer.current_revision);
    if (!before || !after) return corrupt('样片返修的原始图版本缺失');
    const oldIds = new Set(json<{ nodes: GraphNode[] }>(before.graph_json, '样片图').nodes.map(node => node.id));
    const paidShots = new Map((summary.shots as MvSampleShot[]).map(shot => [mvPaidShotId(row.aspect as MVAspectRatio, shot.shot_id), shot.shot_id]));
    return [...new Set(json<{ nodes: GraphNode[] }>(after.graph_json, '当前图').nodes.flatMap(node => {
      const target = node.params.paid_target as { song_id?: string; shot_id?: string; stage?: string } | undefined;
      const shot = paidShots.get(target?.shot_id ?? '');
      return !oldIds.has(node.id) && target?.song_id === row.song_id && shot && (target.stage ?? 'video') === 'video' ? [shot] : [];
    }))];
  }
  private sampleIsCurrent(row: SampleRow): boolean { return this.sampleReworkingShots(row).length === 0; }
  private sampleView(row: SampleRow, current: boolean, storyboard: MvStoryboardView | null): MvSampleView {
    const summary = json(row.summary_json, "样片"), confirmations = this.sampleConfirmations(row.sample_id), latest = confirmations.at(-1);
    const final = storyboard?.estimate.final_stage, reworking = this.sampleReworkingShots(row);
    return MvSampleView.parse({ sample_id: row.sample_id, song_id: row.song_id, aspect: row.aspect, version_id: row.version_id, plan_digest: row.plan_digest, mv_project_id: row.mv_project_id,
      assembly: summary.assembly, mv_material_id: row.mv_material_id, mv_sha256: row.mv_sha256, duration_seconds: summary.duration_seconds, qc_notes: summary.qc_notes, shots: summary.shots,
      sample_digest: row.sample_digest, final_estimate: { shots: (summary.shots as unknown[]).length, expected_coins: final?.expected_coins ?? null, max_coins: final?.max_coins ?? null, basis: "estimate",
        note: final?.note ?? "没有分镜估算：成片花费以实际为准" }, created_at: row.created_at, current: current && reworking.length === 0, reworking_shot_ids: reworking, confirmation: latest ? this.sampleConfirmationOf(latest) : null,
      ...(summary.render_mode ? { render_mode: summary.render_mode } : {}),
      ...(summary.paid !== undefined ? { paid: Boolean(summary.paid) } : {}),
      ...(summary.qa ? { qa: summary.qa } : {}),
      ...(summary.avs_receipt_sha256 ? { avs_receipt_sha256: summary.avs_receipt_sha256 } : {}) });
  }
  sample(songId: string, tag: string, storyboard?: MvStoryboardView | null): MvSampleView | null {
    if (!this.hasTables()) return null;
    const aspect = aspectOfParam(tag), [latest] = this.sampleRows(songId, aspect);
    return latest ? this.sampleView(latest, true, storyboard === undefined ? this.storyboard(songId, tag) : storyboard) : null;
  }

  /** Checks one sample shot against the Runtime's own records: the node run, its frozen paid target, its gate receipt and the output bytes. */
  private checkSampleShot(songId: string, aspect: MVAspectRatio, mvProjectId: string, shot: MvSampleShot): void {
    const run = this.db.prepare("SELECT * FROM graph_node_runs WHERE node_run_id=? AND project_id=?").get(shot.node_run_id, mvProjectId) as Record<string, unknown> | undefined;
    if (!run || run.status !== "succeeded") invalid(`镜头 ${shot.shot_id} 的样片任务不存在或没有成功`, "样片须来自 MV 项目里成功的任务运行。");
    const job = this.db.prepare("SELECT run_ids_json,project_id FROM graph_jobs WHERE job_id=?").get(shot.job_id) as { run_ids_json: string; project_id: string } | undefined;
    if (!job || job.project_id !== mvProjectId || !(json<string[]>(job.run_ids_json, "任务") ?? []).includes(shot.node_run_id)) invalid(`镜头 ${shot.shot_id} 的 job_id 与运行不符`, "用取回样片时的 job_id。");
    const frozen = this.runtime.getStore().getGraphRevision(mvProjectId, Number(run!.graph_revision));
    const node = frozen ? json<{ nodes: Array<{ id: string; params?: Record<string, any> }> }>(frozen.graph_json, "图").nodes.find(item => item.id === run!.node_id) : undefined;
    const target = node?.params?.paid_target as { song_id?: string; shot_id?: string; stage?: string } | undefined;
    if (!target || target.song_id !== songId || target.shot_id !== mvPaidShotId(aspect, shot.shot_id) || (target.stage ?? "video") !== "video")
      invalid(`镜头 ${shot.shot_id} 的样片任务不属于这首歌这个画幅的这个镜头`, "样片须由本画幅该镜头的样片阶段节点生成。");
    const outputs = Object.values(json<Record<string, unknown>>(run!.outputs_json, "运行输出"));
    if (!outputs.includes(shot.sample_material_id)) invalid(`镜头 ${shot.shot_id} 的样片素材不是该运行的输出`, "样片素材须是任务运行产出的视频。");
    const material = this.runtime.getMaterialV2(shot.sample_material_id);
    if (material.project_id !== mvProjectId || material.type_id !== "video" || material.sha256 !== shot.sample_sha256) invalid(`镜头 ${shot.shot_id} 的样片素材项目、类型或 SHA 不符`, "核对样片素材。");
    const receipt = sampleGateReceipt(this.db, mvProjectId, shot.node_run_id);
    if (!receipt) invalid(`镜头 ${shot.shot_id} 的样片没有闸门回执`, "只有经过样片阶段闸门提交的任务可以出样片。");
    mvSampleFacts(receipt!);
  }

  /** The agent registers the assembled sample MV (every shot at sample resolution) for the user to watch. */
  registerSample(songId: string, tag: string, raw: unknown): MvSampleView {
    this.ready();
    const aspect = aspectOfParam(tag), input = parse(RegisterMvSampleInput, raw, "请求体见 RegisterMvSampleInput。");
    const storyboard = this.storyboard(songId, tag);
    if (!storyboard || !storyboard.confirmation) return refuse("分镜还没有你的确认，不能登记样片", "先让用户在 MV 页面确认分镜。");
    const song = this.songForExisting(songId, storyboard);
    if (storyboard.version_id !== input.version_id) return stale("样片版本与已确认分镜不一致");
    if (storyboard.plan_digest !== input.plan_digest) return stale("样片对应的分镜不是用户确认的最新一版");
    const wanted = storyboard.shots.map(shot => shot.id).sort().join(","), got = input.shots.map(shot => shot.shot_id).sort().join(",");
    if (wanted !== got) invalid(`样片须包含分镜的全部镜头且每个镜头一条（分镜：${wanted}；收到：${got}）`, "样片 MV 由每个镜头选定的样片版本合成。");
    const mv = this.runtime.getMaterialV2(input.mv_material_id);
    if (mv.project_id !== song.project_id || mv.type_id !== "video" || mv.sha256 !== input.mv_sha256) invalid("样片 MV 须是歌曲项目里登记的视频，SHA 与请求一致", "先把样片 MV 登记为歌曲项目的视频素材。");
    const isOfflineSample = storyboard.execution_backend === "avs_local";
    if (isOfflineSample && (input.paid !== false || input.render_mode !== storyboard.render_mode)) {
      invalid("离线样片模式或付费声明不符", "与已确认分镜保持一致，并显式声明 paid=false。");
    }
    if (isOfflineSample) {
      for (const shot of input.shots) {
        const material = this.runtime.getMaterialV2(shot.sample_material_id);
        if (material.project_id !== song.project_id || material.type_id !== "video" || material.sha256 !== shot.sample_sha256) {
          invalid(`镜头 ${shot.shot_id} 的离线样片素材项目、类型或 SHA 不符`, "核对已接入 CAS 的离线样片素材。");
        }
      }
    } else {
      for (const shot of input.shots) this.checkSampleShot(songId, aspect, input.mv_project_id, shot);
    }
    const digest = sha(canonical({ song_id: songId, aspect, plan_digest: input.plan_digest, assembly: input.assembly, mv_sha256: input.mv_sha256, shots: input.shots.map(s => [s.shot_id, s.version, s.sample_sha256]) }));
    const existing = this.sampleRows(songId, aspect).find(row => row.sample_digest === digest);
    if (existing) return this.sampleView(existing, this.sampleRows(songId, aspect)[0]!.sample_id === existing.sample_id, storyboard);
    const row: SampleRow = { sample_id: `mvsample_${randomUUID()}`, song_id: songId, aspect, version_id: input.version_id, plan_digest: input.plan_digest, sample_digest: digest, mv_project_id: input.mv_project_id,
      mv_material_id: input.mv_material_id, mv_sha256: input.mv_sha256, summary_json: canonical({ assembly: input.assembly, duration_seconds: input.duration_seconds, qc_notes: input.qc_notes, shots: input.shots,
        render_mode: input.render_mode, paid: isOfflineSample ? false : input.paid, qa: input.qa, avs_receipt_sha256: input.avs_receipt_sha256,
        graph_revision: this.runtime.getStore().getGraphPointer(input.mv_project_id)?.current_revision }),
      created_at: this.stamp("mv_sample_proposals", songId, aspect) };
    this.db.prepare("INSERT INTO mv_sample_proposals (sample_id,song_id,aspect,version_id,plan_digest,sample_digest,mv_project_id,mv_material_id,mv_sha256,summary_json,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)")
      .run(row.sample_id, songId, aspect, row.version_id, row.plan_digest, row.sample_digest, row.mv_project_id, row.mv_material_id, row.mv_sha256, row.summary_json, row.created_at);
    this.touchRun(song, aspect, { version_id: input.version_id, phase: "awaiting_sample_confirmation" });
    return this.sampleView(row, true, storyboard);
  }

  /**
   * 「确认样片」 / 「不认可样片」 (human-only route). Approve releases the final stage (the approved sample shots are adopted as the final, nothing is generated again): one stored approval per shot, derived from the sample's own gate receipt
   * (never from the body). Reject names shots; each named shot gets a fresh budget (the paid gate reads this table) and the agent re-generates only those.
   */
  confirmSample(songId: string, tag: string, raw: unknown): MvSampleConfirmation {
    this.ready();
    const aspect = aspectOfParam(tag), input = parse(CreateMvSampleConfirmationInput, raw, "请求体只允许 decision、sample_digest，不认可还要点名镜头 rejected_shots 并勾选原因 reasons 或写备注。");
    const song = this.song(songId), [latest] = this.sampleRows(songId, aspect);
    const runningStyle = json<{ automatic?: AutomaticMvProgress }>(this.runRow(songId, aspect)?.progress_json ?? '{}', '进度').automatic;
    if (runningStyle?.restyle) return refuse('所选字幕尚未合成完成，请先查看字幕任务', '处理失败时先继续处理，合成完成后再确认新样片。');
    if (!latest) return refuse("还没有样片", "由 Agent 登记样片后再确认。");
    if (!this.sampleIsCurrent(latest)) return stale('镜头已开始局部返修，旧样片只能回看；请等待新样片登记');
    if (latest.sample_digest !== input.sample_digest) return stale("页面上的样片已不是最新一版");
    if (latest.version_id !== song.finalized_version_id) return stale("这版样片针对的不是当前定稿版本");
    const summary = json(latest.summary_json, "样片"), shots = summary.shots as MvSampleShot[];
    const rejectedShots = input.decision === "reject" ? input.rejected_shots ?? [] : [], reasons = input.decision === "reject" ? input.reasons ?? [] : [];
    const unknown = rejectedShots.filter(id => !shots.some(shot => shot.shot_id === id));
    if (unknown.length) invalid(`样片里没有镜头 ${unknown.join("、")}`, `只能点名样片里的镜头：${shots.map(shot => shot.shot_id).join("、")}`);
    const labels = reasons.map(reason => MV_REJECT_REASON_LABELS[reason as MvRejectReason]).join("、");
    const note = input.note ?? (input.decision === "reject" ? `不认可样片镜头 ${rejectedShots.join("、")}${labels ? `（${labels}）` : ""}` : null);
    const previous = this.sampleConfirmations(latest.sample_id).at(-1);
    if (previous && previous.decision === input.decision && previous.note === note && previous.rejected_shots_json === JSON.stringify(rejectedShots) && previous.reasons_json === JSON.stringify(reasons)) return this.sampleConfirmationOf(previous);
    // Derive the approvals before writing anything: a shot whose receipt cannot be approved stops the whole click.
    const facts = input.decision === "approve" ? shots.map(shot => ({ shot, facts: mvSampleFacts(sampleGateReceipt(this.db, latest.mv_project_id, shot.node_run_id) ?? invalid(`镜头 ${shot.shot_id} 的样片没有闸门回执`, "重新生成该镜头的样片。")) })) : [];
    const confirmationId = `mvsmpc_${randomUUID()}`, createdAt = this.stamp("mv_sample_confirmations", songId, aspect);
    return this.runtime.getStore().transaction(() => {
      if (input.decision === "approve") this.runtime.assertProjectWritable(latest.mv_project_id);
      this.db.prepare("INSERT INTO mv_sample_confirmations (confirmation_id,sample_id,song_id,aspect,sample_digest,decision,rejected_shots_json,reasons_json,note,actor_json,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)")
        .run(confirmationId, latest.sample_id, songId, aspect, latest.sample_digest, input.decision, JSON.stringify(rejectedShots), JSON.stringify(reasons), note, canonical(MV_PAGE_ACTOR), createdAt);
      for (const { shot, facts: sampleFacts } of facts) {
        const taken = this.db.prepare("SELECT approval_id FROM mv_sample_approvals WHERE project_id=? AND node_run_id=?").get(latest.mv_project_id, shot.node_run_id);
        if (taken) continue;
        this.db.prepare(`INSERT INTO mv_sample_approvals (approval_id,confirmation_id,song_id,aspect,project_id,shot_id,paid_shot_id,job_id,node_run_id,sample_material_id,sample_video_sha256,source_sha256,
          sample_configuration_sha256,approved_final_configuration_sha256,final_width,final_height,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
          .run(`mvappr_${randomUUID()}`, confirmationId, songId, aspect, latest.mv_project_id, shot.shot_id, mvPaidShotId(aspect, shot.shot_id), shot.job_id, shot.node_run_id, shot.sample_material_id, shot.sample_sha256,
            sampleFacts.source_sha256, sampleFacts.sample_configuration_sha256, sampleFacts.approved_final_configuration_sha256, sampleFacts.final_size.width, sampleFacts.final_size.height, createdAt);
      }
      return this.sampleConfirmationOf(this.db.prepare("SELECT * FROM mv_sample_confirmations WHERE confirmation_id=?").get(confirmationId) as SampleConfirmationRow);
    });
  }

  // ---- short clips --------------------------------------------------------------------------------------------------------------------
  private clipSetRows(songId: string, aspect: MVAspectRatio): ClipSetRow[] {
    return this.db.prepare("SELECT * FROM mv_clip_sets WHERE song_id=? AND aspect=? ORDER BY created_at DESC, rowid DESC").all(songId, aspect) as ClipSetRow[];
  }
  private selectionOf(row: ClipSelectionRow): MvClipSelection {
    return MvClipSelection.parse({ selection_id: row.selection_id, clip_set_id: row.clip_set_id, song_id: row.song_id, aspect: row.aspect, selected: json(row.selected_json, "短视频勾选"),
      actor: json(row.actor_json, "短视频勾选"), created_at: row.created_at });
  }
  private latestSelection(clipSetId: string): MvClipSelection | null {
    const row = this.db.prepare("SELECT * FROM mv_clip_selections WHERE clip_set_id=? ORDER BY created_at DESC, rowid DESC LIMIT 1").get(clipSetId) as ClipSelectionRow | undefined;
    return row ? this.selectionOf(row) : null;
  }
  private approvedMv(song: Song, aspect: MVAspectRatio): SongMVConfirmation | null { return new SongMVConfirmationService(this.runtime).latestApproved(song.song_id, song, aspect); }
  private clipSetView(row: ClipSetRow, current: boolean): MvClipSetView {
    return MvClipSetView.parse({ clip_set_id: row.clip_set_id, song_id: row.song_id, aspect: row.aspect, mv_sha256: row.mv_sha256, clips: json(row.clips_json, "短视频"),
      created_at: row.created_at, current, selection: this.latestSelection(row.clip_set_id) });
  }
  clipSet(songId: string, tag: string): MvClipSetView | null {
    if (!this.hasTables()) return null;
    const [latest] = this.clipSetRows(songId, aspectOfParam(tag));
    return latest ? this.clipSetView(latest, true) : null;
  }
  /** The agent registers the clips it cut locally from the confirmed MV (no generation cost). */
  registerClips(songId: string, tag: string, raw: unknown): MvClipSetView {
    this.ready();
    const aspect = aspectOfParam(tag), input = parse(RegisterMvClipsInput, raw, "请求体见 RegisterMvClipsInput。"), song = this.song(songId);
    const approved = this.approvedMv(song, aspect);
    if (!approved || approved.mv_sha256 !== input.mv_sha256) return refuse("这版 MV 还没有你的确认，不能剪短视频", "用户在页面确认 MV 后再剪短视频。");
    const mvDuration = (() => { const proposal = new SongMVConfirmationService(this.runtime).proposalFor(songId, { mv_sha256: approved.mv_sha256 })?.proposal; return proposal?.scope === "full" ? null : proposal?.window ? proposal.window.end_sec - proposal.window.start_sec : null; })();
    for (const clip of input.clips) {
      const material = this.runtime.getMaterialV2(clip.material_id);
      if (material.project_id !== song.project_id || material.type_id !== "video" || material.sha256 !== clip.sha256) invalid(`短视频 ${clip.clip_id} 须是歌曲项目里登记的视频，SHA 与请求一致`, "先把剪好的短视频登记为歌曲项目的视频素材。");
      if (mvDuration !== null && clip.end_sec > mvDuration + 0.5) invalid(`短视频 ${clip.clip_id} 的终点超出 MV 时长`, "片段须在 MV 范围内。");
    }
    const digest = sha(canonical({ song_id: songId, aspect, mv_sha256: input.mv_sha256, clips: input.clips.map(clip => [clip.clip_id, clip.sha256]) }));
    const rows = this.clipSetRows(songId, aspect), existing = rows.find(row => row.clips_digest === digest);
    if (existing) return this.clipSetView(existing, rows[0]!.clip_set_id === existing.clip_set_id);
    const row: ClipSetRow = { clip_set_id: `mvclips_${randomUUID()}`, song_id: songId, aspect, mv_sha256: input.mv_sha256, mv_project_id: input.mv_project_id, clips_digest: digest,
      clips_json: canonical(input.clips), created_at: this.stamp("mv_clip_sets", songId, aspect) };
    this.db.prepare("INSERT INTO mv_clip_sets (clip_set_id,song_id,aspect,mv_sha256,mv_project_id,clips_digest,clips_json,created_at) VALUES (?,?,?,?,?,?,?,?)")
      .run(row.clip_set_id, songId, aspect, row.mv_sha256, row.mv_project_id, row.clips_digest, row.clips_json, row.created_at);
    return this.clipSetView(row, true);
  }
  /** 「勾选短视频」 (human-only route). An empty selection is a valid decision: no short videos. */
  confirmClipSelection(songId: string, tag: string, raw: unknown): MvClipSelection {
    this.ready();
    const aspect = aspectOfParam(tag), input = parse(CreateMvClipSelectionInput, raw, "请求体只允许 clip_set_id 与 selected（勾选的短视频编号）。"), song = this.song(songId);
    const [latest] = this.clipSetRows(songId, aspect);
    if (!latest) return refuse("还没有短视频", "由 Agent 剪好短视频后再勾选。");
    if (latest.clip_set_id !== input.clip_set_id) return stale("页面上的短视频已不是最新一组");
    const approved = this.approvedMv(song, aspect);
    if (!approved || approved.mv_sha256 !== latest.mv_sha256) return stale("这组短视频来自的 MV 已不是你确认的那版");
    const clips = json<MvClip[]>(latest.clips_json, "短视频"), unknown = input.selected.filter(id => !clips.some(clip => clip.clip_id === id));
    if (unknown.length) invalid(`这组里没有短视频 ${unknown.join("、")}`, `只能勾选：${clips.map(clip => clip.clip_id).join("、")}`);
    const previous = this.latestSelection(latest.clip_set_id);
    if (previous && JSON.stringify(previous.selected) === JSON.stringify(input.selected)) return previous;
    const record = MvClipSelection.parse({ selection_id: `mvclipsel_${randomUUID()}`, clip_set_id: latest.clip_set_id, song_id: songId, aspect, selected: input.selected, actor: { ...MV_PAGE_ACTOR },
      created_at: this.stamp("mv_clip_selections", songId, aspect) });
    this.db.prepare("INSERT INTO mv_clip_selections (selection_id,clip_set_id,song_id,aspect,selected_json,actor_json,created_at) VALUES (?,?,?,?,?,?,?)")
      .run(record.selection_id, record.clip_set_id, songId, aspect, JSON.stringify(record.selected), canonical(record.actor), record.created_at);
    return record;
  }

  // ---- platform drafts ----------------------------------------------------------------------------------------------------------------
  private draftOf(row: DraftRow): MvDraft {
    return MvDraft.parse({ draft_record_id: row.draft_record_id, song_id: row.song_id, aspect: row.aspect, platform: row.platform, item: row.item, mv_sha256: row.mv_sha256, material_sha256: row.material_sha256,
      state: row.state, platform_draft_id: row.platform_draft_id, draft_url: row.draft_url, screenshot_material_id: row.screenshot_material_id, reason: row.reason, created_at: row.created_at });
  }
  listDrafts(songId: string, tag: string): MvDraftListResponse {
    if (!this.hasTables()) return { drafts: [] };
    const aspect = aspectOfParam(tag);
    return { drafts: (this.db.prepare("SELECT * FROM mv_drafts WHERE song_id=? AND aspect=? ORDER BY created_at, rowid").all(songId, aspect) as DraftRow[]).map(row => this.draftOf(row)) };
  }
  /** Records observed platform results; this method never uploads or publishes. */
  recordDraft(songId: string, tag: string, raw: unknown): MvDraft {
    this.ready();
    const aspect = aspectOfParam(tag), input = parse(RecordMvDraftInput, raw, "请求体见 RecordMvDraftInput。"), song = this.song(songId);
    if (input.platform !== mvDraftPlatformOf(aspect)) invalid(`${aspect} 的 MV 只存到${mvDraftPlatformOf(aspect) === "douyin" ? "抖音" : "B 站"}草稿`, "9:16 存抖音草稿，16:9 存 B 站草稿。");
    const approved = this.approvedMv(song, aspect);
    if (!approved || approved.mv_sha256 !== input.mv_sha256) return refuse("这版 MV 还没有你的确认，不能存平台草稿", "用户确认 MV 后再存草稿。");
    if (input.item === "mv") { if (input.material_sha256 !== approved.mv_sha256) invalid("草稿里的视频不是你确认的那版 MV", "上传你确认的那版成片。"); }
    else {
      const [set] = this.clipSetRows(songId, aspect), selection = set ? this.latestSelection(set.clip_set_id) : null, clipId = input.item.slice("clip:".length);
      const clip = set && set.mv_sha256 === approved.mv_sha256 ? json<MvClip[]>(set.clips_json, "短视频").find(item => item.clip_id === clipId) : undefined;
      if (!clip || !selection?.selected.includes(clipId)) return refuse(`短视频 ${clipId} 没有被你勾选`, "只存你勾选的短视频。");
      if (clip.sha256 !== input.material_sha256) invalid("草稿里的视频不是你勾选的那条短视频", "上传勾选的短视频文件。");
    }
    if (input.screenshot_material_id) { const shot = this.runtime.getMaterialV2(input.screenshot_material_id); if (shot.project_id !== song.project_id || shot.type_id !== "image") invalid("草稿截图须是歌曲项目里的图片素材", "先把截图登记为歌曲项目素材。"); }
    const previous = this.db.prepare("SELECT * FROM mv_drafts WHERE song_id=? AND aspect=? AND platform=? AND item=? AND mv_sha256=? AND material_sha256=? ORDER BY rowid DESC LIMIT 1")
      .get(songId, aspect, input.platform, input.item, input.mv_sha256, input.material_sha256) as DraftRow | undefined;
    if (previous && (previous.state === "published" || previous.state === "draft_saved" && !["draft_saved", "published"].includes(input.state)
      || previous.state === input.state && previous.reason === input.reason && previous.platform_draft_id === input.platform_draft_id && previous.draft_url === input.draft_url && previous.screenshot_material_id === input.screenshot_material_id)) return this.draftOf(previous);
    const row: DraftRow = { draft_record_id: `mvdraft_${randomUUID()}`, song_id: songId, aspect, platform: input.platform, item: input.item, mv_sha256: input.mv_sha256, material_sha256: input.material_sha256,
      state: input.state, platform_draft_id: input.platform_draft_id, draft_url: input.draft_url, screenshot_material_id: input.screenshot_material_id, reason: input.reason, created_at: this.stamp("mv_drafts", songId, aspect) };
    this.db.prepare("INSERT INTO mv_drafts (draft_record_id,song_id,aspect,platform,item,mv_sha256,material_sha256,state,platform_draft_id,draft_url,screenshot_material_id,reason,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)")
      .run(row.draft_record_id, songId, aspect, row.platform, row.item, row.mv_sha256, row.material_sha256, row.state, row.platform_draft_id, row.draft_url, row.screenshot_material_id, row.reason, row.created_at);
    return this.draftOf(row);
  }

  /**
   * Why a final MV cannot be proposed yet, or null. Only aspects that went through the storyboard flow are gated (MVs made before it had no storyboard): the final is
   * assembled from the finals of the shots the user approved as samples, so a proposal needs the user's approved sample first.
   */
  proposalGate(song: Song, aspect: MVAspectRatio): string | null {
    if (!this.hasTables() || !this.storyboard(song.song_id, mvAspectTag(aspect))) return null;
    const approved = this.aspectView(song, aspect).stages.find(stage => stage.key === "sample_confirm")?.state === "done";
    return approved ? null : "这个画幅的分镜流程还没走到「样片已确认」：先确认分镜、生成并确认样片，再提议成片";
  }

  // ---- ending a run that will not be finished (docs/product-spec.md 3.11) -------------------------------------------------------------------
  /** Migration 0074; checked once (migrations run before any service is made). */
  private closures?: boolean;
  private hasClosures(): boolean { return this.closures ??= Boolean(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='mv_run_closures'").get()); }
  private latestClosure(songId: string, aspect: MVAspectRatio): MvRunClosure | null {
    if (!this.hasClosures()) return null;
    const row = this.db.prepare("SELECT * FROM mv_run_closures WHERE song_id=? AND aspect=? ORDER BY created_at DESC, rowid DESC LIMIT 1").get(songId, aspect) as ClosureRow | undefined;
    return row ? MvRunClosure.parse({ ...row }) : null;
  }
  /**
   * The agent ends the aspect's run on the user's instruction: one append-only record with the reason and the user's words; nothing else is written or deleted.
   * An ended run asks again for nothing: the same call returns the same record. Refused before the run started, once every stage is finished, and while a driver
   * holds the run (the Runtime's automatic execution or `acp mv auto`'s lease).
   */
  closeRun(songId: string, tag: string, raw: unknown): MvAspectView {
    this.ready();
    if (!this.hasClosures()) throw new PlatformError("ADAPTER_UNAVAILABLE", "MV 运行的结束记录未迁移", "应用版本化迁移 0074 后再结束 MV 运行。", 503);
    const aspect = aspectOfParam(tag), input = parse(CloseMvRunInput, raw, "请求体见 CloseMvRunInput（acp schema get CloseMvRunInput）。");
    const song = new SongService(this.runtime).get(songId);
    this.runtime.assertProjectWritable(song.project_id);
    return this.runtime.getStore().transaction(() => {
      const view = this.aspectView(song, aspect);
      if (view.closure) return view;
      if (!view.started) refuse(`这首歌的 ${aspect} MV 还没开始，没有要结束的运行`, "只结束已经开始、还没完成的 MV 运行。");
      if (view.stages.every(stage => stage.state === "done" || stage.state === "skipped")) refuse(`这首歌的 ${aspect} MV 已经完成，不需要结束`, "完成的 MV 保持完成。");
      const marker = json<{ automatic?: AutomaticMvProgress }>(this.runRow(songId, aspect)?.progress_json ?? "{}", "进度").automatic;
      if (marker && ["queued", "running"].includes(marker.state))
        throw new PlatformError("RUNTIME_BUSY", `系统正在处理这首歌的 ${aspect} MV（${marker.message}）`, "等它停下来（acp mv pipeline 看状态）再结束运行。", 409);
      if (this.runtime.getStore().hasTable("drive_leases") && this.db.prepare("SELECT 1 FROM drive_leases WHERE scope=? AND expires_at_ms>?").get(mvLeaseScope(songId, aspect), this.now()))
        throw new PlatformError("RUNTIME_BUSY", `有驱动正在推进这首歌的 ${aspect} MV（租约 ${mvLeaseScope(songId, aspect)}）`, "等它退出（acp leases list 看是谁）再结束运行。", 409);
      const row: ClosureRow = { closure_id: `mvclose_${randomUUID()}`, song_id: songId, aspect, reason: input.reason, note: input.note, user_words: input.user_words,
        superseded_by: input.superseded_by ?? null, closed_by: "agent", created_at: this.stamp("mv_run_closures", songId, aspect) };
      this.db.prepare("INSERT INTO mv_run_closures (closure_id,song_id,aspect,reason,note,user_words,superseded_by,closed_by,created_at) VALUES (?,?,?,?,?,?,?,?,?)")
        .run(row.closure_id, row.song_id, row.aspect, row.reason, row.note, row.user_words, row.superseded_by, row.closed_by, row.created_at);
      return this.aspectView(song, aspect);
    });
  }

  // ---- the pipeline view --------------------------------------------------------------------------------------------------------------
  /** Both aspects of the song, each with the seven stages (docs/product-spec.md 7.2). */
  pipeline(songId: string): MvPipelineView {
    const song = new SongService(this.runtime).get(songId);
    if (!this.hasTables()) return MvPipelineView.parse({ schema: "acp-mv-pipeline-v1", song_id: songId, aspects: [] });
    const capsByProject = new Map<string, PaidCapsEntry[]>();
    return MvPipelineView.parse({ schema: "acp-mv-pipeline-v1", song_id: songId, aspects: (["9:16", "16:9"] as const).map(aspect => this.aspectView(song, aspect, capsByProject)) });
  }

  stagesForSong(song: Song): Array<Pick<MvAspectView, "aspect" | "tag" | "stages">> {
    if (!song.finalized_version_id || !this.hasTables()) return [];
    return (["9:16", "16:9"] as const).flatMap(aspect => {
      const view = this.aspectView(song, aspect, undefined, false);
      return view.storyboard?.version_id === song.finalized_version_id ? [{ aspect, tag: view.tag, stages: view.stages }] : [];
    });
  }

  aspectView(song: Song, aspect: MVAspectRatio, capsByProject = new Map<string, PaidCapsEntry[]>(), includeDetails = true): MvAspectView {
    const songId = song.song_id, tag = mvAspectTag(aspect), run = this.runRow(songId, aspect), storyboard = this.storyboard(songId, tag, includeDetails);
    const sample = this.sample(songId, tag, storyboard), clipSet = this.clipSet(songId, tag);
    const drafts = this.listDrafts(songId, tag).drafts, confirmations = new SongMVConfirmationService(this.runtime);
    // An MV proposed before the per-aspect records existed (migration 0054) lives only in the song's legacy mv:<song_id> run: it is still this aspect's MV.
    const proposal = confirmations.proposalsOf(songId).find(item => item.aspect === aspect) ?? confirmations.legacyProposalOf(songId, aspect);
    const decision = proposal ? confirmations.latestOnFinalized(songId, song, aspect) : null;
    const decided = decision && proposal && decision.mv_sha256 === proposal.proposal.mv_sha256 ? decision : null;
    const progress = run ? json<{ sample?: { done: number; total: number } | null; final?: { done: number; total: number } | null; note?: string; automatic?: AutomaticMvProgress }>(run.progress_json, "进度") : {};
    const started = Boolean(run || storyboard || proposal);
    const stages = started ? this.stages({ song, aspect, run, progress, storyboard, sample, clipSet, drafts, proposal, decided }) : MV_STAGE_KEYS.map(key => this.stage(key, "pending", "还没开始：由 Agent 问清画幅并提交分镜", null, null));
    const marker = progress.automatic;
    // A marker the automatic executor left on an older storyboard says nothing about this one (a new push keeps the run row's old marker), so it never rewrites this storyboard's stages.
    const markerOfThis = marker && storyboard && marker.storyboard_id === storyboard.storyboard_id && marker.plan_digest === storyboard.plan_digest
      && !(sample?.reworking_shot_ids?.length && marker.updated_at < sample.created_at) ? marker : undefined;
    const automatic = this.options.automatic && storyboard && (!storyboard.confirmation || (marker?.storyboard_id === storyboard.storyboard_id && marker.version_id === song.finalized_version_id && marker.plan_digest === storyboard.plan_digest));
    if (automatic) {
      for (const stage of stages) {
        if (['sample_generation', 'final_generation', 'platform_drafts'].includes(stage.key) || (stage.key === 'clips_select' && stage.state === 'pending' && stages.find(item => item.key === 'mv_confirm')?.state === 'done')) {
          stage.owner = 'system'; stage.waiting_agent = false; stage.detail = stage.detail.replaceAll('Agent', '系统');
        }
      }
      const current = stages.find(stage => !['done', 'skipped'].includes(stage.state));
      if (current && markerOfThis && (markerOfThis.restyle && ['sample_confirm', 'mv_confirm'].includes(current.key) || current.state !== 'waiting_user' && ['blocked', 'agent'].includes(markerOfThis.state))) {
        current.state = ['blocked', 'agent'].includes(markerOfThis.state) ? 'blocked' : 'running'; current.owner = markerOfThis.state === 'agent' ? 'agent' : 'system'; current.waiting_agent = markerOfThis.state === 'agent';
        current.detail = markerOfThis.message; current.updated_at = markerOfThis.updated_at;
      }
    }
    // An ended run (closeRun) stays ended while nothing newer happened on the aspect; any later work on it reopens the run (docs/product-spec.md 3.11).
    const closure = started ? this.latestClosure(songId, aspect) : null;
    const lastWork = Math.max(...[run?.updated_at, ...stages.map(stage => stage.updated_at)].map(at => at ? Date.parse(at) : NaN).filter(Number.isFinite));
    const ended = closure && (!Number.isFinite(lastWork) || Date.parse(closure.created_at) >= lastWork) ? closure : null;
    if (ended) {
      const detail = `已结束（${MV_RUN_CLOSURE_LABELS[ended.reason]}）：${ended.note}`;
      for (const stage of stages) if (stage.state !== "done" && stage.state !== "skipped") Object.assign(stage, { state: "skipped", detail, waiting_agent: false, stalled: false, updated_at: ended.created_at });
    }
    const open = stages.find(stage => stage.state !== "done" && stage.state !== "skipped") ?? null;
    const needsResume = open && (automatic ? (markerOfThis && ['blocked', 'agent'].includes(markerOfThis.state)) || (open.key === 'storyboard_confirm' && open.waiting_agent) : stages.some(stage => stage.waiting_agent || stage.stalled));
    const resume = run && started && needsResume ? `acp mv auto --song ${songId} --aspect ${aspect}${run.run_root ? ` --run-root ${JSON.stringify(run.run_root)}` : ""}` : null;
    const allSaved = drafts.length > 0 && stages.at(-1)!.state === "done";
    return MvAspectView.parse({ mv_type: storyboard?.mv_type ?? null, aspect, tag, started, subtitle_style_id: marker?.subtitle_style_id, subtitle_appearance: marker?.subtitle_appearance, subtitle_style_pending: !!marker?.restyle, version_id: run?.version_id ?? storyboard?.version_id ?? proposal?.run.version_id ?? null, phase: run?.phase ?? null, stages, current_stage: open?.key ?? null,
      singer: storyboard?.singer ?? null, resume_command: resume, updated_at: run?.updated_at ?? null, storyboard, sample,
      subtitle_preview_material_id: proposal?.proposal.cover_material_id ?? storyboard?.shots.find(shot => shot.keyframe)?.keyframe?.material_id ?? null,
      proposal: proposal ? { proposal_digest: proposal.proposal.proposal_digest, mv_sha256: proposal.proposal.mv_sha256, mv_material_id: proposal.proposal.mv_material_id, version_id: run?.version_id ?? proposal.run.version_id ?? null, proposed_at: proposal.run.updated_at, decision: decided && (!storyboard || decided.created_at > proposal.run.updated_at) ? decided.decision : null,
        best_of: proposal.proposal.best_of, qc_summary: proposal.proposal.qc_summary, review_summary: proposal.proposal.review_summary } : null,
      clip_set: clipSet, drafts, drafts_note: allSaved ? stages.at(-1)!.detail : null, usage: includeDetails ? this.usage(song, aspect, storyboard, run, capsByProject) : null,
      ...(storyboard?.execution_backend ? { execution_backend: storyboard.execution_backend } : {}),
      ...(storyboard?.render_mode ? { render_mode: storyboard.render_mode } : {}),
      ...(storyboard?.lip_sync_mode ? { lip_sync_mode: storyboard.lip_sync_mode } : {}),
      ...(storyboard?.execution_backend === "avs_local" ? { paid: false } : {}),
      ...(ended ? { closure: ended } : {}) });
  }

  /**
   * "镜头已用 n/上限 · 累计 X 币" of the aspect: per shot the successful versions of the paid-submission ledger against the cap (3) and the ones in flight, the coins of the paid tasks
   * counted for the aspect, and the confirmed storyboard's estimate. Read only. Without the ledger installed (a legacy store) the per-shot counts are unknown, so only the coins show.
   */
  private usage(song: Song, aspect: MVAspectRatio, storyboard: MvStoryboardView | null, run: RunRow | undefined, capsByProject: Map<string, PaidCapsEntry[]>): MvAspectUsage | null {
    const mvProjectId = storyboard?.mv_project_id ?? run?.mv_project_id ?? null;
    if (!mvProjectId) return null;
    if (storyboard?.execution_backend === "avs_local") {
      const shots = storyboard.shots.map(shot => ({ shot_id: shot.id, used: 0, cap: MV_CAPS.shot_video_successful_versions, in_flight: 0 }));
      return { used: 0, cap: shots.reduce((sum, shot) => sum + shot.cap, 0), in_flight: 0, shots, coins_total: 0,
        estimate: { expected_coins: 0, max_coins: 0, basis: "estimate", note: storyboard.estimate.history.note } };
    }
    try {
      const prefix = `mv:${song.song_id}:${mvAspectTag(aspect)}.`, store = this.runtime.getStore(), gate = paidGateFor(store);
      let projectCaps: PaidCapsEntry[] = [];
      if (gate?.ready()) {
        projectCaps = capsByProject.get(mvProjectId) ?? gate.caps(mvProjectId);
        capsByProject.set(mvProjectId, projectCaps);
      }
      const caps = projectCaps.filter(entry => entry.target_key.startsWith(prefix) && !entry.target_key.slice(prefix.length).includes(":"));
      const capOf = new Map(caps.map(entry => [entry.target_key.slice(prefix.length), entry.cap]));
      const shotIds = storyboard ? storyboard.shots.map(shot => shot.id) : [...capOf.keys()];
      const shots = shotIds.map(shotId => {
        const entry = capOf.get(shotId);
        return { shot_id: shotId, used: entry?.used ?? 0, cap: entry?.limit ?? MV_CAPS.shot_video_successful_versions, in_flight: entry?.in_flight ?? 0 };
      });
      const runs = (this.db.prepare("SELECT node_run_id FROM paid_submissions WHERE project_id=? AND substr(target_key,1,?)=? AND charge_state='counted' AND node_run_id IS NOT NULL").all(mvProjectId, prefix.length, prefix) as Array<{ node_run_id: string }>).map(row => row.node_run_id);
      const coins = coinsOfNodeRuns(this.db, runs), total = storyboard?.estimate.total;
      if (!shots.length && coins === null && !storyboard) return null;
      return { used: shots.reduce((sum, shot) => sum + shot.used, 0), cap: shots.reduce((sum, shot) => sum + shot.cap, 0), in_flight: shots.reduce((sum, shot) => sum + shot.in_flight, 0), shots, coins_total: coins,
        estimate: storyboard && total ? { expected_coins: total.expected_coins, max_coins: total.max_coins, basis: "estimate", note: storyboard.estimate.history.note } : null };
    } catch { return null; }
  }

  private stage(key: MvStageKey, state: MvStageView["state"], detail: string, progress: MvStageView["progress"], updatedAt: string | null, extra: { waiting_agent?: boolean; stalled?: boolean } = {}): MvStageView {
    return MvStageView.parse({ key, label: MV_STAGE_LABELS[key], owner: MV_STAGE_OWNERS[key], state, detail, progress, updated_at: updatedAt, stalled: extra.stalled ?? false, waiting_agent: extra.waiting_agent ?? false });
  }
  private stalled(since: string | null): boolean { return since !== null && this.now() - Date.parse(since) >= MV_STALL_MINUTES * 60_000; }

  private legacyStages(proposal: { proposal: MusicMvCandidateSummary; run: { updated_at: string } }, decided: SongMVConfirmation | null): MvStageView[] {
    const old = "这个 MV 是旧流程做的（没有分镜和样片两个阶段）";
    const skipped = (key: MvStageKey, what: string) => this.stage(key, "skipped", `${old}，${what}`, null, null);
    const mv = !decided ? this.stage("mv_confirm", "waiting_user", "请观看成片后「确认 MV」或「不认可」（不认可要点名镜头）", null, proposal.run.updated_at)
      : decided.decision === "approve" ? this.stage("mv_confirm", "done", "你已确认 MV", null, decided.created_at)
      : this.stage("mv_confirm", "pending", `你已不认可镜头 ${decided.rejected_shots.join("、") || "（未点名）"}，等 Agent 返修后重新提议`, null, decided.created_at);
    return [skipped("storyboard_confirm", "不需要确认分镜"), skipped("sample_generation", "没有样片"), skipped("sample_confirm", "不需要确认样片"), skipped("final_generation", "成片已在提议里"), mv,
      skipped("clips_select", "不剪短视频；要做请新开一次完整流程"), skipped("platform_drafts", "不存平台草稿")];
  }

  private stages(f: { song: Song; aspect: MVAspectRatio; run: RunRow | undefined; progress: { sample?: { done: number; total: number } | null; final?: { done: number; total: number } | null; note?: string };
    storyboard: MvStoryboardView | null; sample: MvSampleView | null; clipSet: MvClipSetView | null; drafts: MvDraft[]; proposal: { proposal: MusicMvCandidateSummary; run: { updated_at: string } } | null; decided: SongMVConfirmation | null }): MvStageView[] {
    const { run, progress, storyboard, sample, clipSet, drafts, proposal, decided } = f, sbc = storyboard?.confirmation ?? null, sc = sample?.confirmation ?? null;
    // An MV with a proposal but no storyboard was made before the storyboard flow existed: it has no storyboard / sample / clips / drafts stages. The user can still decide it
    // (read-only history once decided); nothing here opens a paid path.
    if (!storyboard && proposal) return this.legacyStages(proposal, decided);
    const lastReport = run?.updated_at ?? null, coins = (value: number | null | undefined) => value === null || value === undefined ? "暂无历史估算" : `约 ${value} 金币`;
    // An agent stage is waiting for the agent when the user's decision is newer than the agent's last report.
    const waitingSince = (decisionAt: string | null) => decisionAt !== null && (lastReport === null || lastReport <= decisionAt) ? decisionAt : null;
    const agentFlags = (decisionAt: string | null) => { const since = waitingSince(decisionAt); return { waiting_agent: since !== null, stalled: this.stalled(since ?? lastReport) }; };
    const stages: MvStageView[] = [];

    // A reject of the sample MV, or of the finished MV, sends the named shots back to sample generation: the cycle restarts at the later of the two.
    const rejects = [sc?.decision === "reject" ? { at: sc.created_at, shots: sc.rejected_shots } : null, decided?.decision === "reject" ? { at: decided.created_at, shots: decided.rejected_shots } : null]
      .filter((item): item is { at: string; shots: string[] } => item !== null).sort((a, b) => a.at < b.at ? -1 : 1);
    const restart = rejects.at(-1) ?? null;
    const sampleOk = Boolean(sample?.current && storyboard && sbc && sample.plan_digest === storyboard.plan_digest && sample.created_at > sbc.created_at && (restart === null || sample.created_at > restart.at));
    const approvedSample = sampleOk && sc?.decision === "approve" ? sc : null;
    const finalDone = Boolean(approvedSample && proposal && proposal.run.updated_at > approvedSample.created_at);
    const mvDecision = finalDone && decided && decided.created_at > proposal!.run.updated_at ? decided : null;
    const approvedMv = mvDecision?.decision === "approve" ? mvDecision : null;

    // 1. storyboard (the user's page edits make this the agent's turn until it pushes the replanned storyboard)
    stages.push(!storyboard ? this.stage("storyboard_confirm", "pending", "等 Agent 提交分镜和费用估算", null, null)
      : !sbc && storyboard.edits?.status === "pending" ? MvStageView.parse({ ...this.stage("storyboard_confirm", "running", "等 Agent 按你的修改重排分镜", null, storyboard.edits.updated_at,
        { waiting_agent: true, stalled: this.stalled(storyboard.edits.updated_at) }), owner: "agent" })
      : !sbc ? this.stage("storyboard_confirm", "waiting_user", `请确认分镜和费用估算：全部镜头预计${coins(storyboard.estimate.total.expected_coins)}，最多${coins(storyboard.estimate.total.max_coins)}（仅为估算）`, null, storyboard.created_at)
      : this.stage("storyboard_confirm", "done", "你已确认分镜和费用估算", null, sbc.created_at));

    // 2. sample generation (also the rework after a reject)
    if (!sbc) stages.push(this.stage("sample_generation", "pending", "等你确认分镜", null, null));
    else if (sampleOk) stages.push(this.stage("sample_generation", "done", `样片已合成：${sample!.shots.length} 个镜头`, { done: sample!.shots.length, total: sample!.shots.length }, sample!.created_at));
    else {
      const flags = agentFlags(restart?.at ?? sbc.created_at), reported = sample?.reworking_shot_ids?.length
        ? { done: sample.shots.length - sample.reworking_shot_ids.length, total: sample.shots.length } : progress.sample ?? null;
      stages.push(this.stage("sample_generation", "running", sample&&!sample.current ? '镜头正在局部返修，完成后重新装配；旧样片保留回看' : restart ? `按你点名的镜头 ${restart.shots.join("、")} 返修样片` : flags.waiting_agent ? "你已确认分镜，等 Agent 开始生成样片"
        : reported ? `样片生成中 ${reported.done}/${reported.total} 个镜头` : "等 Agent 开始生成样片", reported, lastReport, flags));
    }

    // 3. sample confirmation
    stages.push(!sampleOk ? this.stage("sample_confirm", "pending", restart ? "等 Agent 返修后重新出样片" : "等样片", null, null)
      : !approvedSample ? this.stage("sample_confirm", "waiting_user", `请观看样片：样片已是约 1MP 的成片画质，确认后直接定为成片，不再重新生成，不额外付费（成片阶段${coins(sample!.final_estimate.expected_coins)}）`, null, sample!.created_at)
      : this.stage("sample_confirm", "done", "你已确认样片", null, approvedSample.created_at));

    // 4. final generation
    if (!approvedSample) stages.push(this.stage("final_generation", "pending", "等你确认样片", null, null));
    else if (finalDone) stages.push(this.stage("final_generation", "done", "成片已合成并提议给你", progress.final ?? null, proposal!.run.updated_at));
    else {
      const flags = agentFlags(approvedSample.created_at), reported = progress.final ?? null;
      stages.push(this.stage("final_generation", "running", flags.waiting_agent ? "你已确认样片，等 Agent 把样片定为成片并合成成片 MV（不再重新生成）" : reported ? `成片定稿中 ${reported.done}/${reported.total} 个镜头（样片直接定为成片）` : "等 Agent 把样片定为成片并合成成片 MV", reported, lastReport, flags));
    }

    // 5. MV confirmation
    stages.push(!finalDone ? this.stage("mv_confirm", "pending", decided?.decision === "reject" ? `上次你不认可了镜头 ${decided.rejected_shots.join("、") || "（未点名）"}，返修后会重新提议` : "等成片", null, null)
      : !approvedMv ? this.stage("mv_confirm", "waiting_user", "请观看成片后「确认 MV」或「不认可」（不认可要点名镜头）", null, proposal!.run.updated_at)
      : this.stage("mv_confirm", "done", "你已确认 MV", null, approvedMv.created_at));

    // 6. clips
    const set = clipSet && approvedMv && clipSet.mv_sha256 === approvedMv.mv_sha256 && clipSet.created_at > approvedMv.created_at ? clipSet : null, selection = set?.selection ?? null;
    const shortForm = storyboard?.scope === 'excerpt' && !clipSet;
    stages.push(shortForm ? this.stage("clips_select", "skipped", "短版 MV 本身就是交付视频，无需再剪多条片段", null, approvedMv?.created_at ?? null)
      : !approvedMv ? this.stage("clips_select", "pending", "等你确认 MV", null, null)
      : !set ? this.stage("clips_select", "pending", "等 Agent 剪出 2-3 条 15-60 秒的短视频", null, approvedMv.created_at, agentFlags(approvedMv.created_at))
      : !selection ? this.stage("clips_select", "waiting_user", `请勾选要发布的短视频（共 ${set.clips.length} 条，可以都不选）`, null, set.created_at)
      : this.stage("clips_select", "done", selection.selected.length ? `你勾选了 ${selection.selected.length} 条短视频` : "你选择不发短视频", null, selection.created_at));

    // 7. platform drafts
    const items = shortForm && approvedMv ? ["mv"] : selection ? ["mv", ...selection.selected.map(id => `clip:${id}`)] : [];
    // A draft counts only when it holds the bytes ticked NOW: clip ids are positional (c1..c3), so a re-cut reuses them and a draft of an older cut must not read as saved.
    const wanted = (item: string): string | undefined => item === "mv" ? approvedMv?.mv_sha256 : set?.clips.find(clip => `clip:${clip.clip_id}` === item)?.sha256;
    const newest = (item: string) => drafts.filter(draft => draft.item === item && draft.mv_sha256 === approvedMv?.mv_sha256 && draft.material_sha256 === wanted(item)).at(-1) ?? null;
    const latest = items.map(newest), published = latest.filter(draft => draft?.state === "published").length;
    const saved = latest.filter(draft => draft && ["draft_saved", "published"].includes(draft.state)).length, failed = latest.filter(draft => draft && !["draft_saved", "published", "skipped"].includes(draft.state));
    const platform = mvDraftPlatformOf(f.aspect) === "douyin" ? "抖音" : "B 站";
    if (shortForm ? !approvedMv : !selection) stages.push(this.stage("platform_drafts", "pending", shortForm ? "等你确认短版 MV" : "等你勾选短视频", null, null));
    else if (failed.length) stages.push(this.stage("platform_drafts", "blocked", `${platform}草稿有 ${failed.length} 项没存成：${failed.map(draft => `${draft!.item}（${draft!.reason || draft!.state}）`).join("；")}`, { done: saved, total: items.length }, failed.at(-1)!.created_at));
    else if (saved === items.length) stages.push(this.stage("platform_drafts", "done", published === items.length ? `已发布到${platform}（${published}/${items.length}）` : published ? `${platform}已发布 ${published} 项，其余 ${saved - published} 项已存草稿，等你在平台点发布` : `已存${platform}草稿（${saved}/${items.length}），等你在平台点发布`, { done: saved, total: items.length }, latest.map(draft => draft!.created_at).sort().at(-1)!));
    else stages.push(this.stage("platform_drafts", saved ? "running" : "pending", `${platform}草稿 ${saved}/${items.length}`, { done: saved, total: items.length }, lastReport, agentFlags(selection?.created_at ?? approvedMv!.created_at)));
    return stages;
  }
}
