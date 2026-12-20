import { PrepareImageRegionEditInput, PreparedImageCandidate, ImageRegionEditBindingCatalog } from '@acp/contract/image';
import { PlatformError, type GraphNode, type GraphPatchOp } from '@acp/contract';
import type { RuntimeService } from '../../store.ts';
import type { GraphService } from '../../graph-service.ts';
import type { WorkflowService } from '../../workflows/workflow-service.ts';
import type { InlineCapabilityService } from '../../workflows/inline-capability-service.ts';
import { findCapabilityBinding, inlineNodeParams, regionEditInlineBindingId, type CapabilityInlineBinding } from '../../execution/capability-inline-graphs.ts';
import { snapshotHash } from '../../execution/json-snapshot.ts';
import type { PortMaterial } from '../../execution/node-execution.ts';
import { LOCAL_COMFY_DOWN_REASON } from '../../execution/local-inline.ts';
import { imageRegionEditBindingId, imageRegionEditSources, validateImageRegionEditMaterials } from './region-edit.ts';
import type { ImageWorkspaceService } from './workspace-service.ts';

const MARKER = 'image_workspace';
const conflict = (message: string): never => { throw new PlatformError('GRAPH_CONFLICT', message, '保留原素材、冻结图与任务；重新核验当前绑定，不自动重投。', 409); };

/**
 * The native-high region edit on the platform's canonical graph (docs/plans/portable-runninghub-workflows-20261110.md, phase 2). The saved-workflow route stays in the
 * image workspace (`ImageWorkspaceService.prepareRegionEdit`); this class decides per request which route runs and, for the inline one, prepares the same candidate node
 * with the three extra parameters an inline node carries (the submit mode, the reference to the capability's graph, the site's carrier as workflow id) and the pinned graph hash.
 * Preparing never submits: the node is quoted and submitted like any other, and the runner compiles and checks the canonical graph again at submission.
 *
 * `region: 'local'` runs the same canonical graph on this machine's ComfyUI (docs/product-spec.md 4.4): only on that explicit request, only inline (this machine has no saved
 * workflow, so `saved_id` is refused and `auto` is `inline`), never a fallback to a site, no carrier, no runninghub_* parameter and no paid gate. Everything else is the
 * site route's: the frozen request, the immutable node and the six-output gate (the local runner calls the same checks, see region-edit.ts).
 */
export class RegionEditInline {
  constructor(private readonly runtime: RuntimeService, private readonly graph: GraphService, private readonly workflows: WorkflowService,
    private readonly images: Pick<ImageWorkspaceService, 'assertGenerationAllowed' | 'prepareRegionEdit' | 'regionEditBindings'>, private readonly capabilities: InlineCapabilityService) {}

  /** The case catalog of the workspace with the inline route of each case beside it. Reads the sites' node catalogs; submits nothing. */
  async bindings(): Promise<ImageRegionEditBindingCatalog> {
    const saved = await this.images.regionEditBindings();
    return ImageRegionEditBindingCatalog.parse({ bindings: await Promise.all(saved.bindings.map(async row => {
      const def = findCapabilityBinding({ kind: 'region_edit', binding_id: regionEditInlineBindingId(row.region, row.replacement_count) });
      if (!def) return row;
      try {
        const entry = await this.capabilities.status(def);
        return { ...row, inline: { binding_id: entry.binding_id, state: entry.state, ready: entry.ready, reason: entry.reason, carrier_workflow_id: entry.carrier_workflow_id,
          expected_provider_prompt_sha256: entry.expected_provider_prompt_sha256, canonical_graph_sha256: entry.canonical_graph_sha256, qualification_task_id: entry.qualification?.external_task_id ?? null } };
      } catch { return row; }
    })) });
  }

