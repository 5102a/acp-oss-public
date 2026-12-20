import { z } from 'zod';
import { AssetCategory } from './library.ts';
const id = z.string().trim().min(1).max(160);
export const SavePromptAssetInput = z.object({ name: z.string().trim().min(1).max(120), category: AssetCategory.default('general') }).strict();
export type SavePromptAssetInput = z.input<typeof SavePromptAssetInput>;
export const PromptAsset = z.object({
  version: z.literal(1), name: z.string().min(1).max(120), media_type: z.enum(['image', 'video', 'music']), model: z.string().min(1),
  prompt: z.string().min(1).max(30000), original_prompt: z.string().min(1).max(30000),
  source_project_id: id, enhancement_id: id, enhanced_sha256: z.string().regex(/^[a-f0-9]{64}$/), created_at: z.string().datetime(),
}).strict();
export type PromptAsset = z.infer<typeof PromptAsset>;
