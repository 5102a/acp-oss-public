import { z } from "zod";
import { AutopilotSha256, AutopilotTimestamp } from "./common.ts";
import { MV_DIRECTOR_FULL_MAX_SHOTS } from "../video/mv-director.ts";

/**
 * The estimate shown next to the one button 「确认费用并开工」, and the caps that confirmation grants. It is an estimate, never a quote: the video quote of an MV is shown at 确认分镜.
 * `digest` binds the confirmation to what the user saw: if the brief or the rate card changed in between, the Runtime answers 409 AUTOPILOT_ESTIMATE_CHANGED.
 */
export const AUTOPILOT_MODEL_CALLS_MAX = 150;
export const AUTOPILOT_KEYFRAMES_MAX = MV_DIRECTOR_FULL_MAX_SHOTS;
export const AUTOPILOT_COIN_CEILING_MAX = 1_000_000;
export const AutopilotCaps = z.object({
  /** Model calls (director, bible, script, breakdown, rework, asset descriptions) the autopilot may make for this production. */
  model_calls: z.number().int().min(1).max(AUTOPILOT_MODEL_CALLS_MAX),
  /** Key frame submissions an MV may make before 确认分镜; 0 for a drama. */
  keyframes: z.number().int().min(0).max(AUTOPILOT_KEYFRAMES_MAX),
  /** A drama's coin ceiling for the episode; null for an MV (docs/product-spec.md 5.2: an MV only shows its cost, it has no money ceiling). */
  rh_coin_ceiling: z.number().positive().max(AUTOPILOT_COIN_CEILING_MAX).nullable(),
}).strict();
export type AutopilotCaps = z.infer<typeof AutopilotCaps>;

export const AutopilotEstimateItem = z.object({
  id: z.string().min(1).max(60),
  label: z.string().min(1).max(120),
  /** Where this item is confirmed: with the start button, at 确认分镜, or later by a decision of its own. */
  confirmed_at: z.enum(["start", "storyboard", "later"]),
  count: z.number().int().nonnegative(),
  unit: z.enum(["model_call", "image", "coin"]),
  coins_low: z.number().nonnegative().nullable(),
  coins_high: z.number().nonnegative().nullable(),
  /** How the number was reached, e.g. "Krea 2 1080p，国际站费率 × 历史实测耗时 P50–P90". */
  basis: z.string().max(300),
}).strict();
export type AutopilotEstimateItem = z.infer<typeof AutopilotEstimateItem>;

export const AUTOPILOT_ESTIMATE_DISCLAIMER = "估算，不是报价";
export const AutopilotEstimate = z.object({
  schema: z.literal("acp-autopilot-estimate-v1"),
  brief_sha256: AutopilotSha256,
  rate_card_sha256: AutopilotSha256,
  /** sha256(brief_sha256 | rate_card_sha256 | caps | items). */
  digest: AutopilotSha256,
  caps: AutopilotCaps,
  items: z.array(AutopilotEstimateItem).max(20),
  disclaimer: z.literal(AUTOPILOT_ESTIMATE_DISCLAIMER),
  computed_at: AutopilotTimestamp,
}).strict();
export type AutopilotEstimate = z.infer<typeof AutopilotEstimate>;
