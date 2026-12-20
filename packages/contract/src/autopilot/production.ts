import { z } from "zod";
import { PipelineJob, type PipelineJobState } from "../pipeline/ci.ts";
import { AUTOPILOT_STEP_COUNT, AutopilotId, AutopilotKind, AutopilotSha256, AutopilotTimestamp } from "./common.ts";
import { AutopilotAspect, AutopilotBrief } from "./brief.ts";
import { AutopilotCaps, AutopilotEstimate } from "./estimate.ts";
import { MvDirectorFacts } from "../video/mv-director.ts";
import { MvOutline } from "../video/mv-direction.ts";
import { MvPreflightReview } from "../video/mv-preflight.ts";
import { MvAspectView } from "../video/mv-production.ts";
export { MvOutline } from "../video/mv-direction.ts";

/**
 * A production is one MV or one drama episode that the Runtime drives from the 新建 dialog to delivery, stopping only at the user's own decisions
 * (docs/plans/production-autopilot-20261111.md sections 3.5 and 5). The page shows it as the same 8 steps as the step-by-step pages; every step lists its jobs as CI rows (PipelineJob).
 */
export const AutopilotProductionId = z.string().regex(/^ap_[0-9a-f-]{36}$/, "制作 id 形如 ap_<uuid>");
export type AutopilotProductionId = z.infer<typeof AutopilotProductionId>;

/**
 * draft: created, the user has not confirmed the start. queued: confirmed, waiting for the driver. running: a job runs or is about to. waiting_user: a decision only the user can make
 * (a human gate, more budget, another round, a singer image). waiting_agent: only a host agent can do it (saving the MV to a platform draft needs Browser Use). blocked: the environment needs
 * fixing, or an unknown outcome is being reconciled read-only. paused. delivered: the deliverables are ready, only the optional draft job is left. completed / failed: the only final states.
 */
export const AUTOPILOT_PRODUCTION_STATES = ["draft", "queued", "running", "waiting_user", "waiting_agent", "blocked", "paused", "delivered", "completed", "failed"] as const;
export const AutopilotProductionState = z.enum(AUTOPILOT_PRODUCTION_STATES);
export type AutopilotProductionState = z.infer<typeof AutopilotProductionState>;
/** States a production never leaves (the Runtime refuses every update with AUTOPILOT_PRODUCTION_FINAL). */
export const AUTOPILOT_FINAL_PRODUCTION_STATES: readonly AutopilotProductionState[] = ["completed", "failed"];
/** States in which nothing is driven: the driver's tick returns at once. */
export const AUTOPILOT_IDLE_PRODUCTION_STATES: readonly AutopilotProductionState[] = ["draft", "paused", "completed", "failed"];

/** Why a failed production ended: the user ended it, its song or project is gone, the user stopped it, or a fatal defect. The result is only success or failure (AGENTS.md section 4). */
export const AutopilotEndReason = z.enum(["user_ended", "source_gone", "user_stopped", "fatal"]);
export type AutopilotEndReason = z.infer<typeof AutopilotEndReason>;

/**
 * queued -> running -> passed | passed_with_issues | failed. An outcome that is not known stays `unknown` until a read-only reconciliation settles it (never resubmitted). waiting_user: the job stands at a human gate.
 * `passed_with_issues` (decision 4): none of the 3 attempts passed the technical check, so the closest one (the fewest problems, and one the next step can accept) was taken and the production went on;
 * the problems are listed one by one in the job's outcome (AutopilotJobOutcome.issues). Only when no attempt is usable at all (it does not parse, fails its contract, or the next command is bound to
 * refuse it) is there nothing to continue with: the job fails and the production waits for the user (「再来一轮」 or 「结束」).
 * A job in passed, passed_with_issues, failed, skipped or canceled never changes again.
 */
