import { z } from "zod";
import { MvRenderStrategy } from "./seedance.ts";
import { AvsFps } from "./avs-contract-v1.ts";
import { MVAspectRatio, MVShotId } from "./mv-direction.ts";

/**
 * `acp mv` run contracts (P5-B). Everything here is pure data plus pure functions: the shot state machine, the
 * best-of ranking and the paid-shot lock are decided from files the CLI already wrote, never from a network call.
 */

const Sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const NonEmpty = z.string().trim().min(1);
const Timestamp = z.string().datetime({ offset: true });
const Frame = z.number().int().nonnegative();
const Stem = z.object({ material_id: NonEmpty, sha256: Sha256, samples: z.number().int().safe().positive() }).strict();

/** Every cap in one place (design 1.4). Server-side caps (P2) mirror the video/keyframe/safety values. */
export const MV_CAPS = {
  /** Successful H3 versions per shot (provider success with output); failed and unknown attempts do not count. */
  shot_video_successful_versions: 3,
  /** Consecutive failed or unknown attempts without any output before the shot stops (server `failure_safety_stop`). */
  shot_failure_safety_valve: 3,
  /** Successful keyframe versions per shot when the keyframe goes through RunningHub. */
  keyframe_successful_versions: 3,
  /** Candidate windows that are dual-reviewed. */
  window_candidates: 3,
  /** Technical retries of one review run per version (a valid report counts as the review). */
  review_technical_retries: 2,
} as const;

/** Exit codes of the `acp mv` command group (design 2). */
export const MV_EXIT = { ok: 0, refused: 2, awaiting_human: 21, human_only: 22, in_progress: 24, unknown_outcome: 25,
  awaiting_paid_confirmation: 27, paid_cap_exceeded: 28, paid_safety_stop: 29 } as const;

export const MVPhase = z.enum([
  "init", "source_locked", "aspect_missing", "window_selected", "plan_needed", "plan_frozen", "prepared", "generating",
  "rework_needed", "shots_settled", "assembled", "qc_done", "final_reviewed", "final_selected", "proposed",
  "awaiting_storyboard_confirmation", "awaiting_sample_confirmation",
  "awaiting_human_confirmation", "user_rejected", "confirmed", "attached", "done", "reconcile_required", "blocked",
]);
export type MVPhase = z.infer<typeof MVPhase>;

export const MVReviewVerdict = z.enum(["pass", "review", "cannot_judge", "fail"]);
export type MVReviewVerdict = z.infer<typeof MVReviewVerdict>;
export const MVSyncNetVerdict = z.enum(["pass", "grey", "fail", "not_measurable"]);
export type MVSyncNetVerdict = z.infer<typeof MVSyncNetVerdict>;

// --- run files ----------------------------------------------------------------------------------------------------

export const MVAspectChoice = z.object({
  schema: z.literal("mv-aspect-choice-v1"), aspect_ratio: MVAspectRatio,
  decided_by: z.enum(["user_instruction", "cli_flag"]), recorded_at: Timestamp, note: z.string().optional(),
}).strict();
export type MVAspectChoice = z.infer<typeof MVAspectChoice>;

export const MVSourceLock = z.object({
  schema: z.literal("mv-source-lock-v1"), locked_at: Timestamp,
  song_id: NonEmpty, slug: NonEmpty.nullable(), title: NonEmpty,
  version_id: NonEmpty, selected_version_id: NonEmpty, human_finalized: z.literal(true),
  master: Stem, vocal: Stem, instrumental: Stem,
  srt: z.object({ sha256: Sha256, aligned_master_sha256: Sha256 }).strict(),
  release_manifest_sha256: Sha256.nullable(),
}).strict().superRefine((lock, ctx) => {
  const error = (message: string, path: string[]) => ctx.addIssue({ code: z.ZodIssueCode.custom, message, path });
  if (lock.selected_version_id !== lock.version_id) error("选中版本必须等于定稿版本", ["selected_version_id"]);
  if (lock.vocal.samples !== lock.master.samples || lock.instrumental.samples !== lock.master.samples) error("人声、伴奏分轨样本数必须与母带一致", ["master"]);
  if (lock.srt.aligned_master_sha256 !== lock.master.sha256) error("SRT 必须绑定母带", ["srt"]);
});
export type MVSourceLock = z.infer<typeof MVSourceLock>;

