import { z } from "zod";
import { PipelineId, Tier } from "./pipeline.ts";
import { LOCAL_VIDEO_PRESETS } from "../video/local-video-presets.ts";

/**
 * An ExecutionVariant is a named, agent-selectable execution shape for a
 * pipeline. It abstracts away which backend / adapter will run it.
 */
export const ExecutionVariant = z
  .object({
    id: z.string().min(1),
    pipeline: PipelineId,
    description: z.string().min(1),
    supported_tiers: z.array(Tier).min(1),
  })
  .strict();
export type ExecutionVariant = z.infer<typeof ExecutionVariant>;

/** Variant catalogue. MVP ships a single mock-backed variant per pipeline. */
export const VARIANTS: ExecutionVariant[] = [
  {
    id: "mock-t2i",
    pipeline: "text-to-image",
    description: "Deterministic mock text-to-image (E2E / CI). Produces a placeholder PNG.",
    supported_tiers: ["fast", "standard", "quality"],
  },
  {
    id: "mock-i2i",
    pipeline: "image-to-image",
    description: "Deterministic mock image-to-image (E2E / CI).",
    supported_tiers: ["fast"],
  },
  {
    id: "mock-edit",
    pipeline: "image-edit",
    description: "Deterministic mock image-edit (E2E / CI).",
    supported_tiers: ["fast"],
  },
  {
    id: "comfyui.krea.t2i",
    pipeline: "text-to-image",
    description:
      "Real ComfyUI Krea2 Turbo text-to-image via the classic API (compiled graph, dry-run; generation gated by policy).",
    supported_tiers: ["fast", "standard", "quality"],
  },
  {
    id: "comfyui.qwen.i2i",
    pipeline: "image-to-image",
    description:
      "Real ComfyUI Qwen-Image-2.1 image-to-image via the classic API with a staged source image.",
    supported_tiers: ["fast", "standard", "quality"],
  },
  {
    id: "comfyui.qwen.edit",
    pipeline: "image-edit",
    description:
      "Real ComfyUI Qwen-Image-2.1 image edit via the classic API (compiled graph; uploads the first_frame material; generation gated by policy).",
    supported_tiers: ["standard", "quality"],
  },
  {
    id: "comfyui.h3.video",
    pipeline: "reference-assets-to-video",
    description:
      "Real ComfyUI MiniMax H3 reference-to-video via the classic API (compiled graph; uploads first_frame + references; generation gated by policy).",
    supported_tiers: ["standard", "quality"],
  },
];

export const DescribeResult = z
  .object({
    pipeline: PipelineId,
    /** JSON Schema (draft) describing the valid SubmitInputs for this pipeline. */
    input_json_schema: z.unknown(),
    variants: z.array(ExecutionVariant),
    tiers: z.array(Tier),
  })
  .strict();
export type DescribeResult = z.infer<typeof DescribeResult>;

export const PlanResult = z
  .object({
    pipeline: PipelineId,
    variant_id: z.string().min(1),
    tier: Tier,
    /** Dry-run only: nothing is enqueued. */
    would_submit: z.boolean(),
    estimate: z
      .object({ cost: z.number().nonnegative(), egress: z.number().nonnegative() })
      .strict(),
    notes: z.array(z.string()),
    /** Resolved execution config (seed/width/height/steps/cfg/lora ids) for real backends. */
    effective_config: z.unknown().optional(),
  })
  .strict();
export type PlanResult = z.infer<typeof PlanResult>;

export const ValidationResult = z
  .object({
    ok: z.boolean(),
    errors: z.array(z.string()),
  })
  .strict();
export type ValidationResult = z.infer<typeof ValidationResult>;

/**
 * ExecutionProfile: a locked, named execution shape for a pipeline. It pins
 * which fields are locked vs tunable and which model revision / asset bundle /
 * workflow revision to use. Baselines reference profiles by
 * `default_execution_profile_ref`.
 */
export const ExecutionProfile = z
  .object({
    profile_id: z.string().min(1),
    pipeline_id: PipelineId,
    locked_fields: z.record(z.string(), z.unknown()),
    tunable_fields: z.record(z.string(), z.unknown()),
    model_revision: z.string().min(1).nullable(),
    asset_bundle: z.array(z.string().min(1)),
    workflow_revision: z.string().min(1).nullable(),
    version: z.number().int().positive(),
  })
  .strict();
export type ExecutionProfile = z.infer<typeof ExecutionProfile>;

