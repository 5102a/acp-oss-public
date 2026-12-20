import { z } from "zod";
import { ErrorEnvelope } from "../schemas/errors.ts";

/**
 * WorkItem / Run / Attempt domain (Increment A).
 *
 * A WorkItem is the atomic unit of creative work. It may have many Runs;
 * each Run carries exactly one Attempt. Retrying a WorkItem never mutates
 * history: a new Attempt is created whose `parent_attempt_id` points back
 * at the source attempt, and a fresh Run is enqueued.
 */

export const WorkItemStatus = z.enum([
  "queued",
  "running",
  "unknown",
  "reconciling",
  "inspecting",
  "succeeded",
  "failed",
  "canceled",
]);
export type WorkItemStatus = z.infer<typeof WorkItemStatus>;

/** Run- and Attempt-level lifecycle (narrower than WorkItemStatus). */
export const AttemptStatus = z.enum(["queued", "running", "succeeded", "failed", "canceled"]);
export type AttemptStatus = z.infer<typeof AttemptStatus>;

export const WorkItemIntent = z.enum(["pipeline", "recipe"]);
export type WorkItemIntent = z.infer<typeof WorkItemIntent>;

export const JsonObject = z.record(z.string(), z.unknown());
export type JsonObject = z.infer<typeof JsonObject>;

export const WorkItem = z
  .object({
    workitem_id: z.string().min(1),
    project_id: z.string().min(1).nullable(),
    intent: WorkItemIntent,
    pipeline_id: z.string().min(1).nullable(),
    recipe_id: z.string().min(1).nullable(),
    /** Parsed semantic inputs (legacy tasks stored this as a string). */
    inputs_json: JsonObject,
    /** Parsed output spec. */
    output_json: JsonObject,
    idempotency_key: z.string().min(1),
    status: WorkItemStatus,
    current_run_id: z.string().min(1).nullable(),
    created_at: z.string().min(1),
    updated_at: z.string().min(1),
  })
  .strict();
export type WorkItem = z.infer<typeof WorkItem>;

export const WorkItemRecoveryResult = z.object({
  workitem: WorkItem,
  provider_status: z.enum(["pending", "failed", "succeeded"]),
  external_task_id: z.string().min(1),
  material_id: z.string().min(1).nullable(),
}).strict();
export type WorkItemRecoveryResult = z.infer<typeof WorkItemRecoveryResult>;

export const Run = z
  .object({
    run_id: z.string().min(1),
    workitem_id: z.string().min(1),
    attempt_number: z.number().int().positive(),
    status: AttemptStatus,
    started_at: z.string().min(1),
    finished_at: z.string().min(1).nullable(),
  })
  .strict();
export type Run = z.infer<typeof Run>;

export const Attempt = z
  .object({
    attempt_id: z.string().min(1),
    workitem_id: z.string().min(1),
    run_id: z.string().min(1),
    attempt_number: z.number().int().positive(),
    /** Source attempt this retry was derived from; null for the first attempt. */
    parent_attempt_id: z.string().min(1).nullable(),
    status: AttemptStatus,
    error_envelope: ErrorEnvelope.nullable(),
    /** Read-only resolution snapshot (semantic config, never provider internals). */
    resolution_snapshot_json: JsonObject.nullable(),
    input_material_refs: z.array(z.string().min(1)),
    output_material_ids: z.array(z.string().min(1)),
    created_at: z.string().min(1),
    finished_at: z.string().min(1).nullable(),
  })
  .strict();
export type Attempt = z.infer<typeof Attempt>;

/** Input shape for creating a WorkItem. */
export const CreateWorkItemInput = z
  .object({
    project_id: z.string().min(1).nullable().default(null),
    intent: WorkItemIntent.default("pipeline"),
    pipeline_id: z.string().min(1).nullable().default(null),
    recipe_id: z.string().min(1).nullable().default(null),
    inputs: JsonObject.default({}),
    output: JsonObject.default({}),
    idempotency_key: z.string().min(1),
  })
  .strict();
export type CreateWorkItemInput = z.infer<typeof CreateWorkItemInput>;
