import { z } from "zod";
import { SelectSongVersionInput, SongFinalization, SongMaterialIdentity } from "./song.ts";
import { SongHumanAcceptance, SongHumanAcceptanceAudioRole } from "./song-human-acceptance.ts";
import { SongRejectReason } from "./song-production.ts";
import { SongReleaseChoice } from "./song-release-choice.ts";
import { SongMVAspect, SongMVConfirmation, SongMVScope, SongMVWindow, songMVWindowIssue } from "../video/mv-confirmation.ts";
import { MusicPipelineNextStep, MusicPipelineOwner, MusicPipelinePlatformStatus, MusicReleaseCard } from "./music-release-view.ts";
import { MusicPipelineYue2License } from "./yue2-license.ts";
import { PipelineJob, PipelineJobCounts, pipelineJobCounts, pipelineStageAwaitsUser, pipelineStageJobsIssue } from "../pipeline/ci.ts";

/**
 * Song pipeline page (docs/music-pipeline-page-spec-20261017.md). Run snapshots are
 * display-only and pushed by the CLI. Paid renders use the pipeline's standing
 * automation policy by default; historical page decisions retain their original actor.
 * No body here can carry an actor: the Runtime writes decided_by itself.
 */
const id = z.string().trim().min(1).max(160);
const sha = z.string().regex(/^[a-f0-9]{64}$/);
const timestamp = z.string().datetime();
/** Exact text without a trim transform, so the digest is computed over the bytes the client sent. */
const exact = (max: number) => z.string().min(1).max(max).refine(value => value.trim() === value, "不能有首尾空白");

// ---------- Run snapshots (pushed by the CLI, overwritten in place) ----------
export const MUSIC_PIPELINE_RUN_KINDS = ["produce_item", "finish", "release_preflight", "candidate_selection", "cover_candidates", "lyrics_alignment", "mv_candidate"] as const;
export const MusicPipelineRunKind = z.enum(MUSIC_PIPELINE_RUN_KINDS);
export type MusicPipelineRunKind = z.infer<typeof MusicPipelineRunKind>;
/** Fastify's default maxParamLength; longer keys never reach the route. */
export const MUSIC_PIPELINE_RUN_KEY_MAX = 100;
export const MUSIC_PIPELINE_SUMMARY_MAX_BYTES = 64 * 1024;
/**
 * run_key prefix for each kind: produce:<batch_id>:<item_key>, finish:<song_id>:<version_id>, release:<slug>,
 * select:<song_id> (multi-seed candidate selection), covers:<song_id> (cover candidates), align:<song_id>:<version_id> (pre-human lyrics alignment),
 * mv:<song_id> (the MV proposed to the user for 「确认 MV」; P5-A).
 */
export const MUSIC_PIPELINE_RUN_KEY_PREFIX = Object.freeze({ produce_item: "produce:", finish: "finish:", release_preflight: "release:",
  candidate_selection: "select:", cover_candidates: "covers:", lyrics_alignment: "align:", mv_candidate: "mv:" } as const);
export const MusicPipelineRunKey = z.string().min(1).max(MUSIC_PIPELINE_RUN_KEY_MAX).regex(/^(produce|finish|release|select|covers|align|mv):\S+$/,
  "run_key 形如 produce:<batch_id>:<item_key>、finish:<song_id>:<version_id>、release:<slug>、select:<song_id>、covers:<song_id>、align:<song_id>:<version_id> 或 mv:<song_id>");
const summaryBytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).length;
export const MusicPipelineRunSummary = z.record(z.string(), z.unknown()).superRefine((value, ctx) => {
  if (summaryBytes(value) > MUSIC_PIPELINE_SUMMARY_MAX_BYTES) ctx.addIssue({ code: "custom", message: `summary 超过 ${MUSIC_PIPELINE_SUMMARY_MAX_BYTES} 字节` });
});

/** PUT /music/pipeline/runs/:run_key body. Idempotent overwrite; identical bodies leave updated_at unchanged. */
export const UpsertMusicPipelineRunInput = z.object({
  kind: MusicPipelineRunKind, project_id: id, song_id: id.optional(), version_id: id.optional(),
  state: z.string().trim().min(1).max(80), summary: MusicPipelineRunSummary,
}).strict();
export type UpsertMusicPipelineRunInput = z.infer<typeof UpsertMusicPipelineRunInput>;
export type UpsertMusicPipelineRunRequest = z.input<typeof UpsertMusicPipelineRunInput>;
export const MusicPipelineRun = z.object({
  run_key: MusicPipelineRunKey, kind: MusicPipelineRunKind, project_id: id, song_id: id.nullable(), version_id: id.nullable(),
  state: z.string().min(1).max(80), summary: z.record(z.string(), z.unknown()), created_at: timestamp, updated_at: timestamp,
}).strict();
export type MusicPipelineRun = z.infer<typeof MusicPipelineRun>;