export const MVWindowCandidate = z.object({
  index: z.number().int().min(1).max(MV_CAPS.window_candidates), start_frame: Frame, end_frame: Frame,
  first_cue: z.number().int().positive(), last_cue: z.number().int().positive(), score: z.number().finite(),
  review: z.object({ verdict: MVReviewVerdict.nullable(), final_fail_checks: z.number().int().nonnegative().nullable(), consensus_score: z.number().min(0).max(100).nullable(), report_sha256: Sha256.nullable() }).strict().nullable(),
}).strict();
export const MVWindowSelection = z.object({
  schema: z.literal("mv-window-selection-v1"), scope: z.enum(["excerpt", "full"]),
  candidates: z.array(MVWindowCandidate).max(MV_CAPS.window_candidates),
  selected: z.object({ start_frame: Frame, end_frame: Frame, basis: z.enum(["passed", "best_of", "not_reviewed", "full_song", "single_candidate"]), candidate_index: z.number().int().positive().nullable() }).strict(),
  selected_at: Timestamp,
}).strict().refine(value => value.selected.end_frame > value.selected.start_frame, "窗口终点必须晚于起点");
export type MVWindowSelection = z.infer<typeof MVWindowSelection>;

export const MVSyncNetThresholds = z.object({
  pass_offset_frames: z.tuple([z.literal(-3), z.literal(1)]), pass_lse_c_min: z.literal(2.0),
  fail_lse_c_below: z.literal(1.5), fail_offset_outside_frames: z.tuple([z.literal(-4), z.literal(2)]),
}).strict();
export const MVSyncNetReport = z.object({
  schema: z.literal("mv-syncnet-report-v1"),
  target: z.object({ kind: z.enum(["shot_raw", "shot_deliver", "assembly_segment"]), shot_id: MVShotId.nullable(), version: z.number().int().positive().nullable(), assembly: z.number().int().positive().nullable() }).strict(),
  status: z.enum(["ok", "no_face_track"]),
  verdict: MVSyncNetVerdict,
  av_offset_frames: z.number().int().nullable(), lse_c: z.number().finite().nullable(), lse_d: z.number().finite().nullable(),
  face_coverage: z.number().min(0).max(1).nullable(), min_track_frames: z.number().int().positive(),
  thresholds: MVSyncNetThresholds,
  /** SyncNet is a deterministic timing probe only; it never certifies lip-sync quality. */
  timing_certified: z.literal(false),
  inputs: z.object({ video_sha256: Sha256, audio_sha256: Sha256, audio_start_seconds: z.number().finite().nonnegative(), video_start_seconds: z.number().finite().nonnegative(), duration_seconds: z.number().finite().positive().nullable() }).strict(),
  tool: z.object({ config_sha256: Sha256, python_sha256: Sha256, script_sha256: Sha256, model_sha256: Sha256, s3fd_sha256: Sha256 }).strict(),
  raw_result_sha256: Sha256.nullable(),
  measured_at: Timestamp,
}).strict();
export type MVSyncNetReport = z.infer<typeof MVSyncNetReport>;

export const MVReviewTarget = z.object({
  kind: z.enum(["window", "shot", "assembly", "keyframe"]),
  shot_id: MVShotId.nullable(), version: z.number().int().positive().nullable(), index: z.number().int().positive().nullable(),
}).strict();
export const MVReviewReceipt = z.object({
  schema: z.literal("mv-review-receipt-v1"),
  target: MVReviewTarget,
  status: z.enum(["completed", "review_unavailable"]),
  verdict: MVReviewVerdict.nullable(),
  final_fail_checks: z.number().int().nonnegative().nullable(),
  consensus_score: z.number().min(0).max(100).nullable(),
  /** Technical failures before the valid report (or before giving up); a valid report counts as the single review. */
  technical_failures: z.number().int().nonnegative().max(1 + MV_CAPS.review_technical_retries),
  report_path: NonEmpty.nullable(), report_sha256: Sha256.nullable(),
  run_id: NonEmpty.nullable(),
  started_at: Timestamp, finished_at: Timestamp,
}).strict().superRefine((receipt, ctx) => {
  const error = (message: string) => ctx.addIssue({ code: z.ZodIssueCode.custom, message });
  if (receipt.status === "completed" && (receipt.verdict === null || receipt.report_sha256 === null)) error("完成的审查必须带结论和报告 SHA");
  if (receipt.status === "review_unavailable" && receipt.verdict !== null) error("review_unavailable 不带结论");
});
export type MVReviewReceipt = z.infer<typeof MVReviewReceipt>;

export const MVSubtitleMap = z.object({
  schema: z.literal("mv-subtitle-map-v1"), aspect_ratio: MVAspectRatio, fps: AvsFps,
  source_srt_sha256: Sha256, aligned_master_sha256: Sha256,
  window: z.object({ start_frame: Frame, end_frame: Frame }).strict(),
  style_id: NonEmpty, ass_sha256: Sha256, srt_sha256: Sha256,
  cues: z.array(z.object({
    srt_index: z.number().int().positive(), text: NonEmpty, display_text: NonEmpty,
    srt_start_sample: z.number().int().nonnegative(), srt_end_sample: z.number().int().positive(), held_end_sample: z.number().int().positive(),
    clip_start_frame: Frame, clip_end_frame: Frame,
  }).strict()),
}).strict();
export type MVSubtitleMap = z.infer<typeof MVSubtitleMap>;

