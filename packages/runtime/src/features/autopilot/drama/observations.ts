import type { AutopilotJobOutcome } from "@acp/contract/autopilot";
import type { JobObservation } from "../types.ts";

/** Small constructors for what a drama executor returns; the driver writes them onto the job row. */

export const passed = (result: unknown): JobObservation => ({ state: "passed", result, heartbeat: true, not_before_ms: null });

export function passedWithIssues(result: unknown, code: string, message: string, issues: readonly string[]): JobObservation {
  return { state: "passed_with_issues", result, heartbeat: true, not_before_ms: null, outcome: { code, message: message.slice(0, 900), fix: "不用处理：带着这些问题继续，页面会如实显示。", retryable: false, recoverable: true, issues: [...issues] } };
}

export function failed(code: string, message: string, fix: string, result?: unknown, retryable = true): JobObservation {
  const outcome: AutopilotJobOutcome = { code, message: message.slice(0, 900), fix, retryable, recoverable: true, issues: [] };
  return { state: "failed", outcome, not_before_ms: null, ...(result === undefined ? {} : { result }) };
}

/** The job could not do its work for a reason only the platform's owner can fix: the production shows `blocked` and waits for `acp autopilot drive` (plan section 11). */
export function haltedBy(code: string, message: string): JobObservation {
  return { state: "failed", not_before_ms: null, outcome: { code, message: message.slice(0, 900), fix: "平台缺陷，已停下；修好后用 acp autopilot drive <id> 续跑。", retryable: false, recoverable: true, issues: [] },
    production: { state: "blocked", halted: true, reason: message.slice(0, 190), waiting: { kind: "environment", label: message.slice(0, 190), href: null, command: null, estimate: null } } };
}

/** The job did not reach the outside world (OMP busy, route not verifiable): queued again later, never counted as an attempt (plan section 11). */
export function transport(code: string, message: string, nowMs: number, afterMs = 30_000): JobObservation {
  return { state: "queued", transport_failure: true, not_before_ms: nowMs + afterMs, outcome: { code, message: message.slice(0, 900), fix: "不用处理，稍后自动重试。", retryable: true, recoverable: true, issues: [] } };
}

/** Where a recovered job goes next: started again from the state the run and the stores show (every drama executor step is re-entrant). */
export const again = (nowMs: number): JobObservation => ({ state: "queued", not_before_ms: nowMs });

export function errorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && code ? code : "DRAMA_STEP_FAILED";
}
export function errorText(error: unknown): string { return (error instanceof Error ? error.message : String(error)).slice(0, 600); }

/**
 * The job cannot go on until someone outside the autopilot does something (an operator qualifies a cloud route, which is a paid run only the user may authorize): the production shows `blocked`
 * with the message and the command to continue, and `acp autopilot drive <id>` after the fix plans the job again. Unlike `haltedBy` it names no platform defect.
 */
export function needsOperator(code: string, message: string, productionId: string): JobObservation {
  const label = message.slice(0, 190), command = `acp autopilot drive ${productionId}`;
  return { state: "failed", not_before_ms: null, outcome: { code, message: message.slice(0, 900), fix: `处理后用 ${command} 续跑。`, retryable: false, recoverable: true, issues: [] },
    production: { state: "blocked", halted: true, reason: label, waiting: { kind: "environment", label, href: null, command, estimate: null } } };
}
