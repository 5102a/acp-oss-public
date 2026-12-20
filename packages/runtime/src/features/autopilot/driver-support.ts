import {
  AUTOPILOT_COIN_CEILING_MAX, AUTOPILOT_IDLE_PRODUCTION_STATES, AUTOPILOT_KEYFRAMES_MAX, AUTOPILOT_MODEL_CALLS_MAX, type AutopilotCapDimension, type AutopilotCaps, type AutopilotWaiting,
} from "@acp/contract/autopilot";
import { productionEstimate } from "./estimate.ts";
import type { AutopilotJobRow, AutopilotProductionRow, AutopilotStateDetail, AutopilotStore, JobObservation } from "./types.ts";

/** Small pure pieces of the driver: the waiting cards it writes itself, and how it fills the estimate a card needs. */
export const isIdle = (state: AutopilotProductionRow["state"]): boolean => AUTOPILOT_IDLE_PRODUCTION_STATES.includes(state);
export const iso = (ms: number): string => new Date(ms).toISOString();

export const reconcileWaiting = (jobs: readonly AutopilotJobRow[]): AutopilotWaiting => {
  const labels = jobs.map(job => job.label).slice(0, 3).join("、");
  return { kind: "reconcile", label: `结果未知，已冻结，不会重提（${labels}）；正在只读对账`, href: null, command: null, estimate: null };
};
export const environmentWaiting = (label: string, command: string | null = null): AutopilotWaiting => ({ kind: "environment", label, href: null, command, estimate: null });
/** `cap` names the limit that ran out: the raise lifts only that one. A card without it lifts every limit that can still go up. */
export const raiseBudgetWaiting = (label: string, cap: AutopilotCapDimension | null = null): AutopilotWaiting =>
  ({ kind: "raise_budget", label, href: null, command: null, estimate: null, ...(cap ? { cap } : {}) });

/**
 * The card of the paid gate's own limit (exit 28 of a spawned `acp`: PAID_CAP_EXCEEDED, the per-work image cap): it is not one of the three limits of the start confirmation, so a raise would change
 * nothing and no 加预算 is offered. The card says whose limit it is and where to read it (`acp paid caps`); what is left is ending the production, or lifting the limit where it is kept and
 * continuing with `acp autopilot drive`.
 */
export const paidGateCapWaiting = (message: string, productionId: string): AutopilotWaiting =>
  environmentWaiting(`付费闸门自己的上限已到${message ? `：${message}` : ""}。这不是开工时确认的预算，加预算没有用；acp paid caps 看上限。不放开就结束这次制作；放开后 acp autopilot drive ${productionId} 续跑`.slice(0, 190), "acp paid caps");

/** One limit raised by one step (model calls +20, key frames +6, the coin ceiling x1.5), never past the system maximum; a limit the production does not have (0 key frames, no coin ceiling) stays as it is. */
function raiseDimension(caps: AutopilotCaps, dimension: AutopilotCapDimension, minCeiling: number | null = null): AutopilotCaps {
  switch (dimension) {
    case "model_calls": return { ...caps, model_calls: Math.min(AUTOPILOT_MODEL_CALLS_MAX, caps.model_calls + 20) };
    case "keyframes": return caps.keyframes === 0 ? caps : { ...caps, keyframes: Math.min(AUTOPILOT_KEYFRAMES_MAX, caps.keyframes + 6) };
    case "rh_coins": return caps.rh_coin_ceiling === null ? caps
      : { ...caps, rh_coin_ceiling: Math.min(AUTOPILOT_COIN_CEILING_MAX, Math.max(Math.ceil(caps.rh_coin_ceiling * 1.5), Math.ceil(minCeiling ?? 0))) };
  }
}
export const sameCaps = (a: AutopilotCaps, b: AutopilotCaps): boolean => a.model_calls === b.model_calls && a.keyframes === b.keyframes && a.rh_coin_ceiling === b.rh_coin_ceiling;

/**
 * What the card of a money stop suggests as the new totals (the user's click sends them back and the Runtime checks them against the digest): only the limit that ran out goes up. Without
 * a named limit every limit that can still rise does. The result equals `caps` when there is nothing to raise.
 */
