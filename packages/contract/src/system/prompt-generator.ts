import { z } from 'zod';
import { PromptEnhancement } from './prompt-enhancement.ts';

export const PromptMediaType = z.enum(['image', 'video', 'music']);
export type PromptMediaType = z.infer<typeof PromptMediaType>;
export const PromptLibraryGroup = z.enum(['person', 'scene', 'object', 'extra']);
export const PromptGeneratorCatalog = z.object({
  random_style_ids: z.array(z.string()).default([]),
  models: z.array(z.object({ media_type: PromptMediaType, model: z.string(), label: z.string() }).strict()),
  series: z.array(z.object({ id: z.string(), name: z.string(), description: z.string() }).strict()),
  tags: z.array(z.object({ id: z.string(), name: z.string(), group: PromptLibraryGroup, dimension: z.string(),
    description: z.string(), media_types: z.array(PromptMediaType), series_ids: z.array(z.string()) }).strict()),
}).strict();
export type PromptGeneratorCatalog = z.infer<typeof PromptGeneratorCatalog>;
export const GeneratePromptsInput = z.object({
  idempotency_key: z.string().trim().min(1).max(100), media_type: PromptMediaType,
  idea: z.string().trim().min(1).max(30000), series_ids: z.array(z.string().min(1).max(80)).max(20).default([]),
  tag_ids: z.array(z.string().min(1).max(80)).max(32).default([]),
  random_styles: z.boolean().default(false), count: z.number().int().min(1).max(12).default(1),
}).strict().refine(input => input.random_styles || input.count === 1, { message: '多套风格请开启随机风格模式', path: ['count'] });
export type GeneratePromptsInput = z.input<typeof GeneratePromptsInput>;
export const GeneratedPrompts = z.object({
  state: z.enum(['succeeded', 'failed']), project_id: z.string(),
  results: z.array(z.object({ variant_index: z.number().int().positive().default(1), style: z.object({ id: z.string(), name: z.string() }).strict().nullable().default(null), series_id: z.string().nullable(), series_name: z.string(),
    enhancement: PromptEnhancement.nullable(), material_id: z.string().min(1).optional(),
    error: z.object({ code: z.string(), message: z.string(), fix: z.string(), enhancement_id: z.string().nullable() }).strict().nullable(),
  }).strict()),
}).strict();
export type GeneratedPrompts = z.infer<typeof GeneratedPrompts>;
