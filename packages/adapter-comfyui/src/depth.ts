import { PlatformError } from '@acp/contract';

type Prompt = Record<string, { class_type: string; inputs: Record<string, unknown> }>;
export function validateDepthExecution(doc: Record<string, unknown>, prompt: Prompt): void {
  const builtin = (doc.extra as { acp?: { builtin_workflow_id?: string } } | undefined)?.acp?.builtin_workflow_id;
  if (!['da3_image_depth', 'vda_video_depth'].includes(builtin ?? '')) return;
  const fail = (message: string): never => { throw new PlatformError('GRAPH_CONFLICT', message, '恢复已选深度模型、时序路线与固定工作流修订。', 409); };
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  const node = (id: string, type: string) => {
    if (prompt[id]?.class_type !== type) fail(`深度工作流算子 ${id} 必须为 ${type}`);
    return prompt[id]!.inputs;
  };
  if (builtin === 'da3_image_depth') {
    const load = node('2', 'LoadDA3Model'), infer = node('3', 'DA3Inference'), render = node('4', 'DA3Render');
    node('1', 'LoadImage'); const save = node('5', 'SaveImage');
    if (String(load.model_name).replaceAll('\\', '/') !== 'geometry_estimation/depth_anything_3_mono_large.safetensors') fail('图片深度必须使用已选 DA3 Mono Large 权重');
    if (infer.mode !== 'mono' || infer.resize_method !== 'upper_bound_resize' || !same(infer.da3_model, ['2', 0]) || !same(infer.image, ['1', 0])) fail('图片深度推理输入或模式不匹配');
    if (!Number.isInteger(infer.resolution) || Number(infer.resolution) < 140 || Number(infer.resolution) > 2520 || Number(infer.resolution) % 14) fail('DA3 分辨率须为 140–2520 范围内的 14 倍数');
    if (!same(render.da3_geometry, ['3', 0]) || render.output !== 'depth' || render['output.normalization'] !== 'v2_style' || !same(save.images, ['4', 0])) fail('图片深度输出必须为固定灰度渲染链路');
  } else {
    node('1', 'LoadVideo'); const frames = node('2', 'GetVideoComponents'), load = node('3', 'LoadVideoDepthAnythingModel');
    const infer = node('4', 'VideoDepthAnythingProcess'), encode = node('5', 'CreateVideo'), save = node('6', 'SaveVideo');
    if (load.model !== 'video_depth_anything_vits.pth') fail('视频深度必须使用可商用的 VDA Small 相对深度权重');
    if (!same(frames.video, ['1', 0]) || !same(infer.vda_model, ['3', 0]) || !same(infer.images, ['2', 0]) || infer.colormap !== 'gray') fail('视频必须使用 VDA 离线整片灰度路线');
    if (!Number.isInteger(infer.input_size) || Number(infer.input_size) < 140 || Number(infer.input_size) > 1036 || Number(infer.input_size) % 14) fail('VDA 推理分辨率须为 140–1036 范围内的 14 倍数');
    if (!Number.isInteger(infer.max_res) || Number(infer.max_res) < 140 || Number(infer.max_res) > 4096) fail('VDA 输出长边上限须为 140–4096 整数');
    if (!same(encode.images, ['4', 0]) || !same(encode.fps, ['2', 2]) || encode.audio !== undefined) fail('深度视频必须保留源帧率并输出无音轨画面');
    if (!same(save.video, ['5', 0]) || save.format !== 'mp4' || save['format.codec'] !== 'h264') fail('深度视频输出必须连接到实际 MP4 保存节点');
  }
}
