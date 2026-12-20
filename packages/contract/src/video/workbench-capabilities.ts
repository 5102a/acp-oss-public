import { z } from 'zod';
const id = z.string().trim().min(1).max(160);

/**
 * Which creation entries have a ready route right now (docs/product-spec.md 4.3: an entry stays hidden until its route is found). Derived from the bindings the Runtime
 * reports ready; no local GPU route counts while `local_gpu_enabled` is false.
 */
export const WORKBENCH_CAPABILITY_IDS = ['motion_transfer', 'image_local_edit', 'upscale', 'first_frame_video', 'text_to_video', 'text_to_image', 'image_edit'] as const;
export const WorkbenchCapabilityId = z.enum(WORKBENCH_CAPABILITY_IDS);
export type WorkbenchCapabilityId = z.infer<typeof WorkbenchCapabilityId>;
export const WorkbenchCapability = z.object({ available: z.boolean(), reason: z.string(), binding_ids: z.array(id) }).strict();
export type WorkbenchCapability = z.infer<typeof WorkbenchCapability>;
export const WorkbenchCapabilities = z.object({
  local_gpu_enabled: z.boolean(),
  entries: z.object(Object.fromEntries(WORKBENCH_CAPABILITY_IDS.map(key => [key, WorkbenchCapability])) as Record<WorkbenchCapabilityId, typeof WorkbenchCapability>).strict(),
}).strict();
export type WorkbenchCapabilities = z.infer<typeof WorkbenchCapabilities>;