export const AUTOPILOT_JOB_STATES = ["queued", "running", "waiting_user", "unknown", "passed", "passed_with_issues", "failed", "skipped", "canceled"] as const;
export const AutopilotJobState = z.enum(AUTOPILOT_JOB_STATES);
export type AutopilotJobState = z.infer<typeof AutopilotJobState>;
export const AUTOPILOT_FINAL_JOB_STATES: readonly AutopilotJobState[] = ["passed", "passed_with_issues", "failed", "skipped", "canceled"];
export const AutopilotJobCapability = z.enum(["runtime", "cli", "omp"]);
export type AutopilotJobCapability = z.infer<typeof AutopilotJobCapability>;
export const AutopilotJobOwner = z.enum(["system", "agent", "user"]);
export type AutopilotJobOwner = z.infer<typeof AutopilotJobOwner>;

/**
 * How a job state is drawn as a CI row: an unknown outcome is `blocked` ("结果未知，正在只读对账，不会重提", recoverable); a job that passed with issues is `passed` and its detail lists the issues
 * (the CI vocabulary has no half-passed state, and the next step did run).
 */
export function autopilotJobStateToPipeline(state: AutopilotJobState): PipelineJobState {
  return state === "unknown" ? "blocked" : state === "passed_with_issues" ? "passed" : state;
}

/**
 * What a job leaves behind when it is not a plain success: `code` and `message` say what happened, `fix` the next move, `retryable` / `recoverable` what a rerun may do (the same flags as the CI row).
 * `issues` lists the technical problems of a job in passed_with_issues (decision 4: the closest of the 3 attempts, one entry per remaining problem).
 */
export const AutopilotJobOutcome = z.object({
  code: z.string().min(1).max(80),
  message: z.string().max(1000),
  fix: z.string().max(500),
  retryable: z.boolean(),
  recoverable: z.boolean(),
  issues: z.array(z.string().min(1).max(400)).max(20).default([]),
}).strict();
export type AutopilotJobOutcome = z.infer<typeof AutopilotJobOutcome>;

// ---- requests ----------------------------------------------------------------------------------------------------------------------------------------

export const EstimateAutopilotInput = z.object({ brief: AutopilotBrief }).strict();
export type EstimateAutopilotInput = z.input<typeof EstimateAutopilotInput>;

/** `created_via` says whether the page or an agent created it; an agent may create a draft, only the user confirms the start (decision 9). */
export const CreateAutopilotProductionInput = z.object({
  brief: AutopilotBrief,
  idempotency_key: z.string().min(8).max(120),
  created_via: z.enum(["page", "agent"]).default("agent"),
}).strict();
export type CreateAutopilotProductionInput = z.input<typeof CreateAutopilotProductionInput>;

/**
 * The user's decisions on the page (the only new human-only route): start = 「确认费用并开工」; raise = 「加预算」 (the new total caps, only up); retry_round = 「再来一轮」 for one step.
 * Each binds the estimate digest the user saw and the revision of the production it was shown for.
 */
export const ConfirmAutopilotInput = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("start"), estimate_digest: AutopilotSha256, expected_revision: z.number().int().min(1) }).strict(),
  z.object({ kind: z.literal("raise"), estimate_digest: AutopilotSha256, expected_revision: z.number().int().min(1), caps: AutopilotCaps }).strict(),
  z.object({ kind: z.literal("retry_round"), estimate_digest: AutopilotSha256, expected_revision: z.number().int().min(1), step: z.string().min(1).max(40) }).strict(),
]);
export type ConfirmAutopilotInput = z.input<typeof ConfirmAutopilotInput>;

/** Pause and resume: the revision the caller read, so a stale click is refused (409 AUTOPILOT_REVISION_CONFLICT). */
export const AutopilotRevisionInput = z.object({ expected_revision: z.number().int().min(1) }).strict();
export type AutopilotRevisionInput = z.input<typeof AutopilotRevisionInput>;

/** Ending a production needs the user's own words (the precedent is `mv close`, docs/product-spec.md 3.11). */
export const EndAutopilotInput = z.object({
  reason: z.string().min(1).max(500),
  user_words: z.string().min(1).max(500),
  expected_revision: z.number().int().min(1),
}).strict();
export type EndAutopilotInput = z.input<typeof EndAutopilotInput>;

// ---- views --------------------------------------------------------------------------------------------------------------------------------------------

