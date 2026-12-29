import { PlatformError, type GraphNode } from "@acp/contract";

export type ProcessingClass = "local_processing" | "model_task";
export type ExecutionBackend = "comfyui" | "runninghub" | "avs_local";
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

export const AVS_LOCAL_TOOL_IDS: ReadonlySet<string> = new Set([
  "tool.avs.music_analyze",
  "tool.avs.hybrid_render",
]);

const AVS_FORBIDDEN_PAID_FIELDS = [
  "runninghub_workflow_id",
  "runninghub_inline_graph_ref",
  "runninghub_region",
  "site",
  "native_comfy_yue2_binding_id",
  "instrumental_yue2_binding_id",
  "normal_yue2_cloud_v169_binding_id",
  "normal_yue2_parent_song_id",
  "paid_target",
  "paid_image_project",
  "paid_video_target",
  "seedance",
  "seedance_model",
  "seedance_clip",
  "seedance_video",
  "seedance_config",
  "provider_ref",
] as const;

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value && typeof value === "object" && !Array.isArray(value));

/**
 * Returns the name of any paid / cloud / non-`code_motion` marker present on a node claiming
 * to be a local zero-paid AVS node, or null if the params are strictly clean.
 */
export function findAvsPaidOrNonLocalMarker(params: Record<string, unknown>, typeId: string): string | null {
  const scopes: Array<[string, Record<string, unknown>]> = [["params", params]];
  if (isPlainRecord(params.job)) scopes.push(["job", params.job]);

  for (const [scopeName, scope] of scopes) {
    for (const key of AVS_FORBIDDEN_PAID_FIELDS) {
      if (scope[key] !== undefined && scope[key] !== null) return `${scopeName}.${key}`;
    }
    if (scope.paid === true) return `${scopeName}.paid=true`;
    if (scope.render_mode !== undefined && scope.render_mode !== "code_motion") {
      return `${scopeName}.render_mode=${String(scope.render_mode)}`;
    }
    if (Array.isArray(scope.shots)) {
      for (let i = 0; i < scope.shots.length; i++) {
        const shot = scope.shots[i];
        if (!isPlainRecord(shot)) continue;
        if (shot.kind === "prerendered_clip") return `${scopeName}.shots[${i}].kind=prerendered_clip`;
        if (shot.route === "seedance_video" || shot.route === "h3_singing_single") {
          return `${scopeName}.shots[${i}].route=${String(shot.route)}`;
        }
        if (shot.provider_ref !== undefined && shot.provider_ref !== null) {
          return `${scopeName}.shots[${i}].provider_ref`;
        }
      }
    }
  }
  for (const backendKey of ["preferred_backend", "backend_id", "backend"] as const) {
    const raw = params[backendKey];
    if (raw !== undefined && raw !== "avs_local") return `params.${backendKey}=${String(raw)}`;
  }
  if (typeId === "tool.avs.hybrid_render") {
    const renderMode = params.render_mode ?? (isPlainRecord(params.job) ? params.job.render_mode : undefined);
    if (renderMode !== "code_motion") return "missing_code_motion_render_mode";
  }
  return null;
}

const localTools = new Set([
  "tool.sop.stage_producer",
  "tool.avs.music_analyze",
  "tool.avs.hybrid_render",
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
  if (node.kind === "tool") {
    if (AVS_LOCAL_TOOL_IDS.has(type)) {
      return findAvsPaidOrNonLocalMarker(node.params, type) === null ? "local_processing" : "model_task";
    }
    return localTools.has(type) ? "local_processing" : "model_task";
  }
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
  if (kind === "local_processing") {
    const backend = explicit === "avs_local" ? "avs_local" : "comfyui";
    return { ...base, backend, reason: "non_model_processing_must_be_local" };
  }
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
  const type = String(node.params.type_id ?? node.type_id ?? "");
  if (nodeProcessingClass(node) === "local_processing") {
    return node.kind === "tool" && AVS_LOCAL_TOOL_IDS.has(type) ? "avs_local" : "comfyui";
  }
  const raw = node.params.preferred_backend ?? node.params.backend_id ?? node.params.backend;
  if (raw === "comfyui" || raw === "local") return "comfyui";
  if (raw === "runninghub" || raw === "cloud") return "runninghub";
  if (raw === "avs_local") {
    throw new PlatformError("ADAPTER_UNAVAILABLE", "非 AVS 本地零付费节点不可声明 backend=avs_local", "只有干净的 tool.avs.music_analyze / tool.avs.hybrid_render (code_motion) 节点允许使用 avs_local。", 403);
  }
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
