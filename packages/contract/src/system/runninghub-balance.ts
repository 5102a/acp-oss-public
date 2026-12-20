import { z } from "zod";

/**
 * GET /runninghub/balance (docs/product-spec.md 5.2): the RunningHub account balance of each site, for the pill at the top of every home page.
 * International and cn are two separate accounts (two keys, two sites), so they are two rows; the international one comes first (docs/product-spec.md 4.4).
 * The Runtime reads each site at most once a minute and keeps the last good reading: a site it cannot reach shows that reading marked `stale`, never a 0.
 * `remain_coins` is null whenever the Runtime does not know (not configured, never read): a client must show "余额暂不可用", not 0. No currency is assumed.
 */
export const RUNNINGHUB_BALANCE_SCHEMA = "acp-runninghub-balance-v1" as const;
export const RunningHubBalanceRegion = z.enum(["international", "cn"]);
export type RunningHubBalanceRegion = z.infer<typeof RunningHubBalanceRegion>;
export const RunningHubBalanceSite = z.object({
  region: RunningHubBalanceRegion,
  site: z.enum(["runninghub.ai", "runninghub.cn"]),
  /** The Runtime has a key for this site. False = nothing was asked (the other fields are empty). */
  configured: z.boolean(),
  /** The reading was fetched successfully (a stale one is `ok: false` with the old numbers still shown). */
  ok: z.boolean(),
  remain_coins: z.number().nullable(),
  /** Passed through as RunningHub wrote it; no currency symbol is added and none is assumed. */
  remain_money: z.string().nullable(),
  /**
   * The points (积分, ¥0.01 each) the membership pays in after the RH coins left on the account (docs/product-spec.md 5.4); null when the site does not report any.
   * cn since 2026-11, and the international site reports them too. A negative value is a real reading: the account owes points (overdrawn), so it is shown as it is
   * (the same holds for a negative `remain_coins`), never rejected — rejecting one site's reading used to blank the balance of both sites.
   */
  remain_points: z.number().nullable().default(null),
  running_tasks: z.number().int().nonnegative().nullable(),
  /** The numbers are the last good reading because the latest attempt failed. */
  stale: z.boolean(),
  /** When the numbers shown were read from RunningHub; null when there are none. */
  fetched_at: z.string().datetime().nullable(),
  /** Chinese, without any key or URL; null when the latest attempt succeeded or nothing was asked. */
  error: z.string().nullable(),
}).strict();
export type RunningHubBalanceSite = z.infer<typeof RunningHubBalanceSite>;
export const RunningHubBalance = z.object({
  schema: z.literal(RUNNINGHUB_BALANCE_SCHEMA),
  observed_at: z.string().datetime(),
  sites: z.array(RunningHubBalanceSite),
}).strict();
export type RunningHubBalance = z.infer<typeof RunningHubBalance>;
