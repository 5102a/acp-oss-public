import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { DepthMotionBindingConfig, DepthMotionBindings, DepthMotionStageGate, DepthMotionWorkspace, PlatformError, PrepareDepthMotionInput, PreparedDepthMotion,
  type DepthMotionBinding, type GraphNode, type GraphPatchOp, type SongMaterialIdentity, type VideoWorkspaceView } from '@acp/contract';
import { validateVideoGenerationStage } from '@acp/adapter-comfyui';
import type { RuntimeService } from '../../../store.ts';
import type { GraphService } from '../../../graph-service.ts';
import type { WorkflowService } from '../../../workflows/workflow-service.ts';
import type { GraphJobService } from '../../../graph-job-service.ts';
import type { NodeOutputs, PortMaterial } from '../../../execution/node-execution.ts';
import type { VideoStageSubmissionHook } from '../execution/video-stage-runtime-hook.ts';
import { cloudWorkflowField } from '../../../execution/workflow-inputs.ts';
import { defaultRunningHubClient, type RunningHubClientResolver } from '../../../execution/runninghub-sites.ts';
import { snapshotHash } from '../../../execution/json-snapshot.ts';
import { probeImageDimensions } from '../../../media/image-dimensions.ts';
import { finalizeMotionOriginalAudio, probeMotionMedia } from '../../../media/h3-motion-reference.ts';
import { runACPTool } from '../../../media/acp-tools.ts';
import type { RunningHubClient } from '@acp/adapter-runninghub';
import { runtimeConfigDir } from '../../../system/runtime-config-dir.ts';
import { PromptEnhancementService, promptTargetSha256, type PromptTarget } from '../../../system/prompt-enhancement.ts';
import { readSkillReference } from '../../../system/skill-reference-loader.ts';

