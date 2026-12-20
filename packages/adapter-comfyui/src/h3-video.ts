import { PlatformError, LocalVideoTier, LOCAL_VIDEO_PRESETS, localVideoDimensions } from "@acp/contract";
import { readFileSync } from "node:fs";

/** Local H3: keyframes select official FL2VA; extra references select Hybrid.
 * Quick previews use the proven SelfLift template; other tiers use KSampler.
 * The explicitly selected combat bundle keeps its separate reference workflow.
 */

const H3_CLIP = "qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors";
const H3_VAE = "minimax_h3_video_vae_fp16.safetensors";
const H3_UNET_STANDARD = "minimax_h3_fl2va_pruned_int8_convrot.safetensors";
const H3_UNET_COMBAT = "minimax_h3_hybrid_fl2va_ref2va_b25-49-int8.safetensors";

const H3_DEFAULT_STEPS = 30;
const H3_DEFAULT_CFG = 1.0;
const H3_DEFAULT_FPS = 24;
const H3_DEFAULT_LENGTH = 124; // ~5s at 24fps (trained range 124-362)

/** Internal semantic combat asset_id -> ComfyUI LoRA file path. NOT public. */
const H3_COMBAT_LORA_FILES: Record<string, { file: string; strength: number }> = {
  "h3.combat_v2": { file: "H3\\H3_Combat_V2.safetensors", strength: 0.8 },
  "h3.weapon_combat": { file: "H3\\Bunny_weapon_combatV1.safetensors", strength: 0.65 },
  "h3.wushu_physics": { file: "H3\\wushu_spatial_physics_clean_3000_pruned.safetensors", strength: 0.8 },
};

export interface H3EffectiveConfig {
  kind: "video";
  model: "h3";
  seed: number;
  width: number;
  height: number;
  length: number;
  fps: number;
  steps: number;
  cfg: number;
  combat: boolean;
  combat_lora_asset_ids: string[];
  lora_asset_ids: string[];
  ref_audios: string[];
  fb_cache_threshold: number | null;
  sage_attention: boolean;
  local_video_tier: LocalVideoTier | null;
}

export interface H3VideoInputs {
  /** ComfyUI LoadImage name for the anchor first frame (already uploaded). */
  first_frame?: string;
  last_frame?: string;
  /** Additional ComfyUI LoadImage names (storyboard / subject references). */
  ref_images?: string[];
  /** 0-3 ComfyUI uploaded audio names (reference audio). */
  ref_audios?: string[];
  /** Prompt. */
  text?: string;
  seed?: number;
  width?: number;
  height?: number;
  /** Frame count at 24fps (snapped to 17k+5). */
  length?: number;
  local_video_tier?: LocalVideoTier;
  /** When true, attach the combat production bundle. */
  combat?: boolean;
}

function validateInt(name: string, v: number, lo: number, hi: number): void {
  if (!Number.isInteger(v) || v < lo || v > hi) {
    throw new PlatformError(
      "VALIDATION_FAILED",
      `${name} must be an integer in [${lo}, ${hi}], got ${v}.`,
      `Set parameters.${name} within the supported range.`,
      400,
    );
  }
}

