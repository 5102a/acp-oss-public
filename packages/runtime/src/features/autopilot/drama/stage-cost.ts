import type { SopCloudPlan } from "@acp/contract";
import { chargeOf, currentRateEpoch } from "../../../execution/runninghub-rates.ts";

/**
 * The upper estimate of a cloud stage's frozen plan, in RH coins (review2 finding 2). The ledger admits a task while what is spent is below the ceiling and holds no reserve, so a stage whose
 * tasks run one after the other can stop at its k-th task; the stage is then rolled back and, after the raise, every task is paid for again. A cloud stage therefore compares this estimate with
 * what the budget has left before it submits anything, and asks for the raise first.
 *
 * The seconds are upper values of the run time per task, read from the saved receipts (`acp health rh-usage --days 0`, 2026-11-12): image workflows ran 29-155 s at the default tier,
 * audio ~90-100 s at plus, H3 video segments 187-1167 s (default and plus). The tier is the dearer one each kind ran on. It is an estimate, never a quote: what the ledger counts is what
 * RunningHub charged.
 */
export const STAGE_COST_SECONDS = { image: 120, audio: 150, video: 1200 } as const;
const TIER = { image: "default", audio: "plus", video: "plus" } as const;

type Kind = keyof typeof STAGE_COST_SECONDS;
const kindOf = (task: SopCloudPlan["tasks"][number]): Kind => {
  const mimes = task.expected_outputs.map(output => output.mime);
  if (mimes.some(mime => mime.startsWith("video/"))) return "video";
  if (mimes.length && mimes.every(mime => mime.startsWith("audio/"))) return "audio";
  return "image";
};

/** RH coins one task of the plan may cost at most, at the current rate card. */
export function taskCoinHigh(task: SopCloudPlan["tasks"][number]): number {
  const kind = kindOf(task), rates = currentRateEpoch().coins_per_second, rate = rates[TIER[kind]] ?? rates.default ?? 1;
  return chargeOf(rate, STAGE_COST_SECONDS[kind]);
}

/** RH coins the whole plan may cost at most (the tasks it submits; retained outputs are not in `tasks`). */
export function planCoinHigh(plan: SopCloudPlan): number {
  return plan.tasks.reduce((sum, task) => sum + taskCoinHigh(task), 0);
}
