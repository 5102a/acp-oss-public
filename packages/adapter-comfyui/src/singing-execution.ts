import { PlatformError, SingingCheckpointWindow, type SingingCheckpointWindow as CheckpointWindow } from "@acp/contract";
import type { AtomicComfyGraph, H3SingingProfile } from "./h3-singing.ts";
import { withinVideoPixelBudget } from "./video-pixel-budget.ts";

export interface SingingContextProvenance {
  previous_run_id: string;
  video_sha256: string;
  audio_sha256: string;
  /** Runtime resolves this from the same verified previous run as both files. */
  checkpoint_window: CheckpointWindow;
}
export interface SingingExecutionContract {
  workflow_id: "h3_singing_single" | "h3_singing_continuation";
  profile: H3SingingProfile;
  purpose: "production" | "preview";
  sampling_frames: number;
  context_frames: number;
  delivery_frames: number;
  /** Source interval includes the repeated context, in the frozen song's 24fps clock. */
  source_start_frame: number;
  source_end_frame: number;
  context_provenance?: SingingContextProvenance;
  stage_map_required?: boolean;
  output_audio?: "silent";
}

function fail(message: string): never {
  throw new PlatformError("VALIDATION_FAILED", message, "使用已冻结的演唱执行窗口和真实前序回执；不能以文件名或采样尾部补帧替代有效上下文。", 422);
}
function same(value: unknown, expected: unknown): boolean { return JSON.stringify(value) === JSON.stringify(expected); }

/** Called on the actual compiled graph by both runners, before provider submission.
 * Checkpoint files remain the entire sampled AV tensors. Only an intact native tail
 * can feed MotionContext: arbitrary tensor truncation breaks its 1/4/4/4/4 phase.
 */
