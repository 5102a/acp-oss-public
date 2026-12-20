import { assertKreaRequiredLoras } from '@acp/contract/image';
import { materialUsableInProject } from '../../assets/material-library.ts';
import { applySupersession } from '../../execution/binding-supersession.ts';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ImageBindingConfig, ImageBindingCatalog, ImageRegionEditBindingCatalog, CreateImageWorkspaceInput, PrepareImageCandidateInput, PrepareImageRegionEditInput, PreparedImageCandidate, SelectImageCandidateInput, ImageWorkspaceList, ImageWorkspaceView,
  IMAGE_ASPECT_MESSAGE, IMAGE_ASPECT_VALUES, IMAGE_WORK_CAP, IMAGE_WORK_CAP_FIX, ImageAspect, type ImageEstimate, type ImageExecutionBinding, type ImageGenerationUsage, type ImageSize } from '@acp/contract/image';
import { CreateProjectInput, PlatformError, SongMaterialIdentity, type GraphPatchOp } from '@acp/contract';
import { createHash, randomInt } from 'node:crypto';
import type { RuntimeService } from '../../store.ts';
import type { GraphService } from '../../graph-service.ts';
import type { WorkflowService } from '../../workflows/workflow-service.ts';
import type { GraphJobService } from '../../graph-job-service.ts';
import { snapshotHash } from '../../execution/json-snapshot.ts';
import { defaultRunningHubClient, type RunningHubClientResolver } from '../../execution/runninghub-sites.ts';
import { probeImageDimensions } from '../../media/image-dimensions.ts';
import { imageRegionEditBindingId, imageRegionEditSources, readImageRegionEditBinding, validateImageRegionEditMaterials } from './region-edit.ts';
import type { PortMaterial } from '../../execution/node-execution.ts';
import { runtimeConfigDir } from '../../system/runtime-config-dir.ts';
import { coinsOfNodeRuns, medianCoinsOfWorkflow, repricedNote, siteLabel } from '../../execution/coin-history.ts';
import { preparePublicLocalEdit, type PublicLocalEditProvenance } from './public-local-edit.ts';
import { INLINE_PLAN_DRIFT, PENDING_QUALIFICATION, inlineCompilePrecheck } from '../../execution/runninghub-inline.ts';
import { LOCAL_COMFY_DOWN, LOCAL_COMFY_DOWN_REASON, LOCAL_FREE_BASIS, localCatalogSource, nodeTarget, qualifyLocalInlineBinding, type LocalCatalogSource } from '../../execution/local-inline.ts';
import { compilePlanSha256 } from '@acp/adapter-runninghub';
import { runningHubBalanceBlock, type RunningHubBalanceService } from '../../system/routes/balance.ts';
const MARKER = 'image_workspace';
/** A drawn seed is an integer in 0..2^32-1 (the range PrepareImageCandidateInput accepts and the 2K refinement reads back). */
const SEED_RANGE = 2 ** 32;
const conflict = (message: string): never => { throw new PlatformError('GRAPH_CONFLICT', message, '刷新工作区并保留已有任务与回执，不自动重投。', 409); };
/** Caller input the request can fix itself; the fix names the field and the read command that shows valid values. */
const invalid = (message: string, fix: string): never => { throw new PlatformError('VALIDATION_FAILED', message, fix, 400); };
const ASPECT_RATIO: Record<ImageAspect, number> = { '9:16': 9 / 16, '16:9': 16 / 9, '1:1': 1 };
/** A size matches its frame when its ratio is within 3% (model-native sizes such as 928x1664 are not exactly 9:16). */
const SIZE_TOLERANCE = 0.03;
const matchesAspect = (aspect: ImageAspect, width: number, height: number) => Math.abs((width / height) / ASPECT_RATIO[aspect] - 1) <= SIZE_TOLERANCE;
const ACTIVE_JOB = new Set(['queued', 'running', 'reconciling']);

/** The frames a binding can produce and how: explicit sizes on its width/height ports, its one native frame, or (edit without size ports) the source image's own frame. */
export function bindingAspects(binding: ImageExecutionBinding): { aspects: ImageAspect[]; note: string } {
  if (binding.size_ports && binding.mode === 'upscale') {
    const aspects = IMAGE_ASPECT_VALUES.filter(aspect => binding.size_ports!.sizes[aspect] !== undefined);
    return { aspects, note: `放大沿用源图画幅，输出为源图的 ${upscaleFactor(binding)} 倍（端口 ${binding.size_ports.width_port} 与 ${binding.size_ports.height_port} 按源图设置）` };
  }
  if (binding.size_ports) {
    const aspects = IMAGE_ASPECT_VALUES.filter(aspect => binding.size_ports!.sizes[aspect] !== undefined);
    return { aspects, note: `按画幅设置端口 ${binding.size_ports.width_port} 与 ${binding.size_ports.height_port}：${aspects.map(aspect => `${aspect}=${binding.size_ports!.sizes[aspect]!.width}x${binding.size_ports!.sizes[aspect]!.height}`).join('、')}` };
  }
  if (binding.mode !== 'generate') return { aspects: [...IMAGE_ASPECT_VALUES], note: '没有尺寸端口：编辑或放大沿用源图画幅，所选画幅必须与源图一致' };
  const native = binding.native_aspect ?? '1:1';
  return { aspects: [native], note: `没有尺寸端口：只出原生画幅 ${native}` };
}

/** The upscale factor the bound workflow applies: the numeric `upscale` (or `scale_by`) input of its single upscale node; 2 when the graph does not say. */
export function upscaleFactor(binding: ImageExecutionBinding): number {
  const values = Object.values(binding.saved_api_graph ?? {}).filter(node => /Upscale/i.test(node.class_type))
    .map(node => node.inputs.upscale ?? node.inputs.scale_by).filter((value): value is number => typeof value === 'number' && value > 1 && value <= 8);
  return values.length === 1 ? values[0]! : 2;
}