export const MVQCReport = z.object({
  schema: z.literal("mv-qc-report-v1"),
  assembly: z.number().int().positive(),
  video: z.object({ path: NonEmpty, sha256: Sha256 }).strict(),
  clean_video: z.object({ path: NonEmpty, sha256: Sha256 }).strict().nullable(),
  checks: z.object({
    full_decode: z.boolean(), one_audio_track: z.boolean(), dimensions: z.boolean(), fps: z.boolean(), duration: z.boolean(),
    pcm_exact: z.boolean(), cuts_verified: z.boolean(), subtitles_checked: z.boolean(), true_peak_ok: z.boolean(),
    /** No hard cut inside any shot (the picture scan of `acp mv qc`, evidence in content-scan.json); absent in reports written before the scan existed. */
    content_clean: z.boolean().optional(),
  }).strict(),
  probe: z.object({ width: z.number().int().positive(), height: z.number().int().positive(), fps: z.number().positive(), duration_seconds: z.number().positive(), frames: z.number().int().positive() }).strict(),
  loudness: z.object({ integrated_lufs: z.number().nullable(), true_peak_dbtp: z.number().nullable(), lra: z.number().nullable() }).strict(),
  syncnet_segments: z.array(z.object({ shot_id: MVShotId, verdict: MVSyncNetVerdict, report_sha256: Sha256 }).strict()),
  best_of: z.boolean(),
  spend: z.object({ coins: z.number().nonnegative().nullable(), note: z.string().nullable() }).strict(),
  passed: z.boolean(), findings: z.array(NonEmpty),
  checked_at: Timestamp,
}).strict();
export type MVQCReport = z.infer<typeof MVQCReport>;

export const MVProposal = z.object({
  schema: z.literal("mv-proposal-v1"),
  song_id: NonEmpty, version_id: NonEmpty, run_key: z.string().regex(/^mv:.+/),
  aspect_ratio: MVAspectRatio, scope: z.enum(["excerpt", "full"]),
  mv: z.object({ path: NonEmpty, sha256: Sha256 }).strict(), cover: z.object({ path: NonEmpty, sha256: Sha256 }).strict(),
  window_samples: z.object({ start_sample: z.number().int().nonnegative(), end_sample: z.number().int().positive() }).strict(),
  assembly: z.number().int().positive(),
  qc_report_sha256: Sha256, final_review_sha256: Sha256.nullable(), best_of: z.boolean(),
  proposal_digest: Sha256, proposed_at: Timestamp,
}).strict();
export type MVProposal = z.infer<typeof MVProposal>;

export const MVAttachReceipt = z.object({
  schema: z.literal("mv-attach-receipt-v1"),
  slug: NonEmpty, release_dir: NonEmpty,
  video: z.object({ path: NonEmpty, sha256: Sha256 }).strict(),
  attachment_metadata: z.object({ path: NonEmpty, sha256: Sha256 }).strict(),
  confirmation: z.object({ decision: z.literal("approve"), mv_sha256: Sha256, proposal_digest: Sha256, confirmed_at: Timestamp }).strict(),
  aspect_ratio: MVAspectRatio, source_run: NonEmpty,
  /** MV lives beside the release; the frozen release manifest and its authorizations are never touched. */
  release_manifest_modified: z.literal(false),
  douyin_handoff: z.enum(["draft_only", "not_applicable"]),
  attached_at: Timestamp,
}).strict();
export type MVAttachReceipt = z.infer<typeof MVAttachReceipt>;

export const MVAutoInput = z.object({
  schema: z.literal("mv-auto-v1"), run_root: NonEmpty, song_id: NonEmpty,
  aspect: MVAspectRatio.optional(), aspect_record: NonEmpty.optional(),
  plan_path: NonEmpty.optional(),
  rework: z.enum(["agent", "reseed_then_agent"]).default("agent"),
  watch_minutes: z.number().positive().max(24 * 60).default(30),
}).strict().refine(input => input.aspect !== undefined || input.aspect_record !== undefined, "必须提供 aspect 或 aspect_record：画幅不使用默认值，先问用户");
export type MVAutoInput = z.infer<typeof MVAutoInput>;

export const MVReworkInput = z.object({
  schema: z.literal("mv-rework-v1"), shot_id: MVShotId,
  prompt_file: NonEmpty.optional(), keyframe_file: NonEmpty.optional(), seed: z.number().int().nonnegative().optional(),
  issues: z.array(NonEmpty).default([]),
}).strict().refine(input => input.prompt_file !== undefined || input.keyframe_file !== undefined || input.seed !== undefined, "返修至少要给新提示词、新首帧或新种子之一");
export type MVReworkInput = z.infer<typeof MVReworkInput>;

// --- shot ledger ----------------------------------------------------------------------------------------------------

