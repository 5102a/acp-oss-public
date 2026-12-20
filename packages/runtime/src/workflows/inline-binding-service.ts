import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ImageBindingConfig, InlineBindingInput, InlineBindingPreview, PlatformError, VideoBindingConfig, VideoExecutionBinding, type GraphNode, type WorkflowIOSchema } from '@acp/contract';
import { RunningHubWorkflowOwnershipRejectedError, canonicalGraphSha256, compilePlanSha256, compiledInlineCarrier, type RunningHubWorkflowPrompt } from '@acp/adapter-runninghub';
import { defaultRunningHubClient, type RunningHubClientResolver } from '../execution/runninghub-sites.ts';
import { snapshotHash } from '../execution/json-snapshot.ts';
import { assertRunningHubFrozenRequest } from '../execution/workflow-runner-cloud.ts';
import { inlineCompilePreview } from '../execution/runninghub-inline.ts';
import { inlineUploadInputs, localCatalogSource, type LocalCatalogSource } from '../execution/local-inline.ts';
import { localGpuEnabled } from '../system/local-gpu.ts';
import { runtimeConfigDir } from '../system/runtime-config-dir.ts';
import { imageBindingDefinitionSha256, type ImageWorkspaceService } from '../features/image/workspace-service.ts';
import { validateVideoBinding, videoBindingDefinitionSha256 } from '../features/video/workbench/video-binding.ts';
import type { VideoWorkspaceService } from '../features/video/workbench/video-workspace-service.ts';
import type { RuntimeService } from '../store.ts';

const conflict = (message: string): never => { throw new PlatformError('GRAPH_CONFLICT', message, '保留现有绑定；核对源绑定、站点载体和成功运行证据，再预览。', 409); };
const sha = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');
type Qualification = { external_task_id: string | null; provider_prompt_sha256: string; output_sha256: string | null; observed_at: string; compile_plan_sha256?: string };
type ApiGraph = Record<string, { class_type: string; inputs: Record<string, unknown> }>;
type SourceBinding = { binding_id: string; region: string; saved_api_graph?: unknown; qualification: Qualification; doc: Record<string, unknown>; io_schema: WorkflowIOSchema; geometry?: unknown; prompt_port?: string };

/**
 * Why `replacement` cannot stand in for the source binding's graph, every problem once. The binding's ports (and a video's geometry) are tied to graph nodes by id:
 * each such node must keep its id and class_type in the replacement, and a widget-bound input must still be on it. Nodes nothing refers to may change freely.
 */
function replacementProblems(source: Pick<SourceBinding, 'doc' | 'io_schema' | 'geometry'>, original: ApiGraph, replacement: ApiGraph): string[] {
  const problems: string[] = [], add = (text: string) => { if (!problems.includes(text)) problems.push(text); };
  const uiNodes = (Array.isArray(source.doc.nodes) ? source.doc.nodes : []) as Array<{ id: number | string; type?: string; inputs?: Array<{ name: string; widget?: { name?: string } }>; widgets_values_named?: Record<string, unknown> }>;
  /** The replacement node a binding refers to, or undefined (the problem is recorded) when it is missing or of another class. */
  const boundNode = (who: string, id: string, classType: string | undefined) => {
    const node = Object.hasOwn(replacement, id) ? replacement[id] : undefined;
    if (!node) add(`${who}绑定的节点 ${id} 在替换图里不存在`);
    else if (classType !== undefined && node.class_type !== classType) add(`${who}绑定的节点 ${id} 的类型应为 ${classType}，替换图里是 ${node.class_type}`);
    else return node;
    return undefined;
  };
  for (const [side, ports] of [['输入', source.io_schema.inputs], ['输出', source.io_schema.outputs]] as const) for (const port of ports) {
    const id = String(port.bind.node_id), who = `${side}端口 ${port.port} `;
    const node = boundNode(who, id, Object.hasOwn(original, id) ? original[id]!.class_type : undefined);
    if (!node || port.bind.kind !== 'widget') continue;
    // The same field the executor resolves for this port (cloudWorkflowField): the named widget of the source's own UI document.
    const ui = uiNodes.find(entry => String(entry.id) === id), widgets = (ui?.inputs ?? []).filter(entry => entry.widget), index = port.bind.widget_index;
    const name = widgets[index]?.widget?.name ?? widgets[index]?.name ?? Object.keys(ui?.widgets_values_named ?? {})[index];
    if (!name) add(`${who}在源绑定的界面文档里找不到第 ${index} 个 widget 的名字，无法核对替换图`);
    else if (!Object.hasOwn(node.inputs, name)) add(`${who}绑定的输入 ${id}.${name} 在替换图里不存在`);
  }
  if (source.geometry && typeof source.geometry === 'object') for (const [axis, part] of Object.entries(source.geometry)) {
    if (!part || typeof part !== 'object' || !('node_id' in part)) continue;
    const { node_id, class_type, field } = part as { node_id: string; class_type: string; field: string };
    const node = boundNode(`视频尺寸 geometry.${axis} `, String(node_id), class_type);
    if (node && !Object.hasOwn(node.inputs, field)) add(`视频尺寸 geometry.${axis} 的输入 ${node_id}.${field} 在替换图里不存在`);
  }
  return problems;
}

