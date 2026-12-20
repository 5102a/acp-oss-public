import { PlatformError, type VideoExecutionBinding } from '@acp/contract';
import { cloudWorkflowField } from '../../../execution/workflow-inputs.ts';
import { validatePublicGeometry } from './video-public-geometry.ts';

const fail = (message: string): never => { throw new PlatformError('GRAPH_CONFLICT', message, '重新核对登记公开云图的真实输入、生成分支与输出，不把连线伪装为可写字段。', 409); };
/**
 * A registered public video route. The reference-video (motion) route has two accepted forms:
 *  - hidden-node form (`prompt_mode: 'auto_reference'`, no prompt port): H3's prompt comes from the site's own describe node, which reads this run's image and video;
 *  - prompt-port form (`prompt_mode: 'direct'` plus a `prompt_port`): that node is gone; H3's own `prompt` field is the declared text port, the caller writes the prompt (the
 *    h3-prompt-writing six-part template), and the source image and reference video still feed H3's reference slots.
 */
export function validateRegisteredPublicVideo(binding: VideoExecutionBinding): void {
  const graph = binding.saved_api_graph, mode = binding.input_mode ?? 'first_frame', promptMode = binding.prompt_mode ?? 'direct';
  if (mode === 'text' || !binding.source_port || !binding.duration_port || (mode === 'reference_video') !== Boolean(binding.reference_video_port)) fail('公开视频绑定的参考素材角色不完整');
  if (promptMode === 'auto_reference' ? mode !== 'reference_video' || binding.prompt_port !== undefined : !binding.prompt_port) fail('自动参考描述不能声明用户提示词端口，其他路线必须声明实际文本输入');
  const roles = { prompt: binding.prompt_port, source: binding.source_port, reference_video: binding.reference_video_port, duration: binding.duration_port,
    width: binding.width_port, height: binding.height_port, size: binding.size_port, steps: binding.steps_port, seed: binding.seed_port };
  const named = Object.entries(roles).filter((entry): entry is [string, string] => typeof entry[1] === 'string');
  if (new Set(named.map(([, name]) => name)).size !== named.length || named.length !== binding.io_schema.inputs.length) fail('公开视频输入必须与具名角色一一对应');
  const mapped = new Map<string, { nodeId: string; field: string }>();
  for (const [role, name] of named) {
    const port = binding.io_schema.inputs.find(p => p.port === name), type = role === 'source' ? 'material.image' : role === 'reference_video' ? 'material.video' : role === 'prompt' ? 'scalar.text' : 'scalar.number';
    if (!port || port.type !== type || port.bind.kind !== 'widget') return fail('公开视频输入类型或绑定不一致');
    const nodeId = String(port.bind.node_id), field = cloudWorkflowField(binding, port, graph), value = graph[nodeId]!.inputs[field];
    if (Array.isArray(value) || typeof value !== (type === 'scalar.number' ? 'number' : 'string')) fail(`公开视频 ${role} 不是实际可写标量字段`);
    mapped.set(role, { nodeId, field });
  }
  const generators = Object.entries(graph).filter(([, n]) => /ToVideo|Empty.*Latent/.test(n.class_type));
  if (generators.length !== 1 || generators[0]![1].class_type !== (mode === 'reference_video' ? 'MiniMaxH3ReferenceToVideo' : 'MiniMaxH3ImageToVideo')) fail('公开视频只支持一个与输入模式一致的 H3 生成分支');
  const [generatorId, generator] = generators[0]!;
  const length = generator.inputs.length, duration = mapped.get('duration')!;
  const temporal = Array.isArray(length) ? graph[String(length[0])] : undefined;
  const expression = 'max(5, round(a * 24)) + (5 - (max(5, round(a * 24)) % 17)) % 17';
  const durationLink = temporal?.inputs[temporal.class_type === 'ComfyMathExpression' ? 'values.a' : 'a'];
  if (!temporal || !['ComfyMathExpression', 'MathExpression|pysssss'].includes(temporal.class_type) || temporal.inputs.expression !== expression
    || !Array.isArray(durationLink) || durationLink[0] !== duration.nodeId || durationLink[1] !== 0
    || (Array.isArray(length) ? length[1] : undefined) !== (temporal.class_type === 'ComfyMathExpression' ? 1 : 0)) fail('公开视频时长必须由真实秒数端口经已核验的 24fps / 17k+5 公式得到');
  const depends = (nodeId: string, target: string, seen = new Set<string>()): boolean => {
    if (nodeId === target) return true;
    if (seen.has(nodeId) || !graph[nodeId]) return false;
    seen.add(nodeId);
    return Object.values(graph[nodeId]!.inputs).some(value => Array.isArray(value) && typeof value[0] === 'string' && depends(value[0], target, seen));
  };
  const output = binding.io_schema.outputs.find(p => p.port === 'video' && p.type === 'material.video' && p.bind.kind === 'artifact' && !p.advanced);
  if (!output || output.bind.kind !== 'artifact' || !depends(String(output.bind.node_id), generatorId)) return fail('公开视频文件输出不来自登记的 H3 分支');
  const outputId = String(output.bind.node_id);
  const videos = Object.values(graph).filter(node => ['CreateVideo', 'VHS_VideoCombine'].includes(node.class_type));
  if (videos.length !== 1 || (videos[0]!.inputs.fps ?? videos[0]!.inputs.frame_rate) !== 24) fail('公开视频输出必须与生成时长使用同一固定 24fps');
  for (const [role, mapping] of mapped) if (!depends(outputId, mapping.nodeId)) fail(`公开视频 ${role} 输入没有接入最终输出`);
  if (Object.entries(graph).some(([nodeId, node]) => /ImageScale|Resize|Upscale/.test(node.class_type) && depends(nodeId, generatorId))) fail('公开视频不能用生成后的缩放冒充采样尺寸');
  validatePublicGeometry(binding, generatorId);
  if (!('kind' in binding.geometry) || !mapped.has('size') || mapped.has('width') || mapped.has('height')
    || mapped.get('size')!.nodeId !== binding.geometry.size.node_id || mapped.get('size')!.field !== binding.geometry.size.field) fail('公开尺寸角色没有绑定真实尺寸标量');
  const image = mapped.get('source')!;
  if (graph[image.nodeId]?.class_type !== 'LoadImage' || image.field !== 'image') fail('公开图片参考必须绑定 LoadImage 的实际 image 字段');
  if (mode === 'reference_video') {
    const video = mapped.get('reference_video')!;
    const linked = (nodeId: string, value: unknown, slot: number) => Array.isArray(value) && value[0] === nodeId && value[1] === slot;
    if (graph[video.nodeId]?.class_type !== 'VHS_LoadVideo' || video.field !== 'video'
      || !linked(video.nodeId, generator.inputs['ref_videos.ref_video_0'], 0) || !linked(video.nodeId, generator.inputs['ref_audios.ref_audio_0'], 2)) fail('动作路线必须把同一参考视频的画面和原音送入 H3');
    // Prompt-port form: no auto-describe node carries the image to H3 on the way, so the source image must feed H3's own reference-image slot (the hidden-node form reads it inside that node).
    if (promptMode !== 'auto_reference' && !linked(image.nodeId, generator.inputs['ref_images.ref_image_0'], 0)) fail('动作路线（提示词端口）必须把源图片送入 H3 的参考图输入 ref_images.ref_image_0');
  }
  const media = new Set([mapped.get('source')!.nodeId, ...(mapped.has('reference_video') ? [mapped.get('reference_video')!.nodeId] : [])]);
  if (Object.entries(graph).some(([nodeId, node]) => /LoadImage|LoadVideo|LoadAudio/.test(node.class_type) && !media.has(nodeId))) fail('公开云图包含未绑定的历史参考素材');
  const prompt = generator.inputs.prompt;
  if (promptMode === 'auto_reference') {
    if (!Array.isArray(prompt) || graph[String(prompt[0])]?.class_type !== 'RHHiddenNodes' || graph[String(prompt[0])]!.inputs.pwd !== '') return fail('自动参考描述须来自云图原有、无密码的参考描述节点');
    const hidden = String(prompt[0]);
    if (!depends(hidden, mapped.get('source')!.nodeId) || !depends(hidden, mapped.get('reference_video')!.nodeId)) fail('自动参考描述没有读取这次的图片与视频');
  } else if (promptMode === 'captioner') {
    if (!Array.isArray(prompt) || graph[String(prompt[0])]?.class_type !== 'RH_Captioner' || !depends(String(prompt[0]), mapped.get('prompt')!.nodeId)) fail('提示词改写路线必须有可核对的用户文本到 Captioner 再到 H3 的路径');
  } else if (!mapped.has('prompt') || mapped.get('prompt')!.nodeId !== generatorId || mapped.get('prompt')!.field !== 'prompt') fail('直接提示词必须绑定 H3 的实际文本字段');
}
