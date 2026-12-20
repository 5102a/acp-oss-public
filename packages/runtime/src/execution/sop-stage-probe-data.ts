import type { SopStageId } from '@acp/adapter-comfyui';

/**
 * The cheapest valid qualification run of each drama-SOP stage graph (docs/portable-workflows-inline-capabilities.md section 4). Qualification only needs one real, successful
 * run of the graph on the site, so every value is the smallest one the graph accepts: output size, steps, sampled frames, number of reference images. The numbers are not a
 * recommendation for real work. What the graph itself fixes (a literal no named port can change) is listed as `fixed_in_graph`. The paid quote is what decides the price.
 */
export interface SopStageProbe {
  /** Values for the node's `instance_overrides`: every scalar port the graph has, text and numbers. */
  overrides: Record<string, unknown>;
  /** One line per media port: what to upload for it. */
  media: Record<string, string>;
  /** Shown in the capability catalog next to the command. */
  parameters: Record<string, unknown>;
}

const FRAMES = 22; // the shortest native H3 length (17k + 5)
const png = (size: string) => `${size} 的 PNG 图片（测试项目里的真实素材）`;
const refs = (size: string, ports: string[]) => Object.fromEntries(ports.map(port => [port, png(size)]));
const speech = '一段 2 到 3 秒的真实人声音频（WAV 或 FLAC；可从测试项目的音色素材截取）';
const H3_PROBE = { prompt: 'A young woman looks into the camera and says one short line.', width: 384, height: 672, length: FRAMES, delivery_frames: FRAMES, delivery_duration_seconds: FRAMES / 24, fps: 24, seed: 1 };
const H3_PARAMETERS = { sampling_length_frames: FRAMES, delivery_frames: FRAMES, width: 384, height: 672, fps: 24, steps_in_graph: 20, note: '尺寸取 32 的倍数中较小的一档（约 0.26MP）；参考图和首帧用同尺寸的小图；参考音频是说话人参照，不是成片音轨' };
const QWEN_STYLE = 'Flat illustration, soft even light, muted colors.';
const QWEN_EDIT = { baseline_style: QWEN_STYLE, action: 'The woman lowers her raised hand to her side.', seed: 1, steps: 4, reference_resolution: 512 };

