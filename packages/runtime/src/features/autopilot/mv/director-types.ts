/**
 * The shapes the MV director's jobs leave in their `result` (docs/plans/production-autopilot-20261111.md section 8.2). The planner reads them from the job rows, so the planner stays a pure
 * function of the facts; `director.ts` writes them.
 */
import type { MvDirectorDraft, MvDirectorFinding, MvDirectorKeyframeSpec } from "@acp/contract";

/** The draft in force, with what is needed to lay out the key frames. */
export interface DirectorChoice {
  draft: MvDirectorDraft;
  prompt_enhancements?: Record<string, string>;
  /** Per shot: how its first frame is made. */
  keyframes: Record<string, MvDirectorKeyframeSpec>;
  shot_ids: string[];
  /** true: the draft only compiles in repair mode (the closest of three tries, decision 4). */
  repair: boolean;
}

/** Result of one `cast.compile` attempt. `choice` is set when the draft is usable as it is (no blocking finding). */
export interface DirectorCompileResult {
  schema: "mv-director-compile-v1";
  attempt: number;
  /** The reply was valid JSON and fit `MvDirectorDraft`. */
  parsed: boolean;
  findings: MvDirectorFinding[];
  blocking: number;
  /** What the repair pass makes of this draft when strict compiling found blocking problems; null when the draft did not parse. */
  repair: { usable: boolean; findings: MvDirectorFinding[]; choice: DirectorChoice | null } | null;
  choice: DirectorChoice | null;
}

/** Result of `cast.pick`: the closest of the three tries, or none (then the job failed and the production waits for the user). */
export interface DirectorPickResult {
  schema: "mv-director-pick-v1";
  chosen_attempt: number | null;
  choice: DirectorChoice | null;
  /** One entry per remaining technical problem of the chosen try. */
  issues: string[];
}

/** Result of one `cast.keyframe.Sxx` attempt. */
export interface KeyframeResult {
  schema: "mv-keyframe-v1";
  shot_id: string;
  material_id: string;
  sha256: string;
  width: number;
  height: number;
  seed: number;
}

/** Result of `cast.plan_write`: the files `mv plan` and `mv auto --plan-file` read. */
export interface PlanWriteResult {
  schema: "mv-plan-write-v1";
  plan_file: string;
  prompts_dir: string;
  plan_sha256: string;
  singer_subject_id: string | null;
  /** After an edited outline: kept shots whose frozen prompt could not be kept (their first frame or references changed), so `mv plan` makes their videos again. */
  not_preserved?: string[];
}