type UiNode = { id: number | string; type?: string; inputs?: Array<{ name: string; widget?: { name?: string } }>; widgets_values_named?: Record<string, unknown>; [key: string]: unknown };
const isLinkValue = (value: unknown) => Array.isArray(value) && value.length === 2 && (typeof value[0] === 'string' || typeof value[0] === 'number') && typeof value[1] === 'number';

/**
 * The source binding's io_schema and UI document with `moves` applied: each named widget-bound input port is bound to `input` of replacement node `node_id`, and the UI
 * document gets (or extends) that node's entry so the executor resolves the same named field (cloudWorkflowField). Refuses with every problem at once.
 */
function rebindPorts(source: Pick<SourceBinding, 'doc' | 'io_schema'>, replacement: ApiGraph, moves: NonNullable<InlineBindingInput['replacement_ports']>): { doc: Record<string, unknown>; io_schema: WorkflowIOSchema } {
  const problems: string[] = [], doc = structuredClone(source.doc), io = structuredClone(source.io_schema);
  const nodes = (Array.isArray(doc.nodes) ? doc.nodes : (doc.nodes = [])) as UiNode[];
  for (const [portName, target] of Object.entries(moves)) {
    const port = io.inputs.find(entry => entry.port === portName), id = String(target.node_id), node = Object.hasOwn(replacement, id) ? replacement[id] : undefined;
    if (!port) { problems.push(`replacement_ports.${portName} 不是源绑定的输入端口`); continue; }
    if (port.bind.kind !== 'widget') { problems.push(`输入端口 ${portName} 不是 widget 绑定，不能改绑`); continue; }
    if (!node) { problems.push(`输入端口 ${portName} 要改绑的节点 ${id} 在替换图里不存在`); continue; }
    if (!Object.hasOwn(node.inputs, target.input)) { problems.push(`输入端口 ${portName} 要改绑的输入 ${id}.${target.input} 在替换图里不存在`); continue; }
    if (isLinkValue(node.inputs[target.input])) { problems.push(`输入端口 ${portName} 要改绑的输入 ${id}.${target.input} 是连线，须在替换图里改成普通值`); continue; }
    let ui = nodes.find(entry => String(entry.id) === id);
    if (ui && ui.type !== node.class_type) { problems.push(`界面文档里节点 ${id} 的类型是 ${String(ui.type)}，替换图里是 ${node.class_type}`); continue; }
    if (!ui) { ui = { id: target.node_id, type: node.class_type, inputs: [], widgets_values_named: {} }; nodes.push(ui); }
    const inputs = ui.inputs ?? (ui.inputs = []);
    if (!inputs.some(entry => entry.widget && (entry.widget.name ?? entry.name) === target.input)) inputs.push({ name: target.input, widget: { name: target.input } });
    const named = ui.widgets_values_named ?? (ui.widgets_values_named = {});
    if (!Object.hasOwn(named, target.input)) named[target.input] = structuredClone(node.inputs[target.input]);
    port.bind = { kind: 'widget', node_id: target.node_id, widget_index: inputs.filter(entry => entry.widget).findIndex(entry => (entry.widget!.name ?? entry.name) === target.input) };
  }
  if (problems.length) conflict(`replacement_ports 不能应用（${problems.length} 处）：${problems.join('；')}`);
  return { doc, io_schema: io };
}

/**
 * The binding's io_schema and UI document with NEW widget-bound input ports added (`replacement_new_inputs`): each binds a plain input of a replacement node, and the UI
 * document gets (or extends) that node's entry exactly as rebindPorts does, so the executor resolves the same named field (cloudWorkflowField). `role: 'prompt'` also
 * returns the video binding fields that make the port its prompt (`prompt_port`, `prompt_mode: 'direct'`). Refuses with every problem at once.
 */
