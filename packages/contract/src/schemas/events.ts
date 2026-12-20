import { z } from "zod";
import { ExecutionActivity } from "../tasks/execution-progress.ts";
import { ErrorEnvelope } from "./errors.ts";

/**
 * Run event stream. Progress is QUALITATIVE (a stage label) — we never fabricate
 * a percentage. Consumers consume these in seq order via outbox.
 */
export const RunEvent = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("run.queued"),
    seq: z.number().int(),
    at: z.string(),
    payload: z.object({ position: z.number().int() }),
  }),
  z.object({
    type: z.literal("run.started"),
    seq: z.number().int(),
    at: z.string(),
    payload: z.object({ run_id: z.string() }),
  }),
  z.object({
    type: z.literal("progress"),
    seq: z.number().int(),
    at: z.string(),
    payload: z.object({
      stage: z.string(),
      execution_activity: z.strictObject(ExecutionActivity.shape).omit({at:true}).optional(),
      external_task_id: z.string().optional(),
      client_id: z.string().min(1).optional(),
      prompt_sha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
      save_image_node_ids: z.array(z.string().min(1)).optional(),
      runninghub_submit_state: z.enum(['not_created', 'submitting', 'submitted', 'unknown', 'failed', 'succeeded']).optional(),
      comfy_base_url: z.string().url().optional(),
    }),
  }),
  z.object({
    type: z.literal("artifact_ready"),
    seq: z.number().int(),
    at: z.string(),
    payload: z.object({ material_id: z.string(), kind: z.string(), size_bytes: z.number().int() }),
  }),
  z.object({
    type: z.literal("succeeded"),
    seq: z.number().int(),
    at: z.string(),
    payload: z.object({ material_id: z.string() }),
  }),
  z.object({
    type: z.literal("failed"),
    seq: z.number().int(),
    at: z.string(),
    payload: ErrorEnvelope,
  }),
  z.object({
    type: z.literal("canceled"),
    seq: z.number().int(),
    at: z.string(),
    payload: z.object({ reason: z.string().optional() }),
  }),
]);
export type RunEvent = z.infer<typeof RunEvent>;
