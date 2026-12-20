import { z } from "zod";
import { PipelineId } from "../schemas/pipeline.ts";

/**
 * Project & Baseline domain (Increment A).
 *
 * A Project groups WorkItems under shared resource limits and a versioned,
 * lockable Baseline (model revision, LoRA bundle, size presets, acceptance
 * policy). Baseline changes go through an explicit proposal; conflicting
 * proposals are returned to the caller instead of being silently applied.
 */

export const ProjectStatus = z.enum(["active", "archived", "trashed"]);
export type ProjectStatus = z.infer<typeof ProjectStatus>;

export const SizePreset = z
  .object({
    name: z.string().min(1),
    width: z.number().int().positive(),
    height: z.number().int().positive(),
  })
  .strict();
export type SizePreset = z.infer<typeof SizePreset>;

export const AcceptancePolicy = z
  .object({
    min_quality_score: z.number().min(0).max(1).optional(),
    require_human_review: z.boolean().optional(),
    notes: z.string().optional(),
  })
  .strict();
export type AcceptancePolicy = z.infer<typeof AcceptancePolicy>;

export const Project = z
  .object({
    project_id: z.string().min(1),
    name: z.string().min(1),
    status: ProjectStatus,
    priority: z.number().int().min(0).max(100),
    max_active_runs: z.number().int().positive(),
    max_queued_runs: z.number().int().positive(),
    fairness_weight: z.number().positive(),
    created_at: z.string().min(1),
    updated_at: z.string().min(1),
    archived_at: z.string().min(1).nullable(),
    node_count: z.number().int().nonnegative().optional(),
  })
  .strict();
export type Project = z.infer<typeof Project>;

export const ProjectBaseline = z
  .object({
    baseline_id: z.string().min(1),
    project_id: z.string().min(1),
    version: z.number().int().positive(),
    locked: z.boolean(),
    default_pipeline: PipelineId.nullable(),
    default_execution_profile_ref: z.string().min(1).nullable(),
    model_revision: z.string().min(1).nullable(),
    lora_bundle: z.array(z.string().min(1)),
    size_presets: z.array(SizePreset),
    acceptance_policy: AcceptancePolicy,
    created_at: z.string().min(1),
    locked_at: z.string().min(1).nullable(),
  })
  .strict();
export type ProjectBaseline = z.infer<typeof ProjectBaseline>;

export const BaselineProposalStatus = z.enum(["proposed", "accepted", "rejected"]);
export type BaselineProposalStatus = z.infer<typeof BaselineProposalStatus>;

export const BaselineChangeProposal = z
  .object({
    proposal_id: z.string().min(1),
    project_id: z.string().min(1),
    from_version: z.number().int().nonnegative(),
    to_version: z.number().int().positive(),
    changes: z.record(z.string(), z.unknown()),
    status: BaselineProposalStatus,
    created_at: z.string().min(1),
    decided_at: z.string().min(1).nullable(),
  })
  .strict();
export type BaselineChangeProposal = z.infer<typeof BaselineChangeProposal>;

/** Input shape for creating a Project (ids/timestamps are server-assigned). */
export const CreateProjectInput = z
  .object({
    name: z.string().min(1),
    output_purpose: z.enum(['user', 'debug']).optional(),
    priority: z.number().int().min(0).max(100).default(50),
    max_active_runs: z.number().int().positive().default(1),
    max_queued_runs: z.number().int().positive().default(8),
    fairness_weight: z.number().positive().default(1.0),
  })
  .strict();
export type CreateProjectInput = z.infer<typeof CreateProjectInput>;

/** Input shape for creating a ProjectBaseline. */
export const CreateBaselineInput = z
  .object({
    default_pipeline: PipelineId.nullable().default(null),
    default_execution_profile_ref: z.string().min(1).nullable().default(null),
    model_revision: z.string().min(1).nullable().default(null),
    lora_bundle: z.array(z.string().min(1)).default([]),
    size_presets: z.array(SizePreset).default([]),
    acceptance_policy: AcceptancePolicy.default({}),
  })
  .strict();
export type CreateBaselineInput = z.infer<typeof CreateBaselineInput>;