function addInputs(source: Pick<SourceBinding, 'doc' | 'io_schema'> & { prompt_port?: unknown }, replacement: ApiGraph, adds: NonNullable<InlineBindingInput['replacement_new_inputs']>, kind: 'image' | 'video'):
  { doc: Record<string, unknown>; io_schema: WorkflowIOSchema; roles: { prompt_port?: string; prompt_mode?: 'direct' } } {
  const problems: string[] = [], doc = structuredClone(source.doc), io = structuredClone(source.io_schema), roles: { prompt_port?: string; prompt_mode?: 'direct' } = {};
  const nodes = (Array.isArray(doc.nodes) ? doc.nodes : (doc.nodes = [])) as UiNode[];
  // `node.input` pairs already taken by a port (the field the executor resolves for it), so one input is never written by two ports.
  const taken = new Map<string, string>();
  for (const port of io.inputs) {
    if (port.bind.kind !== 'widget') continue;
    const ui = nodes.find(entry => String(entry.id) === String(port.bind.node_id)), widgets = (ui?.inputs ?? []).filter(entry => entry.widget);
    const name = widgets[port.bind.widget_index]?.widget?.name ?? widgets[port.bind.widget_index]?.name ?? Object.keys(ui?.widgets_values_named ?? {})[port.bind.widget_index];
    if (name) taken.set(`${port.bind.node_id}.${name}`, port.port);
  }
  const prompts = Object.entries(adds).filter(([, spec]) => spec.role === 'prompt');
  if (prompts.length > 1) problems.push(`replacement_new_inputs 只能有一个 role:'prompt' 端口，现在有 ${prompts.length} 个（${prompts.map(([name]) => name).join('、')}）`);
  for (const [portName, spec] of Object.entries(adds)) {
    const where = `replacement_new_inputs.${portName}`, id = String(spec.node_id), node = Object.hasOwn(replacement, id) ? replacement[id] : undefined;
    const known = io.inputs.some(entry => entry.port === portName) ? '输入' : io.outputs.some(entry => entry.port === portName) ? '输出' : undefined;
    if (known) { problems.push(`${where} 已是源绑定的${known}端口，不能新增（移动已有端口用 replacement_ports）`); continue; }
    if (spec.default !== undefined && typeof spec.default !== (spec.type === 'scalar.number' ? 'number' : 'string')) problems.push(`${where} 的 default 类型与端口类型 ${spec.type} 不符`);
    if (spec.role === 'prompt') {
      if (kind !== 'video') problems.push(`${where} 的 role:'prompt' 只用于视频绑定`);
      else if (source.prompt_port !== undefined) problems.push(`${where} 的 role:'prompt' 不能用：源绑定已有提示词端口 ${String(source.prompt_port)}`);
      if (spec.type !== 'scalar.text') problems.push(`${where} 的 role:'prompt' 端口类型须为 scalar.text`);
    }
    if (!node) { problems.push(`${where} 要绑定的节点 ${id} 在替换图里不存在`); continue; }
    if (!Object.hasOwn(node.inputs, spec.input)) { problems.push(`${where} 要绑定的输入 ${id}.${spec.input} 在替换图里不存在`); continue; }
    const value = node.inputs[spec.input];
    if (isLinkValue(value)) { problems.push(`${where} 要绑定的输入 ${id}.${spec.input} 是连线，须在替换图里改成普通值`); continue; }
    if (typeof value !== (spec.type === 'scalar.number' ? 'number' : 'string')) problems.push(`${where} 要绑定的输入 ${id}.${spec.input} 的当前值不是${spec.type === 'scalar.number' ? '数字' : '字符串'}，与端口类型 ${spec.type} 不符`);
    const by = taken.get(`${id}.${spec.input}`);
    if (by !== undefined) { problems.push(`${where} 要绑定的输入 ${id}.${spec.input} 已被端口 ${by} 绑定`); continue; }
    let ui = nodes.find(entry => String(entry.id) === id);
    if (ui && ui.type !== node.class_type) { problems.push(`${where} 的界面文档里节点 ${id} 的类型是 ${String(ui.type)}，替换图里是 ${node.class_type}`); continue; }
    if (!ui) { ui = { id: spec.node_id, type: node.class_type, inputs: [], widgets_values_named: {} }; nodes.push(ui); }
    const inputs = ui.inputs ?? (ui.inputs = []);
    if (!inputs.some(entry => entry.widget && (entry.widget.name ?? entry.name) === spec.input)) inputs.push({ name: spec.input, widget: { name: spec.input } });
    const named = ui.widgets_values_named ?? (ui.widgets_values_named = {});
    if (!Object.hasOwn(named, spec.input)) named[spec.input] = structuredClone(value);
    const widget_index = inputs.filter(entry => entry.widget).findIndex(entry => (entry.widget!.name ?? entry.name) === spec.input);
    io.inputs.push({ port: portName, label: spec.label ?? portName, type: spec.type, direction: 'in', required: spec.required, advanced: false,
      bind: { kind: 'widget', node_id: spec.node_id, widget_index }, ...(spec.default !== undefined ? { default: spec.default } : {}) });
    taken.set(`${id}.${spec.input}`, portName);
    if (spec.role === 'prompt') { roles.prompt_port = portName; roles.prompt_mode = 'direct'; }
  }
  if (problems.length) conflict(`replacement_new_inputs 不能应用（${problems.length} 处）：${problems.join('；')}`);
  return { doc, io_schema: io, roles };
}

/**
 * Clone an image or video binding onto a site as an inline binding (docs/plans/portable-runninghub-workflows-20261110.md): the canonical graph is copied unchanged
 * (or replaced by the caller's corrected `replacement_graph`, when it keeps every node the binding's ports are bound to), the site and the carrier change, and the new
 * binding is qualified by one real successful run of that site. Never creates a provider task: the one node it can prepare
 * (`probe_node`) is quoted and submitted through the normal paid gate.
 */
