import { z } from "zod";
import { DramaSopStage, type DramaSopStage as DramaSopStageT } from "./drama-sop.ts";
import { AutopilotProductionId, AutopilotProductionState } from "../autopilot/production.ts";

/**
 * The unified step-by-step SOP pages (docs/product-spec.md section 11): a drama/short-drama run and an MV run are both shown as 8 user steps with a step bar,
 * read-only views of finished steps, "退回到这一步修改" with an impact preview, and CI-style job rows. This file holds the read-only view models the page reads;
 * every write still goes through the existing routes (human-only decisions only from page buttons).
 */
const Id = z.string().min(1).max(300);
const Sha = z.string().regex(/^[a-f0-9]{64}$/);
const Timestamp = z.string().datetime({ offset: true });

// ---- shared step vocabulary --------------------------------------------------------------------------------------------------------------------------
/** What a step shows on the step bar. `needs_redo` = invalidated by a rollback and not yet redone (dashed on the bar). */
export const SOP_WIZARD_STEP_STATES = ["not_started", "running", "waiting_user", "stalled", "failed", "done", "needs_redo", "canceled"] as const;
export const SopWizardStepState = z.enum(SOP_WIZARD_STEP_STATES);
export type SopWizardStepState = z.infer<typeof SopWizardStepState>;
export const SopWizardOwner = z.enum(["user", "agent", "system"]);
export type SopWizardOwner = z.infer<typeof SopWizardOwner>;
export const SopWizardSite = z.enum(["international", "cn", "local"]);
export type SopWizardSite = z.infer<typeof SopWizardSite>;
/** One CI-style job row inside a step. `unknown` = the outcome is not known; it is reconciled read-only and never resubmitted. */
export const SopWizardJob = z.object({
  id: Id, label: z.string().min(1).max(200), owner: SopWizardOwner,
  state: z.enum(["pending", "running", "stalled", "done", "failed", "unknown", "canceled"]),
  site: SopWizardSite.nullable(), attempt: z.object({ n: z.number().int().nonnegative(), max: z.number().int().positive() }).strict().nullable(),
  coins: z.number().nonnegative().nullable(), started_at: Timestamp.nullable(), finished_at: Timestamp.nullable(), detail: z.string().max(1000),
}).strict();
export type SopWizardJob = z.infer<typeof SopWizardJob>;
/** Who acts next and how: a page button for the user, a CLI command for the agent (copyable on the page), or nothing. */
export const SopWizardNextAction = z.object({
  actor: z.enum(["user", "agent", "system", "none"]), label: z.string().max(200), command: z.string().max(1000).nullable(),
}).strict();
export type SopWizardNextAction = z.infer<typeof SopWizardNextAction>;
export const SopWizardBlocker = z.object({ code: z.string().min(1).max(80), message: z.string().min(1).max(500) }).strict();
export type SopWizardBlocker = z.infer<typeof SopWizardBlocker>;

// ---- drama: the 8 user steps over the 11 backend stages ---------------------------------------------------------------------------------------------
export const DRAMA_WIZARD_STEP_IDS = ["brief", "script", "breakdown", "cast", "storyboard", "shots", "review", "delivery"] as const;
export const DramaWizardStepId = z.enum(DRAMA_WIZARD_STEP_IDS);
export type DramaWizardStepId = z.infer<typeof DramaWizardStepId>;
export interface DramaWizardStepDef { id: DramaWizardStepId; label: string; stages: readonly DramaSopStageT[]; owner: SopWizardOwner; human_gate: boolean;
  /** The stage whose attempt counter is "本步第 n 次" (the content stage of a merged step). */
  attempt_stage: DramaSopStageT }
/** The page never shows stage codes; they are here only so the view can be computed and deep links resolved. */
export const DRAMA_WIZARD_STEPS: readonly DramaWizardStepDef[] = [
  { id: "brief", label: "立项", stages: ["B0"], owner: "user", human_gate: false, attempt_stage: "B0" },
  { id: "script", label: "剧本", stages: ["T1"], owner: "agent", human_gate: false, attempt_stage: "T1" },
  { id: "breakdown", label: "分镜", stages: ["P1"], owner: "agent", human_gate: false, attempt_stage: "P1" },
  { id: "cast", label: "角色与场景", stages: ["A1"], owner: "user", human_gate: true, attempt_stage: "A1" },
  { id: "storyboard", label: "故事板", stages: ["S1", "F1"], owner: "agent", human_gate: false, attempt_stage: "S1" },
  { id: "shots", label: "镜头视频", stages: ["R1", "V1"], owner: "agent", human_gate: false, attempt_stage: "V1" },
  { id: "review", label: "成片审片", stages: ["C1", "E1"], owner: "user", human_gate: true, attempt_stage: "E1" },
  { id: "delivery", label: "交付", stages: ["D1"], owner: "system", human_gate: false, attempt_stage: "D1" },
];
export const dramaWizardStepOfStage = (stage: DramaSopStageT): DramaWizardStepDef => {
  const step = DRAMA_WIZARD_STEPS.find(entry => entry.stages.includes(stage));
  if (!step) throw new Error(`no wizard step for stage ${stage}`);
  return step;
};
/** The first backend stage of a step: the target of "退回到这一步修改". */
export const dramaWizardTargetStage = (step: DramaWizardStepId): DramaSopStageT => DRAMA_WIZARD_STEPS.find(entry => entry.id === step)!.stages[0]!;

