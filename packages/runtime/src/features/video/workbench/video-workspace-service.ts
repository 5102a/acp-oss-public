import { createHash, randomUUID } from 'node:crypto';
import {
  CreateProjectInput, CreateVideoWorkspaceInput, PlatformError, PrepareVideoCandidateInput, PreparedVideoCandidate, SelectVideoCandidateInput, VideoBindingCatalog,
  VideoCandidateParameters, VideoInputMode, VideoWorkspaceList, VideoWorkspaceView, PrepareVideoRetryInput, VideoWorkspaceAttempts, ApproveVideoSampleInput, PrepareVideoFinalInput, AdoptedVideoFinal,
  type VideoSampleApproval, type VideoShotStages, type GraphNode, type GraphPatchOp, type SongMaterialIdentity, type VideoExecutionBinding,
} from '@acp/contract';
import type { RuntimeService } from '../../../store.ts';
import type { GraphService } from '../../../graph-service.ts';
import type { WorkflowService } from '../../../workflows/workflow-service.ts';
import type { GraphJobService } from '../../../graph-job-service.ts';
import { snapshotHash } from '../../../execution/json-snapshot.ts';
import { coinsOfNodeRuns } from '../../../execution/coin-history.ts';
import { defaultRunningHubClient, type RunningHubClientResolver } from '../../../execution/runninghub-sites.ts';
import { runACPTool } from '../../../media/acp-tools.ts';
import { withinVideoPixelBudget } from '@acp/adapter-comfyui';
import { loadVideoBindings, needsMotionPrompt, nodeOnBinding, qualifyVideoBinding, requireMotionPrompt, validateVideoBinding, validateVideoPrompt, validateMotionWindow, videoInputMode, videoReferenceCounts, videoSampleDimensions, videoSources, videoTextSample, videoTextSource, volatileFields } from './video-binding.ts';
import { videoGeometryOverrides } from './video-public-geometry.ts';
import { VIDEO_PAGE_ACTOR, approvalFacts, approvalForRun, approvalView, authorizeFinalStage, getApproval, listApprovals, sampleReceipt } from './video-final-stage.ts';
import { WorkbenchTaskObservationService } from '../../../tasks/task-observation-service.ts';
import type { H3MotionSopService } from '../../../sop/h3-motion-service.ts';
import { DanceWorkbenchService } from '../recipes/dance-workbench.ts';
import { DanceCloudWorkbenchService } from '../recipes/dance-cloud-workbench.ts';
import { videoPipeline, type MeasuredVideo } from './video-pipeline.ts';
import { decodedVideoGeometry, nearVideoSize } from './video-public-output.ts';
import { applySupersession } from '../../../execution/binding-supersession.ts';
import { LOCAL_COMFY_DOWN, LOCAL_COMFY_DOWN_REASON, frozenVideoGate, nodeTarget, type LocalCatalogSource } from '../../../execution/local-inline.ts';

const MARKER = 'video_workspace';
const conflict = (message: string): never => { throw new PlatformError('GRAPH_CONFLICT', message, '刷新视频工作区并保留已有任务与回执，不自动重投。', 409); };
/** An input the caller can correct before anything is generated: the message names the cause, the fix names the command. */
const badInput = (message: string, fix: string): never => { throw new PlatformError('GRAPH_CONFLICT', message, fix, 409); };
const invalid = (message: string): never => { throw new PlatformError('VALIDATION_FAILED', message, '按执行方案的输入模式改写请求：首帧方案带 source，纯文本方案不带任何参考图。', 400); };
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
type Candidate = VideoWorkspaceView['candidates'][number];
/**
 * A sample the user approved and the Runtime adopted as the shot's final: kept on the marker node (`adopted_finals`), the same way the working versions are.
 * `measured` is the real decode of the video at adoption (absent on records adopted before the Runtime decoded it).
 */
interface AdoptedFinalRecord { approval_id: string; shot_id: string; node_run_id: string; material_id: string; sha256: string; width: number; height: number; adopted_at: string; measured?: MeasuredVideo }
type Prepared = VideoWorkspaceView['prepared'][number];
const stageOf = (node: GraphNode): 'sample' | 'final' => (node.params.video_generation_stage as { stage?: unknown } | undefined)?.stage === 'final' ? 'final' : 'sample';
const textParam = (node: GraphNode, key: string): string | null => typeof node.params[key] === 'string' && node.params[key] ? node.params[key] as string : null;
const TERMINAL_JOB = new Set(['succeeded', 'failed', 'canceled']);
const MODE_LABEL = { first_frame: '首帧生成', text: '纯文本生成', reference_video: '图片与视频动作参考' } as const;
/** A first-frame request hashes exactly as it did before input modes existed, so earlier idempotency keys still replay; a text request hashes its mode too. */
function requestDigest(input: ReturnType<typeof PrepareVideoCandidateInput.parse>): string {
  const { input_mode: mode, ...legacy } = input;
  return snapshotHash(mode === 'first_frame' ? legacy : input);
}