const fail = (message: string): never => { throw new PlatformError('GRAPH_CONFLICT', message, '核对原分支、固定绑定、素材及任务；不换图、不重投unknown。', 409); };
const sha = (v: Buffer | string) => createHash('sha256').update(v).digest('hex');
const roles = ['background', 'character_card', 'reference_video', 'original_audio'] as const;
const inputType = (role: typeof roles[number]) => role === 'reference_video' ? 'video' : role === 'original_audio' ? 'audio' : 'image';
export const depthMotionBindingSha256 = (binding: Omit<DepthMotionBinding, 'definition_sha256' | 'qualification'>) => snapshotHash(binding);
const FAMILY = 'workbench-depth-motion-v1';
function depthRequestDigest(node: GraphNode, input: ReturnType<typeof PrepareDepthMotionInput.parse>): string {
  const original = PrepareDepthMotionInput.parse(node.params.workbench_motion_original_input ?? input);
  if (snapshotHash({ ...original, prompt: input.prompt }) !== snapshotHash(input)) fail('增强前后只有提示词可以变化，四素材与生成参数必须一致');
  return snapshotHash(original);
}
/** Runs before uploads; removing editable workbench markers cannot turn a fixed depth workflow into an unchecked generic route. */
export function assertDepthMotionIdentity(node: GraphNode, workflow: { doc: Record<string, unknown> }): void {
  if (workflow.doc.execution_family !== FAMILY) { if (node.params.workbench_motion_binding !== undefined) fail('深度动作缺少固定工作流家族'); return; }
  const p = node.params, parsed = PrepareDepthMotionInput.safeParse(p.workbench_motion_input);
  if (!parsed.success || typeof p.workbench_motion_binding !== 'string' || p.workbench_video_binding !== p.workbench_motion_binding || parsed.data.binding_id !== p.workbench_motion_binding
    || depthRequestDigest(node, parsed.data) !== p.workbench_motion_request_sha256 || !/^[a-f0-9]{64}$/.test(String(p.workbench_motion_definition_sha256))
    || !/^[a-f0-9]{64}$/.test(String(p.expected_provider_prompt_sha256)) || !Number.isSafeInteger(p.workbench_motion_binding_revision)
    || p.execution_backend !== 'runninghub') fail('固定深度工作流缺少或改变了受控执行身份，不能删标记改为普通视频');
}
export function loadDepthMotionBindings(runtime: RuntimeService): DepthMotionBinding[] {
  const file = runtime.getStore().db.prepare('PRAGMA database_list').all().find(r => r.name === 'main')?.file;
  if (typeof file !== 'string' || !file) return [];
  const path = join(runtimeConfigDir(file), 'workbench-motion.json');
  if (!existsSync(path)) return [];
  const bindings = DepthMotionBindingConfig.parse(JSON.parse(readFileSync(path, 'utf8'))).bindings;
  if (new Set(bindings.map(b => b.binding_id)).size !== bindings.length) fail('深度动作绑定ID重复');
  return bindings;
}
/** A deliberately narrow four-reference route: direct named inputs, fixed short sample, silent video output and no keyframes/Guide/pose inference. */
export function validateDepthMotionBinding(b: DepthMotionBinding): void {
  const { definition_sha256, qualification, ...definition } = b, graph = b.saved_api_graph, nodes = Object.entries(graph);
  if (b.doc.execution_family !== FAMILY) fail('深度工作流须保留固定受控家族标记');
  if (depthMotionBindingSha256(definition) !== definition_sha256 || sha(JSON.stringify(graph)) !== qualification.provider_prompt_sha256) fail('动作迁移绑定定义或云图SHA不一致');
  const generators = nodes.filter(([, n]) => /MiniMaxH3.*ToVideo/.test(n.class_type));
  if (generators.length !== 1 || generators[0]![1].class_type !== 'MiniMaxH3ReferenceToVideo') fail('深度分支须为唯一原生Ref2VA生成器');
  if (nodes.some(([, n]) => /AddGuide|Hybrid|ControlNet|Preprocessor|DepthAnything/.test(n.class_type) || ['first_frame', 'last_frame'].some(k => Object.hasOwn(n.inputs, k)))) fail('深度分支禁止首帧、Guide、混合首尾帧或RGB姿态/深度提取替代');
  if (b.sample.frames / 24 > 10 || (b.sample.frames - 5) % 17 !== 0) fail('固定深度样片须不超过10秒并符合17k+5帧');
  const [generatorId, generator] = generators[0]!;
  const clips = nodes.filter(([, n]) => n.class_type === 'CLIPLoader'), vaes = nodes.filter(([, n]) => n.class_type === 'VAELoader');
  if (clips.length !== 1 || vaes.length !== 2 || nodes.filter(([, n]) => n.class_type === 'UNETLoader').length !== 1 || snapshotHash(generator.inputs.clip) !== snapshotHash([clips[0]![0], 0])
    || !vaes.some(([id]) => snapshotHash(generator.inputs.vae) === snapshotHash([id, 0])) || !vaes.some(([id]) => snapshotHash(generator.inputs.audio_vae) === snapshotHash([id, 0]))
    || snapshotHash(generator.inputs.vae) === snapshotHash(generator.inputs.audio_vae)) fail('深度分支缺少固定底模、CLIP、图像VAE或独立音频VAE');
  if (generator.inputs.width !== b.sample.width || generator.inputs.height !== b.sample.height || generator.inputs.length !== b.sample.frames) fail('固定深度样片尺寸或帧数没有直接覆盖生成器');
  const expectedNames = Object.values(b.ports);
  if (new Set(expectedNames).size !== 6 || b.io_schema.inputs.length !== 6 || b.io_schema.inputs.some(p => !expectedNames.includes(p.port) || !p.required || p.advanced || p.bind.kind !== 'widget')) fail('深度工作流只能声明四素材、提示词及seed六个必填输入');
  const port = (role: keyof DepthMotionBinding['ports']) => b.io_schema.inputs.find(p => p.port === b.ports[role])!;
  const node = (role: keyof DepthMotionBinding['ports']) => { const p = port(role); if (p.bind.kind !== 'widget') return fail('动作输入须固定具名widget'); return { id: String(p.bind.node_id), field: cloudWorkflowField(b, p, graph), graph: graph[String(p.bind.node_id)]! }; };
  const refFields = { background: 'ref_images.ref_image_0', character_card: 'ref_images.ref_image_1', reference_video: 'ref_videos.ref_video_0', original_audio: 'ref_audios.ref_audio_0' };
  for (const role of roles) {
    const p = port(role), mapped = node(role);
    const expectedClass = role === 'reference_video' ? ['VHS_LoadVideo', 'LoadVideo'] : role === 'original_audio' ? ['LoadAudio'] : ['LoadImage'];
    if (p.type !== 'material.' + inputType(role) || !expectedClass.includes(mapped.graph.class_type)) fail(`深度${role}输入算子或类型不一致`);
    const field = role === 'reference_video' ? mapped.graph.class_type === 'LoadVideo' ? 'file' : 'video' : role === 'original_audio' ? 'audio' : 'image';
    if (mapped.field !== field) fail(`深度${role}未绑定实际文件字段`);
    const expectedLink = mapped.graph.class_type === 'LoadVideo' ? nodes.find(([, n]) => n.class_type === 'GetVideoComponents' && snapshotHash(n.inputs.video) === snapshotHash([mapped.id, 0]))?.[0] : mapped.id;
    if (!expectedLink || snapshotHash(generator.inputs[refFields[role]]) !== snapshotHash([expectedLink, 0])) fail(`深度${role}没有直接连到正确参考槽`);
    if (role === 'reference_video' && mapped.graph.class_type === 'VHS_LoadVideo' && (mapped.graph.inputs.force_rate !== 24 || Number(mapped.graph.inputs.skip_first_frames) !== 0 || Number(mapped.graph.inputs.select_every_nth) !== 1 || Number(mapped.graph.inputs.frame_load_cap) !== b.sample.frames || Number(mapped.graph.inputs.custom_width) !== 0 || Number(mapped.graph.inputs.custom_height) !== 0)) fail('深度视频加载器不得隐式裁切、变速或变幅');
    if (role === 'reference_video' && mapped.graph.class_type === 'LoadVideo' && (mapped.graph.inputs.keep_audio !== false || mapped.graph.inputs.trim_time !== '0')) fail('深度视频必须完整无声加载');
  }
  if (nodes.filter(([, n]) => n.class_type === 'LoadImage').length !== 2 || nodes.filter(([, n]) => n.class_type === 'LoadAudio').length !== 1
    || nodes.filter(([, n]) => ['VHS_LoadVideo', 'LoadVideo'].includes(n.class_type)).length !== 1) fail('深度图中存在额外参考来源');
  if (Object.keys(generator.inputs).filter(k => /^ref_(images|videos|audios|video_audios)\./.test(k)).sort().join(',') !== Object.values(refFields).sort().join(',')) fail('深度参考槽必须恰为两图、一视频和独立原音');
  if (node('prompt').id !== generatorId || node('prompt').field !== 'prompt' || port('prompt').type !== 'scalar.text'
    || node('seed').graph.class_type !== 'RandomNoise' || node('seed').field !== 'noise_seed' || port('seed').type !== 'scalar.number') fail('提示词或seed未绑定实际生成字段');
  const schedulers = nodes.filter(([, n]) => n.class_type === 'BasicScheduler'), creates = nodes.filter(([, n]) => n.class_type === 'CreateVideo');
  if (schedulers.length !== 1 || schedulers[0]![1].inputs.steps !== b.sample.steps || creates.length !== 1 || creates[0]![1].inputs.fps !== 24 || Object.hasOwn(creates[0]![1].inputs, 'audio')) fail('固定步数、帧率或无声输出不一致');
  const samplers = nodes.filter(([, n]) => n.class_type === 'SamplerCustomAdvanced'), decoders = nodes.filter(([, n]) => n.class_type === 'VAEDecode'), guiders = nodes.filter(([, n]) => n.class_type === 'BasicGuider');
  const passthrough = nodes.filter(([, n]) => n.class_type === 'VRAM_Debug');
  if (passthrough.length > 1 || passthrough.some(([, n]) => snapshotHash(n.inputs.any_input) !== snapshotHash([generatorId, 0])
    || Object.keys(n.inputs).sort().join(',') !== 'any_input,empty_cache,gc_collect,unload_all_models' || ['empty_cache', 'gc_collect', 'unload_all_models'].some(k => typeof n.inputs[k] !== 'boolean'))) fail('深度conditioning只允许原生成结果的单个VRAM清缓存透传');
  const conditioning = [passthrough[0]?.[0] ?? generatorId, 0];
  if (samplers.length !== 1 || decoders.length !== 1 || guiders.length !== 1 || snapshotHash(guiders[0]![1].inputs.conditioning) !== snapshotHash(conditioning)
    || snapshotHash(samplers[0]![1].inputs.latent_image) !== snapshotHash([generatorId, 1]) || snapshotHash(samplers[0]![1].inputs.guider) !== snapshotHash([guiders[0]![0], 0])
    || snapshotHash(samplers[0]![1].inputs.noise) !== snapshotHash([node('seed').id, 0]) || snapshotHash(samplers[0]![1].inputs.sigmas) !== snapshotHash([schedulers[0]![0], 0])
    || snapshotHash(decoders[0]![1].inputs.samples) !== snapshotHash([samplers[0]![0], 0]) || snapshotHash(creates[0]![1].inputs.images) !== snapshotHash([decoders[0]![0], 0])) fail('深度生成、采样、解码与输出未形成唯一固定分支');
  const unet = nodes.find(([, n]) => n.class_type === 'UNETLoader')!, loras = nodes.filter(([, n]) => ['RHLoraLoader', 'LoraLoader', 'LoraLoaderModelOnly'].includes(n.class_type));
  const patches = nodes.filter(([, n]) => n.class_type === 'PathchSageAttentionKJ'), selectors = nodes.filter(([, n]) => n.class_type === 'KSamplerSelect');
  if (loras.length > 1 || patches.length > 1 || selectors.length !== 1 || loras.some(([, n]) => snapshotHash(n.inputs.model) !== snapshotHash([unet[0], 0]))
    || patches.some(([, n]) => snapshotHash(n.inputs.model) !== snapshotHash([loras[0]?.[0] ?? unet[0], 0]))
    || snapshotHash(guiders[0]![1].inputs.model) !== snapshotHash([patches[0]?.[0] ?? loras[0]?.[0] ?? unet[0], 0])
    || snapshotHash(schedulers[0]![1].inputs.model) !== snapshotHash(guiders[0]![1].inputs.model)
    || snapshotHash(samplers[0]![1].inputs.sampler) !== snapshotHash([selectors[0]![0], 0]) || snapshotHash(decoders[0]![1].inputs.vae) !== snapshotHash(generator.inputs.vae)) fail('核验的底模、LoRA、采样器或VAE没有实际连接到深度生成分支');
  if (b.io_schema.outputs.length !== 1 || b.io_schema.outputs[0]!.port !== 'generated_video' || b.io_schema.outputs[0]!.type !== 'material.video'
    || b.io_schema.outputs[0]!.bind.kind !== 'artifact' || b.io_schema.outputs[0]!.advanced) fail('云图只返回具名generated_video，原音成片由原任务CPU收集阶段完成');
  const output = b.io_schema.outputs[0]!;
  if (output.bind.kind !== 'artifact' || graph[String(output.bind.node_id)]?.class_type !== 'SaveVideo'
    || snapshotHash(graph[String(output.bind.node_id)]!.inputs.video) !== snapshotHash([creates[0]![0], 0])) fail('generated_video没有连接唯一视频保存分支');
  validateVideoGenerationStage({ stage: 'sample', source_sha256: '0'.repeat(64) }, { width: b.sample.width, height: b.sample.height },
    { current_source_sha256: '0'.repeat(64), reference_width: b.sample.width, reference_height: b.sample.height }, 32);
}