export class InlineBindingService {
  constructor(private readonly runtime: RuntimeService, private readonly images: Pick<ImageWorkspaceService, 'configuredBindings' | 'prepare'>,
    private readonly videos: Pick<VideoWorkspaceService, 'configuredBindings' | 'prepare'>, private readonly clients: RunningHubClientResolver = defaultRunningHubClient, private readonly folder?: string,
    /** Where a local clone's node catalog is read from (the Runtime's own ComfyUI by default); tests pass a fake. */
    private readonly local?: LocalCatalogSource) {}

  private configDir(): string {
    if (this.folder) return this.folder;
    const file = this.runtime.getStore().db.prepare('PRAGMA database_list').all().find(row => row.name === 'main')?.file;
    if (typeof file !== 'string' || !file) conflict('克隆内联绑定需要持久化 Runtime 数据库');
    return runtimeConfigDir(file as string);
  }

  /** The successful inline run of this site and graph, checked against the local receipt, frozen node and produced material (the same evidence as a public binding). */
  private proof(input: InlineBindingInput, binding: { io_schema: { outputs: Array<{ port: string; bind: { kind: string; node_id?: number; file_index?: number } }> } }, originalSha: string, canonicalSha: string, carrier: string): Qualification {
    const store = this.runtime.getStore(), id = input.proof_node_run_id!;
    const run = store.db.prepare('SELECT * FROM graph_node_runs WHERE node_run_id=?').get(id), provider = store.db.prepare('SELECT * FROM graph_provider_tasks WHERE node_run_id=?').get(id);
    if (!run || run.status !== 'succeeded' || !provider || provider.provider !== 'runninghub' || provider.state !== 'succeeded' || !provider.external_task_id) return conflict('绑定资格必须来自本库同一成功的节点和云端任务');
    const receipt = JSON.parse(String(provider.receipt_json)) as Record<string, any>;
    assertRunningHubFrozenRequest(receipt, String(provider.request_hash), String(provider.workflow_id), Number(provider.workflow_revision));
    if (receipt.submit_mode !== 'inline') conflict('成功回执不是内联提交，不能作为内联绑定的资格');
    if (receipt.runninghub_site?.region !== input.region || receipt.runninghub_workflow_id !== carrier || receipt.carrier_workflow_id !== carrier) conflict('成功回执的站点或载体与目标绑定不一致');
    if (receipt.provider_prompt_sha256 !== originalSha || receipt.canonical_graph_sha256 !== canonicalSha) conflict('成功回执的原件图哈希与绑定的原件图不一致');
    if (JSON.stringify(receipt.inline_graph_ref) !== JSON.stringify({ kind: input.kind, binding_id: input.binding_id })) conflict('成功回执没有引用这个绑定的原件图');
    const frozen = store.getGraphRevision(String(run.project_id), Number(run.graph_revision));
    const node: GraphNode | undefined = frozen && JSON.parse(frozen.graph_json).nodes.find((n: GraphNode) => n.id === run.node_id);
    const identity = input.kind === 'image' ? 'workbench_binding' : 'workbench_video_binding';
    if (!node || node.params.runninghub_workflow_id !== carrier || node.params.runninghub_region !== input.region || node.params.runninghub_submit_mode !== 'inline' || node.params[identity] !== input.binding_id)
      conflict('原节点没有固定本次内联绑定的站点、载体和身份');
    const output = binding.io_schema.outputs.find(port => port.port === input.kind);
    if (!output || output.bind.kind !== 'artifact') conflict(`绑定缺少 ${input.kind} 文件输出`);
    const materialId = JSON.parse(String(run.outputs_json))[input.kind];
    if (typeof materialId !== 'string') conflict(`成功回执没有 ${input.kind} 产物`);
    const material = this.runtime.getMaterialV2(materialId), bytes = this.runtime.readMaterialV2Bytes(materialId);
    if (material.project_id !== run.project_id || material.type_id !== input.kind || material.sha256 !== sha(bytes.bytes) || material.size_bytes !== bytes.bytes.length
      || this.runtime.getLineage(materialId).produced_by !== id) conflict('资格产物字节、类型、归属或血缘不一致');
    if (material.metadata_json.provider !== 'runninghub' || material.metadata_json.external_task_id !== provider.external_task_id
      || String(material.metadata_json.runninghub_node_id) !== String(output!.bind.node_id) || material.metadata_json.runninghub_file_index !== (output!.bind.file_index ?? 0)) conflict('资格产物不是本绑定选择的云端任务、文件节点和索引');
    return { external_task_id: String(provider.external_task_id), provider_prompt_sha256: originalSha, output_sha256: material.sha256, observed_at: String(run.finished_at ?? run.created_at),
      compile_plan_sha256: String(receipt.compile_plan_sha256) };
  }

