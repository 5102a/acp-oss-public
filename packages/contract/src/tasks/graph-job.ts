import { z } from "zod";
import { SkillExecutionSource } from "../agent/skill-operations.ts";

export const SubmitGraphJobInput = z.object({
  idempotency_key: z.string().min(1).max(200),
  confirm_publish: z.boolean().optional(),
  retry_distribution_run_id: z.string().min(1).optional(),
  retry_platforms: z.array(z.string().min(1)).optional(),
  randomize_seed: z.boolean().optional(),
  skill_source: SkillExecutionSource.optional(),
}).strict();
export type SubmitGraphJobInput = z.infer<typeof SubmitGraphJobInput>;

/** Reconcile existing remote tasks only. This command cannot submit inference. */
export const RecoverCloudGraphJobInput = z.object({
  confirmed: z.literal(true),
  original_tasks: z.array(z.object({
    node_run_id: z.string().min(1),
    external_task_id: z.string().min(1),
    request_hash: z.string().regex(/^[a-f0-9]{64}$/),
  }).strict()).min(1).max(64),
}).strict();
export type RecoverCloudGraphJobInput = z.infer<typeof RecoverCloudGraphJobInput>;
/** Local saved-plan recovery also confirms original identities; it never renders again. */

export const GraphJob = z.object({
  job_id: z.string().regex(/^job_[0-9a-f-]{36}$/i),
  project_id: z.string().min(1),
  node_id: z.string().min(1),
  status: z.enum(["queued", "running", "reconciling", "succeeded", "failed", "canceled"]),
  run_ids: z.array(z.string()),
  outputs: z.record(z.string(), z.string()),
  error: z.object({ code: z.string().optional(), message: z.string(), fix: z.string().optional() }).nullable(),
  created_at: z.string(),
  updated_at: z.string(),
  finished_at: z.string().nullable(),
}).strict();
export type GraphJob = z.infer<typeof GraphJob>;
export const GraphJobListResponse = z.object({ jobs: z.array(GraphJob) }).strict();
export type GraphJobListResponse = z.infer<typeof GraphJobListResponse>;
export const GraphJobListQuery = z.object({node_id:z.string().min(1).max(300).optional()}).strict();
export const GraphCloudQueueLoad = z.object({cn:z.number().int().nonnegative(),international:z.number().int().nonnegative()}).strict();

export const GraphJobEvent = z.object({
  job_id: z.string(),
  seq: z.number().int().positive(),
  type: z.string(),
  payload: z.record(z.string(), z.unknown()),
  at: z.string(),
}).strict();
export type GraphJobEvent = z.infer<typeof GraphJobEvent>;

export const PrepareGenerationCopiesInput = z.object({ idempotency_key: z.string().trim().min(1).max(160), count: z.number().int().min(1).max(12) }).strict();
export type PrepareGenerationCopiesInput = z.infer<typeof PrepareGenerationCopiesInput>;
export const PreparedGenerationCopies = z.object({ project_id: z.string(), source_node_id: z.string(), graph_revision: z.number().int(),
  copies: z.array(z.object({ node_id: z.string(), seed: z.number().int().min(0).max(2 ** 32 - 1) }).strict()).min(1).max(12), generation_submitted: z.literal(false) }).strict();
export type PreparedGenerationCopies = z.infer<typeof PreparedGenerationCopies>;