/** A projection/composition of existing projects, graph revisions, GraphJobs and materials; no new state tables. Preparing never submits or pays. */
export class VideoWorkspaceService {
  constructor(private readonly runtime: RuntimeService, private readonly graph: GraphService, private readonly workflows: WorkflowService,
    private readonly jobs?: GraphJobService, private readonly clients: RunningHubClientResolver = defaultRunningHubClient,
    private readonly configured?: readonly VideoExecutionBinding[], private readonly motionSop?: H3MotionSopService,
    /** Where a local binding's node catalog is read from (the Runtime's own ComfyUI by default); tests pass a fake. */
    private readonly local?: LocalCatalogSource) {}
  /** What a local binding's qualification needs: the catalog source, and (a caller about to run) the start-ComfyUI-if-down step. A listing never starts ComfyUI. */
  private localOptions(start: boolean): { source?: LocalCatalogSource; ensureReady?: () => Promise<void> } {
    return { ...(this.local ? { source: this.local } : {}), ...(start ? { ensureReady: () => this.runtime.ensureLocalGpuReady() } : {}) };
  }
  motion(projectId: string) { return new DanceWorkbenchService(this.runtime, this.graph, this.motionSop).get(projectId); }
  prepareMotion(projectId: string, input: unknown) { return new DanceWorkbenchService(this.runtime, this.graph, this.motionSop).prepare(projectId, input); }
  private depth() { return new DanceCloudWorkbenchService(this.runtime, this.graph, this.workflows, this.jobs, this.clients); }
  depthBindings() { return this.depth().catalog(); }
  depthMotion(projectId: string) { return this.depth().get(projectId); }
  prepareDepthMotion(projectId: string, input: unknown) { return this.depth().prepare(projectId, input); }
  private bindings(): readonly VideoExecutionBinding[] { return this.configured ?? loadVideoBindings(this.runtime); }
  /** The bindings exactly as `catalog()` and `prepare()` read them, for the read-only binding evidence projection. */
  configuredBindings(): readonly VideoExecutionBinding[] { return this.bindings(); }
  private binding(bindingId: unknown): VideoExecutionBinding {
    const binding = this.bindings().find(b => b.binding_id === bindingId);
    if (!binding) throw new PlatformError('ADAPTER_UNAVAILABLE', '没有已配置的视频执行绑定', '先核验明确的云端首帧视频绑定。', 503);
    return binding;
  }
  async catalog(): Promise<VideoBindingCatalog> {
    const all = this.bindings();
    return VideoBindingCatalog.parse({ bindings: applySupersession(await Promise.all(all.map(async binding => {
      const mode = videoInputMode(binding), evidence = binding.qualification.external_task_id;
      let ready = false, reason = mode === 'first_frame' ? '历史推理证据与当前固定云端图一致；样片按约1MP（短边768）准备，认可后样片即成片，提交时再次校验'
        : `纯文本生成、无参考图：本人云端图、提示图SHA与节点注册核验通过；${evidence ? '历史推理证据与当前云端图一致' : '尚无历史成功推理，首个样片需真实验收'}；样片按约1MP（短边768）准备，认可后样片即成片，提交时再次校验`;
      let fixed: ReturnType<typeof videoTextSample> | null = null;
      try { if (mode === 'text') fixed = videoTextSample(binding); } catch { /* reported below through qualification */ }
      if (binding.region === 'local') reason = '本机内联：平台原件图按本机 ComfyUI 节点目录编译预检通过，且已有本机真实成功运行；免费，不过付费闸门；样片按约1MP（短边768）准备，认可后样片即成片，提交时再次校验';
      else if (binding.submit_mode === 'inline') reason = '内联提交：平台原件图按本站节点目录编译预检通过，且已有本站真实成功运行；样片按约1MP（短边768）准备，认可后样片即成片，提交时再次校验';
      try { if (await qualifyVideoBinding(binding, this.clients, false, this.localOptions(false)) === LOCAL_COMFY_DOWN) reason = LOCAL_COMFY_DOWN_REASON; ready = true; } catch (error) { reason = error instanceof PlatformError ? error.message : '当前区域的所有权、凭据、云端图或节点注册尚未核验通过'; }
      if (binding.prompt_mode === 'auto_reference') reason += '；由参考图片和视频自动描述，不接收自定义提示词';
      if (binding.prompt_mode === 'captioner') reason += '；用户文本由云端 Captioner 改写后用于生成';
      if (needsMotionPrompt(binding)) { const counts = videoReferenceCounts(binding);
        reason += `；人工提示词先按 H3 规范增强并校验，再送入生成模型；reference_counts 为 Picture ${counts.Picture}、Video ${counts.Video}、Audio ${counts.Audio}`; }
      return { binding_id: binding.binding_id, title: binding.title, region: binding.region, input_mode: mode, prompt_mode: binding.prompt_mode ?? 'direct', ready, reason, stage: 'sample', evidence_task_id: evidence,
        evidence_at: binding.qualification.observed_at, fixed_sample: fixed };
    })), all, videoInputMode) });
  }
  private marker(projectId: string) {
    this.runtime.getProject(projectId);
    const graph = this.graph.getGraph(projectId), marker = graph.nodes.find(n => n.id === MARKER && n.params.workbench_kind === 'video-v1');
    if (!marker) throw new PlatformError('TASK_NOT_FOUND', '这不是视频工作区', '从视频工作区列表选择作品；原项目仍可使用画布。', 404);
    return { graph, marker };
  }
  /** Every video work of an active project with its full view (one pass; `list` and the work board both read this). */
  views(excludedProjects?: ReadonlySet<string>): Array<{ project: { project_id: string; name: string; updated_at: string }; view: VideoWorkspaceView }> {
    return this.runtime.listProjects({ workbench: 'video' }).filter(p => p.status === 'active' && !excludedProjects?.has(p.project_id)).flatMap(project => {
      return [{ project: { project_id: project.project_id, name: project.name, updated_at: project.updated_at }, view: this.get(project.project_id) }];
    });
  }
  list(): VideoWorkspaceList {
    const workspaces = this.views().map(({ project, view }) => {
      const shots = new Set([...view.prepared.map(p => p.shot_id), ...view.candidates.map(c => c.shot_id)]);
      return { project_id: project.project_id, name: project.name, candidate_count: view.candidates.length, shot_count: shots.size, updated_at: project.updated_at };
    });
    return VideoWorkspaceList.parse({ workspaces });
  }
  create(raw: unknown): VideoWorkspaceView {
    const input = CreateVideoWorkspaceInput.parse(raw), digest = snapshotHash(input);
    return this.runtime.getStore().transaction(() => {
      for (const project of this.runtime.listProjects({ includeDebug: true })) {
        const marker = this.graph.getGraph(project.project_id, { withCanvas: false }).nodes.find(n => n.id === MARKER && n.params.workspace_key === input.idempotency_key);
        if (marker) { if (marker.params.request_sha256 !== digest) conflict('同一个创建请求键的内容已改变'); return this.get(project.project_id); }
      }
      const project = this.runtime.createProject(CreateProjectInput.parse({ name: input.name }));
      this.graph.applyGraphPatch(project.project_id, { base_revision: 0, note: '创建视频工作区', ops: [{ op: 'add_node', node: {
        id: MARKER, title: '视频作品', kind: 'material', ports: [], params: { type_id: 'material.text', mode: 'import', workbench_kind: 'video-v1', workspace_key: input.idempotency_key, request_sha256: digest, selected_shots: {} },
      } }] });
      return this.get(project.project_id);
    });
  }
  /** Candidates come from succeeded runs: the graph revision frozen at run time and the run's actual inputs and outputs, never today's editable labels. */
  get(projectId: string): VideoWorkspaceView {
    const { graph, marker } = this.marker(projectId), store = this.runtime.getStore(), jobs = this.jobs?.listProject(projectId) ?? [];
    const frozen = new Map<number, GraphNode[]>();
    const nodesAt = (revision: number) => {
      if (!frozen.has(revision)) { const row = store.getGraphRevision(projectId, revision); frozen.set(revision, row ? JSON.parse(row.graph_json).nodes as GraphNode[] : []); }
      return frozen.get(revision)!;
    };
    const identity = (materialId: string) => {
      const material = this.runtime.getMaterialV2(materialId);
      if (material.project_id !== projectId && material.project_id !== null) conflict('候选的输入或产物不属于当前视频作品');
      return material;
    };
    const rows = store.db.prepare("SELECT * FROM graph_node_runs WHERE project_id=? AND status='succeeded' ORDER BY created_at DESC").all(projectId);
    const candidates = rows.flatMap((row): Candidate[] => {
      const node = nodesAt(Number(row.graph_revision)).find(n => n.id === row.node_id && n.params.workbench_video_candidate === true);
      if (!node) return [];
      const outputs: Candidate['outputs'] = {};
      for (const [port, materialId] of Object.entries(JSON.parse(String(row.outputs_json)) as Record<string, unknown>)) {
        if (typeof materialId !== 'string') continue;
        const material = identity(materialId);
        if (material.project_id !== projectId) conflict('候选产物不属于当前视频作品');
        outputs[port] = { material_id: material.material_id, sha256: material.sha256, mime_type: material.mime_type };
      }
      const video = outputs.video;
      if (!video || !video.mime_type.startsWith('video/')) return [];
      const params = node.params, overrides = (params.instance_overrides ?? {}) as Record<string, unknown>;
      const executedPrompt = overrides[String(params.workbench_prompt_port)];
      const inputs = JSON.parse(String(row.inputs_json)) as Record<string, string>;
      // A text node has no source port (the gate refused any input); any other candidate still needs the actual first frame it ran with.
      const textNode = params.workbench_video_input_mode === 'text', sourceId = textNode ? undefined : inputs[String(params.workbench_source_port)];
      const source = typeof sourceId === 'string' ? identity(sourceId) : null;
      const referenceId = inputs[String(params.workbench_reference_video_port)], referenceVideo = referenceId ? identity(referenceId) : null;
      if (!source && !textNode) return [];
      const receipt = store.db.prepare('SELECT receipt_json FROM graph_provider_tasks WHERE node_run_id=?').get(String(row.node_run_id));
      let parameters: Candidate['parameters'] = null, inputMode: Candidate['input_mode'] = null;
      try {
        const gate = frozenVideoGate(JSON.parse(String(receipt?.receipt_json)))?.gate;
        const parsed = VideoCandidateParameters.safeParse(gate?.parameters), mode = VideoInputMode.safeParse(gate?.input_mode);
        if (parsed.success) parameters = parsed.data;
        if (mode.success) inputMode = mode.data;
      } catch { /* Missing historical evidence stays unknown, never inferred from current canvas values. */ }
      if (textNode && inputMode !== 'text') return [];
      return [{ material_id: video.material_id, sha256: video.sha256, node_id: node.id, node_run_id: String(row.node_run_id),
        shot_id: String(params.workbench_video_shot_id), shot_title: String(params.workbench_video_shot_title),
        prompt: typeof executedPrompt === 'string' ? executedPrompt : String(params.workbench_prompt), binding_id: String(params.workbench_video_binding),
        ...(typeof params.workbench_prompt_enhancement_id === 'string' ? { prompt_enhancement_id: params.workbench_prompt_enhancement_id, original_prompt: String(params.workbench_original_prompt) } : {}),
        region: nodeTarget(params) as Candidate['region'], stage: stageOf(node), approval_id: textParam(node, 'workbench_video_approval_id'), site_reason: textParam(node, 'workbench_site_reason'),
        input_mode: inputMode, prompt_mode: (params.workbench_prompt_mode ?? 'direct') as Candidate['prompt_mode'], source: source ? { material_id: source.material_id, sha256: source.sha256 } : null,
        reference_video: referenceVideo ? { material_id: referenceVideo.material_id, sha256: referenceVideo.sha256 } : null,
        parameters, outputs, created_at: String(row.created_at) }];
    });
    const prepared = graph.nodes.filter(n => n.params.workbench_video_candidate === true).map(n => ({ node_id: n.id, shot_id: String(n.params.workbench_video_shot_id),
      shot_title: String(n.params.workbench_video_shot_title), prompt: String(n.params.workbench_prompt), binding_id: String(n.params.workbench_video_binding),
      ...(typeof n.params.workbench_prompt_enhancement_id === 'string' ? { prompt_enhancement_id: n.params.workbench_prompt_enhancement_id, original_prompt: String(n.params.workbench_original_prompt) } : {}),
      input_mode: VideoInputMode.safeParse(n.params.workbench_video_input_mode).data ?? null, prompt_mode: (n.params.workbench_prompt_mode ?? 'direct') as Prepared['prompt_mode'], stage: stageOf(n), submitted: jobs.some(j => j.node_id === n.id) }));
    for (const node of graph.nodes.filter(n => n.params.workbench_motion_binding !== undefined)) prepared.push({ node_id: node.id,
      shot_id: String(node.params.workbench_motion_shot_id), shot_title: String(node.params.workbench_motion_shot_title),
      prompt: String((node.params.workbench_motion_input as { prompt: string }).prompt), binding_id: String(node.params.workbench_motion_binding), input_mode: null,
      ...(typeof node.params.workbench_prompt_enhancement_id === 'string' ? { prompt_enhancement_id: node.params.workbench_prompt_enhancement_id, original_prompt: String(node.params.workbench_original_prompt) } : {}),
      prompt_mode: 'direct', stage: 'sample', submitted: jobs.some(j => j.node_id === node.id) });
    // An approved sample adopted as the final shows up as a `final` candidate of the very same video (same run, same material); the newest entries come first like the real runs.
    const records = this.adoptedRecords(projectId);
    const adopted = records.flatMap((record): Candidate[] => { const sample = candidates.find(c => c.node_run_id === record.node_run_id && c.stage === 'sample' && c.material_id === record.material_id); return sample ? [{ ...sample, stage: 'final', approval_id: record.approval_id, created_at: record.adopted_at }] : []; });
    candidates.unshift(...adopted.sort((a, b) => b.created_at.localeCompare(a.created_at)));
    const approvals = listApprovals(store.db, projectId), all = [...candidates, ...this.depth().candidates(projectId)];
    const view = VideoWorkspaceView.parse({ project_id: projectId, name: this.runtime.getProject(projectId).name, graph_revision: graph.revision,
      selected_shots: marker.params.selected_shots ?? {}, candidates: all, prepared, sample_approvals: approvals.map(approvalView),
      shots: this.shotStages(all, prepared, approvals.map(approvalView), jobs),
      usage: { samples: all.filter(c => c.stage === 'sample').length, finals: all.filter(c => c.stage === 'final').length, coins_total: coinsOfNodeRuns(store.db, [...new Set(all.map(c => c.node_run_id))]) }, jobs });
    return { ...view, pipeline: videoPipeline(this.runtime, view, new Map(records.flatMap(record => record.measured ? [[record.node_run_id, record.measured] as const] : []))) };
  }
  /**
   * What making the final of a shot costs. The sample is generated at the final quality (~1MP) and an approved sample is adopted as the final, so the answer is 0 coins with the reason.
   * An older ~0.5MP sample cannot be adopted (nothing to estimate: sample again); no sample with known parameters yet means null.
   */
  private finalEstimate(sample: Candidate | undefined): VideoShotStages['final_estimate'] {
    const parameters = sample?.parameters;
    if (!sample || !parameters || !withinVideoPixelBudget(parameters.width, parameters.height)) return null;
    return { expected_coins: 0, basis: 'estimate', note: '样片即成片（约1MP），认可后直接定为成片，不再重新生成' };
  }
  /** Sample versus final of every shot: what exists, which sample the user approved, and whether a final is still being generated. */
  private shotStages(candidates: Candidate[], prepared: Prepared[], approvals: VideoSampleApproval[], jobs: ReadonlyArray<{ node_id: string; status: string }>): VideoShotStages[] {
    const titles = new Map<string, string>();
    for (const item of [...prepared, ...candidates]) if (!titles.has(item.shot_id)) titles.set(item.shot_id, item.shot_title);
    return [...titles].map(([shotId, title]) => {
      const mine = candidates.filter(c => c.shot_id === shotId), finals = mine.filter(c => c.stage === 'final'), approval = [...approvals].reverse().find(a => a.shot_id === shotId);
      const latest = finals[0], size = latest?.parameters;
      // The sample the estimate is made from: the one the user approved, else the newest sample.
      const samples = mine.filter(c => c.stage === 'sample'), basis = samples.find(c => c.node_run_id === approval?.node_run_id) ?? samples[0];
      const inFlight = prepared.some(p => p.shot_id === shotId && p.stage === 'final' && jobs.some(j => j.node_id === p.node_id && !TERMINAL_JOB.has(j.status)));
      // The estimate answers "what will the final cost": once the shot has its final there is nothing left to estimate.
      return { shot_id: shotId, shot_title: title, sample_count: mine.length - finals.length, final_count: finals.length,
        final_estimate: finals.length > 0 || inFlight ? null : this.finalEstimate(basis),
        approved_sample: approval ? { approval_id: approval.approval_id, node_run_id: approval.node_run_id, material_id: approval.sample_material_id } : null,
        final: latest && size ? { material_id: latest.material_id, node_run_id: latest.node_run_id, width: size.width, height: size.height } : null,
        final_in_flight: inFlight };
    });
  }
  private prepared(projectId: string, node: GraphNode, revision: number): PreparedVideoCandidate {
    const overrides = node.params.instance_overrides as Record<string, unknown>;
    const planned = node.params.workbench_planned_size as { width: number; height: number } | undefined;
    return PreparedVideoCandidate.parse({ project_id: projectId, node_id: node.id, shot_id: node.params.workbench_video_shot_id, graph_revision: revision, binding_id: node.params.workbench_video_binding,
      region: nodeTarget(node.params), stage: stageOf(node), width: planned?.width ?? overrides[String(node.params.workbench_width_port)], height: planned?.height ?? overrides[String(node.params.workbench_height_port)],
      site_reason: textParam(node, 'workbench_site_reason'), generation_submitted: false });
  }
  private frozenJob(projectId: string, jobId: string) {
    const row = this.runtime.getStore().db.prepare('SELECT node_id,snapshot_json FROM graph_jobs WHERE project_id=? AND job_id=?').get(projectId, jobId);
    if (!row) conflict('原任务不属于当前作品');
    const snapshot = JSON.parse(String(row!.snapshot_json)) as { graph_revision: number; input_material_ids: Record<string, string> };
    const revision = this.runtime.getStore().getGraphRevision(projectId, snapshot.graph_revision);
    const node = revision && (JSON.parse(revision.graph_json).nodes as GraphNode[]).find(n => n.id === row!.node_id && n.params.workbench_video_candidate === true);
    if (!node) conflict('原任务缺少冻结的视频镜头，不能根据当前画布重建历史');
    return { node: node!, snapshot };
  }
  private frozenInput(projectId: string, node: GraphNode, inputs: Record<string, string>) {
    const p = node.params, binding = this.bindings().find(b => b.binding_id === p.workbench_video_binding);
    let value = p.workbench_video_input;
    if (value && typeof value === 'object') {
      const overrides = p.instance_overrides as Record<string, unknown>;
      value = { ...value, binding_id: p.workbench_video_binding, shot_id: p.workbench_video_shot_id, shot_title: p.workbench_video_shot_title, input_mode: p.workbench_video_input_mode,
        ...(p.paid_target ? { paid_target: p.paid_target } : {}),
        ...(p.workbench_video_input_mode !== 'text' ? { source: p.workbench_video_source } : {}),
        ...(p.workbench_reference_video ? { reference_video: p.workbench_reference_video } : {}), prompt: p.workbench_prompt_port ? overrides[String(p.workbench_prompt_port)] : '', steps: overrides[String(p.workbench_steps_port)],
        seed: overrides[String(p.workbench_seed_port)], prompt_format: p.workbench_prompt_format, instance_type: p.runninghub_instance_type,
        ...(p.workbench_duration_port ? { duration_seconds: overrides[String(p.workbench_duration_port)] } : {}) };
    }
    if (!value && binding) {
      const workflow = this.workflows.getWorkflow(projectId, String(p.workflow_id), Number(p.workflow_revision));
      if (!nodeOnBinding(node, binding)
        || snapshotHash(workflow.doc) !== snapshotHash(binding.doc) || snapshotHash(workflow.io_schema) !== snapshotHash(binding.io_schema)) return null;
      const overrides = p.instance_overrides as Record<string, unknown>, mode = videoInputMode(binding);
      value = { binding_id: binding.binding_id, shot_id: p.workbench_video_shot_id, shot_title: p.workbench_video_shot_title, input_mode: mode,
        ...(p.paid_target ? { paid_target: p.paid_target } : {}),
        prompt: binding.prompt_port ? overrides[binding.prompt_port] : '', prompt_format: p.workbench_prompt_format, ...(mode !== 'text' ? { source: p.workbench_video_source } : {}),
        ...(p.workbench_reference_video ? { reference_video: p.workbench_reference_video } : {}),
        duration_seconds: mode === 'text' ? videoTextSample(binding).duration_seconds : overrides[binding.duration_port!], steps: overrides[binding.steps_port],
        seed: overrides[binding.seed_port], instance_type: p.runninghub_instance_type };
    }
    const parsed = PrepareVideoCandidateInput.omit({ idempotency_key: true }).safeParse(value);
    if (!parsed.success) return null;
    const input = parsed.data, expected = input.input_mode === 'text' ? {} : { [String(p.workbench_source_port)]: input.source?.material_id,
      ...(input.reference_video ? { [String(p.workbench_reference_video_port)]: input.reference_video.material_id } : {}) };
    return snapshotHash(inputs) === snapshotHash(expected) ? input : null;
  }
  async attempts(projectId: string): Promise<VideoWorkspaceAttempts> {
    this.marker(projectId);
    const observer = new WorkbenchTaskObservationService(this.runtime), attempts: VideoWorkspaceAttempts['attempts'] = [];
    const rows = this.runtime.getStore().db.prepare('SELECT job_id FROM graph_jobs WHERE project_id=? ORDER BY created_at DESC,job_id DESC').all(projectId);
    for (const row of rows) {
      let frozen: ReturnType<VideoWorkspaceService['frozenJob']>;
      try { frozen = this.frozenJob(projectId, String(row.job_id)); } catch (error) { if (error instanceof PlatformError && error.code === 'GRAPH_CONFLICT') continue; throw error; }
      const { node, snapshot } = frozen, task = await observer.detail('graph_job', String(row.job_id), projectId);
      const input = this.frozenInput(projectId, node, snapshot.input_material_ids);
      const unresolved = task.task.external_outcome_unknown || task.steps.some(s => s.status === 'missing' || (s.provider_state !== null && !['failed', 'canceled'].includes(s.provider_state)));
      const isFinal = stageOf(node) === 'final';
      const reason = isFinal ? '失败的旧成片不重做：成片现在就是认可的样片本身（POST /workbench/videos/:id/finals 直接把认可的样片定为成片，不再生成）'
        : task.task.source_status !== 'failed' ? '仅明确失败的镜头可准备重做；运行中、取消或成功任务保留原状态'
        : unresolved ? '原外部任务仍未确认失败，或已有远端产物待收取；先对账原任务，不重新生成'
        : !input ? '缺少完整冻结输入，不能用当前画布猜测原请求' : '只准备本失败镜头的新候选；提交时另走现有报价、授权及GraphJob，可能再次计费';
      attempts.push({ job_id: String(row.job_id), node_id: node.id, graph_revision: snapshot.graph_revision,
        shot_id: String(node.params.workbench_video_shot_id), shot_title: String(node.params.workbench_video_shot_title), generation_input: input,
        binding_revision: typeof node.params.workbench_video_binding_revision === 'number' ? node.params.workbench_video_binding_revision : null,
        binding_definition_sha256: typeof node.params.workbench_video_binding_sha256 === 'string' ? node.params.workbench_video_binding_sha256 : null,
        provider_prompt_sha256: typeof node.params.expected_provider_prompt_sha256 === 'string' ? node.params.expected_provider_prompt_sha256 : null,
        retry_of_job_id: typeof node.params.workbench_video_retry_of_job_id === 'string' ? node.params.workbench_video_retry_of_job_id : null,
        task, retry: { allowed: !isFinal && task.task.source_status === 'failed' && !unresolved && input !== null, reason, generation_submitted: false } });
    }
    return VideoWorkspaceAttempts.parse({ project_id: projectId, attempts });
  }
  async retry(projectId: string, raw: unknown): Promise<PreparedVideoCandidate> {
    const input = PrepareVideoRetryInput.parse(raw), nodeId = 'video_' + snapshotHash(input.idempotency_key).slice(0, 24);
    const replay = this.marker(projectId).graph.nodes.find(n => n.id === nodeId);
    if (replay) {
      if (replay.params.workbench_video_retry_sha256 !== snapshotHash(input)) conflict('同一个重做请求键的内容已改变');
      return this.prepared(projectId, replay, this.graph.getGraph(projectId).revision);
    }
    const attempt = (await this.attempts(projectId)).attempts.find(a => a.job_id === input.job_id);
    if (!attempt) conflict('原任务不是当前作品的视频镜头');
    if (!attempt!.retry.allowed) conflict(attempt!.retry.reason);
    const { node } = this.frozenJob(projectId, input.job_id), binding = this.binding(node.params.workbench_video_binding);
    const workflow = this.workflows.getWorkflow(projectId, String(node.params.workflow_id), Number(node.params.workflow_revision));
    if (!nodeOnBinding(node, binding)
      || (node.params.workbench_video_binding_sha256 !== undefined && node.params.workbench_video_binding_sha256 !== binding.definition_sha256)
      || snapshotHash(workflow.doc) !== snapshotHash(binding.doc) || snapshotHash(workflow.io_schema) !== snapshotHash(binding.io_schema)) conflict('原镜头执行绑定已改变，不能把更换路线称为重做原镜头');
    return this.prepare(projectId, { ...attempt!.generation_input!, idempotency_key: input.idempotency_key }, input);
  }
  /** `options.allowPendingQualification` is internal (the inline-binding probe creates the node whose run qualifies a new inline binding); it is not part of the public input. */
  async prepare(projectId: string, raw: unknown, retry?: PrepareVideoRetryInput, options: { allowPendingQualification?: boolean } = {}): Promise<PreparedVideoCandidate> {
    const input = PrepareVideoCandidateInput.parse(raw), digest = requestDigest(input), nodeId = 'video_' + snapshotHash(input.idempotency_key).slice(0, 24);
    if (input.paid_target && input.paid_target.shot_id.split('.')[1] !== input.shot_id) invalid('paid_target.shot_id 必须是画幅前缀加当前 shot_id（如 9x16.S1）');
    const replay = this.marker(projectId).graph.nodes.find(n => n.id === nodeId);
    if (replay) {
      if (replay.params.workbench_video_request_sha256 !== digest) conflict('同一个视频候选请求键的内容已改变');
      return this.prepared(projectId, replay, this.graph.getGraph(projectId).revision);
    }
    this.runtime.assertProjectWritable(projectId);
    if (retry && this.graph.getGraph(projectId).revision !== retry.expected_revision) conflict('重做前作品修订已改变');
    const text = input.input_mode === 'text', requested = input.source, referenceRef = input.reference_video;
    if (text ? requested !== undefined : requested === undefined) invalid(text ? '纯文本视频请求不能带参考图 source' : '首帧视频请求必须提供首帧 source');
    if ((input.input_mode === 'reference_video') !== Boolean(referenceRef)) invalid('动作参考模式必须提供 reference_video，其他模式不能携带参考视频');
    const binding = this.binding(input.binding_id), mode = videoInputMode(binding);
    if (mode !== input.input_mode) conflict(`请求是${MODE_LABEL[input.input_mode]}，执行方案 ${binding.binding_id} 是${MODE_LABEL[mode]}`);
    // A motion route whose prompt is H3's own field needs the agent's six-part prompt: refused here, before the provider is asked anything.
    if (mode === 'reference_video') { validateMotionWindow(input.duration_seconds); requireMotionPrompt(binding, input.prompt); }
    let source: ReturnType<typeof videoSources> | null = null, size: { width: number; height: number };
    if (text) {
      // The workflow fixes a text sample's duration (its 17k+5 frame count) and aspect; both are checked locally before the provider is asked.
      validateVideoBinding(binding);
      const fixed = videoTextSample(binding);
      if (input.duration_seconds !== fixed.duration_seconds) conflict(`纯文本路线的时长由工作流固定为 ${fixed.duration_seconds} 秒（${fixed.frames} 帧）；请求是 ${input.duration_seconds} 秒`);
      await qualifyVideoBinding(binding, this.clients, options.allowPendingQualification === true, this.localOptions(true));
      size = fixed;
    } else {
      // Cheap identity first, so a wrong project, type or SHA never reaches the provider; videoSource re-reads the bytes after qualification.
      const declared = this.runtime.getMaterialV2(requested!.material_id);
      if (declared.project_id !== projectId && declared.project_id !== null)
        badInput(`参考图片 ${requested!.material_id} 属于另一个项目（${declared.project_id}），不能直接用在本项目`,
          `先用 acp materials-v2 upload --file <图片> 把它登记到本项目（project_id=${projectId}），再用返回的 material_id 和 sha256 重试；没有生成，也没有扣费。`);
      if (declared.type_id !== 'image') badInput(`参考素材 ${requested!.material_id} 不是图片（${declared.type_id}）`, '首帧和动作路线的 source 必须是图片素材；没有生成，也没有扣费。');
      if (declared.sha256 !== requested!.sha256) badInput(`参考图片 ${requested!.material_id} 的 SHA 与请求不一致`, '用素材的实际 sha256 重试（acp materials-v2 get 可读出）；没有生成，也没有扣费。');
      await qualifyVideoBinding(binding, this.clients, options.allowPendingQualification === true, this.localOptions(true));
      source = videoSources(this.runtime, projectId, requested!, referenceRef); size = videoSampleDimensions(binding, source);
      if (source.reference_video && !source.reference_video.has_audio)
        badInput('动作参考视频没有音轨：此动作路线需要参考视频带原音轨', '重新导出参考视频时保留音轨（ffmpeg 不要加 -an），上传后用新的 material_id 重试；没有生成，也没有扣费。');
      if (source.reference_video && source.reference_video.duration_seconds + 0.05 < input.duration_seconds)
        badInput(`动作参考视频只有 ${source.reference_video.duration_seconds.toFixed(2)} 秒，短于请求的 ${input.duration_seconds} 秒`,
          `把 duration_seconds 改为不超过 ${Math.floor(source.reference_video.duration_seconds)}，或换一段更长的参考视频；没有生成，也没有扣费。`);
    }
    if (input.paid_target && !(input.paid_target.shot_id.startsWith('9x16.') ? size.width < size.height : size.width > size.height)) invalid('paid_target 画幅与执行方案实际输出方向不符');
    const enhancement = binding.prompt_mode !== 'auto_reference' ? await this.runtime.enhanceGenerationPrompt(projectId, {
      idempotency_key: `video:${nodeId}`, point: 'video.workspace', binding_id: binding.binding_id, prompt: input.prompt,
      duration_seconds: input.duration_seconds, prompt_format: input.prompt_format, source_material_id: requested?.material_id,
      reference_video_material_id: referenceRef?.material_id,
    }) : null;
    const generationPrompt = enhancement?.prompt ?? input.prompt;
    await validateVideoPrompt(binding, generationPrompt, input.prompt_format, input.duration_seconds);
    const geometryOverrides = videoGeometryOverrides(binding, source ?? size, size);
    // Qualification/prompt checks yield; the original task may have reconciled while they were running.
    if (retry) {
      const latest = (await this.attempts(projectId)).attempts.find(a => a.job_id === retry.job_id);
      if (!latest?.retry.allowed) conflict(latest?.retry.reason ?? '原失败任务已变化');
    }
    return this.runtime.getStore().transaction(() => {
      const { graph } = this.marker(projectId), duplicate = graph.nodes.find(n => n.id === nodeId);
      if (duplicate) { if (duplicate.params.workbench_video_request_sha256 !== digest) conflict('视频候选请求并发冲突'); return this.prepared(projectId, duplicate, graph.revision); }
      this.runtime.assertProjectWritable(projectId);
      if (retry && graph.revision !== retry.expected_revision) conflict('准备重做期间作品修订已改变');
      if (source && snapshotHash(videoSources(this.runtime, projectId, requested!, referenceRef)) !== snapshotHash(source)) conflict('准备期间视频来源已变化');
      const workflow = this.workflows.createWorkflow(projectId, { name: binding.title, doc: binding.doc, io_schema: binding.io_schema });
      const ref: SongMaterialIdentity | null = source ? { material_id: source.material_id, sha256: source.sha256 } : null, sourceNode = nodeId + '_source';
      const node: GraphNode = { id: nodeId, kind: 'workflow', title: `视频样片 · ${input.shot_title}`,
        params: { type_id: 'workflow.new', ...(binding.region === 'local' ? { backend: 'comfyui', preferred_backend: 'comfyui', execution_backend: 'comfyui' } : { backend: 'runninghub', preferred_backend: 'runninghub', execution_backend: 'runninghub' }),
          workflow_id: workflow.workflow_id, workflow_revision: workflow.revision,
          ...(binding.region === 'local' ? {} : { runninghub_region: binding.region, runninghub_workflow_id: binding.cloud_workflow_id }), expected_provider_prompt_sha256: binding.qualification.provider_prompt_sha256,
          // An inline binding runs the platform's own graph; the node says so and names where to find it, so the quote's node hash covers the graph version.
          // A local one runs it on this machine's ComfyUI (no runninghub_* key at all; it has no instance tier, so the input's instance_type is ignored).
          ...(binding.region === 'local' ? { inline_target: 'local', inline_graph_ref: { kind: 'video', binding_id: binding.binding_id } }
            : binding.submit_mode === 'inline' ? { runninghub_submit_mode: 'inline', runninghub_inline_graph_ref: { kind: 'video', binding_id: binding.binding_id } } : {}),
          ...(binding.region === 'local' ? {} : { runninghub_instance_type: input.instance_type }), video_generation_stage: { stage: 'sample' },
          ...(input.paid_target ? { paid_target: input.paid_target } : {}),
          // A text route has no duration port: its graph fixes the frame count, and the request was checked against it above.
          instance_overrides: { ...(binding.prompt_port ? { [binding.prompt_port]: generationPrompt } : {}), ...(binding.duration_port ? { [binding.duration_port]: input.duration_seconds } : {}),
            ...geometryOverrides, [binding.steps_port]: input.steps, [binding.seed_port]: input.seed },
          workbench_planned_size: size, workbench_prompt_mode: binding.prompt_mode ?? 'direct', ...(referenceRef ? { workbench_reference_video: referenceRef, workbench_reference_video_port: binding.reference_video_port } : {}),
          workbench_video_candidate: true, workbench_video_binding: binding.binding_id, workbench_video_input_mode: input.input_mode, ...(ref ? { workbench_video_source: ref } : {}),
          workbench_video_shot_id: input.shot_id, workbench_video_shot_title: input.shot_title, workbench_prompt: generationPrompt, workbench_prompt_format: input.prompt_format,
          ...(enhancement ? { workbench_original_prompt: input.prompt, workbench_prompt_enhancement_id: enhancement.enhancement_id } : {}),
          ...(input.site_reason ? { workbench_site_reason: input.site_reason } : {}),
          workbench_video_request_sha256: digest, workbench_prompt_port: binding.prompt_port, ...(binding.source_port ? { workbench_source_port: binding.source_port } : {}),
          workbench_video_input: Object.fromEntries(Object.entries(input).filter(([key]) => key !== 'idempotency_key')), workbench_video_binding_sha256: binding.definition_sha256, workbench_video_binding_revision: binding.revision,
          workbench_steps_port: binding.steps_port, workbench_seed_port: binding.seed_port, ...(binding.duration_port ? { workbench_duration_port: binding.duration_port } : {}),
          ...(retry ? { workbench_video_retry_of_job_id: retry.job_id, workbench_video_retry_sha256: snapshotHash(retry) } : {}),
          workbench_width_port: binding.width_port, workbench_height_port: binding.height_port },
        // Every declared output keeps its port (latent and other files included), so a run commits all of them with lineage.
        ports: [...binding.io_schema.inputs.filter(p => p.type.startsWith('material.')).map(p => ({ name: p.port, kind: p.type, direction: 'in' as const, required: p.required })),
          ...binding.io_schema.outputs.map(p => ({ name: p.port, kind: p.type, direction: 'out' as const, required: false }))],
      } as GraphNode;
      // A text candidate has no reference node or edge: its lineage is the prompt and the fixed route alone.
      const ops: GraphPatchOp[] = ref ? [
        { op: 'add_node', node: { id: sourceNode, kind: 'material', title: '固定首帧参考', material_id: ref.material_id, params: { type_id: 'material.image', mode: 'import' }, ports: [{ name: 'image', kind: 'material.image', direction: 'out', required: false }] } },
        { op: 'add_node', node },
        { op: 'add_edge', edge: { id: nodeId + '_input', from_node: sourceNode, from_port: 'image', to_node: nodeId, to_port: binding.source_port! } },
      ] : [{ op: 'add_node', node }];
      if (referenceRef) ops.push(
        { op: 'add_node', node: { id: nodeId + '_reference', kind: 'material', title: '固定动作参考视频', material_id: referenceRef.material_id, params: { type_id: 'material.video', mode: 'import' }, ports: [{ name: 'video', kind: 'material.video', direction: 'out', required: false }] } },
        { op: 'add_edge', edge: { id: nodeId + '_reference_input', from_node: nodeId + '_reference', from_port: 'video', to_node: nodeId, to_port: binding.reference_video_port! } });
      const next = this.graph.applyGraphPatch(projectId, { base_revision: graph.revision, ops,
        note: ref ? `准备视频样片候选（${input.shot_id}）；尚未提交生成` : `准备纯文本视频样片候选（${input.shot_id}）；无参考图，尚未提交生成` });
      return this.prepared(projectId, node, next.revision);
    });
  }
  /** A succeeded run with the graph node frozen at run time. */
  private frozenRun(projectId: string, nodeRunId: string): { node: GraphNode; created_at: string } {
    const row = this.runtime.getStore().db.prepare("SELECT node_id,graph_revision,created_at FROM graph_node_runs WHERE project_id=? AND node_run_id=? AND status='succeeded'").get(projectId, nodeRunId);
    const revision = row && this.runtime.getStore().getGraphRevision(projectId, Number(row.graph_revision));
    const node = revision && (JSON.parse(revision.graph_json).nodes as GraphNode[]).find(n => n.id === row.node_id && n.params.workbench_video_candidate === true);
    if (!row || !node) throw new PlatformError('TASK_NOT_FOUND', '本作品没有这条成功的视频样片', '从视频工作区的候选列表选择样片。', 404);
    return { node, created_at: String(row.created_at) };
  }
  /** A sample attempt is named by its GraphJob id or its run id; both resolve to the succeeded run that produced the video. */
  private attemptRun(projectId: string, attempt: string): string {
    const db = this.runtime.getStore().db, job = db.prepare('SELECT run_ids_json FROM graph_jobs WHERE project_id=? AND job_id=?').get(projectId, attempt);
    if (!job) return attempt;
    const ids = JSON.parse(String(job.run_ids_json)) as string[];
    const done = ids.filter(id => db.prepare("SELECT 1 FROM graph_node_runs WHERE project_id=? AND node_run_id=? AND status='succeeded'").get(projectId, id));
    if (done.length !== 1) throw new PlatformError('GRAPH_CONFLICT', '这个任务没有唯一成功的样片运行', '从视频工作区的候选列表选择样片。', 409);
    return done[0]!;
  }
  /** The sample's route must still be the one it ran on (local check only: nothing is asked of the provider). */
  private routeBinding(node: GraphNode): VideoExecutionBinding {
    const binding = this.binding(node.params.workbench_video_binding);
    if (!nodeOnBinding(node, binding)
      || (node.params.workbench_video_binding_sha256 !== undefined && node.params.workbench_video_binding_sha256 !== binding.definition_sha256)) conflict('样片之后执行绑定已改变：重新准备样片并请用户认可');
    return binding;
  }
  private async sameRoute(node: GraphNode): Promise<VideoExecutionBinding> {
    const binding = this.routeBinding(node);
    await qualifyVideoBinding(binding, this.clients, false, this.localOptions(false));
    return binding;
  }
  /**
   * The user's approval of one sample, the only thing that allows the final of that shot (the approved sample is adopted as the final). Called by the page route behind the web-only credential; the Runtime writes the
   * page identity and an agent never supplies it. `attempt` names the sample: its GraphJob id (as in the attempts list) or its run id (as on the candidate).
   * Idempotent: approving the same sample again returns the stored decision.
   */
  async approveSample(projectId: string, attempt: string, raw: unknown): Promise<VideoSampleApproval> {
    const input = ApproveVideoSampleInput.parse(raw ?? {});
    this.marker(projectId);
    const nodeRunId = this.attemptRun(projectId, attempt);
    const db = this.runtime.getStore().db, existing = approvalForRun(db, projectId, nodeRunId);
    if (existing) return approvalView(existing);
    this.runtime.assertProjectWritable(projectId);
    const { node } = this.frozenRun(projectId, nodeRunId), candidate = this.get(projectId).candidates.find(c => c.node_run_id === nodeRunId);
    if (!candidate || stageOf(node) !== 'sample') throw new PlatformError('TASK_NOT_FOUND', '只有本作品成功的样片可以被认可', '在视频工作区选择一条样片。', 404);
    const binding = await this.sameRoute(node), actual = this.runtime.readMaterialV2Bytes(candidate.material_id);
    this.runtime.assertProjectWritable(projectId);
    if (!actual.mime.startsWith('video/') || sha(actual.bytes) !== candidate.sha256) conflict('样片视频文件与版本记录不一致，不能认可');
    const receipt = sampleReceipt(db, projectId, nodeRunId);
    if (!receipt) conflict('样片缺少提交闸门回执，不能认可');
    const facts = approvalFacts(receipt!, binding.geometry.stride, volatileFields(binding)), sampleConfig = receipt!.configuration as { width: number; height: number };
    if (!withinVideoPixelBudget(sampleConfig.width, sampleConfig.height))
      badInput(`这条样片是 ${sampleConfig.width}x${sampleConfig.height}（旧的约0.5MP样片），不是约1MP（768x1344）：认可后它也不能直接定为成片`, '重新生成样片（现在样片就是约1MP的成片画质），再认可新的样片。');
    const job = (db.prepare('SELECT job_id,run_ids_json FROM graph_jobs WHERE project_id=? AND node_id=? ORDER BY created_at DESC').all(projectId, node.id) as Array<{ job_id: string; run_ids_json: string }>)
      .find(row => (JSON.parse(row.run_ids_json) as string[]).includes(nodeRunId));
    if (!job) conflict('找不到这条样片对应的图任务');
    const approvalId = 'vsa_' + randomUUID(), at = new Date().toISOString();
    try {
      db.prepare('INSERT INTO video_sample_approvals (approval_id,project_id,shot_id,job_id,node_id,node_run_id,sample_material_id,sample_video_sha256,source_sha256,sample_configuration_sha256,approved_final_configuration_sha256,final_width,final_height,note,actor_json,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(approvalId, projectId, candidate.shot_id, job!.job_id, node.id, nodeRunId, candidate.material_id, candidate.sha256, facts.sourceSha256, facts.sampleConfigurationSha256, facts.finalConfigurationSha256,
          facts.finalSize.width, facts.finalSize.height, input.note ?? null, JSON.stringify(VIDEO_PAGE_ACTOR), at);
    } catch (error) {
      const raced = approvalForRun(db, projectId, nodeRunId);
      if (raced) return approvalView(raced);
      throw error;
    }
    return approvalView(getApproval(db, projectId, approvalId)!);
  }
  /**
   * Make the final of an approved sample: the approved sample IS the final (it was generated at the final quality, ~1MP), so nothing is generated or paid. Every approval check of the
   * earlier "second generation" still runs: the stored human approval row, the sample's own gate receipt, the unchanged route, and the sample bytes the user watched. Then the sample's
   * video is registered as the shot's final (same material, `stage: final`, the approval id kept) in the work's own record. An older ~0.5MP sample cannot be adopted: sample again.
   * Idempotent per approval: adopting the same approval again returns the stored result.
   */
  adoptFinal(projectId: string, raw: unknown): AdoptedVideoFinal {
    const input = PrepareVideoFinalInput.parse(raw);
    this.marker(projectId);
    this.runtime.assertProjectWritable(projectId);
    const db = this.runtime.getStore().db, approval = getApproval(db, projectId, input.approval_id);
    if (!approval) throw new PlatformError('VALIDATION_FAILED', '没有这条样片认可记录：用户在视频页面认可样片后才能定成片', '请用户在视频页面认可样片；Agent 不能代替认可。', 422);
    const { node: sample } = this.frozenRun(projectId, approval.node_run_id), shotId = String(sample.params.workbench_video_shot_id);
    if (stageOf(sample) !== 'sample' || shotId !== approval.shot_id) conflict('认可记录与样片不一致');
    const existing = this.adoptedRecords(projectId).find(item => item.approval_id === approval.approval_id);
    if (existing) return this.adopted(projectId, existing);
    const binding = this.routeBinding(sample), receipt = sampleReceipt(db, projectId, approval.node_run_id);
    if (!receipt) conflict('被认可的样片缺少提交闸门回执');
    const facts = approvalFacts(receipt!, binding.geometry.stride, volatileFields(binding)), config = receipt!.configuration as { width: number; height: number; graph: Record<string, never> };
    if (!withinVideoPixelBudget(config.width, config.height))
      badInput(`被认可的样片是 ${config.width}x${config.height}（旧的约0.5MP样片），不是约1MP（768x1344）：它不能直接定为成片`, '重新生成样片（现在样片就是约1MP的成片画质）并请用户认可。');
    if (facts.finalSize.width !== config.width || facts.finalSize.height !== config.height) conflict('样片尺寸与规划的成片尺寸不同，不能直接定为成片：重新生成样片并请用户认可');
    if (facts.sourceSha256 !== approval.source_sha256 || facts.sampleConfigurationSha256 !== approval.sample_configuration_sha256 || facts.finalConfigurationSha256 !== approval.approved_final_configuration_sha256
      || facts.finalSize.width !== approval.final_width || facts.finalSize.height !== approval.final_height) conflict('认可之后样片的冻结配置发生变化：重新准备样片并请用户认可');
    // The first frame (or the text route) the user approved must still be exactly what the sample ran on.
    const ref = sample.params.workbench_video_source as SongMaterialIdentity | undefined, referenceRef = sample.params.workbench_reference_video as SongMaterialIdentity | undefined;
    if (videoInputMode(binding) === 'text') { if (ref !== undefined || snapshotHash(videoTextSource(binding)) !== approval.source_sha256) conflict('纯文本路线的固定来源与被认可的样片不同'); }
    else {
      if (!ref) conflict('首帧样片缺少固定首帧');
      if (snapshotHash(videoSources(this.runtime, projectId, ref!, referenceRef)) !== approval.source_sha256) conflict('首帧与被认可的样片不同');
    }
    // The same gate a final had to pass, with the final being the sample's own configuration: human approval, source, content, size and bytes are all re-verified.
    authorizeFinalStage(db, { projectId, shotId, approvalId: approval.approval_id, sourceSha256: approval.source_sha256, reference: facts.reference, stride: binding.geometry.stride,
      finalConfiguration: config, fields: volatileFields(binding), sampleBytesSha256: id => sha(this.runtime.readMaterialV2Bytes(id).bytes) });
    const candidate = this.get(projectId).candidates.find(c => c.node_run_id === approval.node_run_id && c.stage === 'sample');
    if (!candidate) throw new PlatformError('TASK_NOT_FOUND', '被认可的样片不在本作品的成功候选里', '在视频工作区选择一条样片。', 404);
    if (candidate.material_id !== approval.sample_material_id || candidate.sha256 !== approval.sample_video_sha256) conflict('被认可的样片文件与认可记录不一致');
    // Generation parameters are not a measurement: the final's decoded size has to be the frozen size.
    const measured = decodedVideoGeometry(this.runtime.readMaterialV2Bytes(approval.sample_material_id).bytes);
    if (!measured) return badInput('被认可的样片无法解码出真实尺寸和时长，不能定为成片', '重新生成样片（约1MP）并请用户认可新的样片。');
    if (!nearVideoSize(measured.width, config.width) || !nearVideoSize(measured.height, config.height))
      return badInput(`被认可的样片真实解码为 ${measured.width}×${measured.height}，与冻结尺寸 ${config.width}×${config.height} 不一致，不能定为成片`, '重新生成样片（约1MP）并请用户认可新的样片。');
    return this.runtime.getStore().transaction(() => {
      const { graph } = this.marker(projectId);
      this.runtime.assertProjectWritable(projectId);
      const records = this.adoptedRecords(projectId), raced = records.find(item => item.approval_id === approval.approval_id);
      if (raced) return this.adopted(projectId, raced);
      const record: AdoptedFinalRecord = { approval_id: approval.approval_id, shot_id: shotId, node_run_id: approval.node_run_id, material_id: approval.sample_material_id,
        sha256: approval.sample_video_sha256, width: config.width, height: config.height, adopted_at: new Date().toISOString(), measured };
      const next = this.graph.applyGraphPatch(projectId, { base_revision: graph.revision, note: `视频成片：样片 ${approval.node_run_id} 经用户认可直接定为镜头 ${shotId} 的成片（认可 ${approval.approval_id}）；不再生成，不额外付费`,
        ops: [{ op: 'bind_param', node_id: MARKER, param: 'adopted_finals', value: [...records, record] as never }] });
      return this.adopted(projectId, record, next.revision);
    });
  }
  /** The finals adopted from approved samples, oldest first (the work's own record on its marker node; malformed entries are ignored). */
  private adoptedRecords(projectId: string): AdoptedFinalRecord[] {
    const value = this.marker(projectId).marker.params.adopted_finals;
    return Array.isArray(value) ? value.filter((item): item is AdoptedFinalRecord => Boolean(item) && typeof item === 'object' && typeof (item as AdoptedFinalRecord).approval_id === 'string'
      && typeof (item as AdoptedFinalRecord).node_run_id === 'string' && typeof (item as AdoptedFinalRecord).material_id === 'string') : [];
  }
  private adopted(projectId: string, record: AdoptedFinalRecord, revision?: number): AdoptedVideoFinal {
    return AdoptedVideoFinal.parse({ project_id: projectId, shot_id: record.shot_id, approval_id: record.approval_id, stage: 'final', adopted: true,
      sample: { node_run_id: record.node_run_id, material_id: record.material_id, sha256: record.sha256 }, width: record.width, height: record.height, generation_submitted: false, extra_coins: 0,
      graph_revision: revision ?? this.graph.getGraph(projectId).revision, note: '样片即成片（约1MP）：认可的样片已直接定为成片，没有重新生成，不额外付费' });
  }
  /** The working version of one shot: an exact succeeded candidate of that shot whose stored bytes still match. Not human acceptance or final approval. */
  select(projectId: string, raw: unknown): VideoWorkspaceView {
    this.runtime.assertProjectWritable(projectId);
    const input = SelectVideoCandidateInput.parse(raw), view = this.get(projectId);
    const candidate = view.candidates.find(c => c.shot_id === input.shot_id && c.material_id === input.material_id);
    if (!candidate) return conflict('工作版必须来自本作品这一镜头的成功候选');
    const actual = this.runtime.readMaterialV2Bytes(input.material_id);
    if (!actual.mime.startsWith('video/') || sha(actual.bytes) !== candidate.sha256) conflict('候选视频文件与版本记录不一致');
    const { marker } = this.marker(projectId), selected = { ...(marker.params.selected_shots as Record<string, SongMaterialIdentity> | undefined ?? {}), [input.shot_id]: { material_id: candidate.material_id, sha256: candidate.sha256 } };
    this.graph.applyGraphPatch(projectId, { base_revision: input.expected_revision, ops: [{ op: 'bind_param', node_id: MARKER, param: 'selected_shots', value: selected }], note: `设置镜头 ${input.shot_id} 的视频工作版；不代表人类接受或成片审批` });
    return this.get(projectId);
  }
}