// ---------- Summaries of the one-listening-session runs (strict; checked on PUT) ----------
const instant = z.string().datetime({ offset: true });
/** select:<song_id> — packages/cli/src/music-produce.ts selectCandidates (+ batch_id). state `selected` once every candidate settled, else `pending`. */
export const MUSIC_CANDIDATE_SELECTION_SCHEMA = "music-candidate-selection-v1" as const;
export const MusicCandidateSelectionSummary = z.object({
  schema: z.literal(MUSIC_CANDIDATE_SELECTION_SCHEMA), group: z.string().min(1).max(160), song_id: id.nullable(), final: z.boolean(),
  chosen_key: z.string().min(1).max(160).nullable(), chosen_master_version_id: id.nullable(),
  candidates: z.array(z.object({
    key: z.string().min(1).max(160), state: z.string().min(1).max(80), master_version_id: id.nullable(),
    rank: z.array(z.number().finite()).max(32), notes: z.array(z.string().max(400)).max(32),
  }).strict()).min(1).max(16),
  basis: z.string().max(4000), digest: sha, at: instant, batch_id: z.string().min(1).max(160),
  /** music-eval auto only: no version passed model listening and no more automatic revisions are allowed (2 used, or the render cap), so the best of
   * `versions` versions goes to the user (packages/cli/src/music-auto.ts rankVersions). Its candidates are `r<round>:<key>` across rounds. */
  best_of: z.object({ reason: z.enum(["revisions_exhausted", "render_cap"]), versions: z.number().int().min(1).max(16) }).strict().optional(),
}).strict().superRefine((value, ctx) => {
  const keys = value.candidates.map(item => item.key);
  if (new Set(keys).size !== keys.length) ctx.addIssue({ code: "custom", path: ["candidates"], message: "候选 key 必须唯一" });
  if (value.chosen_key !== null && !keys.includes(value.chosen_key)) ctx.addIssue({ code: "custom", path: ["chosen_key"], message: "chosen_key 必须是候选之一" });
  if ((value.chosen_key === null) !== (value.chosen_master_version_id === null)) ctx.addIssue({ code: "custom", path: ["chosen_master_version_id"], message: "chosen_key 与 chosen_master_version_id 必须同时给出或同时为 null" });
  const chosen = value.candidates.find(item => item.key === value.chosen_key);
  if (chosen && chosen.master_version_id !== value.chosen_master_version_id) ctx.addIssue({ code: "custom", path: ["chosen_master_version_id"], message: "chosen_master_version_id 必须是选中候选的母带版本" });
});
export type MusicCandidateSelectionSummary = z.infer<typeof MusicCandidateSelectionSummary>;

/** covers:<song_id> — `acp music-eval cover-candidates`: 3000×3000 JPEG candidates registered as project image materials (no model call by the CLI). */
export const MUSIC_COVER_CANDIDATES_SCHEMA = "music-cover-candidates-v1" as const;
export const MusicCoverCandidateId = z.enum(["a", "b", "c", "d"]);
export const MusicCoverCandidate = z.object({
  candidate_id: MusicCoverCandidateId, material_id: id, sha256: sha, width: z.literal(3000), height: z.literal(3000),
  prompt: z.string().min(1).max(4000), source_sha256: sha,
}).strict();
export type MusicCoverCandidate = z.infer<typeof MusicCoverCandidate>;
export const MusicCoverProvenance = z.object({
  generator: z.string().min(1).max(200), model: z.string().min(1).max(200), generated_at: instant, cover_provenance_sha256: sha,
}).strict();
export const MusicCoverCandidatesSummary = z.object({
  schema: z.literal(MUSIC_COVER_CANDIDATES_SCHEMA), candidates: z.array(MusicCoverCandidate).min(1).max(4), provenance: MusicCoverProvenance,
}).strict().superRefine((value, ctx) => {
  const ids = value.candidates.map(item => item.candidate_id), materials = value.candidates.map(item => item.material_id);
  if (new Set(ids).size !== ids.length || new Set(materials).size !== materials.length) ctx.addIssue({ code: "custom", path: ["candidates"], message: "封面候选的 candidate_id 与 material_id 必须唯一" });
});
export type MusicCoverCandidatesSummary = z.infer<typeof MusicCoverCandidatesSummary>;

/**
 * align:<song_id>:<version_id> — `acp music-eval lyrics-align --finish-run`: the dual-model timeline of the finish run's master, aligned before the
 * user listens. `disputed` = the lines the two models left open (since 2026-10-19 released with the automatic timeline; the page no longer asks the user per line). `line_id` is the sung-line key: the lyrics
 * line_id, with `#<line_index>` appended for a structural repeat, so it is unique.
 */
