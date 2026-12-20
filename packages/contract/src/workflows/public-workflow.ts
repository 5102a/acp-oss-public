import { z } from 'zod';
import { ImageSizePorts } from '../image/index.ts';
import { CatalogLogicalWorkflowId } from './capability-routing.ts';

const id = z.string().trim().min(1).max(160), hash = z.string().regex(/^[a-f0-9]{64}$/);
export const RegisterPublicWorkflowInput = z.object({
  region: z.enum(['international', 'cn']), workflow_id: z.string().regex(/^\d{12,25}$/),
  name: id, reason: z.string().trim().min(1).max(1000),
}).strict();
export type RegisterPublicWorkflowInput = z.infer<typeof RegisterPublicWorkflowInput>;
export const RegisteredPublicWorkflow = RegisterPublicWorkflowInput.extend({
  kind: z.literal('public_workflow'), definition_sha256: hash, registered_at: z.string().datetime(),
  input_fields: z.array(z.object({ node_id: z.number().int(), class_type: id, field: id, type: z.enum(['string','number','boolean']) }).strict()),
  output_nodes: z.array(z.object({ node_id: z.number().int(), class_type: id }).strict()),
  generation_submitted: z.literal(false),
}).strict();
export type RegisteredPublicWorkflow = z.infer<typeof RegisteredPublicWorkflow>;

const mapping = z.object({ node_id: z.number().int().nonnegative(), field: id }).strict();
export const BuildPublicWorkflowBindingInput = RegisterPublicWorkflowInput.pick({ region: true, workflow_id: true }).extend({
  binding_id: id, title: id, kind: z.enum(['image', 'video']),
  mode: z.enum(['generate', 'edit', 'upscale', 'local_edit']).optional(),
  family: z.literal('registered_public').optional(),
  /** `text`: a prompt-only video route (no source, no duration port; the graph fixes its frame count). */
  input_mode: z.enum(['first_frame', 'reference_video', 'text']).optional(),
  /** Catalog id the platform looks bindings up by (e.g. qwen_edit_basic, krea2_turbo_t2i_i2i, h3_first_frame_video); outside the definition digest. */
  logical_workflow_id: CatalogLogicalWorkflowId.optional(),
  prompt_mode: z.enum(['direct', 'captioner', 'auto_reference']).optional(),
  geometry_kind: z.enum(['resolution_selector', 'aspect_scale']).optional(),
  ports: z.object({ prompt: mapping.optional(), source: mapping.optional(), width: mapping.optional(), height: mapping.optional(),
    duration: mapping.optional(), steps: mapping.optional(), seed: mapping.optional(), size: mapping.optional(), reference_video: mapping.optional() }).strict(),
  output: z.object({ node_id: z.number().int().nonnegative(), file_index: z.number().int().nonnegative().default(0) }).strict(),
  size_ports: ImageSizePorts.optional(), native_aspect: z.enum(['9:16', '16:9', '1:1']).optional(),
  stride: z.number().int().min(1).max(128).default(32),
  proof_node_run_id: id.optional(), dry_run: z.boolean().default(true),
}).strict();
export type BuildPublicWorkflowBindingInput = z.infer<typeof BuildPublicWorkflowBindingInput>;
export const PublicWorkflowBindingPreview = z.object({
  binding: z.record(z.string(), z.unknown()), config_file: z.enum(['workbench-images.json', 'workbench-videos.json']),
  port_mapping: z.array(z.object({ port: id, node_id: z.number().int(), class_type: id, field: id, type: id }).strict()),
  missing_nodes: z.array(id), qualified: z.boolean(), saved: z.boolean(), generation_submitted: z.literal(false),
  probe: z.object({ workflow_create: z.record(z.string(), z.unknown()), node_template: z.record(z.string(), z.unknown()), material_ports: z.array(id), steps: z.array(z.string()) }).strict(),
  next: z.string(),
}).strict();
export type PublicWorkflowBindingPreview = z.infer<typeof PublicWorkflowBindingPreview>;
