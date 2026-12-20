import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { CreateProductionPlan, getNodeDefinition, PlatformError, portsForNodeConfig, PrepareVideoCandidateInput, type GraphNode, type ProductionAssetRef, type ReferenceVideoContract } from '@acp/contract';
import { PrepareReferenceExecutionInput, PreparedReferenceExecution, type AdvancedCreationPlan } from '@acp/contract';
import type { RuntimeService } from '../../../store.ts';
import type { ProductionPlanService } from '../../../tasks/production-plan-service.ts';
import { GraphService } from '../../../graph-service.ts';
import { WorkflowService } from '../../../workflows/workflow-service.ts';
import { snapshotHash } from '../../../execution/json-snapshot.ts';
import { nodeExecutionBackend } from '../../../execution/processing-placement.ts';
import { loadVideoBindings, validateVideoBinding, validateVideoPrompt, videoInputMode, videoSampleDimensions, videoSource, videoSources, videoTextSample } from '../workbench/video-binding.ts';
import { videoGeometryOverrides } from '../workbench/video-public-geometry.ts';
import { decodeCanonicalAudio, fullDecode, probeMedia, verifyPcmEqual } from '../../../media/production-media.ts';
import { parseTimelineSrt } from '../../../media/timeline-renderer.ts';
import { runACPTool } from '../../../media/acp-tools.ts';

const RECIPE = 'reference-video-remix@1';
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
function fail(message: string): never { throw new PlatformError('GRAPH_CONFLICT', message, '保留原参考契约、单镜候选与请求键；使用已有视频工作区准备准确镜头，未知任务只观察，不重投。', 409); }
type Ref = { material_id: string; sha256: string };

