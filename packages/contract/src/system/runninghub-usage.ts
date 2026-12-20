import { z } from "zod";

/**
 * RunningHub billing as ACP reads it (docs/product-spec.md 5.4). A cloud task is charged `ceil(rate × run seconds)` RH coins, at the per-second rate of the GPU tier it ran on;
 * the rate changes when RunningHub changes its prices, so the card is a list of epochs. Every number in an epoch was fitted against the saved provider receipts
 * (`output_files[].consumeCoins` against `taskCostTime`) and matches every receipt of its period; `GET /runninghub/usage` re-checks the newest receipts against the current
 * epoch and says `drift` when they no longer match, so a new price change shows up the first day instead of as wrong estimates.
 *
 * - 2026-11-03 (Beijing time) RunningHub raised the rates on both sites: Lite 0.02 → 0.13 (scheduled by RunningHub itself for light graphs), 24G default 0.2 → 0.73,
 *   48G plus 0.4 → 0.97 coins per second; 84G ultra is 1.94.
 */
export const RunningHubTier = z.enum(["lite", "default", "plus", "ultra"]);
export type RunningHubTier = z.infer<typeof RunningHubTier>;
export const RUNNINGHUB_TIER_VRAM_GB: Readonly<Record<RunningHubTier, number | null>> = { lite: null, default: 24, plus: 48, ultra: 84 };
export const RUNNINGHUB_TIER_LABEL: Readonly<Record<RunningHubTier, string>> = { lite: "Lite（平台自动调度）", default: "标准 24G（default）", plus: "Plus 48G（plus）", ultra: "Ultra（ultra）" };

export interface RunningHubRateEpoch {
  id: string;
  /** First instant (UTC) the epoch applies to, by the task's completion time; null for the oldest epoch. */
  effective_from: string | null;
  /** Coins per second; null when no receipt of the tier in this epoch was seen (unknown, never guessed). */
  coins_per_second: Readonly<Record<RunningHubTier, number | null>>;
  /** How the amount is rounded: every receipt is ceil(rate × taskCostTime). */
  rounding: "ceil";
  source: string;
}

export const RUNNINGHUB_RATE_EPOCHS: readonly RunningHubRateEpoch[] = [
  { id: "rh-rates-2026-10", effective_from: null, coins_per_second: { lite: 0.02, default: 0.2, plus: 0.4, ultra: null }, rounding: "ceil",
    source: "官网标准 0.2 / Plus 0.4 RH币每秒；ACP 回执拟合：2026-10 的 260 条任务 253 条吻合" },
  { id: "rh-rates-20261103", effective_from: "2026-11-02T16:00:00.000Z", coins_per_second: { lite: 0.13, default: 0.73, plus: 0.97, ultra: 1.94 }, rounding: "ceil",
    source: "国际站会员页（2026-11-07 读取）：Lite 0.13 / Standard 24G 0.73 / Plus 48G 0.97 / Ultra 84G 1.94 RH币每秒；ACP 回执拟合：调价后两站 46 条任务全部吻合 ceil(费率×运行秒数)" },
];

/**
 * The cn site moved its memberships from RH coins to points (积分, ¥0.01 each: 入门版 ¥35 = 3,500 积分) around the same price change; RH coins already on the account
 * are still spent first. The points per second of a member key are not published (the shared enterprise key is ¥1 / ¥6 / ¥8 / ¥16 per hour for Lite / 24G / 48G / 84G)
 * and no receipt has shown a points amount yet, so a cn task that ran but was charged 0 RH coins is counted as "charged in points or cash, amount unknown", never as 0.
 */
export const RUNNINGHUB_CN_POINTS_NOTE = "国内站会员已改为积分（1 积分 = ¥0.01）：先扣账户里剩余的 RH 币，用完后扣积分；会员 Key 每秒扣多少积分官网没有写、回执里也还没有出现，扣积分的任务按“金额未知”统计，不按 0 计";

