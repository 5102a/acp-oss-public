import { z } from "zod";

const checksum = z.string().regex(/^[a-f0-9]{64}$/);
export const SingingSource = z.object({
  material_id: z.string().min(1), sha256: checksum,
  duration_seconds: z.number().finite().positive().max(7200),
}).strict();
export const SingingReference = z.object({ material_id: z.string().min(1), sha256: checksum }).strict();
export const SingingSourceWindow = z.object({ start_frame: z.number().int().nonnegative(), end_frame: z.number().int().positive() }).strict()
  .refine(window => window.end_frame > window.start_frame, '原音窗口终点必须大于起点');
export const SingingPlanInput = z.object({
  source: SingingSource, character: SingingReference, stage: SingingReference,
  source_window: SingingSourceWindow.optional(),
  stage_map: SingingReference.optional(),
  max_shot_seconds: z.number().finite().min(1).max(15).default(15),
  mode: z.enum(["cuts", "continuous"]).default("cuts"),
  profile: z.enum(["singularity20", "official20", "preview8"]).default("singularity20"),
  purpose: z.enum(["production", "preview"]).default("production"),
  upscale: z.enum(["rtx_video", "vosr2_video", "none"]).default("rtx_video"),
}).strict().refine((input) => input.profile !== "preview8" || input.purpose === "preview", "8步只能用于预览");
export type SingingPlanInput = z.input<typeof SingingPlanInput>;

/** Describes the untouched sampled checkpoint, never an arbitrarily sliced tensor. */
export const SingingCheckpointWindow = z.object({
  sampling_frames: z.number().int().min(22).max(362),
  valid_start_frame: z.number().int().nonnegative(), valid_end_frame: z.number().int().positive(),
  source_start_frame: z.number().int().nonnegative(), source_end_frame: z.number().int().positive(),
  reusable_tail: z.boolean(),
}).strict().superRefine((window, ctx) => {
  if ((window.sampling_frames - 5) % 17 || window.valid_start_frame >= window.valid_end_frame || window.valid_end_frame > window.sampling_frames ||
      window.source_end_frame - window.source_start_frame !== window.valid_end_frame ||
      window.reusable_tail !== (window.valid_end_frame === window.sampling_frames)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "演唱 checkpoint 有效窗口与原曲时间或 H3 网格不一致" });
  }
});
export type SingingCheckpointWindow = z.infer<typeof SingingCheckpointWindow>;

export const SingingShot = z.object({
  shot_id: z.string(), workflow_id: z.enum(["h3_singing_single", "h3_singing_continuation"]),
  start_frame: z.number().int().nonnegative(), end_frame: z.number().int().positive(),
  audio_start_frame: z.number().int().nonnegative(), audio_end_frame: z.number().int().positive(),
  context_frames: z.number().int().nonnegative(), sampling_frames: z.number().int().positive(),
  delivery_frames: z.number().int().positive(),
  delivery_window: z.object({ start_frame: z.number().int().nonnegative(), end_frame: z.number().int().positive() }).strict(),
  checkpoint_window: SingingCheckpointWindow,
  previous_shot_id: z.string().nullable(),
  required_outputs: z.array(z.enum(["video", "video_latent", "audio_latent"])),
  review_required: z.literal(true),
}).strict();
export type SingingShot = z.infer<typeof SingingShot>;

export const SingingPlan = z.object({
  recipe_id: z.literal("digital-human-singing@1"), skill_id: z.literal("digital-human-singing"),
  function_id: z.literal("video_generation"), capability_id: z.literal("video.digital_human_singing"),
  plan_id: checksum, source: SingingSource, character: SingingReference, stage: SingingReference,
  source_window: SingingSourceWindow.optional(),
  stage_map: SingingReference.optional(), fps: z.literal(24), total_frames: z.number().int().positive(),
  frame_duration_seconds: z.number().positive(), profile: z.enum(["singularity20", "official20", "preview8"]),
  purpose: z.enum(["production", "preview"]), mode: z.enum(["cuts", "continuous"]),
  upscale: z.enum(["rtx_video", "vosr2_video", "none"]), shots: z.array(SingingShot).min(1),
  stages: z.array(z.object({
    id: z.string(), capability_id: z.string(), workflow_id: z.string().nullable(),
    depends_on: z.array(z.string()), gate: z.enum(["source_lock", "prompt_review", "shot_review", "continuity_review", "final_review", "subtitle_review"]).nullable(),
    review_scope: z.object({ kind: z.enum(["source", "prompt", "shot", "pair", "final", "subtitle"]), shot_ids: z.array(z.string()), source_sha256: checksum }).strict().optional(),
  }).strict()),
  execution_status: z.literal("planned"),
}).strict();
export type SingingPlan = z.infer<typeof SingingPlan>;
