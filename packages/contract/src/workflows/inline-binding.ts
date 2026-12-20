import { z } from 'zod';

const id = z.string().trim().min(1).max(160), hash = z.string().regex(/^[a-f0-9]{64}$/);
/**
 * Where a binding runs: one of the two RunningHub sites, or this machine's own ComfyUI (`local`). A local binding is always an inline binding (the platform's canonical
 * graph compiled for the local node catalog): it has no carrier workflow id, and it is qualified by one successful local run like a site binding is by a site run.
 */
export const ExecutionTarget = z.enum(['cn', 'international', 'local']);
export type ExecutionTarget = z.infer<typeof ExecutionTarget>;
const region = ExecutionTarget;

/**
 * The target-dependent part of an image or video binding in a configuration file: a local binding is inline with its graph and has no cloud workflow id; a site binding
 * names its cloud workflow id (the saved workflow, or the inline carrier). Kept out of the (strict) binding objects so their `.shape` stays usable.
 */
export function bindingTargetIssues(binding: { region: ExecutionTarget; cloud_workflow_id?: string | undefined; submit_mode?: 'inline' | undefined; saved_api_graph?: unknown }, ctx: z.RefinementCtx): void {
  if (binding.region === 'local') {
    if (binding.submit_mode !== 'inline') ctx.addIssue({ code: 'custom', path: ['submit_mode'], message: '本机绑定必须是 inline（平台原件图按本机节点目录编译）' });
    if (!binding.saved_api_graph) ctx.addIssue({ code: 'custom', path: ['saved_api_graph'], message: '本机绑定必须带平台原件图' });
    if (binding.cloud_workflow_id !== undefined) ctx.addIssue({ code: 'custom', path: ['cloud_workflow_id'], message: '本机绑定没有载体工作流 ID' });
  } else if (binding.cloud_workflow_id === undefined) ctx.addIssue({ code: 'custom', path: ['cloud_workflow_id'], message: '站点绑定必须有 cloud_workflow_id' });
}

/**
 * Clone an image or video binding onto a site as an inline binding (docs/plans/portable-runninghub-workflows-20261110.md): the platform's canonical graph of the
 * source binding is copied (unchanged, or replaced by `replacement_graph`), the site and the carrier workflow change, and the new binding waits for one real successful run of that site.
 *  - `dry_run` (default true): compile the graph for the target site and show the binding that would be written; nothing is saved.
 *  - `dry_run: false` without `proof_node_run_id`: save the binding as pending (no qualification yet, never ready). With `probe_node`, also prepare the one node whose
 *    run will qualify it, in that test project (the only way to prepare a pending binding); then quote and submit it like any paid node.
 *  - `replacement_graph`: a corrected API-format graph that becomes the new binding's canonical graph instead of the source's (for example a delisted node swapped for
 *    platform nodes). Every node the source's io_schema (and a video's geometry) binds must keep its id and class_type, and a bound widget input must still exist; the rest may change.
 *    `replacement_ports` moves named input ports onto other nodes first (the binding's io_schema and UI document follow), so a bound site-only node can be dropped too.
 *    `replacement_new_inputs` then adds input ports the source never had (a plain text or number input of the replacement graph), for example the prompt of a video route whose auto-describe node is gone.
 *  - `dry_run: false` with `proof_node_run_id`: the successful inline run of this site and graph becomes the binding's qualification.
 *  - `region: 'local'` clones onto this machine's ComfyUI: the graph is compiled against the local node catalog (read-only), there is no carrier, and the qualifying run is a free
 *    local run (no paid gate, no `--confirm`); its receipt is the direct ComfyUI receipt, not a RunningHub task.
 */