/** Upscale with size ports (VOSR2 resizes after upscaling): the output is the source times the workflow's own factor, so the frame is kept exactly. */
export function upscalePlan(binding: ImageExecutionBinding, aspect: ImageAspect, source: { width: number; height: number }, requested?: ImageSize): { size: ImageSize; overrides: Record<string, number> } {
  if (requested) invalid('放大的输出尺寸由源图和放大倍数决定，不能另行指定', '去掉 size；需要别的尺寸时先换源图。');
  if (!matchesAspect(aspect, source.width, source.height)) invalid(`放大沿用源图画幅：源图是 ${source.width}x${source.height}，与所选画幅 ${aspect} 不一致`, '改选与源图一致的画幅，或换一张画幅合适的源图。');
  const factor = upscaleFactor(binding), size = { width: Math.round(source.width * factor), height: Math.round(source.height * factor) };
  if (size.width > 8192 || size.height > 8192) invalid(`源图 ${source.width}x${source.height} 放大 ${factor} 倍后超过 8192 像素边长`, '换一张更小的源图。');
  return { size, overrides: { [binding.size_ports!.width_port]: size.width, [binding.size_ports!.height_port]: size.height } };
}

/** A frozen size from node params, or null when the workflow's own size applied. */
function sizeOf(value: unknown): ImageSize | null {
  const size = value as { width?: unknown; height?: unknown } | null | undefined;
  return size && Number.isInteger(size.width) && Number.isInteger(size.height) ? { width: size.width as number, height: size.height as number } : null;
}

/** Why a binding did not qualify, for the catalog: the ownership rejection code (registry_missing, workflow_not_owned, ...) or the error's own message, capped; never a request body. */
function qualificationCause(error: unknown): string {
  const code = typeof (error as { reason?: unknown })?.reason === 'string' ? `${(error as { reason: string }).reason}：` : '';
  const message = error instanceof Error ? error.message : String(error);
  return (code + message).slice(0, 240);
}

/** `definition_sha256` of an image binding: the library document and its interface; an inline binding's `submit_mode` is part of it, a binding without one hashes as before. */
export function imageBindingDefinitionSha256(binding: Pick<ImageExecutionBinding, 'doc' | 'io_schema' | 'submit_mode'>): string {
  return snapshotHash(binding.submit_mode ? { doc: binding.doc, io_schema: binding.io_schema, submit_mode: binding.submit_mode } : { doc: binding.doc, io_schema: binding.io_schema });
}

/** The configured image bindings of this Runtime's config folder (`workbench-images.json`); empty when there is no persistent database or no file. */
export function loadImageBindings(runtime: RuntimeService): readonly ImageExecutionBinding[] {
  const file = runtime.getStore().db.prepare('PRAGMA database_list').all().find(r => r.name === 'main')?.file;
  if (typeof file !== 'string' || !file) return [];
  const config = join(runtimeConfigDir(file), 'workbench-images.json');
  if (!existsSync(config)) return [];
  const entries = ImageBindingConfig.parse(JSON.parse(readFileSync(config, 'utf8'))).bindings;
  if (new Set(entries.map(b => b.binding_id)).size !== entries.length) conflict('重复的图片执行绑定');
  return entries;
}