/** What the production waits for. `command` is only for an agent (agent / reconcile); `href` is a page link (the singer library, the storyboard confirmation). */
export const AutopilotWaitingKind = z.enum(["confirm_start", "human_gate", "raise_budget", "retry_round", "singer_image", "agent", "reconcile", "environment"]);
export type AutopilotWaitingKind = z.infer<typeof AutopilotWaitingKind>;
/** The limit of a start confirmation that ran out: model calls, key frame images, or the cloud coin ceiling. */
export const AutopilotCapDimension = z.enum(["model_calls", "keyframes", "rh_coins"]);
export type AutopilotCapDimension = z.infer<typeof AutopilotCapDimension>;
export const AutopilotWaiting = z.object({
  kind: AutopilotWaitingKind,
  label: z.string().max(200),
  href: z.string().max(300).nullable(),
  command: z.string().max(500).nullable(),
  /** Attached for confirm_start, raise_budget and retry_round: what the user is asked to confirm. */
  estimate: AutopilotEstimate.nullable(),
  /** Which limit the card is about: set on a raise_budget card (the limit that ran out, the only one the raise lifts) and on the environment card that replaces it when that limit is already at the system maximum. */
  cap: AutopilotCapDimension.optional(),
}).strict();
export type AutopilotWaiting = z.infer<typeof AutopilotWaiting>;

export const AutopilotStepState = z.enum(["not_started", "running", "waiting_user", "waiting_agent", "blocked", "done", "skipped"]);
export type AutopilotStepState = z.infer<typeof AutopilotStepState>;
export const AutopilotStepView = z.object({
  id: z.string().min(1).max(40),
  label: z.string().min(1).max(40),
  state: AutopilotStepState,
  jobs: z.array(PipelineJob).max(80),
}).strict();
export type AutopilotStepView = z.infer<typeof AutopilotStepView>;

const MvAssetVersion = z.object({ asset_version_id: AutopilotId, description: z.string(), material_id: AutopilotId, sha256: AutopilotSha256, source: z.enum(["library", "generated"]), source_id: AutopilotId, created_at: AutopilotTimestamp }).strict();
const MvPreparationAsset = z.object({ asset_id: AutopilotId, kind: z.enum(["person", "scene"]), description: z.string(),
  /** The outline text the asset was made from (null for one the user added): a structured outline's people and scenes map to their assets by it. */
  outline_description: z.string().nullable().optional(), generation: z.number().int().nonnegative(),
  current_version_id: AutopilotId.nullable(), versions: z.array(MvAssetVersion), candidates: z.array(z.object({ job_id: AutopilotId, material_id: AutopilotId, sha256: AutopilotSha256 }).strict()).optional() }).strict();
