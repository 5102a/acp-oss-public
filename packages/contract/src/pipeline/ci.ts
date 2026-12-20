import { z } from "zod";

/**
 * CI-style pipeline view shared by every SOP or long gated flow (docs/design-system/pipeline-ci.md): a stage expands into the atomic jobs it
 * actually ran or will run — passes included — each with its own state, whether a failure can be retried or resumed from receipts, and the next
 * action. The stage state is derived from its jobs (pipelineStageStateFromJobs) so the node and its job list can never disagree.
 */
const id = z.string().trim().min(1).max(160);
const sha = z.string().regex(/^[a-f0-9]{64}$/);
const timestamp = z.string().datetime();

export const PipelineJobState = z.enum(["queued", "running", "passed", "failed", "skipped", "waiting_user", "blocked", "canceled"]);
export type PipelineJobState = z.infer<typeof PipelineJobState>;
export { PIPELINE_JOB_STATE_LABELS, pipelineStageAwaitsUser, pipelineStageUserSteps } from './view.ts';
export const PipelineJobOwner = z.enum(["user", "agent", "system"]);
export type PipelineJobOwner = z.infer<typeof PipelineJobOwner>;

/** user_button: only the user, on the page; agent_command: what the agent runs (command is copyable); retry: rerun as-is; resume: continue from receipts without paying again; open: look at something. */
export const PipelineJobAction = z.object({
  kind: z.enum(["user_button", "agent_command", "retry", "resume", "open"]),
  label: z.string().min(1).max(80),
  command: z.string().min(1).max(2000).optional(),
  where: z.string().min(1).max(200).optional(),
}).strict().superRefine((value, ctx) => {
  if ((value.kind === "agent_command" || value.kind === "resume") && !value.command) ctx.addIssue({ code: "custom", path: ["command"], message: `${value.kind} 必须给出命令` });
});
export type PipelineJobAction = z.infer<typeof PipelineJobAction>;
export const PipelineJobEvidence = z.object({ material_id: id, sha256: sha, label: z.string().min(1).max(200) }).strict();
export type PipelineJobEvidence = z.infer<typeof PipelineJobEvidence>;
export const PipelineJobAttempt = z.object({ n: z.number().int().nonnegative(), max: z.number().int().positive().nullable() }).strict()
  .refine(value => value.max === null || value.n <= value.max, "attempt.n 不能超过 max");
export const PIPELINE_JOB_LOG_MAX = 4000;

export const PipelineJob = z.object({
  /** Stable within its stage, e.g. "loudness" or "preflight.cover_spec". */
  id: z.string().regex(/^[a-z0-9][a-z0-9_.:-]{0,119}$/),
  label: z.string().min(1).max(60),
  state: PipelineJobState,
  /** One sentence: the measured value when passed, the reason when failed or skipped, what it waits for when queued. */
  detail: z.string().max(1000),
  owner: PipelineJobOwner,
  started_at: timestamp.nullable().default(null),
  finished_at: timestamp.nullable().default(null),
  attempt: PipelineJobAttempt.nullable().default(null),
  /** A failure can be rerun as-is (network, transient cloud failure). */
  retryable: z.boolean().default(false),
  /** A failure can continue from existing receipts without paying again. */
  recoverable: z.boolean().default(false),
  action: PipelineJobAction.nullable().default(null),
  evidence: z.array(PipelineJobEvidence).max(16).default([]),
  log: z.string().max(PIPELINE_JOB_LOG_MAX).optional(),
}).strict().superRefine((job, ctx) => {
  if (job.state === "waiting_user" && job.owner !== "user") ctx.addIssue({ code: "custom", path: ["owner"], message: "waiting_user 的任务负责人必须是 user" });
  if (job.action?.kind === "user_button" && job.owner !== "user") ctx.addIssue({ code: "custom", path: ["action"], message: "只有 user 的任务才有页面按钮" });
  if ((job.state === "failed" || job.state === "skipped") && !job.detail.trim()) ctx.addIssue({ code: "custom", path: ["detail"], message: `${job.state} 必须写原因` });
  if (job.started_at && job.finished_at && job.finished_at < job.started_at) ctx.addIssue({ code: "custom", path: ["finished_at"], message: "结束时间早于开始时间" });
});
export type PipelineJob = z.infer<typeof PipelineJob>;
export type PipelineJobInput = z.input<typeof PipelineJob>;

