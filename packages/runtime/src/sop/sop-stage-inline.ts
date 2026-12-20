import { GraphNode, PlatformError, type SopCloudInlineRoute, type SopCloudPlan } from '@acp/contract';
import { SOP_STAGE_IDS, isSopStageId, sopStageWorkflowResources, type SopStageId } from '@acp/adapter-comfyui';
import { capabilityInlineBindings, findCapabilityBinding, graphCanonicalSha256, graphJsonSha256, sopStageInlineBindingId, type CapabilityInlineBinding, type CapabilitySite } from '../execution/capability-inline-graphs.ts';
import { snapshotHash } from '../execution/json-snapshot.ts';

/**
 * The inline route of the drama-SOP cloud stages (docs/portable-workflows-inline-capabilities.md section 4). A stage task of a cloud plan used to name the workflow saved on
 * the cn site; it can now run the platform's own canonical stage graph compiled for either RunningHub site. This module is the one place that
 *  - chooses the route of a task from the requested submit mode and what the Runtime says about the stage binding on the site (`chooseSopStageRoute`),
 *  - builds the inline task node and its route record (`sopStageInlineNode`),
 *  - re-checks a task of a frozen v2 plan against the catalog before the producer submits anything (`verifySopInlineTask`).
 * Plan builders and the producer both use it; nothing here reads a database or talks to a provider.
 */
export const SOP_SUBMIT_MODES = ['auto', 'saved_id', 'inline', 'inline_probe'] as const;
export type SopSubmitMode = (typeof SOP_SUBMIT_MODES)[number];

/** The part of the Runtime's capability entry (`workflows inline-capabilities`) a plan builder needs. */
export interface SopInlineEntry {
  binding_id: string; site: CapabilitySite; state: 'qualified' | 'pending' | 'drift' | 'blocked'; ready: boolean; reason: string;
  carrier_workflow_id: string | null; expected_provider_prompt_sha256: string; canonical_graph_sha256: string; compile_plan_sha256: string | null;
  qualification?: { external_task_id: string } | null;
}
export type SopStageRoute = { route: 'saved_id' } | { route: 'inline'; mode: 'qualified' | 'probe'; entry: SopInlineEntry };

const code = (name: string, detail: string): never => { throw new Error(`${name}: ${detail}`); };
export function parseSopSubmitMode(value: unknown): SopSubmitMode {
  if (value === undefined) return 'saved_id';
  if (typeof value !== 'string' || !(SOP_SUBMIT_MODES as readonly string[]).includes(value)) return code('SOP_STAGE_SUBMIT_MODE_INVALID', `submit_mode 只能是 ${SOP_SUBMIT_MODES.join('、')}`);
  return value as SopSubmitMode;
}

/**
 * The route of one task. `saved` says the caller has a saved workflow for it (the legacy input). `auto` takes the inline route only while the Runtime reports the stage
 * qualified on the site and otherwise the saved workflow; `inline` insists on a qualified route; `inline_probe` is the explicit qualification run: it is allowed while the route
 * is pending or drifted (never while it is blocked) and is never chosen by `auto`.
 */
export function chooseSopStageRoute(args: { stage: SopStageId; site: CapabilitySite; mode: SopSubmitMode; entry: SopInlineEntry | undefined; saved: boolean }): SopStageRoute {
  const { stage, site, mode, entry, saved } = args;
  if (entry && (entry.binding_id !== sopStageInlineBindingId(stage, site) || entry.site !== site)) return code('SOP_STAGE_INLINE_ENTRY_MISMATCH', `能力条目 ${entry.binding_id} 不是 ${stage} 在 ${site} 站的绑定`);
  const savedOrRefuse = (why: string): SopStageRoute => saved ? { route: 'saved_id' } : code('SOP_STAGE_NO_ROUTE', `${stage} 在 ${site} 站没有可用路线：${why}`);
  if (mode === 'saved_id') return savedOrRefuse('没有提供已保存工作流');
  if (!entry) return mode === 'auto' ? savedOrRefuse('Runtime 没有这个阶段图的内联条目') : code('SOP_STAGE_INLINE_UNAVAILABLE', `${stage} 在 ${site} 站没有内联条目（先运行 acp workflows inline-capabilities --kind sop_stage --site ${site} 并把结果交给计划构建）`);
  if (entry.ready) return { route: 'inline', mode: 'qualified', entry };
  if (mode === 'auto') return savedOrRefuse(`内联路线尚未资格化（${entry.state}：${entry.reason}）`);
  if (mode === 'inline_probe') {
    if (entry.state === 'blocked') return code('SOP_STAGE_INLINE_BLOCKED', `${stage} 在 ${site} 站的内联路线不可用：${entry.reason}`);
    return { route: 'inline', mode: 'probe', entry };
  }
  return code('SOP_STAGE_INLINE_NOT_QUALIFIED', `${stage} 在 ${site} 站的内联路线还不能用（${entry.state}）：${entry.reason}；用 inline_probe 做这一站的资格运行`);
}

