import { PlatformError } from '@acp/contract';
import type { VolatileField } from './video-final-stage.ts';

type Field = VolatileField & { class_type: string };
type Graph = Record<string, { class_type: string; inputs: Record<string, unknown> }>;
type Size = { width: number; height: number };
type Binding = {
  geometry: { width: Field; height: Field; stride: number } | { kind: 'resolution_selector' | 'aspect_scale'; size: Field; stride: number };
  saved_api_graph: Graph; width_port?: string; height_port?: string; size_port?: string;
};
const RATIOS: Record<string, readonly [number, number]> = {
  '1:1 (Square)': [1, 1], '2:3 (Portrait Photo)': [2, 3], '3:2 (Photo)': [3, 2], '3:4 (Portrait Standard)': [3, 4],
  '4:3 (Standard)': [4, 3], '9:16 (Portrait Widescreen)': [9, 16], '16:9 (Widescreen)': [16, 9], '21:9 (Ultrawide)': [21, 9],
};
const fail = (message: string): never => { throw new PlatformError('GRAPH_CONFLICT', message, '核对公开图的真实尺寸算子和输入；尺寸不可达时换已登记路线，不改写连线或成片计划。', 409); };
const positive = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n > 0;
const same = (a: Size, b: Size) => a.width === b.width && a.height === b.height;
// ComfyUI ResolutionSelector uses Python round, whose exact half cases round to even.
const pythonRound = (n: number) => { const floor = Math.floor(n); return n - floor === .5 ? floor + floor % 2 : Math.round(n); };

function inputs(graph: Graph, field: Field): Record<string, unknown> {
  const node = graph[field.node_id];
  if (!node || node.class_type !== field.class_type || !Object.hasOwn(node.inputs, field.field)) return fail('公开视频尺寸算子、字段或类型已变化');
  return node.inputs;
}
function referenceSize(reference: Size): void {
  if (!positive(reference.width) || !positive(reference.height)) fail('公开视频缺少真实来源尺寸');
}
function dimensions(size: Size, stride: number): Size {
  if (!positive(stride) || stride > 128 || !positive(size.width) || !positive(size.height)
    || size.width > 4096 || size.height > 4096 || size.width % stride || size.height % stride) fail('公开视频尺寸不是有效的 stride 对齐值');
  return size;
}
function publicInputs(binding: Binding, graph: Graph, reference?: Size) {
  const geometry = binding.geometry;
  if (!('kind' in geometry)) return fail('公开视频尺寸模型未登记');
  const node = inputs(graph, geometry.size), stride = geometry.stride;
  if (geometry.kind === 'resolution_selector') {
    const ratio = typeof node.aspect_ratio === 'string' ? RATIOS[node.aspect_ratio] : undefined;
    if (geometry.size.class_type !== 'ResolutionSelector' || geometry.size.field !== 'megapixels' || !ratio
      || !positive(stride) || stride < 8 || stride > 128 || stride % 4 || node.multiple !== stride
      || typeof node.megapixels !== 'number' || !Number.isFinite(node.megapixels) || node.megapixels < .1 || node.megapixels > 16)
      return fail('ResolutionSelector 必须使用登记的画幅、megapixels 和 multiple');
    if (reference && Math.abs((ratio[0] / ratio[1]) / (reference.width / reference.height) - 1) > .02 + 1e-12) fail('ResolutionSelector 固定画幅与真实来源相差超过 2%');
    return { node, ratio };
  }
  if (geometry.size.class_type !== 'LayerUtility: ImageScaleByAspectRatio V2' || geometry.size.field !== 'scale_to_length'
    || node.aspect_ratio !== 'original' || node.scale_to_side !== 'shortest' || node.fit !== 'letterbox'
    || ![8, 16, 32, 64, 128].includes(stride) || node.round_to_multiple !== String(stride)
    || !positive(node.scale_to_length) || node.scale_to_length < 4 || node.scale_to_length > 1e8)
    return fail('首帧缩放必须保持 original / shortest / letterbox 和登记的对齐倍数');
  return { node, ratio: null };
}