export const MUSIC_LYRICS_ALIGNMENT_PREHUMAN_SCHEMA = "music-lyrics-alignment-prehuman-v1" as const;
export const MusicLyricsAlignmentDisputedLine = z.object({
  line_id: z.string().min(1).max(200), line_index: z.number().int().nonnegative(), text: z.string().max(4000),
  start: z.number().finite().nonnegative(), end: z.number().finite().nonnegative(),
  heard: z.object({ gemini: z.string().max(4000), qwen: z.string().max(4000) }).strict(), reason: z.string().max(400),
}).strict();
export type MusicLyricsAlignmentDisputedLine = z.infer<typeof MusicLyricsAlignmentDisputedLine>;
export const MusicLyricsTimelineLine = z.object({
  line_id: z.string().min(1).max(200), line_index: z.number().int().nonnegative(), text: z.string().max(4000),
  start: z.number().finite().nonnegative(), end: z.number().finite().nonnegative(), verification: z.enum(['dual_model', 'automatic']),
  /** 0..1, how sure the automatic aligner is about this line's window (product spec 1.10); only the ASR draft records it. */
  confidence: z.number().min(0).max(1).optional(),
}).strict().refine(line => line.end > line.start, { message: '歌词时间窗结束必须晚于开始', path: ['end'] });
/** A line of the automatic alignment the aligner is not sure about (confidence below the policy threshold): the page lists it so the user can listen from its start. */
export const MusicLyricsLowConfidenceLine = z.object({
  line_id: z.string().min(1).max(200), line_index: z.number().int().nonnegative(), text: z.string().max(4000),
  start: z.number().finite().nonnegative(), end: z.number().finite().nonnegative(), confidence: z.number().min(0).max(1),
}).strict().refine(line => line.end > line.start, { message: '歌词时间窗结束必须晚于开始', path: ['end'] });
export type MusicLyricsLowConfidenceLine = z.infer<typeof MusicLyricsLowConfidenceLine>;
export const MusicLyricsTimeline = z.array(MusicLyricsTimelineLine).max(500).superRefine((lines, ctx) => {
  if (new Set(lines.map(line => line.line_id)).size !== lines.length || lines.some((line, index) => line.line_index !== index))
    ctx.addIssue({ code: 'custom', message: '完整歌词时间轴必须按演唱顺序编号且行身份唯一' });
});
export const MusicLyricsAlignmentSummary = z.object({
  schema: z.literal(MUSIC_LYRICS_ALIGNMENT_PREHUMAN_SCHEMA), master_version_id: id, master: SongMaterialIdentity,
  attempt: z.number().int().positive(), evidence_sha256: sha,
  /** auto_aligned_unreviewed = the ASR draft (no model review), released as is with per-line confidence (product spec 1.10); it has no disputed lines. */
  state: z.enum(["verified", "needs_review", "auto_aligned_unreviewed"]),
  disputed: z.array(MusicLyricsAlignmentDisputedLine).max(500),
  timeline: MusicLyricsTimeline.optional(),
  /** auto_aligned_unreviewed only: the threshold the aligner used and the lines below it. */
  confidence_low_below: z.number().min(0).max(1).optional(),
  low_confidence: z.array(MusicLyricsLowConfidenceLine).max(500).default([]),
}).strict().superRefine((value, ctx) => {
  const ids = value.disputed.map(line => line.line_id), indexes = value.disputed.map(line => line.line_index);
  if (new Set(ids).size !== ids.length || new Set(indexes).size !== indexes.length) ctx.addIssue({ code: "custom", path: ["disputed"], message: "争议句的 line_id 与 line_index 必须唯一" });
  if (value.state === "auto_aligned_unreviewed") {
    if (value.disputed.length) ctx.addIssue({ code: "custom", path: ["disputed"], message: "自动对齐草稿没有逐句争议句，把握不高的句子放在 low_confidence" });
    if (value.timeline?.some(line => line.verification !== 'automatic')) ctx.addIssue({ code: 'custom', path: ['timeline'], message: '自动对齐草稿的每一行都是自动对齐' });
    if (value.timeline && value.low_confidence.some(low => !value.timeline!.some(line => line.line_id === low.line_id && line.line_index === low.line_index && line.text === low.text && line.start === low.start && line.end === low.end)))
      ctx.addIssue({ code: 'custom', path: ['low_confidence'], message: '低把握句必须是时间轴里同一行的身份、文本和时码' });
    return;
  }
  if (value.low_confidence.length || value.confidence_low_below !== undefined) ctx.addIssue({ code: "custom", path: ["low_confidence"], message: "只有自动对齐草稿记录把握" });
  if ((value.state === "verified") !== (value.disputed.length === 0)) ctx.addIssue({ code: "custom", path: ["disputed"], message: "verified 时没有争议句，needs_review 时至少一句" });
  if (value.timeline) {
    const open = value.timeline.filter(line => line.verification === 'automatic');
    if (open.length !== value.disputed.length || open.some(line => !value.disputed.some(d => d.line_id === line.line_id && d.line_index === line.line_index && d.text === line.text && d.start === line.start && d.end === line.end)))
      ctx.addIssue({ code: 'custom', path: ['timeline'], message: '自动对齐行必须与待核验行的身份、文本和时码一致' });
  }
});
export type MusicLyricsAlignmentSummary = z.infer<typeof MusicLyricsAlignmentSummary>;

/**
 * mv:<song_id> — the MV the pipeline proposes to the user (`acp mv propose`, P5-C): pushed as display state, overwritten in place by the next proposal.
 * Everything the 「确认 MV」 button binds to is in here: the MV bytes (mv_material_id + mv_sha256, registered as a video material of the song project)
 * and `proposal_digest`, the CLI's sha256 of the proposal the user saw (bytes, window, QC and review summaries). The page posts both back and the Runtime
 * refuses a mismatch with this state, so a re-proposal after the user opened the page cannot be confirmed by a stale click. qc_summary / review_summary
 * are display blocks (a verdict word and the notes behind it); best_of marks an MV that did not pass review and is the best of the allowed attempts.
 * The run state string is display only.
 */
export const MUSIC_MV_CANDIDATE_SCHEMA = "music-mv-candidate-v1" as const;
export const MusicMvReviewBlock = z.object({
  verdict: z.string().trim().min(1).max(80), notes: z.array(z.string().trim().min(1).max(400)).max(50).default([]),
}).strict();
export type MusicMvReviewBlock = z.infer<typeof MusicMvReviewBlock>;
export const MusicMvCandidateSummary = z.object({
  schema: z.literal(MUSIC_MV_CANDIDATE_SCHEMA), mv_material_id: id, mv_sha256: sha,
  cover_material_id: id.optional(), cover_sha256: sha.optional(),
  aspect: SongMVAspect, scope: SongMVScope, window: SongMVWindow.optional(),
  proposal_digest: sha, qc_summary: MusicMvReviewBlock, review_summary: MusicMvReviewBlock, best_of: z.boolean(),
  run_root: z.string().trim().min(1).max(500),
}).strict().superRefine((value, ctx) => {
  const issue = songMVWindowIssue({ scope: value.scope, window: value.window });
  if (issue) ctx.addIssue({ code: "custom", path: ["window"], message: issue });
  if ((value.cover_material_id === undefined) !== (value.cover_sha256 === undefined))
    ctx.addIssue({ code: "custom", path: ["cover_sha256"], message: "cover_material_id 与 cover_sha256 必须同时给出或同时省略" });
});
export type MusicMvCandidateSummary = z.infer<typeof MusicMvCandidateSummary>;

