import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { PlatformError, localImageDefaultSize } from "@acp/contract";
import { compileNativeHighRefs } from "./qwen-edit-native-high-refs.ts";

export const QWEN_EDIT_CAPABILITIES = ["regular_edit", "high_res_local_edit", "outpaint"] as const;
export type QwenEditCapability = typeof QWEN_EDIT_CAPABILITIES[number];
export type QwenEditVariantGraph = Record<string, { class_type: string; inputs: Record<string, unknown> }>;

export interface QwenEditVariantInputs {
  capability: QwenEditCapability;
  /** Already uploaded ComfyUI file names, not local file paths or material IDs. */
  first_frame: string;
  reference_images?: string[];
  high_edit_input_layout?: import("@acp/contract").HighEditInputLayout;
  /** White grayscale pixels select the edit area; absent means base-image alpha mask. */
  mask_image?: string;
  text: string;
  negative_prompt?: string;
  seed?: number;
  width?: number;
  height?: number;
  steps?: number;
  batch_size?: number;
  crop_size?: number;
  /** Optional explicit mask boundary controls; source defaults remain 50/32. */
  mask_expand_pixels?: number;
  mask_blend_pixels?: number;
  /** More surrounding context can preserve full-subject framing during body edits. */
  context_expand_factor?: number;
  outpaint?: { left: number; top: number; right: number; bottom: number; feathering: number };
  models?: { unet: string; clip: string; vae: string };
  lora_stack?: { asset_id: string; strength: number }[];
  /** Explicit installation mapping: a missing asset ID is an error, never a fallback. */
  lora_files?: Record<string, string>;
}

interface VariantManifest {
  output: number; sampler: number; encoder: number; base: number;
  unet: number; clip: number; vae: number; cache: number;
  ref?: number[]; api_file: string; visual_file: string;
  source_node_ids: number[]; api_node_ids: number[];
  defaults: { steps: number; seed: number };
}

export interface QwenEditVariantEffectiveConfig {
  kind: "image-edit";
  model: "qwen-image-2.1";
  capability: QwenEditCapability;
  source_sha256: string;
  api_template_sha256: string;
  source_node_ids: number[];
  output_node_id: string;
  seed: number; steps: number; cfg: number; sampler: "euler"; scheduler: "simple";
  /** Null means determined by input aspect ratio and the source preprocessing budget. */
  width: number | null; height: number | null;
  custom_size: boolean;
  batch_size: number;
  crop_size: number | null;
  mask_expand_pixels: number | null;
  mask_blend_pixels: number | null;
  context_expand_factor: number | null;
  mask_source: "base_alpha" | "uploaded_grayscale_red" | null;
  preserves_original_dimensions: boolean;
  /** Outpaint is generative continuation; the source graph does not pixel-lock its interior. */
  pixel_lock: false;
  native_high_refs?: ReturnType<typeof compileNativeHighRefs>;
  reference_image_count: number;
  reference_resolution: number;
  outpaint: QwenEditVariantInputs["outpaint"] | null;
  models: { unet: string; clip: string; vae: string };
  lora_asset_ids: string[];
  lora_stack: { asset_id: string; strength: number }[];
}

const resources = new URL("../resources/qwen21/", import.meta.url);
const manifest = JSON.parse(readFileSync(new URL("manifest.json", resources), "utf8")) as {
  variants: Record<QwenEditCapability, VariantManifest>;
};
const templates = Object.fromEntries(QWEN_EDIT_CAPABILITIES.map((capability) => {
  const text = readFileSync(new URL(manifest.variants[capability].api_file, resources), "utf8");
  return [capability, { graph: JSON.parse(text) as QwenEditVariantGraph, sha256: createHash("sha256").update(text).digest("hex") }];
})) as Record<QwenEditCapability, { graph: QwenEditVariantGraph; sha256: string }>;