export const MVShotState = z.enum([
  "planned", "keyframe_ready", "node_ready", "authorized", "submitted", "succeeded", "fetched", "syncnet_scored", "reviewed",
  "rework_needed", "selected", "failed", "unknown", "blocked_no_output",
]);
export type MVShotState = z.infer<typeof MVShotState>;

export const MVShotAttempt = z.object({
  attempt: z.number().int().positive(),
  /** `mv:<run_tag>:<shot>:a<n>`; resubmitting after a crash replays instead of paying twice. */
  idempotency_key: z.string().regex(/^mv:[^:]+:[A-Za-z][A-Za-z0-9_-]*:a\d+$/),
  status: z.enum(["node_ready", "authorized", "submitted", "succeeded", "failed", "unknown"]),
  job_id: NonEmpty.nullable(), seed: z.number().int().nonnegative().nullable(),
  /** After `succeeded`: whether the downloaded output was usable. invalid_output still counts against the server cap. */
  fetch: z.enum(["pending", "usable", "invalid_output"]),
  version: z.number().int().positive().nullable(),
  failure: z.string().nullable(),
  started_at: Timestamp.nullable(), finished_at: Timestamp.nullable(),
}).strict();
export type MVShotAttempt = z.infer<typeof MVShotAttempt>;

export const MVShotVersion = z.object({
  version: z.number().int().positive(), attempt: z.number().int().positive(),
  raw_sha256: Sha256, deliver_sha256: Sha256,
  syncnet: z.enum(["pending", "not_applicable", "pass", "grey", "fail", "not_measurable"]),
  review: z.object({
    status: z.enum(["pending", "completed", "review_unavailable"]),
    verdict: MVReviewVerdict.nullable(), final_fail_checks: z.number().int().nonnegative().nullable(), consensus_score: z.number().min(0).max(100).nullable(),
    technical_failures: z.number().int().nonnegative(), report_sha256: Sha256.nullable(),
  }).strict(),
}).strict();
export type MVShotVersion = z.infer<typeof MVShotVersion>;

export const MVShotLedger = z.object({
  schema: z.literal("mv-shot-ledger-v1"),
  render_strategy: MvRenderStrategy.optional(),
  shot_id: MVShotId, performance: z.enum(["sing", "act", "speak"]),
  /** Hash of prompt sha + keyframe sha + drive-audio sha + deliver window + aspect + seed; a change invalidates the shot. */
  input_hash: Sha256.nullable(),
  keyframe: z.object({ status: z.enum(["pending", "ready"]), paid: z.boolean() }).strict(),
  attempts: z.array(MVShotAttempt), versions: z.array(MVShotVersion),
  selected: z.object({ version: z.number().int().positive(), basis: z.enum(["passed", "best_of", "not_reviewed", "technical_only"]) }).strict().nullable(),
  blocked: z.enum(["blocked_no_output"]).nullable(),
  /** Informational; the next action is always recomputed by shotNextAction. */
  state: MVShotState,
  /** Which generation the shot is in: the sample (~1MP, every shot) or, after the user approved the sample MV, the final (the approved sample adopted as is: same video, no regeneration). */
  stage: z.enum(["sample", "final"]).default("sample"),
  /**
   * Budget epoch (docs/product-spec.md 3.5 / 3.7): only attempts numbered above `epoch_from_attempt` count for the 3-successful-versions cap. A user reject that names the
   * shot, and the move from sample to final, each open a new epoch; earlier attempts stay in the ledger (idempotency keys never repeat) and earlier versions are archived.
   */
  epoch_from_attempt: z.number().int().nonnegative().default(0),
  epoch: z.object({ reason: z.enum(["user_reject", "final_stage"]), reasons: z.array(z.string()), note: z.string().nullable(), confirmation_id: z.string().nullable(), opened_at: z.string() }).strict().nullable().default(null),
  /** The sample version the user approved (final stage only): the final IS exactly this shot version (adopted, not regenerated). */
  sample_selected: z.object({ version: z.number().int().positive(), raw_sha256: Sha256, deliver_sha256: Sha256, approval_id: NonEmpty.nullable() }).strict().nullable().default(null),
}).strict();
export type MVShotLedger = z.infer<typeof MVShotLedger>;

// --- run state / status -----------------------------------------------------------------------------------------------

export const MVRunState = z.object({
  schema: z.literal("mv-run-state-v1"),
  run_tag: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/), song_id: NonEmpty,
  scope: z.enum(["excerpt", "full"]), aspect_ratio: MVAspectRatio.nullable(),
  phase: MVPhase,
  created_at: Timestamp, updated_at: Timestamp,
  source_lock_sha256: Sha256.nullable(), window_selection_sha256: Sha256.nullable(),
  plan: z.object({ version: z.number().int().positive(), sha256: Sha256 }).strict().nullable(),
  shots: z.record(MVShotId, z.object({ state: MVShotState, selected_version: z.number().int().positive().nullable() }).strict()),
  assemblies: z.object({ count: z.number().int().nonnegative(), selected: z.number().int().positive().nullable() }).strict(),
  blocked_reason: z.string().nullable(),
}).strict();
export type MVRunState = z.infer<typeof MVRunState>;