async function temporary<T>(read: (folder: string) => Promise<T>): Promise<T> {
  const folder = mkdtempSync(join(tmpdir(), 'acp-depth-motion-'));
  try { return await read(folder); } finally { if (!resolve(folder).startsWith(resolve(tmpdir()) + sep)) fail('临时目录边界变化'); rmSync(folder, { recursive: true, force: true }); }
}
function material(runtime: RuntimeService, projectId: string, ref: SongMaterialIdentity, kind: 'image' | 'video' | 'audio') {
  const m = runtime.getMaterialV2(ref.material_id), bytes = runtime.readMaterialV2Bytes(ref.material_id);
  if ((m.project_id !== projectId && m.project_id !== null) || m.type_id !== kind || !m.mime_type.startsWith(kind + '/') || m.mime_type !== bytes.mime || m.sha256 !== ref.sha256 || sha(bytes.bytes) !== ref.sha256) fail('动作参考素材的归属、类型或实际SHA不一致');
  return { material_id: ref.material_id, mime_type: bytes.mime, bytes: bytes.bytes };
}
async function validateMedia(input: ReturnType<typeof PrepareDepthMotionInput.parse>, b: DepthMotionBinding, materials: Record<string, PortMaterial>) {
  if (input.background.sha256 === input.character_card.sha256) fail('无人背景与人物规范卡不能是同一素材');
  for (const role of ['background', 'character_card'] as const) { const m = materials[b.ports[role]]!; probeImageDimensions(m.bytes, m.mime_type, input[role].sha256); }
  await temporary(async folder => {
    const v = join(folder, 'reference.mp4'), a = join(folder, 'original.audio');
    writeFileSync(v, materials[b.ports.reference_video]!.bytes); writeFileSync(a, materials[b.ports.original_audio]!.bytes);
    const [vp, ap] = await Promise.all([probeMotionMedia(v), probeMotionMedia(a)]), video = vp.streams.find(s => s.codec_type === 'video'), audio = ap.streams.filter(s => s.codec_type === 'audio');
    if (!video || vp.streams.filter(s => s.codec_type === 'video').length !== 1 || vp.streams.some(s => s.codec_type === 'audio') || video.avg_frame_rate !== '24/1' || Number(video.nb_read_frames) !== b.sample.frames) return fail('深度参考必须为单路无声24fps、完整固定帧数，禁止静默裁切');
    if (!video.width || !video.height || Math.abs((video.width / video.height) / (b.sample.width / b.sample.height) - 1) > 0.02) fail('深度参考与固定样片宽高比不同');
    if (audio.length !== 1 || ap.streams.some(s => s.codec_type === 'video') || Math.abs(Number(audio[0]!.duration ?? ap.format.duration) - b.sample.frames / 24) > 0.05) fail('原音须为同区间单音轨，时长误差不得超过编码包容差');
  });
}
async function validateDepthPrompt(prompt: string, format: string, b: DepthMotionBinding) {
  const checked = await runACPTool('check-prompt', { text: prompt, prompt_format: format, duration_seconds: b.sample.frames / 24, reference_counts: { Picture: 2, Video: 1, Audio: 1 } });
  if (checked.execution_status !== 'succeeded' || (checked.result as { passed?: boolean })?.passed !== true) fail('深度动作提示词未通过四参考共享H3校验');
}
function depthPromptTarget(input: ReturnType<typeof PrepareDepthMotionInput.parse>, b: DepthMotionBinding): PromptTarget {
  return { point: 'video.depth_motion', binding_id: b.binding_id, model: 'MiniMax H3', identity: snapshotHash(b), max_length: 12000,
    context: { references: Object.fromEntries(roles.map(role => [role, input[role]])), duration_seconds: b.sample.frames / 24, prompt_format: input.prompt_format },
    rules: readSkillReference('prompt-enhancement/references/h3.md')
      + '\n当前为深度动作迁移，严格采用指定格式。Picture 1为无人背景，Picture 2为人物规范卡，Video 1为无声深度动作，Audio 1为原音。没有首帧，不新增Guide、RGB或额外参考。保留用户动作、原音节奏与自然表情，不改原歌词、台词、时长或参数。',
    validate: prompt => validateDepthPrompt(prompt, input.prompt_format, b),
  };
}
async function resources(b: DepthMotionBinding, client: RunningHubClient): Promise<DepthMotionStageGate['resources']> {
  const fields: Record<string, readonly string[]> = { UNETLoader: ['unet_name'], CLIPLoader: ['clip_name'], VAELoader: ['vae_name'], RHLoraLoader: ['file_name'], LoraLoader: ['lora_name'], LoraLoaderModelOnly: ['lora_name'] };
  const result: DepthMotionStageGate['resources'] = [], schemas = new Map<string, Awaited<ReturnType<RunningHubClient['getNodeDefinition']>>>();
  for (const [id, node] of Object.entries(b.saved_api_graph)) for (const field of fields[node.class_type] ?? []) {
    if (!schemas.has(node.class_type)) schemas.set(node.class_type, await client.getNodeDefinition(node.class_type));
    const definition = schemas.get(node.class_type), required = definition?.input.required as Record<string, unknown> | undefined, optional = definition?.input.optional as Record<string, unknown> | undefined;
    const spec = required?.[field] ?? optional?.[field], choices = Array.isArray(spec) ? spec[0] : null, value = node.inputs[field];
    if (!definition || !Array.isArray(choices) || typeof value !== 'string' || !choices.includes(value)) fail(`深度资源尚未核验：${node.class_type}.${field} 的固定值不在当前公开可选项中`);
    result.push({ node_id: id, class_type: node.class_type, field, value: value as string, schema_sha256: snapshotHash(definition) });
  }
  if (result.length < 4) fail('深度执行缺少完整模型资源观察');
  return result;
}
async function qualify(b: DepthMotionBinding, clients: RunningHubClientResolver) {
  validateDepthMotionBinding(b); const client = clients(b.region); client.assertWorkflowOwnership({ workflowId: b.cloud_workflow_id });
  if (sha(JSON.stringify(await client.getWorkflowPrompt(b.cloud_workflow_id))) !== b.qualification.provider_prompt_sha256) fail('当前云图与深度动作固定版本不同');
  const missing = await client.missingWorkflowNodeTypes(b.saved_api_graph); if (missing.length) fail('深度动作云图缺少节点：' + missing.join('、'));
  await resources(b, client);
}

