import { z } from "zod";
import { styleSelections, StyleBatchPreset } from './style-presets.ts';

/**
 * Singer library (docs/product-spec.md 3.2). A singer is a Subject (kind person) with the `singer` role and a character card (人物规范卡). New singers: the agent
 * generates candidate portraits (paid image generation) and the user picks one on the page (the human-only 「确认歌手形象」); the picked image becomes the card's
 * front portrait. Each song is matched to one singer and every sing shot of its MV uses that singer's references. Singers and subjects are soft-deleted and can be restored.
 */
const id = z.string().trim().min(1).max(200);
const text = (max: number) => z.string().trim().min(1).max(max);
const timestamp = z.string().datetime({ offset: true });

export const SINGER_ROLE = "singer" as const;
export const SubjectRole = z.enum([SINGER_ROLE]);
export type SubjectRole = z.infer<typeof SubjectRole>;
/** Candidate portraits are 3:4 where the image workspace allows it, else the closest allowed frame (9:16 / 16:9 / 1:1 are the allowed ones; 9:16 is the closest portrait). */
export const SINGER_CANDIDATE_ASPECT = "9:16" as const;
export const SINGER_CANDIDATE_MIN = 1;
/** Numeric representation bound, not a product batch limit. */
export const SINGER_CANDIDATE_MAX = Number.MAX_SAFE_INTEGER;
export const SINGER_CANDIDATE_SIZES = {
  '9:16': { width: 1080, height: 1920 }, '16:9': { width: 1920, height: 1080 }, '1:1': { width: 1440, height: 1440 },
} as const;

export const SingerVoice = z.object({
  timbre: text(200), range: text(200), style_tags: z.array(text(40)).min(1).max(12),
}).strict();
export type SingerVoice = z.infer<typeof SingerVoice>;

export const CreateSingerInput = z.object({
  name: text(100), description: z.string().trim().max(1000).default(""), voice: SingerVoice,
  /** What the singer should look like (used to prompt the candidate portraits). */
  appearance_brief: text(1000),
}).strict();
export type CreateSingerInput = z.infer<typeof CreateSingerInput>;

export const CandidateTag = z.object({ dimension: text(40), value: text(120) }).strict();
export type CandidateTag = z.infer<typeof CandidateTag>;
const preferenceFeatures = z.array(CandidateTag).max(18).refine(features => new Set(features.map(item => JSON.stringify([item.dimension, item.value]))).size === features.length, '特征点不可重复');
export const CandidatePreferenceInput = z.object({
  set_id: id, material_ids: z.array(id).min(1).max(8).refine(ids => new Set(ids).size === ids.length, '所选图片不可重复'),
}).strict();
export const CandidatePreferenceResult = z.object({
  set_id: id, images: z.array(z.object({ material_id: id, sha256: z.string().regex(/^[a-f0-9]{64}$/) }).strict()).min(1).max(8),
  message: text(600),
  features: z.array(z.object({
    dimension: text(40), value: text(120), reason: text(240),
    evidence_material_ids: z.array(id).min(1).max(8).refine(ids => new Set(ids).size === ids.length, '图片依据不可重复'),
  }).strict()).min(1).max(18).refine(features => new Set(features.map(item => JSON.stringify([item.dimension, item.value]))).size === features.length, '特征点不可重复'),
}).strict();
export type CandidatePreferenceInput = z.infer<typeof CandidatePreferenceInput>;
export type CandidatePreferenceResult = z.infer<typeof CandidatePreferenceResult>;
export const CandidateStylePlan = z.object({ candidates: z.array(z.object({
  direction: text(60), prompt: text(1800),
}).strict()).min(1).max(12) }).strict();
const candidateTags = z.array(CandidateTag).max(6).refine(tags => new Set(tags.map(tag => tag.dimension)).size === tags.length, '特征维度不可重复');
export const SingerCandidate = z.object({ material_id: id, sha256: z.string().regex(/^[a-f0-9]{64}$/), label: text(80), tags: candidateTags.optional() }).strict();
export type SingerCandidate = z.infer<typeof SingerCandidate>;
export const RegisterSingerCandidatesInput = z.object({
  aspect: z.enum(["9:16", "16:9", "1:1"]), prompt_note: z.string().trim().max(2000).default(""),
  candidates: z.array(z.object({ material_id: id, label: text(80), tags: candidateTags.optional() }).strict()).min(SINGER_CANDIDATE_MIN),
}).strict().refine(value => new Set(value.candidates.map(candidate => candidate.material_id)).size === value.candidates.length, "候选图不可重复");
export type RegisterSingerCandidatesInput = z.infer<typeof RegisterSingerCandidatesInput>;
export const SingerCandidateSet = z.object({
  set_id: id, subject_id: id, aspect: z.enum(["9:16", "16:9", "1:1"]), prompt_note: z.string(), candidates: z.array(SingerCandidate), created_at: timestamp,
}).strict();
export type SingerCandidateSet = z.infer<typeof SingerCandidateSet>;