// ---------- Paid render audit (automatic by default; historical page decisions remain readable) ----------
/** Automatic rendering is a pipeline policy, never a fabricated page-button decision. */
export const MUSIC_PAID_RENDER_STANDING_AUTHORIZATION_VIA = "standing_authorization" as const;
export const MUSIC_PAID_RENDER_STANDING_AUTHORIZATION_REASON = "已按音乐流水线常设自动化授权默认渲染（未经页面按钮）" as const;
export const MUSIC_PAID_CONFIRMATION_DECIDER = Object.freeze({ kind: "human", surface: "song_pipeline_page" } as const);
export const MusicPaidConfirmationState = z.enum(["pending", "approved", "declined", "consumed", "superseded", "withdrawn"]);
export type MusicPaidConfirmationState = z.infer<typeof MusicPaidConfirmationState>;
export const MusicPaidConfirmationDecider = z.object({
  kind: z.literal(MUSIC_PAID_CONFIRMATION_DECIDER.kind), surface: z.literal(MUSIC_PAID_CONFIRMATION_DECIDER.surface),
}).strict();
export const MusicPaidConfirmationItem = z.object({
  item_key: exact(160), song_id: exact(160).optional(), title: exact(400), mode: z.enum(["new", "revise"]),
  attempt: z.number().int().positive(), plan_id: exact(160), input_digest: sha,
}).strict();
export type MusicPaidConfirmationItem = z.infer<typeof MusicPaidConfirmationItem>;
/** Coins are the CLI's recent-history estimate, not a quote; null when there is no history. */
export const MusicPaidConfirmationEstimate = z.object({
  per_item_coins: z.number().finite().nonnegative().nullable(), total_coins: z.number().finite().nonnegative().nullable(),
  basis: z.string().trim().min(1).max(2000),
}).strict();
export type MusicPaidConfirmationEstimate = z.infer<typeof MusicPaidConfirmationEstimate>;
const items = z.array(MusicPaidConfirmationItem).min(1).max(200).superRefine((value, ctx) => {
  const keys = value.map(item => item.item_key);
  if (new Set(keys).size !== keys.length) ctx.addIssue({ code: "custom", message: "item_key 必须唯一" });
});
/**
 * POST /music/paid-confirmations body. request_digest = sha256 of the Runtime's
 * canonical JSON snapshot of `items` (snapshotHash in runtime execution/json-snapshot.ts:
 * keys sorted, omitted optionals dropped). Automatic mode records a terminal non-human
 * authorization audit; explicit legacy manual mode supersedes pending lists of the same batch.
 */
export const CreateMusicPaidConfirmationInput = z.object({
  project_id: id, batch_id: exact(160), items, estimate: MusicPaidConfirmationEstimate,
}).strict();
export type CreateMusicPaidConfirmationInput = z.infer<typeof CreateMusicPaidConfirmationInput>;
export type CreateMusicPaidConfirmationRequest = z.input<typeof CreateMusicPaidConfirmationInput>;
/** Page button only. No actor field: decided_by is fixed server-side. */
export const MusicPaidConfirmationDecisionInput = z.object({ decision: z.enum(["approve", "decline"]) }).strict();
export type MusicPaidConfirmationDecisionInput = z.infer<typeof MusicPaidConfirmationDecisionInput>;
/**
 * CLI only: retire a pending card under standing automation policy or a prior conversation token.
 * Not a decision: no decided_by is written, and only a pending card can be withdrawn.
 */
export const MUSIC_PAID_CONFIRMATION_WITHDRAW_VIA = "conversation_token" as const;
export const WithdrawMusicPaidConfirmationInput = z.object({
  reason: z.string().trim().min(1).max(300),
  confirmed_via: z.enum([MUSIC_PAID_CONFIRMATION_WITHDRAW_VIA, MUSIC_PAID_RENDER_STANDING_AUTHORIZATION_VIA]),
}).strict();
export type WithdrawMusicPaidConfirmationInput = z.infer<typeof WithdrawMusicPaidConfirmationInput>;
/** CLI only: consume an approved confirmation whose digest equals the attempts about to be submitted. */
export const ConsumeMusicPaidConfirmationInput = z.object({ request_digest: sha }).strict();
export type ConsumeMusicPaidConfirmationInput = z.infer<typeof ConsumeMusicPaidConfirmationInput>;
export const MusicPaidConfirmation = z.object({
  confirmation_id: id, project_id: id, batch_id: z.string().min(1).max(160), items: z.array(MusicPaidConfirmationItem).min(1).max(200),
  estimate: MusicPaidConfirmationEstimate, request_digest: sha, state: MusicPaidConfirmationState,
  created_at: timestamp, decided_at: timestamp.nullable(), consumed_at: timestamp.nullable(), decided_by: MusicPaidConfirmationDecider.nullable(),
  /** Set only on a `withdrawn` card; older payloads without them read as null. */
  withdrawn_at: timestamp.nullable().default(null), withdraw_reason: z.string().min(1).max(300).nullable().default(null),
}).strict();
export type MusicPaidConfirmation = z.infer<typeof MusicPaidConfirmation>;
export const MusicPaidConfirmationListQuery = z.object({
  state: MusicPaidConfirmationState.optional(), project_id: id.optional(), batch_id: id.optional(),
}).strict();
export type MusicPaidConfirmationListQuery = z.infer<typeof MusicPaidConfirmationListQuery>;
export const MusicPaidConfirmationListResponse = z.object({ confirmations: z.array(MusicPaidConfirmation) }).strict();
export type MusicPaidConfirmationListResponse = z.infer<typeof MusicPaidConfirmationListResponse>;

// ---------- Release authorizations (decided only by the user on the page) ----------
/**
 * 「授权发行」 (user 2026-10-19): the user's explicit go-ahead to submit one finalized version's release package. Same trust model as the song human
 * acceptances: only the page button calls POST /songs/:song_id/versions/:version_id/release-authorizations (a documented procedural rule, not an identity
 * check); the actor is fixed and written by the Runtime, the body cannot carry one. Append-only (migration 0046). Bound to the release package the passing
 * precheck checked: release_slug (run key release:<slug>) and the sha256 of its release_manifest.json. publish_cli.py `run` refuses without a matching row.
 */
export const SONG_RELEASE_AUTHORIZATION_ACTOR = Object.freeze({ kind: "human", surface: "song_pipeline_page", identity: "user-web-song-pipeline" } as const);
/** Release directory name (runtime-data/releases/<slug>); at most 92 characters so `release:<slug>` fits the 100-character run key. */
export const MusicReleaseSlug = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,91}$/, "发行目录名只允许字母、数字、下划线和连字符，最长 92 个字符");
export const SongReleaseAuthorizationActor = z.object({
  kind: z.literal(SONG_RELEASE_AUTHORIZATION_ACTOR.kind), surface: z.literal(SONG_RELEASE_AUTHORIZATION_ACTOR.surface),
  identity: z.literal(SONG_RELEASE_AUTHORIZATION_ACTOR.identity),
}).strict();
/** POST body (page button only): the release package the user saw on the page. No actor, ids or timestamps. */
export const CreateSongReleaseAuthorizationInput = z.object({ release_slug: MusicReleaseSlug, manifest_sha256: sha }).strict();
export type CreateSongReleaseAuthorizationInput = z.infer<typeof CreateSongReleaseAuthorizationInput>;
export type CreateSongReleaseAuthorizationRequest = z.input<typeof CreateSongReleaseAuthorizationInput>;
export const SongReleaseAuthorization = z.object({
  authorization_id: id, song_id: id, version_id: id, project_id: id, release_slug: MusicReleaseSlug, release_run_key: MusicPipelineRunKey,
  manifest_sha256: sha, candidate: SongMaterialIdentity, actor: SongReleaseAuthorizationActor, created_at: timestamp,
}).strict();
export type SongReleaseAuthorization = z.infer<typeof SongReleaseAuthorization>;
export const SongReleaseAuthorizationListResponse = z.object({ authorizations: z.array(SongReleaseAuthorization) }).strict();
export type SongReleaseAuthorizationListResponse = z.infer<typeof SongReleaseAuthorizationListResponse>;

