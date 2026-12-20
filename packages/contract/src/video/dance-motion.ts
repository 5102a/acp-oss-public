import { z } from "zod";

/**
 * Dance Motion Transfer Recipe Schema (dance-motion-transfer@1).
 *
 * Fixed template for high-fidelity dance motion replication:
 * - Source reference video pose tracking & MotionContext chunking (>15s)
 * - First-frame composite & conditioning (0.4MP target, aspect preserved)
 * - Mystic profile tuning (no Turbo, FB Cache disabled)
 * - Audio extraction and optional multiplexing
 */

export const DanceMotionCropBox = z
  .object({
    x: z.number(),
    y: z.number(),
    width: z.number(),
    height: z.number(),
  })
  .strict();
export type DanceMotionCropBox = z.infer<typeof DanceMotionCropBox>;

export const DanceMotionProfile = z.enum(["dance-v7", "dance-standard"]);
export type DanceMotionProfile = z.infer<typeof DanceMotionProfile>;

export const DanceMotionOutputSize = z
  .object({
    width: z.number().int().positive(),
    height: z.number().int().positive(),
  })
  .strict();
export type DanceMotionOutputSize = z.infer<typeof DanceMotionOutputSize>;

export const DanceMotionRecipeInput = z
  .object({
    project_id: z.string().min(1),
    title: z.string().min(1),
    source_video_material_id: z.string().min(1),
    first_frame_material_id: z.string().min(1),
    character_material_id: z.string().min(1).optional(),
    scene_material_id: z.string().min(1).optional(),
    profile: DanceMotionProfile.default("dance-v7"),
    crop_box: DanceMotionCropBox.optional(),
    output_size: DanceMotionOutputSize.optional(),
    audio_mode: z.enum(["source", "mute"]).default("source"),
    steps: z.number().int().positive().optional(),
  })
  .strict();
export type DanceMotionRecipeInput = z.infer<typeof DanceMotionRecipeInput>;

export const DanceMotionRecipeResult = z
  .object({
    delivery_material_id: z.string().min(1),
    duration_seconds: z.number().nonnegative(),
    segment_count: z.number().int().positive(),
    audio_extracted: z.boolean(),
    profile_used: z.string().min(1),
  })
  .strict();
export type DanceMotionRecipeResult = z.infer<typeof DanceMotionRecipeResult>;