/** A projection/composition of existing projects, graph revisions, jobs and materials; no new state tables. */
export class ImageWorkspaceService {
  constructor(private readonly runtime: RuntimeService, private readonly graph: GraphService, private readonly workflows: WorkflowService,
    private readonly jobs?: GraphJobService, private readonly clients: RunningHubClientResolver = defaultRunningHubClient,
    private readonly configured?: readonly ImageExecutionBinding[],
    /** Where a local binding's node catalog is read from (the Runtime's own ComfyUI by default); tests pass a fake. */
    private readonly local?: LocalCatalogSource, private readonly balance?: Pick<RunningHubBalanceService, 'get'>) {}
  private bindings(): readonly ImageExecutionBinding[] {
    return this.configured ?? loadImageBindings(this.runtime);
  }
  /** The bindings exactly as `catalog()` and `prepare()` read them, for the read-only binding evidence projection. */
  configuredBindings(): readonly ImageExecutionBinding[] { return this.bindings(); }
  /**
   * `allowPending` (internal, the inline-binding probe only): an inline binding still waiting for its first qualifying run may be prepared once so that run can happen.
   * `startLocal` (internal, prepare only): a local binding's check first makes sure the local ComfyUI is up (the node will run right after); a listing never starts it.
   */
  private async qualify(binding: ImageExecutionBinding, allowPending = false, startLocal = false): Promise<void | typeof LOCAL_COMFY_DOWN> {
    if (imageBindingDefinitionSha256(binding) !== binding.definition_sha256) conflict('工作流定义与资格记录不一致');
    const promptPort = binding.io_schema.inputs.find(p => p.port === binding.prompt_port);
    if ((binding.mode !== 'upscale' || binding.prompt_port) && (!promptPort || promptPort.type !== 'scalar.text')
      || !binding.io_schema.outputs.some(p => p.port === 'image' && p.type === 'material.image' && !p.advanced)) conflict('图片绑定的提示词或产物端口不完整');
    if (binding.mode !== 'generate' && !binding.io_schema.inputs.some(p => p.port === binding.source_port && p.type === 'material.image' && p.required)) conflict('编辑或放大绑定缺少明确的源图端口');
    if (binding.saved_api_graph && createHash('sha256').update(JSON.stringify(binding.saved_api_graph)).digest('hex') !== binding.qualification.provider_prompt_sha256) conflict('保存的云端工作流与资格记录不一致');
    if (binding.saved_api_graph) assertKreaRequiredLoras(binding.saved_api_graph);
    if (binding.size_ports) {
      const { width_port: widthPort, height_port: heightPort, sizes } = binding.size_ports;
      const numeric = (port: string) => binding.io_schema.inputs.some(p => p.port === port && p.type === 'scalar.number' && p.bind.kind === 'widget');
      if (widthPort === heightPort || !numeric(widthPort) || !numeric(heightPort) || [binding.prompt_port, binding.source_port].includes(widthPort) || [binding.prompt_port, binding.source_port].includes(heightPort)) conflict('图片绑定的画幅尺寸端口不是两个独立的数值端口');
      for (const aspect of IMAGE_ASPECT_VALUES) { const size = sizes[aspect]; if (size && !matchesAspect(aspect, size.width, size.height)) conflict(`图片绑定的 ${aspect} 尺寸 ${size.width}x${size.height} 与画幅不符`); }
    }
    if (binding.region === 'local') return qualifyLocalInlineBinding(binding, { source: this.local ?? localCatalogSource(), allowPending, fail: conflict,
      ...(startLocal ? { ensureReady: () => this.runtime.ensureLocalGpuReady() } : {}) });
    const cloudWorkflowId = binding.cloud_workflow_id!, client = this.clients(binding.region);
    client.assertWorkflowOwnership({ workflowId: cloudWorkflowId });
    if (binding.submit_mode === 'inline') {
      // The platform's own graph runs: nothing is read back or compared with the site's copy. The carrier is registered, compiled inline submission is on, and the graph
      // still compiles for this site's node catalog; the evidence must be a real successful run of this site and this graph.
      if (!binding.saved_api_graph) return conflict('内联绑定必须带平台原件图 saved_api_graph');
      client.assertInlineSubmissionEnabled(cloudWorkflowId);
      const plan = await inlineCompilePrecheck(client, binding.region, binding.saved_api_graph);
      if (binding.qualification.external_task_id === null && !allowPending) conflict(PENDING_QUALIFICATION);
      if (!allowPending && binding.qualification.compile_plan_sha256 !== undefined && compilePlanSha256(plan) !== binding.qualification.compile_plan_sha256) conflict(INLINE_PLAN_DRIFT);
      return;
    }
    if (binding.qualification.external_task_id === null) conflict('图片绑定缺少历史成功推理证据');
    const prompt = await client.getWorkflowPrompt(cloudWorkflowId);
    assertKreaRequiredLoras(prompt);
    if (createHash('sha256').update(JSON.stringify(prompt)).digest('hex') !== binding.qualification.provider_prompt_sha256) conflict('云端工作流已变化，原资格不再适用');
  }
  async catalog(): Promise<ImageBindingCatalog> {
    const all = this.bindings(), balances = await this.balance?.get(true);
    return ImageBindingCatalog.parse({ bindings: applySupersession(await Promise.all(all.map(async binding => {
      let ready = false, reason = binding.region === 'local' ? '本机内联：平台原件图按本机 ComfyUI 节点目录编译预检通过，且已有本机真实成功运行；免费，不过付费闸门；提交时再次校验'
        : binding.submit_mode === 'inline' ? '内联提交：平台原件图按本站节点目录编译预检通过，且已有本站真实成功运行；提交时再次校验' : '历史推理证据与当前固定云端图一致；提交时再次校验';
      try { const blocked = binding.region === 'local' ? null : runningHubBalanceBlock(balances?.sites.find(site => site.region === binding.region));
        if (blocked) reason = blocked; else { if (await this.qualify(binding) === LOCAL_COMFY_DOWN) reason = LOCAL_COMFY_DOWN_REASON; ready = true; } } catch (error) { reason = error instanceof PlatformError ? error.message : `当前区域的所有权、凭据或云端图尚未核验通过：${qualificationCause(error)}`; }
      const { aspects, note } = bindingAspects(binding);
      return { binding_id: binding.binding_id, title: binding.title, mode: binding.mode, region: binding.region, ready, reason, evidence_task_id: binding.qualification.external_task_id, evidence_at: binding.qualification.observed_at, aspects, aspect_note: note, estimate: this.estimateOf(binding) };
    })), all, binding => binding.mode).sort((a, b) => {
      if (a.region === 'local' || b.region === 'local') return Number(a.region === 'local') - Number(b.region === 'local');
      return (balances?.sites.find(site => site.region === b.region)?.remain_points ?? 0) - (balances?.sites.find(site => site.region === a.region)?.remain_points ?? 0);
    }) });
  }
  async regionEditBindings(): Promise<ImageRegionEditBindingCatalog> {
    return ImageRegionEditBindingCatalog.parse({ bindings: await Promise.all((['cn', 'international'] as const).flatMap(region =>
      ([1, 2] as const).map(count => readImageRegionEditBinding(region, count, this.clients(region))))) });
  }
  private marker(projectId: string) {
    this.runtime.getProject(projectId);
    const graph = this.graph.getGraph(projectId), marker = graph.nodes.find(n => n.id === MARKER && n.params.workbench_kind === 'image-v1');
    if (!marker) throw new PlatformError('TASK_NOT_FOUND', '这不是图片工作区', '从图片工作区列表选择作品；原项目仍可使用画布。', 404);
    return { graph, marker };
  }
  list() {
    const workspaces = this.runtime.listProjects({ workbench: 'image' }).filter(p => p.status === 'active').flatMap(project => {
      const view = this.view(project.project_id, false);
      return [{ project_id: project.project_id, name: project.name, selected_material_id: view.selected_material_id, candidate_count: view.candidates.length, updated_at: project.updated_at }];
    });
    return ImageWorkspaceList.parse({ workspaces });
  }
  create(raw: unknown) {
    const input = CreateImageWorkspaceInput.parse(raw), digest = snapshotHash(input);
    return this.runtime.getStore().transaction(() => {
      for (const project of this.runtime.listProjects({ includeDebug: true })) {
        const marker = this.graph.getGraph(project.project_id, { withCanvas: false }).nodes.find(n => n.id === MARKER && n.params.workspace_key === input.idempotency_key);
        if (marker) { if (marker.params.request_sha256 !== digest) conflict('同一个创建请求键的内容已改变'); return this.get(project.project_id); }
      }
      const project = this.runtime.createProject(CreateProjectInput.parse({ name: input.name, ...(input.output_purpose ? { output_purpose: input.output_purpose } : {}) }));
      this.graph.applyGraphPatch(project.project_id, { base_revision: 0, note: '创建图片工作区', ops: [{ op: 'add_node', node: {
        id: MARKER, title: '图片作品', kind: 'material', ports: [], params: { type_id: 'material.text', mode: 'import', workbench_kind: 'image-v1', workspace_key: input.idempotency_key, request_sha256: digest, selected_material_id: null },
      } }] });
      return this.get(project.project_id);
    });
  }
  get(projectId: string): ImageWorkspaceView { return this.view(projectId, true); }
  /** What one more image is expected to cost with this binding: the median coins of the same workflow's successful tasks on the same site (an estimate, not a quote). */
  private estimateOf(binding: ImageExecutionBinding | undefined, memo?: Map<string, ImageEstimate>): ImageEstimate | null {
    if (!binding) return null;
    // A local generation spends no RunningHub coins: nothing to look up in the coin history.
    if (binding.region === 'local') return { per_image_coins: 0, basis: LOCAL_FREE_BASIS };
    const inline = binding.submit_mode === 'inline' ? { kind: 'image' as const, binding_id: binding.binding_id } : undefined;
    const key = `${binding.cloud_workflow_id}:${binding.region}${inline ? ':inline:' + binding.binding_id : ''}`, known = memo?.get(key);
    if (known) return known;
    const { median, samples, repriced } = medianCoinsOfWorkflow(this.runtime.getStore().db, binding.cloud_workflow_id!, binding.region, inline);
    const estimate: ImageEstimate = { per_image_coins: median, basis: median === null ? '暂无历史估算，花费以实际为准'
      : `同一工作流在${siteLabel(binding.region)}最近 ${samples} 次成功任务的实际金币中位数${repricedNote(repriced)}；不是报价` };
    memo?.set(key, estimate);
    return estimate;
  }
  /** The binding the next image is estimated with: the one the work used last, else the first generation binding (international before cn). */
  private estimateBinding(lastBindingId: string | undefined, bindings?: readonly ImageExecutionBinding[]): ImageExecutionBinding | undefined {
    let all: readonly ImageExecutionBinding[];
    // A broken generation config must not hide already-produced images.
    try { all = bindings ?? this.bindings(); } catch { return undefined; }
    return all.find(b => b.binding_id === lastBindingId) ?? [...all].filter(b => b.mode === 'generate' && b.qualification.external_task_id !== null).sort((a, b) => Number(b.region === 'international') - Number(a.region === 'international') || Number(a.region === 'local') - Number(b.region === 'local'))[0];
  }
  /** Every image work with its full view (the work board reads them in one pass; one broken work is skipped like in `list`). */
  views(): ImageWorkspaceView[] {
    const memo = new Map<string, ImageEstimate>(), views: ImageWorkspaceView[] = [];
    let bindings: readonly ImageExecutionBinding[];
    try { bindings = this.bindings(); } catch { bindings = []; }
    for (const project of this.runtime.listProjects({ workbench: 'image' }).filter(p => p.status === 'active')) {
      views.push(this.view(project.project_id, true, memo, bindings));
    }
    return views;
  }
  /** `withCost` adds the money lines (coins so far, the estimate); the internal paths that only need the counts leave it off. */
  private view(projectId: string, withCost: boolean, memo?: Map<string, ImageEstimate>, bindings?: readonly ImageExecutionBinding[]): ImageWorkspaceView {
    const { graph, marker } = this.marker(projectId), nodes = graph.nodes.filter(n => n.params.workbench_candidate === true);
    const jobs = this.jobs?.listProject(projectId) ?? [];
    const rows = this.runtime.getStore().db.prepare("SELECT * FROM graph_node_runs WHERE project_id=? AND status='succeeded' ORDER BY created_at DESC").all(projectId);
    const frozen = new Map<number, typeof graph.nodes>();
    const nodesAt = (revision: number) => {
      if (!frozen.has(revision)) {
        const row = this.runtime.getStore().getGraphRevision(projectId, revision);
        frozen.set(revision, row ? JSON.parse(row.graph_json).nodes ?? [] : []);
      }
      return frozen.get(revision)!;
    };
    const candidates = rows.flatMap(row => {
      const node = nodesAt(Number(row.graph_revision)).find(n => n.id === row.node_id && n.params.workbench_candidate === true); if (!node) return [];
      const materialId = JSON.parse(String(row.outputs_json)).image; if (typeof materialId !== 'string') return [];
      const material = this.runtime.getMaterialV2(materialId); if (material.project_id !== projectId || !material.mime_type.startsWith('image/')) conflict('候选产物不属于当前图片作品');
      // Display executed inputs from the immutable revision/run, not editable labels on the current canvas.
      const overrides = node.params.instance_overrides as Record<string, unknown> | undefined;
      const promptPort = typeof node.params.workbench_prompt_port === 'string' ? node.params.workbench_prompt_port : ['prompt', 'text'].find(p => typeof overrides?.[p] === 'string');
      const actualPrompt = promptPort ? overrides?.[promptPort] : undefined;
      const inputs = JSON.parse(String(row.inputs_json)) as Record<string, unknown>;
      const sourcePort = typeof node.params.workbench_source_port === 'string' ? node.params.workbench_source_port : ['base_image', 'source'].find(p => typeof inputs[p] === 'string');
      const actualSource = sourcePort ? inputs[sourcePort] : undefined;
      const localEdit = node.params.workbench_public_local_edit as PublicLocalEditProvenance | undefined;
      if (localEdit !== undefined && [localEdit?.source, localEdit?.mask, localEdit?.marked].some(ref => !SongMaterialIdentity.safeParse(ref).success)) conflict('局部编辑缺少原图、蒙版或绿色标注的精确版本');
      if (localEdit && (actualSource !== localEdit.marked.material_id || this.runtime.getMaterialV2(localEdit.marked.material_id).sha256 !== localEdit.marked.sha256)) conflict('局部编辑的实际绿色标注输入与冻结版本不一致');
      return [{ material_id: materialId, sha256: material.sha256, node_id: node.id, node_run_id: String(row.node_run_id), prompt: typeof actualPrompt === 'string' ? actualPrompt : String(node.params.workbench_prompt), binding_id: String(node.params.workbench_binding), region: nodeTarget(node.params),
        ...(typeof node.params.workbench_prompt_enhancement_id === 'string' ? { prompt_enhancement_id: node.params.workbench_prompt_enhancement_id, original_prompt: String(node.params.workbench_original_prompt) } : {}),
        source_material_id: localEdit?.source.material_id ?? (typeof actualSource === 'string' ? actualSource : null), ...(localEdit ? { mask_material_id: localEdit.mask.material_id } : {}),
        // The frame the user chose and the size sent to the workflow come from the frozen node, never from today's editable canvas.
        aspect: ImageAspect.safeParse(node.params.workbench_aspect).data ?? null, size: sizeOf(node.params.workbench_size),
        site_reason: typeof node.params.workbench_site_reason === 'string' ? node.params.workbench_site_reason : null, created_at: String(row.created_at) }];
    });
    // Successful candidates and the jobs still running both count against the work's 12 images (docs/product-spec.md 4.1, 5.1).
    const inFlight = jobs.filter(j => ACTIVE_JOB.has(j.status) && nodes.some(n => n.id === j.node_id)).length;
    return ImageWorkspaceView.parse({ project_id: projectId, name: this.runtime.getProject(projectId).name, graph_revision: graph.revision,
      selected_material_id: marker.params.selected_material_id ?? null, candidates, jobs,
      generation: { used: candidates.length, in_flight: inFlight, cap: IMAGE_WORK_CAP, remaining: Math.max(0, IMAGE_WORK_CAP - candidates.length - inFlight),
        coins_total: withCost ? coinsOfNodeRuns(this.runtime.getStore().db, candidates.map(c => c.node_run_id)) : null,
        estimate: withCost ? this.estimateOf(this.estimateBinding(candidates[0]?.binding_id, bindings), memo) : null },
      prepared: nodes.map(n => ({ node_id: n.id, prompt: String(n.params.workbench_prompt), binding_id: String(n.params.workbench_binding),
        aspect: ImageAspect.safeParse(n.params.workbench_aspect).data ?? null, submitted: jobs.some(j => j.node_id === n.id) })) });
  }
  /** `used/cap` of one work, read from its successful candidates and running jobs (independent of the paid gate's mode). */
  usage(projectId: string): ImageGenerationUsage { return this.view(projectId, false).generation; }
  /**
   * The 13th image of a work is refused with 409 IMAGE_WORK_CAP whatever the paid gate's mode (the same rule also holds at job submission and at the provider
   * create, in the gate). Counts successful candidates plus the ones in flight, like the song round cap.
   */
  assertGenerationAllowed(projectId: string): void {
    const usage = this.usage(projectId);
    if (usage.used + usage.in_flight < IMAGE_WORK_CAP) return;
    throw new PlatformError('IMAGE_WORK_CAP', `本作品图片已达上限：已成功 ${usage.used} 张、在生成 ${usage.in_flight} 张，上限 ${IMAGE_WORK_CAP} 张`,
      usage.used >= IMAGE_WORK_CAP ? IMAGE_WORK_CAP_FIX : `${IMAGE_WORK_CAP_FIX}（另有 ${usage.in_flight} 张在生成，等它们结束；其中成功的会占满上限）`, 409);
  }
  /** Maps the chosen frame to the binding's size ports; a frame the binding cannot make is refused with what it can make. */
  private plan(binding: ImageExecutionBinding, aspect: ImageAspect, source: { width: number; height: number } | null, requested?: ImageSize): { size: ImageSize | null; overrides: Record<string, number> } {
    const { aspects, note } = bindingAspects(binding);
    if (!aspects.includes(aspect)) invalid(`执行方案 ${binding.binding_id} 不能出 ${aspect} 的图（${note}）`, `换用支持 ${aspect} 的执行方案：acp image-workspace bindings 的 aspects 列出每个方案能出的画幅；或让用户改选画幅。`);
    // Upscale with size ports (VOSR2 resizes after upscaling): the output is the source times the workflow's own upscale factor, so the frame is kept exactly.
    if (binding.mode === 'upscale' && binding.size_ports && source) return upscalePlan(binding, aspect, source, requested);
    if (binding.size_ports) {
      const size = requested ?? binding.size_ports.sizes[aspect]!;
      if (!matchesAspect(aspect, size.width, size.height)) invalid(`尺寸 ${size.width}x${size.height} 与画幅 ${aspect} 不一致`, '设置与所选画幅一致的宽高。');
      return { size: { width: size.width, height: size.height }, overrides: { [binding.size_ports.width_port]: size.width, [binding.size_ports.height_port]: size.height } };
    }
    if (requested) invalid('执行方案没有可设置的宽高端口，不能保证请求的分辨率', '配置并核验支持宽高端口的执行方案后重试。');
    if (binding.mode !== 'generate' && source && !matchesAspect(aspect, source.width, source.height))
      invalid(`编辑或放大沿用源图画幅：源图是 ${source.width}x${source.height}，与所选画幅 ${aspect} 不一致`, '改选与源图一致的画幅，或换一张画幅合适的源图。');
    return { size: null, overrides: {} };
  }
  /** `options.allowPendingQualification` is internal (the inline-binding probe creates the node whose run qualifies a new inline binding); it is not part of the public input. */
  async prepare(projectId: string, raw: unknown, options: { allowPendingQualification?: boolean } = {}) {
    // docs/product-spec.md 4.1: no frame, no image. Checked before anything else so the message is the same everywhere (HTTP, SDK, CLI).
    const frame = (raw as { aspect?: unknown } | null | undefined)?.aspect;
    if (!ImageAspect.safeParse(frame).success) invalid(IMAGE_ASPECT_MESSAGE, '先问用户要 9:16、16:9 还是 1:1，把用户的回答作为 aspect 再提交；不要替用户选。');
    const input = PrepareImageCandidateInput.parse(raw), digest = snapshotHash(input), nodeId = 'image_' + snapshotHash(input.idempotency_key).slice(0, 24);
    const replay = this.marker(projectId).graph.nodes.find(n => n.id === nodeId);
    const prepared = (graphRevision: number, region: unknown, node: { params: Record<string, unknown> }) => PreparedImageCandidate.parse({ project_id: projectId, node_id: nodeId, graph_revision: graphRevision, binding_id: input.binding_id, region,
      aspect: ImageAspect.safeParse(node.params.workbench_aspect).data ?? null, size: sizeOf(node.params.workbench_size),
      site_reason: typeof node.params.workbench_site_reason === 'string' ? node.params.workbench_site_reason : null, generation_submitted: false });
    if (replay) { if (replay.params.workbench_request_sha256 !== digest) conflict('同一个候选请求键的内容已改变'); return prepared(this.graph.getGraph(projectId).revision, nodeTarget(replay.params), replay); }
    if (this.runtime.getProject(projectId).status !== 'active') conflict('项目不是活动状态');
    this.assertGenerationAllowed(projectId);
    const binding = this.bindings().find(b => b.binding_id === input.binding_id);
    if (!binding) throw new PlatformError('ADAPTER_UNAVAILABLE', '没有已配置的图片绑定', '先核验明确的云端生成或编辑绑定。', 503);
    if (binding.region !== 'local') {
      const blocked = runningHubBalanceBlock((await this.balance?.get(true))?.sites.find(site => site.region === binding.region));
      if (blocked) throw new PlatformError('ADAPTER_UNAVAILABLE', blocked, '刷新图片绑定，使用同一工作流在有额度站点的已核验绑定；原任务不重投。', 503);
    }
    if ((binding.mode !== 'generate') !== Boolean(input.source_material_id)) invalid('生成与编辑或放大的源图要求不符',
      binding.mode !== 'generate' ? `编辑或放大绑定 ${binding.binding_id} 须带 source_material_id（本项目、公共图片或已精选资产素材）；可用 acp image-workspace get <project_id> 查看本作品图片`
        : `生成绑定 ${binding.binding_id} 不接受 source_material_id：去掉该字段，或改用 acp image-workspace bindings 里 mode=edit 的绑定`);
    if ((binding.mode === 'local_edit') !== Boolean(input.mask_material_id)) invalid('局部编辑与其它图片模式的蒙版要求不符', binding.mode === 'local_edit'
      ? '提供 mask_material_id：同尺寸二值 PNG，白色为编辑区域；原图和蒙版须在本项目或公共素材中。' : '此绑定不接受 mask_material_id；需要蒙版时选用 mode=local_edit 的绑定。');
    let sourceDims: { width: number; height: number } | null = null;
    if (input.source_material_id) {
      const source = this.runtime.getMaterialV2(input.source_material_id), actual = this.runtime.readMaterialV2Bytes(input.source_material_id);
      if (!materialUsableInProject(this.runtime.getStore(), source, projectId) || source.type_id !== 'image' || !source.mime_type.startsWith('image/'))
        invalid('编辑源须为本项目、公共图片或已精选资产', 'source_material_id 改为本项目或公共的图片素材；可用 acp image-workspace get <project_id> 查看本作品图片');
      // Stored bytes that differ from the registered record are an integrity conflict, not caller input.
      if (actual.mime !== source.mime_type || createHash('sha256').update(actual.bytes).digest('hex') !== source.sha256)
        conflict('编辑源须为本项目、公共图片或已精选资产，且实际文件与登记版本一致');
      try { sourceDims = probeImageDimensions(actual.bytes, actual.mime, source.sha256); }
      catch { invalid('编辑源必须是可读取实际尺寸的PNG、JPEG或WebP图片', 'source_material_id 换成一张可解码的PNG、JPEG或WebP图片素材后重试'); }
    }
    const framing = this.plan(binding, input.aspect, sourceDims, input.size);
    // A declared seed port: a numeric widget of its own (not the prompt, the source image or a size port).
    const seedDeclared = Boolean(binding.seed_port && ![binding.prompt_port, binding.source_port, binding.size_ports?.width_port, binding.size_ports?.height_port].includes(binding.seed_port)
      && binding.io_schema.inputs.some(p => p.port === binding.seed_port && p.type === 'scalar.number' && p.bind.kind === 'widget'));
    if (input.seed !== undefined && !seedDeclared) invalid('此绑定没有经过声明的随机种子端口', '选择带数值 seed_port 的绑定，或去掉 seed。');
    await this.qualify(binding, options.allowPendingQualification === true, true);
    const localEdit = binding.mode === 'local_edit' ? await preparePublicLocalEdit(this.runtime, projectId, input.source_material_id!, input.mask_material_id!) : null;
    const references = [input.source_material_id, input.mask_material_id].filter((id): id is string => Boolean(id)).map(id => ({ id, sha256: this.runtime.getMaterialV2(id).sha256 }));
    const enhancement = binding.prompt_port && binding.mode !== 'upscale' ? await this.runtime.enhanceGenerationPrompt(projectId, {
      idempotency_key: `image:${nodeId}`, point: 'image.workspace', binding_id: binding.binding_id, prompt: input.prompt,
      aspect: input.aspect, source_material_id: input.source_material_id, mask_material_id: input.mask_material_id,
    }) : null;
    const generationPrompt = enhancement?.prompt ?? input.prompt;
    return this.runtime.getStore().transaction(() => {
      const { graph } = this.marker(projectId);
      const duplicate = graph.nodes.find(n => n.id === nodeId);
      if (duplicate) { if (duplicate.params.workbench_request_sha256 !== digest) conflict('候选请求并发冲突'); return prepared(graph.revision, binding.region, duplicate); }
      if (this.runtime.getProject(projectId).status !== 'active') conflict('项目不是活动状态');
      this.assertGenerationAllowed(projectId);
      for (const ref of references) {
        const material = this.runtime.getMaterialV2(ref.id);
        if (!materialUsableInProject(this.runtime.getStore(), material, projectId) || material.sha256 !== ref.sha256 || createHash('sha256').update(this.runtime.readMaterialV2Bytes(ref.id).bytes).digest('hex') !== ref.sha256)
          conflict('准备期间参考图片已删除或版本已变化，未创建候选');
      }
      const marked = localEdit ? this.runtime.registerMaterial({ project_id: projectId, type_id: 'image', mime_type: 'image/png', retention_class: 'project', bytes_base64: localEdit.bytes.toString('base64'),
        metadata_json: { public_local_edit: { source: localEdit.source, mask: localEdit.mask, polarity: 'white=edit', method: 'opaque-green-mark-v1', visual_review_required: true } } }) : null;
      const sourceMaterial = marked?.material_id ?? input.source_material_id;
      // A generation without a caller seed gets a random one NOW, written into the frozen node like an explicit seed, so the image can later be made again exactly (2K refinement).
      // It is drawn only here, for a node that is really created: a replay of the same request key returned above and keeps the node (and seed) it already has. The request
      // digest does not contain it, so a retried identical request is still the same request.
      const seed = input.seed ?? (binding.mode === 'generate' && seedDeclared ? randomInt(0, SEED_RANGE) : undefined);
      const workflow = this.workflows.createWorkflow(projectId, { name: binding.title, doc: binding.doc, io_schema: binding.io_schema });
      const ops: GraphPatchOp[] = [{ op: 'add_node', node: { id: nodeId, kind: 'workflow', title: binding.mode === 'upscale' ? '超清放大候选' : binding.mode === 'local_edit' ? '局部编辑候选（需试看）' : binding.mode === 'edit' ? '编辑候选' : '生成候选',
        params: { type_id: 'workflow.new', ...(binding.region === 'local' ? { backend: 'comfyui', preferred_backend: 'comfyui', execution_backend: 'comfyui' } : { backend: 'runninghub', preferred_backend: 'runninghub', execution_backend: 'runninghub' }),
          workflow_id: workflow.workflow_id, workflow_revision: workflow.revision,
          ...(binding.region === 'local' ? {} : { runninghub_region: binding.region, runninghub_workflow_id: binding.cloud_workflow_id }), expected_provider_prompt_sha256: binding.qualification.provider_prompt_sha256,
          // An inline binding runs the platform's own graph; the node says so and names where to find it, so the quote's node hash covers the graph version.
          // A local one runs it on this machine's ComfyUI (no runninghub_* key: the cloud runner, the paid gate and the placement all key on those).
          ...(binding.region === 'local' ? { inline_target: 'local', inline_graph_ref: { kind: 'image', binding_id: binding.binding_id } }
            : binding.submit_mode === 'inline' ? { runninghub_submit_mode: 'inline', runninghub_inline_graph_ref: { kind: 'image', binding_id: binding.binding_id } } : {}),
          instance_overrides: { ...(binding.prompt_port ? { [binding.prompt_port]: generationPrompt } : {}), ...framing.overrides,
            ...(seed !== undefined ? { [binding.seed_port!]: seed } : {}) }, workbench_candidate: true, workbench_prompt: generationPrompt, workbench_binding: binding.binding_id,
          ...(enhancement ? { workbench_original_prompt: input.prompt, workbench_prompt_enhancement_id: enhancement.enhancement_id } : {}),
          // The work this image counts against (the paid gate files it under image_project:<project_id>, cap 12) and the frame the user chose.
          paid_image_project: projectId, workbench_aspect: input.aspect, workbench_size: framing.size, ...(input.site_reason ? { workbench_site_reason: input.site_reason } : {}),
          ...(binding.prompt_port ? { workbench_prompt_port: binding.prompt_port } : {}), ...(binding.source_port ? { workbench_source_port: binding.source_port } : {}),
          ...(marked && localEdit ? { workbench_public_local_edit: { source: localEdit.source, mask: localEdit.mask, marked: { material_id: marked.material_id, sha256: marked.sha256 } } } : {}),
          workbench_source: input.source_material_id ?? null, workbench_request_sha256: digest, ...(this.runtime.isDebugProject(projectId) ? { output_purpose: 'debug' } : {}) },
        ports: [...binding.io_schema.inputs.filter(p => p.type.startsWith('material.')).map(p => ({ name: p.port, kind: p.type, direction: 'in' as const, required: p.required })), { name: 'image', kind: 'material.image', direction: 'out', required: false }],
      } }];
      if (input.source_material_id) {
        const sourceId = nodeId + '_source';
        ops.unshift({ op: 'add_node', node: { id: sourceId, kind: 'material', title: marked ? '原图和蒙版合成的绿色标注' : '固定源图版本', material_id: sourceMaterial, params: { type_id: 'material.image', mode: 'import' }, ports: [{ name: 'image', kind: 'material.image', direction: 'out', required: false }] } });
        ops.push({ op: 'add_edge', edge: { id: nodeId + '_input', from_node: sourceId, from_port: 'image', to_node: nodeId, to_port: binding.source_port! } });
      }
      const next = this.graph.applyGraphPatch(projectId, { base_revision: graph.revision, ops, note: '准备图片候选；尚未提交生成' });
      return prepared(next.revision, binding.region, { params: { workbench_aspect: input.aspect, workbench_size: framing.size, workbench_site_reason: input.site_reason } });
    });
  }
  async prepareRegionEdit(projectId: string, raw: unknown) {
    const input = PrepareImageRegionEditInput.parse(raw), digest = snapshotHash(input), nodeId = 'image_region_' + snapshotHash(input.idempotency_key).slice(0, 24);
    // The saved-workflow route is a site's: this machine has only the inline route (RegionEditInline), and a local request is never answered with a site's saved workflow.
    if (input.region === 'local') return invalid('本机区域编辑没有已保存工作流路线', '本机只走平台原件图的内联路线：请求里 "region":"local" 并用 submit_mode auto / inline / inline_probe。');
    const bindingId = imageRegionEditBindingId(input.region, input.replacement_refs.length);
    const result = () => PreparedImageCandidate.parse({ project_id: projectId, node_id: nodeId, graph_revision: this.graph.getGraph(projectId).revision,
      binding_id: bindingId, region: input.region, generation_submitted: false });
    const replay = this.marker(projectId).graph.nodes.find(node => node.id === nodeId);
    if (replay) { if (replay.params.workbench_request_sha256 !== digest) conflict('同一个区域编辑请求键的内容已改变'); return result(); }
    if (this.runtime.getProject(projectId).status !== 'active') conflict('项目不是活动状态');
    this.assertGenerationAllowed(projectId);
    const readInputs = () => Object.fromEntries(imageRegionEditSources(input).map(([port, ref]) => {
      const actual = this.runtime.readMaterialV2Bytes(ref.material_id);
      return [port, { material_id: ref.material_id, mime_type: actual.mime, bytes: actual.bytes }];
    })) as Record<string, PortMaterial>;
    validateImageRegionEditMaterials(this.runtime.getStore(), projectId, input, readInputs());
    const binding = await readImageRegionEditBinding(input.region, input.replacement_refs.length as 1 | 2, this.clients(input.region));
    if (!binding.ready) throw new PlatformError('ADAPTER_UNAVAILABLE', binding.reason, '核验本区域及参考数量的当前固定云图与节点；未创建候选或提交生成。', 503);
    validateImageRegionEditMaterials(this.runtime.getStore(), projectId, input, readInputs());
    const enhancement = await this.runtime.enhanceGenerationPrompt(projectId, { idempotency_key: `region-edit:${nodeId}`, point: 'image.workspace', binding_id: bindingId,
      prompt: input.prompt, source_material_id: input.source.material_id, mask_material_id: input.mask.material_id, replacement_material_ids: input.replacement_refs.map(ref => ref.material_id) });
    const generationPrompt = enhancement?.prompt ?? input.prompt;
    return this.runtime.getStore().transaction(() => {
      const { graph } = this.marker(projectId), duplicate = graph.nodes.find(node => node.id === nodeId);
      if (duplicate) { if (duplicate.params.workbench_request_sha256 !== digest) conflict('区域编辑请求并发冲突'); return result(); }
      if (this.runtime.getProject(projectId).status !== 'active') conflict('项目不是活动状态');
      this.assertGenerationAllowed(projectId);
      validateImageRegionEditMaterials(this.runtime.getStore(), projectId, input, readInputs());
      const workflow = this.workflows.registerNativeHighRefs(projectId, input.replacement_refs.length, input.region);
      const fixed = this.workflows.nativeHighRefsBinding(projectId, workflow.workflow_id, workflow.revision, input.replacement_refs.length, input.region);
      const ops: GraphPatchOp[] = [{ op: 'add_node', node: { id: nodeId, kind: 'workflow', title: '区域编辑候选',
        params: { type_id: 'workflow.new', backend: 'runninghub', preferred_backend: 'runninghub', execution_backend: 'runninghub', workflow_id: workflow.workflow_id, workflow_revision: workflow.revision,
          runninghub_region: input.region, runninghub_workflow_id: binding.cloud_workflow_id, expected_provider_prompt_sha256: binding.provider_prompt_sha256,
          paid_image_project: projectId, instance_overrides: { prompt: generationPrompt, seed: input.seed, crop_size: input.crop_size }, workbench_candidate: true, workbench_prompt: generationPrompt,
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
      this.graph.applyGraphPatch(projectId, { base_revision: graph.revision, ops, note: '准备原生高分区域编辑；尚未提交生成' });
      return result();
    });
  }
  select(projectId: string, raw: unknown) {
    if (this.runtime.getProject(projectId).status !== 'active') conflict('项目不是活动状态');
    const input = SelectImageCandidateInput.parse(raw), view = this.get(projectId);
    const candidate = view.candidates.find(c => c.material_id === input.material_id);
    if (!candidate) return conflict('选版必须来自本作品的成功候选');
    const actual = this.runtime.readMaterialV2Bytes(input.material_id);
    if (!actual.mime.startsWith('image/') || createHash('sha256').update(actual.bytes).digest('hex') !== candidate.sha256) conflict('候选文件与版本记录不一致');
    this.graph.applyGraphPatch(projectId, { base_revision: input.expected_revision, ops: [{ op: 'bind_param', node_id: MARKER, param: 'selected_material_id', value: input.material_id }], note: '设置图片工作版；不代表定稿或质量认可' });
    return this.get(projectId);
  }
}