  async prepare(projectId: string, raw: unknown) {
    const input = PrepareImageRegionEditInput.parse(raw), mode = input.submit_mode ?? 'auto';
    const { submit_mode: _mode, ...saved } = input;
    // This machine has no saved workflow: refused before anything else, so even a replay of the same key cannot answer a `saved_id` request with a local node.
    if (input.region === 'local' && mode === 'saved_id') throw new PlatformError('VALIDATION_FAILED', '本机区域编辑没有已保存工作流路线', '去掉 submit_mode，或设为 auto / inline / inline_probe：本机只走平台原件图的内联路线。', 422);
    // A replay of the same request key answers from the node it created, whatever route that was and whatever the qualification says now.
    const nodeId = 'image_region_' + snapshotHash(input.idempotency_key).slice(0, 24);
    const existing = this.marker(projectId).nodes.find(node => node.id === nodeId);
    if (existing) {
      if (existing.params.workbench_request_sha256 !== snapshotHash(input) && existing.params.workbench_request_sha256 !== snapshotHash(saved)) conflict('同一个区域编辑请求键的内容已改变');
      return this.result(projectId, input, existing.params.runninghub_submit_mode === 'inline' || existing.params.inline_target === 'local' ? existing : undefined);
    }
    if (mode === 'saved_id') return this.images.prepareRegionEdit(projectId, saved);
    const def = findCapabilityBinding({ kind: 'region_edit', binding_id: regionEditInlineBindingId(input.region, input.replacement_refs.length) });
    if (!def) return this.images.prepareRegionEdit(projectId, saved);
    if (input.region === 'local') { const local = await this.requireLocal(def, mode); return this.createInline(projectId, input, nodeId, def.binding_id, null, local.expected_provider_prompt_sha256); }
    // `auto` takes the inline route only while it is qualified (a site whose catalog cannot be read right now counts as not qualified); the others say why they refuse.
    let entry;
    if (mode === 'auto') {
      try { entry = await this.capabilities.status(def); } catch { return this.images.prepareRegionEdit(projectId, saved); }
      if (!entry.ready) return this.images.prepareRegionEdit(projectId, saved);
    } else entry = await this.capabilities.require(def, mode === 'inline' ? 'qualified' : 'probe');
    return this.createInline(projectId, input, nodeId, def.binding_id, entry.carrier_workflow_id!, entry.expected_provider_prompt_sha256);
  }

  /**
   * The local entry a prepare may use. Starts ComfyUI only to check a qualified entry against the live catalog (the run would start it anyway, right after). `auto` and `inline` need the entry
   * qualified, `inline_probe` also takes a pending or drifted one (it is the run that qualifies it); a blocked one is never usable. Every refusal says nothing was submitted
   * and nothing moved to a site, and names the free run that qualifies the route.
   */
  private async requireLocal(def: CapabilityInlineBinding, mode: 'auto' | 'inline' | 'inline_probe') {
    let entry = await this.capabilities.status(def);
    // `qualified` while ComfyUI is down comes from the last success alone, not from the live catalog: the node runs right after, so start ComfyUI and read the entry again;
    // a plan that drifted since the qualifying run is then refused here (inline) or re-qualified by the probe, never run as if qualified.
    if (entry.state === 'qualified' && entry.reason === LOCAL_COMFY_DOWN_REASON) { await this.runtime.ensureLocalGpuReady(); entry = await this.capabilities.status(def); }
    if (entry.state === 'blocked') throw new PlatformError('GRAPH_CONFLICT', `本机内联路线不可用：${entry.reason}`,
      '启用本机 GPU（ACP_LOCAL_GPU_ENABLED）并补齐本机 ComfyUI 的节点和模型后，用 acp workflows inline-capabilities --kind region_edit --site local 重新核验；本次没有提交，也不会改用云端。', 409);
    if (mode !== 'inline_probe' && !entry.ready) throw new PlatformError('GRAPH_CONFLICT', `本机内联路线尚未资格化：${entry.reason}`,
      `本机路线需要一次免费的真实成功运行来资格化：同一请求加 "submit_mode":"inline_probe" 准备并运行一次（本机免费，不过付费闸门，不需要 --confirm；${def.probe.command}）；本次没有提交，也不会改用云端。`, 409);
    return entry;
  }

  private marker(projectId: string) {
    this.runtime.getProject(projectId);
    const graph = this.graph.getGraph(projectId);
    if (!graph.nodes.some(node => node.id === MARKER && node.params.workbench_kind === 'image-v1')) throw new PlatformError('TASK_NOT_FOUND', '这不是图片工作区', '从图片工作区列表选择作品；原项目仍可使用画布。', 404);
    return graph;
  }

  private result(projectId: string, input: PrepareImageRegionEditInput, inlineNode?: GraphNode) {
    const nodeId = 'image_region_' + snapshotHash(input.idempotency_key).slice(0, 24);
    return PreparedImageCandidate.parse({ project_id: projectId, node_id: nodeId, graph_revision: this.graph.getGraph(projectId).revision,
      binding_id: imageRegionEditBindingId(input.region, input.replacement_refs.length), region: input.region, generation_submitted: false,
      ...(inlineNode ? { inline_binding_id: ((inlineNode.params.runninghub_inline_graph_ref ?? inlineNode.params.inline_graph_ref) as { binding_id: string }).binding_id } : {}) });
  }