export class DanceCloudWorkbenchService {
  constructor(private readonly runtime: RuntimeService, private readonly graph: GraphService, private readonly workflows: WorkflowService, private readonly jobs?: GraphJobService,
    private readonly clients: RunningHubClientResolver = defaultRunningHubClient, private readonly configured?: readonly DepthMotionBinding[]) {}
  private bindings() { return this.configured ?? loadDepthMotionBindings(this.runtime); }
  private workspace(projectId: string) {
    this.runtime.getProject(projectId); const graph = this.graph.getGraph(projectId);
    if (!graph.nodes.some(n => n.id === 'video_workspace' && n.params.workbench_kind === 'video-v1')) fail('须使用已有视频作品'); return graph;
  }
  async catalog(): Promise<DepthMotionBindings> {
    return DepthMotionBindings.parse({ bindings: await Promise.all(this.bindings().map(async b => {
      let ready = false, reason = '固定短样片；需要另外报价、授权及GraphJob提交';
      try { await qualify(b, this.clients); ready = true; } catch (error) { reason = error instanceof PlatformError ? error.message : '当前所有权、云图或节点目录未核验通过'; }
      return { binding_id: b.binding_id, title: b.title, region: b.region, cloud_workflow_id: b.cloud_workflow_id, revision: b.revision,
        provider_prompt_sha256: b.qualification.provider_prompt_sha256, sample: b.sample, ready, reason, historical_task_id: b.qualification.external_task_id };
    })) });
  }
  get(projectId: string): DepthMotionWorkspace {
    const graph = this.workspace(projectId), jobs = this.jobs?.listProject(projectId) ?? [];
    return DepthMotionWorkspace.parse({ project_id: projectId, graph_revision: graph.revision, candidates: graph.nodes.filter(n => n.params.workbench_motion_binding !== undefined).map(n => ({
      node_id: n.id, shot_id: n.params.workbench_motion_shot_id, shot_title: n.params.workbench_motion_shot_title, binding_id: n.params.workbench_motion_binding,
      binding_revision: n.params.workbench_motion_binding_revision, provider_prompt_sha256: n.params.expected_provider_prompt_sha256,
      input: n.params.workbench_motion_input, sample: n.params.workbench_motion_sample, jobs: jobs.filter(j => j.node_id === n.id),
    })) });
  }
  /** Only finalized outputs with the original provider gate and material lineage become ordinary selectable video candidates. */
  candidates(projectId: string): VideoWorkspaceView['candidates'] {
    const store = this.runtime.getStore();
    return store.db.prepare("SELECT * FROM graph_node_runs WHERE project_id=? AND status='succeeded' ORDER BY created_at DESC").all(projectId).flatMap(row => {
      const revision = store.getGraphRevision(projectId, Number(row.graph_revision));
      const node = revision && (JSON.parse(revision.graph_json).nodes as GraphNode[]).find(n => n.id === row.node_id && n.params.workbench_motion_binding !== undefined);
      if (!node) return [];
      const provider = store.db.prepare('SELECT receipt_json FROM graph_provider_tasks WHERE node_run_id=?').get(String(row.node_run_id));
      const gate = DepthMotionStageGate.safeParse(provider && JSON.parse(String(provider.receipt_json)).video_stage_gate);
      if (!gate.success || gate.data.binding_id !== node.params.workbench_motion_binding || snapshotHash(gate.data.input) !== snapshotHash(node.params.workbench_motion_input)
        || depthRequestDigest(node, gate.data.input) !== node.params.workbench_motion_request_sha256) return [];
      const frozen = gate.data, ids = JSON.parse(String(row.outputs_json)) as Record<string, string>, inputs = JSON.parse(String(row.inputs_json));
      if (snapshotHash(inputs) !== snapshotHash(Object.fromEntries(roles.map(r => [frozen.input_ports[r], frozen.input[r].material_id])))) return [];
      if (!ids.video || !ids.generated_video || !ids.motion_manifest) return [];
      const outputs: VideoWorkspaceView['candidates'][number]['outputs'] = {};
      for (const [port, id] of Object.entries(ids)) {
        const m = this.runtime.getMaterialV2(id), bytes = this.runtime.readMaterialV2Bytes(id), lineage = store.getLineage(id);
        if (m.project_id !== projectId || sha(bytes.bytes) !== m.sha256 || !lineage || lineage.produced_by !== row.node_run_id || snapshotHash(JSON.parse(lineage.input_bindings)) !== snapshotHash(inputs)) return [];
        outputs[port] = { material_id: id, sha256: m.sha256, mime_type: m.mime_type };
      }
      const manifest = JSON.parse(this.runtime.readMaterialV2Bytes(ids.motion_manifest).bytes.toString('utf8'));
      if (manifest.schema !== 'acp-depth-motion-output-v1' || manifest.run_id !== row.node_run_id || manifest.gate_sha256 !== snapshotHash(frozen) || manifest.video_sha256 !== outputs.video!.sha256
        || manifest.generated_video_sha256 !== outputs.generated_video!.sha256 || manifest.original_audio_sha256 !== frozen.input.original_audio.sha256 || manifest.all_original_packets_unchanged !== true) return [];
      return [{ material_id: ids.video, sha256: outputs.video!.sha256, node_id: node.id, node_run_id: String(row.node_run_id), shot_id: frozen.input.shot_id, shot_title: frozen.input.shot_title,
        prompt: frozen.input.prompt, prompt_mode: 'direct' as const, binding_id: frozen.binding_id, region: frozen.region, stage: 'sample' as const, approval_id: null, site_reason: null, input_mode: null, source: null, reference_video: null,
        ...(typeof node.params.workbench_prompt_enhancement_id === 'string' ? { prompt_enhancement_id: node.params.workbench_prompt_enhancement_id, original_prompt: String(node.params.workbench_original_prompt) } : {}),
        parameters: { width: frozen.sample.width, height: frozen.sample.height, duration_seconds: frozen.sample.frames / 24, steps: frozen.sample.steps, seed: frozen.input.seed,
          prompt_format: frozen.input.prompt_format, instance_type: frozen.input.instance_type }, outputs, created_at: String(row.created_at) }];
    });
  }
  async prepare(projectId: string, raw: unknown): Promise<PreparedDepthMotion> {
    const input = PrepareDepthMotionInput.parse(raw), digest = snapshotHash(input), nodeId = 'depth_' + snapshotHash(input.idempotency_key).slice(0, 24);
    const replay = this.workspace(projectId).nodes.find(n => n.id === nodeId);
    const response = (node: GraphNode, revision: number) => PreparedDepthMotion.parse({ project_id: projectId, node_id: node.id, shot_id: node.params.workbench_motion_shot_id, graph_revision: revision,
      binding_id: node.params.workbench_motion_binding, reference_kind: 'depth', stage: 'sample', generation_submitted: false, sample: node.params.workbench_motion_sample });
    if (replay) { if (replay.params.workbench_motion_request_sha256 !== digest) fail('动作候选请求键已用于不同内容'); return response(replay, this.graph.getGraph(projectId).revision); }
    if (this.runtime.getProject(projectId).status !== 'active') fail('项目不是活动状态');
    const b = this.bindings().find(b => b.binding_id === input.binding_id); if (!b) return fail('缺少已登记的深度动作云绑定，禁止借用RGB图');
    const materials = Object.fromEntries(roles.map(role => [b.ports[role], material(this.runtime, projectId, input[role], inputType(role))]));
    await validateMedia(input, b, materials); await qualify(b, this.clients);
    const enhancement = await this.runtime.enhanceModelPrompt(projectId, `depth-motion:${nodeId}`, input.prompt, depthPromptTarget(input, b));
    const effectiveInput = { ...input, prompt: enhancement?.prompt ?? input.prompt };
    await validateDepthPrompt(effectiveInput.prompt, input.prompt_format, b);
    return this.runtime.getStore().transaction(() => {
      const graph = this.workspace(projectId), duplicate = graph.nodes.find(n => n.id === nodeId);
      if (duplicate) { if (duplicate.params.workbench_motion_request_sha256 !== digest) fail('动作候选并发请求冲突'); return response(duplicate, graph.revision); }
      if (graph.revision !== input.expected_revision || this.runtime.getProject(projectId).status !== 'active') fail('准备期间项目修订或状态已变化');
      for (const role of roles) material(this.runtime, projectId, input[role], inputType(role));
      const workflow = this.workflows.createWorkflow(projectId, { name: b.title, doc: b.doc, io_schema: b.io_schema });
      const node: GraphNode = { id: nodeId, title: input.shot_title, kind: 'workflow', params: { type_id: 'workflow.new', backend: 'runninghub', execution_backend: 'runninghub', preferred_backend: 'runninghub',
        workflow_id: workflow.workflow_id, workflow_revision: workflow.revision, runninghub_region: b.region, runninghub_workflow_id: b.cloud_workflow_id,
        expected_provider_prompt_sha256: b.qualification.provider_prompt_sha256, runninghub_instance_type: input.instance_type, video_generation_stage: { stage: 'sample' },
        instance_overrides: { [b.ports.prompt]: effectiveInput.prompt, [b.ports.seed]: input.seed }, workbench_video_binding: b.binding_id, workbench_motion_binding: b.binding_id,
        workbench_motion_binding_revision: b.revision, workbench_motion_definition_sha256: b.definition_sha256, workbench_motion_input: effectiveInput, workbench_motion_sample: b.sample,
        ...(enhancement ? { workbench_motion_original_input: input, workbench_original_prompt: input.prompt, workbench_prompt_enhancement_id: enhancement.enhancement_id } : {}),
        workbench_motion_shot_id: input.shot_id, workbench_motion_shot_title: input.shot_title, workbench_motion_request_sha256: digest },
        ports: [...roles.map(role => ({ name: b.ports[role], kind: `material.${inputType(role)}` as const, direction: 'in' as const, required: true })),
          { name: 'generated_video', kind: 'material.video', direction: 'out', required: true }, { name: 'video', kind: 'material.video', direction: 'out', required: true }, { name: 'motion_manifest', kind: 'material.report', direction: 'out', required: true }] };
      const ops: GraphPatchOp[] = [{ op: 'add_node', node }];
      for (const role of roles) { const source = nodeId + '_' + role; ops.push({ op: 'add_node', node: { id: source, kind: 'material', title: role, material_id: input[role].material_id, params: { type_id: 'material.' + inputType(role), mode: 'import' }, ports: [{ name: 'source', kind: `material.${inputType(role)}` as const, direction: 'out', required: false }] } },
        { op: 'add_edge', edge: { id: source + '_input', from_node: source, from_port: 'source', to_node: nodeId, to_port: b.ports[role] } }); }
      const next = this.graph.applyGraphPatch(projectId, { base_revision: graph.revision, ops, note: '准备固定四参考深度样片；尚未提交推理，原音在原任务收集阶段复制' });
      return response(node, next.revision);
    });
  }
}

