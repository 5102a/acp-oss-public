import { z } from "zod";
import { GraphNode } from "./graph.ts";
import { ChannelPlatform } from "../distribution/index.ts";

const id = z.string().min(1);
const revision = z.number().int().nonnegative();
const materials = z.record(z.string(), id);
const runStatus = z.enum(["running", "succeeded", "failed", "canceled"]);
export const EmptyGraphCommandInput = z.object({}).strict();
const runError = z.object({ code: z.string().optional(), message: z.string(), fix: z.string().optional() }).strict();
const jsonMaterials = z.string().superRefine((value, context) => {
  try { if (!materials.safeParse(JSON.parse(value)).success) throw new Error(); }
  catch { context.addIssue({ code: "custom", message: "Expected a JSON object of material IDs" }); }
});
const jsonError = z.string().superRefine((value, context) => {
  try { if (!runError.safeParse(JSON.parse(value)).success) throw new Error(); }
  catch { context.addIssue({ code: "custom", message: "Expected a JSON run error" }); }
});

export const GraphRunInput = z.object({
  confirm_publish: z.boolean().optional(), retry_distribution_run_id: id.optional(),
  retry_platforms: z.array(ChannelPlatform).optional(), randomize_seed: z.boolean().optional(),
}).strict();
export const GraphRunResult = z.object({ node_run_id: id, status: runStatus, graph_revision: revision, inputs: materials, outputs: materials }).strict();
export const GraphRunRecordResponse = z.object({ node_run_id: id, project_id: id, node_id: id, graph_revision: revision, node_hash: id,
  status: runStatus, inputs_json: jsonMaterials, outputs_json: jsonMaterials, error_json: jsonError.nullable(), created_at: id, finished_at: id.nullable() }).strict();
export const GraphRunLatestResponse = z.object({ node_run_id: id, status: runStatus, outputs: materials, stale: z.boolean() }).strict().nullable();
export const GraphRunHistoryResponse = z.object({ runs: z.array(z.object({ node_run_id: id, node_id: id, node_title: z.string(), status: runStatus,
  created_at: id, finished_at: id.nullable(), graph_revision: revision, inputs: materials, outputs: materials,
  error: runError.nullable(), gate_decision: z.string().nullable() }).strict()) }).strict();
export const GraphNodeRunChoicesResponse = z.object({ runs: z.array(z.object({ node_run_id: id, created_at: id, outputs: materials, selected: z.boolean() }).strict()) }).strict();
export const GateResolveInput = z.object({ report_material_id: id, candidate_material_id: id, decision: z.enum(["approve", "reject"]),
  reason: z.string().trim().min(1), confirmed: z.boolean() }).strict();
export const GateResolveResponse = GateResolveInput.pick({ report_material_id: true, candidate_material_id: true, decision: true }).extend({ review_id: id }).strict();
export const StylistApplyInput = z.object({ output_port: z.enum(["outfit_1", "outfit_2", "hair_1", "hair_2"]), material_id: id, confirmed: z.boolean() }).strict();
export const StylistApplyResponse = z.object({ selection_id: id, subject_id: id, subject_version: z.number().int().positive(), material_id: id }).strict();
const writerTarget = z.enum(["text", "storyboard", "timeline"]);
export const WriterPreviewInput = z.object({ target: writerTarget }).strict();
export const WriterApplyInput = WriterPreviewInput.extend({ candidate_node_id: id, base_revision: revision,
  preview_token: z.string().regex(/^[a-f0-9]{64}$/), confirmed: z.boolean() }).strict();
export const WriterPreviewResponse = z.object({ base_revision: revision, preview_token: id, target: writerTarget, proposed_node: GraphNode,
  script_material_id: id, summary: z.string(), shot_count: z.number().int().nonnegative() }).strict();
export const WriterApplyResponse = z.object({ revision, node_id: id, script_material_id: id }).strict();
export const DirectorApplyInput = z.object({ proposed_node_ids: z.object({ script: id, image: id, timeline: id }).strict(),
  base_revision: revision, preview_token: z.string().regex(/^[a-f0-9]{64}$/), confirmed: z.boolean() }).strict();
export const DirectorPreviewResponse = z.object({ base_revision: revision, preview_token: id, proposed_nodes: z.array(GraphNode),
  plan_material_id: id, script_material_id: id, timeline_material_id: id, estimated_gpu_minutes: z.number().nonnegative(),
  task_count: z.number().int().nonnegative(), summary: z.string() }).strict();
export const DirectorApplyResponse = z.object({ revision, node_ids: z.array(id), script_material_id: id, plan_material_id: id }).strict();
export const GraphDeliveryPreflightResponse = z.object({ ok: z.boolean(), media: z.object({ material_id: id, mime_type: id,
  size_bytes: z.number().int().nonnegative(), width: z.number().positive(), height: z.number().positive(), duration_seconds: z.number().nonnegative() }).strict(),
  checks: z.array(z.object({ platform: ChannelPlatform, account_ready: z.boolean(), issues: z.array(z.string()) }).strict()) }).strict();
