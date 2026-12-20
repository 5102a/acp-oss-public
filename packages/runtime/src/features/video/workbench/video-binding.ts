import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createHash } from 'node:crypto';
import { MOTION_PROMPT_FIX, MOTION_PROMPT_REQUIRED, PlatformError, PrepareVideoCandidateInput, VideoBindingConfig, assertH3RGBMotionCloudDuration, type GraphNode, type VideoExecutionBinding, type VideoInputMode, type SongMaterialIdentity } from '@acp/contract';
import { planVideoStageDimensions, validateVideoGenerationStage, videoConfigurationSha256 } from '@acp/adapter-comfyui';
import type { RuntimeService } from '../../../store.ts';
import type { VideoStageSubmissionHook } from '../execution/video-stage-runtime-hook.ts';
import { cloudWorkflowField } from '../../../execution/workflow-inputs.ts';
import { defaultRunningHubClient, type RunningHubClientResolver } from '../../../execution/runninghub-sites.ts';
import { snapshotHash } from '../../../execution/json-snapshot.ts';
import { probeImageDimensions } from '../../../media/image-dimensions.ts';
import { runACPTool } from '../../../media/acp-tools.ts';
import { nodeExecutionBackend } from '../../../execution/processing-placement.ts';
import { authorizeDepthMotion } from '../recipes/dance-cloud-workbench.ts';
import { authorizeFinalStage, type VolatileField } from './video-final-stage.ts';
import { runtimeConfigDir } from '../../../system/runtime-config-dir.ts';
import { validateRegisteredPublicVideo } from './video-public-binding.ts';
import { videoEffectiveDimensions, videoGeometryFields } from './video-public-geometry.ts';
import { probePublicVideoBytes } from './video-public-output.ts';
import { INLINE_PLAN_DRIFT, PENDING_QUALIFICATION, inlineCompilePrecheck } from '../../../execution/runninghub-inline.ts';
import { LOCAL_COMFY_DOWN, localCatalogSource, qualifyLocalInlineBinding, type LocalCatalogSource } from '../../../execution/local-inline.ts';
import { compilePlanSha256 } from '@acp/adapter-runninghub';

function fail(message: string): never { throw new PlatformError('GRAPH_CONFLICT', message, '核对固定视频绑定、来源与样片配置；不自动重提或更换后端。', 409); }
const sha = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
const ports = ['prompt_port', 'source_port', 'reference_video_port', 'duration_port', 'width_port', 'height_port', 'size_port', 'steps_port', 'seed_port'] as const;
/** A binding without `input_mode` is the original first-frame route. */
export const videoInputMode = (binding: VideoExecutionBinding): VideoInputMode => binding.input_mode ?? 'first_frame';
/** This is the project's RGB motion window policy, not a general H3 video limit. */
export function validateMotionWindow(duration: number): void {
  try { assertH3RGBMotionCloudDuration(duration); }
  catch (error) { fail(error instanceof Error ? error.message : '动作参考窗口超过项目时长限制'); }
}
/** The role ports of the binding's mode: a text route has no source port, and no duration port because its graph fixes the frame count. */
const rolePorts = (binding: VideoExecutionBinding) => ports.filter(key => binding[key] !== undefined);
/** The executed definition only: catalog metadata is left out, so a binding without it hashes exactly as before and adding it changes nothing. */
export function videoBindingDefinitionSha256(binding: Omit<VideoExecutionBinding, 'definition_sha256' | 'qualification'>) {
  const { logical_workflow_id: _catalog, supersedes: _supersedes, ...definition } = binding;
  return snapshotHash(definition);
}
export function loadVideoBindings(runtime: RuntimeService): VideoExecutionBinding[] {
  const file = runtime.getStore().db.prepare('PRAGMA database_list').all().find(row => row.name === 'main')?.file;
  if (typeof file !== 'string' || !file) return [];
  const path = join(runtimeConfigDir(file), 'workbench-videos.json');
  if (!existsSync(path)) return [];
  const bindings = VideoBindingConfig.parse(JSON.parse(readFileSync(path, 'utf8'))).bindings;
  if (new Set(bindings.map(b => b.binding_id)).size !== bindings.length) fail('视频执行绑定ID重复');
  return bindings;
}