/** The library registration of a stage must be the stage's template: the same UI document and named-port schema as the repo resource. */
export function isSopStageTemplate(stage: SopStageId, workflow: { doc: Record<string, unknown>; io_schema: unknown }): boolean {
  const template = sopStageWorkflowResources(stage);
  return snapshotHash({ doc: workflow.doc, io_schema: workflow.io_schema }) === snapshotHash({ doc: template.doc, io_schema: template.io_schema });
}

export interface SopStageNodeInput {
  id: string; title: string; stage: SopStageId; site: CapabilitySite;
  entry: SopInlineEntry; mode: 'qualified' | 'probe';
  /** The project's library registration of the stage template (`workflows create` with the stage's `workflow_create.body`). */
  workflow: { workflow_id: string; revision: number; doc: Record<string, unknown>; io_schema: { inputs: Array<{ port: string; type: string; required: boolean }>; outputs: Array<{ port: string; type: string; required: boolean }> } };
  instance_overrides: Record<string, unknown>;
}

function currentBinding(stage: SopStageId, site: CapabilitySite): CapabilityInlineBinding {
  const def = findCapabilityBinding({ kind: 'sop_stage', binding_id: sopStageInlineBindingId(stage, site) });
  return def ?? code('SOP_STAGE_INLINE_BINDING_UNKNOWN', `${stage} 在 ${site} 站没有登记的内联绑定`);
}

/** The inline task node and the route record of a v2 plan. Refuses an entry that is not today's binding of this stage (a stale or forged capability file) and a library workflow that is not the stage's template. */
export function sopStageInlineNode(input: SopStageNodeInput): { node: GraphNode; route: SopCloudInlineRoute } {
  const { stage, site, entry, mode, workflow } = input, def = currentBinding(stage, site), graph = def.graph();
  const expected = graphJsonSha256(graph), canonical = graphCanonicalSha256(graph);
  if (entry.binding_id !== def.binding_id || entry.site !== site || entry.expected_provider_prompt_sha256 !== expected || entry.canonical_graph_sha256 !== canonical)
    return code('SOP_STAGE_INLINE_ENTRY_STALE', `能力条目与今天的 ${def.binding_id} 原件图不一致（原件图已变或条目不是这个绑定的）；重新读取 acp workflows inline-capabilities`);
  if (!entry.carrier_workflow_id || !/^\d{12,25}$/.test(entry.carrier_workflow_id)) return code('SOP_STAGE_INLINE_NO_CARRIER', `${def.binding_id} 没有内联载体`);
  if (entry.state === 'blocked') return code('SOP_STAGE_INLINE_BLOCKED', `${def.binding_id} 不可用：${entry.reason}`);
  if (mode === 'qualified' && (!entry.ready || !entry.qualification?.external_task_id || !entry.compile_plan_sha256)) return code('SOP_STAGE_INLINE_NOT_QUALIFIED', `${def.binding_id} 没有可引用的资格运行`);
  if (!isSopStageTemplate(stage, workflow)) return code('SOP_STAGE_WORKFLOW_NOT_TEMPLATE', `项目里登记的工作流不是 ${stage} 的模板（文档或具名端口与仓库资源不同）`);
  const route: SopCloudInlineRoute = { kind: 'sop_stage', binding_id: def.binding_id, logical_id: stage, site, mode, expected_provider_prompt_sha256: expected, canonical_graph_sha256: canonical,
    carrier_workflow_id: entry.carrier_workflow_id, compile_plan_sha256: entry.compile_plan_sha256, qualification_task_id: mode === 'qualified' ? entry.qualification!.external_task_id : null };
  const node = GraphNode.parse({ id: input.id, kind: 'workflow', title: input.title, params: {
    workflow_id: workflow.workflow_id, workflow_revision: workflow.revision, runninghub_workflow_id: entry.carrier_workflow_id, execution_backend: 'runninghub', runninghub_region: site,
    runninghub_submit_mode: 'inline', runninghub_inline_graph_ref: { kind: 'sop_stage', binding_id: def.binding_id }, expected_provider_prompt_sha256: expected, instance_overrides: input.instance_overrides },
    ports: [...workflow.io_schema.inputs.map(port => ({ name: port.port, kind: port.type, direction: 'in' as const, required: port.required })), ...workflow.io_schema.outputs.map(port => ({ name: port.port, kind: port.type, direction: 'out' as const, required: port.required }))] });
  return { node, route };
}

