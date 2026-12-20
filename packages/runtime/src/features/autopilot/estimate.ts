import { createHash } from "node:crypto";
import {
  AUTOPILOT_ESTIMATE_DISCLAIMER, AutopilotBrief, type AutopilotCaps, type AutopilotEstimate, type AutopilotEstimateItem,
} from "@acp/contract/autopilot";
import { snapshotHash } from "../../execution/json-snapshot.ts";
import { DRAMA_GRID_SEGMENT_COUNT, RUNNINGHUB_RATE_EPOCHS, type DramaGridSeconds, type RunningHubRateEpoch } from "@acp/contract";
import { chargeOf, currentRateEpoch } from "../../execution/runninghub-rates.ts";
import { STAGE_COST_SECONDS } from "./drama/stage-cost.ts";
import type { AutopilotProductionRow, AutopilotStore } from "./types.ts";

/**
 * The estimate next to the one button 「确认费用并开工」 (docs/plans/production-autopilot-20261111.md sections 5 and 7). It is an estimate, never a quote: an MV's video quote is given at 确认分镜.
 * The digest binds the confirmation to what the user saw: the brief, the rate card and the caps and items. `computed_at` is not part of it, so the same inputs always give the same digest.
 */
export const MV_CAPS: AutopilotCaps = { model_calls: 40, keyframes: 12, rh_coin_ceiling: null };
export const DRAMA_MODEL_CALLS = 60;
/** What one key frame costs is rate x seconds; the seconds are an assumption until the saved receipts of Krea 2 1080p say otherwise (plan section 16 R9). */
export const KEYFRAME_SECONDS_LOW = 15;
export const KEYFRAME_SECONDS_HIGH = 60;

const sha = (text: string): string => createHash("sha256").update(text).digest("hex");

const digestOfEpoch = (epoch: RunningHubRateEpoch): string => sha(JSON.stringify({ id: epoch.id, effective_from: epoch.effective_from, coins_per_second: epoch.coins_per_second, rounding: epoch.rounding }));

/** sha256 of the current RunningHub rate card (the newest epoch): when RunningHub changes its prices the digest changes, and a confirmation shown before that is refused. */
export function rateCardSha256(): string { return digestOfEpoch(currentRateEpoch()); }

/**
 * The rate-card epochs whose numbers were fitted against saved provider receipts (contract runninghub-usage.ts: the epoch's `source` says so). A start confirmation that was made on one of
 * these gives the SOP consent it stands in for `provider_rate_verified` (plan section 7.3, point 4); a new epoch is added here by whoever has fitted it, not by landing in the contract.
 */
export const VERIFIED_RATE_EPOCH_IDS: readonly string[] = ["rh-rates-20261103"];
/** Was the rate card with this digest a verified one? */
export function isVerifiedRateCard(digest: string): boolean {
  return RUNNINGHUB_RATE_EPOCHS.some(epoch => VERIFIED_RATE_EPOCH_IDS.includes(epoch.id) && digestOfEpoch(epoch) === digest);
}

/** The brief as the Runtime stores it: parsed (defaults applied) and hashed by its canonical form. */
export function briefSha256(brief: AutopilotBrief): string { return snapshotHash(AutopilotBrief.parse(brief)); }

/** The caps the start confirmation grants for this brief. */
export function defaultCaps(brief: AutopilotBrief): AutopilotCaps {
  return brief.kind === "mv" ? { ...MV_CAPS } : { model_calls: DRAMA_MODEL_CALLS, keyframes: 0, rh_coin_ceiling: brief.budget_coins };
}

function itemsOf(brief: AutopilotBrief, caps: AutopilotCaps): AutopilotEstimateItem[] {
  const rate = currentRateEpoch().coins_per_second.default ?? null;
  const items: AutopilotEstimateItem[] = [{
    id: "model_calls", label: brief.kind === "mv" ? "模型调用（导演分镜、返修）" : "模型调用（剧本、分镜、角色设定）", confirmed_at: "start", count: caps.model_calls, unit: "model_call",
    coins_low: null, coins_high: null, basis: "走本机 OMP 已授权的路由，不另外计 RH 币；次数是上限，用不完不扣。",
  }];
  if (brief.kind === "mv") {
    items.push({
      id: "keyframes", label: brief.flow_version === "script_first" ? "人物、场景与分镜图（确认分镜前生成）" : "关键帧图片（确认分镜前生成）", confirmed_at: "start", count: caps.keyframes, unit: "image",
      coins_low: rate === null ? null : caps.keyframes * chargeOf(rate, KEYFRAME_SECONDS_LOW), coins_high: rate === null ? null : caps.keyframes * chargeOf(rate, KEYFRAME_SECONDS_HIGH),
      basis: brief.flow_version === "script_first" ? `人物、场景及分镜图共用此张数上限；按标准档费率 ${rate ?? "?"} 币/秒 × 假定每张 ${KEYFRAME_SECONDS_LOW}–${KEYFRAME_SECONDS_HIGH} 秒估算，实际取决于工作流。每镜仅用一张图。` : `Krea 2 1080p 预览，标准档费率 ${rate ?? "?"} 币/秒 × 假定每张 ${KEYFRAME_SECONDS_LOW}–${KEYFRAME_SECONDS_HIGH} 秒；这是提交次数上限，短版通常 5–8 镜，每镜 1 张。`,
    }, {
      id: "video", label: "样片与成片视频生成", confirmed_at: "storyboard", count: 0, unit: "coin", coins_low: null, coins_high: null,
      basis: "视频生成的报价在你确认分镜时单独给出，不包含在这次确认里。",
    });
  } else {
    items.push({
      id: "episode_budget", label: "本集 RunningHub 预算上限", confirmed_at: "start", count: caps.rh_coin_ceiling ?? 0, unit: "coin", coins_low: null, coins_high: caps.rh_coin_ceiling ?? null,
      basis: "角色图、故事板图和镜头视频的云端费用合计不会超过这个上限；不够时会停下来等你加预算。",
    }, dramaCostReference(brief.episode_seconds));
  }
  return items;
}