export function validateVideoBinding(binding: VideoExecutionBinding): void {
  const { qualification, definition_sha256, ...definition } = binding;
  if (videoBindingDefinitionSha256(definition) !== definition_sha256 || sha(JSON.stringify(binding.saved_api_graph)) !== qualification.provider_prompt_sha256)
    fail('视频工作流定义与资格摘要不一致');
  if (binding.family === 'registered_public') return validateRegisteredPublicVideo(binding);
  if (binding.input_mode === 'reference_video' || binding.reference_video_port || binding.size_port || binding.prompt_mode && binding.prompt_mode !== 'direct'
    || !binding.prompt_port || !binding.width_port || !binding.height_port || 'kind' in binding.geometry) fail('原视频路线必须保留既有数值几何和提示词输入');
  const text = videoInputMode(binding) === 'text', roles = rolePorts(binding);
  if (text ? binding.source_port !== undefined || binding.duration_port !== undefined : binding.source_port === undefined || binding.duration_port === undefined)
    fail(text ? '纯文本视频路线不能声明参考图或时长端口；时长由工作流的固定帧数决定' : '首帧视频路线必须声明首帧和时长端口');
  // An inline binding may wait for its first qualifying run (qualifyVideoBinding keeps it not-ready until then).
  if (!text && qualification.external_task_id === null && binding.submit_mode !== 'inline') fail('首帧视频路线必须保留历史成功推理证据');
  if (new Set(roles.map(key => binding[key])).size !== roles.length) fail('视频输入角色不能共用端口');
  for (const key of roles) {
    const port = binding.io_schema.inputs.find(p => p.port === binding[key]);
    const type = key === 'source_port' ? 'material.image' : key === 'prompt_port' ? 'scalar.text' : 'scalar.number';
    if (!port || port.type !== type || port.bind.kind !== 'widget') fail('视频具名输入不完整或类型不一致');
    const field = cloudWorkflowField(binding, port, binding.saved_api_graph);
    if (key === 'width_port' || key === 'height_port') {
      const axis = binding.geometry[key === 'width_port' ? 'width' : 'height'];
      if (String(port.bind.node_id) !== axis.node_id || field !== axis.field || binding.saved_api_graph[axis.node_id]?.class_type !== axis.class_type)
        fail('视频采样尺寸没有绑定到登记的实际字段');
    }
  }
  const generators = Object.values(binding.saved_api_graph).filter(n => /ToVideo|Empty.*Latent|ResolutionSelector/.test(n.class_type));
  if (generators.length !== 1 || generators[0]!.class_type !== 'MiniMaxH3ImageToVideo'
    || Object.values(binding.saved_api_graph).some(n => /ImageScale|Resize|Upscale/.test(n.class_type)))
    fail(text ? '纯文本视频工作区只接受单个H3生成节点且不重缩放的图' : '当前视频工作区只接受已登记的单首帧生成且不重缩放的图');
  if (text) videoTextRoute(binding);
  else for (const axis of ['width', 'height'] as const) {
    const port = binding.geometry[axis], source = binding.saved_api_graph[port.node_id];
    if (!Number.isSafeInteger(source?.inputs[port.field]) || Number(source?.inputs[port.field]) <= 0
      || snapshotHash(generators[0]!.inputs[axis]) !== snapshotHash([port.node_id, 0])) fail('视频尺寸数值源没有直接覆盖实际H3生成分支');
  }
  if (!binding.io_schema.outputs.some(p => p.port === 'video' && p.type === 'material.video' && p.bind.kind === 'artifact' && !p.advanced)) fail('视频绑定缺少具名视频文件输出');
}

/**
 * A text route's fixed facts, read from its saved graph: no image, video or audio input anywhere; the prompt port is the generator's own prompt
 * field (so the checked prompt is what H3 receives); width and height are the generator's own numeric fields; the duration is the generator's
 * 17k+5 frame count over the single CreateVideo frame rate, and every frame pick and audio trim in the graph agrees with it.
 */