const refuse = (name: string): never => { throw new PlatformError('TASK_NOT_RUNNABLE', name, '核对冻结的 v2 cloud plan、仓库里的阶段原件图和项目里登记的阶段工作流；本次没有外部提交，不改计划、不自动换路线。', 409); };

/**
 * The static half of the producer's guard for one inline task of a frozen v2 plan: the route names today's binding of this stage and site, the repo graph is the one the plan
 * pinned, and the project's library workflow is the stage's template. Returns the binding so the caller can ask the Runtime for its live state. Throws before anything is created.
 */
export function verifySopInlineTask(task: SopCloudPlan['tasks'][number], workflow: { doc: Record<string, unknown>; io_schema: unknown }): CapabilityInlineBinding {
  const route = task.inline_route;
  if (!route) return refuse('SOP_CLOUD_INLINE_ROUTE_MISSING');
  const def = findCapabilityBinding({ kind: 'sop_stage', binding_id: route.binding_id });
  if (!def || def.site !== route.site || def.logical_id !== route.logical_id || !isSopStageId(def.logical_id)) return refuse('SOP_CLOUD_INLINE_BINDING_UNKNOWN');
  const graph = def.graph();
  if (graphJsonSha256(graph) !== route.expected_provider_prompt_sha256 || graphCanonicalSha256(graph) !== route.canonical_graph_sha256) return refuse('SOP_CLOUD_INLINE_GRAPH_CHANGED');
  if (!isSopStageTemplate(def.logical_id, workflow)) return refuse('SOP_CLOUD_INLINE_WORKFLOW_NOT_STAGE_TEMPLATE');
  return def;
}

/** The stage graph a saved workflow of the existing plans is, by the cn workflow id the graph was read back from. */
export function sopStageForSavedWorkflowId(cloudId: unknown): SopStageId | undefined {
  void cloudId;
  // The public snapshot ships no private saved-workflow IDs or provider bindings.
  return undefined;
}

export interface SopInlinePlanOptions {
  site: CapabilitySite;
  mode: SopSubmitMode;
  /** The entries `acp workflows inline-capabilities --kind sop_stage --site <site>` returned (every stage the plan uses). */
  entries: readonly SopInlineEntry[];
  /** The project's library registrations of the stage templates (`acp workflows get`), one per stage the plan runs inline. */
  workflows: ReadonlyArray<{ workflow_id: string; name: string; revision: number; doc: Record<string, unknown>; io_schema: SopStageNodeInput['workflow']['io_schema'] } & Record<string, unknown>>;
  /** Which stage graph a task runs; the default reads the saved cn workflow id of its node. A task with no stage keeps its saved workflow (and is refused by `inline` / `inline_probe`). */
  stageOf?: (task: SopCloudPlan['tasks'][number]) => SopStageId | undefined;
}
export interface SopInlinePlanTaskReport { task_key: string; stage: SopStageId | null; route: 'saved_id' | 'inline'; mode: 'qualified' | 'probe' | null; binding_id: string | null; state: string | null; reason: string }

/**
 * A new plan from an existing one: the same tasks, bindings, contracts and outputs, with the workflow of each task that takes the inline route replaced by the stage's template
 * workflow, the carrier of the site and the inline parameters. The input plan is never modified; the result is a different plan (different node and workflow hashes), so it is registered
 * as a new execution profile and the frozen plan keeps working exactly as before. A plan in which no task is inline comes back unchanged (still v1, same hash).
 */
