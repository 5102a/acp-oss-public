import { z } from 'zod';
import { AssetCategory } from './library.ts';
import { GenerateSingerCandidatesInput, SingerAppearanceGuide, SingerAppearanceGuideInput, SingerCandidateGeneration, SingerCandidateSet, SingerVoice } from './singers.ts';

// Shared wire formats keep existing singer clients and persisted batches compatible.
export const GenerateAssetCandidatesInput = GenerateSingerCandidatesInput;
export const AssetAppearanceGuideInput = SingerAppearanceGuideInput;
export const AssetAppearanceGuide = SingerAppearanceGuide;
export const AssetCandidateGeneration = SingerCandidateGeneration;
export const ASSET_GENERATION_CONFIG = {
  person: { label: '人物', subject: 'one original fictional adult person', framing: 'complete head and body, readable face', dimensions: '脸型与五官、发型、服装、配饰', hint: '年龄、外貌、气质与用途；不确定的地方可交给 AI 提供方向。' },
  animal: { label: '动物', subject: 'one animal subject matching the requested species', framing: 'complete animal visible, readable markings and anatomy', dimensions: '品种、毛色与纹理、体型、耳尾形态、配饰', hint: '物种、体型、毛色、特征与用途。' },
  object: { label: '物品', subject: 'one object matching the requested purpose', framing: 'entire object visible, readable silhouette and material details', dimensions: '轮廓、结构、材质、配色、表面细节', hint: '用途、轮廓、结构、材质与配色。' },
  scene: { label: '场景', subject: 'one coherent environment matching the requested setting', framing: 'wide readable composition, complete spatial layout', dimensions: '空间布局、建筑形态、材质、光线、季节', hint: '地点、空间布局、时代、光线与用途。' },
  general: { label: '通用', subject: 'the requested visual asset', framing: 'complete requested subject visible, clear readable composition', dimensions: '形态、材质、配色、画风、构图', hint: '描述主体内容、视觉风格与用途。' },
} as const;
/**
 * 生成音色 (person only, user 2026-11-09): the Runtime designs the voice (timbre, range, style tags) from the name, description and appearance brief with the text model.
 * A field given here is kept exactly; the missing ones are inferred. Send either this or a complete `voice`, not both.
 */
export const VoiceDesignHint = z.object({
  timbre: z.string().trim().max(200).optional(), range: z.string().trim().max(200).optional(), style_tags: z.array(z.string().trim().min(1).max(40)).max(12).optional(),
}).strict();
export type VoiceDesignHint = z.infer<typeof VoiceDesignHint>;
export const CreateAssetGenerationInput = z.object({
  category: z.preprocess(value => value === 'singer' ? 'person' : value, AssetCategory), name: z.string().trim().min(1).max(100), description: z.string().trim().max(1000).default(''),
  appearance_brief: GenerateAssetCandidatesInput.shape.appearance_brief, voice: SingerVoice.optional(), generate_voice: VoiceDesignHint.optional(),
  /** debug: a hidden working profile (no asset item, no person entry); every batch on it is debug. */
  output_purpose: z.enum(['user', 'debug']).optional(),
  /** Same key + same content returns the same asset_id; same key + other content is refused (IDEMPOTENCY_CONFLICT). */
  idempotency_key: z.string().trim().min(1).max(200).optional(),
}).strict();
export const AssetGenerationView = z.object({
  asset_id: z.string().min(1), category: AssetCategory, name: z.string(), description: z.string(), appearance_brief: z.string(),
  candidate_set: SingerCandidateSet.nullable(), generation: AssetCandidateGeneration.nullable(), picked_material_id: z.string().nullable(),
  current_material_id:z.string().nullable().optional(), voice: SingerVoice.optional(), output_purpose: z.enum(['user', 'debug']).optional(),
}).strict();
export type AssetGenerationView = z.infer<typeof AssetGenerationView>;

/**
 * 音色试听 (user 2026-11-09): a short clip of a person's designed voice, made on RunningHub with Qwen3-TTS VoiceDesign (the voice described in words, no reference
 * audio). Paid by actual run time; each start is one cloud task with a new seed, read back from its graph job.
 */
export const VoiceAuditionState = z.enum(['submitted', 'running', 'succeeded', 'failed', 'unknown']);
export type VoiceAuditionState = z.infer<typeof VoiceAuditionState>;
export const VoiceAudition = z.object({
  audition_id: z.string().min(1), asset_id: z.string().min(1), state: VoiceAuditionState, audio_material_id: z.string().nullable(),
  voice: SingerVoice, instruct: z.string(), script: z.string(), seed: z.number().int().nonnegative(),
  error: z.string().nullable(), project_id: z.string().nullable(), job_id: z.string().nullable(), created_at: z.string(), updated_at: z.string(),
}).strict();
export type VoiceAudition = z.infer<typeof VoiceAudition>;
export const VoiceAuditionView = z.object({
  asset_id: z.string().min(1), available: z.boolean(), reason: z.string().nullable(), model_label: z.string(),
  /** Median coins of this workflow's past runs on its site; null before the first run (billed by actual run time). */
  estimate_coins: z.number().nonnegative().nullable(), estimate_samples: z.number().int().nonnegative(),
  auditions: z.array(VoiceAudition),
}).strict();
export type VoiceAuditionView = z.infer<typeof VoiceAuditionView>;
export const StartVoiceAuditionInput = z.object({ idempotency_key: z.string().trim().min(1).max(200) }).strict();
export type StartVoiceAuditionInput = z.infer<typeof StartVoiceAuditionInput>;

export const AssetImageVersions = z.object({
 asset_id:z.string().min(1),subject_version:z.number().int().positive(),current_material_id:z.string().nullable(),
 versions:z.array(z.object({material_id:z.string().min(1),sha256:z.string().regex(/^[a-f0-9]{64}$/),kind:z.enum(['original','enhanced','upscale','regenerated']),available:z.boolean(),created_at:z.string()}).strict()),
}).strict();
export type AssetImageVersions=z.infer<typeof AssetImageVersions>;
export const SelectAssetImageVersionInput=z.object({material_id:z.string().min(1),expected_subject_version:z.number().int().positive()}).strict();
export type SelectAssetImageVersionInput=z.infer<typeof SelectAssetImageVersionInput>;