/** What one A1 attempt makes at most in v1 (2 characters with their states, the scenes, 2 voices); the storyboard and the shots make one image and one video per segment. */
const A1_IMAGES = 4, A1_VOICES = 2;
/** Typical run seconds per task (the medians of the saved receipts, `acp health rh-usage`, 2026-11-12); the high end is the stage-cost upper values the stages check before they submit. */
const TYPICAL_SECONDS = { image: 40, audio: 90, video: 350 } as const;

/**
 * The cost of one episode as the saved receipts say, so that the budget the user enters is a sensible one (review2 finding 2: a ceiling far below it stops the shots step for a raise). Not
 * a quote and not confirmed: the confirmed limit is the episode budget above.
 */
function dramaCostReference(seconds: DramaGridSeconds): AutopilotEstimateItem {
  const segments = DRAMA_GRID_SEGMENT_COUNT[seconds], rates = currentRateEpoch().coins_per_second, standard = rates.default ?? 0, plus = rates.plus ?? standard;
  const images = A1_IMAGES + segments;
  const low = images * chargeOf(standard, TYPICAL_SECONDS.image) + A1_VOICES * chargeOf(plus, TYPICAL_SECONDS.audio) + segments * chargeOf(standard, TYPICAL_SECONDS.video);
  const high = images * chargeOf(standard, STAGE_COST_SECONDS.image) + A1_VOICES * chargeOf(plus, STAGE_COST_SECONDS.audio) + segments * chargeOf(plus, STAGE_COST_SECONDS.video);
  return {
    id: "episode_cost_reference", label: `参考：一集 ${seconds} 秒按历史回执的云端费用`, confirmed_at: "later", count: 0, unit: "coin", coins_low: low, coins_high: high,
    basis: `${images} 张图、${A1_VOICES} 条音色、${segments} 段镜头视频；按当期费率 × 历史回执耗时（典型到上限）。镜头视频占大头。不是报价，也不在这次确认里；预算低于它时，镜头视频前会停下等你加预算。`,
  };
}

export interface EstimateOptions {
  scope?: "excerpt" | "full";
  /** A raise: the new total caps; the estimate shows them. Omitted = the caps of the start confirmation. */
  caps?: AutopilotCaps;
  /** A retry_round: the round and the step it retries, so that the second round of the same step has its own digest. */
  retry?: { round: number; step: string };
  now?: () => Date;
}

/** Pure given the brief, the caps and the rate card. */
export function computeEstimate(rawBrief: AutopilotBrief, options: EstimateOptions = {}): AutopilotEstimate {
  const brief = AutopilotBrief.parse(rawBrief);
  const caps = options.caps ?? defaultCaps(brief), items = itemsOf(brief, caps), brief_sha256 = briefSha256(brief), rate_card_sha256 = rateCardSha256();
  const base = sha(JSON.stringify({ brief_sha256, rate_card_sha256, caps, items, ...(options.scope ? { scope: options.scope } : {}) }));
  const digest = options.retry ? sha(JSON.stringify({ base, retry_round: options.retry.round, step: options.retry.step })) : base;
  return { schema: "acp-autopilot-estimate-v1", brief_sha256, rate_card_sha256, digest, caps, items, disclaimer: AUTOPILOT_ESTIMATE_DISCLAIMER, computed_at: (options.now?.() ?? new Date()).toISOString() };
}

export function productionEstimate(production: AutopilotProductionRow, store: Pick<AutopilotStore, "mvPreparation"> | undefined, options: EstimateOptions = {}): AutopilotEstimate {
  const brief = production.brief;
  const scope = brief.kind === "mv" && brief.flow_version === "script_first" ? store?.mvPreparation?.(production.production_id)?.scope : null;
  return computeEstimate(brief, { ...options, ...(scope ? { scope } : {}) });
}

/** The caps may only go up: a raise that lowers any limit, or turns a number into "none", is refused. */
export function capsOnlyGrow(current: AutopilotCaps, next: AutopilotCaps): boolean {
  const ceiling = (value: number | null) => (value === null ? Infinity : value);
  return next.model_calls >= current.model_calls && next.keyframes >= current.keyframes && ceiling(next.rh_coin_ceiling) >= ceiling(current.rh_coin_ceiling)
    && (current.rh_coin_ceiling === null) === (next.rh_coin_ceiling === null);
}
