import { z } from 'zod';
import { SingingPlan, SingingSourceWindow } from '../video/singing.ts';
import { ReferenceVideoContract } from '../video/reference-video.ts';
import { MVDirectionPlan, MVDirectionPlanV2 } from '../video/mv-direction.ts';
import { ProductionPlan } from '../tasks/production-plan.ts';
import { SkillExecutionSource } from '../agent/skill-operations.ts';

const Id = z.string().trim().min(1).max(300);
const Sha = z.string().regex(/^[a-f0-9]{64}$/);
export const AdvancedCreationKind = z.enum(['singing', 'reference_video', 'mv', 'drama']);
export const AdvancedCreationSource = z.object({ material_id: Id, sha256: Sha, role: Id }).strict();
export const AdvancedCreationPayload = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('singing'), plan: SingingPlan }).strict(),
  z.object({ kind: z.literal('reference_video'), plan: ReferenceVideoContract }).strict(),
  z.object({ kind: z.literal('mv'), plan: z.union([MVDirectionPlan, MVDirectionPlanV2]) }).strict(),
]);
export const PrepareAdvancedCreationInput = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('singing'), idempotency_key: Id, source_audio_material_id: Id, character_material_id: Id, stage_material_id: Id,
    source_window: SingingSourceWindow.optional(),
    stage_map_material_id: Id.optional(), max_shot_seconds: z.number().finite().min(1).max(15).optional(),
    mode: z.enum(['cuts', 'continuous']).optional(), profile: z.enum(['singularity20', 'official20', 'preview8']).optional(),
    purpose: z.enum(['production', 'preview']).optional(), upscale: z.enum(['rtx_video', 'vosr2_video', 'none']).optional(),
  }).strict(),
  z.object({ kind: z.literal('reference_video'), idempotency_key: Id, plan: ReferenceVideoContract }).strict(),
  z.object({ kind: z.literal('mv'), idempotency_key: Id, plan: z.union([MVDirectionPlan, MVDirectionPlanV2]) }).strict(),
]);
export type PrepareAdvancedCreationInput = z.input<typeof PrepareAdvancedCreationInput>;

/** Immutable planning evidence, separate from executable ProductionPlan and media acceptance. */
export const AdvancedCreationPlanDocument = z.object({
  schema: z.literal('advanced-creation-plan-v1'), project_id: Id, idempotency_key: Id, request_sha256: Sha,
  payload: AdvancedCreationPayload, source_refs: z.array(AdvancedCreationSource).max(1000),
  verification: z.literal('source_bytes_and_contract'), generation_submitted: z.literal(false), no_execution_permit: z.literal(true),
}).strict();
export const AdvancedCreationPlan = AdvancedCreationPlanDocument.extend({
  material_id: Id, sha256: Sha, created_at: z.string(),
}).strict();
export type AdvancedCreationPlan = z.infer<typeof AdvancedCreationPlan>;

export const AdvancedCreationAction = z.object({
  operation_id: Id.nullable(), method: z.enum(['GET', 'POST']), path: z.string().startsWith('/'),
  label: z.string().min(1), reason: z.string().min(1),
}).strict();
export const AdvancedCreationRecord = z.object({
  kind: AdvancedCreationKind, source_kind: z.enum(['planning_material', 'production_plan', 'drama_sop', 'mv_proposal']),
  source_id: Id, status: z.string().min(1), stage: z.string().nullable(), updated_at: z.string(),
  song_version: z.object({ song_id: Id, version_id: Id }).strict().nullable().default(null),
  source_refs: z.array(AdvancedCreationSource), job_ids: z.array(Id), blockers: z.array(z.string()),
  next_actions: z.array(AdvancedCreationAction), qualification: z.enum(['planning_validated', 'not_evaluated']),
  human_decision: z.enum(['not_recorded', 'required', 'recorded_separately']),
}).strict();
export type AdvancedCreationRecord = z.infer<typeof AdvancedCreationRecord>;
export const AdvancedCreationOverview = z.object({
  project_id: Id, project_status: z.string(), read_only: z.literal(true), no_execution_permit: z.literal(true),
  scenes: z.array(z.object({ kind: AdvancedCreationKind, title: z.string(), prepare_path: z.string().nullable(),
    execution_qualification: z.literal('not_evaluated'), reason: z.string() }).strict()).length(4),
  records: z.array(AdvancedCreationRecord),
  sources: z.array(z.object({ source_kind: AdvancedCreationRecord.shape.source_kind, available: z.boolean(),
    returned: z.number().int().nonnegative(), truncated: z.boolean(), limit: z.number().int().positive(), reason: z.string().nullable() }).strict()),
}).strict();
export type AdvancedCreationOverview = z.infer<typeof AdvancedCreationOverview>;

const SingingExecutionMaterial = z.object({ material_id: Id, sha256: Sha }).strict();
export const SingingWorkflowTemplateRef = z.object({ node_id: Id, node_sha256: Sha, workflow_sha256: Sha, qualification_run_id: Id, source_project_id: Id.optional() }).strict();
export const PrepareSingingExecutionInput = z.object({
  idempotency_key: z.string().trim().min(1).max(100), plan_ref: SingingExecutionMaterial,
  base_graph_revision: z.number().int().nonnegative(),
  templates: z.object({ singing: SingingWorkflowTemplateRef, continuation: SingingWorkflowTemplateRef.optional(), subtitle: SingingWorkflowTemplateRef, upscale: SingingWorkflowTemplateRef.optional() }).strict(),
  shots: z.array(z.object({ shot_id: Id, prompt: SingingExecutionMaterial, seed: z.number().int().min(0).max(2 ** 32 - 1) }).strict()).min(1).max(90),
  song_version: z.object({ song_id: Id, version_id: Id }).strict().optional(),
  skill_source: SkillExecutionSource.optional(),
}).strict();
export type PrepareSingingExecutionInput = z.infer<typeof PrepareSingingExecutionInput>;
export const PreparedSingingExecution = z.object({
  project_id: Id, planning_material_id: Id, graph_revision: z.number().int().positive(), production_plan: ProductionPlan,
  generation_submitted: z.literal(false),
}).strict();
export type PreparedSingingExecution = z.infer<typeof PreparedSingingExecution>;

/** Existing prepared video nodes, exact reference policies and one explicit final soundtrack. No provider dispatch. */
export const PrepareReferenceExecutionInput = z.object({
  idempotency_key: z.string().trim().min(1).max(100), plan_ref: SingingExecutionMaterial,
  base_graph_revision: z.number().int().nonnegative(), assembly: z.literal('cuts'),
  shots: z.array(z.object({ shot_id: Id, node_id: Id, node_sha256: Sha }).strict()).min(1).max(40),
  audio: z.discriminatedUnion('mode', [
    z.object({ mode: z.literal('preserve_source'), source: SingingExecutionMaterial }).strict(),
    z.object({ mode: z.literal('replace'), source: SingingExecutionMaterial }).strict(),
    z.object({ mode: z.literal('omit') }).strict(),
  ]),
  subtitles: SingingExecutionMaterial.nullable(),
  skill_source: SkillExecutionSource.optional(),
}).strict();
export type PrepareReferenceExecutionInput = z.infer<typeof PrepareReferenceExecutionInput>;
export const PreparedReferenceExecution = PreparedSingingExecution;
export type PreparedReferenceExecution = z.infer<typeof PreparedReferenceExecution>;