/** Replays ComfyUI 3dd559d8 nodes_resolution.py and LayerStyle 5ba93909 image_scale_by_aspect_ratio_v2.py. */
export function videoEffectiveDimensions(binding: Binding, graph: Graph, reference: Size): Size {
  referenceSize(reference);
  const geometry = binding.geometry;
  if (!('kind' in geometry)) {
    const width = inputs(graph, geometry.width)[geometry.width.field], height = inputs(graph, geometry.height)[geometry.height.field];
    if (!positive(width) || !positive(height)) return fail('视频尺寸必须来自真实数值字段，不能是连线或字符串');
    return dimensions({ width, height }, geometry.stride);
  }
  const { node, ratio } = publicInputs(binding, graph, reference), stride = geometry.stride;
  if (geometry.kind === 'resolution_selector') {
    const [rw, rh] = ratio!, scale = Math.sqrt(Number(node.megapixels) * 1024 * 1024 / (rw * rh));
    return dimensions({ width: pythonRound(rw * scale / stride) * stride, height: pythonRound(rh * scale / stride) * stride }, stride);
  }
  const r = reference.width / reference.height, length = Number(node.scale_to_length);
  const width = r > 1 ? Math.trunc(length * r) : length, height = r > 1 ? length : Math.trunc(length / r);
  return dimensions({ width: Math.ceil(width / stride) * stride, height: Math.ceil(height / stride) * stride }, stride);
}

/** Finds a real scalar widget value that produces the existing stage plan exactly. */
export function videoGeometryOverrides(binding: Binding, reference: Size, target: Size): Record<string, number> {
  referenceSize(reference); dimensions(target, binding.geometry.stride);
  const geometry = binding.geometry;
  if (!('kind' in geometry)) {
    if (!binding.width_port || !binding.height_port || binding.width_port === binding.height_port) return fail('视频数值尺寸端口不完整或重复');
    return { [binding.width_port]: target.width, [binding.height_port]: target.height };
  }
  if (!binding.size_port) fail('公开视频缺少真实尺寸标量端口');
  const { ratio } = publicInputs(binding, binding.saved_api_graph, reference), candidates: number[] = [];
  if (geometry.kind === 'resolution_selector') {
    const [rw, rh] = ratio!, stride = geometry.stride;
    const low = Math.max((target.width - stride / 2) / rw, (target.height - stride / 2) / rh, Math.sqrt(.1 * 1024 * 1024 / (rw * rh)));
    const high = Math.min((target.width + stride / 2) / rw, (target.height + stride / 2) / rh, Math.sqrt(16 * 1024 * 1024 / (rw * rh)));
    if (low <= high) for (const scale of [(low + high) / 2, low, high]) candidates.push(scale * scale * rw * rh / (1024 * 1024));
  } else {
    const short = Math.min(target.width, target.height);
    for (let length = Math.max(4, short - geometry.stride + 1); length <= short; length++) candidates.push(length);
  }
  const graph = structuredClone(binding.saved_api_graph);
  for (const value of candidates) {
    graph[geometry.size.node_id]!.inputs[geometry.size.field] = value;
    if (same(videoEffectiveDimensions(binding, graph, reference), target)) return { [binding.size_port!]: value };
  }
  return fail('公开图的真实尺寸标量不能精确产生已冻结的阶段尺寸');
}

export function videoGeometryFields(binding: Binding): VolatileField[] {
  const geometry = binding.geometry, fields = 'kind' in geometry ? [geometry.size] : [geometry.width, geometry.height];
  return fields.map(({ node_id, field }) => ({ node_id, field }));
}

/** Validates the actual generator links, not a synthetic width/height widget on a linked field. */
export function validatePublicGeometry(binding: Binding, generatorId: string): void {
  const geometry = binding.geometry, graph = binding.saved_api_graph, generator = graph[generatorId];
  if (!('kind' in geometry)) return fail('公开图必须登记真实尺寸模型');
  publicInputs(binding, graph);
  if (!generator) return fail('公开图缺少登记的生成节点');
  const linked = (value: unknown, index: number) => Array.isArray(value) && value.length === 2 && value[0] === geometry.size.node_id && value[1] === index;
  const selector = geometry.kind === 'resolution_selector';
  if (selector ? !['MiniMaxH3ImageToVideo', 'MiniMaxH3ReferenceToVideo'].includes(generator.class_type) : generator.class_type !== 'MiniMaxH3ImageToVideo')
    fail('公开图的尺寸模型没有绑定到支持的真实 H3 生成节点');
  if (!linked(generator.inputs.width, selector ? 0 : 3) || !linked(generator.inputs.height, selector ? 1 : 4)
    || !selector && !linked(generator.inputs.first_frame, 0)) fail('真实生成尺寸或首帧没有使用登记尺寸节点的输出');
}
