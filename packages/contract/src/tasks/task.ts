import { z } from "zod";
import { ErrorEnvelope } from "../schemas/errors.ts";
import { PipelineId, Tier } from "../schemas/pipeline.ts";

export const TaskStatus = z.enum(["queued", "running", "succeeded", "failed", "canceled"]);
export type TaskStatus = z.infer<typeof TaskStatus>;

export const TaskView = z
  .object({
    task_handle: z.string().min(1),
    pipeline: PipelineId,
    tier: Tier,
    status: TaskStatus,
    run_id: z.string().nullable(),
    created_at: z.string().min(1),
    updated_at: z.string().min(1),
    error: ErrorEnvelope.nullable(),
  })
  .strict();
export type TaskView = z.infer<typeof TaskView>;

/**
 * Resolved execution config recorded for a run. Semantic values only; never
 * file paths or provider internals.
 */
export const EffectiveConfig = z
  .object({
    seed: z.number().int(),
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    steps: z.number().int().positive(),
    cfg: z.number(),
    lora_asset_ids: z.array(z.string()),
  })
  .strict();
export type EffectiveConfig = z.infer<typeof EffectiveConfig>;

/**
 * A run is one execution attempt of a task. inspect() returns a read-only
 * ResolutionSnapshot: enough for an Agent to understand where a run landed
 * WITHOUT exposing provider internals.
 */
export const ResolutionSnapshot = z
  .object({
    run_id: z.string().min(1),
    task_handle: z.string().min(1),
    pipeline: PipelineId,
    state: TaskStatus,
    adapter: z.string().min(1),
    variant_id: z.string().min(1),
    profile_ref: z.string().nullable(),
    effective_config: EffectiveConfig.nullable(),
    material_id: z.string().nullable(),
    detail: z.string().optional(),
  })
  .strict();
export type ResolutionSnapshot = z.infer<typeof ResolutionSnapshot>;