export const MVRunStatus = z.object({
  schema: z.literal("mv-run-status-v1"),
  phase: MVPhase,
  exit_code: z.union([z.literal(0), z.literal(2), z.literal(21), z.literal(22), z.literal(24), z.literal(25)]),
  next: z.object({ actor: z.enum(["cli", "agent", "user", "none"]), action: NonEmpty, detail: z.string().nullable() }).strict(),
  shots: z.array(z.object({ shot_id: MVShotId, state: MVShotState, versions: z.number().int().nonnegative(), selected_version: z.number().int().positive().nullable(), next_action: NonEmpty }).strict()),
  alerts: z.array(z.object({ kind: z.enum(["provider_stalled", "driver_dead", "downstream_not_connected", "reconcile_required", "source_changed", "cap_exhausted"]), message: NonEmpty }).strict()),
  caps: z.record(z.string(), z.object({ used: z.number().int().nonnegative(), cap: z.number().int().positive() }).strict()),
  spend_coins: z.number().nonnegative().nullable(),
}).strict();
export type MVRunStatus = z.infer<typeof MVRunStatus>;

/**
 * The result every `acp mv <sub>` prints (the CLI's MvResult): a `schema` naming the command's own result (`mv-doctor-result-v1`, `mv-run-status-v1`, ...), `ok`, a `state` word,
 * the process `exit_code`, and `next` (who acts next and the command to run). Refusals add `code`, `message` and `fix`; each command adds its own fields (passthrough).
 */
export const MVCommandResult = z.object({
  schema: NonEmpty, ok: z.boolean(), state: NonEmpty,
  exit_code: z.number().int().nonnegative(),
  next: z.object({ actor: z.enum(["cli", "agent", "user", "none"]), action: NonEmpty, detail: z.string().nullable(), command: NonEmpty.optional() }).strict(),
}).passthrough();
export type MVCommandResult = z.infer<typeof MVCommandResult>;

// --- best-of ranking (design 1.4) ----------------------------------------------------------------------------------------

export const MV_RANKING_RULES = [
  "review verdict: pass > review > cannot_judge/not_reviewed > fail (review_unavailable counts as cannot_judge)",
  "fewer final failing checks first",
  "SyncNet: pass > grey > fail (only when every remaining candidate has a result; not applicable / not measurable / unscored do not take part)",
  "higher consensus score first",
  "newer version first",
] as const;

export type MVRankReview = { status: "completed"; verdict: MVReviewVerdict; final_fail_checks: number } | { status: "review_unavailable" } | null;
export type MVRankSyncNet = MVSyncNetVerdict | "not_applicable" | "pending";
export type MVRankInput = { version: number; review: MVRankReview; syncnet: MVRankSyncNet; consensus_score: number | null };
export type MVRankDecider = "review_verdict" | "final_fail_checks" | "syncnet" | "consensus_score" | "newest" | "sole_candidate";
export type MVRankedVersion = { version: number; rank: number; review_verdict: MVReviewVerdict | "not_reviewed"; final_fail_checks: number | null; syncnet: MVRankSyncNet; consensus_score: number | null; decided_by: MVRankDecider };

const REVIEW_ORDER = { pass: 0, review: 1, cannot_judge: 2, not_reviewed: 2, fail: 3 };
const SYNCNET_ORDER: Partial<Record<MVRankSyncNet, number>> = { pass: 0, grey: 1, fail: 2 };
const effectiveVerdict = (review: MVRankReview): MVReviewVerdict | "not_reviewed" => review?.status === "completed" ? review.verdict : review ? "cannot_judge" : "not_reviewed";
const failCount = (review: MVRankReview): number => review?.status === "completed" ? review.final_fail_checks : Number.POSITIVE_INFINITY;
type Criterion = { name: Exclude<MVRankDecider, "sole_candidate">; key: (item: MVRankInput, pool: readonly MVRankInput[]) => number | null };
/**
 * The five comparison rules, strongest first. A key of null means the rule does not take part for this pool:
 * SyncNet only counts when every candidate left in the pool has a pass/grey/fail result (not applicable, not measurable
 * or unscored versions do not take part), which keeps the order transitive.
 */