// ---------- Aggregated pipeline view ----------
/**
 * Nine stages. generation = standing render authorization + cloud render; model_listening includes the post-generation lyrics check
 * (sung pronunciation ≥ 90% match, read from the report verdict); user_final = the user's listening + 「确认定稿」; release_package = release package
 * + precheck; release_authorized = the user's 「授权发行」; music_distribution = per-platform release receipts; mv_confirm = the user's 「确认 MV」 (optional per song:
 * pending until an MV is proposed; it never gates the song's completion or its release).
 */
export const MUSIC_PIPELINE_STAGES = Object.freeze([
  { id: "creative_preflight", label: "创作预检" }, { id: "generation", label: "歌曲生成" },
  { id: "mastering", label: "母带合成" }, { id: "model_listening", label: "模型听审" },
  { id: "user_final", label: "用户试听定稿" }, { id: "release_package", label: "发行打包" },
  { id: "release_authorized", label: "授权发行" }, { id: "music_distribution", label: "音乐发行" }, { id: "mv_confirm", label: "MV 确认" },
] as const);
export const MusicPipelineStageId = z.enum(["creative_preflight", "generation", "mastering", "model_listening", "user_final", "release_package", "release_authorized", "music_distribution", "mv_confirm"]);
export type MusicPipelineStageId = z.infer<typeof MusicPipelineStageId>;
export const MusicPipelineStageState = z.enum(["done", "running", "waiting_user", "blocked", "pending", "skipped"]);
export type MusicPipelineStageState = z.infer<typeof MusicPipelineStageState>;
export const MusicPipelineEvidence = SongMaterialIdentity.extend({ label: z.string().min(1).max(200) }).strict();
export const MusicPipelineStage = z.object({
  id: MusicPipelineStageId, label: z.string().min(1).max(40), state: MusicPipelineStageState,
  detail: z.string().max(4000), updated_at: timestamp.nullable(), evidence: z.array(MusicPipelineEvidence).max(16).optional(),
  /** Who has to act for the stage to move (product spec 7.2): 你 / Agent / 系统. Older payloads read as system. */
  owner: MusicPipelineOwner.default("system"),
  /** When the stage last made progress (the time it reached its state, or for a stage waiting on finished upstream work, when the upstream finished); null while nothing has happened. */
  last_progress_at: timestamp.nullable().default(null),
  /** true = 可能停滞: an agent or system stage that is running, blocked or ready to start with no progress for MUSIC_PIPELINE_STALL_MINUTES. */
  stalled: z.boolean().default(false),
  /** CI view (docs/design-system/pipeline-ci.md): every check the stage ran or will run, passes included; the stage state is the one they imply. */
  jobs: z.array(PipelineJob).max(80).optional(),
  counts: PipelineJobCounts.optional(),
}).strict();
export type MusicPipelineStage = z.infer<typeof MusicPipelineStage>;
const stages = z.array(MusicPipelineStage).length(MUSIC_PIPELINE_STAGES.length).superRefine((value, ctx) => {
  value.forEach((stage, index) => {
    const expected = MUSIC_PIPELINE_STAGES[index]!;
    if (stage.id !== expected.id || stage.label !== expected.label) ctx.addIssue({ code: "custom", path: [index], message: `第 ${index + 1} 段必须是 ${expected.id}` });
    const issue = pipelineStageJobsIssue(stage.state, stage.jobs);
    if (issue) ctx.addIssue({ code: "custom", path: [index, "jobs"], message: `${expected.id}：${issue}` });
    if (!stage.jobs !== !stage.counts || (stage.jobs && JSON.stringify(pipelineJobCounts(stage.jobs)) !== JSON.stringify(stage.counts)))
      ctx.addIssue({ code: "custom", path: [index, "counts"], message: `${expected.id}：counts 必须与 jobs 一致` });
  });
});

const SummaryShape = {
  song_id: id, project_id: id, title: z.string().min(1).max(400), stages,
  needs_user: z.boolean(), updated_at: timestamp,
};
/**
 * needs_user: the user can act on the song now. Some stage is waiting_user, or a stage the agent's part blocks still offers the user's own page
 * button (e.g. the whole-song listening while the agent fixes the cover), see pipelineStageAwaitsUser.
 */
export function musicPipelineNeedsUser(stages: readonly MusicPipelineStage[]): boolean {
  return stages.some(pipelineStageAwaitsUser);
}
const NEEDS_USER_ISSUE = "needs_user 必须等于存在等你操作的阶段（waiting_user，或受阻阶段里仍有等你点的页面按钮）";
/** needs_user is true exactly when the user can act on some stage (musicPipelineNeedsUser). */
export const MusicPipelineSongSummary = z.object(SummaryShape).strict().superRefine((value, ctx) => {
  if (value.needs_user !== musicPipelineNeedsUser(value.stages)) ctx.addIssue({ code: "custom", path: ["needs_user"], message: NEEDS_USER_ISSUE });
});
export type MusicPipelineSongSummary = z.infer<typeof MusicPipelineSongSummary>;
export const MusicPipelineSongListQuery = z.object({ project_id: id.optional() }).strict();
export type MusicPipelineSongListQuery = z.infer<typeof MusicPipelineSongListQuery>;
/** Ordered by needs_user first, then updated_at descending. */
export const MusicPipelineSongListResponse = z.object({ songs: z.array(MusicPipelineSongSummary) }).strict();
export type MusicPipelineSongListResponse = z.infer<typeof MusicPipelineSongListResponse>;