  /** `carrier` is the site's workflow id for a site, null for this machine (no carrier: the node names the graph with `inline_target: 'local'`). */
  private async createInline(projectId: string, input: PrepareImageRegionEditInput, nodeId: string, inlineBindingId: string, carrier: string | null, graphSha256: string) {
    const digest = snapshotHash(input), count = input.replacement_refs.length, bindingId = imageRegionEditBindingId(input.region, count);
    if (this.runtime.getProject(projectId).status !== 'active') conflict('项目不是活动状态');
    this.images.assertGenerationAllowed(projectId);
    const readInputs = () => Object.fromEntries(imageRegionEditSources(input).map(([port, ref]) => {
      const actual = this.runtime.readMaterialV2Bytes(ref.material_id);
      return [port, { material_id: ref.material_id, mime_type: actual.mime, bytes: actual.bytes }];
    })) as Record<string, PortMaterial>;
    validateImageRegionEditMaterials(this.runtime.getStore(), projectId, input, readInputs());
    const enhancement = await this.runtime.enhanceGenerationPrompt(projectId, { idempotency_key: `region-edit:${nodeId}`, point: 'image.workspace', binding_id: bindingId,
      prompt: input.prompt, source_material_id: input.source.material_id, mask_material_id: input.mask.material_id, replacement_material_ids: input.replacement_refs.map(ref => ref.material_id) });
    const generationPrompt = enhancement?.prompt ?? input.prompt;
    return this.runtime.getStore().transaction(() => {
      const graph = this.marker(projectId), duplicate = graph.nodes.find(node => node.id === nodeId);
      if (duplicate) { if (duplicate.params.workbench_request_sha256 !== digest) conflict('区域编辑请求并发冲突'); return this.result(projectId, input, duplicate); }
      if (this.runtime.getProject(projectId).status !== 'active') conflict('项目不是活动状态');
      this.images.assertGenerationAllowed(projectId);
      validateImageRegionEditMaterials(this.runtime.getStore(), projectId, input, readInputs());
      // The library workflow is the case's template (document and ports); the graph that runs is the capability's canonical one.
      const workflow = this.workflows.registerNativeHighRefs(projectId, count, input.region);
      const fixed = this.workflows.nativeHighRefsBinding(projectId, workflow.workflow_id, workflow.revision, count, input.region);
      const site = carrier !== null;
      const ops: GraphPatchOp[] = [{ op: 'add_node', node: { id: nodeId, kind: 'workflow', title: site ? '区域编辑候选（内联）' : '区域编辑候选（内联，本机）',
        params: { type_id: 'workflow.new', ...(site ? { backend: 'runninghub', preferred_backend: 'runninghub', execution_backend: 'runninghub' } : {}), workflow_id: workflow.workflow_id, workflow_revision: workflow.revision,
          ...(site ? { runninghub_region: input.region, runninghub_workflow_id: carrier } : {}), expected_provider_prompt_sha256: graphSha256,
          // A site node: the cloud runner's submit mode and graph reference. A local node: the local runner's target and reference with the comfyui backend and no runninghub_*
          // key at all (the cloud runner, the paid gate and the placement key on those), and no paid_image_project: it is free and outside the paid gate.
          ...inlineNodeParams('region_edit', inlineBindingId, carrier),
          ...(site ? { paid_image_project: projectId } : {}), instance_overrides: { prompt: generationPrompt, seed: input.seed, crop_size: input.crop_size }, workbench_candidate: true, workbench_prompt: generationPrompt,
          ...(enhancement ? { workbench_original_prompt: input.prompt, workbench_prompt_enhancement_id: enhancement.enhancement_id } : {}),
          workbench_binding: bindingId, workbench_prompt_port: 'prompt', workbench_source_port: 'base_image', workbench_source: input.source.material_id,
          workbench_region_edit: input, workbench_request_sha256: digest, ...(this.runtime.isDebugProject(projectId) ? { output_purpose: 'debug' } : {}) },
        ports: [...fixed.io_schema.inputs.filter(port => port.type.startsWith('material.')).map(port => ({ name: port.port, kind: port.type, direction: 'in' as const, required: port.required })),
          ...fixed.io_schema.outputs.map(port => ({ name: port.port, kind: port.type, direction: 'out' as const, required: port.required }))],
      } }];
      for (const [port, ref] of imageRegionEditSources(input)) {
        const sourceId = nodeId + '_' + port;
        ops.push({ op: 'add_node', node: { id: sourceId, kind: 'material', title: `固定${port}版本`, material_id: ref.material_id,
          params: { type_id: 'material.image', mode: 'import' }, ports: [{ name: 'image', kind: 'material.image', direction: 'out', required: false }] } });
        ops.push({ op: 'add_edge', edge: { id: sourceId + '_input', from_node: sourceId, from_port: 'image', to_node: nodeId, to_port: port } });
      }
      this.graph.applyGraphPatch(projectId, { base_revision: graph.revision, ops, note: site ? '准备原生高分区域编辑（内联原件图）；尚未提交生成' : '准备原生高分区域编辑（本机内联原件图）；尚未提交生成' });
      return PreparedImageCandidate.parse({ project_id: projectId, node_id: nodeId, graph_revision: this.graph.getGraph(projectId).revision, binding_id: bindingId, region: input.region,
        generation_submitted: false, inline_binding_id: inlineBindingId });
    });
  }
}
