import { PlatformError, localImageDefaultSize } from "@acp/contract";

/**
 * ---------------------------------------------------------------------------
 * Qwen-Image-2.1 image-edit classic-API graph compilation.
 *
 * Mirrors the proven packaged subgraph from
 * resources/qwen_image_2_1_image_edit.json (the "Image Edit (Qwen Image 2.1)"
 * subgraph), flattened to the /prompt API shape (node_id -> {class_type,inputs}).
 *
 * Chain (node ids are local to this builder):
 *   10 LoadImage              first frame (= image_1 edit target)
 *   20 UNETLoader             qwen_image_2.1_bf16
 *   21 CLIPLoader            qwen3vl_8b_int8_convrot (type "qwen_image")
 *   22 VAELoader              qwen_image_2.1_vae_bf16
 *   23 QwenImage21Cache       prefix cache (auto/default)
 *   24 TextEncodeQwenImage21  text + image_1 -> positive/negative/latent
 *   25 ComfySwitchNode        picks image_1 latent (custom_size off) or empty latent
 *   26 EmptyLatentImage       only used when custom_size is ON
 *   27 KSampler               euler/simple, cfg 1 (Qwen official path)
 *   28 VAEDecode
 *   29 SaveImage
 *
 * LoRA file names live in an INTERNAL mapping table and NEVER cross the
 * public surface; an unknown asset_id is a hard VALIDATION_FAILED.
 * ---------------------------------------------------------------------------
 */

const QWEN_UNET = "qwen_image_2.1_bf16.safetensors";
const QWEN_CLIP = "qwen3vl_8b_int8_convrot.safetensors";
const QWEN_VAE = "qwen_image_2.1_vae_bf16.safetensors";

const QWEN_DEFAULT_STEPS = 25;
const QWEN_DEFAULT_CFG = 1.0;
const QWEN_DEFAULT_RESOLUTION = 1024;
const [QWEN_DEFAULT_WIDTH, QWEN_DEFAULT_HEIGHT] = localImageDefaultSize();

/** Internal semantic asset_id -> ComfyUI LoRA file name. NOT public. */
const QWEN_LORA_FILES: Record<string, string> = {};

export interface QwenEditEffectiveConfig {
  kind: "image-edit";
  model: "qwen-image-2.1";
  seed: number;
  width: number;
  height: number;
  steps: number;
  cfg: number;
  sampler: "euler";
  scheduler: "simple";
  reference_resolution: number;
  custom_size: boolean;
  lora_asset_ids: string[];
}

export interface QwenEditCompileResult {
  graph: Record<string, { class_type: string; inputs: Record<string, unknown> }>;
  effective_config: QwenEditEffectiveConfig;
}

export interface QwenEditInputs {
  /** ComfyUI LoadImage image name (already uploaded), = image_1 edit target. */
  first_frame: string;
  reference_images?: string[];
  /** Edit instruction; may reference <image1>. */
  text?: string;
  negative_prompt?: string;
  seed?: number;
  /** When both are supplied, custom_size turns ON and the canvas uses them. */
  width?: number;
  height?: number;
  /** Reference-image pixel budget (multiple of 32). */
  resolution?: number;
  lora_stack?: { asset_id: string; strength: number }[];
  lora_files?: Record<string, string>;
}




/**
 * Pure function: build the Qwen-Image-2.1 edit API graph from semantic inputs.
 * Throws PlatformError(VALIDATION_FAILED) on unknown lora asset_id / bad dims.
 */