export function videoTextRoute(binding: VideoExecutionBinding) {
  if ('kind' in binding.geometry) return fail('纯文本路线必须使用固定数值尺寸');
  const graph = binding.saved_api_graph, generators = Object.entries(graph).filter(([, n]) => n.class_type === 'MiniMaxH3ImageToVideo');
  if (generators.length !== 1) fail('纯文本视频工作区只接受单个H3生成节点');
  const [generatorId, generator] = generators[0]!;
  if (Object.values(graph).some(n => /Load(Image|Video|Audio)/.test(n.class_type)) || ['first_frame', 'last_frame', 'image', 'reference_image'].some(k => Object.hasOwn(generator.inputs, k)))
    fail('纯文本视频路线的图不能含参考图、视频或音频输入');
  for (const axis of ['width', 'height'] as const) {
    const port = binding.geometry[axis], value = generator.inputs[axis];
    if (port.node_id !== generatorId || port.class_type !== generator.class_type || port.field !== axis || typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0)
      fail('纯文本视频尺寸必须直接登记在H3生成节点的数值字段上');
  }
  const prompt = binding.io_schema.inputs.find(p => p.port === binding.prompt_port);
  if (!prompt || prompt.bind.kind !== 'widget' || String(prompt.bind.node_id) !== generatorId || cloudWorkflowField(binding, prompt, graph) !== 'prompt')
    fail('纯文本视频提示词必须覆盖H3生成节点的实际prompt字段');
  const frames = generator.inputs.length, creates = Object.values(graph).filter(n => n.class_type === 'CreateVideo'), fps = creates[0]?.inputs.fps;
  if (typeof frames !== 'number' || !Number.isSafeInteger(frames) || frames < 22 || frames > 362 || (frames - 5) % 17) fail('纯文本视频的采样帧数必须是工作流固定的17k+5帧（22–362）');
  if (creates.length !== 1 || typeof fps !== 'number' || !Number.isFinite(fps) || fps <= 0) fail('纯文本视频必须有唯一且帧率固定的CreateVideo');
  const duration = frames / fps;
  if (!(duration >= 2 && duration <= 15)) fail('纯文本视频工作流的固定时长不在2–15秒内');
  for (const node of Object.values(graph)) {
    if (node.class_type === 'ImageFromBatch' && node.inputs.length !== frames) fail('纯文本视频图的取帧数量与采样帧数不一致');
    if (node.class_type === 'TrimAudioDuration' && (typeof node.inputs.duration !== 'number' || Math.abs(node.inputs.duration - duration) > 1e-9)) fail('纯文本视频图的音轨裁剪时长与采样帧数不一致');
  }
  return { frames, fps, duration_seconds: duration, aspect_width: generator.inputs.width as number, aspect_height: generator.inputs.height as number };
}

/** What a text sample is generated from: the fixed route itself, never an image. Its hash stands where a first-frame route hashes its reference. */
export function videoTextSource(binding: VideoExecutionBinding) {
  return { input_mode: 'text' as const, binding_id: binding.binding_id, ...(binding.cloud_workflow_id !== undefined ? { cloud_workflow_id: binding.cloud_workflow_id } : {}), provider_prompt_sha256: binding.qualification.provider_prompt_sha256,
    ...videoTextRoute(binding) };
}

/** The workflow-fixed duration and the ~1MP (768x1344 for the workflow's own 9:16) sample size planned from the generator's own aspect; the width/height ports are overridden with it. */
export function videoTextSample(binding: VideoExecutionBinding) {
  const route = videoTextRoute(binding), size = planVideoStageDimensions(route.aspect_width, route.aspect_height, 'sample', binding.geometry.stride);
  return { duration_seconds: route.duration_seconds, frames: route.frames, width: size.width, height: size.height };
}

/**
 * Whether a frozen workbench node is the one this binding made: the same target, the same graph version, and for a RunningHub site the same carrier or saved workflow;
 * a local node (`inline_target: 'local'`, run on this machine's ComfyUI) names the binding's own canonical graph and carries no `runninghub_*` parameter at all.
 * The one comparison every workbench check uses, so a local node can never pass for a site binding or the other way round.
 */
export function nodeOnBinding(node: GraphNode, binding: Pick<VideoExecutionBinding, 'region' | 'binding_id' | 'cloud_workflow_id' | 'qualification'>): boolean {
  const p = node.params;
  if (p.expected_provider_prompt_sha256 !== binding.qualification.provider_prompt_sha256) return false;
  if (binding.region === 'local') return p.inline_target === 'local' && nodeExecutionBackend(node) === 'comfyui' && JSON.stringify(p.inline_graph_ref) === JSON.stringify({ kind: 'video', binding_id: binding.binding_id })
    && !Object.keys(p).some(key => key.startsWith('runninghub_'));
  return p.inline_target === undefined && p.runninghub_region === binding.region && p.runninghub_workflow_id === binding.cloud_workflow_id;
}