export const RUNNINGHUB_USAGE_SCHEMA = "acp-runninghub-usage-v1" as const;
export const RunningHubUsageSite = z.enum(["international", "cn"]);
export const RunningHubUsagePurpose = z.enum(["image", "video", "music", "other"]);
export type RunningHubUsagePurpose = z.infer<typeof RunningHubUsagePurpose>;
const coins = z.number().nonnegative();
const UsageCell = z.object({ tasks: z.number().int().nonnegative(), run_seconds: z.number().nonnegative(), coins,
  /** Tasks that ran but were charged no RH coins (cn points or wallet cash; the amount is not on the receipt). Their cost is not in `coins`. */
  tasks_charged_elsewhere: z.number().int().nonnegative(),
  /** What the same tasks would cost at today's rates (null when a tier's current rate is unknown). */
  coins_at_current_rates: coins.nullable() }).strict();

export const RunningHubUsage = z.object({
  schema: z.literal(RUNNINGHUB_USAGE_SCHEMA),
  observed_at: z.string().datetime(),
  /** Tasks completed within the last `window_days` days are counted; null = every saved receipt. */
  window_days: z.number().int().positive().nullable(),
  project_id: z.string().optional(),
  coverage: z.object({ successful_tasks: z.number().int().nonnegative(), cost_receipts: z.number().int().nonnegative(), missing_cost_receipts: z.number().int().nonnegative() }).strict().optional(),
  rate_card: z.object({
    current: z.object({ id: z.string(), effective_from: z.string().nullable(), coins_per_second: z.partialRecord(RunningHubTier, z.number().nullable()), rounding: z.literal("ceil"), source: z.string() }).strict(),
    previous: z.array(z.object({ id: z.string(), effective_from: z.string().nullable(), coins_per_second: z.partialRecord(RunningHubTier, z.number().nullable()), rounding: z.literal("ceil"), source: z.string() }).strict()),
  }).strict(),
  /** The newest receipts (up to 50 per tier) against the current epoch: `drift` = RunningHub probably changed its prices again (estimates are off until the card is updated). */
  rate_check: z.object({
    status: z.enum(["matches", "drift", "no_recent"]),
    rows: z.array(z.object({ tier: RunningHubTier, card_rate: z.number().nullable(), observed_rate: z.number().nullable(), tasks: z.number().int().nonnegative(), matching: z.number().int().nonnegative() }).strict()),
    note: z.string(),
  }).strict(),
  totals: z.array(UsageCell.extend({ site: RunningHubUsageSite }).strict()),
  by_tier: z.array(UsageCell.extend({ site: RunningHubUsageSite, tier: RunningHubTier }).strict()),
  by_purpose: z.array(UsageCell.extend({ purpose: RunningHubUsagePurpose, label: z.string() }).strict()),
  by_epoch: z.array(UsageCell.extend({ epoch_id: z.string() }).strict()),
  /** The tiers by price per second today (cheapest first) - the cost side of the choice only; which tier a workload uses also depends on its speed (`workloads`). */
  tiers: z.array(z.object({ priority: z.number().int().positive(), tier: RunningHubTier, label: z.string(), vram_gb: z.number().nullable(), coins_per_second: z.number().nullable(),
    coins_per_hour: z.number().nullable(), relative_to_default: z.number().nullable(), previous_coins_per_second: z.number().nullable(), note: z.string() }).strict()),
  /**
   * Per workload (workflow and site) with history: its tiers in priority order. Efficiency first: a tier counts only if it has succeeded on the workload, and only tiers
   * within `efficiency_tolerance` of the fastest median run time count as equally efficient; among those the cheapest at today's rates comes first.
   */
  efficiency_tolerance: z.number().positive(),
  workloads: z.array(z.object({
    workflow_id: z.string(), site: RunningHubUsageSite, purpose: RunningHubUsagePurpose, tasks: z.number().int().nonnegative(), last_used_at: z.string().nullable(),
    recommended_tier: RunningHubTier.nullable(),
    tiers: z.array(z.object({ priority: z.number().int().positive(), tier: RunningHubTier, tasks: z.number().int().positive(), median_seconds: z.number().nonnegative(),
      coins_per_task_now: z.number().nullable(), efficient: z.boolean(), verdict: z.string() }).strict()),
    note: z.string(),
  }).strict()),
  notes: z.array(z.string()),
}).strict();
export type RunningHubUsage = z.infer<typeof RunningHubUsage>;
/** `days`: the window (default 30); 0 = every saved receipt. */
export const RunningHubUsageQuery = z.object({ days: z.coerce.number().int().min(0).max(3650).optional(), project_id: z.string().trim().min(1).max(300).optional() }).strict();
export type RunningHubUsageQuery = z.infer<typeof RunningHubUsageQuery>;
