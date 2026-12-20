import { PlatformError } from "@acp/contract";
import { validateSingingExecutionGraph, type SingingContextProvenance } from "./singing-execution.ts";
import {planVideoStageDimensions} from "./video-generation-stage.ts";
import {withinVideoPixelBudget} from "./video-pixel-budget.ts";

export type AtomicComfyGraph = Record<string, { class_type: string; inputs: Record<string, unknown> }>;
export type H3SingingProfile = "official20" | "singularity20" | "preview8";
export interface H3SingingInputs {
  mode: "single" | "continuation";
  /** Exact backend filenames, after the material upload has completed. */
  stage_image: string;
  character_image: string;
  stage_map_image?: string;
  /** Already sliced audio; continuation includes the pinned head window. */
  source_audio: string;
  text: string;
  width?: number;
  height?: number;
  /** Real inspected reference dimensions are required when planning defaults. */
  reference_width?: number;
  reference_height?: number;
  /** Native H3 sampling length (17k + 5), including a continuation head. */
  length?: number;
  delivery_frames?: number;
  source_start_frame?: number;
  seed?: number;
  profile?: H3SingingProfile;
  render_purpose?: "production" | "preview";
  context_video_latent?: string;
  context_audio_latent?: string;
  context_frames?: number;
  /** Receipt/material hashes resolved by runtime; filenames alone are insufficient ownership evidence. */
  context_provenance?: SingingContextProvenance;
  filename_prefix?: string;
  models?: { unet?: string; clip?: string; video_vae?: string; audio_vae?: string };
}

function fail(message: string): never {
  throw new PlatformError("VALIDATION_FAILED", message, "绑定真实素材，并使用已锁定的单镜配置。", 422);
}
function filename(value: string | undefined, field: string): string {
  if (!value?.trim() || /[\r\n\0]/.test(value)) fail(`${field} 必须是已上传的明确文件名`);
  return value.trim();
}
function integer(value: number, field: string, min: number, max: number): number {
  if (!Number.isSafeInteger(value) || value < min || value > max) fail(`${field} 超出支持范围 ${min}–${max}`);
  return value;
}