/** Link qualified prepared shots to the original production gates and timeline, without selecting or dispatching a new provider. */
export class ReferenceWorkbenchCompiler {
  private readonly graph: GraphService;
  private readonly workflows: WorkflowService;
  constructor(private readonly runtime: RuntimeService, private readonly plans: ProductionPlanService) {
    this.graph = new GraphService(runtime.getStore()); this.workflows = new WorkflowService(runtime.getStore());
  }
  private get store() { return this.runtime.getStore(); }
  private material(project: string, ref: Ref) {
    const descriptor = this.runtime.getMaterialV2(ref.material_id), actual = this.runtime.readMaterialV2Bytes(ref.material_id);
    if (descriptor.project_id !== null && descriptor.project_id !== project || descriptor.sha256 !== ref.sha256 || sha(actual.bytes) !== ref.sha256 || actual.bytes.length !== descriptor.size_bytes || actual.mime !== descriptor.mime_type) fail('参考交接素材归属、实际字节或SHA不符');
    return { ...actual, descriptor };
  }
  private replay(project: string, input: PrepareReferenceExecutionInput, digest: string) {
    const row = this.store.db.prepare('SELECT plan_id FROM production_plans WHERE project_id=? AND idempotency_key=?').get(project, `reference-execution:${input.idempotency_key}`);
    if (!row) return null;
    const plan = this.plans.get(String(row.plan_id));
    const saved = this.store.db.prepare("SELECT node_snapshot_json FROM production_plan_stages WHERE plan_id=? AND stage_id='assemble'").get(plan.plan_id);
    const snapshot = saved ? JSON.parse(String(saved.node_snapshot_json)) : null;
    const marker = Object.values(snapshot?.nodes ?? {}).map((node: any) => node.params?.reference_workbench_compile).find(Boolean) as { request_sha256: string; planning_material_id: string; graph_revision: number } | undefined;
    if (!marker || marker.request_sha256 !== digest || marker.planning_material_id !== input.plan_ref.material_id) fail('参考重构执行请求键已绑定其他内容或原冻结快照损坏');
    return PreparedReferenceExecution.parse({ project_id: project, planning_material_id: marker.planning_material_id, graph_revision: marker.graph_revision, production_plan: plan, generation_submitted: false });
  }
  private unused(project: string, node: GraphNode) {
    if (this.store.db.prepare('SELECT 1 FROM graph_jobs WHERE project_id=? AND node_id=?').get(project, node.id) ||
      this.store.db.prepare('SELECT 1 FROM graph_node_runs WHERE project_id=? AND node_id=?').get(project, node.id) ||
      this.store.db.prepare("SELECT 1 FROM production_plan_stages s JOIN production_plans p ON p.plan_id=s.plan_id WHERE p.project_id=? AND json_extract(s.definition_json,'$.node_id')=?").get(project, node.id)) fail('单镜已有任务或制作计划；先读取原任务，不用新参考计划重复提交');
  }
  async prepare(project: string, raw: unknown, document: AdvancedCreationPlan): Promise<PreparedReferenceExecution> {
    const input = PrepareReferenceExecutionInput.parse(raw), digest = snapshotHash(input), previous = this.replay(project, input, digest);
    if (previous) return previous;
    if (this.runtime.getProject(project).status !== 'active') fail('归档项目不能编译新参考重构');
    if (document.project_id !== project || document.material_id !== input.plan_ref.material_id || document.sha256 !== input.plan_ref.sha256 || document.payload.kind !== 'reference_video') fail('需要本项目准确SHA的冻结参考片契约');
    this.material(project, input.plan_ref);
    const contract = document.payload.plan;
    if (!['selective_remix', 'visual_remix_locked', 'free_rebuild'].includes(contract.mode)) fail('仅拆解/提示词模式不能升级为生成执行；先冻结明确允许改编的契约');
    if (!['video', 'mixed'].includes(contract.source.evidence) || contract.coverage !== 'full' || !contract.duration_seconds) fail('当前参考执行需要有真实视频观察、完整连续时码；文本或无时码规划仍只能读取');
    const refs: ProductionAssetRef[] = [{ ...input.plan_ref, role: 'reference_contract' }, ...document.source_refs];
    refs.forEach(ref => this.material(project, ref));
    const original = this.material(project, { material_id: contract.source.asset.reference, sha256: contract.source.asset.sha256 });
    if (original.descriptor.type_id !== 'video' || !original.mime.startsWith('video/')) fail('参考源必须为真实登记视频');
    const groups: Array<{ shot_id: string; start: number; end: number; segments: ReferenceVideoContract['segments'] }> = [];
    for (const segment of contract.segments) {
      const policy = { ...contract.policy, ...segment.policy };
      if (policy.timeline === 'omit') fail('当前硬切交接保留时码顺序，不能执行删除时间线策略');
      if (segment.start_seconds === null || segment.end_seconds === null || segment.confidence === 'low') fail('执行前需要明确时码与可审查的参考观察；低置信观察应先补证据');
      if (Object.entries({ camera: 'camera', composition: 'composition', action: 'actions', visuals: 'visuals', transition: 'transitions', text: 'text_content', audio: 'audio_style', narrative_function: 'narrative' }).some(([field, layer]) => policy[layer as keyof typeof policy] === 'preserve' && segment[field as keyof typeof segment] === null)) fail('保留层仍有未知观察，先核实原参考内容');
      const tail = groups.at(-1);
      if (tail?.shot_id === segment.shot_id) { tail.end = segment.end_seconds; tail.segments.push(segment); }
      else { if (groups.some(group => group.shot_id === segment.shot_id)) fail('同一shot的动作阶段必须连续，不能当作多个独立镜头'); groups.push({ shot_id: segment.shot_id, start: segment.start_seconds, end: segment.end_seconds, segments: [segment] }); }
    }
    if (groups.length !== input.shots.length || input.shots.some((shot, index) => shot.shot_id !== groups[index]!.shot_id) || new Set(input.shots.map(shot => shot.node_id)).size !== groups.length) fail('每个连续shot需要一个独立已准备节点，按冻结镜头顺序逐项交接');
    const current = this.graph.getGraph(project);
    if (current.revision !== input.base_graph_revision || !current.nodes.some(node => node.id === 'video_workspace' && node.params.workbench_kind === 'video-v1')) fail('需要当前修订的视频工作区，不能跨作品绑定镜头');
    const bindings = loadVideoBindings(this.runtime);
    const shots = groups.map((group, index) => {
      const ref = input.shots[index]!, node = current.nodes.find(node => node.id === ref.node_id);
      if (!node || snapshotHash(node) !== ref.node_sha256 || node.params.workbench_video_candidate !== true || node.kind !== 'workflow' || node.params.paid_target || node.params.sop_execution || node.params.subject_id || node.params.workbench_video_retry_of_job_id) fail('镜头不是准确固定版本的独立视频工作区候选');
      this.unused(project, node);
      const prepared = PrepareVideoCandidateInput.parse({ ...(node.params.workbench_video_input as object), idempotency_key: 'reference-handoff-validation' });
      const binding = bindings.find(binding => binding.binding_id === prepared.binding_id);
      if (!binding) fail('镜头的实际视频执行绑定不存在');
      validateVideoBinding(binding);
      if (binding.region === 'local') fail('参考视频翻拍交接只接受云端视频候选：这个镜头是本机生成的，请用云端绑定重新生成后再交接');
      const workflow = this.workflows.getWorkflow(project, String(node.params.workflow_id), Number(node.params.workflow_revision));
      if (prepared.shot_id !== group.shot_id || node.params.workbench_video_shot_id !== group.shot_id || node.params.workbench_video_binding !== binding.binding_id || node.params.workbench_video_binding_sha256 !== binding.definition_sha256 || node.params.workbench_video_binding_revision !== binding.revision ||
        nodeExecutionBackend(node) !== 'runninghub' || node.params.runninghub_region !== binding.region || node.params.runninghub_workflow_id !== binding.cloud_workflow_id || node.params.expected_provider_prompt_sha256 !== binding.qualification.provider_prompt_sha256 ||
        snapshotHash(workflow.doc) !== snapshotHash(binding.doc) || snapshotHash(workflow.io_schema) !== snapshotHash(binding.io_schema)) fail('镜头/模板资格/固定云图版本已漂移');
      const text = prepared.input_mode === 'text';
      if (videoInputMode(binding) !== prepared.input_mode || node.params.workbench_video_input_mode !== prepared.input_mode || (node.params.video_generation_stage as any)?.stage !== 'sample' || node.params.runninghub_instance_type !== prepared.instance_type) fail('镜头实际输入模式、样片阶段或实例档位不一致');
      const incoming = current.edges.filter(edge => edge.to_node === node.id);
      let dimensions: { width: number; height: number }, reference: { width: number; height: number };
      if (text) {
        if (prepared.source || node.params.workbench_video_source || incoming.length) fail('纯文本镜头不得暗接参考素材');
        const fixed = videoTextSample(binding); if (prepared.duration_seconds !== fixed.duration_seconds) fail('纯文本固定时长不能在参考交接中改变'); dimensions = reference = fixed;
      } else {
        const sourceEdge = incoming.find(edge => edge.to_port === binding.source_port), motion = prepared.input_mode === 'reference_video';
        if (!prepared.source || snapshotHash(node.params.workbench_video_source) !== snapshotHash(prepared.source) || incoming.length !== (motion ? 2 : 1) || !sourceEdge || sourceEdge.from_port !== 'image') fail('首帧镜头必须准确连接冻结参考图');
        const source = current.nodes.find(n => n.id === sourceEdge.from_node);
        if (!source || source.kind !== 'material' || source.material_id !== prepared.source.material_id || source.params.mode !== 'import' || current.edges.some(edge => edge.to_node === source.id)) fail('首帧节点不再直接引用冻结图片');
        if (motion) {
          const videoEdge = incoming.find(edge => edge.to_port === binding.reference_video_port), videoNode = videoEdge && current.nodes.find(n => n.id === videoEdge.from_node);
          if (!prepared.reference_video || snapshotHash(node.params.workbench_reference_video) !== snapshotHash(prepared.reference_video) || !videoNode || videoNode.kind !== 'material'
            || videoNode.material_id !== prepared.reference_video.material_id || videoEdge!.from_port !== 'video' || current.edges.some(edge => edge.to_node === videoNode.id)) fail('动作镜头必须准确连接冻结参考视频');
          refs.push({ ...prepared.reference_video, role: `shot_${index + 1}_reference_video` });
        }
        reference = videoSources(this.runtime, project, prepared.source, prepared.reference_video);
        dimensions = videoSampleDimensions(binding, reference);
        refs.push({ ...prepared.source, role: `shot_${index + 1}_first_frame` });
      }
      const overrides = { ...(binding.prompt_port ? { [binding.prompt_port]: prepared.prompt } : {}), ...(binding.duration_port ? { [binding.duration_port]: prepared.duration_seconds } : {}),
        ...videoGeometryOverrides(binding, reference, dimensions), [binding.steps_port]: prepared.steps, [binding.seed_port]: prepared.seed };
      if (snapshotHash(node.params.instance_overrides) !== snapshotHash(overrides) || node.params.workbench_prompt !== prepared.prompt || node.params.workbench_prompt_format !== prepared.prompt_format) fail('实际镜头提示词或采样参数与准备记录不一致');
      const start = group.start * 24, end = group.end * 24;
      if (Math.abs(start - Math.round(start)) > 1e-8 || index < groups.length - 1 && Math.abs(end - Math.round(end)) > 1e-8) fail('当前交接的内部切点须落在24fps整帧，不能静默移动切点');
      const frames = Math.ceil(end - 1e-8) - Math.round(start);
      if (frames < 1 || prepared.duration_seconds * 24 + 1e-8 < frames) fail('已准备镜头不足以覆盖参考交付范围；先通过原视频入口准备足量样片');
      return { ...group, node, prepared, binding, dimensions, frames, start_frame: Math.round(start), end_frame: Math.ceil(end - 1e-8) };
    });
    if (shots.some(shot => shot.dimensions.width !== shots[0]!.dimensions.width || shot.dimensions.height !== shots[0]!.dimensions.height)) fail('镜头画幅/尺寸不一致，不能在装配中静默裁切或重缩放');
    for (const shot of shots) {
      await validateVideoPrompt(shot.binding, shot.prepared.prompt, shot.prepared.prompt_format, shot.prepared.duration_seconds);
    }
    const effective = contract.segments.map(segment => ({ ...contract.policy, ...segment.policy }));
    if (input.audio.mode === 'omit' ? effective.some(policy => policy.audio_timing !== 'omit' || policy.audio_style !== 'omit') : input.audio.mode === 'replace' ? effective.some(policy => !['replace', 'adapt'].includes(policy.audio_style) || policy.audio_timing === 'omit') : effective.some(policy => policy.audio_style !== 'preserve' || policy.audio_timing !== 'preserve')) fail('完整音轨交接与逐层策略冲突；局部删改音频须先冻结可表达的独立方案');
    const audio = input.audio.mode === 'omit' ? null : this.material(project, input.audio.source);
    if (audio && (audio.descriptor.type_id !== 'audio' || !audio.mime.startsWith('audio/'))) fail('最终音轨必须为真实注册音频');
    const subtitle = input.subtitles ? this.material(project, input.subtitles) : null;
    if (subtitle) {
      if (!/subrip|srt/.test(subtitle.mime) || subtitle.bytes.length > 256 * 1024) fail('字幕交接只支持256KiB内的明确SRT素材');
      const cues = parseTimelineSrt(subtitle.bytes.toString('utf8'));
      if (!cues.length || cues.some(cue => cue.end > contract.duration_seconds! + 1e-8 || contract.segments.some((segment, i) => cue.start < segment.end_seconds! && cue.end > segment.start_seconds! && (effective[i]!.text_content === 'omit' || effective[i]!.text_timing === 'omit')))) fail('SRT为空、越过终点或覆盖明确删除文字的片段');
      refs.push({ ...input.subtitles!, role: 'delivery_subtitles' });
    }
    const scratch = mkdtempSync(join(tmpdir(), 'acp-reference-handoff-'));
    let duration = contract.duration_seconds, sourcePcmVerified = false;
    try {
      const sourcePath = join(scratch, 'reference.media'); writeFileSync(sourcePath, original.bytes);
      const media = await probeMedia(sourcePath, { countFrames: true });
      if (media.video.length !== 1 || !media.video[0]!.frames || Math.abs(media.duration_seconds - contract.duration_seconds) > 0.001) fail('真实参考视频时长/画面与拆解范围不符');
      await fullDecode(sourcePath);
      if (audio) {
        const path = join(scratch, 'audio.media'); writeFileSync(path, audio.bytes);
        const info = await probeMedia(path); if (info.audio.length !== 1 || info.video.length) fail('最终音轨必须为唯一音频流');
        const pcm = await decodeCanonicalAudio(path, join(scratch, 'canonical.wav')); duration = pcm.samples / pcm.rate;
        if (Math.abs(duration - contract.duration_seconds) > 1 / 48000 + 1e-9 || Math.ceil(duration * 24 - 1e-8) !== shots.at(-1)!.end_frame) fail('完整音轨样本时长与冻结参考范围不同，不能截尾或补静音');
        if (input.audio.mode === 'preserve_source') {
          if (media.audio.length !== 1 || !(await verifyPcmEqual({ path: sourcePath }, { path })).equal) fail('保留原音需要参考视频与最终音轨的完整24-bit规范PCM逐样本相同');
          sourcePcmVerified = true;
        }
        refs.push({ material_id: audio.descriptor.material_id, sha256: audio.descriptor.sha256, role: 'delivery_audio' });
      }
    } finally { const target = resolve(scratch); if (!target.startsWith(resolve(tmpdir()) + sep)) fail('参考检查临时目录越界'); rmSync(target, { recursive: true, force: true }); }
    const prefix = `reference_${snapshotHash(input.idempotency_key).slice(0, 16)}`;
    const config = getNodeDefinition('creative.timeline')!.config_schema.parse({ width: shots[0]!.dimensions.width, height: shots[0]!.dimensions.height, fps: 24, audio_mode: audio ? 'original_song' : 'mix',
      ...(audio ? { original_song: { material_id: audio.descriptor.material_id, sha256: audio.descriptor.sha256, duration_seconds: duration } } : {}),
      tracks: [{ id: 'visual', kind: 'video', clips: shots.map((shot, i) => ({ id: `shot_${i + 1}`, source_port: `video_${i + 1}`, muted: true,
        ...(audio ? { trim_start_frame: 0, trim_end_frame: shot.frames, song_start_frame: shot.start_frame, song_end_frame: shot.end_frame } : { trim_start_seconds: 0, trim_end_seconds: shot.end - shot.start }) })) },
        ...(audio ? [{ id: 'soundtrack', kind: 'audio', clips: [{ id: 'soundtrack', material_id: audio.descriptor.material_id }] }] : []),
        ...(subtitle ? [{ id: 'subtitles', kind: 'subtitle', clips: [{ id: 'subtitles', material_id: subtitle.descriptor.material_id }] }] : [])] }) as Record<string, unknown>;
    const marker = { request_sha256: digest, planning_material_id: document.material_id, graph_revision: current.revision + 1,
      assembly: 'cuts', audio: input.audio, source_pcm_verified: sourcePcmVerified, subtitles: input.subtitles, semantic_preservation: 'requires_actual_media_review',
      shots: shots.map(shot => ({ shot_id: shot.shot_id, node_id: shot.node.id, source_start_seconds: shot.start, source_end_seconds: shot.end,
        segments: shot.segments.map(segment => ({ segment_id: segment.segment_id, observation_refs: segment.observation_refs, policy: { ...contract.policy, ...segment.policy } })) })) };
    const assembly: GraphNode = { id: `${prefix}_assemble`, title: '参考重构 · 硬切装配', kind: 'assembly', type_id: 'creative.timeline', config_version: 1, config, params: { reference_workbench_compile: marker }, ports: portsForNodeConfig('creative.timeline', config) };
    const stages: CreateProductionPlan['stages'] = [{ stage_id: 'source_review', kind: 'review', capability_id: 'gate.review', scope: 'source', depends_on: [] }];
    shots.forEach((shot, i) => {
      const id = `shot_${i + 1}`;
      stages.push({ stage_id: `${id}_prompt_review`, kind: 'review', capability_id: 'gate.review', scope: 'prompt', depends_on: ['source_review'] },
        { stage_id: id, kind: 'node', capability_id: shot.prepared.input_mode === 'text' ? 'video.text_to_video' : 'video.reference_to_video', node_id: shot.node.id, depends_on: [`${id}_prompt_review`] },
        { stage_id: `${id}_review`, kind: 'review', capability_id: 'gate.review', scope: 'shot', depends_on: [id] });
      if (i) stages.push({ stage_id: `boundary_${i}`, kind: 'review', capability_id: 'gate.review', scope: 'pair', depends_on: [`shot_${i}_review`, `${id}_review`] });
    });
    if (subtitle) stages.push({ stage_id: 'subtitle_review', kind: 'review', capability_id: 'gate.review', scope: 'subtitle', depends_on: ['source_review'] });
    stages.push({ stage_id: 'assemble', kind: 'node', capability_id: 'timeline.assembly', node_id: assembly.id, depends_on: stages.map(stage => stage.stage_id),
      input_bindings: Object.fromEntries(shots.map((_, i) => [`video_${i + 1}`, { stage_id: `shot_${i + 1}`, output_port: 'video' }])) });
    stages.push({ stage_id: 'delivery_final_review', kind: 'review', capability_id: 'gate.review', scope: 'final', depends_on: ['assemble'] });
    const request = CreateProductionPlan.parse({ recipe_id: RECIPE, idempotency_key: `reference-execution:${input.idempotency_key}`, mode: 'production', source_refs: refs, stages, ...(input.skill_source ? { skill_source: input.skill_source } : {}) });
    return this.store.transaction(() => {
      const old = this.replay(project, input, digest); if (old) return old;
      if (this.runtime.getProject(project).status !== 'active' || this.graph.getGraph(project).revision !== input.base_graph_revision) fail('检查期间项目或图修订已变化');
      if (this.store.db.prepare("SELECT 1 FROM production_plans p JOIN json_each(p.definition_json,'$.source_refs') r WHERE p.project_id=? AND p.recipe_id=? AND json_extract(r.value,'$.role')='reference_contract' AND json_extract(r.value,'$.material_id')=?").get(project, RECIPE, document.material_id)) fail('该冻结参考契约已有原执行计划；读取原计划，不换请求键重建');
      shots.forEach(shot => this.unused(project, shot.node)); refs.forEach(ref => this.material(project, ref));
      const graph = this.graph.applyGraphPatch(project, { base_revision: current.revision, note: '冻结参考策略到原ProductionPlan；未提交生成', ops: [{ op: 'add_node', node: assembly },
        ...shots.map((shot, i) => ({ op: 'add_edge' as const, edge: { id: `${prefix}_video_${i + 1}`, from_node: shot.node.id, from_port: 'video', to_node: assembly.id, to_port: `video_${i + 1}` } }))] });
      this.graph.validateExecutionClosure(project, graph.revision, [assembly.id, ...shots.map(shot => shot.node.id)]);
      return PreparedReferenceExecution.parse({ project_id: project, planning_material_id: document.material_id, graph_revision: graph.revision, production_plan: this.plans.create(project, request), generation_submitted: false });
    });
  }
}