const CRITERIA: readonly Criterion[] = [
  { name: "review_verdict", key: item => REVIEW_ORDER[effectiveVerdict(item.review)] },
  { name: "final_fail_checks", key: item => failCount(item.review) },
  { name: "syncnet", key: (item, pool) => pool.every(other => SYNCNET_ORDER[other.syncnet] !== undefined) ? SYNCNET_ORDER[item.syncnet]! : null },
  { name: "consensus_score", key: item => -(item.consensus_score ?? Number.NEGATIVE_INFINITY) },
  { name: "newest", key: item => -item.version },
];
/** The best of `pool` and the rule that settled it (the one that left a single candidate). */
function pickBest(pool: readonly MVRankInput[]): { best: MVRankInput; decided_by: MVRankDecider } {
  if (pool.length === 1) return { best: pool[0]!, decided_by: "sole_candidate" };
  let rest = [...pool], decided: MVRankDecider = "newest";
  for (const criterion of CRITERIA) {
    const keys = rest.map(item => criterion.key(item, rest));
    if (keys.some(key => key === null)) continue;
    const best = Math.min(...(keys as number[])), kept = rest.filter((_, index) => keys[index] === best);
    if (kept.length < rest.length) { rest = kept; if (rest.length === 1) { decided = criterion.name; break; } }
  }
  return { best: rest[0]!, decided_by: decided };
}
/** Best first. A version has one entry; `decided_by` is the rule that put it ahead of everything still ranked below it. */
export function rankVersions(candidates: readonly MVRankInput[]): MVRankedVersion[] {
  if (new Set(candidates.map(candidate => candidate.version)).size !== candidates.length) throw new RangeError("同一版本不可重复参与排名");
  const ranked: MVRankedVersion[] = [];
  let pool = [...candidates];
  while (pool.length) {
    const { best, decided_by } = pickBest(pool);
    ranked.push({ version: best.version, rank: ranked.length + 1, review_verdict: effectiveVerdict(best.review), final_fail_checks: best.review?.status === "completed" ? best.review.final_fail_checks : null, syncnet: best.syncnet, consensus_score: best.consensus_score, decided_by });
    pool = pool.filter(item => item !== best);
  }
  return ranked;
}
/** A version passes only when its review passed and SyncNet did not fail. */
export function versionPasses(candidate: MVRankInput): boolean {
  return candidate.review?.status === "completed" && candidate.review.verdict === "pass" && candidate.syncnet !== "fail";
}

export const MVBestOf = z.object({
  schema: z.literal("mv-best-of-v1"),
  subject: z.object({ kind: z.enum(["shot", "assembly", "window"]), shot_id: MVShotId.nullable() }).strict(),
  rules: z.array(z.string()),
  basis: z.enum(["passed", "best_of", "not_reviewed", "technical_only"]),
  selected_version: z.number().int().positive(),
  ranking: z.array(z.object({
    version: z.number().int().positive(), rank: z.number().int().positive(), review_verdict: z.enum(["pass", "review", "cannot_judge", "fail", "not_reviewed"]),
    final_fail_checks: z.number().int().nonnegative().nullable(), syncnet: z.enum(["pass", "grey", "fail", "not_measurable", "not_applicable", "pending"]),
    consensus_score: z.number().nullable(), decided_by: z.enum(["review_verdict", "final_fail_checks", "syncnet", "consensus_score", "newest", "sole_candidate"]),
  }).strict()).min(1),
}).strict();
export type MVBestOf = z.infer<typeof MVBestOf>;
/** The content of best-of.json for one subject. */
export function selectBestOf(subject: { kind: "shot" | "assembly" | "window"; shot_id?: string | null }, candidates: readonly MVRankInput[]): MVBestOf {
  if (!candidates.length) throw new RangeError("没有可选版本");
  const ranking = rankVersions(candidates), top = candidates.find(candidate => candidate.version === ranking[0]!.version)!;
  return { schema: "mv-best-of-v1", subject: { kind: subject.kind, shot_id: subject.shot_id ?? null }, rules: [...MV_RANKING_RULES], basis: versionPasses(top) ? "passed" : top.review === null ? "not_reviewed" : "best_of", selected_version: top.version, ranking };
}

/** Idempotency key of one submission slot; the same key replays a crashed submission instead of paying twice. */
export const mvSubmissionKey = (runTag: string, shotId: string, attempt: number): string => `mv:${runTag}:${shotId}:a${attempt}`;
/** P2 paid_target: video counts per shot (`mv:<song>:<shot>`); other stages carry their stage so a keyframe never uses a video slot. The final re-render has its own target. `shotId` is the aspect-scoped paid shot id (mvPaidShotId). */
export function mvPaidTarget(songId: string, shotId: string, stage: "video" | "keyframe" | "upscale" | "final"): string {
  return stage === "video" ? `mv:${songId}:${shotId}` : `mv:${songId}:${shotId}:${stage}`;
}

// --- shot state machine (design 1.3) ---------------------------------------------------------------------------------------