  /**
   * The successful local inline run of this graph becomes the binding's qualification: the same evidence a site binding needs, read from the direct ComfyUI receipt
   * (the frozen request and its hash, the inline block with the canonical graph, the compile plan and the compiled prompt it ran), the frozen node and the produced material.
   */
  private proofLocal(input: InlineBindingInput, binding: { io_schema: { outputs: Array<{ port: string; bind: { kind: string; node_id?: number; file_index?: number } }> } }, originalSha: string, canonicalSha: string): Qualification {
    const store = this.runtime.getStore(), id = input.proof_node_run_id!;
    const run = store.db.prepare('SELECT * FROM graph_node_runs WHERE node_run_id=?').get(id), provider = store.db.prepare('SELECT * FROM graph_provider_tasks WHERE node_run_id=?').get(id);
    if (!run || run.status !== 'succeeded' || !provider || provider.provider !== 'comfyui.direct' || provider.state !== 'succeeded' || !provider.external_task_id) return conflict('本机绑定资格必须来自本库同一成功的节点和本机 ComfyUI 任务');
    const context = (JSON.parse(String(provider.receipt_json)) as { context?: Record<string, any> }).context;
    if (!context || String(provider.request_hash) !== snapshotHash(context)) return conflict('本机回执的请求摘要与冻结内容不一致');
    const inline = context.inline as Record<string, any> | undefined;
    if (!inline || inline.submit_mode !== 'inline') return conflict('成功回执不是内联提交，不能作为内联绑定的资格');
    if (inline.target !== 'local') return conflict('成功回执的目标不是本机');
    if (sha(JSON.stringify(inline.compile_plan)) !== inline.compile_plan_sha256 || sha(JSON.stringify(context.prompt)) !== inline.compiled_workflow_sha256) return conflict('本机回执的编译计划或编译后的图与其哈希不一致');
    if (inline.provider_prompt_sha256 !== originalSha || inline.canonical_graph_sha256 !== canonicalSha) return conflict('成功回执的原件图哈希与绑定的原件图不一致');
    if (JSON.stringify(inline.inline_graph_ref) !== JSON.stringify({ kind: input.kind, binding_id: input.binding_id })) return conflict('成功回执没有引用这个绑定的原件图');
    const frozen = store.getGraphRevision(String(run.project_id), Number(run.graph_revision));
    const node: GraphNode | undefined = frozen && JSON.parse(frozen.graph_json).nodes.find((n: GraphNode) => n.id === run.node_id);
    const identity = input.kind === 'image' ? 'workbench_binding' : 'workbench_video_binding';
    if (!node || node.params.inline_target !== 'local' || JSON.stringify(node.params.inline_graph_ref) !== JSON.stringify({ kind: input.kind, binding_id: input.binding_id }) || node.params[identity] !== input.binding_id
      || node.params.expected_provider_prompt_sha256 !== originalSha || Object.keys(node.params).some(key => key.startsWith('runninghub_'))) conflict('原节点没有固定本次内联绑定的本机目标和身份');
    const output = binding.io_schema.outputs.find(port => port.port === input.kind);
    if (!output || output.bind.kind !== 'artifact') conflict(`绑定缺少 ${input.kind} 文件输出`);
    const materialId = JSON.parse(String(run.outputs_json))[input.kind];
    if (typeof materialId !== 'string') conflict(`成功回执没有 ${input.kind} 产物`);
    const material = this.runtime.getMaterialV2(materialId), bytes = this.runtime.readMaterialV2Bytes(materialId);
    if (material.project_id !== run.project_id || material.type_id !== input.kind || material.sha256 !== sha(bytes.bytes) || material.size_bytes !== bytes.bytes.length
      || this.runtime.getLineage(materialId).produced_by !== id) conflict('资格产物字节、类型、归属或血缘不一致');
    const meta = material.metadata_json as Record<string, any>, source = meta.source_artifact as Record<string, unknown> | undefined;
    if (meta.provider !== 'comfyui.direct' || meta.comfy_prompt_id !== provider.external_task_id || meta.execution_target !== 'local' || meta.canonical_graph_sha256 !== canonicalSha
      || String(source?.node_id) !== String(output!.bind.node_id) || source?.file_index !== (output!.bind.file_index ?? 0)) conflict('资格产物不是本绑定选择的本机任务、文件节点和索引');
    return { external_task_id: String(provider.external_task_id), provider_prompt_sha256: originalSha, output_sha256: material.sha256, observed_at: String(run.finished_at ?? run.created_at),
      compile_plan_sha256: String(inline.compile_plan_sha256) };
  }

