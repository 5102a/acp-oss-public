import { SEEDANCE_TOOL, PlatformError, type GraphNode } from "@acp/contract";
import { AVS_LOCAL_TOOL_IDS, nodeExecutionBackend, nodeProcessingClass, type ExecutionBackend, type ProcessingClass } from "./processing-placement.ts";

export type NodeExecutionFamily =
  | "material_reference"
  | "generation"
  | "tool"
  | "workflow"
  | "legacy_pipeline"
  | "timeline"
  | "subject"
  | "agent.writer"
  | "agent.stylist"
  | "agent.director"
  | "agent.judge"
  | "agent.browser"
  | "gate"
  | "delivery"
  | "unsupported_tool"
  | "unsupported";

export interface NodeExecutionRoute {
  family: NodeExecutionFamily;
  batchable: boolean;
}

export interface PreparedNodeExecution extends NodeExecutionRoute {
  type_id: string;
  expected_run_count: number;
  foreground_local: boolean;
  direct_gpu: boolean;
  processing_class: ProcessingClass;
  execution_backend: ExecutionBackend;
}

const supportedTools = new Set([
  SEEDANCE_TOOL,
  "tool.sop.stage_producer",
  "tool.avs.music_analyze",
  "tool.avs.hybrid_render",
  "tool.image.grid", "tool.image.collage", "tool.image.crop_resize", "tool.image.upscale",
  "tool.image.remove_bg", "tool.image.erase", "tool.image.inpaint", "tool.image.outpaint",
  "tool.video.frames", "tool.video.trim", "tool.video.extract_audio", "tool.audio.trim", "tool.audio.master",
  "tool.audio.separate_stems", "tool.audio.mix_master", "tool.audio.listening_copy",
  "tool.music.instrumental_score",
]);

/** Classify an existing graph node without reading services or changing graph state. */
export function routeNodeExecution(node: GraphNode): NodeExecutionRoute {
  const typeId = String(node.params.type_id ?? "");
  if (node.kind === "material") {
    const mode = String(node.params.mode ?? "");
    const image = typeId === "material.image" && ["text_to_image", "image_to_image", "image_edit"].includes(mode);
    const video = typeId === "material.video" && mode === "first_frame_to_video";
    const audio = typeId === "material.audio" && ["tts", "music"].includes(mode);
    return image || video || audio
      ? { family: "generation", batchable: image || video }
      : { family: "material_reference", batchable: false };
  }
  if (node.kind === "tool") return { family: supportedTools.has(typeId) ? "tool" : "unsupported_tool", batchable: false };
  if (node.kind === "workflow") return { family: "workflow", batchable: false };
  if (node.kind === "pipeline") return { family: "legacy_pipeline", batchable: false };
  if (node.kind === "assembly" && typeId === "creative.timeline") return { family: "timeline", batchable: false };
  if (node.kind === "subject" && typeId === "subject.profile") return { family: "subject", batchable: false };
  if (node.kind === "agent" && ["agent.writer", "agent.stylist", "agent.director", "agent.judge", "agent.browser"].includes(typeId)) {
    return { family: typeId as NodeExecutionFamily, batchable: false };
  }
  if (node.kind === "stage_gate" && typeId === "stage_gate.review") return { family: "gate", batchable: false };
  if (node.kind === "delivery" && typeId === "delivery.platform") return { family: "delivery", batchable: false };
  return { family: "unsupported", batchable: false };
}

/** Immutable route/capacity decisions shared by submit snapshots and execution. */
export function prepareNodeExecution(node: GraphNode): PreparedNodeExecution {
  const route = routeNodeExecution(node);
  const typeId = String(node.params.type_id ?? "");
  const count = route.batchable ? Number(node.params.output_count ?? 1) : 1;
  if (!Number.isInteger(count) || count < 1 || count > 4) {
    throw new PlatformError("VALIDATION_FAILED", "生成数量须为 1–4", "在画面设置中选择支持的生成数量。", 422);
  }
  const backend = nodeExecutionBackend(node);
  const local = backend === "comfyui";
  const directGpu = local && (node.kind === "workflow" || route.family === "agent.stylist" ||
    (route.family === "generation" && typeId === "material.audio" && node.params.mode === "music") ||
    typeId === "tool.image.upscale" || typeId === "tool.image.remove_bg" || (typeId === "tool.audio.separate_stems" && node.params.device === "cuda"));
  const usesGpu = directGpu || node.kind === "workflow" || node.kind === "pipeline" ||
    typeId === "tool.image.inpaint" || typeId === "tool.image.outpaint" ||
    (route.family === "generation" && !(typeId === "material.audio" && node.params.mode === "tts"));
  return { ...route, type_id: typeId, expected_run_count: count,
    // A foreground local run replaces the previous one (the canvas preview: only the latest matters). A workspace candidate on a local inline binding is not that:
    // each one is a generation the user asked for, so they queue for the GPU one after another instead of cancelling each other.
    foreground_local: usesGpu && local && node.params.inline_target === undefined && node.params.generation_copies === undefined, direct_gpu: directGpu,
    processing_class: nodeProcessingClass(node), execution_backend: backend };
}

/** True only for a node whose run a Runtime restart may cut off and which is then safe to start over once: local files in, local files out (FFmpeg
 * assembly, local post-production tools), no paid provider, no external model, nothing published. Anything not provably this answers false and
 * keeps the old reconcile. The SOP stage producer is a local tool by placement but drives paid cloud stages, so it is named out. */
export function isRestartRepeatableLocalNode(node: GraphNode): boolean {
  const route = routeNodeExecution(node);
  const typeId = String(node.params.type_id ?? "");
  if (typeId === SEEDANCE_TOOL) return false; // Recovery reads the durable provider receipt only.
  if (route.family === "timeline") return nodeProcessingClass(node) === "local_processing";
  if (route.family === "tool" && AVS_LOCAL_TOOL_IDS.has(typeId)) {
    return nodeProcessingClass(node) === "local_processing" && nodeExecutionBackend(node) === "avs_local";
  }
  return route.family === "tool" && typeId !== "tool.sop.stage_producer" && nodeProcessingClass(node) === "local_processing";
}

export function validateRunnableRoute(node: GraphNode, route: NodeExecutionRoute): void {
  if (route.family === "material_reference" || route.family === "unsupported") {
    throw new PlatformError("ADAPTER_UNAVAILABLE", `${node.title} 尚未接入专用真实执行器`, "选择已接通的生成模式或工具。", 503);
  }
  if (route.family === "unsupported_tool") {
    throw new PlatformError("ADAPTER_UNAVAILABLE", `${node.title} 所需的 AI 后端尚未配置`, "配置实际支持该工具的后端模型后再运行。", 503);
  }
}