/** The user's pick on the page (human-only). The set and the picked candidate are the ones the user saw. */
export const CreateSingerImageConfirmationInput = z.object({ set_id: id, candidate_material_id: id }).strict();
export type CreateSingerImageConfirmationInput = z.infer<typeof CreateSingerImageConfirmationInput>;
export const SINGER_IMAGE_ACTOR = Object.freeze({ kind: "human", surface: "singer_library_page", identity: "user-web-singer-library" } as const);
export const SingerImageConfirmation = z.object({
  confirmation_id: id, subject_id: id, set_id: id, candidate_material_id: id, candidate_sha256: z.string().regex(/^[a-f0-9]{64}$/),
  actor: z.object({ kind: z.literal("human"), surface: z.literal("singer_library_page"), identity: z.literal("user-web-singer-library") }).strict(), created_at: timestamp,
}).strict();
export type SingerImageConfirmation = z.infer<typeof SingerImageConfirmation>;

/** The character card: everything needed to draw the singer again the same way. Complete = a three-view image or 3+ reference images, plus every text field. */
export const SingerCardInput = z.object({
  three_view_material_id: id.nullable().default(null), reference_material_ids: z.array(id).max(12).default([]),
  outfit_hair: text(1000), age_temperament: text(1000), voice: SingerVoice.optional(),
  main_colors: z.array(text(40)).min(1).max(8), reusable_prompt: text(4000),
}).strict().superRefine((value, ctx) => {
  if (value.three_view_material_id === null && value.reference_material_ids.length < 3)
    ctx.addIssue({ code: "custom", path: ["reference_material_ids"], message: "人物规范卡要有三视图，或至少 3 张参考图" });
  if (new Set(value.reference_material_ids).size !== value.reference_material_ids.length) ctx.addIssue({ code: "custom", path: ["reference_material_ids"], message: "参考图不可重复" });
});
export type SingerCardInput = z.infer<typeof SingerCardInput>;
export const SINGER_REFERENCE_ROLES = ["front", "three_view", "reference"] as const;
/** One reference image of the card with its bytes' SHA-256, so a plan can pin the singer's identity without downloading anything. */
export const SingerReference = z.object({ material_id: id, sha256: z.string().regex(/^[a-f0-9]{64}$/), role: z.enum(SINGER_REFERENCE_ROLES) }).strict();
export type SingerReference = z.infer<typeof SingerReference>;
export const SingerCard = z.object({
  subject_id: id, version: z.number().int().positive(), front_portrait_material_id: id, front_portrait_sha256: z.string().regex(/^[a-f0-9]{64}$/),
  three_view_material_id: id.nullable(), reference_material_ids: z.array(id), outfit_hair: z.string(), age_temperament: z.string(), voice: SingerVoice.optional(),
  main_colors: z.array(z.string()), reusable_prompt: z.string(),
  /** Front portrait first, then the three-view, then the references. */
  references: z.array(SingerReference).min(1), created_at: timestamp,
}).strict();
export type SingerCard = z.infer<typeof SingerCard>;

export const SingerState = z.enum(["draft", "awaiting_pick", "picked", "ready"]);
export type SingerState = z.infer<typeof SingerState>;
export const SingerVariation = z.object({ dimension: text(40), values: z.array(text(120)).min(1).max(6) }).strict()
  .refine(value => new Set(value.values).size === value.values.length, '差异选项不可重复');