/**
 * `allowPending` (internal, the inline-binding probe only) lets an inline binding that still waits for its first qualifying run be prepared once so that run can happen.
 * An inline binding is qualified without reading the site's saved graph back: carrier registered, compiled inline submission on, the graph compiles for the site's node
 * catalog, and the evidence is a real successful run of this site and graph.
 */
export async function qualifyVideoBinding(binding: VideoExecutionBinding, clients: RunningHubClientResolver = defaultRunningHubClient, allowPending = false,
  /** A local binding's node catalog (the Runtime's own ComfyUI by default) and, for a caller about to run, the start-ComfyUI-if-down step. */
  local?: { source?: LocalCatalogSource; ensureReady?: () => Promise<void> }): Promise<void | typeof LOCAL_COMFY_DOWN> {
  validateVideoBinding(binding);
  if (binding.region === 'local') return qualifyLocalInlineBinding(binding, { source: local?.source ?? localCatalogSource(), allowPending, fail,
    ...(local?.ensureReady ? { ensureReady: local.ensureReady } : {}) });
  const cloudWorkflowId = binding.cloud_workflow_id!, client = clients(binding.region); client.assertWorkflowOwnership({ workflowId: cloudWorkflowId });
  if (binding.submit_mode === 'inline') {
    client.assertInlineSubmissionEnabled(cloudWorkflowId);
    const plan = await inlineCompilePrecheck(client, binding.region, binding.saved_api_graph);
    if (binding.qualification.external_task_id === null && !allowPending) fail(PENDING_QUALIFICATION);
    if (!allowPending && binding.qualification.compile_plan_sha256 !== undefined && compilePlanSha256(plan) !== binding.qualification.compile_plan_sha256) fail(INLINE_PLAN_DRIFT);
    return;
  }
  if (sha(JSON.stringify(await client.getWorkflowPrompt(cloudWorkflowId))) !== binding.qualification.provider_prompt_sha256) fail('云端视频图已变化，原资格不再适用');
  const missing = await client.missingWorkflowNodeTypes(binding.saved_api_graph);
  if (missing.length) fail(`当前云端缺少视频工作流节点：${missing.join('、')}`);
}

export function videoSource(runtime: RuntimeService, projectId: string, ref: SongMaterialIdentity) {
  const material = runtime.getMaterialV2(ref.material_id), actual = runtime.readMaterialV2Bytes(ref.material_id);
  if ((material.project_id !== projectId && material.project_id !== null) || material.type_id !== 'image' || material.mime_type !== actual.mime
    || material.sha256 !== ref.sha256 || sha(actual.bytes) !== ref.sha256) fail('视频参考图片归属或实际SHA不一致');
  let dimensions: { width: number; height: number };
  try { dimensions = probeImageDimensions(actual.bytes, actual.mime, ref.sha256); } catch { return fail('视频参考必须是可解码尺寸的PNG、JPEG或WebP图片'); }
  return { ...ref, mime_type: actual.mime, ...dimensions };
}

export function videoReference(runtime: RuntimeService, projectId: string, ref: SongMaterialIdentity) {
  const material = runtime.getMaterialV2(ref.material_id), actual = runtime.readMaterialV2Bytes(ref.material_id);
  if ((material.project_id !== projectId && material.project_id !== null) || material.type_id !== 'video' || !actual.mime.startsWith('video/')
    || material.mime_type !== actual.mime || material.sha256 !== ref.sha256 || sha(actual.bytes) !== ref.sha256) fail('动作参考视频归属、类型或实际 SHA 不一致');
  let probe: ReturnType<typeof probePublicVideoBytes>;
  try { probe = probePublicVideoBytes(actual.bytes); }
  catch { return fail('动作参考视频无法读取真实画面和时长'); }
  const video = probe.streams?.find(stream => stream.codec_type === 'video'), duration = Number(video?.duration ?? probe.format?.duration);
  if (!video?.width || !video.height || !Number.isFinite(duration) || duration <= 0) fail('动作参考缺少视频画面或有效时长');
  validateMotionWindow(duration);
  return { ...ref, mime_type: actual.mime, width: video!.width!, height: video!.height!, duration_seconds: duration, has_audio: Boolean(probe.streams?.some(stream => stream.codec_type === 'audio')) };
}

export function videoSources(runtime: RuntimeService, projectId: string, source: SongMaterialIdentity, reference?: SongMaterialIdentity) {
  return { ...videoSource(runtime, projectId, source), ...(reference ? { reference_video: videoReference(runtime, projectId, reference) } : {}) };
}

