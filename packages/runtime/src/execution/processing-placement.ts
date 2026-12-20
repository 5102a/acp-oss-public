import { PlatformError, type GraphNode } from "@acp/contract";

export type ProcessingClass = "local_processing" | "model_task";
export type ExecutionBackend = "comfyui" | "runninghub";
export interface ModelExecutionCandidate {
  backend: ExecutionBackend;
  region?: "cn" | "international";
  binding_id: string;
  ready: boolean;
  unavailable_reason?: string;
}
export interface ProcessingPlacement {
  policy: "local_required_cloud_first_v1";
  processing_class: ProcessingClass;
  backend: ExecutionBackend;
  selected_binding?: ModelExecutionCandidate;
  reason: string;
}

const localTools = new Set([
  "tool.sop.stage_producer",
  "tool.image.grid", "tool.image.collage", "tool.image.crop_resize", "tool.image.crop",
  "tool.image.erase",
  "tool.video.frames", "tool.video.trim", "tool.video.extract_audio", "tool.audio.trim", "tool.audio.master",
  "tool.audio.separate_stems", "tool.audio.mix_master", "tool.audio.listening_copy",
  "tool.music.instrumental_score",
]);

/** This is operator placement, not a claim that a model has passed acceptance. */
export function nodeProcessingClass(node: GraphNode): ProcessingClass {
  const type = String(node.params.type_id ?? node.type_id ?? "");
  if (node.kind === "workflow" || node.kind === "pipeline") return "model_task";
  if (node.kind === "tool") return localTools.has(type) ? "local_processing" : "model_task";
  if (node.kind === "material") {
    const mode = String(node.params.mode ?? "import");
    return ["text_to_image", "image_to_image", "image_edit", "first_frame_to_video", "music"].includes(mode)
      ? "model_task" : "local_processing";
  }
  // Agent orchestration is local; its separately invoked model provider is not
  // a RunningHub workflow or a local-GPU placement of this coordinator.
  return "local_processing";
}

/** Pure preparation only. Never call again after an ambiguous cloud submission. */
export function selectProcessingPlacement(kind: ProcessingClass, candidates: readonly ModelExecutionCandidate[], explicit?: ExecutionBackend): ProcessingPlacement {
  const base = { policy: "local_required_cloud_first_v1" as const, processing_class: kind };
  if (kind === "local_processing") return { ...base, backend: "comfyui", reason: "non_model_processing_must_be_local" };
  const ordered = explicit ? candidates.filter(item => item.backend === explicit)
    : [...candidates.filter(item => item.backend === "runninghub"), ...candidates.filter(item => item.backend === "comfyui")];
  const selected = ordered.find(item => item.ready && item.binding_id.trim());
  if (!selected) throw new PlatformError("ADAPTER_UNAVAILABLE", "没有可执行的模型后端绑定", "补齐云端输入和模型；云端不具备条件时使用明确就绪的本地绑定。", 503);
  return { ...base, backend: selected.backend, selected_binding: { ...selected },
    reason: explicit ? "explicit_model_backend" : selected.backend === "runninghub" ? "cloud_model_first" : "cloud_unavailable_local_model_fallback" };
}

/** Preserve explicit choices. Missing cloud binding is a preparation fallback,
 * not permission to retry a submitted/unknown provider task on another backend. */
export function nodeExecutionBackend(node: GraphNode): ExecutionBackend {
  if (nodeProcessingClass(node) === "local_processing") return "comfyui";
  const raw = node.params.preferred_backend ?? node.params.backend_id ?? node.params.backend;
  if (raw === "comfyui" || raw === "local") return "comfyui";
  if (raw === "runninghub" || raw === "cloud") return "runninghub";
  if (raw !== undefined) throw new PlatformError("ADAPTER_UNAVAILABLE", `未知执行后端 ${String(raw)}`, "选择本地或RunningHub，不替换已选工作流。", 503);
  if (/^\d{12,25}$/.test(String(node.params.runninghub_workflow_id ?? ""))) return "runninghub";
  // Cloud first (user 2026-11-10, docs/product-spec.md 4.4): a model node without an explicit local choice goes to the cloud whether or not the local GPU is enabled;
  // this machine runs only what was pinned to it (a local binding, `backend: comfyui`) or picked as the last fallback.
  return "runninghub";
}

/** Cloud request parameters cannot resolve the caller's drive or loopback URL.
 * Do not scan prompt strings: text is content, and may legitimately mention paths. */
export function assertPortableCloudFileInput(value: unknown, port: string): void {
  let localUrl = false;
  if (typeof value === "string" && /^https?:\/\//i.test(value)) {
    try {
      const host = new URL(value).hostname.toLowerCase().replace(/\.$/, "");
      localUrl = host === "localhost" || host.endsWith(".localhost") || host === "[::1]" || host === "0.0.0.0" || host.startsWith("127.");
    } catch { localUrl = true; }
  }
  if (typeof value !== "string" || !value.trim() || /[\x00-\x1f\x7f]/.test(value) || /^(?:[a-z]:[\\/]|\\\\|file:|\/)/i.test(value) || localUrl ||
      value.split(/[\\/]/).some(part => part === ".." || part === ".")) {
    throw new PlatformError("GRAPH_INVALID", `云端文件输入 ${port} 不能使用本机路径`, "连接真实素材，上传后使用该站返回的文件标识。", 422);
  }
}