export const InlineBindingInput = z.object({
  kind: z.enum(['image', 'video']),
  from_binding_id: id,
  region,
  /** The workflow id the site asks for next to the graph; default: the registry's `compiled_inline.carriers[region]`. Must be registered on that site. Omitted for `region: 'local'`. */
  carrier_workflow_id: z.string().regex(/^\d{12,25}$/).optional(),
  binding_id: id, title: id,
  /** A corrected canonical graph (API format) for the new binding; the SHA-256 of its JSON text is the binding's qualification digest. Omitted: the source's graph is copied unchanged. */
  replacement_graph: z.record(z.string(), z.object({ class_type: z.string(), inputs: z.record(z.string(), z.unknown()) }).passthrough()).optional(),
  /**
   * With `replacement_graph` only: move widget-bound input ports onto another node of the replacement graph (for example off a site-only node the replacement drops).
   * Key: a source input port; value: the replacement node and its plain (not linked) input that receives the port value. Port names, types and directions never change.
   */
  replacement_ports: z.record(z.string(), z.object({ node_id: z.number().int().nonnegative(), input: z.string().trim().min(1).max(120) }).strict()).optional(),
  /**
   * With `replacement_graph` only: add NEW widget-bound input ports (the source binding has no such port; `replacement_ports` only moves existing ones). Key: the new port name;
   * value: the replacement node and its plain (not linked) input the port writes, whose current value has the port's type (it is the fallback when `default` is not given).
   * The binding's io_schema and UI document follow, so the executor resolves the named field. `role: 'prompt'` (video bindings only) makes the port the binding's `prompt_port`
   * and sets `prompt_mode: 'direct'`: the caller's text goes straight into that input (for example H3's own prompt field after an auto-describe node was dropped).
   * Applied after `replacement_ports`.
   */
  replacement_new_inputs: z.record(z.string(), z.object({
    node_id: z.number().int().nonnegative(), input: z.string().trim().min(1).max(120),
    type: z.enum(['scalar.text', 'scalar.number']), label: z.string().trim().min(1).max(120).optional(), required: z.boolean().default(true),
    default: z.union([z.string(), z.number().finite()]).optional(), role: z.literal('prompt').optional(),
  }).strict()).optional(),
  proof_node_run_id: id.optional(),
  /** Prepare the qualifying node in this (image or video workspace) test project: `input` is that workspace's prepare input; its binding_id is the new binding. */
  probe_node: z.object({ project_id: id, input: z.record(z.string(), z.unknown()) }).strict().optional(),
  dry_run: z.boolean().default(true),
}).strict().superRefine((input, ctx) => {
  if (input.region === 'local' && input.carrier_workflow_id !== undefined) ctx.addIssue({ code: 'custom', path: ['carrier_workflow_id'], message: 'region: local 没有载体工作流，去掉 carrier_workflow_id' });
});
export type InlineBindingInput = z.infer<typeof InlineBindingInput>;

export const InlineBindingProblem = z.object({ code: z.string(), node_id: z.string(), class_type: z.string(), input: z.string().optional(), detail: z.string(), suggestions: z.array(z.string()).optional() }).strict();
export const InlineBindingPreview = z.object({
  binding: z.record(z.string(), z.unknown()),
  config_file: z.enum(['workbench-images.json', 'workbench-videos.json']),
  /** The carrier workflow the site asks for; null for a local binding (it has none). */
  carrier_workflow_id: z.string().regex(/^\d{12,25}$/).nullable(),
  /** Where the binding runs: the site, or `local`. Optional so an older Runtime's preview still parses. */
  target: ExecutionTarget.optional(),
  /** The compile plan for the target site (resource rewrites, filled defaults, what the catalog cannot verify); null when the graph does not compile. */
  compile_plan: z.record(z.string(), z.unknown()).nullable(),
  compile_problems: InlineBindingProblem.array(),
  canonical_graph_sha256: hash,
  /** True only with a verified successful run of this site and graph and a clean compile. */
  qualified: z.boolean(),
  saved: z.boolean(),
  generation_submitted: z.literal(false),
  probe: z.object({ steps: z.array(z.string()) }).strict(),
  /** Set when `probe_node` prepared the qualifying node; quote and submit it with acp paid quote / acp graph job-submit. */
  probe_node: z.object({ project_id: id, node_id: id, graph_revision: z.number().int().nonnegative(), binding_id: id }).strict().nullable(),
  next: z.string(),
}).strict();
export type InlineBindingPreview = z.infer<typeof InlineBindingPreview>;