export const SOP_STAGE_PROBES: Record<SopStageId, SopStageProbe> = {
  'sop-a1-t2i': {
    overrides: { baseline_style: QWEN_STYLE, asset_scope: 'A single red apple on a plain wooden table.', width: 512, height: 512, seed: 1, steps: 4 },
    media: {},
    parameters: { width: 512, height: 512, steps: 4, reference_images: 0, outputs: 1, note: '文生图，没有素材输入' },
  },
  'sop-a1-krea2-t2i': {
    overrides: { baseline_style: QWEN_STYLE, asset_scope: 'A single red apple on a plain wooden table.', width: 512, height: 512, seed: 1 },
    media: {},
    parameters: { width: 512, height: 512, reference_images: 0, outputs: 1, fixed_in_graph: '8 步、cfg 1（Krea 2 Turbo 的蒸馏档，图里写死，没有端口）', note: '文生图，没有素材输入；真实 A1 用 1080x1920' },
  },
  'sop-a1-voice': {
    overrides: { voice_direction: 'Calm, warm and unhurried.', dialogue: '你好。', role_prefix: 'A single young adult woman speaks Mandarin in a calm voice. One speaker only, no music.', seed: 1, length: FRAMES, delivery_frames: FRAMES, delivery_duration_seconds: FRAMES / 24 },
    media: {},
    parameters: { sampling_length_frames: FRAMES, delivery_frames: FRAMES, delivery_seconds: FRAMES / 24, fixed_in_graph: '视频尺寸 576x1024、20 步（图里写死，没有端口）', note: '只取音频输出，没有素材输入' },
  },
  'sop-s1-five-ref': {
    overrides: { baseline_style: QWEN_STYLE, action: 'A woman stands at a wooden gate in the snow.', camera: 'Static medium shot.', width: 512, height: 512, seed: 1, steps: 4 },
    media: refs('512x512', ['character_a', 'character_b', 'scene', 'redwaxletter', 'wantedposter']),
    parameters: { width: 512, height: 512, steps: 4, reference_images: 5, fixed_in_graph: '参考图在编码器里按 resolution 1024 缩放（图里写死）' },
  },
  'sop-s1-targeted-edit': {
    overrides: { ...QWEN_EDIT, width: 512, height: 512 },
    media: { repair_base: `${png('512x512')}，被编辑的底图`, ...refs('512x512', ['character_a', 'character_b', 'scene', 'redwaxletter', 'wantedposter']) },
    parameters: { steps: 4, reference_resolution: 512, reference_images: 6, base_size: '512x512（输出尺寸取底图尺寸，width/height 端口只填同值）' },
  },
  'sop-s1-masked-edit': {
    overrides: { ...QWEN_EDIT, width: 576, height: 1024, mask1_x: 64, mask1_y: 64, mask1_width: 96, mask1_height: 96, mask2_x: 320, mask2_y: 640, mask2_width: 96, mask2_height: 96 },
    media: { repair_base: `${png('576x1024')}，被编辑的底图（遮罩画布 576x1024 写死在图里，底图必须同尺寸）`, ...refs('512x512', ['character_a', 'character_b', 'scene', 'redwaxletter', 'wantedposter']) },
    parameters: { steps: 4, reference_resolution: 512, reference_images: 6, base_size: '576x1024（图里的遮罩画布固定）', masks: '两块 96x96，落在画布内' },
  },
  'sop-s1-three-ref': {
    overrides: { prompt: 'Both characters stand together in the scene.', aspect_ratio: '1:1 (Square)', megapixels: 0.25, seed: 1 },
    media: refs('512x512', ['character_a', 'character_b', 'scene']),
    parameters: { aspect_ratio: '1:1 (Square)', megapixels: 0.25, reference_images: 3, fixed_in_graph: '步数 25（图里写死，没有端口）' },
  },
  'sop-s1-four-ref': {
    overrides: { prompt: 'Three distinct adult characters stand together in the scene.', aspect_ratio: '1:1 (Square)', megapixels: 0.25, seed: 1 },
    media: refs('512x512', ['character_a', 'character_b', 'character_c', 'scene']),
    parameters: { reference_images: 4, steps: 25, megapixels: 0.25, note: 'Three character references and one scene; qualify independently before production.' },
  },
  'sop-v1-h3-3pic-2audio': {
    overrides: H3_PROBE,
    media: { first_frame: png('384x672'), ...refs('384x672', ['picture_1', 'picture_2', 'picture_3']), audio_1: speech, audio_2: speech },
    parameters: { ...H3_PARAMETERS, picture_references: 3, audio_references: 2 },
  },
  'sop-v1-h3-4pic-2audio': {
    overrides: H3_PROBE,
    media: { first_frame: png('384x672'), ...refs('384x672', ['picture_1', 'picture_2', 'picture_3', 'picture_4']), audio_1: speech, audio_2: speech },
    parameters: { ...H3_PARAMETERS, picture_references: 4, audio_references: 2 },
  },
  'sop-v1-h3-4pic-1audio': {
    overrides: H3_PROBE,
    media: { first_frame: png('384x672'), ...refs('384x672', ['picture_1', 'picture_2', 'picture_3', 'picture_4']), audio_1: speech },
    parameters: { ...H3_PARAMETERS, picture_references: 4, audio_references: 1 },
  },
};

export const SOP_STAGE_PROBE_PARAMETERS: Record<SopStageId, Record<string, unknown>> = Object.fromEntries(
  (Object.entries(SOP_STAGE_PROBES) as Array<[SopStageId, SopStageProbe]>).map(([id, probe]) => [id, probe.parameters])) as Record<SopStageId, Record<string, unknown>>;