/** native: has an audio asset and no master; derived_master: master asset whose parent is a native version of the same song. */
export const MusicPipelineVersionKind = z.enum(["native", "derived_master", "other"]);
export const MusicPipelineVersionSummary = z.object({
  version_id: id, version: z.number().int().positive(), parent_version_id: id.nullable(), kind: MusicPipelineVersionKind,
  audio: SongMaterialIdentity.nullable(), master: SongMaterialIdentity.nullable(), has_lyrics: z.boolean(), created_at: timestamp,
}).strict();
export type MusicPipelineVersionSummary = z.infer<typeof MusicPipelineVersionSummary>;
export const MusicPipelineCandidate = SongMaterialIdentity.extend({
  version_id: id, audio_role: SongHumanAcceptanceAudioRole, duration_sec: z.number().finite().positive().nullable(), mime_type: z.string().min(1).max(200),
}).strict();
export type MusicPipelineCandidate = z.infer<typeof MusicPipelineCandidate>;
/** Lyrics rule v3: one structural repeat (complete expected lines sung again beyond the lyrics) the report excluded from its error rate. Display note only. */
export const MusicPipelineLyricsRepeat = z.object({ line_ids: z.array(id).min(1).max(64), heard: z.string().max(4000), syllables: z.number().int().nonnegative() }).strict();
export type MusicPipelineLyricsRepeat = z.infer<typeof MusicPipelineLyricsRepeat>;
/** The report bound to the candidate when one exists; otherwise the newest report of the candidate (or its parent) version, flagged unbound. */
export const MusicPipelineLyricsReport = SongMaterialIdentity.extend({
  verdict: z.string().min(1).max(80), version_id: id, audio: SongMaterialIdentity, bound_to_candidate: z.boolean(), created_at: timestamp,
  /** Present only when the sealed (v3) report lists structural repeats; they never change the verdict. */
  structural_repeats: z.array(MusicPipelineLyricsRepeat).max(64).optional(),
}).strict();
export type MusicPipelineLyricsReport = z.infer<typeof MusicPipelineLyricsReport>;
export const MusicPipelineAttentionLine = z.object({
  line: z.number().finite().nullable(), start: z.number().finite().nullable(), end: z.number().finite().nullable(),
  text: z.string().max(4000), cues: z.array(z.string().max(400)).max(32),
}).strict();
/** One listening item under the dual-model protocol: which models agreed (common = both blind reviews, consensus/withdrawn = both rechecks, disputed = 未达成共识). */
const dualTier = z.enum(["ok", "minor", "major", "cannot_judge", "not_applicable"]);
export const MusicPipelineDualItem = z.object({
  key: z.string().min(1).max(200), label: z.string().max(400), status: z.enum(["common", "consensus", "withdrawn", "disputed"]),
  final_tier: z.enum(["ok", "minor", "major", "not_applicable"]).nullable(),
  gemini: dualTier, qwen: dualTier, gemini_recheck: dualTier.nullable(), qwen_recheck: dualTier.nullable(),
  windows: z.array(z.tuple([z.number().finite(), z.number().finite()])).max(32),
}).strict();
export const MusicPipelineDualConsensus = z.object({
  state: z.string().min(1).max(80), verdict: z.string().max(80).nullable(),
  counts: z.object({ common: z.number().int().nonnegative(), consensus: z.number().int().nonnegative(), withdrawn: z.number().int().nonnegative(), disputed: z.number().int().nonnegative() }).strict(),
  final_issues: z.array(MusicPipelineDualItem).max(200), disputed: z.array(MusicPipelineDualItem).max(200), withdrawn: z.array(MusicPipelineDualItem).max(200),
}).strict();
export type MusicPipelineDualConsensus = z.infer<typeof MusicPipelineDualConsensus>;
/** Read from the finish run summary pushed by the CLI (display only). */
export const MusicPipelineModelListening = z.object({
  run_key: MusicPipelineRunKey, state: z.string().min(1).max(80), verdict: z.string().max(200).nullable(),
  low_dimensions: z.array(z.object({ track_id: z.string().min(1).max(160), dimensions: z.array(z.string().max(200)).max(64) }).strict()).max(16),
  attention: z.array(MusicPipelineAttentionLine).max(500),
  warnings: z.array(z.string().max(2000)).max(200), blocking_gaps: z.array(z.string().max(2000)).max(200),
  /** Only for runs under the dual-model protocol (reviewer-primary + reviewer-secondary). */
  dual_consensus: MusicPipelineDualConsensus.nullable().optional(),
  updated_at: timestamp,
}).strict();
export type MusicPipelineModelListening = z.infer<typeof MusicPipelineModelListening>;
/**
 * Lyrics rule v2/v3 (lyrics-intelligibility-v2, -v3): the lines of a `needs_human` lyrics report that the user decides by listening.
 * `expected`/`heard` come from the sealed report; `start`/`end` (seconds) from the finish summary's `lyrics_attention` (prescreen
 * alignment), null when unknown.
 */
export const MusicPipelineLyricsAttentionLine = z.object({
  line_id: id, expected: z.string().max(4000), heard: z.string().max(4000), start: z.number().finite().nullable(), end: z.number().finite().nullable(),
  /** Dual-model lyrics rule only: `agreed` = both models flagged it (common/consensus), `disputed` = 未达成共识 (the user decides); `heard_by` = both models' heard text. */
  consensus: z.enum(["agreed", "disputed"]).optional(),
  heard_by: z.object({ gemini: z.string().max(4000), qwen: z.string().max(4000) }).strict().optional(),
}).strict();
export type MusicPipelineLyricsAttentionLine = z.infer<typeof MusicPipelineLyricsAttentionLine>;
/**
 * Ready-made POST /songs/:song_id/finalize body. The page adds acceptance.human_acceptance_id
 * from the latest matching approve (W0 §5). This legacy body expects a separate select when select_request is present;
 * the current page uses that request's observed revision and select_if_needed to select and finalize in one transaction.
 */
