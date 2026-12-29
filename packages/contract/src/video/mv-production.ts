import { z } from "zod";
import { MvRenderStrategy } from "./seedance.ts";
import { AvsSafeId, AvsRenderMode, AvsSectionLabel, AvsTemplateId, AvsTemplateParams, RenderQaReportV1 } from "./avs-contract-v1.ts";
import { MVExternalSourceLock, MVLipSyncMode } from "./mv-external-music.ts";
import { MvPreflightReview } from "./mv-preflight.ts";
import { MVAspectRatio, MVShotId, MVShotRoute, MvProductionPreparation, MvShotAssets, MvShotConnection, type MVDirectionPlanV2 } from "./mv-direction.ts";

/**
 * Full-MV production contracts (docs/product-spec.md section 3 and 2.6, 7.2): the storyboard the user confirms before any paid generation, the cost estimate,
 * the sample MV the user approves before the extra paid final stage, the short clips the user ticks, the platform drafts, and the pipeline stages of one MV per
 * aspect. Human decisions (storyboard, sample, clips, singer image, MV) are written only by the web page buttons (the Runtime refuses them without the web credential).
 */
const sha = z.string().regex(/^[a-f0-9]{64}$/);
const id = z.string().trim().min(1).max(160);
const timestamp = z.string().datetime({ offset: true });
const note = z.string().trim().min(1).max(2000);

// ---- aspect scoping ---------------------------------------------------------------------------------------------------------------------------
/** Each aspect is its own MV: its own run, proposal, confirmation and attachment. The tag is the one used in release file names (`<slug>-mv-9x16.mp4`). */
export const MV_ASPECT_TAGS = ["9x16", "16x9"] as const;
export const MvAspectTag = z.enum(MV_ASPECT_TAGS);
export type MvAspectTag = z.infer<typeof MvAspectTag>;
export const mvAspectTag = (aspect: MVAspectRatio): MvAspectTag => aspect === "9:16" ? "9x16" : "16x9";
export const mvAspectOfTag = (tag: MvAspectTag): MVAspectRatio => tag === "9x16" ? "9:16" : "16:9";
/** The shot id of a paid target: aspect-scoped, so two aspects of one song never share one per-shot budget (`mv:<song>:<tag>.<shot>`). */
export const mvPaidShotId = (aspect: MVAspectRatio, shotId: string): string => `${mvAspectTag(aspect)}.${shotId}`;
/** The shot id inside a paid target shot id (`9x16.S3` -> `S3`); an id without the aspect prefix is returned as it is. */
export const shotOfMvPaidShotId = (paidShotId: string): { aspect: MVAspectRatio | null; shot_id: string } => {
  const match = /^(9x16|16x9)\.(.+)$/.exec(paidShotId);
  return match ? { aspect: mvAspectOfTag(match[1] as MvAspectTag), shot_id: match[2]! } : { aspect: null, shot_id: paidShotId };
};
/** The sidecar the attach step writes into the release folder, one per aspect (the old single `mv-attachment.json` stays readable). */
export const mvSidecarFile = (aspect: MVAspectRatio): string => `metadata/mv-attachment-${mvAspectTag(aspect)}.json`;
export const MV_LEGACY_SIDECAR_FILE = "metadata/mv-attachment.json" as const;
export const MvSidecarFile = z.enum(["metadata/mv-attachment-9x16.json", "metadata/mv-attachment-16x9.json", MV_LEGACY_SIDECAR_FILE]);
export type MvSidecarFile = z.infer<typeof MvSidecarFile>;