export type MVShotNextAction =
  | { action: "prepare_keyframe" }
  | { action: "prepare_node"; attempt: number; retry: boolean }
  | { action: "authorize"; attempt: number }
  | { action: "submit"; attempt: number }
  | { action: "poll"; attempt: number }
  | { action: "fetch"; attempt: number }
  | { action: "syncnet"; version: number }
  | { action: "review"; version: number; technical_failures: number }
  | { action: "agent_rework"; next_version: number; after_version: number; reasons: string[]; seed_only_possible: true }
  | { action: "select"; version: number; basis: "passed" | "best_of" | "not_reviewed" | "technical_only"; reason: "passed" | "not_reviewed" | "technical_ready" | "version_cap" | "failure_safety_valve" | "server_cap" }
  | { action: "reconcile"; attempt: number }
  | { action: "blocked"; reason: "blocked_no_output" }
  | { action: "done"; version: number; basis: "passed" | "best_of" | "not_reviewed" | "technical_only" };

const reviewTries = 1 + MV_CAPS.review_technical_retries;
const toRankInput = (version: MVShotVersion): MVRankInput => ({
  version: version.version,
  review: version.review.status === "completed" && version.review.verdict !== null ? { status: "completed", verdict: version.review.verdict, final_fail_checks: version.review.final_fail_checks ?? 0 }
    : version.review.status === "review_unavailable" || (version.review.status === "pending" && version.review.technical_failures >= reviewTries) ? { status: "review_unavailable" } : null,
  syncnet: version.syncnet === "pending" ? "pending" : version.syncnet, consensus_score: version.review.consensus_score,
});
export const shotRankInputs = (ledger: MVShotLedger): MVRankInput[] => ledger.versions.map(toRankInput);
/** True when the version's review is settled: a valid report, or the technical retries are used up. */
export function versionReviewSettled(version: MVShotVersion): boolean {
  return version.review.status !== "pending" || version.review.technical_failures >= reviewTries;
}
const finished = (attempt: MVShotAttempt) => attempt.status === "failed" || (attempt.status === "succeeded" && attempt.fetch !== "pending");

/**
 * What a shot needs next, from its ledger alone. Order: frozen unknown, fetch, evaluate fetched versions, advance the
 * in-flight attempt, then decide (pass, cap, safety valve, agent rework, retry).
 * `server_video_successes` (from GET /paid-caps) can be higher than the local usable count after an invalid_output.
 */
export function shotNextAction(ledger: MVShotLedger, options: { server_video_successes?: number | null } = {}): MVShotNextAction {
  if (ledger.selected) return { action: "done", version: ledger.selected.version, basis: ledger.selected.basis };
  if (ledger.blocked) return { action: "blocked", reason: ledger.blocked };
  const unknown = ledger.attempts.find(attempt => attempt.status === "unknown");
  if (unknown) return { action: "reconcile", attempt: unknown.attempt };
  // Only the attempts of the current budget epoch count for the caps below (a reject that names the shot, or the final stage, opened it).
  const live = ledger.attempts.filter(attempt => attempt.attempt > (ledger.epoch_from_attempt ?? 0));
  const toFetch = ledger.attempts.find(attempt => attempt.status === "succeeded" && attempt.fetch === "pending");
  if (toFetch) return { action: "fetch", attempt: toFetch.attempt };
  for (const version of [...ledger.versions].sort((a, b) => a.version - b.version)) {
    if (version.syncnet === "pending") return { action: "syncnet", version: version.version };
  }
  const inFlight = ledger.attempts.find(attempt => !finished(attempt));
  if (inFlight) {
    if (inFlight.status === "node_ready") return { action: "authorize", attempt: inFlight.attempt };
    if (inFlight.status === "authorized") return { action: "submit", attempt: inFlight.attempt };
    return { action: "poll", attempt: inFlight.attempt };
  }
  // Everything fetched is evaluated and nothing is in flight: decide.
  const inputs = shotRankInputs(ledger), usable = ledger.versions.length;
  const passing = inputs.filter(versionPasses);
  if (passing.length) return { action: "select", version: rankVersions(passing)[0]!.version, basis: "passed", reason: "passed" };
  const unreviewed = inputs.filter(candidate => candidate.review === null && candidate.syncnet !== "fail");
  if (unreviewed.length) return { action: "select", version: rankVersions(unreviewed)[0]!.version, basis: "not_reviewed", reason: "not_reviewed" };
  const technical = inputs.filter(candidate => candidate.syncnet !== "fail");
  if (technical.length) return { action: "select", version: rankVersions(technical)[0]!.version, basis: "technical_only", reason: "technical_ready" };
  // The server counts a provider success even when the downloaded output turns out unusable, so cap on successes.
  const successes = live.filter(attempt => attempt.status === "succeeded").length;
  const serverCount = options.server_video_successes ?? 0;
  const trailingFailures = (() => { let count = 0; for (let i = live.length - 1; i >= 0; i--) { if (live[i]!.status !== "failed") break; if (!/^(not_submitted|released_no_provider_task):/.test(live[i]!.failure ?? '')) count++; } return count; })();
  const settle = (reason: "version_cap" | "failure_safety_valve" | "server_cap"): MVShotNextAction => usable === 0
    ? { action: "blocked", reason: "blocked_no_output" }
    : { action: "select", version: rankVersions(inputs)[0]!.version, basis: "best_of", reason };
  if (successes >= MV_CAPS.shot_video_successful_versions) return settle("version_cap");
  if (serverCount >= MV_CAPS.shot_video_successful_versions) return settle("server_cap");
  if (trailingFailures >= MV_CAPS.shot_failure_safety_valve) return settle("failure_safety_valve");
  const last = live.at(-1);
  if (last && finished(last) && (last.status === "failed" || last.fetch === "invalid_output")) return { action: "prepare_node", attempt: last.attempt + 1, retry: true };
  // A new epoch opened by the user's reject: the agent decides how to redo the shot (new prompt, first frame or seed) before anything is prepared.
  if (ledger.epoch?.reason === "user_reject" && !live.length) return { action: "agent_rework", next_version: 1, after_version: 0, reasons: ledger.epoch.reasons.length ? ledger.epoch.reasons : ["user_reject"], seed_only_possible: true };
  if (usable >= 1) {
    const latest = [...ledger.versions].sort((a, b) => b.version - a.version)[0]!;
    const reasons: string[] = [];
    if (latest.review.status === "completed" && latest.review.verdict !== "pass") reasons.push(`review:${latest.review.verdict}`);
    if (latest.review.status === "review_unavailable" || (latest.review.status === "pending" && latest.review.technical_failures >= reviewTries)) reasons.push("review:unavailable");
    if (latest.syncnet === "fail") reasons.push("syncnet:fail");
    return { action: "agent_rework", next_version: usable + 1, after_version: latest.version, reasons, seed_only_possible: true };
  }
  if (ledger.keyframe.status === "pending") return { action: "prepare_keyframe" };
  return { action: "prepare_node", attempt: (ledger.attempts.at(-1)?.attempt ?? 0) + 1, retry: false };
}