export function videoSampleDimensions(binding: VideoExecutionBinding, reference: { width: number; height: number }) {
  return planVideoStageDimensions(reference.width, reference.height, 'sample', binding.geometry.stride);
}

/** Verify the effective graph after uploads/overrides, immediately before the provider creates a task. */
export async function authorizeWorkbenchVideo(runtime: RuntimeService, submission: Parameters<VideoStageSubmissionHook>[0]): Promise<Record<string, unknown>> {
  if (submission.node.params.workbench_motion_binding !== undefined || submission.workflow.doc.execution_family === 'workbench-depth-motion-v1') return authorizeDepthMotion(runtime, submission);
  const { node, workflow, effective_graph: effective, project_id: projectId, inputs, staged, run_id: runId } = submission;
  runtime.assertProjectWritable(projectId);
  const declaredStage = (node.params.video_generation_stage as { stage?: unknown } | undefined)?.stage, finalStage = declaredStage === 'final';
  if (declaredStage !== 'sample' && !finalStage) fail('视频工作区必须显式声明样片或成片阶段');
  // A final carries the id of the user's approval of a sample (checked against the stored decision below); a sample never does.
  const approvalId = node.params.workbench_video_approval_id;
  if (finalStage ? typeof approvalId !== 'string' || !approvalId : approvalId !== undefined) fail(finalStage ? '成片必须指明用户对样片的认可记录' : '样片不能携带成片认可记录');
  // A local node runs on this machine's ComfyUI: it has no RunningHub instance tier, and nothing but the sample is ever generated locally.
  const localNode = node.params.inline_target === 'local';
  if (!localNode && node.params.runninghub_instance_type !== 'default' && node.params.runninghub_instance_type !== 'plus') fail('视频工作区必须显式声明实例档位');
  const binding = loadVideoBindings(runtime).find(b => b.binding_id === node.params.workbench_video_binding);
  if (!binding) return fail('视频工作区执行绑定不存在');
  if (localNode !== (binding.region === 'local')) fail('视频节点的目标（本机或云站点）与执行绑定不一致');
  if (localNode && finalStage) fail('本机路线没有成片运行：认可的样片即成片');
  validateVideoBinding(binding);
  if (node.params.workbench_video_binding_sha256 !== undefined && node.params.workbench_video_binding_sha256 !== binding.definition_sha256)
    fail('准备后的执行绑定版本已改变，不能沿用原视频候选提交');
  const mode = videoInputMode(binding), text = mode === 'text', declared = node.params.workbench_video_input_mode;
  // A first-frame node prepared before input modes were recorded carries no marker; a text node always declares itself.
  if (mode === 'first_frame' ? declared !== undefined && declared !== mode : declared !== mode) fail('视频节点的输入模式与执行绑定不一致');
  if ((binding.family || node.params.workbench_prompt_mode !== undefined) && node.params.workbench_prompt_mode !== (binding.prompt_mode ?? 'direct')) fail('视频节点的提示词语义与固定绑定不一致');
  if ((!localNode && nodeExecutionBackend(node) !== 'runninghub') || !nodeOnBinding(node, binding)
    || snapshotHash(workflow.doc) !== snapshotHash(binding.doc) || snapshotHash(workflow.io_schema) !== snapshotHash(binding.io_schema)) fail('视频执行偏离固定后端或工作流修订');
  // An inline binding runs the platform's canonical graph; the node must say so and point at this binding (a saved-graph binding's node says neither).
  if (!localNode && ((binding.submit_mode === 'inline') !== (node.params.runninghub_submit_mode === 'inline')
    || (binding.submit_mode === 'inline' && JSON.stringify(node.params.runninghub_inline_graph_ref) !== JSON.stringify({ kind: 'video', binding_id: binding.binding_id })))) fail('视频节点的提交方式与执行绑定不一致');
  const ref = node.params.workbench_video_source as SongMaterialIdentity | undefined;
  const referenceRef = node.params.workbench_reference_video as SongMaterialIdentity | undefined;
  const input = text ? undefined : inputs[binding.source_port!], upload = text ? undefined : staged[binding.source_port!];
  if (text) { if (ref !== undefined || Object.keys(inputs).length || Object.keys(staged).length) fail('纯文本视频不能带参考图或任何上传素材'); }
  else if (!ref || !input || input.material_id !== ref.material_id || sha(input.bytes) !== ref.sha256 || !upload || upload.sha256 !== ref.sha256) fail('实际视频参考输入与准备来源不一致');
  const referenceUpload = binding.reference_video_port ? staged[binding.reference_video_port] : undefined;
  if (mode === 'reference_video') {
    const referenceInput = inputs[binding.reference_video_port!];
    if (!referenceRef || !referenceInput || referenceInput.material_id !== referenceRef.material_id || sha(referenceInput.bytes) !== referenceRef.sha256
      || !referenceUpload || referenceUpload.sha256 !== referenceRef.sha256) fail('实际动作参考视频与准备时不一致');
  } else if (referenceRef !== undefined) fail('此视频路线不接受动作参考视频');
  const expectedInputs = text ? [] : [binding.source_port!, ...(binding.reference_video_port ? [binding.reference_video_port] : [])];
  if ([...Object.keys(inputs), ...Object.keys(staged)].some(key => !expectedInputs.includes(key))) fail('视频含未登记的素材输入');
  const source = ref && !text ? videoSources(runtime, projectId, ref, referenceRef) : null;
  const restored = structuredClone(effective), allowed = new Set(rolePorts(binding).map(key => binding[key]));
  for (const port of binding.io_schema.inputs) {
    if (port.bind.kind !== 'widget') return fail('视频工作区不能修改未登记的输入绑定');
    const field = cloudWorkflowField(binding, port, binding.saved_api_graph), id = String(port.bind.node_id);
    if (!effective[id] || effective[id].class_type !== binding.saved_api_graph[id]!.class_type) fail('实际视频图算子已变化');
    if (!text && port.port === binding.source_port && effective[id]!.inputs[field] !== upload!.input_file) fail('视频源图片没有绑定实际上传文件');
    if (port.port === binding.reference_video_port && effective[id]!.inputs[field] !== referenceUpload!.input_file) fail('动作参考视频没有绑定实际上传文件');
    if (!allowed.has(port.port) && effective[id]!.inputs[field] !== (port.default ?? binding.saved_api_graph[id]!.inputs[field])) fail('修改了视频资格范围外的模型或参数');
    restored[id]!.inputs[field] = binding.saved_api_graph[id]!.inputs[field];
  }
  if (snapshotHash(restored) !== snapshotHash(binding.saved_api_graph)) fail('视频实际图的连线或未声明参数发生变化');
  const value = (name: string) => {
    const port = binding.io_schema.inputs.find(p => p.port === name)!;
    return effective[String(port.bind.node_id)]!.inputs[cloudWorkflowField(binding, port, binding.saved_api_graph)];
  };
  const checked = PrepareVideoCandidateInput.pick({ prompt: true, prompt_format: true, duration_seconds: true, steps: true, seed: true, instance_type: true }).safeParse({
    prompt: binding.prompt_port ? value(binding.prompt_port) : '', prompt_format: node.params.workbench_prompt_format,
    duration_seconds: text ? videoTextRoute(binding).duration_seconds : Number(value(binding.duration_port!)),
    steps: Number(value(binding.steps_port)), seed: Number(value(binding.seed_port)), ...(localNode ? {} : { instance_type: node.params.runninghub_instance_type }) });
  if (!checked.success) return fail('视频实际提示词、时长或生成参数不符合工作区契约');
  if (mode === 'reference_video') validateMotionWindow(checked.data.duration_seconds);
  if (source?.reference_video && (!source.reference_video.has_audio || source.reference_video.duration_seconds + 0.05 < checked.data.duration_seconds)) fail('动作参考原音或时长不能覆盖这次生成');
  await validateVideoPrompt(binding, checked.data.prompt, checked.data.prompt_format, checked.data.duration_seconds);
  runtime.assertProjectWritable(projectId);
  if (source && snapshotHash(videoSources(runtime, projectId, ref!, referenceRef)) !== snapshotHash(source)) fail('提示词校验期间视频来源已变化');
  // A text sample is sized against its route's own aspect and hashes the route as its source; a first-frame sample uses the real reference.
  const textRoute = text ? videoTextSource(binding) : null, reference = textRoute ? { width: textRoute.aspect_width, height: textRoute.aspect_height } : source!;
  const { width, height } = videoEffectiveDimensions(binding, effective, reference);
  const sourceSha = snapshotHash(textRoute ?? source), configuration = { width, height, graph: effective as never };
  const parameters = { width, height, duration_seconds: checked.data.duration_seconds, steps: checked.data.steps, seed: checked.data.seed,
    prompt_format: checked.data.prompt_format, instance_type: localNode ? 'local' as const : checked.data.instance_type };
  const db = runtime.getStore().db;
  if (finalStage) return authorizeFinal(runtime, { projectId, runId, node, binding, mode, effective, configuration, reference, sourceSha, source, textRoute, parameters, instanceType: checked.data.instance_type, approvalId: String(approvalId) });
  const gate = validateVideoGenerationStage({ stage: 'sample', source_sha256: sourceSha }, configuration,
    { current_source_sha256: sourceSha, reference_width: reference.width, reference_height: reference.height }, binding.geometry.stride);
  const receipt: Record<string, unknown> = { required: true, classification: 'other_video_generation', stage: 'sample', input_mode: mode, source_sha256: sourceSha,
    ...(binding.family ? { binding_family: binding.family } : {}),
    parameters, configuration_sha256: gate.configuration_sha256, source, ...(textRoute ? { text_route: textRoute } : {}), configuration, gate, instance_type: localNode ? 'local' : checked.data.instance_type,
    authenticated_human_approval: false, final_authorized: false };
  const old = db.prepare('SELECT receipt_json FROM video_stage_runtime_gates WHERE project_id=? AND run_id=?').get(projectId, runId);
  if (old) {
    // A first-frame gate written before input modes were recorded is compared without the new field and returned exactly as written.
    const prior = JSON.parse(String(old.receipt_json)) as Record<string, unknown>, legacy = !text && !Object.hasOwn(prior, 'input_mode');
    const comparable = legacy ? Object.fromEntries(Object.entries(receipt).filter(([key]) => key !== 'input_mode')) : receipt;
    if (videoConfigurationSha256(prior) !== videoConfigurationSha256(comparable)) fail('同一视频任务的来源或配置已改变');
    if (legacy) return prior;
  } else db.prepare('INSERT INTO video_stage_runtime_gates VALUES(?,?,?,?,?,?,?,?)').run(`videogate_${runId}`, projectId, runId, 'sample', sourceSha, gate.configuration_sha256, JSON.stringify(receipt), new Date().toISOString());
  return receipt;
}