export type SingerVariation = z.infer<typeof SingerVariation>;
/** A text model resolves overlapping free-form traits before deterministic image combination. */
export const SingerCandidatePromptRecipe = z.object({
  fixed: text(1000), framing: text(240),
  dimensions: z.array(z.object({ dimension: text(40), options: z.array(z.object({ source: text(120), prompt: text(240) }).strict()).min(1).max(6) }).strict()).min(1).max(6),
}).strict();
export type SingerCandidatePromptRecipe = z.infer<typeof SingerCandidatePromptRecipe>;
const variations = z.array(SingerVariation).max(6).refine(value => new Set(value.map(item => item.dimension)).size === value.length, '差异维度不可重复');
export const SingerAppearanceGuideInput = z.object({
  appearance_brief: CreateSingerInput.shape.appearance_brief,
  action: z.enum(['next', 'finish']),
  history: z.array(z.object({ question: text(500), answer: text(1500) }).strict()).max(12),
}).strict();
export type SingerAppearanceGuideInput = z.infer<typeof SingerAppearanceGuideInput>;
export const SingerAppearanceGuide = z.object({
  message: text(500), draft: CreateSingerInput.shape.appearance_brief,
  questions: z.array(z.object({ question: text(160), options: z.array(text(100)).min(2).max(6) }).strict()).max(3),
  variation_dimensions: variations,
}).strict();
export type SingerAppearanceGuide = z.infer<typeof SingerAppearanceGuide>;
export const GenerateSingerCandidatesInput = z.object({
  preference_features: preferenceFeatures.optional(),
  guidance_note: z.string().trim().max(1000).optional(),
  creative_mode: z.literal('style').optional(),
  reference_selection: CandidatePreferenceInput.optional(),
  output_purpose: z.enum(['user', 'debug']).optional(),
  appearance_brief: CreateSingerInput.shape.appearance_brief,
  aspect: z.enum(['9:16', '16:9', '1:1']), idempotency_key: text(160),
  copies_per_prompt: z.number().int().min(1).max(12).optional(),
  count: z.number().int().min(SINGER_CANDIDATE_MIN).max(SINGER_CANDIDATE_MAX).default(4),
  /** Omitted keeps the original multi-style casting; [] preserves the guided shared style. */
  variations: variations.optional(),
  /** 真人质感 (person only, docs/product-spec.md): every candidate is a real-person photograph with visible skin texture and subtle individual marks (mole, freckles, fine lines); omitted/false keeps the restrained default. */
  realism: z.boolean().optional(),
  /** 风格预设 (docs/plans/style-preset-library-20261108.md): stacked presets for this batch, each acting on its own dimension; `realism: true` is an alias for the 真人质感 preset. No default value, so old requests keep their idempotency digest. */
  style_presets: styleSelections.optional(),
}).strict();
export const SingerCandidateGeneration = z.object({
  copies_per_prompt: z.number().int().min(1).max(12).optional(),
  realism: z.boolean().optional(),
  /** The presets a new batch froze (name and dimension as read back); old batches and batches without presets do not carry the field. */
  style_presets: z.array(StyleBatchPreset).max(8).optional(),
  /** 真人质感 post-pass (skin detail edit of every finished candidate): completed = finished either way, enhanced = succeeded; a failed pass keeps the original image. */
  enhancement: z.object({ completed: z.number().int().min(0).max(SINGER_CANDIDATE_MAX), enhanced: z.number().int().min(0).max(SINGER_CANDIDATE_MAX), total: z.number().int().min(SINGER_CANDIDATE_MIN).max(SINGER_CANDIDATE_MAX) }).strict().optional(),
  preference_features: preferenceFeatures.optional(),
  guidance_note: z.string().max(1000).optional(),
  creative_mode: z.literal('style').optional(),
  reference_selection: CandidatePreferenceInput.optional(),
  output_purpose: z.enum(['user', 'debug']).optional(),
  generation_id: id, status: z.enum(['preparing', 'running', 'succeeded', 'failed']),
  completed: z.number().int().min(0).max(SINGER_CANDIDATE_MAX), total: z.number().int().min(SINGER_CANDIDATE_MIN).max(SINGER_CANDIDATE_MAX),
  appearance_brief: z.string(), aspect: z.enum(['9:16', '16:9', '1:1']),
  variations: variations.optional(),
  candidate_tags: z.array(z.object({ material_id: id, tags: candidateTags }).strict()).optional(),
  error: z.string().nullable(), created_at: timestamp,
}).strict().refine(value => value.completed <= value.total, { message: '完成数量不能超过本批数量', path: ['completed'] });
export type SingerCandidateGeneration = z.infer<typeof SingerCandidateGeneration>;
export const SingerView = z.object({
  subject_id: id, name: z.string(), description: z.string(), roles: z.array(SubjectRole), state: SingerState,
  voice: SingerVoice.optional(), appearance_brief: z.string(), cover_material_id: z.string().nullable(),
  picked_material_id:z.string().nullable().optional(), candidate_set: SingerCandidateSet.nullable(), image_confirmation: SingerImageConfirmation.nullable(), card: SingerCard.nullable(),
  generation: SingerCandidateGeneration.nullable().optional(),
  /** What is still missing before the singer can be matched to a song (empty when ready). */
  missing: z.array(z.string()), deleted_at: timestamp.nullable(), created_at: timestamp, updated_at: timestamp,
}).strict();
export type SingerView = z.infer<typeof SingerView>;
export const SingerListResponse = z.object({ singers: z.array(SingerView) }).strict();
export type SingerListResponse = z.infer<typeof SingerListResponse>;

/** The reference images (sha256) a sing shot may use for this singer: front portrait, three-view and references. */
export function singerReferenceMaterialIds(card: Pick<SingerCard, "front_portrait_material_id" | "three_view_material_id" | "reference_material_ids">): string[] {
  return [card.front_portrait_material_id, ...(card.three_view_material_id ? [card.three_view_material_id] : []), ...card.reference_material_ids];
}