/** The informational `state` field, derived from the same facts. */
export function deriveShotState(ledger: MVShotLedger): MVShotState {
  if (ledger.selected) return "selected";
  if (ledger.blocked) return "blocked_no_output";
  const next = shotNextAction(ledger);
  switch (next.action) {
    case "reconcile": return "unknown";
    case "fetch": return "succeeded";
    case "syncnet": return "fetched";
    case "review": return ledger.versions.find(version => version.version === next.version)?.syncnet === "pending" ? "fetched" : "syncnet_scored";
    case "authorize": return "node_ready";
    case "submit": return "authorized";
    case "poll": return "submitted";
    case "agent_rework": return "rework_needed";
    case "select": return next.basis === "not_reviewed" ? "syncnet_scored" : "reviewed";
    case "prepare_node": return next.retry ? "failed" : "keyframe_ready";
    case "prepare_keyframe": return "planned";
    case "blocked": return "blocked_no_output";
    case "done": return "selected";
  }
}

/** True when a shot already has a submission or a paid keyframe: the shot set is locked from then on. */
export function shotHasPaidStarted(ledger: Pick<MVShotLedger, "attempts" | "keyframe">): boolean {
  return ledger.keyframe.paid || ledger.attempts.some(attempt => attempt.status === "submitted" || attempt.status === "succeeded" || attempt.status === "failed" || attempt.status === "unknown");
}
export type MVShotLockViolation = { kind: "renamed" | "removed" | "added"; shot_id: string; replaced_by?: string };
/**
 * After any shot has been paid for, shots cannot be renamed, removed or added (user decision 2026-10-23); changing
 * the plan means a new MV run. Returns [] when the new plan keeps exactly the same ordered shot ids, or when nothing
 * has been paid yet.
 */
export function checkShotLockAfterPayment(previousShotIds: readonly string[], nextShotIds: readonly string[], ledgers: readonly Pick<MVShotLedger, "attempts" | "keyframe">[]): MVShotLockViolation[] {
  if (!ledgers.some(shotHasPaidStarted)) return [];
  const violations: MVShotLockViolation[] = [];
  const nextSet = new Set(nextShotIds), previousSet = new Set(previousShotIds);
  const removed = previousShotIds.filter(id => !nextSet.has(id)), added = nextShotIds.filter(id => !previousSet.has(id));
  const renames = removed.length === added.length ? removed.map((id, index) => ({ id, to: added[index]! })).filter(pair => previousShotIds.indexOf(pair.id) === nextShotIds.indexOf(pair.to)) : [];
  for (const pair of renames) violations.push({ kind: "renamed", shot_id: pair.id, replaced_by: pair.to });
  const renamedFrom = new Set(renames.map(pair => pair.id)), renamedTo = new Set(renames.map(pair => pair.to));
  for (const id of removed) if (!renamedFrom.has(id)) violations.push({ kind: "removed", shot_id: id });
  for (const id of added) if (!renamedTo.has(id)) violations.push({ kind: "added", shot_id: id });
  return violations;
}