/** The graph fields a sample and its final may differ in: the sampling size and (first-frame routes) the provider-side file name of the SHA-pinned first frame. */
export function volatileFields(binding: VideoExecutionBinding): VolatileField[] {
  const fields: VolatileField[] = videoGeometryFields(binding);
  for (const input of [binding.source_port, binding.reference_video_port].filter(Boolean)) {
    const port = binding.io_schema.inputs.find(p => p.port === input);
    if (port && port.bind.kind === 'widget') fields.push({ node_id: String(port.bind.node_id), field: cloudWorkflowField(binding, port, binding.saved_api_graph) });
  }
  return fields;
}

/** True for the prompt-port form of the public RGB motion route: the caller's text is H3's own prompt (the auto-describe node is not part of the graph). */
export const needsMotionPrompt = (binding: VideoExecutionBinding) => videoInputMode(binding) === 'reference_video' && binding.prompt_mode === 'direct' && binding.prompt_port !== undefined;
export function requireMotionPrompt(binding: VideoExecutionBinding, prompt: string): void {
  if (needsMotionPrompt(binding) && !prompt.trim()) throw new PlatformError('VALIDATION_FAILED', MOTION_PROMPT_REQUIRED, MOTION_PROMPT_FIX, 400);
}
/** The reference slots H3 actually receives. A reference-video route counts the generator's linked image, video and audio slots (the clip's own soundtrack is `<Audio 1>`). */
export function videoReferenceCounts(binding: VideoExecutionBinding): { Picture: number; Video: number; Audio: number } {
  const mode = videoInputMode(binding);
  if (mode !== 'reference_video') return { Picture: mode === 'text' ? 0 : 1, Video: 0, Audio: 0 };
  const generator = Object.values(binding.saved_api_graph).find(node => node.class_type === 'MiniMaxH3ReferenceToVideo');
  if (!generator) return { Picture: 1, Video: 1, Audio: 0 };
  const slots = (prefix: string) => Object.entries(generator.inputs).filter(([key, value]) => key.startsWith(prefix) && Array.isArray(value)).length;
  return { Picture: slots('ref_images.'), Video: slots('ref_videos.'), Audio: slots('ref_audios.') };
}

