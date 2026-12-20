import { PlatformError } from "@acp/contract";
import { DRAMA_SOP_STAGES, type DramaSopRun, type DramaSopStage } from "@acp/contract/sop";

/**
 * The rollback rule of a drama SOP run, in one place: "退回到第 N 步" (revise, and the user's decide rework) and its impact preview (revise-preview) both read it,
 * so what the preview says is what the rollback does. Pure: nothing here reads or writes a store.
 */

/** A finished or canceled run takes no new work: a rollback is refused with the same words as every other command (DramaSopService.live). */
export function assertSopRunLive(run: Pick<DramaSopRun, "status">): void {
  if (["canceled", "completed"].includes(run.status)) throw new PlatformError("TASK_NOT_RUNNABLE", "SOP运行已终止", "保留原记录；必要时创建新运行。", 409);
}

export interface SopInvalidationScope {
  target: DramaSopStage;
  target_index: number;
  current_index: number;
  /** Stages that held work and are dropped: the target through the run's current stage (the target included). */
  redo: DramaSopStage[];
  /** Every stage the rollback resets: the target through the last stage. Stages after the current one only drop from "pending" to "invalidated" (nothing to lose). */
  reset: DramaSopStage[];
  /** Stages before the target: untouched, their seals and human approvals stay. */
  kept: DramaSopStage[];
}

/** What a rollback to `target` touches. Refuses a stage the run has not reached yet (422 VALIDATION_FAILED). */
export function sopInvalidationScope(run: Pick<DramaSopRun, "current_stage">, target: DramaSopStage): SopInvalidationScope {
  const targetIndex = DRAMA_SOP_STAGES.indexOf(target), currentIndex = DRAMA_SOP_STAGES.indexOf(run.current_stage);
  if (targetIndex > currentIndex) throw new PlatformError("VALIDATION_FAILED", "不能重做尚未进入的未来阶段", "选择当前或前置阶段。", 422);
  return {
    target, target_index: targetIndex, current_index: currentIndex,
    redo: DRAMA_SOP_STAGES.slice(targetIndex, currentIndex + 1), reset: DRAMA_SOP_STAGES.slice(targetIndex), kept: DRAMA_SOP_STAGES.slice(0, targetIndex),
  };
}

/** Rolls the run back to `target` (in place): the target and everything after it forget outputs, checks, reviews and seals; the run is ready at the target again. */
export function applyInvalidation(run: DramaSopRun, target: DramaSopStage, reason: string): void {
  const scope = sopInvalidationScope(run, target), index = scope.target_index;
  for (const stage of run.stages.slice(index)) { stage.status = "invalidated"; stage.started = false; stage.parent_seals = []; stage.outputs = []; stage.validation = null;
    stage.review_receipts = []; stage.reviews = []; stage.approved_requirement_ids = []; stage.closure_sha256 = null; stage.seal_sha256 = null; stage.human_exception = null; stage.human_adjudication = null; stage.reason = reason; }
  for (const stage of run.stages.slice(index)) { delete stage.acceptance_basis; delete stage.selection; delete stage.lineage_proof; }
  run.current_stage = target; run.status = "ready";
}
