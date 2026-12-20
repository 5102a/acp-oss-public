import { z } from "zod";
import { ContextLink, GraphEdge, GraphNode } from "./graph.ts";
import { EditScene, SkillTaskType } from './skill-context.ts';
import { WorkflowModel } from '../workflows/catalog.ts';
import { CapabilityId } from "../workflows/capability-routing.ts";
import { CanonicalBackendLocations } from "./canonical-migration.ts";
const id = z.string().min(1);
const count = z.number().int().nonnegative();
export const HttpEmptyInput = z.object({}).strict();
export const HttpPathParams = z.record(z.string(), z.string().refine((value) => Boolean(value.trim()), "Path parameter must be a non-empty string"));
export const HttpOkResponse = z.object({ ok: z.literal(true) }).strict();
export const GraphCompileInput = z.object({ revision: count.optional() }).strict();
export const GraphImpactInput = z.object({ changed_node_ids: z.array(id).default([]) }).strict();
export const GraphRevisionListResponse = z.array(z.object({ revision: count, summary: z.string(), created_at: id }).strict());
export const LegacyGraphMigrationPreviewResponse = z.object({ source_revision: count, nodes: z.array(GraphNode), edges: z.array(GraphEdge),
  context_links: z.array(ContextLink), preview_token: id, warnings: z.array(z.string()),
  changes: z.array(z.object({ node_id: id, from_type_id: z.string(), to_type_id: z.string(), status: z.enum(["converted", "preserved", "compatibility"]), note: z.string() }).strict()),
  counts: z.object({ source: count, converted: count, preserved: count, compatibility: count }).strict(),
}).strict();
export const LegacyGraphMigrationCopyInput = z.object({ source_revision: count, preview_token: id, confirmed: z.literal(true), copy_name: z.string().trim().min(1).optional() }).strict();
export const LegacyGraphMigrationCopyResponse = z.object({ source_project_id: id, copy_project_id: id, legacy_revision: count, converted_revision: count,
  converted_count: count, compatibility_count: count, copied_workflows: count, copied_workflow_revisions: count, copied_materials: count }).strict();
export const LegacyGraphMigrationStatusResponse = z.object({ source_project_id: id, source_revision: count, legacy_revision: count,
  converted_revision: count, rolled_back_revision: count.nullable() }).strict().nullable();
export const LegacyGraphMigrationRollbackInput = z.object({ base_revision: count, confirmed: z.boolean() }).strict();
export const LegacyGraphMigrationRollbackResponse = z.object({ copy_project_id: id, source_project_id: id, restored_revision: count, legacy_node_count: count }).strict();
export const CanonicalGraphPreviewQuery = z.object({ local_backend: CanonicalBackendLocations.shape.local.optional(), cloud_backend: CanonicalBackendLocations.shape.cloud.optional() }).strict();
export const WorkflowCatalogQuery = z.object({ task_type: SkillTaskType.optional(), edit_scene: EditScene.optional(), model: WorkflowModel.optional(), capability_id: CapabilityId.optional() }).strict();
export const TemplateCasesInput = z.object({ case_images: z.array(z.string().trim().min(1)).max(20) }).strict();
export const TemplateCasesResponse = z.object({ cases: z.record(z.string(), z.array(z.string())) }).strict();
export const TemplateCasesSaveResponse = z.object({ template_id: id, case_images: z.array(z.string()) }).strict();
export const SchedulerStateResponse = z.object({ resources: z.object({ gpu_concurrency: z.number().int().positive() }).strict(),
  last_scheduled_project: id.nullable(), projects: z.array(z.object({ project_id: id, name: z.string(), priority: z.number().int(),
    active_runs: count, queued_runs: count, max_active_runs: z.number().int().positive(), max_queued_runs: z.number().int().positive() }).strict()) }).strict();
export const EventSinceQuery = z.object({ since: z.string().regex(/^\d+$/).refine((value) => Number.isSafeInteger(Number(value))).optional() }).strict();
export const ProjectFilterQuery = z.object({ project_id: z.string().trim().min(1).optional() }).strict();
export const EventStreamQuery = z.object({ project_id: z.string().trim().min(1).optional(), task_id: z.string().trim().min(1).optional() }).strict();

// ComfyUI can add fields to its system_stats response. Only consumed fields are
// validated; the remaining third-party fields form an explicitly open domain.
export const ComfySystemStatsBoundary = z.object({ devices: z.array(z.object({ name: z.string().optional(), vram_total: z.number().nonnegative().optional(),
  vram_free: z.number().nonnegative().optional(), torch_vram_free: z.number().nonnegative().optional() }).passthrough()).min(1),
  system: z.object({ comfyui_version: z.string().optional() }).passthrough().optional(),
}).passthrough();
