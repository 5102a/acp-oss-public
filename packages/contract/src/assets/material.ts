import { z } from "zod";

/**
 * A produced material. The uri is an opaque platform handle; raw provider
 * filenames are never exposed publicly.
 */
export const MaterialView = z
  .object({
    material_id: z.string().min(1),
    kind: z.string().min(1),
    size_bytes: z.number().int().nonnegative(),
    sha256: z.string().min(1),
    task_handle: z.string().min(1),
    created_at: z.string().min(1),
  })
  .strict();
export type MaterialView = z.infer<typeof MaterialView>;
