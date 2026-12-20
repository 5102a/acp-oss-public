import type { PipelineJob, PipelineJobState } from './ci.ts';

/** Display-only entry: shared UI must not initialize runtime validation schemas. */
export const PIPELINE_JOB_STATE_LABELS = Object.freeze({
  queued: "排队", running: "进行中", passed: "通过", failed: "失败", skipped: "跳过", waiting_user: "等你", blocked: "受阻", canceled: "已取消",
} as const satisfies Record<PipelineJobState, string>);

/**
 * The user can act on the stage now: it waits for the user, or one of its jobs waits on the user's own page button. A failed job blocks the stage
 * (pipelineStageStateFromJobs), but a user step that does not depend on that failure stays the user's to do while the agent fixes the rest.
 */
export function pipelineStageAwaitsUser(stage: { state: string; jobs?: readonly Pick<PipelineJob, "state" | "action">[] | null }): boolean {
  return stage.state === "waiting_user" || (stage.jobs ?? []).some(job => job.state === "waiting_user" && job.action?.kind === "user_button");
}

/** What the user can do on such a stage: its own detail while the stage waits for the user, else the details of the jobs waiting on the user's button. */
export function pipelineStageUserSteps(stage: { state: string; detail: string; jobs?: readonly Pick<PipelineJob, "state" | "action" | "detail">[] | null }): string {
  if (stage.state === "waiting_user") return stage.detail;
  return (stage.jobs ?? []).filter(job => job.state === "waiting_user" && job.action?.kind === "user_button").map(job => job.detail).filter(Boolean).join("；");
}
export type { PipelineJob, PipelineJobCounts, PipelineJobEvidence, PipelineJobState } from './ci.ts';
