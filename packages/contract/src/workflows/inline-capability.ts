import { z } from 'zod';

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const id = z.string().trim().min(1).max(200);

/**
 * The platform capabilities that run their own canonical graph inline (docs/plans/portable-runninghub-workflows-20261110.md, phase 2): region edit, MV H3 shots, H3 singing,
 * drama-SOP stages. A capability has one canonical graph and one entry per target site; the entry is `qualified` once a real successful inline run of that site and graph
 * exists (the receipt is the evidence, nothing is copied into a config file), `drift` when the graph now compiles to another plan than in that run, `pending` before the
 * first run, and `blocked` when the carrier, the inline switch or the compile rules refuse it. A capability that is not `qualified` on a site keeps running its
 * saved-id route there.
 */
export const InlineCapabilityKind = z.enum(['region_edit', 'mv_shot', 'singing', 'sop_stage', 'music_plan', 'music_instrumental']);
export type InlineCapabilityKind = z.infer<typeof InlineCapabilityKind>;
export const InlineCapabilityState = z.enum(['qualified', 'pending', 'drift', 'blocked']);
export type InlineCapabilityState = z.infer<typeof InlineCapabilityState>;

export const InlineCapabilityProblem = z.object({ code: z.string(), node_id: z.string(), class_type: z.string(), input: z.string().optional(), detail: z.string() }).strict();

export const InlineCapabilityEntry = z.object({
  kind: InlineCapabilityKind,
  /** What a node's `runninghub_inline_graph_ref.binding_id` and its receipt name. */
  binding_id: id,
  /** The function the entries of every site share. */
  logical_id: id,
  /** Where the entry runs: a RunningHub site, or `local` (this machine's ComfyUI: no carrier, free, outside the paid gate). */
  site: z.enum(['cn', 'international', 'local']),
  title: id,
  state: InlineCapabilityState,
  ready: z.boolean(),
  reason: z.string(),
  /** The registry's inline carrier on this site (the workflow id the site asks for next to the graph); null when none is configured, and always null for `local`. */
  carrier_workflow_id: z.string().nullable(),
  /** SHA-256 of the canonical graph's JSON text: what a prepared node pins as `expected_provider_prompt_sha256`. */
  expected_provider_prompt_sha256: hash,
  /** Key-order independent hash of the canonical graph: what receipts record as `canonical_graph_sha256`. */
  canonical_graph_sha256: hash,
  /** The plan today's compile rules and the site's node catalog give; null when the graph does not compile (see compile_problems). */
  compile_plan_sha256: hash.nullable(),
  compile_problems: InlineCapabilityProblem.array(),
  /** The newest succeeded inline run of this site and graph with the plan above; for `drift` the newest one with any plan. */
  qualification: z.object({ node_run_id: id, external_task_id: id, observed_at: z.string(), compile_plan_sha256: hash }).strict().nullable(),
  probe: z.object({ summary: z.string(), parameters: z.record(z.string(), z.unknown()), command: z.string(),
    /** For a capability with no prepare command of its own (singing): the `workflows create` request that registers the workflow, the node to install (replace the workflow id and revision) and what to connect to it. */
    workflow_create: z.object({ method: z.literal('POST'), path: z.string(), body: z.record(z.string(), z.unknown()) }).strict().optional(), node_template: z.record(z.string(), z.unknown()).optional(),
    material_ports: z.array(z.object({ port: z.string(), type: z.string(), note: z.string() }).strict()).optional(), steps: z.array(z.string()).optional() }).strict(),
}).strict();
export type InlineCapabilityEntry = z.infer<typeof InlineCapabilityEntry>;

export const InlineCapabilityCatalog = z.object({ capabilities: InlineCapabilityEntry.array() }).strict();
export type InlineCapabilityCatalog = z.infer<typeof InlineCapabilityCatalog>;

/** Optional filters of the status query (query string on the route, flags on the command). */
export const InlineCapabilityQuery = z.object({ kind: InlineCapabilityKind.optional(), site: z.enum(['cn', 'international', 'local']).optional(), binding_id: id.optional() }).strict();
export type InlineCapabilityQuery = z.infer<typeof InlineCapabilityQuery>;