  /**
   * The replacement graph in the key order a stored binding has (so its SHA-256 is the one the binding is checked against when it is loaded), after every port of the
   * source binding is shown to still have its node. Refuses with all problems at once; nothing is read from a site or written here.
   */
  private replacementGraph(source: SourceBinding, sourceGraph: ApiGraph, given: NonNullable<InlineBindingInput['replacement_graph']>, moves?: InlineBindingInput['replacement_ports'],
    adds?: InlineBindingInput['replacement_new_inputs'], kind: 'image' | 'video' = 'image'):
    { graph: ApiGraph; doc: Record<string, unknown>; io_schema: WorkflowIOSchema; roles: { prompt_port?: string; prompt_mode?: 'direct' } } {
    const stored = VideoExecutionBinding.shape.saved_api_graph.safeParse(given);
    if (!stored.success) return conflict('replacement_graph 不是 API 格式的原件图（每个节点只能有 class_type、inputs、_meta）：' + stored.error.issues.slice(0, 5).map(issue => `${issue.path.join('.')} ${issue.message}`).join('；'));
    // Moved ports first: the checks below then see the binding as it will be stored.
    const moved = moves && Object.keys(moves).length ? rebindPorts(source, stored.data, moves) : { doc: source.doc, io_schema: source.io_schema };
    // New ports last: they bind inputs of the replacement graph that no source port ever wrote.
    const rebound = adds && Object.keys(adds).length ? addInputs({ ...source, ...moved }, stored.data, adds, kind) : { ...moved, roles: {} };
    const problems = replacementProblems({ ...source, doc: rebound.doc, io_schema: rebound.io_schema }, sourceGraph, stored.data);
    if (problems.length) conflict(`替换图不能替代源绑定 ${source.binding_id} 的原件图（${problems.length} 处）：${problems.join('；')}`);
    return { graph: stored.data, ...rebound };
  }