export async function authorizeDepthMotion(runtime: RuntimeService, submission: Parameters<VideoStageSubmissionHook>[0]): Promise<Record<string, unknown>> {
  const { node, project_id: projectId, workflow, inputs, staged, effective_graph: effective, run_id: runId } = submission;
  assertDepthMotionIdentity(node, workflow);
  const input = PrepareDepthMotionInput.parse(node.params.workbench_motion_input), b = loadDepthMotionBindings(runtime).find(b => b.binding_id === node.params.workbench_motion_binding);
  if (!b) return fail('原动作绑定不存在'); validateDepthMotionBinding(b);
  if (node.params.workbench_motion_definition_sha256 !== b.definition_sha256 || node.params.workbench_motion_binding_revision !== b.revision || node.params.runninghub_region !== b.region
    || node.params.runninghub_workflow_id !== b.cloud_workflow_id || node.params.expected_provider_prompt_sha256 !== b.qualification.provider_prompt_sha256
    || snapshotHash(workflow.doc) !== snapshotHash(b.doc) || snapshotHash(workflow.io_schema) !== snapshotHash(b.io_schema) || node.params.runninghub_instance_type !== input.instance_type
    || (node.params.video_generation_stage as { stage?: unknown })?.stage !== 'sample' || depthRequestDigest(node, input) !== node.params.workbench_motion_request_sha256) fail('动作执行偏离冻结输入或绑定版本');
  if (node.params.workbench_motion_original_input !== undefined) {
    const original = PrepareDepthMotionInput.parse(node.params.workbench_motion_original_input);
    const result = new PromptEnhancementService(runtime).get(projectId, String(node.params.workbench_prompt_enhancement_id)).result;
    if (!result || result.prompt !== input.prompt || result.original_prompt !== original.prompt || result.target_sha256 !== promptTargetSha256(depthPromptTarget(original, b)))
      fail('深度动作增强回执与实际提示词、模型或四素材不一致');
  }
  if (Object.keys(inputs).sort().join(',') !== roles.map(r => b.ports[r]).sort().join(',') || Object.keys(staged).sort().join(',') !== Object.keys(inputs).sort().join(',')) fail('动作执行必须恰好四个原素材输入');
  for (const role of roles) { const p = b.ports[role], actual = material(runtime, projectId, input[role], inputType(role));
    if (inputs[p]?.material_id !== actual.material_id || inputs[p]?.mime_type !== actual.mime_type || !inputs[p]!.bytes.equals(actual.bytes) || staged[p]?.sha256 !== input[role].sha256) fail('动作实际输入与冻结来源不一致'); }
  const restored = structuredClone(effective);
  for (const p of b.io_schema.inputs) {
    if (p.bind.kind !== 'widget') return fail('动作输入绑定不完整'); const id = String(p.bind.node_id), field = cloudWorkflowField(b, p, b.saved_api_graph);
    const expected = p.port === b.ports.prompt ? input.prompt : p.port === b.ports.seed ? input.seed : staged[p.port]?.input_file;
    if (!effective[id] || effective[id]!.class_type !== b.saved_api_graph[id]!.class_type || effective[id]!.inputs[field] !== expected) fail('动作参考或提示词未覆盖实际字段');
    restored[id]!.inputs[field] = b.saved_api_graph[id]!.inputs[field];
  }
  if (snapshotHash(restored) !== snapshotHash(b.saved_api_graph)) fail('动作实际云图存在未登记改动');
  await validateMedia(input, b, inputs);
  await validateDepthPrompt(input.prompt, input.prompt_format, b);
  const resourceProof = await resources(b, submission.runninghub_client ?? defaultRunningHubClient(b.region));
  for (const role of roles) material(runtime, projectId, input[role], inputType(role));
  const sourceSha = snapshotHash(Object.fromEntries(roles.map(role => [role, input[role]])));
  const stage = validateVideoGenerationStage({ stage: 'sample', source_sha256: sourceSha }, { width: b.sample.width, height: b.sample.height, graph: effective as never },
    { current_source_sha256: sourceSha, reference_width: b.sample.width, reference_height: b.sample.height }, 32);
  const gate = DepthMotionStageGate.parse({ schema: 'acp-depth-motion-gate-v1', stage: 'sample', reference_kind: 'depth', binding_id: b.binding_id, binding_revision: b.revision,
    definition_sha256: b.definition_sha256, provider_prompt_sha256: b.qualification.provider_prompt_sha256, region: b.region, cloud_workflow_id: b.cloud_workflow_id,
    input, input_ports: b.ports, sample: b.sample, source_sha256: sourceSha, configuration_sha256: stage.configuration_sha256, resources: resourceProof, authenticated_human_approval: false, final_authorized: false });
  const db = runtime.getStore().db, prior = db.prepare('SELECT receipt_json FROM video_stage_runtime_gates WHERE project_id=? AND run_id=?').get(projectId, runId);
  if (prior) { if (snapshotHash(JSON.parse(String(prior.receipt_json))) !== snapshotHash(gate)) fail('同一动作运行的固定门禁已改变'); }
  else db.prepare('INSERT INTO video_stage_runtime_gates VALUES(?,?,?,?,?,?,?,?)').run('videogate_' + runId, projectId, runId, 'sample', sourceSha, stage.configuration_sha256, JSON.stringify(gate), new Date().toISOString());
  return gate;
}

