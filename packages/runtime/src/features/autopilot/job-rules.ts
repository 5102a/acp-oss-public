import type { AutopilotCapDimension } from "@acp/contract/autopilot";
import type { AutopilotJobRow } from "./types.ts";

/**
 * Rules about job rows that the driver and every kind's planner share (docs/plans/production-autopilot-20261111.md sections 3.4 and 11).
 * A planner counts attempts with these helpers, so that the same failure is counted the same way everywhere.
 */

/**
 * Outcome codes of a job that was held back for money: the model or key frame cap of the grant, or a cloud budget. The job did not run and does not count as an attempt. These are the three
 * limits of the start confirmation (plan section 7.3), the only ones the user's 加预算 can lift. The paid gate's own limits (PAID_CAP_EXCEEDED, IMAGE_WORK_CAP: exit 28 of a spawned `acp`) are
 * not on this list: no raise moves them, so they are never offered a raise button (`paidGateCapWaiting`).
 */
export const MONEY_OUTCOME_CODES: readonly string[] = ["AUTOPILOT_MODEL_CAP_REACHED", "AUTOPILOT_KEYFRAME_CAP_REACHED", "RH_COIN_CEILING_EXCEEDED", "RH_COIN_CEILING_INSUFFICIENT"];
/** Outcome codes of a job that never reached the outside world: it did not run, and does not count as an attempt. */
export const TRANSPORT_OUTCOME_CODES: readonly string[] = ["RUNTIME_UNREACHABLE", "OMP_BUSY", "OMP_ROUTE_UNAVAILABLE", "OMP_DEFERRED", "INTERNAL_ERROR_RETRY"];
/** Outcome codes after which nothing can continue: the production ends as failed(source_gone). */
export const SOURCE_GONE_OUTCOME_CODES: readonly string[] = ["MV_ASPECT_CHANGED", "MV_SOURCE_CHANGED", "MV_PROJECT_GONE"];

export const isMoneyOutcome = (job: Pick<AutopilotJobRow, "outcome">): boolean => Boolean(job.outcome && MONEY_OUTCOME_CODES.includes(job.outcome.code));

/** Jobs that settled (final states) and counted: every final job except a cancellation. A queued or running job has not used its attempt yet. */
export function countedAttempts(jobs: readonly AutopilotJobRow[], jobKey: string, round: number): number {
  return jobs.filter(job => job.job_key === jobKey && job.round === round && ["passed", "passed_with_issues", "failed"].includes(job.state)).length;
}

/** The newest row of a job key in a round (the attempt a planner looks at), or undefined. */
export function latestAttempt(jobs: readonly AutopilotJobRow[], jobKey: string, round?: number): AutopilotJobRow | undefined {
  let found: AutopilotJobRow | undefined;
  for (const job of jobs) if (job.job_key === jobKey && (round === undefined || job.round === round) && (!found || job.round > found.round || (job.round === found.round && job.attempt >= found.attempt))) found = job;
  return found;
}

/** The attempt number the next row of this job key gets in this round. */
export function nextAttemptNumber(jobs: readonly AutopilotJobRow[], jobKey: string, round: number): number {
  return jobs.filter(job => job.job_key === jobKey && job.round === round).reduce((max, job) => Math.max(max, job.attempt), 0) + 1;
}

/** Was the job's last word "held for money"? (queued with a money outcome). */
export const heldForMoney = (job: AutopilotJobRow): boolean => job.state === "queued" && isMoneyOutcome(job);

/** The limit of the start confirmation a money outcome code is about: the model or key frame cap, or the cloud coin ceiling. The paid gate's own limits belong to none of the three. */
export function capDimensionOfCode(code: string | null | undefined): AutopilotCapDimension | null {
  if (code === "AUTOPILOT_MODEL_CAP_REACHED") return "model_calls";
  if (code === "AUTOPILOT_KEYFRAME_CAP_REACHED") return "keyframes";
  return code === "RH_COIN_CEILING_EXCEEDED" || code === "RH_COIN_CEILING_INSUFFICIENT" ? "rh_coins" : null;
}