/** Build local H3 keyframe routes; the explicit combat bundle retains its reference graph. */
export function buildH3VideoGraph(inputs: H3VideoInputs): {
  graph: Record<string, { class_type: string; inputs: Record<string, unknown> }>;
  effective_config: H3EffectiveConfig;
} {
  const firstFrame = (inputs.first_frame ?? "").trim();
  const lastFrame = (inputs.last_frame ?? "").trim();
  const refs = (inputs.ref_images ?? []).filter(Boolean);
  if (lastFrame && inputs.combat) throw new PlatformError("VALIDATION_FAILED", "战斗专用配置尚未接入尾帧", "使用标准H3档位。", 400);
  if (!firstFrame) {
    throw new PlatformError(
      "VALIDATION_FAILED",
      "本地视频生成需要首帧，不支持仅参考图或仅尾帧",
      "连接首帧；尾帧和额外参考图可选。",
      400,
    );
  }
  const prompt = (inputs.text ?? "").trim();
  if (!prompt) {
    throw new PlatformError(
      "VALIDATION_FAILED",
      "reference-assets-to-video requires a non-empty inputs.text prompt.",
      "Provide the natural-language video prompt.",
      400,
    );
  }

  const seed = inputs.seed ?? 0;
  validateInt("seed", seed, 0, 2 ** 32 - 1);
  const combat = inputs.combat ?? false;
  if (!combat && refs.length > 9) throw new PlatformError("VALIDATION_FAILED", "本地H3最多支持9张参考图", "减少参考图。", 400);
  const requestedWidth = inputs.width ?? (combat ? 720 : 1344);
  const requestedHeight = inputs.height ?? (combat ? 426 : 768);
  const length = inputs.length ?? H3_DEFAULT_LENGTH;
  validateInt("width", requestedWidth, 32, 16384);
  validateInt("height", requestedHeight, 32, 16384);
  validateInt("length", length, 5, 3600);
  const tier = LocalVideoTier.parse(inputs.local_video_tier ?? "production");
  if (combat && inputs.local_video_tier) throw new PlatformError("VALIDATION_FAILED", "本地三档配置不能与战斗LoRA配置叠加", "选择标准H3或独立战斗配置。", 400);
  const preset = LOCAL_VIDEO_PRESETS[tier];
  const [width, height] = combat ? [requestedWidth, requestedHeight] : localVideoDimensions(tier, `${requestedWidth}:${requestedHeight}`);
  const steps = combat ? H3_DEFAULT_STEPS : preset.steps;
  const cacheThreshold = combat ? 0.1 : preset.fb_cache_threshold;

  if (!combat && tier === "quick_preview") {
    if (inputs.ref_audios?.some(Boolean)) {
      throw new PlatformError("VALIDATION_FAILED", "快速预览支持最多9张参考图，尚未接入音频参考", "减少参考图或移除音频参考。", 400);
    }
    const graph = JSON.parse(readFileSync(new URL("../resources/h3-selflift-preview.api.json", import.meta.url), "utf8")) as Record<string, { class_type: string; inputs: Record<string, unknown> }>;
    delete graph["10"];
    let imageNode = refs.length ? 100 : 10;
    const attach = (field: string, image: string) => {
      const id = String(imageNode++);
      graph[id] = { class_type: "LoadImage", inputs: { image } };
      graph["40"]!.inputs[field] = [id, 0];
    };
    delete graph["40"]!.inputs.first_frame;
    if (refs.length) {
      graph["20"]!.inputs.model_name = H3_UNET_COMBAT;
      graph["30"]!.inputs.lora_name = "H3\\minimax_h3_ref2v_turbo_8step_v1.0_768p_comfyui_bf16.safetensors";
      graph["35"]!.inputs.shift_video = 12;
      graph["40"]!.class_type = "MiniMaxH3HybridRefAndKeyframe";
      Object.assign(graph["40"]!.inputs, { audio_vae: ["23", 0], ref_image_size: "match", also_ref_first_frame: false });
      refs.forEach((image, index) => attach(`ref_images.ref_image_${index}`, image));
    }
    attach("first_frame", firstFrame);
    if (lastFrame) attach("last_frame", lastFrame);
    graph["40"]!.inputs.prompt = /\bDY\b/.test(prompt) ? prompt : prompt.includes("integrated_multimodal_description:")
      ? prompt.replace("integrated_multimodal_description:", "integrated_multimodal_description: DY.") : `DY. ${prompt}`;
    Object.assign(graph["40"]!.inputs, { width, height, length });
    graph["50"]!.inputs.seed = seed;
    return { graph, effective_config: {
      kind: "video", model: "h3", seed, width, height, length, fps: H3_DEFAULT_FPS,
      steps, cfg: H3_DEFAULT_CFG, combat: false, combat_lora_asset_ids: [], lora_asset_ids: [refs.length ? "h3.ref2v_turbo8" : "h3.fl2v_turbo8", "h3.cinema_dy"], ref_audios: [],
      fb_cache_threshold: null, sage_attention: true, local_video_tier: tier,
    } };
  }

  const graph: Record<string, { class_type: string; inputs: Record<string, unknown> }> = {};

  graph["10"] = { class_type: "LoadImage", inputs: { image: firstFrame } };
  const refMap: Record<string, unknown> = combat ? { "ref_images.ref_image_0": ["10", 0] } : {};
  refs.forEach((ref, index) => {
    const id = String(100 + index);
    graph[id] = { class_type: "LoadImage", inputs: { image: ref } };
    refMap[`ref_images.ref_image_${index + (combat ? 1 : 0)}`] = [id, 0];
  });
  if (lastFrame) graph["11"] = { class_type: "LoadImage", inputs: { image: lastFrame } };

  // 20/21/22 backbone.
  graph["20"] = {
    class_type: "UNETLoader",
    inputs: { unet_name: combat || refs.length ? H3_UNET_COMBAT : H3_UNET_STANDARD, weight_dtype: "default" },
  };
  graph["21"] = { class_type: "CLIPLoader", inputs: { clip_name: H3_CLIP, type: "minimax", device: "default" } };
  graph["22"] = { class_type: "VAELoader", inputs: { vae_name: H3_VAE } };

  // 30.. combat bundle: LoRAs -> SageAttention -> FirstBlockCache.
  let lastModel = "20";
  const combatLoraIds: string[] = [];
  let n = 30;
  if (combat) {
    for (const assetId of Object.keys(H3_COMBAT_LORA_FILES)) {
      const spec = H3_COMBAT_LORA_FILES[assetId]!;
      const id = String(n++);
      graph[id] = {
        class_type: "LoraLoaderModelOnly",
        inputs: { model: [lastModel, 0], lora_name: spec.file, strength_model: spec.strength },
      };
      combatLoraIds.push(assetId);
      lastModel = id;
    }
    const sageId = String(n++);
    graph[sageId] = { class_type: "MiniMaxH3MemoryEfficientSageAttentionPatch", inputs: { model: [lastModel, 0] } };
    lastModel = sageId;
    const cacheId = String(n++);
    graph[cacheId] = {
      class_type: "ApplyMiniMaxH3FirstBlockCache",
      inputs: {
        model: [lastModel, 0],
        mode: "H3 Fast — 0.10 / max 2",
        threshold: 0.1,
        start_percent: 0.1,
        end_percent: 0.95,
        max_consecutive_hits: 2,
        temporal_guard: false,
      },
    };
    lastModel = cacheId;
  } else {
    graph["35"] = { class_type: "PathchSageAttentionKJ", inputs: { model: [lastModel, 0], sage_attention: "auto", allow_compile: false } };
    lastModel = "35";
    if (cacheThreshold !== null) {
      graph["37"] = { class_type: "ApplyMiniMaxH3FirstBlockCache", inputs: {
        model: [lastModel, 0], mode: "H3 Safe — 0.08 / max 2", threshold: cacheThreshold,
        start_percent: 0.1, end_percent: 0.95, max_consecutive_hits: 2, temporal_guard: false,
      } };
      lastModel = "37";
    }
  }

  if (!combat && refs.length) graph["23"] = { class_type: "VAELoader", inputs: { vae_name: "minimax_h3_audio_vae_fp32.safetensors" } };

  // Both standard routes preserve actual keyframes; combat keeps its original reference conditioning.
  graph["40"] = {
    class_type: combat ? "MiniMaxH3ReferenceToVideo" : refs.length ? "MiniMaxH3HybridRefAndKeyframe" : "MiniMaxH3ImageToVideo",
    inputs: {
      clip: ["21", 0],
      vae: ["22", 0],
      prompt,
      width,
      height,
      length,
      ...(combat || refs.length ? { ref_image_size: "match" } : {}),
      ...(!combat ? { first_frame: ["10", 0], ...(lastFrame ? { last_frame: ["11", 0] } : {}) } : {}),
      ...(!combat && refs.length ? { audio_vae: ["23", 0], also_ref_first_frame: false } : {}),
      ...refMap,
    },
  };

  // 50: sample. The node emits one CONDITIONING; reuse it as negative (cfg 1).
  graph["50"] = {
    class_type: "KSampler",
    inputs: {
      model: [lastModel, 0],
      positive: ["40", 0],
      negative: ["40", 0],
      latent_image: ["40", 1],
      seed,
      steps,
      cfg: H3_DEFAULT_CFG,
      sampler_name: "euler",
      scheduler: "simple",
      denoise: 1.0,
    },
  };

  // 60/70: decode -> h264 mp4 @24fps.
  graph["60"] = combat
    ? { class_type: "VAEDecode", inputs: { samples: ["50", 0], vae: ["22", 0] } }
    : { class_type: "VAEDecodeTiled", inputs: { samples: ["50", 0], vae: ["22", 0], tile_size: 512, overlap: 64, temporal_size: 64, temporal_overlap: 8 } };
  graph["70"] = {
    class_type: "VHS_VideoCombine",
    inputs: {
      images: ["60", 0],
      frame_rate: H3_DEFAULT_FPS,
      loop_count: 0,
      filename_prefix: "acp_h3_video",
      format: "video/h264-mp4",
      pingpong: false,
      save_output: true,
    },
  };

  return {
    graph,
    effective_config: {
      kind: "video",
      model: "h3",
      seed,
      width,
      height,
      length,
      fps: H3_DEFAULT_FPS,
      steps,
      cfg: H3_DEFAULT_CFG,
      combat,
      combat_lora_asset_ids: combatLoraIds,
      lora_asset_ids: combatLoraIds,
      ref_audios: inputs.ref_audios ?? [],
      fb_cache_threshold: cacheThreshold,
      sage_attention: true,
      local_video_tier: combat ? null : tier,
    },
  };
}
