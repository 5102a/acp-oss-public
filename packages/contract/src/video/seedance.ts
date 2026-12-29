import { z } from "zod";
import { AvsAspectPreset, AvsIdempotencyKey, AvsSafeId, AvsSafeImageRelPath, AvsSafeMp4RelPath, AvsSha256 } from "./avs-contract-v1.ts";
import { MVShotId } from "./mv-direction.ts";

export const SEEDANCE_MODEL = "seedance-2.6-flash" as const;
export const SEEDANCE_TOOL = "tool.seedance.generate" as const;
export const MvRenderStrategy = z.enum(["ai_video", "code_motion"]);
export type MvRenderStrategy = z.infer<typeof MvRenderStrategy>;

const image = z.object({ relpath: AvsSafeImageRelPath, sha256: AvsSha256 }).strict();
const dimension = z.number().int().min(16).max(4096).multipleOf(2);
const frameRate = z.number().int().min(1).max(60);

export const SeedanceRequest = z.object({
  model_id: z.literal(SEEDANCE_MODEL),
  shot_id: MVShotId,
  prompt: z.string().trim().min(1).max(4000),
  duration_ms: z.number().int().positive().max(60000),
  aspect_ratio: AvsAspectPreset,
  width: dimension, height: dimension, fps: frameRate,
  seed: z.number().int().nonnegative().safe(),
  first_frame: image.optional(),
  reference_images: z.array(image).max(8).optional(),
  idempotency_key: AvsIdempotencyKey,
  render_strategy: z.literal("ai_video").default("ai_video"),
  transport: z.enum(["offline_mock", "live_http"]).default("offline_mock"),
  execution_backend: z.enum(["seedance_mock", "seedance_live"]),
  paid: z.boolean(),
}).strict().refine(r => r.aspect_ratio === "16:9" ? r.width * 9 === r.height * 16 : r.width * 16 === r.height * 9,
  { message: "分辨率与画幅不符", path: ["aspect_ratio"] });
export type SeedanceRequest = z.infer<typeof SeedanceRequest>;

export const SeedanceClip = z.object({
  shot_id: MVShotId, asset_id: AvsSafeId, relpath: AvsSafeMp4RelPath, sha256: AvsSha256,
  width: dimension, height: dimension, fps: frameRate, frames: z.number().int().positive(),
  duration_ms: z.number().int().positive(),
}).strict();
export type SeedanceClip = z.infer<typeof SeedanceClip>;

export const SeedanceFault = z.enum(["network_timeout", "rate_limit_429", "async_task_failed", "duplicate_submission_replay", "truncated_corrupt_file"]);
export type SeedanceFault = z.infer<typeof SeedanceFault>;
export const SeedanceTask = z.object({
  task_id: z.string().regex(/^mock_[a-f0-9]{64}$/),
  state: z.enum(["submitted", "generating", "ready", "verifying", "succeeded", "failed"]),
  replayed: z.boolean(),
  failure: SeedanceFault.nullable(),
}).strict();
export type SeedanceTask = z.infer<typeof SeedanceTask>;
