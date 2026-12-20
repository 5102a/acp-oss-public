import { z } from 'zod';
import { PromptEnhancement } from './prompt-enhancement.ts';
import { PromptMediaType } from './prompt-generator.ts';

export const PROMPT_REVERSE_ANALYSIS_MODEL = 'reviewer-primary' as const;
export const PROMPT_REVERSE_REPORTED_MODELS = [PROMPT_REVERSE_ANALYSIS_MODEL] as const;
export const PROMPT_REVERSE_MAX_BYTES = 80 * 1024 * 1024;
export const PROMPT_REVERSE_MIMES = ['image/png', 'image/jpeg', 'image/webp', 'video/mp4', 'audio/wav', 'audio/x-wav', 'audio/mpeg', 'audio/flac'] as const;
export const ReversePromptModelId = z.enum(['krea-2', 'qwen-image-2.1', 'minimax-h3', 'yue2']);
export const PromptReverseCatalog = z.object({
  analysis_model: z.literal(PROMPT_REVERSE_ANALYSIS_MODEL),
  models: z.array(z.object({ id: ReversePromptModelId, model: z.string(), label: z.string(), media_type: PromptMediaType,
    source_types: z.array(z.enum(['image', 'video', 'audio'])), description: z.string(), skill_id: z.string(), prompt_format: z.enum(['standard', 'natural_language']) }).strict()),
  max_bytes: z.literal(PROMPT_REVERSE_MAX_BYTES), mime_types: z.array(z.enum(PROMPT_REVERSE_MIMES)),
  limitation: z.string(),
}).strict();
export type PromptReverseCatalog = z.infer<typeof PromptReverseCatalog>;
export const ReversePromptInput = z.object({
  idempotency_key: z.string().trim().min(1).max(100), source_material_id: z.string().trim().min(1).max(160),
  model_id: ReversePromptModelId, instruction: z.string().trim().max(4000).default(''),
}).strict();
export type ReversePromptInput = z.input<typeof ReversePromptInput>;
export const ReversedPrompt = z.object({
  observation: PromptEnhancement, model_calls: z.number().int().min(0).max(2),
  enhancement: PromptEnhancement, material_id: z.string().min(1), analysis_model: z.literal(PROMPT_REVERSE_ANALYSIS_MODEL),
  skills: z.array(z.object({ path: z.string(), sha256: z.string().regex(/^[a-f0-9]{64}$/) }).strict()).min(1),
  source: z.object({ material_id: z.string(), sha256: z.string().regex(/^[a-f0-9]{64}$/), mime: z.enum(PROMPT_REVERSE_MIMES),
    duration_seconds: z.number().positive().nullable(), has_audio: z.boolean() }).strict(),
  limitation: z.string(),
}).strict();
export type ReversedPrompt = z.infer<typeof ReversedPrompt>;
