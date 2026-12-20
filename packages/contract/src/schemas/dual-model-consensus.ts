import { z } from "zod";

/**
 * Dual-model review consensus (user rule 2026-10-18): every audio / video / AV review is done by BOTH models, independently and blind to each
 * other. What both find is common; one-sided or conflicting items get a neutral targeted recheck by BOTH models; an item is final only when both
 * agree, otherwise it stays disputed for a human. The pure logic lives in packages/runtime/src/review/dual-model-consensus.ts.
 */
export const DUAL_MODEL_CONSENSUS_VERSION = "dual-model-consensus-v1" as const;
export const DUAL_REVIEW_MODELS = { gemini: "reviewer-primary", qwen: "reviewer-secondary" } as const;

const key = z.string().min(1).max(200);
export const DUAL_REVIEW_TIERS = ["ok", "minor", "major", "cannot_judge", "not_applicable"] as const;
export const DualReviewTier = z.enum(DUAL_REVIEW_TIERS);
export type DualReviewTier = z.infer<typeof DualReviewTier>;
/** A time window in seconds, start <= end. */
export const DualReviewWindow = z.tuple([z.number().finite(), z.number().finite()]).refine(([start, end]) => start <= end, "window start must not exceed end");
export type DualReviewWindow = z.infer<typeof DualReviewWindow>;

/** One model's finding for one check key. */
export const DualReviewItem = z.object({ key, tier: DualReviewTier, windows: z.array(DualReviewWindow).max(256), evidence: z.string() }).strict();
export type DualReviewItem = z.infer<typeof DualReviewItem>;

export const DUAL_ALIGN_CLASSES = ["common", "non_common", "both_cannot_judge"] as const;
const side = z.enum(["gemini", "qwen"]);
/** Both sides' findings for one key. A key a model did not report is a synthetic cannot_judge item without windows and is listed in `omitted_by`. */
export const DualAlignedItem = z.object({ key, class: z.enum(DUAL_ALIGN_CLASSES), gemini: DualReviewItem, qwen: DualReviewItem, omitted_by: z.array(side).max(2) }).strict();
export type DualAlignedItem = z.infer<typeof DualAlignedItem>;

/** The neutral recheck question sent identically to both models: never carries a tier, evidence, model name or which side raised the item. */
export const DualRecheckQuestion = z.object({ key, question: z.string().min(1) }).strict();
export type DualRecheckQuestion = z.infer<typeof DualRecheckQuestion>;

export const DUAL_RESOLVED_STATUSES = ["common", "consensus", "withdrawn", "disputed"] as const;
/** Why an item stayed 未达成共识: `severity_split` = after the recheck one model says major and the other minor (both see an issue, but whether it
 *  blocks is not agreed; under whole-song-first a minor does not block, so this is never settled as a minor). */
export const DUAL_DISPUTE_REASONS = ["recheck_split", "recheck_unavailable", "cannot_judge", "severity_split"] as const;
const finalTier = z.enum(["ok", "minor", "major", "not_applicable"]);
const sideRecord = z.object({ initial: DualReviewItem, recheck: DualReviewItem.nullable() }).strict();
export const DualResolvedItem = z.object({
  key, status: z.enum(DUAL_RESOLVED_STATUSES), final_tier: finalTier.nullable(), gemini: sideRecord, qwen: sideRecord,
  reason: z.enum(DUAL_DISPUTE_REASONS).optional(),
}).strict().superRefine((item, ctx) => {
  const disputed = item.status === "disputed";
  if (disputed !== (item.final_tier === null)) ctx.addIssue({ code: "custom", message: "final_tier is null exactly for disputed items" });
  if (disputed !== (item.reason !== undefined)) ctx.addIssue({ code: "custom", message: "reason is present exactly for disputed items" });
});
export type DualResolvedItem = z.infer<typeof DualResolvedItem>;

export const DualSummary = z.object({
  final_issues: z.array(DualResolvedItem), withdrawn: z.array(DualResolvedItem), disputed: z.array(DualResolvedItem),
  common_ok_count: z.number().int().nonnegative(), verdict: z.enum(["issues", "clean", "needs_human"]),
}).strict();
export type DualSummary = z.infer<typeof DualSummary>;

export const DualConsensusRecord = z.object({
  version: z.literal(DUAL_MODEL_CONSENSUS_VERSION),
  models: z.object({ gemini: z.literal(DUAL_REVIEW_MODELS.gemini), qwen: z.literal(DUAL_REVIEW_MODELS.qwen) }).strict(),
  questions: z.array(DualRecheckQuestion), resolved: z.array(DualResolvedItem), summary: DualSummary,
}).strict();
export type DualConsensusRecord = z.infer<typeof DualConsensusRecord>;

/**
 * Music listening under the frozen agent protocol `dual_model_consensus_v1` (evaluation/dual-consensus.json): the blind review pair, the optional
 * recheck pair (only when the blind pair has non-common items) and, per evaluated track, the aligned items plus the consensus record.
 * Keys are `<listening label>/<dimension|check|line>/<id>`; the recheck questions never carry a model's tier, evidence or name.
 */
export const MUSIC_DUAL_LISTENING_SCHEMA = "music-dual-listening-consensus-v1" as const;
export const MUSIC_DUAL_LISTENING_PROTOCOL = "dual_model_consensus_v1" as const;
const reviewRef = z.object({ review_id: z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/), reply_sha256: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
export const MusicDualListeningConsensus = z.object({
  schema: z.literal(MUSIC_DUAL_LISTENING_SCHEMA), protocol: z.literal(MUSIC_DUAL_LISTENING_PROTOCOL), manifest_sha256: sha256, rubric_sha256: sha256,
  models: z.object({ gemini: z.literal(DUAL_REVIEW_MODELS.gemini), qwen: z.literal(DUAL_REVIEW_MODELS.qwen) }).strict(),
  reviews: z.object({ gemini: reviewRef, qwen: reviewRef }).strict(),
  rechecks: z.object({ gemini: reviewRef, qwen: reviewRef }).strict().nullable(),
  tracks: z.array(z.object({ track_id: z.string().min(1).max(100), label: z.string().min(1).max(100), duration_sec: z.number().finite().positive(),
    aligned: z.array(DualAlignedItem), record: DualConsensusRecord }).strict()).min(1).max(2),
}).strict();
export type MusicDualListeningConsensus = z.infer<typeof MusicDualListeningConsensus>;