export async function validateVideoPrompt(binding: VideoExecutionBinding, prompt: string, format: string, duration: number): Promise<void> {
  if (binding.prompt_mode === 'auto_reference') { if (prompt) fail('此公开动作路线由参考图片和视频自动描述，不能接收自定义提示词'); return; }
  requireMotionPrompt(binding, prompt);
  if (!prompt.trim()) fail('此视频路线需要非空提示词');
  if (binding.prompt_mode === 'captioner') return; // The pinned captioner rewrites this user brief; it is not a direct H3 prompt.
  const check = await runACPTool('check-prompt', { text: prompt, prompt_format: format, duration_seconds: duration, reference_counts: videoReferenceCounts(binding) });
  const result = check.result as { passed?: unknown; errors?: Array<{ message?: unknown }> } | undefined;
  if (check.execution_status !== 'succeeded' || result?.passed !== true) fail(`视频实际提示词未通过共享H3校验${typeof result?.errors?.[0]?.message === 'string' ? '：' + result.errors[0].message : ''}`);
}
/** The paid-gate shot key of a final: project-qualified, so two works that both name a shot `s1` never share one target. */
export const finalPaidShotKey = (projectId: string, shotId: string) => `${projectId}/${shotId}`;

/**
 * The final stage's submission gate: the same graph checks as a sample (done by the caller), then the stored approval of the user's sample decides. Written to its own
 * append-only table (the sample table only accepts `stage='sample'`).
 */