  async build(raw: unknown): Promise<InlineBindingPreview> {
    const input = InlineBindingInput.parse(raw);
    if (input.proof_node_run_id && input.probe_node) conflict('probe_node 为待资格绑定准备节点，proof_node_run_id 提交资格，两者不能同时给');
    if (input.probe_node && input.dry_run) conflict('probe_node 会保存待资格绑定并准备节点，须同时设 dry_run:false');
    if (input.probe_node && input.probe_node.input.binding_id !== undefined && input.probe_node.input.binding_id !== input.binding_id) conflict('probe_node.input.binding_id 必须省略或等于新绑定 binding_id');
    const sources: readonly SourceBinding[] = input.kind === 'image' ? this.images.configuredBindings() : this.videos.configuredBindings();
    const source = sources.find(entry => entry.binding_id === input.from_binding_id);
    if (!source) return conflict(`没有源${input.kind === 'image' ? '图片' : '视频'}绑定 ${input.from_binding_id}`);
    const sourceGraph = source.saved_api_graph as RunningHubWorkflowPrompt | undefined;
    if (!sourceGraph) return conflict('源绑定没有平台原件图 saved_api_graph，不能克隆为内联绑定');
    const sourceSha = sha(JSON.stringify(sourceGraph));
    if (sourceSha !== source.qualification.provider_prompt_sha256) conflict('源绑定的原件图与它的资格摘要不一致');
    // The graph the new binding carries: the source's, or the caller's corrected one (checked against the source's port bindings before anything else happens).
    if (input.replacement_ports && !input.replacement_graph) conflict('replacement_ports 只能和 replacement_graph 一起给');
    if (input.replacement_new_inputs && !input.replacement_graph) conflict('replacement_new_inputs 只能和 replacement_graph 一起给');
    const replaced = input.replacement_graph ? this.replacementGraph(source, sourceGraph as ApiGraph, input.replacement_graph, input.replacement_ports, input.replacement_new_inputs, input.kind) : null;
    const graph = replaced ? replaced.graph as unknown as RunningHubWorkflowPrompt : sourceGraph;
    const originalSha = graph === sourceGraph ? sourceSha : sha(JSON.stringify(graph)), canonicalSha = canonicalGraphSha256(graph);

    const configDir = this.configDir(), registry = join(configDir, 'runninghub-owned-workflows.json');
    // A local binding runs on this machine's ComfyUI: no carrier workflow, no ownership registry, no site client; the graph is compiled against the local node catalog (read-only).
    const target = input.region;
    let carrier: string | undefined, enabled = true, preview: Awaited<ReturnType<typeof inlineCompilePreview>>;
    if (target === 'local') {
      enabled = localGpuEnabled();
      const parts = replaced ?? source;
      preview = await inlineCompilePreview(this.local ?? localCatalogSource(), 'local', graph, { uploadInputs: inlineUploadInputs({ doc: parts.doc, io_schema: parts.io_schema }, graph) });
    } else {
      carrier = input.carrier_workflow_id;
      if (!carrier) {
        try { carrier = compiledInlineCarrier(registry, target); }
        catch (error) { if (error instanceof RunningHubWorkflowOwnershipRejectedError) conflict(`无法读取登记表里的内联载体：${error.reason}`); throw error; }
      }
      if (!carrier) return conflict(`${target} 站没有载体：请给 carrier_workflow_id，或在登记表 compiled_inline.carriers.${target} 里配置`);
      const client = this.clients(target);
      try { client.assertWorkflowOwnership({ workflowId: carrier }); }
      catch (error) { if (error instanceof RunningHubWorkflowOwnershipRejectedError) conflict(`载体 ${carrier} 没有在 ${target} 站登记（${error.reason}）`); throw error; }
      try { client.assertInlineSubmissionEnabled(carrier); }
      catch (error) { if (!(error instanceof RunningHubWorkflowOwnershipRejectedError)) throw error; enabled = false; }
      preview = await inlineCompilePreview(client, target, graph);
    }
    const { plan, problems } = preview;

    const { qualification: _qualification, definition_sha256: _definition, cloud_workflow_id: _carrier, supersedes: _supersedes, ...copied } = source as unknown as Record<string, unknown>;
    // A clone on the source's own site (same mode by construction) replaces it in the site choice while the clone is ready; the source stays as the fallback.
    const replaces = source.region === target ? [source.binding_id] : [];
    const definition = { ...copied, ...(replaced ? { doc: replaced.doc, io_schema: replaced.io_schema, ...replaced.roles } : {}), binding_id: input.binding_id, title: input.title, region: target, ...(carrier ? { cloud_workflow_id: carrier } : {}), submit_mode: 'inline' as const, saved_api_graph: graph, ...(replaces.length ? { supersedes: replaces } : {}) };
    const pending: Qualification = { external_task_id: null, provider_prompt_sha256: originalSha, output_sha256: null, observed_at: new Date().toISOString() };
    const draft = { ...definition, definition_sha256: input.kind === 'image' ? imageBindingDefinitionSha256(definition as never) : videoBindingDefinitionSha256(definition as never), qualification: pending };
    // The configuration file's own element schema, so a local binding must also be inline, carry its graph and have no carrier (and a site binding a carrier).
    const parsed = input.kind === 'image' ? ImageBindingConfig.shape.bindings.element.parse(draft) : VideoBindingConfig.shape.bindings.element.parse(draft);
    if (input.kind === 'video') validateVideoBinding(parsed as VideoExecutionBinding);
    const qualification = input.proof_node_run_id ? (target === 'local' ? this.proofLocal(input, parsed as never, originalSha, canonicalSha) : this.proof(input, parsed as never, originalSha, canonicalSha, carrier!)) : pending;
    const binding = { ...draft, qualification };
    const qualified = qualification.external_task_id !== null && problems.length === 0;
    const config_file = input.kind === 'image' ? 'workbench-images.json' as const : 'workbench-videos.json' as const;

    let saved = false;
    if (!input.dry_run) {
      if (problems.length) conflict(`原件图不能${target === 'local' ? '在本机 ComfyUI 上' : '为目标站点'}编译，先修正再保存：` + problems.slice(0, 5).map(problem => `${problem.code} 节点${problem.node_id}(${problem.class_type})${problem.input ? '.' + problem.input : ''}`).join('；'));
      if (!enabled) conflict(target === 'local' ? '本机 GPU 未启用（ACP_LOCAL_GPU_ENABLED），保存后这个本机绑定暂时不会就绪；先启用本机 GPU' : '登记表没有打开 compiled_inline.enabled，保存后这个绑定永远不会就绪；先打开内联提交开关');
      const path = join(configDir, config_file), schema = input.kind === 'image' ? ImageBindingConfig : VideoBindingConfig;
      const config = existsSync(path) ? schema.parse(JSON.parse(readFileSync(path, 'utf8'))) : { schema: input.kind === 'image' ? 'acp-image-bindings-v1' : 'acp-video-bindings-v1', bindings: [] };
      const old = (config.bindings as Array<{ binding_id: string; qualification: Qualification }>).find(entry => entry.binding_id === input.binding_id);
      const sameDefinition = (a: object, b: object) => snapshotHash({ ...a, qualification: null }) === snapshotHash({ ...b, qualification: null });
      // A qualified binding whose graph now compiles to another plan (INLINE_PLAN_DRIFT) may be probed again and requalified by a run with today's plan.
      const todayPlan = plan ? compilePlanSha256(plan) : null;
      const drifted = !!old && old.qualification.external_task_id !== null && old.qualification.compile_plan_sha256 !== undefined && todayPlan !== null && old.qualification.compile_plan_sha256 !== todayPlan;
      let next: unknown[] | undefined;
      if (!old) next = [...config.bindings, binding];
      // A pending binding never ran for anyone (nothing selects it), so a corrected clone may replace it; a qualified one is never overwritten.
      else if (!sameDefinition(old, binding)) { if (old.qualification.external_task_id !== null) conflict('绑定 ID 已存在且内容不同，不能覆盖运行中的版本'); next = config.bindings.map(entry => entry.binding_id === input.binding_id ? binding : entry); }
      else if (old.qualification.external_task_id === null && qualification.external_task_id !== null) next = config.bindings.map(entry => entry.binding_id === input.binding_id ? binding : entry);
      else if (old.qualification.external_task_id !== null && qualification.external_task_id === null) { if (!drifted) conflict('这个绑定已有成功运行资格，不需要再保存待资格版本'); }
      else if (snapshotHash(old.qualification) !== snapshotHash(qualification) && old.qualification.external_task_id !== null) {
        if (!drifted || qualification.compile_plan_sha256 !== todayPlan) conflict('这个绑定已有另一次成功运行的资格，不能覆盖');
        next = config.bindings.map(entry => entry.binding_id === input.binding_id ? binding : entry);
      }
      if (next) {
        const written = schema.parse({ ...config, bindings: next }), tmp = path + '.' + process.pid + '.tmp';
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(tmp, JSON.stringify(written, null, 2) + '\n'); renameSync(tmp, path);
      }
      saved = true;
    }

    let probe_node: InlineBindingPreview['probe_node'] = null;
    if (input.probe_node && saved) {
      const prepareInput = { ...input.probe_node.input, binding_id: input.binding_id };
      const prepared = input.kind === 'image' ? await this.images.prepare(input.probe_node.project_id, prepareInput, { allowPendingQualification: true })
        : await this.videos.prepare(input.probe_node.project_id, prepareInput, undefined, { allowPendingQualification: true });
      probe_node = { project_id: input.probe_node.project_id, node_id: prepared.node_id, graph_revision: prepared.graph_revision, binding_id: input.binding_id };
    }
    const label = input.kind === 'image' ? 'image-workspace' : 'video-workspace';
    const local = target === 'local';
    const probe = { steps: local ? [
      `保存待资格绑定并准备探测节点：用 dry_run:false 且不带 proof_node_run_id 运行本命令，并给 probe_node:{project_id,input}（project_id 是专用测试项目的${label}，input 是它的 prepare 请求）；返回 project_id 与 node_id。待资格绑定在 acp ${label} bindings 里显示未就绪（待资格运行），只有这一步能为它准备节点（会先确认本机 ComfyUI 在运行）。`,
      '本机运行免费、不过付费闸门：对返回的节点执行 acp paid quote <project_id> <node_id> --idempotency-key <稳定键>，应返回 paid:false；再用同一键执行 acp graph job-submit <project_id> <node_id> --input-file job.json（不需要 --confirm）；之后只观察原 job，unknown 不重投。',
      '原任务成功后，取该 job 的 node_run_id 填入 proof_node_run_id，先用 --dry-run 看 qualified=true，再 dry_run:false 保存；绑定转为就绪。',
    ] : [
      `保存待资格绑定并准备探测节点：用 dry_run:false 且不带 proof_node_run_id 运行本命令，并给 probe_node:{project_id,input}（project_id 是专用测试项目的${label}，input 是它的 prepare 请求）；返回 project_id 与 node_id。待资格绑定在 acp ${label} bindings 里显示未就绪（待资格运行），只有这一步能为它准备节点。`,
      '对返回的节点执行 acp paid quote <project_id> <node_id> --idempotency-key <稳定键>；报价经确认后，用同一键执行 acp graph job-submit <project_id> <node_id> --input-file job.json --confirm <confirm_token>；之后只观察原 job，unknown 不重投。',
      '原任务成功后，取该 job 的 node_run_id 填入 proof_node_run_id，先用 --dry-run 看 qualified=true，再 dry_run:false 保存；绑定转为就绪，网页和工作区列表可用。',
    ] };
    const next = input.proof_node_run_id ? (qualified ? (saved ? '绑定已资格化并保存；读取对应工作区 bindings 后准备并报价。' : '资格核验通过；去掉 --dry-run（dry_run:false）保存绑定。') : `资格运行已核验，但原件图仍不能为目标${local ? '（本机）' : '站点'}编译，见 compile_problems。`)
      : problems.length ? `原件图不能为目标${local ? '（本机 ComfyUI）' : '站点'}编译，见 compile_problems；修正原件图${local ? '或补齐本机的节点和模型' : ''}后重试，没有保存也没有提交。`
        : !saved ? `预览：${enabled ? '' : local ? '本机 GPU 尚未启用（ACP_LOCAL_GPU_ENABLED）；' : '登记表尚未打开 compiled_inline.enabled；'}确认 compile_plan 后用 dry_run:false 保存待资格绑定（可带 probe_node 一并准备探测节点）。没有提交生成。`
          : probe_node ? '待资格绑定已保存，探测节点已准备：按 probe.steps 报价并提交一次，成功后用 proof_node_run_id 资格化。没有提交生成。' : '待资格绑定已保存；用 probe_node 在测试项目准备节点，跑一次成功后用 proof_node_run_id 资格化。没有提交生成。';
    return InlineBindingPreview.parse({ binding, config_file, carrier_workflow_id: carrier ?? null, target, compile_plan: plan, compile_problems: problems, canonical_graph_sha256: canonicalSha, qualified, saved,
      generation_submitted: false, probe, probe_node, next });
  }
}