export const MvPreparation = z.object({
  song_id: AutopilotId, version_id: AutopilotId,
  preflight_policy: z.literal("v1").optional(), outline_review: MvPreflightReview.optional(), assets_review: MvPreflightReview.optional(),
  scope: z.enum(["excerpt", "full"]).nullable(),
  scope_digest: AutopilotSha256.nullable(),
  window: MvDirectorFacts.shape.window.optional(),
  song_context: MvDirectorFacts.shape.song.optional(),
  vocal_envelope: MvDirectorFacts.shape.vocal_envelope.optional(),
  /** The director's shot limits: the page's outline check runs with the same limits as the Runtime's. */
  limits: MvDirectorFacts.shape.limits.optional(),
  source_digest: AutopilotSha256.nullable(), outline: MvOutline.nullable(), outline_digest: AutopilotSha256.nullable(), confirmed: z.boolean(),
  outline_version_id: AutopilotId.nullable().optional(),
  outline_floor_round: z.number().int().nonnegative().optional(), outline_floor_attempt: z.number().int().nonnegative().optional(),
  outline_versions: z.array(z.object({ outline_version_id: AutopilotId, source_digest: AutopilotSha256, outline_digest: AutopilotSha256, outline: MvOutline, confirmed_at: AutopilotTimestamp }).strict()).optional(),
  /** The outline version the storyboard on the page was planned from (set once a storyboard was pushed): after an outline edit, only the segments that differ from it are redone. */
  storyboard_outline_version_id: AutopilotId.optional(),
  assets: z.array(MvPreparationAsset).optional(), assets_digest: AutopilotSha256.nullable().optional(), assets_confirmed: z.boolean().optional(),
}).strict();
export type MvPreparation = z.infer<typeof MvPreparation>;
export const MvPreparationDecision = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("scope"), expected_revision: z.number().int().min(1), version_id: AutopilotId, scope: z.enum(["excerpt", "full"]) }).strict(),
  z.object({ kind: z.literal("outline"), expected_revision: z.number().int().min(1), version_id: AutopilotId, source_digest: AutopilotSha256, outline_digest: AutopilotSha256, outline: MvOutline, review: MvPreflightReview.optional() }).strict(),
  z.object({ kind: z.literal("regenerate_outline"), expected_revision: z.number().int().min(1), version_id: AutopilotId, source_digest: AutopilotSha256, outline_digest: AutopilotSha256 }).strict(),
  z.object({ kind: z.literal("asset_add"), expected_revision: z.number().int().min(1), version_id: AutopilotId, asset_kind: z.enum(["person", "scene"]), description: z.string().trim().min(1).max(300) }).strict(),
  z.object({ kind: z.literal("asset_change"), expected_revision: z.number().int().min(1), version_id: AutopilotId, asset_id: AutopilotId, description: z.string().trim().min(1).max(300) }).strict(),
  z.object({ kind: z.literal("asset_remove"), expected_revision: z.number().int().min(1), version_id: AutopilotId, asset_id: AutopilotId }).strict(),
  z.object({ kind: z.literal("asset_generate"), expected_revision: z.number().int().min(1), version_id: AutopilotId, asset_id: AutopilotId }).strict(),
  z.object({ kind: z.literal("asset_select"), expected_revision: z.number().int().min(1), version_id: AutopilotId, asset_id: AutopilotId, source: z.enum(["library", "generated"]), source_id: AutopilotId, material_id: AutopilotId, sha256: AutopilotSha256 }).strict(),
  z.object({ kind: z.literal("asset_select_version"), expected_revision: z.number().int().min(1), version_id: AutopilotId, asset_id: AutopilotId, asset_version_id: AutopilotId }).strict(),
  z.object({ kind: z.literal("assets_confirm"), expected_revision: z.number().int().min(1), version_id: AutopilotId, assets_digest: AutopilotSha256, review: MvPreflightReview.optional() }).strict(),
]);
export type MvPreparationDecision = z.input<typeof MvPreparationDecision>;

const Used = z.object({ used: z.number().int().nonnegative(), cap: z.number().int().nonnegative() }).strict();
export const AutopilotSpend = z.object({
  model_calls: Used,
  keyframes: Used,
  rh_coins: z.object({ used: z.number().nonnegative(), ceiling: z.number().nonnegative() }).strict().nullable(),
}).strict();
export type AutopilotSpend = z.infer<typeof AutopilotSpend>;

/** The runs and files a production works on, filled in as they come to exist. */
export const AutopilotRefs = z.object({
  project_id: AutopilotId, sop_run_id: AutopilotId, song_id: AutopilotId, aspect: AutopilotAspect, version_id: AutopilotId, run_root: z.string().min(1).max(1000),
}).partial().strict();
export type AutopilotRefs = z.infer<typeof AutopilotRefs>;

export const AutopilotEnd = z.object({ reason: AutopilotEndReason, user_words: z.string().max(500) }).strict();
export type AutopilotEnd = z.infer<typeof AutopilotEnd>;