export const DramaWizardOutput = z.object({
  stage: DramaSopStage, slot: Id, material_id: Id, sha256: Sha, mime: z.string().max(200).nullable(),
  /** P1 segment the artifact belongs to (storyboard panel, shot video), when known. */
  segment_id: Id.nullable(),
}).strict();
export type DramaWizardOutput = z.infer<typeof DramaWizardOutput>;
export const DramaWizardStep = z.object({
  id: DramaWizardStepId, label: z.string(), owner: SopWizardOwner, human_gate: z.boolean(), state: SopWizardStepState,
  stages: z.array(z.object({ stage: DramaSopStage, status: z.string(), attempt: z.number().int().nonnegative() }).strict()).min(1),
  /** "本步第 n 次（最多 max 次）"; null where the step has no attempt counter. */
  attempt: z.object({ n: z.number().int().nonnegative(), max: z.number().int().positive() }).strict().nullable(),
  started_at: Timestamp.nullable(), finished_at: Timestamp.nullable(),
  /** One short line for the step bar (what was produced or chosen), empty when nothing yet. */
  summary: z.string().max(120),
  blockers: z.array(SopWizardBlocker).max(20), next_action: SopWizardNextAction,
  jobs: z.array(SopWizardJob).max(400), outputs: z.array(DramaWizardOutput).max(400),
  /** Added: the media the user looks at in this step, expanded by the Runtime from the stage documents (A1 asset manifest, S1 storyboards, F1 first panels,
   * V1 videos, E1 episode); the page renders these and never parses stage documents itself. */
  media: z.array(z.lazy(() => DramaWizardMedia)).max(400).default([]),
  /** Added: the user's decision at a human gate (A1 / E1) as recorded, read without recomputing the checkpoint; null on other steps. */
  decision: z.lazy(() => DramaWizardDecision).nullable().default(null),
  /** Added: how the episode was edited (the review step, from the E1 contract); null on other steps, before the episode exists, or for an episode joined without the edit. */
  edit: z.lazy(() => DramaWizardEdit).nullable().default(null),
}).strict();
export type DramaWizardStep = z.infer<typeof DramaWizardStep>;
/**
 * The edit of an episode as the review page shows it, read-only (drama-episode-edit.ts; the Runtime expands it from the E1 contract, the page never reads the contract).
 * Durations are milliseconds.
 */
export const DramaWizardEdit = z.object({
  /** Scene changes that dip to black, and the cuts that stay hard (same scene, or a segment too short for a dip). */
  scene_fades: z.number().int().nonnegative(), hard_cuts: z.number().int().nonnegative(),
  /** The fade on each side of a scene change; null without one. */
  scene_fade_ms: z.number().int().nonnegative().nullable(),
  open_fade_ms: z.number().int().nonnegative(), close_fade_ms: z.number().int().nonnegative(),
  subtitles: z.object({
    /** `burned`: the dialogue is in the picture; `none`: the episode has no line; `skipped`: lines exist but were not burned (`reason`). */
    state: z.enum(["burned", "none", "skipped"]), reason: z.string().max(500).nullable(), cues: z.number().int().nonnegative(),
    /** The font's display name. */
    font: z.string().max(100),
  }).strict(),
  audio: z.object({
    cut_fade_ms: z.number().nonnegative(), close_fade_ms: z.number().nonnegative(),
    normalized: z.boolean(), target_lufs: z.number(), measured_input_lufs: z.number().nullable(), reason: z.string().max(300).nullable(),
  }).strict(),
}).strict();
export type DramaWizardEdit = z.infer<typeof DramaWizardEdit>;
export const DramaWizardMedia = z.object({
  material_id: Id, kind: z.enum(["image", "audio", "video"]),
  role: z.enum(["character", "scene", "prop", "voice", "storyboard", "first_frame", "shot", "episode", "other"]),
  /** Who or what it shows, in the user's words ("林汐 · 默认", "雾港码头·夜", "段 2"). */
  label: z.string().max(200), segment_id: Id.nullable(),
}).strict();
export type DramaWizardMedia = z.infer<typeof DramaWizardMedia>;
/**
 * `approved` / `rejected`: the user decided this exact bundle and the agent has not moved on yet (the page shows 「已记录你的决定，等 Agent 接手」 with the
 * command, and offers no second decision on the same bundle); `pending`: waiting for the user; `adjudication`: the run waits for a user ruling that is not the
 * checkpoint form (a review dispute); `none`: nothing to decide now.
 */
