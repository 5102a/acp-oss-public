import { z } from 'zod';

const id = z.string().trim().min(1).max(160), sha = z.string().regex(/^[a-f0-9]{64}$/);
export const EnhancePromptInput = z.object({
  idempotency_key: id, point: z.enum(['image.workspace', 'image.mv_frame', 'video.workspace', 'video.mv', 'music.style']), binding_id: id,
  prompt: z.string().trim().min(1).max(30000),
  aspect: z.enum(['9:16', '16:9', '1:1']).optional(),
  source_material_id: id.optional(), mask_material_id: id.optional(), replacement_material_ids: z.array(id).max(3).default([]),
  reference_video_material_id: id.optional(),
  duration_seconds: z.number().positive().max(600).optional(),
  prompt_format: z.enum(['standard', 'natural_language']).optional(),
}).strict();
export type EnhancePromptInput = z.input<typeof EnhancePromptInput>;
export const PromptEnhancement = z.object({
  enhancement_id: id, project_id: id, point: z.string().min(1), binding_id: id, model: z.string().min(1),
  original_prompt: z.string().min(1), prompt: z.string().min(1), original_sha256: sha, enhanced_sha256: sha,
  target_sha256: sha, rules_sha256: sha, rule_version: z.literal('model-prompt-v1'),
  text_model: z.string().nullable(), provider_usage: z.record(z.string(), z.unknown()).nullable(),
  actual_cost: z.number().nonnegative().nullable(), cache_hit: z.boolean(), model_calls: z.union([z.literal(0), z.literal(1)]), reused_from: id.nullable(), created_at: z.string().datetime(),
}).strict();
export type PromptEnhancement = z.infer<typeof PromptEnhancement>;
export const PromptEnhancementRecord = z.object({
  enhancement_id: id, project_id: id, state: z.enum(['running', 'succeeded', 'failed']),
  request: z.record(z.string(), z.unknown()), response: z.record(z.string(), z.unknown()).nullable(), result: PromptEnhancement.nullable(),
  error: z.object({ code: z.string(), message: z.string(), fix: z.string(), status: z.number() }).strict().nullable(), created_at: z.string().datetime(),
}).strict();
export type PromptEnhancementRecord = z.infer<typeof PromptEnhancementRecord>;
