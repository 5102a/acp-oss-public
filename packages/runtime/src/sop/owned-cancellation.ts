/**
 * Which executions a rollback (or a stop) asks the executor to cancel. execution-bridge.ts cancelOwned acts on it and the wizard's rollback preview lists by it, so the
 * dialog "要取消的进行中任务" and the real rollback read one rule (docs/product-spec.md 11.5).
 *
 * An execution is out of scope when it was admitted at or after the command's cutoff revision (a new rework attempt must never be cancelled by the old command), or when it
 * already ended as validated or failed. `blocked` is in scope: an execution is set to blocked on any error, and its other GraphJobs and cloud tasks can still be running,
 * so cancelOwned cancels it job by job.
 */
export type SopOwnedCancelScope = "after_cutoff" | "settled" | "cancel";
export const SOP_SETTLED_EXECUTION_STATUSES: readonly string[] = ["validated", "failed"];
/** GraphJob states with nothing left to cancel (cancelOwned records such a job as already_terminal). */
export const SOP_TERMINAL_GRAPH_JOB_STATUSES: readonly string[] = ["succeeded", "failed", "canceled"];
/** Cloud task states with nothing left to cancel (cloud-stage-producer.ts cancelOwned selects the others). */
export const SOP_TERMINAL_CLOUD_TASK_STATES: readonly string[] = ["failed", "canceled", "succeeded"];

export function sopOwnedCancelScope(execution: { status: string; expected_revision: number }, cutoffRevision?: number): SopOwnedCancelScope {
  if (cutoffRevision !== undefined && execution.expected_revision >= cutoffRevision) return "after_cutoff";
  return SOP_SETTLED_EXECUTION_STATUSES.includes(execution.status) ? "settled" : "cancel";
}

/**
 * Whether a rollback would have anything running to cancel in an execution that is in scope: an execution that is not blocked is still in progress by definition; a blocked one
 * only when one of its GraphJobs or cloud tasks has not ended (the rollback then cancels exactly those).
 */
export function sopExecutionHasLiveWork(status: string, liveGraphJobs: number, liveCloudTasks: number): boolean {
  return status !== "blocked" || liveGraphJobs > 0 || liveCloudTasks > 0;
}