export const DramaWizardDecision = z.object({
  stage: DramaSopStage, status: z.enum(["none", "pending", "approved", "rejected", "adjudication"]), decided_at: Timestamp.nullable(),
  /** Sha of the bundle the decision was made on (or that waits for one). */
  bundle_sha256: Sha.nullable(),
}).strict();
export type DramaWizardDecision = z.infer<typeof DramaWizardDecision>;
/** P1 segments parsed for the page (best effort; empty before P1 or when the segments document cannot be read). */
export const DramaWizardSegment = z.object({
  segment_id: Id, title: z.string().max(200).nullable(), start_ms: z.number().int().nonnegative().nullable(), end_ms: z.number().int().nonnegative().nullable(),
}).strict();
export type DramaWizardSegment = z.infer<typeof DramaWizardSegment>;
export const DramaSopWizardView = z.object({
  schema: z.literal("drama-sop-wizard-view-v1"), project_id: Id, project_name: z.string().max(300).nullable(), run_id: Id, revision: z.number().int().nonnegative(),
  run_status: z.string().max(40), current_step: DramaWizardStepId, created_at: Timestamp, updated_at: Timestamp,
  /** From the run's creation to now (or to completion). */
  elapsed_ms: z.number().int().nonnegative(),
  /** Spent coins by the project budget's cost basis (read-only, never reconciles); null when unknown. */
  budget: z.object({ spent_coins: z.number().nonnegative().nullable(), ceiling_coins: z.number().nonnegative().nullable(), basis: z.string().max(300) }).strict(),
  steps: z.array(DramaWizardStep).length(8), segments: z.array(DramaWizardSegment).max(200),
  /** Finished steps the user may roll back to (via the human-only decide rework). */
  rollback_targets: z.array(DramaWizardStepId),
  /** Earlier versions stay in the run's command history; this is how many snapshots exist. */
  history_count: z.number().int().nonnegative(),
}).strict();
export type DramaSopWizardView = z.infer<typeof DramaSopWizardView>;

// ---- drama: rollback impact preview (read-only, same rule as the real rollback) ----------------------------------------------------------------------
export const DramaSopRevisePreviewRequest = z.object({ target_stage: DramaSopStage }).strict();
export type DramaSopRevisePreviewRequest = z.infer<typeof DramaSopRevisePreviewRequest>;
export const DramaSopRevisePreview = z.object({
  schema: z.literal("drama-sop-revise-preview-v1"), project_id: Id, run_id: Id,
  /** The revision the preview was computed on; the confirm (decide rework) must send it as expected_revision. */
  revision: z.number().int().nonnegative(),
  target_stage: DramaSopStage, target_step: DramaWizardStepId,
  /** Steps whose current outputs are dropped and redone (the target step included). */
  redo_steps: z.array(DramaWizardStepId), kept_steps: z.array(DramaWizardStepId),
  /** Human gates that will need the user's confirmation again. */
  gates_to_reapprove: z.array(DramaWizardStepId),
  active_executions_to_cancel: z.array(z.object({ execution_id: Id, stage: DramaSopStage, status: z.string().max(40), outcome_unknown: z.boolean() }).strict()),
  /** Estimate of the redo cost (never a quote); null when there is no price history. */
  estimated_coins: z.object({ low: z.number().nonnegative(), high: z.number().nonnegative(), basis: z.literal("estimate"), note: z.string().max(300) }).strict().nullable(),
  warnings: z.array(z.string().max(500)).max(20), read_only: z.literal(true),
}).strict();
export type DramaSopRevisePreview = z.infer<typeof DramaSopRevisePreview>;

// ---- the production index (new-production entry + list) --------------------------------------------------------------------------------------------
export const SopWizardIndexItem = z.object({
  kind: z.enum(["drama", "mv"]), key: Id, title: z.string().max(300), subtitle: z.string().max(300),
  /** The step the run is on, by its user label ("分镜"), and its state. */
  step_label: z.string().max(40), step_index: z.number().int().min(1).max(9), state: SopWizardStepState,
  owner: SopWizardOwner, updated_at: Timestamp.nullable(),
  ref: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("drama"), project_id: Id, run_id: Id }).strict(),
    z.object({ kind: z.literal("mv"), song_id: Id, aspect: z.enum(["9:16", "16:9"]) }).strict(),
    /** An autopilot production whose underlying run is not built yet (a draft waiting for the start confirmation, a queued one): the page opens the production's own early page. */
    z.object({ kind: z.literal("production"), production_id: AutopilotProductionId }).strict(),
  ]),
  /** Present when an autopilot production drives this run (or, with `ref.kind: "production"`, is this entry). Added fields only: a reader that does not know it ignores it. */
  autopilot: z.object({ production_id: AutopilotProductionId, state: AutopilotProductionState, waiting_label: z.string().max(200).nullable() }).strict().optional(),
}).strict();
export type SopWizardIndexItem = z.infer<typeof SopWizardIndexItem>;
export const SopWizardIndex = z.object({ schema: z.literal("acp-sop-wizard-index-v1"), items: z.array(SopWizardIndexItem).max(500) }).strict();
export type SopWizardIndex = z.infer<typeof SopWizardIndex>;