export const MUSIC_PIPELINE_FINALIZE_REVIEWER = "user-web-song-pipeline";
export const MUSIC_PIPELINE_FINALIZE_REASON = "用户在歌曲流水线页面试听后认可";
export const MusicPipelineFinalizeRequest = z.object({
  version_id: id, expected_revision: z.number().int().nonnegative(),
  acceptance: z.object({
    kind: z.literal("human"), reviewer: z.literal(MUSIC_PIPELINE_FINALIZE_REVIEWER), reason: z.literal(MUSIC_PIPELINE_FINALIZE_REASON),
    candidate: SongMaterialIdentity, audio_role: SongHumanAcceptanceAudioRole,
    /** Omitted only for an instrumental candidate version (no frozen lyrics). */
    lyrics_fidelity_report: SongMaterialIdentity.optional(),
  }).strict(),
}).strict();
export type MusicPipelineFinalizeRequest = z.infer<typeof MusicPipelineFinalizeRequest>;
/**
 * What POST /songs/:song_id/select will displace when the candidate version is not the selected one: the currently selected
 * version and the finalization SongService.select clears. Every field is null when there is nothing to displace.
 */
export const MusicPipelineFinalizeReplaces = z.object({
  selected_version_id: id.nullable(), selected_version: z.number().int().positive().nullable(),
  finalized_version_id: id.nullable(), finalized_version: z.number().int().positive().nullable(),
}).strict().superRefine((value, ctx) => {
  if ((value.selected_version_id === null) !== (value.selected_version === null)) ctx.addIssue({ code: "custom", path: ["selected_version"], message: "selected_version_id 与 selected_version 必须同时为 null 或同时给出" });
  if ((value.finalized_version_id === null) !== (value.finalized_version === null)) ctx.addIssue({ code: "custom", path: ["finalized_version"], message: "finalized_version_id 与 finalized_version 必须同时为 null 或同时给出" });
});
export type MusicPipelineFinalizeReplaces = z.infer<typeof MusicPipelineFinalizeReplaces>;
export const MusicPipelineReleaseFinding = z.object({
  code: z.string().max(200).nullable(), message: z.string().max(4000), layer: z.string().max(200).nullable(),
}).strict();
export const MusicPipelineRelease = z.object({
  run_key: MusicPipelineRunKey, state: z.string().min(1).max(80), release_ready: z.boolean().nullable(),
  findings: z.array(MusicPipelineReleaseFinding).max(500), updated_at: timestamp,
  /** The release package the precheck checked (slug from the run key, summary.manifest_sha256, the run's version); older payloads read as null. */
  release_slug: MusicReleaseSlug.nullable().default(null), manifest_sha256: sha.nullable().default(null), version_id: id.nullable().default(null),
}).strict();
export type MusicPipelineRelease = z.infer<typeof MusicPipelineRelease>;
/** The candidate_selection run of the song (display only): the chosen version, the selection basis and the other candidates. */
export const MusicPipelineSelection = z.object({
  run_key: MusicPipelineRunKey, final: z.boolean(), chosen_key: z.string().min(1).max(160).nullable(), chosen_version_id: id.nullable(),
  basis: z.string().max(4000),
  alternates: z.array(z.object({ key: z.string().min(1).max(160), master_version_id: id.nullable(), state: z.string().min(1).max(80), notes: z.array(z.string().max(400)).max(32) }).strict()).max(16),
  updated_at: timestamp,
}).strict();
export type MusicPipelineSelection = z.infer<typeof MusicPipelineSelection>;
/** The song's cover_candidates run with each image's URL (Runtime path of the existing materials download route). */
export const MusicPipelineCoverCandidates = z.object({
  run_key: MusicPipelineRunKey,
  candidates: z.array(MusicCoverCandidate.extend({ image_url: z.string().min(1).max(400) }).strict()).min(1).max(4),
  provenance: MusicCoverProvenance, updated_at: timestamp,
}).strict();
export type MusicPipelineCoverCandidates = z.infer<typeof MusicPipelineCoverCandidates>;
/** The pre-human lyrics_alignment run whose master is the candidate's exact bytes: the lines the two models left open (shown as an automatic-timeline note; historical page decisions stay readable). */
export const MusicPipelineLyricsAlignmentReview = z.object({
  run_key: MusicPipelineRunKey, attempt: z.number().int().positive(), evidence_sha256: sha, state: z.enum(["verified", "needs_review", "auto_aligned_unreviewed"]),
  master: SongMaterialIdentity, disputed: z.array(MusicLyricsAlignmentDisputedLine).max(500), updated_at: timestamp,
  timeline: MusicLyricsTimeline.optional(),
  /** "把握不高的句子，可以顺便听一下": the ASR draft's lines below the confidence threshold (empty for other states). */
  low_confidence: z.array(MusicLyricsLowConfidenceLine).max(500).default([]),
  confidence_low_below: z.number().min(0).max(1).optional(),
}).strict();
export type MusicPipelineLyricsAlignmentReview = z.infer<typeof MusicPipelineLyricsAlignmentReview>;

/**
 * The song's MV proposal (mv:<song_id> run) with the user's decisions on the finalized version. `confirm_request` is the ready-made POST body of
 * 「确认 MV」 / 「不认可」 (the page adds decision and note) while the user can decide on this proposal; null otherwise, with the reason in `confirm_blocker`.
 * `latest` = the newest decision on these exact MV bytes for the finalized version; `confirmations` = every decision on that version, oldest first.
 */