// ---- MV types and per-shot lip-sync (docs/product-spec.md 3.3, 2026-11-10) ------------------------------------------------------------------
/** The MV type only sets the storyboard's default make-up; lip-sync is decided per shot. Dance is not supported yet (shown as coming soon). */
export const MV_TYPES = ["story", "singing", "dance"] as const;
export const MvType = z.enum(MV_TYPES);
export type MvType = z.infer<typeof MvType>;
export const MV_TYPE_LABELS: Record<MvType, string> = { story: "故事 MV", singing: "演唱 MV", dance: "跳舞 MV" };
export const MV_TYPE_DEFAULTS: Record<MvType, string> = {
  story: "按歌词拍一个小故事；只有过场、演唱会这类镜头对口型",
  singing: "固定歌手演唱；约三分之一镜头（副歌等关键句）对口型，其余是表演、剧情和空镜",
  dance: "人物按舞蹈动作参考跳舞；默认都不对口型",
};
/** Types the pipeline can make today. */
export const MV_SUPPORTED_TYPES: readonly MvType[] = ["story", "singing"];
/** A lip-sync shot over an instrumental gap, or with nobody on screen: the storyboard check shows it and the storyboard cannot be confirmed until it is resolved. */
export const MvShotWarningCode = z.enum(["instrumental", "no_person"]);
export type MvShotWarningCode = z.infer<typeof MvShotWarningCode>;
export const MvShotWarning = z.object({ shot_id: MVShotId, code: MvShotWarningCode, message: z.string().min(1).max(500) }).strict();
export type MvShotWarning = z.infer<typeof MvShotWarning>;
export const MvFrameRange = z.object({ start_frame: z.number().int().nonnegative(), end_frame: z.number().int().positive() }).strict();
export type MvFrameRange = z.infer<typeof MvFrameRange>;
/** A lip-sync shot needs at least this share of its frames inside the vocal segments (same threshold as the plan contract). */
export const MV_LIPSYNC_MIN_VOCAL_SHARE = 0.5;
const fmtFrame = (frame: number): string => { const seconds = Math.floor(frame / 24); return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`; };
/**
 * Per-shot lip-sync warnings (pure; the Runtime and the page compute the same list). `lip_sync` is the effective toggle (the user's pending edit when there is one).
 * Without vocal segments the instrumental check is skipped (unknown is not a warning).
 */
export function mvLipSyncShotWarnings(shots: ReadonlyArray<{ id: string; lip_sync: boolean; has_person?: boolean | undefined; start_frame: number; end_frame: number }>, vocalSegments?: ReadonlyArray<MvFrameRange> | null): MvShotWarning[] {
  const warnings: MvShotWarning[] = [];
  for (const shot of shots) {
    if (!shot.lip_sync) continue;
    if (vocalSegments) {
      const length = Math.max(1, shot.end_frame - shot.start_frame);
      const covered = vocalSegments.reduce((sum, range) => sum + Math.max(0, Math.min(range.end_frame, shot.end_frame) - Math.max(range.start_frame, shot.start_frame)), 0);
      if (covered / length < MV_LIPSYNC_MIN_VOCAL_SHARE) warnings.push({ shot_id: shot.id, code: "instrumental", message: `镜头 ${shot.id} 开了对口型，但对应 ${fmtFrame(shot.start_frame)}–${fmtFrame(shot.end_frame)} 基本是间奏，没有人声` });
    }
    if (shot.has_person === false) warnings.push({ shot_id: shot.id, code: "no_person", message: `镜头 ${shot.id} 开了对口型，但画面里没有人物` });
  }
  return warnings;
}

/**
 * The user's pending lip-sync edits that a new storyboard has not honoured (pure; the Runtime refuses the push and `acp mv plan` checks before it): every edit that sets `lip_sync` on a
 * shot the new storyboard still has must find that value on the shot. A removed shot and a note-only edit count as handled (the agent answers a note in the plan itself).
 */
export function mvUnappliedLipSyncEdits(edits: ReadonlyArray<{ shot_id: string; lip_sync?: boolean | undefined }>, shots: ReadonlyArray<{ id: string; lip_sync: boolean }>): Array<{ shot_id: string; lip_sync: boolean }> {
  const byId = new Map(shots.map(shot => [shot.id, shot.lip_sync]));
  const missed: Array<{ shot_id: string; lip_sync: boolean }> = [];
  for (const edit of edits) if (edit.lip_sync !== undefined && byId.has(edit.shot_id) && byId.get(edit.shot_id) !== edit.lip_sync) missed.push({ shot_id: edit.shot_id, lip_sync: edit.lip_sync });
  return missed;
}
export const MV_EDITS_NOT_APPLIED_FIX = "按页面修改重排这些镜头，或请用户在页面上撤回修改";
export const mvEditsNotAppliedMessage = (missed: ReadonlyArray<{ shot_id: string; lip_sync: boolean }>): string =>
  `新分镜没有照你在页面上的修改做：${missed.map(edit => `镜头 ${edit.shot_id} 要${edit.lip_sync ? "开" : "关"}对口型`).join("；")}`;

// ---- storyboard checks (pure) -------------------------------------------------------------------------------------------------------------------
/**
 * The singing MV's default make-up (about a third of the shots, chorus and key lines, lip-sync). Since 2026-11-10 (docs/product-spec.md 3.3) this is a default the director
 * starts from and the user may change shot by shot, no longer a rule: nothing refuses or warns on the share. Kept as an export because the page still shows it as the hint.
 */
export const MV_LIPSYNC_SHARE = { target: 1 / 3, warn_below: 0.2, warn_above: 0.5 } as const;
export interface MVLipSyncCheck { shots: number; lip_sync_shots: number; share: number; warnings: string[] }
export const MV_SINGING_NO_LIPSYNC_WARNING = "演唱 MV 一个对口型镜头都没有：副歌等关键句通常要对口型";
/**
 * Lip-sync is decided per shot (`lip_drive.track !== "none"`); there is no share rule and no refusal. The only plan-level hint is a singing MV with no lip-sync shot at all
 * (a soft warning, shown to the user next to the storyboard; not for a song without any vocal). The two per-shot warnings (instrumental gap, nobody on screen) come from `mvLipSyncShotWarnings`.
 */
export function checkMVLipSyncShots(plan: Pick<MVDirectionPlanV2, "shots">, options: { mv_type: MvType; has_vocals?: boolean }): MVLipSyncCheck {
  const shots = plan.shots.length, lip = plan.shots.filter(shot => shot.lip_drive.track !== "none").length, share = shots ? lip / shots : 0;
  return { shots, lip_sync_shots: lip, share, warnings: options.mv_type === "singing" && options.has_vocals !== false && lip === 0 && shots > 0 ? [MV_SINGING_NO_LIPSYNC_WARNING] : [] };
}

/** The identity of the singer a song is matched to: the subject and every reference image (sha256) of the singer's character card. */
export interface MVSingerIdentity { subject_id: string; reference_sha256s: readonly string[] }
/**
 * Every sing shot must show the matched singer and only the singer, with that singer's references. A plan whose sing shots reference another identity is refused.
 * Returns one message per violation (empty = consistent).
 */
export function checkMVSingerConsistency(plan: Pick<MVDirectionPlanV2, "shots" | "identity_pack">, singer: MVSingerIdentity): string[] {
  const issues: string[] = [], allowed = new Set(singer.reference_sha256s);
  const pack = plan.identity_pack.find(entry => entry.subject_id === singer.subject_id);
  if (!pack) issues.push(`身份包里没有匹配的歌手 ${singer.subject_id}：把歌手的人物规范卡写进 identity_pack（subject_id 用歌手主体 ID，references 用规范卡的参考图）`);
  else for (const reference of pack.references) if (!allowed.has(reference.sha256)) issues.push(`身份包里歌手 ${singer.subject_id} 的参考图 ${reference.sha256.slice(0, 8)} 不属于他的人物规范卡`);
  for (const shot of plan.shots) {
    if (shot.performance !== "sing") continue;
    if (!shot.on_screen.length) issues.push(`演唱镜头 ${shot.id} 没有出镜人物：必须是匹配的歌手 ${singer.subject_id}`);
    if (shot.singing_subject_id) {
      if (shot.singing_subject_id !== singer.subject_id || !shot.on_screen.some(person => person.subject_id === singer.subject_id)) issues.push(`演唱镜头 ${shot.id} 实际主唱不是匹配的歌手 ${singer.subject_id}`);
    } else for (const person of shot.on_screen) if (person.subject_id !== singer.subject_id) issues.push(`演唱镜头 ${shot.id} 出镜的是 ${person.subject_id}，不是匹配的歌手 ${singer.subject_id}：整首歌所有唱歌镜头都要用同一位歌手`);
    for (const reference of shot.references) if (reference.role === "identity" && !allowed.has(reference.sha256)) issues.push(`演唱镜头 ${shot.id} 的身份参考图 ${reference.sha256.slice(0, 8)} 不属于歌手 ${singer.subject_id} 的人物规范卡`);
  }
  return issues;
}

// ---- reject (shot-level) --------------------------------------------------------------------------------------------------------------------------
/** Why a shot is not accepted (structured; a note may add a sentence). */
export const MV_REJECT_REASONS = ["picture", "identity", "lip_sync", "motion", "rhythm", "other"] as const;
export const MvRejectReason = z.enum(MV_REJECT_REASONS);
export type MvRejectReason = z.infer<typeof MvRejectReason>;
export const MV_REJECT_REASON_LABELS: Record<MvRejectReason, string> = { picture: "画面", identity: "人物不像", lip_sync: "口型", motion: "动作", rhythm: "节奏", other: "其他" };
/** A reject names its shots (at least one) and carries reasons and/or a note. Each named shot gets a fresh budget of 3 successful versions. */
export const MvRejectDetail = z.object({
  rejected_shots: z.array(MVShotId).min(1).max(200).refine(list => new Set(list).size === list.length, "镜头不可重复"),
  reasons: z.array(MvRejectReason).max(MV_REJECT_REASONS.length).default([]).refine(list => new Set(list).size === list.length, "原因不可重复"),
  note: note.optional(),
}).strict().refine(value => value.reasons.length > 0 || Boolean(value.note), { message: "不认可要勾选原因，或写一句话", path: ["reasons"] });
export type MvRejectDetail = z.infer<typeof MvRejectDetail>;

// ---- storyboard + estimate ------------------------------------------------------------------------------------------------------------------------
export const MvStoryboardShot = z.object({
  connection: MvShotConnection.optional(),
  singing_subject_id: id.optional(),
  start_state: z.string().optional(), end_state: z.string().optional(),
  id: MVShotId, picture: z.enum(["scene", "studio", "insert_shot"]), performance: z.enum(["sing", "act", "speak"]), lip_sync: z.boolean(),
  video_revision: z.number().int().nonnegative().optional(),
  start_frame: z.number().int().nonnegative(), end_frame: z.number().int().positive(), deliver_frames: z.number().int().positive(), sampling_frames: z.number().int().positive(),
  lyrics: z.array(z.string().max(200)).max(8), goal_text: z.string().max(500),
  keyframe: z.object({ material_id: id, sha256: sha }).strict().optional(),
  /** Somebody is on screen in this shot (optional so older pushes still parse; unknown = no no_person warning). */
  has_person: z.boolean().optional(),
  assets: MvShotAssets.optional(),
  /** Source of the frozen offline shot. Legacy templates omit kind. */
  kind: z.enum(["template", "prerendered_clip"]).optional(),
  asset_id: AvsSafeId.optional(),
  render_strategy: MvRenderStrategy.optional(),
  route: MVShotRoute.optional(),
  template_id: AvsTemplateId.optional(),
  template_params: AvsTemplateParams.optional(),
  seed: z.number().int().nonnegative().optional(),
  section_label: AvsSectionLabel.optional(),
}).strict();
export type MvStoryboardShot = z.infer<typeof MvStoryboardShot>;
/** The exact frozen-plan shot summary shown beside the estimate the user confirms. */
export function mvStoryboardShots(plan: MVDirectionPlanV2): MvStoryboardShot[] {
  return plan.shots.map(shot => ({ id: shot.id, ...(shot.connection ? { connection: shot.connection } : {}), ...(shot.singing_subject_id ? { singing_subject_id: shot.singing_subject_id } : {}), ...(shot.video_revision ? { video_revision: shot.video_revision } : {}), picture: shot.picture, performance: shot.performance, lip_sync: shot.lip_drive.track !== 'none', start_frame: shot.deliver.start_frame, end_frame: shot.deliver.end_frame,
    deliver_frames: shot.deliver.end_frame - shot.deliver.start_frame, sampling_frames: shot.deliver.end_frame - shot.deliver.start_frame + shot.handles.head_frames + shot.handles.tail_frames,
    lyrics: shot.lyrics.slice(0, 8).map(line => line.text.slice(0, 200)), goal_text: shot.goal_text.slice(0, 500), ...(shot.start_state ? { start_state: shot.start_state } : {}), ...(shot.end_state ? { end_state: shot.end_state } : {}), ...(shot.keyframe.route === 'supplied' ? { keyframe: shot.keyframe.ref } : {}), has_person: shot.on_screen.length > 0, ...(shot.assets ? { assets: shot.assets } : {}),
    ...(shot.route !== "h3_singing_single" ? { route: shot.route } : {}),
    ...(shot.template_id ? { template_id: shot.template_id } : {}),
    ...(shot.template_params ? { template_params: shot.template_params } : {}),
    ...(shot.seed !== undefined ? { seed: shot.seed } : {}) }));
}
export const MvLipSyncSummary = z.object({ shots: z.number().int().nonnegative(), lip_sync_shots: z.number().int().nonnegative(), share: z.number().min(0).max(1), warnings: z.array(z.string().max(500)).max(20),
  mv_type: MvType.optional(), shot_warnings: z.array(MvShotWarning).max(400).default([]) }).strict();
export type MvLipSyncSummary = z.infer<typeof MvLipSyncSummary>;
export const MvStageSize = z.object({ width: z.number().int().positive(), height: z.number().int().positive() }).strict();
export const MvSinger = z.object({ subject_id: id, name: z.string().min(1).max(200), card_version: z.number().int().positive() }).strict();
export type MvSinger = z.infer<typeof MvSinger>;

export const MvExecutionBackend = z.enum(["runninghub", "comfyui", "avs_local"]);
export type MvExecutionBackend = z.infer<typeof MvExecutionBackend>;

const PutMvStoryboardInputShape = z.object({
  preparation: MvProductionPreparation.optional(),
  version_id: id, plan_digest: sha, plan_version: z.number().int().positive(), scope: z.enum(["excerpt", "full"]), duration_seconds: z.number().positive(),
  run_root: z.string().min(1).max(500), mv_project_id: id, singer: MvSinger.nullable(),
  site: z.enum(["international", "cn"]).optional(), runninghub_workflow_id: z.string().regex(/^\d{12,25}$/).optional(),
  execution_backend: MvExecutionBackend.optional(),
  render_mode: AvsRenderMode.optional(),
  lip_sync_mode: MVLipSyncMode.optional(),
  external_source_lock: MVExternalSourceLock.optional(),
  /** The size (~1MP, 768 px short side) every shot is generated at; code_motion allows final delivery sizes (1080x1920 / 1920x1080). */
  sample: MvStageSize,
  shots: z.array(MvStoryboardShot).min(1).max(400), lip_sync: MvLipSyncSummary,
  /** Added 2026-11-10 (optional so older CLIs still push): the MV type, the window in absolute song frames and the measured vocal segments (the music timeline and the instrumental check). */
  mv_type: MvType.optional(), window: MvFrameRange.optional(), vocal_segments: z.array(MvFrameRange).max(400).optional(),
  lyric_cues: z.array(z.object({ start_frame: z.number().int().nonnegative(), end_frame: z.number().int().positive(), text: z.string().min(1).max(2000) }).strict().refine(cue => cue.end_frame > cue.start_frame)).max(2000).optional(),
  qa_summary: RenderQaReportV1.optional(),
}).strict();

/** The agent pushes the frozen plan; the Runtime computes the estimate from history and stores both for the user to confirm on the page. */
export const PutMvStoryboardInput = PutMvStoryboardInputShape.superRefine((input, ctx) => {
  const isOffline = input.render_mode === "code_motion" || input.execution_backend === "avs_local";
  if (isOffline) {
    if (input.site || input.runninghub_workflow_id || input.execution_backend && input.execution_backend !== "avs_local") {
      ctx.addIssue({ code: "custom", path: ["execution_backend"], message: "本地分镜不能混用云端工作流" });
    }
    const kinds = new Set(input.shots.map(shot => shot.kind ?? "template"));
    if (input.render_mode === "hybrid_composite" ? kinds.size !== 2 :
        kinds.size !== 1 || !kinds.has(input.render_mode === "ai_video" ? "prerendered_clip" : "template")) {
      ctx.addIssue({ code: "custom", path: ["shots"], message: "镜头来源与离线模式不匹配" });
    }
    for (const [i, shot] of input.shots.entries()) {
      const clip = shot.kind === "prerendered_clip";
      if ((clip ? !shot.asset_id || shot.template_id !== undefined || shot.template_params !== undefined :
           shot.asset_id !== undefined || input.render_mode === "hybrid_composite" && !shot.template_id) ||
          (shot.render_strategy && shot.render_strategy !== (clip ? "ai_video" : "code_motion"))) {
        ctx.addIssue({ code: "custom", path: ["shots", i], message: "请核对镜头来源、素材和模板 ID" });
      }
    }
  } else {
    if (!input.site) ctx.addIssue({ code: "custom", path: ["site"], message: "云端 H3/RunningHub 分镜必须指定 site" });
    if (!input.runninghub_workflow_id) ctx.addIssue({ code: "custom", path: ["runninghub_workflow_id"], message: "云端 H3/RunningHub 分镜必须指定 runninghub_workflow_id" });
  }
  if (input.external_source_lock && input.lip_sync_mode === "sing" && !input.external_source_lock.vocal) {
    ctx.addIssue({ code: "custom", path: ["lip_sync_mode"], message: "外部单轨成品歌未提供人声分轨，不可使用 lip_sync_mode=sing" });
  }
});
export type PutMvStoryboardInput = z.infer<typeof PutMvStoryboardInput>;

/** Per-attempt coins come from the cloud task receipts of the same workflow (an ESTIMATE, always marked). Null where there is no history. */
export const MvEstimateShot = z.object({
  shot_id: MVShotId, sampling_frames: z.number().int().positive(), versions_cap: z.number().int().positive(),
  coins_per_attempt: z.number().nonnegative().nullable(), sample_max_coins: z.number().nonnegative().nullable(),
  final_coins: z.number().nonnegative().nullable(),
}).strict();
export const MvEstimate = z.object({
  schema: z.literal("acp-mv-estimate-v1"), basis: z.literal("estimate"),
  history: z.object({ samples: z.number().int().nonnegative(), median_coins: z.number().nonnegative().nullable(), coins_per_frame: z.number().nonnegative().nullable(), workflow: z.string(), note: z.string() }).strict(),
  versions_cap: z.number().int().positive(), shots: z.array(MvEstimateShot),
  sample_stage: z.object({ shots: z.number().int().nonnegative(), max_attempts: z.number().int().nonnegative(), expected_coins: z.number().nonnegative().nullable(), max_coins: z.number().nonnegative().nullable() }).strict(),
  final_stage: z.object({ shots: z.number().int().nonnegative(), expected_coins: z.number().nonnegative().nullable(), max_coins: z.number().nonnegative().nullable(), pixel_ratio: z.number().positive(), note: z.string() }).strict(),
  total: z.object({ expected_coins: z.number().nonnegative().nullable(), max_coins: z.number().nonnegative().nullable() }).strict(),
  unavailable_reason: z.string().nullable(),
}).strict();
export type MvEstimate = z.infer<typeof MvEstimate>;

export const MvStoryboardActor = z.object({ kind: z.literal("human"), surface: z.literal("mv_pipeline_page"), identity: z.literal("user-web-mv-pipeline") }).strict();
export const MV_PAGE_ACTOR = Object.freeze({ kind: "human", surface: "mv_pipeline_page", identity: "user-web-mv-pipeline" } as const);
export const CreateMvCastConfirmationInput = z.object({ plan_digest: sha }).strict();
export type CreateMvCastConfirmationInput = z.infer<typeof CreateMvCastConfirmationInput>;
export const MvCastConfirmation = z.object({ confirmation_id: id, storyboard_id: id, song_id: id, aspect: MVAspectRatio, plan_digest: sha, actor: MvStoryboardActor, created_at: timestamp }).strict();
export type MvCastConfirmation = z.infer<typeof MvCastConfirmation>;
export const CreateMvStoryboardConfirmationInput = z.object({ plan_digest: sha, estimate_digest: sha, review: MvPreflightReview.optional() }).strict();
export type CreateMvStoryboardConfirmationInput = z.infer<typeof CreateMvStoryboardConfirmationInput>;
export const MvStoryboardConfirmation = z.object({
  confirmation_id: id, storyboard_id: id, song_id: id, aspect: MVAspectRatio, plan_digest: sha, estimate_digest: sha, review: MvPreflightReview.optional(), actor: MvStoryboardActor, created_at: timestamp,
}).strict();
export type MvStoryboardConfirmation = z.infer<typeof MvStoryboardConfirmation>;
/**
 * The user's per-shot changes to a pushed storyboard (the lip-sync toggle and a note per shot). They do not change the frozen plan: the agent replans the changed shots
 * (a new plan version, new estimate), pushes it, and the edits read `applied`. Edits made against an older storyboard read `stale`.
 */
export const MvStoryboardShotEdit = z.object({ shot_id: MVShotId, render_strategy: MvRenderStrategy.optional(), lip_sync: z.boolean().optional(), note: z.string().trim().min(1).max(500).optional(),
  person_asset_id: id.nullable().optional(), scene_asset_id: id.optional(), regenerate_frame: z.literal(true).optional(), regenerate_video: z.literal(true).optional(),
  supporting_person_asset_ids: z.array(id).max(2).refine(ids => new Set(ids).size === ids.length, "配角不可重复").optional(),
  template_id: AvsTemplateId.optional(), template_params: AvsTemplateParams.optional(), seed: z.number().int().nonnegative().optional(),
}).strict().refine(value => value.render_strategy !== undefined || value.lip_sync !== undefined || value.note !== undefined || value.person_asset_id !== undefined || value.supporting_person_asset_ids !== undefined || value.scene_asset_id !== undefined || value.regenerate_frame || value.regenerate_video || value.template_id !== undefined || value.template_params !== undefined || value.seed !== undefined, "每条修改至少指定一项内容");
export type MvStoryboardShotEdit = z.infer<typeof MvStoryboardShotEdit>;
export function mvUnappliedVisualEdits(edits: readonly MvStoryboardShotEdit[], shots: ReadonlyArray<Pick<MvStoryboardShot, "id" | "assets" | "video_revision">>, previous?: ReadonlyArray<Pick<MvStoryboardShot, "id" | "video_revision">>): string[] {
  const byId = new Map(shots.map(shot => [shot.id, shot]));
  return edits.flatMap(edit => {
    const shot = byId.get(edit.shot_id);
    if (!shot) return [];
    return [
      ...(edit.person_asset_id !== undefined && (shot.assets?.person?.asset_id ?? null) !== edit.person_asset_id ? [`镜头 ${edit.shot_id} 没有应用指定人物`] : []),
      ...(edit.supporting_person_asset_ids !== undefined && JSON.stringify((shot.assets?.supporting_people ?? []).map(person => person.asset_id).sort()) !== JSON.stringify([...edit.supporting_person_asset_ids].sort()) ? [`镜头 ${edit.shot_id} 没有应用指定配角`] : []),
      ...(edit.scene_asset_id !== undefined && shot.assets?.scene.asset_id !== edit.scene_asset_id ? [`镜头 ${edit.shot_id} 没有应用指定场景`] : []),
      ...(edit.regenerate_video && previous && (shot.video_revision ?? 0) <= (previous.find(old => old.id === shot.id)?.video_revision ?? 0) ? [`镜头 ${edit.shot_id} 没有开启新的视频版本`] : []),
    ];
  });
}
export const PutMvStoryboardEditsInput = z.object({
  storyboard_id: id, plan_digest: sha,
  shots: z.array(MvStoryboardShotEdit).max(400).refine(list => new Set(list.map(entry => entry.shot_id)).size === list.length, "镜头不可重复"),
  note: z.string().trim().max(2000).optional(),
}).strict();
export type PutMvStoryboardEditsInput = z.infer<typeof PutMvStoryboardEditsInput>;
export const MvStoryboardEdits = z.object({
  edits_id: id, song_id: id, aspect: MVAspectRatio, storyboard_id: id, plan_digest: sha, shots: z.array(MvStoryboardShotEdit), note: z.string().nullable(),
  status: z.enum(["pending", "applied", "stale"]),
  /** Warnings of the storyboard with these edits applied (mvLipSyncShotWarnings). */
  shot_warnings: z.array(MvShotWarning), actor: z.string(), created_at: timestamp, updated_at: timestamp,
}).strict();
export type MvStoryboardEdits = z.infer<typeof MvStoryboardEdits>;
export const MvStoryboardView = z.object({
  preparation: MvProductionPreparation.optional(),
  keyframe_history: z.array(z.object({ shot_id: MVShotId, material_id: id, sha256: sha, created_at: timestamp }).strict()).optional(),
  storyboard_id: id, song_id: id, aspect: MVAspectRatio, version_id: id, plan_digest: sha, plan_version: z.number().int().positive(), scope: z.enum(["excerpt", "full"]), duration_seconds: z.number().positive(),
  run_root: z.string(), mv_project_id: id, singer: MvSinger.nullable(), site: z.enum(["international", "cn"]).optional(), sample: MvStageSize, final: MvStageSize,
  execution_backend: MvExecutionBackend.optional(), render_mode: AvsRenderMode.optional(), lip_sync_mode: MVLipSyncMode.optional(), external_source: z.boolean().optional(), qa_summary: RenderQaReportV1.optional(),
  shots: z.array(MvStoryboardShot), lip_sync: MvLipSyncSummary, estimate: MvEstimate, estimate_digest: sha, created_at: timestamp,
  /** The newest pushed storyboard of the aspect (an older one can no longer be confirmed). */
  current: z.boolean(), confirmation: MvStoryboardConfirmation.nullable(),
  cast_confirmation: MvCastConfirmation.nullable().optional(),
  lyric_cues: PutMvStoryboardInputShape.shape.lyric_cues,
  mv_type: MvType.optional(), window: MvFrameRange.optional(), vocal_segments: z.array(MvFrameRange).max(400).optional(),
  /** The user's pending per-shot changes on the page (null = none); while they differ from the plan the storyboard cannot be confirmed and the agent replans. */
  edits: MvStoryboardEdits.nullable().optional(),
}).strict();
export type MvStoryboardView = z.infer<typeof MvStoryboardView>;

// ---- sample MV ----------------------------------------------------------------------------------------------------------------------------------
export const MvSampleShot = z.object({
  shot_id: MVShotId, version: z.number().int().positive(), attempt: z.number().int().positive(), job_id: id, node_run_id: id,
  sample_material_id: id, sample_sha256: sha,
}).strict();
export type MvSampleShot = z.infer<typeof MvSampleShot>;
/** The agent registers the assembled sample MV (shots at sample resolution) for the user to watch. */
export const RegisterMvSampleInput = z.object({
  version_id: id, plan_digest: sha, mv_project_id: id, assembly: z.number().int().positive(), mv_material_id: id, mv_sha256: sha,
  duration_seconds: z.number().positive(), qc_notes: z.array(z.string().max(400)).max(30).default([]), shots: z.array(MvSampleShot).min(1).max(400),
  render_mode: AvsRenderMode.optional(), paid: z.boolean().optional(), qa: RenderQaReportV1.optional(), avs_receipt_sha256: sha.optional(),
}).strict();
export type RegisterMvSampleInput = z.infer<typeof RegisterMvSampleInput>;
export const MvSampleActor = MvStoryboardActor;
export const CreateMvSampleConfirmationInput = z.object({
  decision: z.enum(["approve", "reject"]), sample_digest: sha,
  rejected_shots: MvRejectDetail.shape.rejected_shots.optional(), reasons: MvRejectDetail.shape.reasons.optional(), note: note.optional(),
}).strict().superRefine((value, ctx) => {
  const fail = (path: string, message: string) => ctx.addIssue({ code: "custom", path: [path], message });
  if (value.decision === "approve") {
    if (value.rejected_shots?.length || value.reasons?.length) fail("rejected_shots", "认可样片不能带镜头或原因");
  } else {
    if (!value.rejected_shots?.length) fail("rejected_shots", "不认可样片要点名镜头");
    if (!value.reasons?.length && !value.note) fail("reasons", "不认可要勾选原因，或写一句话");
  }
});
export type CreateMvSampleConfirmationInput = z.infer<typeof CreateMvSampleConfirmationInput>;
export const MvSampleApproval = z.object({ shot_id: MVShotId, approval_id: id, final_width: z.number().int().positive(), final_height: z.number().int().positive() }).strict();
export type MvSampleApproval = z.infer<typeof MvSampleApproval>;
export const MvSampleConfirmation = z.object({
  confirmation_id: id, sample_id: id, song_id: id, aspect: MVAspectRatio, sample_digest: sha, decision: z.enum(["approve", "reject"]),
  rejected_shots: z.array(MVShotId), reasons: z.array(MvRejectReason), note: z.string().nullable(),
  /** Approve only: one stored sample approval per shot (the final stage gate reads them). */
  approvals: z.array(MvSampleApproval), actor: MvStoryboardActor, created_at: timestamp,
}).strict();
export type MvSampleConfirmation = z.infer<typeof MvSampleConfirmation>;
export const MvSampleView = z.object({
  sample_id: id, song_id: id, aspect: MVAspectRatio, version_id: id, plan_digest: sha, mv_project_id: id, assembly: z.number().int().positive(), mv_material_id: id, mv_sha256: sha,
  duration_seconds: z.number().positive(), qc_notes: z.array(z.string()), shots: z.array(MvSampleShot), sample_digest: sha,
  /** What the approval releases: the sample shots are adopted as the final (no regeneration), so this is 0 coins (shown on the confirmation). */
  final_estimate: z.object({ shots: z.number().int().nonnegative(), expected_coins: z.number().nonnegative().nullable(), max_coins: z.number().nonnegative().nullable(), basis: z.literal("estimate"), note: z.string() }).strict(),
  created_at: timestamp, current: z.boolean(), confirmation: MvSampleConfirmation.nullable(),
  reworking_shot_ids: z.array(MVShotId).optional(),
  render_mode: AvsRenderMode.optional(), paid: z.boolean().optional(), qa: RenderQaReportV1.optional(), avs_receipt_sha256: sha.optional(),
}).strict();
export type MvSampleView = z.infer<typeof MvSampleView>;

/** A local rework revokes the assembly decision, while unaffected registered shots retain their evidence. */
export function mvSampleShotForProgress(sample: MvSampleView | null | undefined, planDigest: string | undefined, shotId: string): MvSampleShot | undefined {
  if (!sample || sample.plan_digest !== planDigest || (!sample.current && !sample.reworking_shot_ids?.length) || sample.reworking_shot_ids?.includes(shotId)) return undefined;
  return sample.shots.find(shot => shot.shot_id === shotId);
}

// ---- short clips ----------------------------------------------------------------------------------------------------------------------------------
export const MV_CLIP_SECONDS = { min: 15, max: 60 } as const;
export const MV_CLIP_COUNT = { min: 2, max: 3 } as const;
export const MvClip = z.object({
  clip_id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/), label: z.string().min(1).max(120), material_id: id, sha256: sha,
  start_sec: z.number().nonnegative(), end_sec: z.number().positive(), duration_sec: z.number().min(MV_CLIP_SECONDS.min).max(MV_CLIP_SECONDS.max),
  lines: z.array(z.string().max(200)).max(40), subtitles_burned: z.literal(true), cover_material_id: id.nullable().default(null),
}).strict().refine(clip => clip.end_sec > clip.start_sec, "片段终点必须晚于起点");
export type MvClip = z.infer<typeof MvClip>;
/** The agent registers the clips it cut locally from the confirmed MV (no generation cost). */
export const RegisterMvClipsInput = z.object({
  mv_sha256: sha, mv_project_id: id, clips: z.array(MvClip).min(MV_CLIP_COUNT.min).max(MV_CLIP_COUNT.max),
}).strict().refine(value => new Set(value.clips.map(clip => clip.clip_id)).size === value.clips.length, "clip_id 不可重复");
export type RegisterMvClipsInput = z.infer<typeof RegisterMvClipsInput>;
export const CreateMvClipSelectionInput = z.object({ clip_set_id: id, selected: z.array(z.string()).max(MV_CLIP_COUNT.max) }).strict()
  .refine(value => new Set(value.selected).size === value.selected.length, "勾选不可重复");
export type CreateMvClipSelectionInput = z.infer<typeof CreateMvClipSelectionInput>;
export const MvClipSelection = z.object({ selection_id: id, clip_set_id: id, song_id: id, aspect: MVAspectRatio, selected: z.array(z.string()), actor: MvStoryboardActor, created_at: timestamp }).strict();
export type MvClipSelection = z.infer<typeof MvClipSelection>;
export const MvClipSetView = z.object({
  clip_set_id: id, song_id: id, aspect: MVAspectRatio, mv_sha256: sha, clips: z.array(MvClip), created_at: timestamp, current: z.boolean(), selection: MvClipSelection.nullable(),
}).strict();
export type MvClipSetView = z.infer<typeof MvClipSetView>;

// ---- platform drafts --------------------------------------------------------------------------------------------------------------------------------
export const MV_DRAFT_PLATFORMS = ["douyin", "bilibili"] as const;
export const MvDraftPlatform = z.enum(MV_DRAFT_PLATFORMS);
export type MvDraftPlatform = z.infer<typeof MvDraftPlatform>;
/** 9:16 goes to the Douyin drafts, 16:9 to the Bilibili drafts. */
export const mvDraftPlatformOf = (aspect: MVAspectRatio): MvDraftPlatform => aspect === "9:16" ? "douyin" : "bilibili";
export const MvDraftState = z.enum(["draft_saved", "published", "not_logged_in", "blocked", "failed", "skipped"]);
export type MvDraftState = z.infer<typeof MvDraftState>;
export const RecordMvDraftInput = z.object({
  platform: MvDraftPlatform, item: z.string().regex(/^(mv|clip:[A-Za-z0-9][A-Za-z0-9_-]{0,63})$/), mv_sha256: sha, material_sha256: sha,
  state: MvDraftState, platform_draft_id: z.string().max(200).nullable().default(null), draft_url: z.string().max(1000).nullable().default(null),
  screenshot_material_id: id.nullable().default(null), reason: z.string().max(500).default(""),
}).strict().refine(input => input.state !== "published" || input.reason.trim().length > 0, { message: "发布回执须注明平台核对依据", path: ["reason"] });
export type RecordMvDraftInput = z.infer<typeof RecordMvDraftInput>;
export const MvPublicationReceipt = z.object({
  schema: z.literal("acp-mv-publication-receipt-v1"), song_id: id, aspect: MVAspectRatio,
  records: z.array(RecordMvDraftInput).min(1),
}).strict();
export type MvPublicationReceipt = z.infer<typeof MvPublicationReceipt>;
export const MvDraft = z.object({
  draft_record_id: id, song_id: id, aspect: MVAspectRatio, platform: MvDraftPlatform, item: z.string(), mv_sha256: sha, material_sha256: sha, state: MvDraftState,
  platform_draft_id: z.string().nullable(), draft_url: z.string().nullable(), screenshot_material_id: z.string().nullable(), reason: z.string(), created_at: timestamp,
}).strict();
export type MvDraft = z.infer<typeof MvDraft>;
export const MvDraftListResponse = z.object({ drafts: z.array(MvDraft) }).strict();
export type MvDraftListResponse = z.infer<typeof MvDraftListResponse>;

// ---- progress + pipeline stages ----------------------------------------------------------------------------------------------------------------------
export const MV_STAGE_KEYS = ["storyboard_confirm", "sample_generation", "sample_confirm", "final_generation", "mv_confirm", "clips_select", "platform_drafts"] as const;
export const MvStageKey = z.enum(MV_STAGE_KEYS);
export type MvStageKey = z.infer<typeof MvStageKey>;
export const MV_STAGE_LABELS: Record<MvStageKey, string> = {
  storyboard_confirm: "分镜确认", sample_generation: "样片生成", sample_confirm: "确认样片", final_generation: "成片生成", mv_confirm: "确认 MV", clips_select: "短视频勾选", platform_drafts: "平台草稿",
};
export const MV_STAGE_OWNERS: Record<MvStageKey, "user" | "agent"> = {
  storyboard_confirm: "user", sample_generation: "agent", sample_confirm: "user", final_generation: "agent", mv_confirm: "user", clips_select: "user", platform_drafts: "agent",
};
/** No progress for this long while an agent stage is running marks the stage as possibly stalled (docs/product-spec.md 7.2). */
export const MV_STALL_MINUTES = 15;
export const MvStageState = z.enum(["pending", "running", "waiting_user", "done", "blocked", "skipped"]);
export type MvStageState = z.infer<typeof MvStageState>;
export const MvStageView = z.object({
  key: MvStageKey, label: z.string(), owner: z.enum(["user", "agent", "system"]), state: MvStageState, detail: z.string(),
  progress: z.object({ done: z.number().int().nonnegative(), total: z.number().int().nonnegative() }).strict().nullable(),
  updated_at: timestamp.nullable(), stalled: z.boolean(),
  /** The user's decision is in and the agent has not picked it up yet. */
  waiting_agent: z.boolean(),
}).strict();
export type MvStageView = z.infer<typeof MvStageView>;

/** What the agent reports while it works (best effort; the page and the stall mark read it). */
export const PutMvProgressInput = z.object({
  version_id: id, mv_project_id: id.nullable().default(null), run_root: z.string().max(500).nullable().default(null), phase: z.string().min(1).max(80),
  sample: z.object({ done: z.number().int().nonnegative(), total: z.number().int().nonnegative() }).strict().nullable().default(null),
  final: z.object({ done: z.number().int().nonnegative(), total: z.number().int().nonnegative() }).strict().nullable().default(null),
  note: z.string().max(400).default(""), singer_subject_id: id.nullable().default(null),
}).strict();
export type PutMvProgressInput = z.infer<typeof PutMvProgressInput>;

/** The finished MV the agent proposed for this aspect (what the page confirms with 确认 MV / 不认可). */
const MvProposalReviewBlock = z.object({ verdict: z.string().min(1).max(80), notes: z.array(z.string().max(400)).max(50).default([]) }).strict();
export const MvProposalRef = z.object({
  proposal_digest: sha, mv_sha256: sha, mv_material_id: id, version_id: z.string().nullable(), proposed_at: timestamp, decision: z.enum(["approve", "reject"]).nullable(),
  /** What the page shows next to the video: the MV did not pass every check (best of the versions), the deterministic QC and the (optional) model review. */
  best_of: z.boolean().default(false), qc_summary: MvProposalReviewBlock.nullable().default(null), review_summary: MvProposalReviewBlock.nullable().default(null),
}).strict();
export type MvProposalRef = z.infer<typeof MvProposalRef>;

/**
 * "镜头已用 n/上限 · 累计 X 币" of one aspect (docs/product-spec.md 5.2). Per shot: successful versions used against the cap (3) and the ones still being made, from the Runtime's paid-submission
 * ledger; `coins_total` is what the aspect's paid tasks cost so far (null = unknown); `estimate` is the confirmed storyboard's estimate (null before a storyboard). Never a quote.
 */
export const MvAspectUsage = z.object({
  used: z.number().int().nonnegative(), cap: z.number().int().nonnegative(), in_flight: z.number().int().nonnegative(),
  shots: z.array(z.object({ shot_id: z.string(), used: z.number().int().nonnegative(), cap: z.number().int().positive(), in_flight: z.number().int().nonnegative() }).strict()),
  coins_total: z.number().nonnegative().nullable(),
  estimate: z.object({ expected_coins: z.number().nonnegative().nullable(), max_coins: z.number().nonnegative().nullable(), basis: z.literal("estimate"), note: z.string() }).strict().nullable(),
}).strict();
export type MvAspectUsage = z.infer<typeof MvAspectUsage>;

// ---- ending a run that will not be finished ---------------------------------------------------------------------------------------------------
/**
 * The user ended one aspect's MV run without finishing it (docs/product-spec.md 3.11): `superseded` (the MV was made another way, for example in the video workspace)
 * or `abandoned`. The agent records it on the user's instruction, quoting the user's words; nothing is deleted. The record is append-only and the end is recoverable:
 * any later work on the aspect (a progress report, storyboard, sample, decision or draft) reopens the run, and `acp mv auto` resumes an ended run only with --reopen.
 */
export const MV_RUN_CLOSURE_REASONS = ["superseded", "abandoned"] as const;
export const MvRunClosureReason = z.enum(MV_RUN_CLOSURE_REASONS);
export type MvRunClosureReason = z.infer<typeof MvRunClosureReason>;
export const MV_RUN_CLOSURE_LABELS: Record<MvRunClosureReason, string> = { superseded: "已被取代", abandoned: "已放弃" };
export const CloseMvRunInput = z.object({
  reason: MvRunClosureReason,
  /** One sentence: what replaced it, or why it is not wanted. */
  note: z.string().trim().min(1).max(400),
  /** The user's instruction to end it, verbatim. */
  user_words: z.string().trim().min(1).max(2000),
  /** What replaced it, for example 「视频工作区 proj_x 的成片」 (superseded only). */
  superseded_by: z.string().trim().min(1).max(300).optional(),
}).strict().superRefine((value, ctx) => {
  if (value.superseded_by !== undefined && value.reason !== "superseded") ctx.addIssue({ code: "custom", path: ["superseded_by"], message: "superseded_by 只用于 reason=superseded" });
});
export type CloseMvRunInput = z.infer<typeof CloseMvRunInput>;
export const MvRunClosure = z.object({
  closure_id: id, song_id: id, aspect: MVAspectRatio, reason: MvRunClosureReason, note: z.string(), user_words: z.string(), superseded_by: z.string().nullable(),
  /** Who wrote the record (the agent, on the user's instruction). */
  closed_by: z.string(), created_at: timestamp,
}).strict();
export type MvRunClosure = z.infer<typeof MvRunClosure>;

export const MvAspectView = z.object({
  /** Null before the storyboard says (older runs read as singing on the page). */
  mv_type: MvType.nullable().optional(),
  aspect: MVAspectRatio, tag: MvAspectTag, started: z.boolean(), version_id: z.string().nullable(), phase: z.string().nullable(), stages: z.array(MvStageView),
  current_stage: MvStageKey.nullable(), singer: MvSinger.nullable(), resume_command: z.string().nullable(), updated_at: timestamp.nullable(),
  storyboard: MvStoryboardView.nullable(), sample: MvSampleView.nullable(), proposal: MvProposalRef.nullable(), clip_set: MvClipSetView.nullable(), drafts: z.array(MvDraft),
  /** "已存草稿，等你在平台点发布" once every draft of this aspect is saved. */
  drafts_note: z.string().nullable(),
  /** Null before the aspect has a storyboard or any paid record. Optional so an older Runtime still parses. */
  usage: MvAspectUsage.nullable().default(null),
  subtitle_style_id: z.string().max(160).optional(),
  subtitle_style_pending: z.boolean().optional(),
  subtitle_appearance: z.object({ font_id: z.string().max(80).optional(), color: z.string().regex(/^#[0-9a-f]{6}$/i).optional(), accent: z.string().regex(/^#[0-9a-f]{6}$/i).optional(), position_x: z.number().finite().min(0).max(100).optional(), position_y: z.number().finite().min(0).max(100).optional(), font_size: z.number().finite().min(12).max(200).optional(), font_bold: z.boolean().optional() }).strict().optional(),
  subtitle_preview_material_id: id.nullable().optional(),
  /** Present only while the run is ended (MvRunClosure): every open stage reads skipped, there is no current stage and no resume command. */
  closure: MvRunClosure.optional(),
  execution_backend: MvExecutionBackend.optional(), render_mode: AvsRenderMode.optional(), lip_sync_mode: MVLipSyncMode.optional(), paid: z.boolean().optional(),
}).strict();
export type MvAspectView = z.infer<typeof MvAspectView>;
export const MvPipelineView = z.object({ schema: z.literal("acp-mv-pipeline-v1"), song_id: id, aspects: z.array(MvAspectView) }).strict();
export type MvPipelineView = z.infer<typeof MvPipelineView>;