function authorizeFinal(runtime: RuntimeService, a: {
  projectId: string; runId: string; node: Parameters<VideoStageSubmissionHook>[0]['node']; binding: VideoExecutionBinding; mode: VideoInputMode;
  effective: Record<string, { class_type: string; inputs: Record<string, unknown> }>; configuration: { width: number; height: number; graph: never }; reference: { width: number; height: number };
  sourceSha: string; source: ReturnType<typeof videoSource> | null; textRoute: ReturnType<typeof videoTextSource> | null; parameters: Record<string, unknown>; instanceType: string; approvalId: string;
}): Record<string, unknown> {
  const db = runtime.getStore().db, shotId = String(a.node.params.workbench_video_shot_id);
  const target = a.node.params.paid_video_target as { stage?: unknown; shot_id?: unknown } | undefined;
  if (target?.stage !== 'final' || target.shot_id !== finalPaidShotKey(a.projectId, shotId)) fail('成片节点的付费目标与所属镜头不一致，不能提交');
  const { approval, gate, sampleReceipt } = authorizeFinalStage(db, {
    projectId: a.projectId, shotId, approvalId: a.approvalId, sourceSha256: a.sourceSha, reference: a.reference, stride: a.binding.geometry.stride,
    finalConfiguration: a.configuration as never, fields: volatileFields(a.binding), sampleBytesSha256: id => sha(runtime.readMaterialV2Bytes(id).bytes),
  });
  const receipt: Record<string, unknown> = { required: true, classification: 'other_video_generation', stage: 'final', input_mode: a.mode, source_sha256: a.sourceSha,
    ...(a.binding.family ? { binding_family: a.binding.family } : {}),
    parameters: a.parameters, configuration_sha256: gate.configuration_sha256, source: a.source, ...(a.textRoute ? { text_route: a.textRoute } : {}), configuration: a.configuration, gate,
    instance_type: a.instanceType, authenticated_human_approval: true, final_authorized: true, approval_id: approval.approval_id,
    sample_node_run_id: approval.node_run_id, sample_video_sha256: approval.sample_video_sha256, sample_configuration_sha256: approval.sample_configuration_sha256,
    sample_gate_sha256: videoConfigurationSha256(sampleReceipt) };
  const old = db.prepare('SELECT receipt_json FROM video_final_stage_gates WHERE project_id=? AND run_id=?').get(a.projectId, a.runId);
  if (old) {
    if (videoConfigurationSha256(JSON.parse(String(old.receipt_json))) !== videoConfigurationSha256(receipt)) fail('同一视频成片任务的来源或配置已改变');
    return JSON.parse(String(old.receipt_json)) as Record<string, unknown>;
  }
  db.prepare('INSERT INTO video_final_stage_gates VALUES(?,?,?,?,?,?,?,?)').run(`videofinalgate_${a.runId}`, a.projectId, a.runId, approval.approval_id, a.sourceSha, gate.configuration_sha256, JSON.stringify(receipt), new Date().toISOString());
  return receipt;
}