export const AutopilotProductionView = z.object({
  schema: z.literal("acp-autopilot-production-v1"),
  production_id: AutopilotProductionId,
  kind: AutopilotKind,
  title: z.string().max(120),
  state: AutopilotProductionState,
  /** Moves with every change of the production's state or caps; the expected_revision of the user's decisions. */
  revision: z.number().int().min(1),
  /** 1 for the first run; +1 for every 「再来一轮」. */
  round: z.number().int().min(1),
  created_via: z.enum(["page", "agent"]),
  brief: AutopilotBrief,
  estimate: AutopilotEstimate,
  steps: z.array(AutopilotStepView).min(AUTOPILOT_STEP_COUNT).max(AUTOPILOT_STEP_COUNT + 1),
  mv_preparation: MvPreparation.optional(),
  mv_pipeline: MvAspectView.optional(),
  waiting: AutopilotWaiting.nullable(),
  spend: AutopilotSpend,
  /** docs/product-spec.md 11.7: the step bar shows how long the production has been going. */
  elapsed_ms: z.number().int().nonnegative(),
  refs: AutopilotRefs,
  end: AutopilotEnd.nullable(),
  created_at: AutopilotTimestamp,
  updated_at: AutopilotTimestamp,
}).strict().superRefine((view, ctx) => {
  const expected = view.brief.kind === "mv" && view.brief.flow_version === "script_first" ? AUTOPILOT_STEP_COUNT + 1 : AUTOPILOT_STEP_COUNT;
  if (view.steps.length !== expected) ctx.addIssue({ code: "custom", path: ["steps"], message: `制作需要 ${expected} 个步骤` });
});
export type AutopilotProductionView = z.infer<typeof AutopilotProductionView>;

/** One row of the production list: enough to draw a line and the "需要我" filter. */
export const AutopilotProductionSummary = z.object({
  production_id: AutopilotProductionId,
  kind: AutopilotKind,
  title: z.string().max(120),
  state: AutopilotProductionState,
  revision: z.number().int().min(1),
  round: z.number().int().min(1),
  created_via: z.enum(["page", "agent"]),
  waiting_kind: AutopilotWaitingKind.nullable(),
  waiting_label: z.string().max(200).nullable(),
  refs: AutopilotRefs,
  flow_version: z.literal("script_first").optional(),
  step_index: z.number().int().min(1).max(9).optional(),
  created_at: AutopilotTimestamp,
  updated_at: AutopilotTimestamp,
}).strict();
export type AutopilotProductionSummary = z.infer<typeof AutopilotProductionSummary>;

export const AutopilotListQuery = z.object({
  state: AutopilotProductionState.optional(),
  kind: AutopilotKind.optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
}).strict();
export type AutopilotListQuery = z.input<typeof AutopilotListQuery>;
export const AutopilotList = z.object({ productions: z.array(AutopilotProductionSummary) }).strict();
export type AutopilotList = z.infer<typeof AutopilotList>;

// ---- results ------------------------------------------------------------------------------------------------------------------------------------------

/** `reused: true` = the same idempotency key and the same request: the existing production is returned. */
export const CreateAutopilotProductionResult = z.object({ production: AutopilotProductionView, reused: z.boolean() }).strict();
export type CreateAutopilotProductionResult = z.infer<typeof CreateAutopilotProductionResult>;

/** The grant a confirmation recorded: grants never expire (docs/product-spec.md, 2026-10-17), `root_grant_id` is the start grant a raise or retry_round belongs to. */
export const AutopilotGrantView = z.object({
  grant_id: AutopilotId,
  kind: z.enum(["start", "raise", "retry_round"]),
  root_grant_id: AutopilotId,
  estimate_digest: AutopilotSha256,
  rate_card_sha256: AutopilotSha256,
  caps: AutopilotCaps,
  created_at: AutopilotTimestamp,
}).strict();
export type AutopilotGrantView = z.infer<typeof AutopilotGrantView>;
/** Pressing the same button twice returns the same grant with `reused: true`. */
export const ConfirmAutopilotResult = z.object({ production: AutopilotProductionView, grant: AutopilotGrantView, reused: z.boolean() }).strict();
export type ConfirmAutopilotResult = z.infer<typeof ConfirmAutopilotResult>;

/** `drive` only wakes the driver: `accepted` is false while the production is idle (draft, paused or final). */
export const DriveAutopilotResult = z.object({
  production_id: AutopilotProductionId,
  state: AutopilotProductionState,
  accepted: z.boolean(),
  detail: z.string().max(300),
}).strict();
export type DriveAutopilotResult = z.infer<typeof DriveAutopilotResult>;
