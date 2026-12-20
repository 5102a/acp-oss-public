import { z } from "zod";
import { ImageEditCapability, ImageEditCropSize, ImageEditOutpaint, HighEditInputLayout } from "./image-edit.ts";
import { LocalVideoTier } from "../video/local-video-presets.ts";

/**
 * Semantic pipeline identifiers. The public surface MUST NOT leak provider
 * names, ComfyUI node numbers, model paths, or GPU topology. Agents only ever
 * speak in these semantic ids.
 */
export const PipelineId = z.enum(["text-to-image", "image-to-image", "image-edit", "reference-assets-to-video"]);
export type PipelineId = z.infer<typeof PipelineId>;

export const Tier = z.enum(["fast", "standard", "quality"]);
export type Tier = z.infer<typeof Tier>;

export const OutputMaterialKind = z.enum(["image/png", "image/jpeg", "image/webp", "video/mp4"]);
export type OutputMaterialKind = z.infer<typeof OutputMaterialKind>;

/** A single LoRA entry in a stack. asset_id is semantic; file mapping is internal. */
export const LoraStackEntry = z
  .object({
    asset_id: z.string().min(1),
    strength: z.number().min(0).max(2).default(1.0),
    trigger_text: z.string().max(4000).optional(),
    trigger_subject: z.string().trim().min(1).max(500).optional(),
  })
  .strict();
export type LoraStackEntry = z.infer<typeof LoraStackEntry>;

/**
 * Semantic generation parameters. Agent-facing only; never a checkpoint/path.
 * Unknown lora asset_ids are rejected by the adapter at compile time.
 */
export const GenerationParameters = z
  .object({
    seed: z.number().int().nonnegative().optional(),
    width: z.number().int().positive().optional(),
    height: z.number().int().positive().optional(),
    denoise: z.number().positive().max(1).optional(),
    length: z.number().int().min(5).max(3600).optional(),
    local_video_tier: LocalVideoTier.optional(),
    negative_prompt: z.string().optional(),
    lora_stack: z.array(LoraStackEntry).optional(),
    image_edit_capability: ImageEditCapability.optional(),
    high_edit_input_layout: HighEditInputLayout.optional(),
    crop_size: ImageEditCropSize.optional(),
    mask_expand_pixels: z.number().int().min(0).max(256).optional(),
    mask_blend_pixels: z.number().int().min(0).max(256).optional(),
    context_expand_factor: z.number().min(1).max(8).optional(),
    outpaint: ImageEditOutpaint.optional(),
    steps: z.number().int().min(1).max(200).optional(),
    batch_size: z.number().int().min(1).max(4).optional(),
  })
  .strict();
export type GenerationParameters = z.infer<typeof GenerationParameters>;

/** Semantic, provider-agnostic inputs. No node ids, no checkpoint paths. */
export const SubmitInputs = z
  .object({
    /** Owning project for durable model-specific prompt enhancement. */
    project_id: z.string().min(1).optional(),
    /** Material handle (or opaque uri) of the first frame for i2i / edit. */
    first_frame: z.string().min(1).optional(),
    /** Optional final keyframe for local H3 video generation. */
    last_frame: z.string().min(1).optional(),
    /** Opaque material handle of the local edit mask. */
    mask_image: z.string().min(1).optional(),
    /** Reference material handles / uris. */
    ref_images: z.array(z.string().min(1)).optional(),
    /** Optional free-form scene / guidance note. */
    scene: z.string().optional(),
    /** Natural-language prompt. */
    text: z.string().min(1).optional(),
    /** Optional semantic profile reference, e.g. "krea.realism". Internal only. */
    profile_ref: z.string().min(1).optional(),
    /** Optional semantic generation parameters. */
    parameters: GenerationParameters.optional(),
    /** Explicit backend choice. Missing backends fail instead of returning mock media. */
    preferred_backend: z.enum(["mock", "comfyui", "runninghub"]).optional(),
    /** Optional workflow identifier, e.g. "krea2_turbo_t2i_i2i", "qwen_edit_basic". */
    workflow_id: z.string().min(1).optional(),
  })
  .strict();
export type SubmitInputs = z.infer<typeof SubmitInputs>;

export const OutputSize = z
  .object({
    width: z.number().int().positive(),
    height: z.number().int().positive(),
  })
  .strict();

export const SubmitOutput = z
  .object({
    material: OutputMaterialKind.default("image/png"),
    size: OutputSize.optional(),
    fps: z.number().int().positive().optional(),
  })
  .strict();
export type SubmitOutput = z.infer<typeof SubmitOutput>;

export const SubmitRequest = z
  .object({
    pipeline: PipelineId,
    inputs: SubmitInputs,
    output: SubmitOutput.default({ material: "image/png" }),
    tier: Tier.default("fast"),
    /** Required by contract: callers supply an idempotency key. */
    idempotency_key: z.string().min(1),
  })
  .strict();
export type SubmitRequest = z.infer<typeof SubmitRequest>;

export const Estimate = z
  .object({
    /** Abstract credit cost (provider-agnostic). */
    cost: z.number().nonnegative(),
    /** Approx egress size in MB. */
    egress: z.number().nonnegative(),
  })
  .strict();
export type Estimate = z.infer<typeof Estimate>;

export const SubmitResult = z
  .object({
    task_handle: z.string().min(1),
    estimate: Estimate,
  })
  .strict();
export type SubmitResult = z.infer<typeof SubmitResult>;
