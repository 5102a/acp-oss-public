import { z } from "zod";
import { WorkflowIOSchema } from "../schemas/graph.ts";

const WorkflowDocument = z.record(z.string(), z.unknown());
const WorkflowCaseImage = z.union([z.string(), z.record(z.string(), z.unknown())]);

export const CloudWorkflowReadbackInput = z.object({
  region: z.enum(['cn', 'international']),
  cloud_workflow_id: z.string().regex(/^\d{12,25}$/),
}).strict();
export type CloudWorkflowReadbackInput = z.infer<typeof CloudWorkflowReadbackInput>;
export const CloudWorkflowReadback = CloudWorkflowReadbackInput.extend({
  provider_prompt_sha256: z.string().regex(/^[a-f0-9]{64}$/),
  node_types: z.array(z.string().min(1)).min(1).max(128),
  missing_nodes: z.array(z.string().min(1)).max(128),
  /** Writable scalar fields and file-output nodes by real node id, so a binding can be mapped without guessing (additive, 2026-11-07). */
  input_fields: z.array(z.object({ node_id: z.number().int(), class_type: z.string().min(1), field: z.string().min(1), type: z.enum(['string', 'number', 'boolean']) }).strict()).optional(),
  output_nodes: z.array(z.object({ node_id: z.number().int(), class_type: z.string().min(1) }).strict()).optional(),
  observed_at: z.string().datetime(),
}).strict();
export type CloudWorkflowReadback = z.infer<typeof CloudWorkflowReadback>;

export const WorkflowLibraryRevisionQuery = z.object({ revision: z.string().regex(/^[1-9]\d*$/).optional() }).strict();

export const CreateWorkflowDocumentInput = z.object({
  name: z.string().trim().min(1),
  doc: WorkflowDocument,
  io_schema: WorkflowIOSchema,
  case_images: z.array(WorkflowCaseImage).optional(),
  preview_nodes: z.array(z.string()).optional(),
}).strict();
export type CreateWorkflowDocumentInput = z.infer<typeof CreateWorkflowDocumentInput>;

export const UpdateWorkflowDocumentInput = CreateWorkflowDocumentInput.partial().extend({ expected_revision: z.number().int().positive().optional() }).strict();
export type UpdateWorkflowDocumentInput = z.infer<typeof UpdateWorkflowDocumentInput>;

export const WorkflowLibrarySummary = z.object({
  workflow_id: z.string().min(1),
  name: z.string().min(1),
  revision: z.number().int().positive(),
  node_count: z.number().int().nonnegative(),
  link_count: z.number().int().nonnegative(),
  io_schema: WorkflowIOSchema,
  case_images: z.array(WorkflowCaseImage).optional(),
  preview_nodes: z.array(z.string()).optional(),
}).strict();
export type WorkflowLibrarySummary = z.infer<typeof WorkflowLibrarySummary>;

export const WorkflowLibraryList = z.object({ workflows: z.array(WorkflowLibrarySummary) }).strict();
export type WorkflowLibraryList = z.infer<typeof WorkflowLibraryList>;

export const WorkflowLibraryDetail = WorkflowLibrarySummary.omit({ node_count: true, link_count: true }).extend({ doc: WorkflowDocument }).strict();
export type WorkflowLibraryDetail = z.infer<typeof WorkflowLibraryDetail>;

export const CreateWorkflowDocumentResult = WorkflowLibraryDetail.pick({ workflow_id: true, name: true, revision: true }).strict();
export type CreateWorkflowDocumentResult = z.infer<typeof CreateWorkflowDocumentResult>;

export const UpdateWorkflowDocumentResult = z.object({ revision: z.number().int().positive() }).strict();
export type UpdateWorkflowDocumentResult = z.infer<typeof UpdateWorkflowDocumentResult>;

/** Copy one pinned library workflow revision from another project (read-only on the source, which may be trashed/archived). */
export const ImportLibraryWorkflowInput = z.object({
  source_project_id: z.string().min(1),
  workflow_id: z.string().min(1),
  revision: z.number().int().positive(),
  /** Digest of the canonical doc, as the binding pins it (library_doc_sha256). */
  expected_doc_sha256: z.string().regex(/^[a-f0-9]{64}$/),
}).strict();
export type ImportLibraryWorkflowInput = z.infer<typeof ImportLibraryWorkflowInput>;

export const ImportLibraryWorkflowResult = z.object({
  workflow_id: z.string().min(1),
  revision: z.number().int().positive(),
  source_project_id: z.string().min(1),
  doc_sha256: z.string().regex(/^[a-f0-9]{64}$/),
  imported: z.boolean(),
  already_present: z.boolean().optional(),
}).strict();
export type ImportLibraryWorkflowResult = z.infer<typeof ImportLibraryWorkflowResult>;

/** Read-only lookup, sent as a POST body so the route needs no entry in the HTTP query manifest. */
export const WorkflowLibrarySourcesInput = z.object({
  workflow_id: z.string().min(1),
  revision: z.number().int().positive(),
}).strict();
export type WorkflowLibrarySourcesInput = z.infer<typeof WorkflowLibrarySourcesInput>;

export const WorkflowLibrarySources = z.object({
  workflow_id: z.string().min(1),
  revision: z.number().int().positive(),
  sources: z.array(z.object({ project_id: z.string().min(1), project_status: z.string(), doc_sha256: z.string().regex(/^[a-f0-9]{64}$/) }).strict()),
}).strict();
export type WorkflowLibrarySources = z.infer<typeof WorkflowLibrarySources>;
