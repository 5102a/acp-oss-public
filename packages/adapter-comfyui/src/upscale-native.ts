import { PlatformError } from "@acp/contract";
import type { AtomicComfyGraph } from "./h3-singing.ts";
import { nativeUpscaleMemoryPolicy } from './upscale-native-memory-policy.ts';

export interface NativeUpscaleInputs {
  algorithm: "rtx" | "vosr2";
  media_type: "image" | "video";
  media: string;
  source_width: number;
  source_height: number;
  short_edge?: number;
  long_edge?: number;
  width?: number;
  height?: number;
  quality?: "LOW" | "MEDIUM" | "HIGH" | "ULTRA";
  seed?: number;
  color_alignment?: "wavelet" | "adain" | "none";
  tile_size?: number;
  tile_overlap?: number;
  vae_tile_size?: number;
  vae_tile_overlap?: number;
  filename_prefix?: string;
  profile_id?: string;
}
function fail(message: string): never {
  throw new PlatformError("VALIDATION_FAILED", message, "核对源素材尺寸和所选纯超分参数。", 422);
}
function positive(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) fail(`${name} 必须为正整数`);
  return value;
}
function gcd(a: number, b: number): number { return b === 0 ? a : gcd(b, a % b); }

/** A single super-resolution pass. Model and backend dialect do not add a category. */
export function buildNativeUpscaleGraph(input: NativeUpscaleInputs) {
  const memoryPolicy = nativeUpscaleMemoryPolicy(input);
  if (!["rtx", "vosr2"].includes(input.algorithm) || !["image", "video"].includes(input.media_type)) fail("未知纯超分算法或素材类型");
  if (!input.media?.trim() || /[\r\n\0]/.test(input.media)) fail("media 必须为已上传的真实素材文件名");
  const sw = positive(input.source_width, "source_width"), sh = positive(input.source_height, "source_height");
  const divisor = gcd(sw, sh), rw = sw / divisor, rh = sh / divisor;
  for (const key of ["short_edge", "long_edge", "width", "height"] as const) if (input[key] !== undefined) positive(input[key]!, key);
  const hasEdge = input.short_edge !== undefined || input.long_edge !== undefined;
  if ((input.short_edge !== undefined && input.long_edge !== undefined) || (hasEdge && (input.width !== undefined || input.height !== undefined))) fail("长边、短边和指定宽高不能混用");
  const step = input.media_type === "video" ? 2 : 1;
  let factor: number;
  if (input.width !== undefined || input.height !== undefined) {
    if (input.width !== undefined && input.width % rw || input.height !== undefined && input.height % rh) fail("指定宽高不能保持原始比例的整数像素");
    factor = input.width !== undefined ? input.width / rw : input.height! / rh;
    if (input.height !== undefined && rh * factor !== input.height) fail("指定宽高与原始比例不一致");
  } else if (input.long_edge !== undefined) {
    factor = Math.max(step, Math.floor((input.long_edge * 2 + Math.max(rw, rh) * step) / (2 * Math.max(rw, rh) * step)) * step);
  } else factor = Math.ceil((input.short_edge ?? 1080) / (Math.min(rw, rh) * step)) * step;
  const target: [number, number] = [rw * factor, rh * factor];
  if (input.media_type === "video" && target.some(v => v % 2)) fail("H.264 视频输出宽高必须为偶数");
  if (factor <= divisor) fail("超分目标须大于原始尺寸");
  if (Math.max(...target) > 16384) fail("输出尺寸超过 16384 像素");
  let native: [number, number], multiplier: number | undefined;
  if (input.algorithm === "rtx") {
    const a = 8 / gcd(rw, 8), b = 8 / gcd(rh, 8), align = a * b / gcd(a, b);
    const nativeFactor = Math.ceil(Math.max(factor, Math.ceil(64 / rw), Math.ceil(64 / rh)) / align) * align;
    native = [rw * nativeFactor, rh * nativeFactor];
    if (nativeFactor > 4 * divisor || Math.max(...native) > 8192) fail("RTX 对齐后超过单次 4 倍或 8192 像素上限");
  } else {
    multiplier = Math.ceil(factor / divisor);
    native = [sw * multiplier, sh * multiplier];
    if (Math.max(...native) > 16384) fail("VOSR2 原生输出超过 16384 像素");
  }
  const graph: AtomicComfyGraph = input.media_type === "image"
    ? { "1": { class_type: "LoadImage", inputs: { image: input.media.trim() } } }
    : { "1": { class_type: "LoadVideo", inputs: { file: input.media.trim(), keep_audio: true, trim_time: "0" } }, "2": { class_type: "GetVideoComponents", inputs: { video: ["1", 0] } } };
  const images = input.media_type === "image" ? ["1", 0] : ["2", 0];
  if (input.algorithm === "rtx") {
    const quality = input.quality ?? "HIGH";
    if (!["LOW", "MEDIUM", "HIGH", "ULTRA"].includes(quality)) fail("未知 RTX 质量档位");
    graph["4"] = { class_type: "RTXVideoSuperResolution", inputs: { images, resize_type: "target dimensions", "resize_type.width": native[0], "resize_type.height": native[1], quality } };
  } else {
    const tile = memoryPolicy?.parameters.tile_size ?? input.tile_size ?? 512, vaeTile = memoryPolicy?.parameters.vae_tile_size ?? input.vae_tile_size ?? 1024;
    const overlap = memoryPolicy?.parameters.tile_overlap ?? input.tile_overlap ?? 64, vaeOverlap = memoryPolicy?.parameters.vae_tile_overlap ?? input.vae_tile_overlap ?? 128;
    if (!Number.isSafeInteger(tile) || tile < 0 || tile > 4096 || tile % 64 || !Number.isSafeInteger(vaeTile) || vaeTile < 0 || vaeTile > 8192 || vaeTile % 64) fail("模型分块须为 0–4096、VAE 分块须为 0–8192，均按 64 对齐；0 关闭分块");
    if (!Number.isSafeInteger(overlap) || overlap < 0 || overlap > 512 || overlap % 8 || tile > 0 && overlap >= tile || !Number.isSafeInteger(vaeOverlap) || vaeOverlap < 0 || vaeOverlap > 512 || vaeOverlap % 8 || vaeTile > 0 && vaeOverlap >= vaeTile) fail("分块重叠须为 0–512 的 8 倍整数，启用分块时小于块尺寸");
    const seed = input.seed ?? 677342435127753;
    if (!Number.isSafeInteger(seed) || seed < 0) fail("seed 必须是非负安全整数");
    const alignment = input.color_alignment ?? "wavelet";
    if (!["wavelet", "adain", "none"].includes(alignment)) fail("未知 VOSR2 色彩对齐参数");
    graph["3"] = { class_type: "VOSR2ModelLoader", inputs: { model: "VOSR2", dtype: "default" } };
    graph["4"] = { class_type: "VOSR2Upscale", inputs: { model: ["3", 0], image: images, upscale: multiplier, seed, color_alignment: alignment, tile_size: tile, tile_overlap: overlap, vae_tile_size: vaeTile, vae_tile_overlap: vaeOverlap } };
  }
  let output: [string, number] = ["4", 0];
  if (native[0] !== target[0] || native[1] !== target[1]) {
    graph["5"] = { class_type: "ImageScale", inputs: { image: output, upscale_method: "lanczos", width: target[0], height: target[1], crop: "disabled" } };
    output = ["5", 0];
  }
  const prefix = input.filename_prefix ?? `acp_upscale/${input.algorithm}/${input.media_type}`;
  if (input.media_type === "image") graph["7"] = { class_type: "SaveImage", inputs: { images: output, filename_prefix: prefix } };
  else {
    graph["6"] = { class_type: "CreateVideo", inputs: { images: output, fps: ["2", 2], audio: ["2", 1], bit_depth: 8, color_space: "sRGB", codec: "none" } };
    graph["7"] = { class_type: "SaveVideo", inputs: { video: ["6", 0], filename_prefix: prefix, format: "mp4", "format.codec": "h264", "format.codec.encoding": "re-encode", "format.codec.encoding.crf": 16 } };
  }
  return { graph, output_node: "7", effective_config: { algorithm: input.algorithm, media_type: input.media_type, source_dimensions: [sw, sh], target_dimensions: target, native_dimensions: native, passes: 1, preserve_source_fps: input.media_type === "video", preserve_source_audio: input.media_type === "video", backend_dialect: "native", ...(memoryPolicy ? { memory_profile: memoryPolicy.evidence } : {}) } };
}
