import { RUNNINGHUB_RATE_EPOCHS, type RunningHubRateEpoch, type RunningHubTier } from "@acp/contract";

/**
 * The RunningHub rate card applied to saved provider receipts (docs/product-spec.md 5.4). Pure: no database, no network.
 * A receipt says what the task cost (`output_files[].consumeCoins`) and how long it ran (`taskCostTime`, seconds); the tier it asked for is `instance_type`
 * (absent = default). RunningHub runs some light graphs on Lite by itself: a task charged far below its tier's rate is counted as Lite.
 */
export const currentRateEpoch = (): RunningHubRateEpoch => RUNNINGHUB_RATE_EPOCHS[RUNNINGHUB_RATE_EPOCHS.length - 1]!;

/** The epoch a task completed in (the newest one when the time is unknown). */
export function rateEpochAt(at: string | null | undefined): RunningHubRateEpoch {
  const time = at ? Date.parse(at) : NaN;
  if (!Number.isFinite(time)) return currentRateEpoch();
  let found = RUNNINGHUB_RATE_EPOCHS[0]!;
  for (const epoch of RUNNINGHUB_RATE_EPOCHS) if (epoch.effective_from === null || Date.parse(epoch.effective_from) <= time) found = epoch;
  return found;
}

/** ceil(rate × seconds), robust to binary float noise (0.73 × 100 must be 73, not 74). */
export const chargeOf = (rate: number, seconds: number): number => Math.ceil(Math.round(rate * seconds * 1e6) / 1e6);

const amount = (value: unknown): number | null => {
  if (typeof value !== "number" && (typeof value !== "string" || !value.trim())) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
};

export interface ReceiptFacts {
  coins: number;
  /** Run seconds RunningHub billed (null when the receipt does not say). */
  seconds: number | null;
  /** The tier the task was asked to run on. */
  requested_tier: RunningHubTier;
  /** The tier it was charged as (Lite when RunningHub scheduled it there itself). */
  tier: RunningHubTier;
  site: "international" | "cn" | null;
  workflow_id: string | null;
  completed_at: string | null;
  epoch: RunningHubRateEpoch;
  /** It ran (billed seconds) but no RH coins were charged: paid in cn points or wallet cash, amount not on the receipt. `coins` (0) is then not its cost. */
  charged_elsewhere: boolean;
}

/** The billing facts of one saved receipt; null when it carries no readable, consistent amount. */
export function receiptFacts(receipt: unknown, fallbackCompletedAt: string | null = null): ReceiptFacts | null {
  if (!receipt || typeof receipt !== "object") return null;
  const r = receipt as Record<string, any>, files: any[] = Array.isArray(r.output_files) ? r.output_files : [];
  const amounts = files.map(file => {
    const direct = amount(file?.consumeCoins);
    if (direct !== null) return direct;
    return file?.settleMode === "POINT" && amount(file?.chargedPoint) !== null ? 0 : null;
  });
  if (!amounts.length || amounts.some(value => value === null || value !== amounts[0])) return null;
  const coins = amounts[0]!, seconds = amount(files[0]?.taskCostTime);
  const requested: RunningHubTier = r.instance_type === "plus" || r.instance_type === "ultra" || r.instance_type === "default" ? r.instance_type : "default";
  const completed = typeof r.completed_at === "string" ? r.completed_at : fallbackCompletedAt, epoch = rateEpochAt(completed);
  const rate = epoch.coins_per_second[requested];
  // Far below the tier's rate: RunningHub ran it on Lite (0.02/s in 2026-10) by itself.
  const tier: RunningHubTier = seconds && rate && coins < rate * seconds * 0.5 ? "lite" : requested;
  const region = r.runninghub_site?.region;
  return { coins, seconds: seconds && seconds > 0 ? seconds : null, requested_tier: requested, tier: coins === 0 ? requested : tier, site: region === "cn" || region === "international" ? region : null,
    workflow_id: typeof r.runninghub_workflow_id === "string" ? r.runninghub_workflow_id : null, completed_at: completed, epoch, charged_elsewhere: coins === 0 && !!seconds && seconds > 0 };
}

/** What the task would cost at today's rates; null when its run time or the tier's current rate is unknown. */
export function coinsAtCurrentRates(facts: Pick<ReceiptFacts, "seconds" | "tier">): number | null {
  const rate = currentRateEpoch().coins_per_second[facts.tier];
  return rate !== null && facts.seconds !== null ? chargeOf(rate, facts.seconds) : null;
}

/** The amount an estimate uses: today's price when it can be worked out, else what was charged (the caller says which). */
export function estimateCoins(facts: ReceiptFacts): { coins: number; repriced: boolean } {
  const now = coinsAtCurrentRates(facts);
  // A task paid in points/cash still tells what it would cost in RH coins: its run time at today's rate.
  if (facts.charged_elsewhere && now !== null) return { coins: now, repriced: true };
  return now === null || facts.epoch.id === currentRateEpoch().id ? { coins: facts.coins, repriced: false } : { coins: now, repriced: true };
}

/** The receipt matches its epoch's card: ceil(rate × seconds), allowing 1 coin for the second RunningHub rounds the run time to. */
export function matchesCard(facts: ReceiptFacts): boolean | null {
  const rate = facts.epoch.coins_per_second[facts.tier];
  if (rate === null || facts.seconds === null || facts.charged_elsewhere) return null;
  return Math.abs(chargeOf(rate, facts.seconds) - facts.coins) <= Math.max(1, Math.ceil(rate));
}
