import type { AutopilotCapDimension, AutopilotWaiting } from "@acp/contract/autopilot";
import type { AutopilotJobRow, JobIntent } from "../types.ts";
import { fitWaiting } from "../waiting-limits.ts";

/** Small pure pieces the drama planner and its cast step share (no facts, no decisions). */

/** After this long a step that used all its attempts gets one more try: the environment may have been fixed (the "drive after the fix" path of plan section 11). */
export const DRAMA_RETRY_COOLDOWN_MS = 10 * 60_000;

/** The contract's limit of a card label (`AutopilotWaiting.label`): a longer one is a response the Runtime itself refuses to send. */
export { WAITING_LABEL_MAX } from "../waiting-limits.ts";
/** A waiting card, fitted to the contract's limits. `extra.cap` names the limit of a raise_budget card (the one that ran out: the raise lifts only that), `extra.href` a page link. */
export const waiting = (kind: AutopilotWaiting["kind"], label: string, extra: { cap?: AutopilotCapDimension; href?: string } = {}): AutopilotWaiting =>
  fitWaiting({ kind, label, href: extra.href ?? null, command: null, estimate: null, ...(extra.cap ? { cap: extra.cap } : {}) });
export const finishedMs = (job: AutopilotJobRow | undefined): number => (job?.finished_at ? Date.parse(job.finished_at) : 0);
/** The reason a job failed, shortened so that a card with it and the words around it stays inside the label limit. */
export const lastMessage = (job: AutopilotJobRow | undefined): string => {
  const message = job?.outcome?.message || "没有留下原因";
  return message.length > 110 ? `${message.slice(0, 109)}…` : message;
};

export interface Spec { step: string; key: string; label: string; capability: JobIntent["capability"]; payload: Record<string, unknown>; max?: number; showAttempt?: boolean }
export const intent = (spec: Spec, attempt: number, max: number): JobIntent => ({ step: spec.step, job_key: spec.key, label: spec.showAttempt || attempt > 1 ? `${spec.label}（第 ${attempt}/${max} 次）` : spec.label,
  capability: spec.capability, owner: "system", max_attempts: max, payload: spec.payload });

/** How many rows at the end of the list failed one after the other. */
export function trailingFailures(rows: readonly AutopilotJobRow[]): number {
  let n = 0;
  for (let i = rows.length - 1; i >= 0 && rows[i]!.state === "failed"; i--) n++;
  return n;
}