export function validateSingingExecutionGraph(graph: AtomicComfyGraph, contract: SingingExecutionContract) {
  if (!contract) fail("演唱资源缺少类型化执行窗口");
  if (contract.output_audio !== undefined && contract.output_audio !== "silent") fail("镜头音频输出模式无效");
  const continuation = contract.workflow_id === "h3_singing_continuation";
  if (!["h3_singing_single", "h3_singing_continuation"].includes(contract.workflow_id) || !["official20", "singularity20", "preview8"].includes(contract.profile) || !["production", "preview"].includes(contract.purpose)) fail("演唱执行模式或用途无效");
  const { sampling_frames: sampled, context_frames: context, delivery_frames: delivered } = contract;
  if (![sampled, context, delivered, contract.source_start_frame, contract.source_end_frame].every(Number.isSafeInteger) ||
      sampled < 22 || sampled > 362 || (sampled - 5) % 17 || delivered <= 0 || delivered > 360 ||
      context < 0 || contract.source_start_frame < 0 || context + delivered > sampled ||
      contract.source_end_frame - contract.source_start_frame !== context + delivered) fail("演唱交付帧、采样帧与原曲窗口不一致");
  if (continuation ? ![5, 22, 39, 56].includes(context) : context !== 0 || contract.context_provenance !== undefined) fail("演唱 latent 上下文不是相位安全的原生窗口");
  if (contract.profile === "preview8" && contract.purpose !== "preview") fail("8步仅允许显式诊断预览");
  const node = (id: string, type: string) => {
    const found = graph[id];
    if (!found || found.class_type !== type) fail(`演唱执行图缺少固定算子 ${id}:${type}`);
    return found.inputs;
  };
  const ref = node("136", "MiniMaxH3ReferenceToVideo");
  if (ref.length !== sampled || ![ref.width, ref.height].every((x) => typeof x === "number" && Number.isInteger(x) && x >= 32 && x <= 4096 && x % 32 === 0)) fail("实际H3尺寸或采样长度与执行窗口不一致");
  const lock = node("147", "MiniMaxH3AudioLatentControlT8");
  if (lock.mode !== "lock" || lock.strength !== 0 || !same(lock.source_audio, ["74", 0]) || !same(node("125", "SamplerCustomAdvanced").latent_image, ["147", 0])) fail("实际采样图没有锁定当前片段源音频");
  const scheduler = node("124", "BasicScheduler");
  const preview = contract.profile === "preview8";
  if (scheduler.steps !== (preview ? 8 : 20)) fail("实际采样步数与演唱profile不一致");
  const unet = node("127", "UNETLoader").unet_name;
  if (contract.profile === "singularity20" && unet !== "Minimax-h3_Singularity_ref2va_v1.3_int8.safetensors") fail("实际演唱模型与Singularity20配置不一致");
  if (contract.profile === "official20" && unet !== "MiniMax-H3-Ref2VA-int8-convrot.safetensors") fail("实际演唱模型与official20配置不一致");
  const accelerated = Object.values(graph).some((entry) => /LoraLoader/.test(entry.class_type));
  if (!preview && accelerated) fail("正式演唱图不得包含加速LoRA");
  // Historical frozen 0.5MP and 0.3MP diagnostics remain inspectable/recoverable. NEW
  // submissions additionally pass the Runtime sample-stage gate (about 1MP, 768x1344).
  const previewPixels=Number(ref.width)*Number(ref.height);
  if (preview && (!graph["148"] || graph["148"].class_type !== "LoraLoaderBypassModelOnly" || !same(graph["77"]?.inputs.model, ["149", 0]) || !(withinVideoPixelBudget(Number(ref.width),Number(ref.height)) || Math.abs(previewPixels/500000-1)<=0.08 || Math.abs(previewPixels/300000-1)<=0.03))) fail("8步诊断图缺少对应加速图或合法尺寸；新样片须约1MP（768x1344），旧0.5MP与0.3MP仅供冻结证据核验");
  const crop = node("159", "ImageFromBatch"), audio = node("160", "TrimAudioDuration"), video = node("84", "VHS_VideoCombine");
  if (crop.batch_index !== 0 || crop.length !== delivered || !same(crop.image, [continuation ? "157" : "122", 0]) ||
      audio.start_index !== 0 || Math.abs(Number(audio.duration) - delivered / 24) > 1e-9 || !same(audio.audio, [continuation ? "157" : "147", 1]) ||
      !same(video.images, ["159", 0]) || (contract.output_audio === "silent" ? Object.hasOwn(video, "audio") : !same(video.audio, ["160", 0])) || video.frame_rate !== 24) fail("实际输出没有按批准交付窗口裁除所有补帧或音频");
  if (!same(node("150", "MiniMaxH3AVLatentSeparateT8").av_latent, ["125", 0]) ||
      !same(node("151", "SaveLatent").samples, ["150", 0]) || !same(node("152", "SaveLatent").samples, ["150", 1])) fail("checkpoint不是本次完整采样AV输出");
  if (!same(node("122", "VAEDecode").samples, ["125", 0]) || !same(graph["122"]!.inputs.vae, ["119", 0])) fail("交付画面不是当前采样输出的解码结果");
  if (contract.stage_map_required && !same(ref["ref_images.ref_image_2"], ["158", 0])) fail("锁定的舞台地图未接入实际图");
  if (continuation) {
    const proof = contract.context_provenance;
    if (!proof?.previous_run_id?.trim() || !/^[a-f0-9]{64}$/i.test(proof.video_sha256) || !/^[a-f0-9]{64}$/i.test(proof.audio_sha256)) fail("续接缺少前序run和两个真实latent散列");
    const parsed = SingingCheckpointWindow.safeParse(proof.checkpoint_window);
    if (!parsed.success) fail("前序checkpoint窗口缺失或无效");
    const previous = parsed.data;
    if (!previous.reusable_tail || previous.valid_end_frame !== previous.sampling_frames) fail("前序latent的原生末尾含交付外补帧，禁止直接续接；重新规划相位安全边界");
    // A short new delivery may legitimately reuse some already validated head
    // context from that same untouched checkpoint. Its source interval includes it.
    if (previous.source_end_frame !== contract.source_start_frame + context || previous.valid_end_frame < context) fail("前序有效末尾与本段原曲上下文不一致");
    const mc = node("156", "MiniMaxH3MotionContext");
    const av = node("155", "MiniMaxH3AVLatentBuilderT8Advanced"), trim = node("157", "MiniMaxH3MotionContextTrim");
    node("153", "LoadLatent"); node("154", "LoadLatent");
    if (String(mc.context_length) !== String(context) || mc.audio_context_length !== 24 || !same(mc.context_latent, ["155", 0]) || !same(mc.latent, ["147", 0]) || !same(mc.conditioning, ["136", 0]) || !same(mc.vae, ["119", 0]) ||
        !same(av.video_latent, ["153", 0]) || !same(av.audio_latent, ["154", 0]) || !same(node("126", "BasicGuider").conditioning, ["156", 0]) || !same(trim.trim_frames, ["156", 1]) || !same(trim.images, ["122", 0]) || !same(trim.audio, ["147", 1]) || trim.fps !== 24 || trim.match_tail !== true) fail("实际续接图没有使用批准的相位安全上下文及head裁切");
  } else if (graph["156"] || !same(node("126", "BasicGuider").conditioning, ["136", 0])) {
    fail("独立镜头实际图不能暗接前序上下文");
  }
  return {
    checkpoint_window: SingingCheckpointWindow.parse({ sampling_frames: sampled, valid_start_frame: context, valid_end_frame: context + delivered,
      source_start_frame: contract.source_start_frame, source_end_frame: contract.source_end_frame, reusable_tail: context + delivered === sampled }),
    delivery_window: { start_frame: context, end_frame: context + delivered }, delivery_frames: delivered,
    padding_frames: sampled - context - delivered, source_start_frame: contract.source_start_frame, source_end_frame: contract.source_end_frame,
  };
}