export function suggestedCaps(caps: AutopilotCaps, dimension: AutopilotCapDimension | null = null, minCeiling: number | null = null): AutopilotCaps {
  return dimension ? raiseDimension(caps, dimension, minCeiling) : (["model_calls", "keyframes", "rh_coins"] as const).reduce((next, d) => raiseDimension(next, d, minCeiling), caps);
}

/**
 * The card that replaces a raise_budget card when the limit that ran out cannot go higher (it is at the system maximum, or the production has none): a raise would send back the totals already
 * in force, so nothing is offered to raise; the card says so and asks the user to end the production.
 */
export function capLimitWaiting(caps: AutopilotCaps, dimension: AutopilotCapDimension | null): AutopilotWaiting {
  const what = dimension === "model_calls" ? `模型调用已到系统上限 ${AUTOPILOT_MODEL_CALLS_MAX} 次`
    : dimension === "keyframes" ? (caps.keyframes === 0 ? "这个制作没有首帧图片的额度可加" : `首帧图片已到系统上限 ${AUTOPILOT_KEYFRAMES_MAX} 张`)
      : dimension === "rh_coins" ? (caps.rh_coin_ceiling === null ? "这个制作没有云端预算可加" : `云端预算已到系统上限 ${AUTOPILOT_COIN_CEILING_MAX / 10_000} 万币`)
        : "能加的额度都已到系统上限";
  return { kind: "environment", label: `${what}，不能再加预算。请结束这次制作。`, href: null, command: null, estimate: null, ...(dimension ? { cap: dimension } : {}) };
}

/**
 * The estimate a card carries (confirm_start, raise_budget, retry_round): the planner leaves it null and the driver fills it, so that the digest the page sends back is always one the Runtime
 * can recompute. A raise shows the suggested totals; a retry_round has its own digest per round and step. A raise that would change nothing becomes the capLimitWaiting card.
 * `minCeiling`: the coin ceiling the step that stopped needs (a cloud stage that checked its upper estimate against what is left): the suggestion is at least that, so one click is enough.
 */
export function withEstimate(production: AutopilotProductionRow, waiting: AutopilotWaiting, caps: AutopilotCaps | null, step: string | null, minCeiling: number | null = null, store?: Pick<AutopilotStore, "mvPreparation">): AutopilotWaiting {
  if (waiting.estimate) return waiting;
  if (waiting.kind === "raise_budget" && caps) {
    const raised = suggestedCaps(caps, waiting.cap ?? null, minCeiling);
    return sameCaps(raised, caps) ? capLimitWaiting(caps, waiting.cap ?? null) : { ...waiting, estimate: productionEstimate(production, store, { caps: raised }) };
  }
  if (waiting.kind === "retry_round") return { ...waiting, estimate: productionEstimate(production, store, { ...(caps ? { caps } : {}), retry: { round: production.round, step: step ?? "unknown" } }) };
  if (waiting.kind === "confirm_start") return { ...waiting, estimate: productionEstimate(production, store) };
  return waiting;
}

/** The step a retry_round card is about: the step of the newest job row. */
export const stepOfLastJob = (jobs: readonly AutopilotJobRow[]): string | null => jobs.at(-1)?.step ?? null;

export function sameDetail(a: AutopilotStateDetail, b: AutopilotStateDetail): boolean {
  const previousTime = a.waiting?.estimate?.computed_at, waiting = b.waiting, estimate = waiting?.estimate;
  // A regenerated timestamp does not change the estimate shown for confirmation.
  if (previousTime && waiting && estimate?.computed_at && previousTime !== estimate.computed_at)
    b = { ...b, waiting: { ...waiting, estimate: { ...estimate, computed_at: previousTime } } };
  return JSON.stringify(a) === JSON.stringify(b);
}

/** A job the executor threw on: nobody knows whether the effect happened, so it is unknown (never rerun), exactly like a lost process. */
export function observationOfThrown(error: unknown): JobObservation {
  const message = error instanceof Error ? error.message : String(error);
  return { state: "unknown", outcome: { code: "EXECUTOR_THREW", message: `执行器抛出异常，结果未知：${message}`.slice(0, 900), fix: "只读对账后再继续；对账前不会重提。", retryable: false, recoverable: true, issues: [] } };
}
