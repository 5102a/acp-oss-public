import { DRAMA_WIZARD_STEPS, type DramaAssetDraft, type DramaSopStage, type DramaStyleLines, type SopCloudPlan } from "@acp/contract";
import type { AutopilotJobRow, StepDefinition } from "../types.ts";
import type { A1TaskReport } from "./plans/a1.ts";
import type { A1Scope } from "./plans/a1-scope.ts";
import type { StoryboardFacts } from "./storyboard-facts.ts";
import type { ShotsFacts } from "./shots-facts.ts";
import type { ReviewFacts } from "./review-facts.ts";

/**
 * Names and shapes shared by the drama kind's facts, planner and executors (plan section 9). The planner is a pure function of the job rows (the journal: every setup step leaves its ids
 * in its row's `result`) and of the facts read from the SOP run; these types say what is in them.
 */
export const DRAMA_STEPS: readonly StepDefinition[] = DRAMA_WIZARD_STEPS.map(s => ({ id: s.id, label: s.label }));

/** Job keys. The setup jobs belong to step `brief`; a stage job belongs to the step of its stage. */
export const DRAMA_JOB = {
  project: "brief.project", grid: "brief.grid", bible: "brief.bible", bibleCheck: "brief.bible_check", graph: "brief.graph", register: "brief.bible_register",
  baseline: "brief.baseline", prepare: "brief.prepare", run: "brief.run", b0: "brief.b0", t1: "script.t1", p1: "breakdown.p1",
  /** Phase 2, step `cast` (role and scene stage A1): the asset writer (OMP) and its check, the plan job (workflows, routes, plan), the stage itself, and the advance after the user's approval. */
  assets: "cast.assets", assetsCheck: "cast.assets_check", a1Plan: "cast.a1_plan", a1: "cast.a1", a1Advance: "cast.a1_advance",
  /** Phase 3, step `storyboard` (S1 cloud storyboard frames from the plan job's frozen plan, then the F1 media stage). Line A. */
  s1Plan: "storyboard.s1_plan", s1: "storyboard.s1", f1: "storyboard.f1",
  /** Phase 3, step `shots` (R1 deterministic render contract, V1 cloud shot videos from the plan job's frozen plan). Line B. */
  r1: "shots.r1", v1Plan: "shots.v1_plan", v1: "shots.v1",
  /** Phase 3, step `review` (C1 media boundaries, E1 episode cut that waits for the user's approval, the advance after it) and step `delivery` (D1). Line C. */
  c1: "review.c1", e1: "review.e1", e1Advance: "review.e1_advance", d1: "delivery.d1",
} as const;
export type DramaJobKey = (typeof DRAMA_JOB)[keyof typeof DRAMA_JOB];

export const DRAMA_BIBLE_ATTEMPTS = 3;
export const DRAMA_SETUP_ATTEMPTS = 3;
export const DRAMA_STAGE_ATTEMPTS = 3;
export const DRAMA_ASSET_ATTEMPTS = 3;

export interface ArtifactRef { material_id: string; revision: number; sha256: string }

export interface ProjectResult { project_id: string; seed: ArtifactRef }
export interface GridResult { segment_ids: string[]; segment_frames: number[]; trim_frames: number }
/** What `brief.bible_check` leaves behind. `usable` is false for a draft the lock step would refuse; `issues` are soft findings. `bible_attempt` is the attempt of `brief.bible` it checked. */
export interface BibleCheckResult { bible_attempt: number; usable: boolean; issues: string[]; errors: string[]; draft: unknown }
export interface GraphResult { graph_revision: number; snapshot_id: string }
export interface RegisterResult { bible: ArtifactRef; issues: string[]; from_attempt: number }
export interface BaselineResult { baseline_id: string }
export interface PrepareResult { baseline: ArtifactRef; plan: ArtifactRef }
export interface RunResult { run_id: string }
/** What `cast.assets_check` leaves behind (the shape of `BibleCheckResult`): `asset_attempt` is the attempt of `cast.assets` it checked. */
export interface AssetCheckResult { asset_attempt: number; usable: boolean; issues: string[]; errors: string[]; draft: DramaAssetDraft | null }
/** What `cast.a1_plan` leaves behind: the frozen cloud plan of one A1 attempt, the sites it chose and the seeds. `cast.a1` carries the plan in its own intent. */
export interface A1PlanResult { plan: SopCloudPlan; tasks: A1TaskReport[]; seed_base: string; image_site: string; voice_site: string }
export interface StageJobResult { stage: DramaSopStage; sop_attempt: number; execution_id: string | null; outputs: ArtifactRef[]; issues: string[] }