/** One shot only. No generation, upload, mux, provider fallback or paid submission. */
export function buildH3SingingGraph(input: H3SingingInputs) {
  if (!["single", "continuation"].includes(input.mode)) fail("未知演唱原子工作流模式");
  const stage = filename(input.stage_image, "stage_image");
  const character = filename(input.character_image, "character_image");
  const audio = filename(input.source_audio, "source_audio");
  if (!input.text?.trim()) fail("演唱原子工作流需要明确的本镜头提示词");
  const profile = input.profile ?? "singularity20";
  if (!["official20", "singularity20", "preview8"].includes(profile)) fail("未知演唱采样配置");
  const purpose = input.render_purpose ?? "production";
  if (!["production", "preview"].includes(purpose)) fail("未知演唱用途");
  if (profile === "preview8" && purpose !== "preview") fail("8 步采样仅用于显式选择的样片");
  if((input.width===undefined)!==(input.height===undefined))fail("采样宽高必须一起指定，不能与默认尺寸混合");
  const planned=input.width===undefined?planVideoStageDimensions(input.reference_width!,input.reference_height!,"sample",32):undefined;
  const width = integer(input.width ?? planned!.width, "width", 32, 4096);
  const height = integer(input.height ?? planned!.height, "height", 32, 4096);
  if (width % 32 || height % 32) fail("H3 演唱采样宽高必须对齐 32 像素");
  if (profile === "preview8" && !withinVideoPixelBudget(width, height)) fail("新8步诊断样片也必须使用约1MP（768x1344）采样尺寸");
  const length = integer(input.length ?? 124, "length", 5, 362);
  if ((length - 5) % 17) fail("H3 原生采样帧数必须为 17k + 5");
  const seed = integer(input.seed ?? 0, "seed", 0, Number.MAX_SAFE_INTEGER);
  const continuation = input.mode === "continuation";
  const contextFrames = continuation ? (input.context_frames ?? 22) : 0;
  if (continuation && ![5, 22, 39, 56].includes(contextFrames)) fail("latent续接上下文须为5、22、39或56帧；1帧尾窗不满足当前H3相位");
  if (continuation && contextFrames >= length) fail("续接采样长度必须大于上下文长度");
  if (continuation && (!input.context_provenance?.previous_run_id?.trim() || !/^[a-f0-9]{64}$/i.test(input.context_provenance.video_sha256) || !/^[a-f0-9]{64}$/i.test(input.context_provenance.audio_sha256))) fail("续接必须绑定前序 run 回执及两个真实 latent 素材 SHA-256");
  if (!continuation && (input.context_video_latent || input.context_audio_latent || input.context_frames !== undefined || input.context_provenance)) fail("独立镜头不能绑定前序 latent");
  const prefix = filename(input.filename_prefix ?? `acp_singing/${input.mode}`, "filename_prefix");
  const deliveryFrames = integer(input.delivery_frames ?? Math.min(360, length - contextFrames), "delivery_frames", 1, Math.min(360, length - contextFrames));
  const sourceStart = integer(input.source_start_frame ?? (continuation ? (input.context_provenance?.checkpoint_window?.source_end_frame ?? contextFrames) - contextFrames : 0), "source_start_frame", 0, Number.MAX_SAFE_INTEGER);
  const model = input.models?.unet ?? (profile === "singularity20"
    ? "Minimax-h3_Singularity_ref2va_v1.3_int8.safetensors" : "MiniMax-H3-Ref2VA-int8-convrot.safetensors");
  let text = input.text.trim();
  if (continuation) text += `\n续接时间说明：前 ${contextFrames / 24} 秒为上一段的上下文，之后为本段新内容；延续既有动作。`;
  const graph: AtomicComfyGraph = {
    "127": { class_type: "UNETLoader", inputs: { unet_name: model, weight_dtype: "default" } },
    "128": { class_type: "CLIPLoader", inputs: { clip_name: input.models?.clip ?? "qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors", type: "minimax", device: "default" } },
    "119": { class_type: "VAELoader", inputs: { vae_name: input.models?.video_vae ?? "minimax_h3_video_vae_int8_convrot.safetensors" } },
    "120": { class_type: "VAELoader", inputs: { vae_name: input.models?.audio_vae ?? "minimax_h3_audio_vae_fp32.safetensors" } },
    "137": { class_type: "LoadImage", inputs: { image: stage } },
    "139": { class_type: "LoadImage", inputs: { image: character } },
    "74": { class_type: "LoadAudio", inputs: { audio } },
    "138": { class_type: "PrimitiveStringMultiline", inputs: { value: text } },
    "136": { class_type: "MiniMaxH3ReferenceToVideo", inputs: { clip: ["128", 0], vae: ["119", 0], audio_vae: ["120", 0], prompt: ["138", 0], width, height, length, ref_image_size: "max", "ref_images.ref_image_0": ["137", 0], "ref_images.ref_image_1": ["139", 0] } },
    "147": { class_type: "MiniMaxH3AudioLatentControlT8", inputs: { av_latent: ["136", 1], source_audio: ["74", 0], audio_vae: ["120", 0], mode: "lock", strength: 0 } },
    "129": { class_type: "RandomNoise", inputs: { noise_seed: seed } },
    "77": { class_type: "ModelAttentionBackend", inputs: { model: ["127", 0], attention: "pytorch attention" } },
    "126": { class_type: "BasicGuider", inputs: { model: ["77", 0], conditioning: ["136", 0] } },
    "123": { class_type: "KSamplerSelect", inputs: { sampler_name: "res_multistep" } },
    "124": { class_type: "BasicScheduler", inputs: { model: ["77", 0], scheduler: "simple", steps: 20, denoise: 1 } },
    "125": { class_type: "SamplerCustomAdvanced", inputs: { noise: ["129", 0], guider: ["126", 0], sampler: ["123", 0], sigmas: ["124", 0], latent_image: ["147", 0] } },
    "122": { class_type: "VAEDecode", inputs: { samples: ["125", 0], vae: ["119", 0] } },
    "84": { class_type: "VHS_VideoCombine", inputs: { images: ["122", 0], audio: ["147", 1], frame_rate: 24, filename_prefix: prefix, format: "video/h264-mp4", pix_fmt: "yuv420p", crf: 19, loop_count: 0, pingpong: false, trim_to_audio: false, save_metadata: false, save_output: true, no_preview: false } },
    "150": { class_type: "MiniMaxH3AVLatentSeparateT8", inputs: { av_latent: ["125", 0] } },
    "151": { class_type: "SaveLatent", inputs: { samples: ["150", 0], filename_prefix: `${prefix}/video` } },
    "152": { class_type: "SaveLatent", inputs: { samples: ["150", 1], filename_prefix: `${prefix}/audio` } },
    "159": { class_type: "ImageFromBatch", inputs: { image: ["122", 0], batch_index: 0, length: deliveryFrames } },
    "160": { class_type: "TrimAudioDuration", inputs: { audio: ["147", 1], start_index: 0, duration: deliveryFrames / 24 } },
  };
  if (input.stage_map_image) {
    graph["158"] = { class_type: "LoadImage", inputs: { image: filename(input.stage_map_image, "stage_map_image") } };
    graph["136"]!.inputs["ref_images.ref_image_2"] = ["158", 0];
  }
  if (profile === "preview8") {
    graph["148"] = { class_type: "LoraLoaderBypassModelOnly", inputs: { model: ["127", 0], lora_name: "minimax_h3_ref2v_turbo_8step_v1.0_768p_comfyui_bf16.safetensors", strength_model: 1 } };
    graph["149"] = { class_type: "MiniMaxH3SigmaShift", inputs: { model: ["148", 0], shift_video: 12, shift_audio: 3 } };
    graph["77"]!.inputs.model = ["149", 0];
    graph["123"]!.inputs.sampler_name = "euler";
    graph["124"]!.inputs.steps = 8;
  }
  if (continuation) {
    graph["153"] = { class_type: "LoadLatent", inputs: { latent: filename(input.context_video_latent, "context_video_latent") } };
    graph["154"] = { class_type: "LoadLatent", inputs: { latent: filename(input.context_audio_latent, "context_audio_latent") } };
    graph["155"] = { class_type: "MiniMaxH3AVLatentBuilderT8Advanced", inputs: { video_latent: ["153", 0], audio_latent: ["154", 0] } };
    graph["156"] = { class_type: "MiniMaxH3MotionContext", inputs: { conditioning: ["136", 0], vae: ["119", 0], latent: ["147", 0], context_length: String(contextFrames), audio_context_length: 24, context_latent: ["155", 0] } };
    graph["126"]!.inputs.conditioning = ["156", 0];
    graph["157"] = { class_type: "MiniMaxH3MotionContextTrim", inputs: { images: ["122", 0], trim_frames: ["156", 1], audio: ["147", 1], fps: 24, match_tail: true } };
    graph["159"]!.inputs.image = ["157", 0];
    graph["160"]!.inputs.audio = ["157", 1];
  }
  graph["84"]!.inputs.images = ["159", 0];
  graph["84"]!.inputs.audio = ["160", 0];
  const checked = validateSingingExecutionGraph(graph, { workflow_id: continuation ? "h3_singing_continuation" : "h3_singing_single", profile, purpose,
    sampling_frames: length, context_frames: contextFrames, delivery_frames: deliveryFrames, source_start_frame: sourceStart,
    source_end_frame: sourceStart + contextFrames + deliveryFrames, ...(continuation ? { context_provenance: input.context_provenance } : {}), stage_map_required: Boolean(input.stage_map_image) });
  return { graph, output_nodes: { video: "84", video_latent: "151", audio_latent: "152" }, effective_config: {
    workflow_id: continuation ? "h3_singing_continuation" : "h3_singing_single", profile, render_purpose: purpose,
    source_audio: audio, source_audio_control: "lock", width, height, sampling_frames: length, fps: 24, context_frames: contextFrames,
    seed, steps: profile === "preview8" ? 8 : 20, model,
    // H3 grid may overrun 15s by two frames. The timeline atomic must trim to the approved delivery boundary.
    maximum_delivery_frames: deliveryFrames, requires_delivery_trim: checked.padding_frames > 0,
    ...checked,
    context_provenance: continuation ? { ...input.context_provenance! } : null,
    context_files: continuation ? { video: input.context_video_latent!.trim(), audio: input.context_audio_latent!.trim() } : null,
  } };
}