export function inlineSopCloudPlan(plan: SopCloudPlan, options: SopInlinePlanOptions): { plan: SopCloudPlan; tasks: SopInlinePlanTaskReport[] } {
  const { site, mode } = options, stageOf = options.stageOf ?? ((task: SopCloudPlan['tasks'][number]) => sopStageForSavedWorkflowId(task.workflow_node.params.runninghub_workflow_id));
  const reports: SopInlinePlanTaskReport[] = [];
  const tasks = plan.tasks.map(task => {
    const stage = stageOf(task);
    if (task.inline_route) return code('SOP_STAGE_PLAN_ALREADY_INLINE', `任务 ${task.task_key} 已经是内联路线；从原来的 v1 计划构建`);
    if (!stage) {
      if (mode === 'inline' || mode === 'inline_probe') return code('SOP_STAGE_UNMAPPED', `任务 ${task.task_key} 的工作流（${String(task.workflow_node.params.runninghub_workflow_id)}）不是已知的漫剧阶段图，不能按 ${mode} 内联`);
      reports.push({ task_key: task.task_key, stage: null, route: 'saved_id', mode: null, binding_id: null, state: null, reason: '不是已知的阶段图，保持已保存工作流' });
      return task;
    }
    const entry = options.entries.find(item => item.binding_id === sopStageInlineBindingId(stage, site));
    const chosen = chooseSopStageRoute({ stage, site, mode, entry, saved: true });
    if (chosen.route === 'saved_id') {
      reports.push({ task_key: task.task_key, stage, route: 'saved_id', mode: null, binding_id: entry?.binding_id ?? null, state: entry?.state ?? null, reason: entry ? `内联路线未资格化（${entry.state}），保持已保存工作流` : '没有内联条目，保持已保存工作流' });
      return task;
    }
    const workflow = options.workflows.find(item => isSopStageTemplate(stage, item));
    if (!workflow) return code('SOP_STAGE_WORKFLOW_MISSING', `项目里没有登记 ${stage} 的模板工作流（用 probe.workflow_create.body 做 acp workflows create，再把 acp workflows get 的结果交给计划构建）`);
    const params = task.workflow_node.params, overrides = (params.instance_overrides ?? {}) as Record<string, unknown>, inputs = new Set(workflow.io_schema.inputs.map(port => port.port));
    for (const name of [...Object.keys(overrides), ...task.input_bindings.map(binding => binding.port)]) if (!inputs.has(name)) return code('SOP_STAGE_PORT_UNKNOWN', `任务 ${task.task_key} 的端口或覆盖参数 ${name} 不在 ${stage} 模板的具名输入里`);
    // `repair_base` is fed by the task's own frozen old storyboard (`task.repair_base`), not by a parent binding.
    const unbound = workflow.io_schema.inputs.filter(port => port.required && !Object.hasOwn(overrides, port.port) && !task.input_bindings.some(binding => binding.port === port.port) && !(port.port === 'repair_base' && task.repair_base)).map(port => port.port);
    if (unbound.length) return code('SOP_STAGE_PORT_UNBOUND', `任务 ${task.task_key} 没有给 ${stage} 模板的必填输入赋值：${unbound.join('、')}`);
    for (const port of task.workflow_node.ports) {
      const next = [...workflow.io_schema.inputs.map(item => ({ ...item, direction: 'in' })), ...workflow.io_schema.outputs.map(item => ({ ...item, direction: 'out' }))].find(item => item.port === port.name && item.direction === port.direction);
      if (!next || next.type !== port.kind) return code('SOP_STAGE_PORT_MISMATCH', `任务 ${task.task_key} 的端口 ${port.name}(${port.kind}) 与 ${stage} 模板不一致`);
    }
    const { node, route } = sopStageInlineNode({ id: task.workflow_node.id, title: task.workflow_node.title, stage, site, entry: chosen.entry, mode: chosen.mode, workflow, instance_overrides: overrides });
    reports.push({ task_key: task.task_key, stage, route: 'inline', mode: chosen.mode, binding_id: route.binding_id, state: chosen.entry.state, reason: chosen.mode === 'qualified' ? '本站已有该图的成功运行' : '资格运行（inline_probe）：这个任务就是该站该图的探测' });
    return { ...task, workflow_node: node, workflow_sha256: snapshotHash(workflow), inline_route: route };
  });
  if (!tasks.some(task => task.inline_route)) return { plan, tasks: reports };
  return { plan: { ...plan, schema: 'drama-sop-cloud-plan-v2' as const, tasks }, tasks: reports };
}

/** Every stage graph binding of both sites, for tooling that lists what a plan can name. */
export function sopStageBindings(): readonly CapabilityInlineBinding[] { return capabilityInlineBindings().filter(def => def.kind === 'sop_stage'); }
export { SOP_STAGE_IDS };