/** What the SOP run shows, read only; null before the run exists. */
export interface DramaStageFacts { status: string; started: boolean; attempt: number; accepted: boolean; reason: string; /** How many outputs the stage has now (A1 waits for the user with its outputs in place). */ outputs?: number }
export interface DramaRunFacts { run_id: string; revision: number; status: string; current_stage: DramaSopStage; stages: Partial<Record<DramaSopStage, DramaStageFacts>> }

/** Where the user's A1 decision stands for the stage's current outputs (the SOP's checkpoint state, read only): blocked = not decided yet, unknown = could not be read. */
export interface DramaCheckpointFacts { status: "blocked" | "approved" | "rejected" | "unknown"; reason: string }

export interface DramaKindFacts {
  /** The project the production made is gone or no longer active (the production ends `source_gone`). */
  project_gone: boolean;
  run: DramaRunFacts | null;
  /** The prompt lines of the style presets the brief names (resolved by the Runtime; empty when the brief names none or a preset is gone). */
  styles: DramaStyleLines[];
  /** What the accepted P1 asks of A1 (null until P1 is accepted, or when it cannot be read). */
  a1_scope?: A1Scope | null;
  /** The user's decision on the A1 outputs; null while A1 has no outputs (or the run cannot say). */
  a1_checkpoint?: DramaCheckpointFacts | null;
  /** The user's decision on the E1 episode cut; null while E1 has no outputs (the same reading as `a1_checkpoint`). */
  e1_checkpoint?: DramaCheckpointFacts | null;
  /** What the storyboard step (S1, F1) reads from the run; owned by storyboard-facts.ts. */
  storyboard?: StoryboardFacts | null;
  /** What the shots step (R1, V1) reads from the run; owned by shots-facts.ts. */
  shots?: ShotsFacts | null;
  /** What the review and delivery steps (C1, E1, D1) read from the run; owned by review-facts.ts. */
  review?: ReviewFacts | null;
}

export const DRAMA_PHASE1_STOP_LABEL = "剧本和文字分镜已完成，可以查看；角色与场景的自动化下一期上线。";
/** Phase 2 ends with the user's approval of the roles and scenes: the storyboard and later steps are automated in a later phase. */
export const DRAMA_PHASE2_STOP_LABEL = "角色与场景已批准；故事板及之后各步的自动化下一期上线。";
/** A step of phase 3 that is not automated yet stops the production here (blocked / environment); `acp autopilot drive` goes on once it is. */
export const dramaNotYetLabel = (step: string): string => `${step}的自动化还没有上线；上线后点「继续」或运行 acp autopilot drive 接着跑。`;

export function jobsOf(jobs: readonly AutopilotJobRow[], key: string, round: number): AutopilotJobRow[] {
  return jobs.filter(j => j.job_key === key && j.round === round).sort((a, b) => a.attempt - b.attempt);
}
export const isOpenJob = (job: AutopilotJobRow): boolean => job.state === "queued" || job.state === "running" || job.state === "waiting_user" || job.state === "unknown";
export const isPassed = (job: AutopilotJobRow): boolean => job.state === "passed" || job.state === "passed_with_issues";
export const resultOf = <T>(job: AutopilotJobRow | undefined): T | null => (job && job.result && typeof job.result === "object" ? (job.result as T) : null);