/** Small built-in profile catalogue (mirrors the variant catalogue). */
export const PROFILES: ExecutionProfile[] = [
  {
    profile_id: "mock.fast.t2i",
    pipeline_id: "text-to-image",
    locked_fields: { steps: 20, cfg: 7.5 },
    tunable_fields: { seed: "int", width: "int", height: "int" },
    model_revision: "mock-t2i@1",
    asset_bundle: [],
    workflow_revision: "mock-wf@1",
    version: 1,
  },
  {
    profile_id: "krea.realism",
    pipeline_id: "text-to-image",
    locked_fields: { engine: "krea2-turbo" },
    tunable_fields: { seed: "int", size: "preset" },
    model_revision: "krea2-turbo@latest",
    asset_bundle: [],
    workflow_revision: "krea-classic@1",
    version: 2,
  },
  {
    profile_id: "krea.turbo",
    pipeline_id: "text-to-image",
    locked_fields: { engine: "krea2-turbo", steps: 8, cfg: 1.0, sampler: "euler", scheduler: "simple" },
    tunable_fields: { seed: "int", width: "int", height: "int" },
    model_revision: "krea2_turbo_bf16.safetensors",
    asset_bundle: ["krea2_turbo_bf16.safetensors", "qwen3vl_4b_fp8_scaled.safetensors", "qwen_image_vae.safetensors"],
    workflow_revision: "krea-classic@1",
    version: 2,
  },
  {
    profile_id: "qwen.edit",
    pipeline_id: "image-to-image",
    locked_fields: { engine: "qwen-image-2.1", steps: 25, cfg: 1.0, sampler: "euler", scheduler: "simple" },
    tunable_fields: { seed: "int", width: "int", height: "int", denoise: "float" },
    model_revision: "qwen-image-2.1@bf16",
    asset_bundle: [
      "qwen_image_2.1_bf16.safetensors",
      "qwen3vl_8b_int8_convrot.safetensors",
      "qwen_image_2.1_vae_bf16.safetensors",
    ],
    workflow_revision: "qwen-i2i-classic@1",
    version: 2,
  },
  {
    profile_id: "image-edit.qwen.standard",
    pipeline_id: "image-edit",
    locked_fields: {
      model: "qwen-image-2.1",
      steps: 25,
      cfg: 1.0,
      sampler: "euler",
      scheduler: "simple",
      reference_resolution: 1024,
    },
    tunable_fields: { seed: "int", width: "int", height: "int", negative_prompt: "string" },
    model_revision: "qwen-image-2.1@bf16",
    asset_bundle: ["qwen_image_2.1_bf16.safetensors", "qwen3vl_8b_int8_convrot.safetensors", "qwen_image_2.1_vae_bf16.safetensors"],
    workflow_revision: "qwen-edit-classic@1",
    version: 2,
  },
  {
    profile_id: "video.h3.standard",
    pipeline_id: "reference-assets-to-video",
    locked_fields: {
      model: "h3",
      steps: LOCAL_VIDEO_PRESETS.production.steps,
      cfg: 1.0,
      fps: 24,
      resolution: "1344x768",
    },
    tunable_fields: { seed: "int", width: "int", height: "int", length: "int", local_video_tier: "quick_preview|preview|production" },
    model_revision: "minimax-h3-fl2va-hybrid@pruned-int8",
    asset_bundle: [
      "minimax_h3_fl2va_pruned_int8_convrot.safetensors",
      "minimax_h3_hybrid_fl2va_ref2va_b25-49-int8.safetensors",
      "minimax_h3_audio_vae_fp32.safetensors",
      "qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors",
      "minimax_h3_video_vae_fp16.safetensors",
    ],
    workflow_revision: "h3-keyframe-local-tiers@3",
    version: 3,
  },
  {
    profile_id: "combat.production",
    pipeline_id: "reference-assets-to-video",
    locked_fields: {
      model: "h3",
      steps: 30,
      cfg: 1.0,
      fps: 24,
      resolution: "720x426",
      fb_cache_threshold: 0.1,
      sage_attention: true,
      combat_lora_bundle: ["h3.combat_v2", "h3.weapon_combat", "h3.wushu_physics"],
    },
    tunable_fields: { seed: "int", width: "int", height: "int", length: "int" },
    model_revision: "minimax-h3-ref2va@hybrid-b25-49",
    asset_bundle: [
      "minimax_h3_hybrid_fl2va_ref2va_b25-49.safetensors",
      "qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors",
      "minimax_h3_video_vae_fp16.safetensors",
      "H3/H3_Combat_V2.safetensors",
      "H3/Bunny_weapon_combatV1.safetensors",
      "H3/wushu_spatial_physics_clean_3000_pruned.safetensors",
    ],
    workflow_revision: "h3-ref2va-combat@1",
    version: 1,
  },
];
