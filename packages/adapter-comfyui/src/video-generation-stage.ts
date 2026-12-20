import { createHash } from "node:crypto";
import { PlatformError } from "@acp/contract";
import { z } from "zod";
import type { AtomicComfyGraph } from "./h3-singing.ts";
import { validateSingingExecutionGraph, type SingingExecutionContract } from "./singing-execution.ts";
import { VIDEO_PIXEL_TARGET, VIDEO_PIXEL_TOLERANCE, withinVideoPixelBudget } from "./video-pixel-budget.ts";

export type VideoGenerationStage = "sample" | "final";
type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type VideoConfiguration = { width: number; height: number; [key: string]: Json };
const hashSchema = z.string().regex(/^[a-f0-9]{64}$/);
const requestSchema = z.object({ stage: z.enum(["sample", "final"]), source_sha256: hashSchema, approval_id: z.string().min(1).optional() }).strict();
/** `final` keeps its own stage name (the approval chain still names it) but shares the one pixel budget with `sample`: the approved sample IS the final. */
export { VIDEO_PIXEL_TARGET, VIDEO_PIXEL_TOLERANCE, withinVideoPixelBudget };
const TARGET = { sample: VIDEO_PIXEL_TARGET, final: VIDEO_PIXEL_TARGET } as const;
const TOLERANCE = VIDEO_PIXEL_TOLERANCE, ASPECT_TOLERANCE = 0.02;
function fail(message: string): never { throw new PlatformError("VALIDATION_FAILED", message, "视频统一按约1MP（短边768）生成；用户明确批准该样片后，样片直接定为成片，不再重新生成。", 422); }
function canonical(value: unknown): string {
  if (value === null || typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number" && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) return "{" + Object.keys(value).sort().map(k => JSON.stringify(k) + ":" + canonical((value as Record<string, unknown>)[k])).join(",") + "}";
  return fail("视频冻结配置必须是完整、有限值JSON，不能遗漏undefined字段");
}
/** Includes every provided field, with deterministic key ordering. Runtime must
 * project ALL effective inputs, source versions and proposal settings, not a subset. */
export function videoConfigurationSha256(value: unknown): string { return createHash("sha256").update(canonical(value)).digest("hex"); }
export interface VideoStageRequest { stage: VideoGenerationStage; source_sha256: string; approval_id?: string }
export interface VerifiedVideoSample { verified: true; video_sha256: string; source_sha256: string; configuration: VideoConfiguration }
export interface StoredHumanVideoApproval {
  approval_id: string; decision: "approved"; actor_type: "human_user";
  origin: "interactive_user_decision"; user_id: string; user_event_id: string;
  active: true; sample_video_sha256: string; sample_configuration_sha256: string;
  approved_final_configuration_sha256: string; source_sha256: string;
}
/** TRUST BOUNDARY: loaded independently from verified media and authenticated user
 * decision stores. Never deserialize this object from generation request fields.
 * This pure module cannot authenticate a human or verify media bytes itself. */
export interface VideoStageFacts {
  current_source_sha256: string; reference_width: number; reference_height: number;
  sample?: VerifiedVideoSample; human_approval?: StoredHumanVideoApproval;
}
function size(width: number, height: number, stage: VideoGenerationStage, facts: VideoStageFacts, stride: number) {
  if (![width, height, stride, facts.reference_width, facts.reference_height].every(Number.isSafeInteger) || stride < 1 || width < stride || height < stride || width > 4096 || height > 4096 || width % stride || height % stride || facts.reference_width <= 0 || facts.reference_height <= 0) fail("视频尺寸或真实参考尺寸无效，或未按工作流stride对齐");
  const pixels = width * height, target = TARGET[stage];
  if (Math.abs(pixels / target - 1) > TOLERANCE + 1e-12) fail(`${stage}视频像素超出约${(target / 1e6).toFixed(2)}MP（768x1344）的±8%预算`);
  const aspectError = Math.abs((width / height) / (facts.reference_width / facts.reference_height) - 1);
  if (aspectError > ASPECT_TOLERANCE + 1e-12) fail("视频宽高比偏离真实参考超过2%，禁止静默变幅");
  return { width, height, pixels, megapixels: pixels / 1e6, target_pixels: target, aspect_error: aspectError, stride };
}
/** Closest pixel budget among all aligned candidates that preserve the reference.
 * No qualifying dimensions means failure, never portrait/default fallback. */
export function planVideoStageDimensions(referenceWidth: number, referenceHeight: number, stage: VideoGenerationStage, stride = 32) {
  if (!["sample", "final"].includes(stage) || ![referenceWidth, referenceHeight, stride].every(Number.isSafeInteger) || referenceWidth <= 0 || referenceHeight <= 0 || stride < 1 || stride > 4096) fail("视频比例规划参数无效");
  const candidates: Array<{ width: number; height: number; error: number; aspect: number }> = [];
  for (let width = stride; width <= 4096; width += stride) for (let height = stride; height <= 4096; height += stride) {
    const error = Math.abs(width * height - TARGET[stage]), aspect = Math.abs((width / height) / (referenceWidth / referenceHeight) - 1);
    if (error <= TARGET[stage] * TOLERANCE && aspect <= ASPECT_TOLERANCE) candidates.push({ width, height, error, aspect });
  }
  candidates.sort((a,b) => a.error-b.error || a.aspect-b.aspect || a.width-b.width || a.height-b.height);
  if (!candidates[0]) fail("当前真实参考比例和stride没有满足像素预算的尺寸组合");
  return size(candidates[0].width,candidates[0].height,stage,{current_source_sha256:"0".repeat(64),reference_width:referenceWidth,reference_height:referenceHeight},stride);
}
export function validateVideoGenerationStage(request: VideoStageRequest, configuration: VideoConfiguration, facts: VideoStageFacts, stride = 32) {
  const parsed = requestSchema.safeParse(request); if (!parsed.success) fail("视频阶段请求无效，不能自行注入批准或技术通过标记");
  if (!hashSchema.safeParse(facts.current_source_sha256).success || request.source_sha256 !== facts.current_source_sha256) fail("视频来源冻结已变化");
  const dimensions = size(configuration.width,configuration.height,request.stage,facts,stride), configSha = videoConfigurationSha256(configuration);
  if (request.stage === "sample") {
    if (request.approval_id !== undefined) fail("样片请求不能冒用成片批准");
    return { stage: request.stage, dimensions, configuration_sha256: configSha, human_approval_verified: false };
  }
  const sample = facts.sample, approval = facts.human_approval;
  if (!request.approval_id || !sample || sample.verified !== true || !approval || approval.approval_id !== request.approval_id || approval.decision !== "approved" || approval.actor_type !== "human_user" || approval.origin !== "interactive_user_decision" || approval.active !== true || !approval.user_id?.trim() || !approval.user_event_id?.trim()) fail("成片缺少用户对真实样片的明确、有效批准；Agent审查或技术通过不能替代");
  size(sample.configuration.width,sample.configuration.height,"sample",facts,stride);
  const sampleSha = videoConfigurationSha256(sample.configuration);
  if (![sample.video_sha256,sample.source_sha256,approval.sample_video_sha256,approval.sample_configuration_sha256,approval.approved_final_configuration_sha256,approval.source_sha256].every(h => hashSchema.safeParse(h).success) || sample.source_sha256 !== facts.current_source_sha256 || approval.source_sha256 !== facts.current_source_sha256 || approval.sample_video_sha256 !== sample.video_sha256 || approval.sample_configuration_sha256 !== sampleSha || approval.approved_final_configuration_sha256 !== configSha) fail("用户批准绑定的样片SHA、来源或配置/成片proposal已变化");
  const content = ({width:_width,height:_height,...rest}: VideoConfiguration) => rest;
  if (videoConfigurationSha256(content(sample.configuration)) !== videoConfigurationSha256(content(configuration))) fail("成片内容配置与用户审查的样片不同，需要新样片和用户批准");
  return { stage: request.stage, dimensions, configuration_sha256: configSha, human_approval_verified: true, approval_id: approval.approval_id, sample_video_sha256: sample.video_sha256 };
}
/** Optional H3 composition point; existing temporal/model gate remains unchanged.
 * Caller must provide real effective config and independently trusted facts. */
export function projectH3VideoStageConfiguration(graph: AtomicComfyGraph, execution: SingingExecutionContract): VideoConfiguration {
  const validated = validateSingingExecutionGraph(graph,execution), contentGraph = structuredClone(graph), ref = graph["136"]!.inputs;
  delete contentGraph["136"]!.inputs.width; delete contentGraph["136"]!.inputs.height;
  return {width:Number(ref.width),height:Number(ref.height),fps:24,delivery_frames:validated.delivery_frames,h3_graph_content_sha256:videoConfigurationSha256({graph:contentGraph,execution})};
}
export function validateH3VideoGenerationStage(graph: AtomicComfyGraph, execution: SingingExecutionContract, request: VideoStageRequest, configuration: VideoConfiguration, facts: VideoStageFacts) {
  const temporal = validateSingingExecutionGraph(graph,execution), ref = graph["136"]!.inputs, actual = projectH3VideoStageConfiguration(graph,execution);
  if (configuration.width !== ref.width || configuration.height !== ref.height || configuration.delivery_frames !== temporal.delivery_frames || configuration.fps !== 24) fail("阶段配置未投影实际H3采样尺寸、交付帧和fps");
  if(configuration.h3_graph_content_sha256 !== actual.h3_graph_content_sha256) fail("批准配置未绑定实际H3全部节点、参数、边和执行窗口");
  return { temporal, stage: validateVideoGenerationStage(request,configuration,facts,32) };
}
/** Dimensions are latent spatial identity; never relabel an old checkpoint. */
export function validateVideoCheckpointDimensions(shape: readonly number[], configuration: Pick<VideoConfiguration,"width"|"height">) {
  if (shape.length !== 5 || shape[0] !== 1 || shape[1] !== 24 || !Number.isSafeInteger(shape[2]) || shape[2]! <= 0 || shape[3]! * 16 !== configuration.height || shape[4]! * 16 !== configuration.width) fail("前序latent与新样片尺寸不兼容；按新尺寸重新生成首镜，禁止改metadata冒充兼容");
  return true;
}