export function buildQwenEditGraph(inputs: QwenEditInputs): QwenEditCompileResult {
  const firstFrame = (inputs.first_frame ?? "").trim();
  if (!firstFrame) {
    throw new PlatformError(
      "VALIDATION_FAILED",
      "image-edit requires an uploaded first_frame (ComfyUI LoadImage name).",
      "Upload the anchor material and pass its ComfyUI image name.",
      400,
    );
  }

  const prompt = (inputs.text ?? "").trim();
  if (!prompt) {
    throw new PlatformError(
      "VALIDATION_FAILED",
      "image-edit requires a non-empty inputs.text edit instruction.",
      "Provide the natural-language edit instruction.",
      400,
    );
  }
  const negative = (inputs.negative_prompt ?? "").trim();

  const seed = inputs.seed ?? 0;
  if (!Number.isInteger(seed) || seed < 0 || seed > 2 ** 32 - 1) {
    throw new PlatformError(
      "VALIDATION_FAILED",
      `seed must be an integer in [0, 2^32-1], got ${inputs.seed}.`,
      "Set parameters.seed to a non-negative 32-bit integer.",
      400,
    );
  }

  const width = inputs.width ?? QWEN_DEFAULT_WIDTH;
  const height = inputs.height ?? QWEN_DEFAULT_HEIGHT;
  if (!Number.isInteger(width) || width <= 0 || width > 4096) {
    throw new PlatformError(
      "VALIDATION_FAILED",
      `width must be a positive integer (<=4096), got ${inputs.width}.`,
      "Set parameters.width to a positive multiple of 32.",
      400,
    );
  }
  if (!Number.isInteger(height) || height <= 0 || height > 4096) {
    throw new PlatformError(
      "VALIDATION_FAILED",
      `height must be a positive integer (<=4096), got ${inputs.height}.`,
      "Set parameters.height to a positive multiple of 32.",
      400,
    );
  }

  const resolution = inputs.resolution ?? QWEN_DEFAULT_RESOLUTION;
  if (!Number.isInteger(resolution) || resolution < 0 || resolution > 4096) {
    throw new PlatformError(
      "VALIDATION_FAILED",
      `resolution must be an integer in [0,4096], got ${inputs.resolution}.`,
      "Keep reference_resolution at 0 (native) or a multiple of 32.",
      400,
    );
  }

  const lora_asset_ids: string[] = [];
  const graph: QwenEditCompileResult["graph"] = {};

  // 10: Load the uploaded anchor frame (image_1 = edit target).
  graph["10"] = { class_type: "LoadImage", inputs: { image: firstFrame } };

  // 20/21/22: backbone loaders.
  graph["20"] = { class_type: "UNETLoader", inputs: { unet_name: QWEN_UNET, weight_dtype: "default" } };
  graph["21"] = { class_type: "CLIPLoader", inputs: { clip_name: QWEN_CLIP, type: "qwen_image", device: "default" } };
  graph["22"] = { class_type: "VAELoader", inputs: { vae_name: QWEN_VAE } };

  // Optional LoRA chain between the UNet loader and the prefix cache.
  let lastModel = "20";
  let nextId = 210;
  for (const entry of inputs.lora_stack ?? []) {
    const file = inputs.lora_files && Object.hasOwn(inputs.lora_files, entry.asset_id) ? inputs.lora_files[entry.asset_id] : QWEN_LORA_FILES[entry.asset_id];
    if (!file) {
      throw new PlatformError(
        "VALIDATION_FAILED",
        `Unknown lora asset_id "${entry.asset_id}" for Qwen-Image-2.1.`,
        `Supported lora asset_ids: ${Object.keys(QWEN_LORA_FILES).join(", ") || "(none)"}.`,
        400,
      );
    }
    const id = String(nextId++);
    graph[id] = {
      class_type: "LoraLoaderModelOnly",
      inputs: { model: [lastModel, 0], lora_name: file, strength_model: entry.strength },
    };
    lora_asset_ids.push(entry.asset_id);
    lastModel = id;
  }

  // 23: Qwen prefix cache on the (possibly LoRA-chained) model.
  graph["23"] = {
    class_type: "QwenImage21Cache",
    inputs: { model: [lastModel, 0], device: "auto", dtype: "default" },
  };

  // 24: encode prompt + image_1. Outputs: positive(0), negative(1), latent(2).
  // Classic API links use dotted Autogrow keys. Comfy assembles the images dict
  // after resolving those top-level links, immediately before Python execute.
  graph["24"] = {
    class_type: "TextEncodeQwenImage21",
    inputs: {
      clip: ["21", 0],
      vae: ["22", 0],
      prompt,
      negative_prompt: negative,
      resolution,
      "images.image_1": ["10", 0],
    },
  };
  if ((inputs.reference_images?.length ?? 0) > 15) throw new PlatformError("VALIDATION_FAILED", "Qwen最多支持15张额外参考图片", "减少参考图数量。", 400);
  for (const [index, file] of (inputs.reference_images ?? []).entries()) {
    if (!file.trim()) throw new PlatformError("VALIDATION_FAILED", "参考图文件名不能为空", "选择真实图片素材。", 400);
    const id = String(10000 + index);
    graph[id] = { class_type: "LoadImage", inputs: { image: file } };
    graph["24"].inputs[`images.image_${index + 2}`] = [id, 0];
  }

  // 26: empty latent only used when custom_size is ON.
  graph["26"] = { class_type: "EmptyLatentImage", inputs: { width, height, batch_size: 1 } };

  // 25: switch. custom_size off (default) -> edit target's own latent; on -> empty latent.
  graph["25"] = {
    class_type: "ComfySwitchNode",
    inputs: { switch: true, on_false: ["24", 2], on_true: ["26", 0] },
  };

  // 27: euler/simple, cfg 1 (Qwen official path; negative only matters if cfg>1).
  graph["27"] = {
    class_type: "KSampler",
    inputs: {
      model: ["23", 0],
      positive: ["24", 0],
      negative: ["24", 1],
      latent_image: ["25", 0],
      seed,
      steps: QWEN_DEFAULT_STEPS,
      cfg: QWEN_DEFAULT_CFG,
      sampler_name: "euler",
      scheduler: "simple",
      denoise: 1.0,
    },
  };

  // 28/29: decode + save.
  graph["28"] = { class_type: "VAEDecode", inputs: { samples: ["27", 0], vae: ["22", 0] } };
  graph["29"] = { class_type: "SaveImage", inputs: { images: ["28", 0], filename_prefix: "acp_qwen_edit" } };

  return {
    graph,
    effective_config: {
      kind: "image-edit",
      model: "qwen-image-2.1",
      seed,
      width,
      height,
      steps: QWEN_DEFAULT_STEPS,
      cfg: QWEN_DEFAULT_CFG,
      sampler: "euler",
      scheduler: "simple",
      reference_resolution: resolution,
      custom_size: true,
      lora_asset_ids,
    },
  };
}
