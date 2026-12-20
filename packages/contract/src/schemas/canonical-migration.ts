import { z } from "zod";

export const CanonicalBackendLocations = z.object({
  local: z.literal("comfyui").optional(),
  cloud: z.literal("runninghub").optional(),
}).strict();
export type CanonicalBackendLocations = z.infer<typeof CanonicalBackendLocations>;

const PortChanges = z.object({ removed: z.array(z.string()), added: z.array(z.string()), changed: z.array(z.string()) }).strict();
const PortUpdate = z.object({
  node_id: z.string(),
  changes: PortChanges,
  connected_edge_ids: z.array(z.string()),
  connected_context_link_ids: z.array(z.string()),
}).strict();

export const CanonicalMigrationPreviewResponse = z.object({
  source_revision: z.number().int().nonnegative(),
  preview_token: z.string().min(1),
  ready_for_copy: z.boolean(),
  node_count: z.number().int().nonnegative(),
  port_updates: z.array(PortUpdate),
  blocking_issues: z.array(z.string()),
  material_ids: z.array(z.string()),
}).strict();
export type CanonicalMigrationPreviewResponse = z.infer<typeof CanonicalMigrationPreviewResponse>;

export const CanonicalMigrationCopyInput = z.object({
  source_revision: z.number().int().nonnegative(),
  preview_token: z.string().min(1),
  confirmed: z.literal(true),
  backend_locations: CanonicalBackendLocations,
  copy_name: z.string().trim().min(1).optional(),
}).strict();
export type CanonicalMigrationCopyInput = z.infer<typeof CanonicalMigrationCopyInput>;

export const CanonicalMigrationCopyResult = z.object({
  source_project_id: z.string().min(1),
  copy_project_id: z.string().min(1),
  legacy_revision: z.number().int().positive(),
  converted_revision: z.number().int().positive(),
  converted_count: z.number().int().positive(),
  port_update_count: z.number().int().nonnegative(),
  copied_workflows: z.number().int().nonnegative(),
  copied_workflow_revisions: z.number().int().nonnegative(),
  copied_materials: z.number().int().nonnegative(),
}).strict();
export type CanonicalMigrationCopyResult = z.infer<typeof CanonicalMigrationCopyResult>;