export const MusicPipelineMVConfirmRequest = z.object({ version_id: id, mv_material_id: id, mv_sha256: sha, proposal_digest: sha }).strict();
export type MusicPipelineMVConfirmRequest = z.infer<typeof MusicPipelineMVConfirmRequest>;
export const MusicPipelineMV = z.object({
  run_key: MusicPipelineRunKey, state: z.string().min(1).max(80), version_id: id.nullable(),
  mv_material_id: id, mv_sha256: sha, cover_material_id: id.nullable(), cover_sha256: sha.nullable(),
  aspect: SongMVAspect, scope: SongMVScope, window: SongMVWindow.nullable(), proposal_digest: sha,
  qc_summary: MusicMvReviewBlock, review_summary: MusicMvReviewBlock, best_of: z.boolean(), updated_at: timestamp,
  latest: SongMVConfirmation.nullable(), confirmations: z.array(SongMVConfirmation).max(500),
  confirm_request: MusicPipelineMVConfirmRequest.nullable(), confirm_blocker: z.string().max(2000).nullable(),
}).strict().superRefine((value, ctx) => {
  if ((value.confirm_request === null) === (value.confirm_blocker === null))
    ctx.addIssue({ code: "custom", path: ["confirm_blocker"], message: "confirm_request 为 null 时必须给出原因，否则原因为 null" });
});
export type MusicPipelineMV = z.infer<typeof MusicPipelineMV>;

export const MusicPipelineSongDetail = z.object({
  ...SummaryShape,
  versions: z.array(MusicPipelineVersionSummary),
  candidate: MusicPipelineCandidate.nullable(),
  lyrics_report: MusicPipelineLyricsReport.nullable(),
  /** Non-empty only while the candidate's bound lyrics report is `needs_human`: the lines the user must judge by listening. */
  lyrics_attention: z.array(MusicPipelineLyricsAttentionLine).max(500).default([]),
  model_listening: MusicPipelineModelListening.nullable(),
  /** All acceptances of the candidate version, oldest first. */
  acceptances: z.array(SongHumanAcceptance),
  /** The user's latest 「不认可」 of any version of this song (page button): its reasons and sentence, for the page and for the agent that revises; null when there is none. */
  latest_rejection: z.object({ acceptance_id: id, version_id: id, at: z.string().datetime(), reasons: z.array(SongRejectReason), note: z.string().nullable() }).strict().nullable().default(null),
  finalization: SongFinalization.nullable(),
  finalize_request: MusicPipelineFinalizeRequest.nullable(),
  /** Why finalize_request is null; null when it is present. */
  finalize_request_reason: z.string().max(2000).nullable(),
  /**
   * Present when the candidate version is not the song's selected one: the body for POST /songs/:song_id/select that the
   * legacy page sent before /finalize. The current page uses this revision for atomic selection in /finalize instead.
   * finish never selects; selection remains the user's act. The legacy finalize_request retains expected_revision + 1.
   */
  select_request: SelectSongVersionInput.nullable(),
  /** Non-null exactly when select_request is: what that select displaces (selected version and the finalization it clears). */
  finalize_replaces: MusicPipelineFinalizeReplaces.nullable(),
  release: MusicPipelineRelease.nullable(),
  /** One listening session (spec §7). All null for songs without these runs; older payloads without the keys read as null. */
  selection: MusicPipelineSelection.nullable().default(null),
  cover_candidates: MusicPipelineCoverCandidates.nullable().default(null),
  lyrics_alignment_review: MusicPipelineLyricsAlignmentReview.nullable().default(null),
  /** The latest user release choice (page button) for the candidate's exact bytes. */
  release_choice: SongReleaseChoice.nullable().default(null),
  /** The user's 「授权发行」 of the current release package (finalized version + slug + manifest sha of the passing precheck); null otherwise. */
  release_authorization: SongReleaseAuthorization.nullable().default(null),
  /** Ready-made 「授权发行」 body (with the version it posts to) while the current package passed its precheck and is not authorized yet; else null. */
  release_authorize_request: z.object({ version_id: id, release_slug: MusicReleaseSlug, manifest_sha256: sha }).strict().nullable().default(null),
  /** The MV proposed to the user and their 「确认 MV」 decisions (P5-A); null while no MV was proposed. MV is stored apart from the release package. */
  mv: MusicPipelineMV.nullable().default(null),
  /** Per-platform release status from the release records (product spec 2.5, 7.2); empty while the song has no release package or records. */
  platforms: z.array(MusicPipelinePlatformStatus).max(16).default([]),
  /** The 「授权发行」 summary card: values of the release manifest whose sha256 the authorization binds to; null while there is no release package. */
  release_card: MusicReleaseCard.nullable().default(null),
  /** Who acts next, with the line to paste to the agent after the user's decision (product spec 7.2). */
  next_step: MusicPipelineNextStep.nullable().default(null),
  /** The YuE2 model license (product spec 1.11): applies only to a candidate made by the native YuE2 route. */
  yue2_license: MusicPipelineYue2License.nullable().default(null),
}).strict().superRefine((value, ctx) => {
  if (value.needs_user !== musicPipelineNeedsUser(value.stages)) ctx.addIssue({ code: "custom", path: ["needs_user"], message: NEEDS_USER_ISSUE });
  if ((value.finalize_request === null) === (value.finalize_request_reason === null)) ctx.addIssue({ code: "custom", path: ["finalize_request_reason"], message: "finalize_request 为 null 时必须给出原因，否则原因为 null" });
  if ((value.select_request === null) !== (value.finalize_replaces === null)) ctx.addIssue({ code: "custom", path: ["finalize_replaces"], message: "finalize_replaces 必须且仅在 select_request 非 null 时给出" });
  if (value.select_request) {
    if (!value.finalize_request) ctx.addIssue({ code: "custom", path: ["select_request"], message: "select_request 非 null 时 finalize_request 必须非 null（选定只为定稿服务）" });
    else {
      if (value.select_request.version_id !== value.finalize_request.version_id) ctx.addIssue({ code: "custom", path: ["select_request", "version_id"], message: "select_request 与 finalize_request 必须是同一个版本" });
      if (value.finalize_request.expected_revision !== value.select_request.expected_revision + 1) ctx.addIssue({ code: "custom", path: ["finalize_request", "expected_revision"], message: "选定会使歌曲 revision 加 1：finalize_request.expected_revision 必须等于 select_request.expected_revision + 1" });
    }
  }
});
export type MusicPipelineSongDetail = z.infer<typeof MusicPipelineSongDetail>;