export const PipelineJobCounts = z.object({
  passed: z.number().int().nonnegative(), failed: z.number().int().nonnegative(), running: z.number().int().nonnegative(),
  waiting_user: z.number().int().nonnegative(), skipped: z.number().int().nonnegative(), total: z.number().int().nonnegative(),
}).strict();
export type PipelineJobCounts = z.infer<typeof PipelineJobCounts>;

/** failed and blocked count as failed; queued, running count as running; canceled counts only in total. */
export function pipelineJobCounts(jobs: readonly Pick<PipelineJob, "state">[]): PipelineJobCounts {
  const counts = { passed: 0, failed: 0, running: 0, waiting_user: 0, skipped: 0, total: jobs.length };
  for (const job of jobs) {
    if (job.state === "passed") counts.passed += 1;
    else if (job.state === "failed" || job.state === "blocked") counts.failed += 1;
    else if (job.state === "running" || job.state === "queued") counts.running += 1;
    else if (job.state === "waiting_user") counts.waiting_user += 1;
    else if (job.state === "skipped") counts.skipped += 1;
  }
  return counts;
}

/**
 * The stage state its jobs imply: any failed/blocked → blocked; else any waiting_user → waiting_user; else any running → running; else any queued →
 * pending (the stage waits for its next job to start); all passed/skipped/canceled → done (all skipped/canceled → skipped).
 * null for a stage with no jobs (the caller keeps its own state).
 */
export type PipelineDerivedStageState = "done" | "running" | "waiting_user" | "blocked" | "pending" | "skipped";
export function pipelineStageStateFromJobs(jobs: readonly Pick<PipelineJob, "state">[]): PipelineDerivedStageState | null {
  if (!jobs.length) return null;
  const has = (...states: PipelineJobState[]) => jobs.some(job => states.includes(job.state));
  if (has("failed", "blocked")) return "blocked";
  if (has("waiting_user")) return "waiting_user";
  if (has("running")) return "running";
  if (has("queued")) return "pending";
  if (jobs.every(job => job.state === "skipped" || job.state === "canceled")) return "skipped";
  return "done";
}

/** Stage fields every CI-style flow adds: the job list and its counts (counts must match the jobs). */
export const PipelineStageJobs = z.object({ jobs: z.array(PipelineJob).max(80), counts: PipelineJobCounts }).strict().superRefine((value, ctx) => {
  const expected = pipelineJobCounts(value.jobs);
  for (const key of Object.keys(expected) as (keyof PipelineJobCounts)[])
    if (value.counts[key] !== expected[key]) ctx.addIssue({ code: "custom", path: ["counts", key], message: `counts.${key} 应为 ${expected[key]}` });
  const ids = new Set<string>();
  value.jobs.forEach((job, index) => { if (ids.has(job.id)) ctx.addIssue({ code: "custom", path: ["jobs", index, "id"], message: `任务 ${job.id} 重复` }); ids.add(job.id); });
});
export type PipelineStageJobs = z.infer<typeof PipelineStageJobs>;

/** Builds the validated job list + counts for a stage; throws when a builder produced an invalid job (a programming error, not user input). */
export function pipelineStageJobs(jobs: readonly PipelineJobInput[]): PipelineStageJobs {
  // Keep empty rows for nested Zod errors instead of throwing in the counter.
  return PipelineStageJobs.parse({ jobs, counts: pipelineJobCounts(jobs.filter(Boolean)) });
}

/** A stage's own state must agree with its jobs when it has any (the superRefine helper every flow's stage schema calls). */
export function pipelineStageJobsIssue(state: string, jobs: readonly Pick<PipelineJob, "state">[] | undefined): string | null {
  if (!jobs?.length) return null;
  const derived = pipelineStageStateFromJobs(jobs);
  return derived === null || derived === state ? null : `阶段状态 ${state} 与任务推导的 ${derived} 不一致`;
}

/** Cuts a failure log to the contract's limit, keeping the tail (where the error usually is). */
export function pipelineJobLog(text: string): string {
  return text.length <= PIPELINE_JOB_LOG_MAX ? text : `…${text.slice(text.length - PIPELINE_JOB_LOG_MAX + 1)}`;
}