function invalid(message: string): never {
  throw new PlatformError("VALIDATION_FAILED", message, "请检查图像编辑输入与已配置的模型、LoRA 文件映射。", 400);
}
function integer(name: string, value: number, min: number, max: number, multiple = 1): number {
  if (!Number.isSafeInteger(value) || value < min || value > max || value % multiple !== 0) {
    invalid(`${name} 必须是 ${min} 到 ${max} 的整数，且为 ${multiple} 的倍数。`);
  }
  return value;
}
function uploadedName(name: string, value: string): string {
  if (typeof value !== "string" || !value.trim()) invalid(`${name} 需要已上传的 ComfyUI 图像文件名。`);
  return value.trim();
}

/**
 * Source-derived /prompt compiler, independent of the generic workflow runner.
 * Packaged graphs retain original node IDs. UI seeds, inactive LoRAs, constant
 * math and the default false color switches were folded when extracting them.
 * All active crop/mask/stitch and pad/paint/scale chains remain executable.
 */
export function buildQwenEditVariantGraph(inputs: QwenEditVariantInputs): {
  graph: QwenEditVariantGraph; effective_config: QwenEditVariantEffectiveConfig;
} {
  if (!QWEN_EDIT_CAPABILITIES.includes(inputs.capability)) invalid(`未知图像编辑功能：${inputs.capability}。`);
  const capability = inputs.capability;
  if (inputs.high_edit_input_layout && capability !== "high_res_local_edit") invalid("原生高分布局仅适用于高分局部编辑。");
  const ids = manifest.variants[capability];
  const graph = structuredClone(templates[capability].graph);
  const nodeInputs = (id: number | string): Record<string, unknown> => graph[String(id)]!.inputs;
  nodeInputs(ids.base).image = uploadedName("first_frame", inputs.first_frame);
  if (typeof inputs.text !== "string" || !inputs.text.trim()) invalid("图像编辑需要非空 text 指令。");
  nodeInputs(ids.encoder).prompt = inputs.text.trim();
  if (inputs.negative_prompt !== undefined) {
    if (typeof inputs.negative_prompt !== "string") invalid("negative_prompt 必须是字符串。");
    nodeInputs(ids.encoder).negative_prompt = inputs.negative_prompt;
  }
  const seed = integer("seed", inputs.seed ?? 0, 0, Number.MAX_SAFE_INTEGER);
  const steps = integer("steps", inputs.steps ?? ids.defaults.steps, 1, 1000);
  const batchSize = integer("batch_size", inputs.batch_size ?? 1, 1, 16);
  if (capability === "high_res_local_edit" && batchSize !== 1) invalid("高分局部编辑的裁切回贴每次只支持 batch_size=1。");
  nodeInputs(ids.sampler).seed = seed;
  nodeInputs(ids.sampler).steps = steps;
  nodeInputs(ids.output).filename_prefix = `acp_qwen_${capability}`;

  const explicitSize = inputs.width !== undefined || inputs.height !== undefined;
  const customSize = explicitSize || capability === "regular_edit";
  let width: number | null = null;
  let height: number | null = null;
  if (customSize) {
    if (explicitSize && (inputs.width === undefined || inputs.height === undefined)) invalid("width 与 height 必须同时提供。");
    const defaults = localImageDefaultSize();
    width = integer("width", inputs.width ?? defaults[0], 32, 16384, 32);
    height = integer("height", inputs.height ?? defaults[1], 32, 16384, 32);
    if (capability === "high_res_local_edit") invalid("高分局部编辑保留原图尺寸；请用 crop_size 设置局部处理边长。");
    if (capability === "regular_edit") {
      nodeInputs(482).switch = true;
      Object.assign(nodeInputs(479), { width, height, batch_size: batchSize });
      delete graph["13"];
    } else {
      graph["10001"] = { class_type: "ImageScale", inputs: { image: ["849", 0], upscale_method: "lanczos", width, height, crop: "disabled" } };
      nodeInputs(799)["images.image_1"] = ["10001", 0];
    }
  }

  if (inputs.mask_image !== undefined && capability !== "high_res_local_edit") invalid("mask_image 仅适用于高分局部编辑。");
  if (inputs.crop_size !== undefined && capability !== "high_res_local_edit") invalid("crop_size 仅适用于高分局部编辑。");
  if ((inputs.mask_expand_pixels !== undefined || inputs.mask_blend_pixels !== undefined) && capability !== "high_res_local_edit") invalid("遮罩扩展与融合像素仅适用于高分局部编辑。");
  if (inputs.context_expand_factor !== undefined && capability !== "high_res_local_edit") invalid("上下文扩展仅适用于高分局部编辑。");
  if (inputs.outpaint !== undefined && capability !== "outpaint") invalid("outpaint 边距仅适用于扩图。");
  let cropSize: number | null = null;
  let maskExpand: number | null = null;
  let maskBlend: number | null = null;
  let contextExpand: number | null = null;
  let maskSource: QwenEditVariantEffectiveConfig["mask_source"] = null;
  if (capability === "high_res_local_edit") {
    cropSize = integer("crop_size", inputs.crop_size ?? (inputs.high_edit_input_layout ? 1024 : 768), 32, 16384, 32);
    nodeInputs(720).output_target_width = cropSize;
    nodeInputs(720).output_target_height = cropSize;
    maskExpand = integer("mask_expand_pixels", inputs.mask_expand_pixels ?? (inputs.high_edit_input_layout ? 0 : nodeInputs(720).mask_expand_pixels as number), 0, 16384);
    maskBlend = integer("mask_blend_pixels", inputs.mask_blend_pixels ?? (inputs.high_edit_input_layout ? 0 : nodeInputs(720).mask_blend_pixels as number), 0, 256);
    nodeInputs(720).mask_expand_pixels = maskExpand;
    nodeInputs(720).mask_blend_pixels = maskBlend;
    contextExpand = inputs.context_expand_factor ?? (inputs.high_edit_input_layout ? 4 : nodeInputs(720).context_from_mask_extend_factor as number);
    if (!Number.isFinite(contextExpand) || contextExpand < 1 || contextExpand > 8) invalid("context_expand_factor 必须是 1 到 8 的有限数。");
    nodeInputs(720).context_from_mask_extend_factor = contextExpand;
    maskSource = "base_alpha";
    if (inputs.mask_image !== undefined) {
      graph["10002"] = { class_type: "LoadImage", inputs: { image: uploadedName("mask_image", inputs.mask_image) } };
      // LoadImage.MASK reads alpha, which is empty for ordinary grayscale mask PNGs.
      graph["10003"] = { class_type: "ImageToMask", inputs: { image: ["10002", 0], channel: "red" } };
      nodeInputs(720).mask = ["10003", 0];
      maskSource = "uploaded_grayscale_red";
    }
  }

  let padding: QwenEditVariantInputs["outpaint"] | null = null;
  if (capability === "outpaint") {
    const pad = nodeInputs(847);
    if (inputs.outpaint) {
      for (const name of ["left", "top", "right", "bottom", "feathering"] as const) {
        pad[name] = integer(`outpaint.${name}`, inputs.outpaint[name], 0, 16384);
      }
    }
    padding = { left: pad.left as number, top: pad.top as number, right: pad.right as number, bottom: pad.bottom as number, feathering: pad.feathering as number };
  }

  const references = inputs.reference_images ?? [];
  if (!Array.isArray(references) || references.length > 15) invalid("reference_images 最多支持 15 张参考图。");
  // Comfy v3 expands COMFY_AUTOGROW into dotted top-level API input keys.
  // execution.get_input_data resolves these links before build_nested_inputs
  // constructs execute(images={image_1: tensor, ...}). An API dictionary of
  // unresolved links is ignored by that expansion and silently drops the refs.
  const encoder = nodeInputs(ids.encoder);
  references.forEach((file, index) => {
    const loadId = index === 0 && ids.ref ? String(ids.ref[0]) : String(11000 + index * 2);
    const scaleId = index === 0 && ids.ref ? String(ids.ref[1]) : String(11001 + index * 2);
    graph[loadId] = { class_type: "LoadImage", inputs: { image: uploadedName(`reference_images[${index}]`, file) } };
    graph[scaleId] = { class_type: "ImageScaleToTotalPixels", inputs: { image: [loadId, 0], upscale_method: "lanczos", megapixels: 0.8, resolution_steps: 32 } };
    encoder[`images.image_${index + 2}`] = [scaleId, 0];
  });

  if (batchSize > 1 && !(capability === "regular_edit" && customSize)) {
    graph["10004"] = { class_type: "RepeatLatentBatch", inputs: { samples: nodeInputs(ids.sampler).latent_image, amount: batchSize } };
    nodeInputs(ids.sampler).latent_image = ["10004", 0];
  }

  const models = inputs.models ?? {
    unet: "qwen_image_2.1_bf16.safetensors",
    clip: nodeInputs(ids.clip).clip_name as string,
    vae: nodeInputs(ids.vae).vae_name as string,
  };
  const resolvedModels = { unet: uploadedName("models.unet", models.unet), clip: uploadedName("models.clip", models.clip), vae: uploadedName("models.vae", models.vae) };
  nodeInputs(ids.unet).unet_name = resolvedModels.unet;
  nodeInputs(ids.clip).clip_name = resolvedModels.clip;
  nodeInputs(ids.vae).vae_name = resolvedModels.vae;
  const loraStack = inputs.lora_stack ?? [];
  if (!Array.isArray(loraStack) || loraStack.length > 32) invalid("lora_stack 最多支持 32 个 LoRA。");
  let modelLink: [string, number] = [String(ids.unet), 0];
  loraStack.forEach((lora, index) => {
    const asset = lora?.asset_id;
    if (typeof asset !== "string" || !asset.trim()) invalid("LoRA 必须指定 asset_id。");
    if (!Number.isFinite(lora.strength) || Math.abs(lora.strength) > 20) invalid(`LoRA ${asset} strength 必须是 -20 到 20 的有限数。`);
    const file = inputs.lora_files && Object.hasOwn(inputs.lora_files, asset) ? inputs.lora_files[asset] : undefined;
    if (typeof file !== "string" || !file.trim()) invalid(`LoRA asset_id ${asset} 尚未配置明确的文件映射。`);
    const id = String(12000 + index);
    graph[id] = { class_type: "LoraLoaderModelOnly", inputs: { model: modelLink, lora_name: file.trim(), strength_model: lora.strength } };
    modelLink = [id, 0];
  });
  nodeInputs(ids.cache).model = modelLink;

  const nativeHigh = inputs.high_edit_input_layout ? compileNativeHighRefs(graph, inputs.high_edit_input_layout, references) : undefined;
  return {
    graph,
    effective_config: {
      kind: "image-edit", model: "qwen-image-2.1", capability,
      source_sha256: templates[capability].sha256, api_template_sha256: templates[capability].sha256,
      source_node_ids: [...ids.source_node_ids], output_node_id: nativeHigh?.output_node_id ?? String(ids.output),
      ...(nativeHigh ? { native_high_refs: nativeHigh } : {}),
      seed, steps, cfg: 1, sampler: "euler", scheduler: "simple", width, height,
      custom_size: customSize, batch_size: batchSize, crop_size: cropSize, mask_expand_pixels: maskExpand, mask_blend_pixels: maskBlend, context_expand_factor: contextExpand, mask_source: maskSource,
      preserves_original_dimensions: capability === "high_res_local_edit", pixel_lock: false,
      reference_image_count: references.length, reference_resolution: nodeInputs(ids.encoder).resolution as number,
      outpaint: padding, models: resolvedModels, lora_asset_ids: loraStack.map((entry) => entry.asset_id),
      lora_stack: loraStack.map((entry) => ({ asset_id: entry.asset_id, strength: entry.strength })),
    },
  };
}
