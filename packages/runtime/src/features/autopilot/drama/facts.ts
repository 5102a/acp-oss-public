import { createHash } from "node:crypto";
import { SopSegmentsDocument, type DramaBrief, type DramaSopRun, type DramaSopStage, type DramaStyleLines } from "@acp/contract";
import type { AutopilotBrief } from "@acp/contract/autopilot";
import type { AutopilotJobRow, AutopilotProductionRow, Facts } from "../types.ts";
import type { AutopilotKindContext } from "../kinds.ts";
import { resolveStyleSnapshots } from "../styles.ts";
import { DRAMA_JOB, isPassed, resultOf, type DramaCheckpointFacts, type DramaKindFacts, type DramaRunFacts, type ProjectResult, type RunResult } from "./model.ts";
import { a1ScopeOf, type A1Scope } from "./plans/a1-scope.ts";
import { storyboardFactsOf } from "./storyboard-facts.ts";
import { shotsFactsOf } from "./shots-facts.ts";
import { reviewFactsOf } from "./review-facts.ts";

/**
 * Read-only facts of a drama production (plan section 3.2: collecting never writes). What the setup jobs made is in their rows; what the run looks like now is read from the SOP
 * service; whether the project still exists is read from the Runtime. The driver writes the references this reveals onto the production row (`refs`).
 */

/** What the drama kind needs from the Runtime: the common context (its `styles` are the style presets of the user's choice; absent in a bare fake). */
export type DramaKindContext = AutopilotKindContext;

const isNotFound = (error: unknown): boolean => (error as { code?: string } | null)?.code === "TASK_NOT_FOUND" || (error as { httpStatus?: number } | null)?.httpStatus === 404;

export function passedResultOf<T>(jobs: readonly AutopilotJobRow[], key: string): T | null {
  return resultOf<T>([...jobs].reverse().find(j => j.job_key === key && isPassed(j)));
}

/** The project and run the setup jobs left behind (the production row may not carry them yet: the driver writes them after the facts). */
export function referencesOf(production: Pick<AutopilotProductionRow, "project_id" | "sop_run_id">, jobs: readonly AutopilotJobRow[]): { project_id: string | null; run_id: string | null } {
  return { project_id: passedResultOf<ProjectResult>(jobs, DRAMA_JOB.project)?.project_id ?? production.project_id, run_id: passedResultOf<RunResult>(jobs, DRAMA_JOB.run)?.run_id ?? production.sop_run_id };
}

export function runFactsOf(run: DramaSopRun): DramaRunFacts {
  const stages: DramaRunFacts["stages"] = {};
  for (const record of run.stages) stages[record.stage as DramaSopStage] = { status: record.status, started: record.started, attempt: record.attempt, accepted: record.status === "accepted", reason: record.reason, outputs: record.outputs.length };
  return { run_id: run.run_id, revision: run.revision, status: run.status, current_stage: run.current_stage, stages };
}

export function styleLinesOf(context: Pick<DramaKindContext, "styles">, brief: DramaBrief): DramaStyleLines[] {
  return resolveStyleSnapshots(context.styles, brief.styles).map(style => ({ id: style.id, name: style.name, lines: [style.text] }));
}

export function dramaBriefOf(brief: AutopilotBrief): DramaBrief {
  if (brief.kind !== "drama") throw new Error("DRAMA_KIND_GOT_A_NON_DRAMA_PRODUCTION");
  return brief;
}

/** The bytes of an accepted output of the run, checked against its reference; null when the stage has none or the bytes do not match. Read only. */
export function acceptedBytes(context: Pick<DramaKindContext, "runtime">, run: DramaSopRun, stage: DramaSopStage, slot: string): Buffer | null {
  const record = run.stages.find(s => s.stage === stage);
  const ref = record?.status === "accepted" ? record.outputs.find(o => o.slot === slot)?.artifact : undefined;
  if (!ref) return null;
  const { bytes } = context.runtime.readMaterialV2Bytes(ref.material_id);
  return createHash("sha256").update(bytes).digest("hex") === ref.sha256 ? bytes : null;
}

/** What the accepted P1 asks of A1: every character state, scene and speaker its segments use. Null while P1 is not accepted or cannot be read. */
export function a1ScopeFromRun(context: DramaKindContext, run: DramaSopRun): A1Scope | null {
  try {
    const bytes = acceptedBytes(context, run, "P1", "segments");
    return bytes ? a1ScopeOf(SopSegmentsDocument.parse(JSON.parse(bytes.toString("utf8")))) : null;
  } catch { return null; }
}

/** The user's decision on the outputs a checkpoint stage (A1, E1) holds, from the SOP's own checkpoint state (read only). Null while the stage has no outputs; `unknown` when it cannot be read. */
export async function checkpointOf(context: DramaKindContext, run: DramaSopRun, stage: "A1" | "E1"): Promise<DramaCheckpointFacts | null> {
  const record = run.stages.find(s => s.stage === stage);
  if (!record || record.status === "accepted" || !record.outputs.length || run.current_stage !== stage) return null;
  const read = context.dramaSop?.observeCheckpoint;
  if (typeof read !== "function") return { status: "unknown", reason: "这个 Runtime 没有 SOP 批准状态" };
  try {
    const state = await read.call(context.dramaSop, run.project_id, run.run_id, stage);
    return { status: state.status, reason: state.reason };
  } catch (error) { return { status: "unknown", reason: (error instanceof Error ? error.message : String(error)).slice(0, 300) }; }
}

export function createDramaFacts(context: DramaKindContext) {
  return {
    async collectFacts(production: AutopilotProductionRow, jobs: readonly AutopilotJobRow[]): Promise<DramaKindFacts> {
      const { project_id: projectId, run_id: runId } = referencesOf(production, jobs);
      let projectGone = false, run: DramaRunFacts | null = null, raw: DramaSopRun | null = null;
      if (projectId) {
        try { projectGone = context.runtime.getProject(projectId).status !== "active"; }
        catch (error) { if (!isNotFound(error)) throw error; projectGone = true; }
      }
      if (projectId && runId && !projectGone && context.dramaSop) {
        try { raw = context.dramaSop.get(projectId, runId); run = runFactsOf(raw); }
        catch (error) { if (!isNotFound(error)) throw error; }
      }
      return { project_gone: projectGone, run, styles: styleLinesOf(context, dramaBriefOf(production.brief)),
        a1_scope: raw ? a1ScopeFromRun(context, raw) : null, a1_checkpoint: raw ? await checkpointOf(context, raw, "A1") : null, e1_checkpoint: raw ? await checkpointOf(context, raw, "E1") : null,
        storyboard: raw ? await storyboardFactsOf(context, raw) : null, shots: raw ? await shotsFactsOf(context, raw) : null, review: raw ? await reviewFactsOf(context, raw) : null };
    },

    refs(facts: Facts<DramaKindFacts>): { project_id?: string; sop_run_id?: string } {
      const { project_id: projectId, run_id: runId } = referencesOf(facts.production, facts.jobs);
      return { ...(projectId ? { project_id: projectId } : {}), ...(runId ? { sop_run_id: runId } : {}) };
    },

    prepareCreate(brief: AutopilotBrief): { title: string } {
      return { title: dramaBriefOf(brief).title };
    },
  };
}