/** Called only after collecting this original provider task. CPU failure is recoverable by collecting that task again, never by recreating inference. */
export async function finalizeWorkbenchMotionOutputs(node: GraphNode, inputs: Record<string, PortMaterial> | undefined, outputs: NodeOutputs, runId: string, rawGate: unknown): Promise<NodeOutputs> {
  if (node.params.workbench_motion_binding === undefined) return outputs;
  const gate = DepthMotionStageGate.parse(rawGate);
  if (gate.binding_id !== node.params.workbench_motion_binding || gate.definition_sha256 !== node.params.workbench_motion_definition_sha256
    || snapshotHash(gate.input) !== snapshotHash(node.params.workbench_motion_input) || depthRequestDigest(node, gate.input) !== node.params.workbench_motion_request_sha256 || !inputs)
    return fail('动作原任务回执或输入缺失，不能补写新资格');
  for (const role of roles) { const input = inputs[gate.input_ports[role]]; if (!input || input.material_id !== gate.input[role].material_id || sha(input.bytes) !== gate.input[role].sha256) fail('动作收集的原始来源SHA已变化'); }
  const generated = outputs.generated_video;
  if (!generated || !generated.mime.startsWith('video/')) return fail('原云任务缺少generated_video');
  if (outputs.motion_manifest || outputs.video) {
    const manifest = outputs.motion_manifest && JSON.parse(outputs.motion_manifest.bytes.toString('utf8'));
    if (!manifest || !outputs.video || manifest.schema !== 'acp-depth-motion-output-v1' || manifest.run_id !== runId || manifest.generated_video_sha256 !== sha(generated.bytes) || manifest.video_sha256 !== sha(outputs.video.bytes) || manifest.gate_sha256 !== snapshotHash(gate)) fail('已装配动作产物与原任务证据不一致');
    return outputs;
  }
  return temporary(async folder => {
    writeFileSync(join(folder, 'generated.mp4'), generated.bytes); writeFileSync(join(folder, 'original.audio'), inputs[gate.input_ports.original_audio]!.bytes);
    const probe = await probeMotionMedia(join(folder, 'generated.mp4'));
    if (probe.streams.some(s => s.codec_type === 'audio')) fail('深度生成片含音轨，与无声输出约束不一致');
    const technical = await finalizeMotionOriginalAudio(folder, { source: 'generated.mp4', source_sha256: sha(generated.bytes), audio: 'original.audio', audio_sha256: gate.input.original_audio.sha256,
      output: 'final', width: gate.sample.width, height: gate.sample.height, frames: gate.sample.frames, fps: 24, preserve_source_aspect: true });
    const bytes = readFileSync(join(folder, 'final', 'final-original-audio.mp4'));
    const [originalProbe, finalProbe] = await Promise.all([probeMotionMedia(join(folder, 'original.audio')), probeMotionMedia(join(folder, 'final', 'final-original-audio.mp4'))]);
    const sourceAudio = originalProbe.streams.find(s => s.codec_type === 'audio') as { start_time?: string }, finalAudio = finalProbe.streams.find(s => s.codec_type === 'audio') as { start_time?: string };
    if (Math.abs(Number(sourceAudio.start_time ?? 0) - Number(finalAudio.start_time ?? 0)) > 0.01) fail('原音装配后的起点变化');
    const manifest = { schema: 'acp-depth-motion-output-v1', run_id: runId, gate_sha256: snapshotHash(gate), input: gate.input, sample: gate.sample,
      generated_video_sha256: sha(generated.bytes), video_sha256: sha(bytes), original_audio_sha256: gate.input.original_audio.sha256,
      original_audio_packets: technical.original_audio_packets, all_original_packets_unchanged: technical.all_original_packets_unchanged, human_accepted: false };
    return { ...outputs, video: { bytes, mime: 'video/mp4', metadata: { ...generated.metadata, motion_output: manifest } },
      motion_manifest: { bytes: Buffer.from(JSON.stringify(manifest, null, 2)), mime: 'application/json', metadata: { motion_run_id: runId } } };
  });
}
