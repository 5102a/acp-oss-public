import { AVS_TEMPLATE_IDS, HybridRenderJobV1, SEEDANCE_TOOL, SeedanceRequest, PlatformError, type GraphNode } from "@acp/contract";

export type ProcessingClass = "local_processing" | "model_task";
export type ExecutionBackend = "comfyui" | "runninghub" | "avs_local" | "seedance_mock" | "seedance_live";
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

const AVS_TEMPLATE_ID_SET: ReadonlySet<string> = new Set(AVS_TEMPLATE_IDS);

const AVS_FORBIDDEN_KEY_SUBSTRINGS = [
  "runninghub",
  "seedance",
  "prerendered_clip",
  "prerendered",
  "ai_video",
  "hybrid_composite",
  "workflow_id",
  "native_comfy",
  "inline_graph_ref",
  "paid_target",
  "paid_image_project",
  "paid_video_target",
  "provider_ref",
  "normal_yue2",
  "instrumental_yue2",
  "h3_singing",
  "comfyui",
  "cloud",
  "api_key", "authorization", "endpoint", "live_http", "url",
  "billing",
  "consume_coins",
  "credits",
  "eval",
  "exec",
  "shell",
  "script",
  "python",
  "ffmpeg_filter",
  "filter_complex",
  "__proto__",
  "constructor",
  "prototype",
  "provider",
  "adapter",
] as const;

const AVS_FORBIDDEN_VALUE_SUBSTRINGS = [
  "api_key", "authorization", "endpoint", "live_http", "://",
  "runninghub",
  "seedance",
  "prerendered_clip",
  "native_comfy",
  "workflow_id",
  "h3_singing",
  "comfyui",
  "cloud",
] as const;

const AVS_ALLOWED_NODE_PARAM_KEYS: ReadonlySet<string> = new Set([
  "type_id",
  "render_mode",
  "paid",
  "backend",
  "preferred_backend",
  "backend_id",
  "execution_backend",
  "processing_class",
  "job",
  "shots",
  "workspace",
  "audio_relpath",
  "lyrics_relpath",
  "out_relpath",
  "job_relpath",
  "receipt_relpath",
  "fps",
  "schema_version",
  "job_id",
  "project_id",
  "idempotency_key",
  "created_at",
  "inputs",
  "output_spec",
  "assets",
  "lyrics_overlay",
  "qa_policy",
]);

const AVS_ALLOWED_JOB_KEYS: ReadonlySet<string> = new Set([
  "schema_version",
  "job_id",
  "project_id",
  "idempotency_key",
  "render_mode",
  "paid",
  "created_at",
  "inputs",
  "output_spec",
  "assets",
  "shots",
  "lyrics_overlay",
  "qa_policy",
]);

const AVS_ALLOWED_SHOT_KEYS: ReadonlySet<string> = new Set([
  "shot_id",
  "kind",
  "timing",
  "template_id",
  "template_version",
  "params",
  "transition_in",
  "overlay_asset_ids",
  "intent",
]);

const AVS_ALLOWED_TEMPLATE_PARAM_KEYS: ReadonlySet<string> = new Set([
  "palette",
  "seed",
  "motion_intensity",
  "density",
  "speed",
  "grain",
  "vignette",
  "audio_reactive",
  "camera",
  "plate_asset_id",
  "title_text",
  "subtitle_text",
]);

const MAX_SCAN_DEPTH = 32;

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value && typeof value === "object" && !Array.isArray(value));

function matchForbiddenKey(key: string): string | null {
  const lower = key.toLowerCase();
  if (lower === "execution_backend") return null;
  if (/apikey|workflowid|nativecomfy|livehttp/.test(lower.replace(/[^a-z]/g, ""))) return "remote";
  for (const token of AVS_FORBIDDEN_KEY_SUBSTRINGS) {
    if (lower.includes(token)) return token;
  }
  return null;
}

function matchForbiddenValue(value: string): string | null {
  const lower = value.toLowerCase().replaceAll("seedance_mock", "offline_mock");
  if (/apikey|workflowid|nativecomfy|livehttp/.test(lower.replace(/[^a-z]/g, "")) || value.includes("//")) return "remote";
  for (const token of AVS_FORBIDDEN_VALUE_SUBSTRINGS) {
    if (lower.includes(token)) return token;
  }
  return null;
}

/**
 * Deep recursive, case-insensitive scan rejecting any forbidden key name or string value
 * anywhere inside nested objects or arrays (including own non-enumerable / `__proto__` keys).
 */
export function scanAvsForbiddenDeep(
  value: unknown,
  path: string,
  seen: WeakSet<object> = new WeakSet(),
  depth = 0,
): string | null {
  if (depth > MAX_SCAN_DEPTH) return `${path}:exceeded_max_depth`;
  if (typeof value === "string") {
    if (/^(?:params(?:\.job)?|job)\.shots\[\d+\]\.kind$/.test(path) && value === "prerendered_clip") return null;
    const hit = matchForbiddenValue(value);
    if (hit) return `${path}:forbidden_value(${hit})`;
    return null;
  }
  if (!value || typeof value !== "object") return null;
  if (seen.has(value)) return `${path}:cyclic_object`;
  seen.add(value);
  if (!Array.isArray(value) && ![Object.prototype, null].includes(Object.getPrototypeOf(value))) return path + ":prototype";
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const hit = scanAvsForbiddenDeep(value[i], `${path}[${i}]`, seen, depth + 1);
      if (hit) return hit;
    }
    return null;
  }
  for (const key of Object.getOwnPropertyNames(value)) {
    const keyHit = matchForbiddenKey(key);
    if (keyHit) return `${path}.${key}:forbidden_key(${keyHit})`;
    const child = (value as Record<string, unknown>)[key];
    const hit = scanAvsForbiddenDeep(child, `${path}.${key}`, seen, depth + 1);
    if (hit) return hit;
  }
  return null;
}

function validateShotAllowlist(shots: unknown, scopeName: string): string | null {
  if (!Array.isArray(shots)) return `${scopeName}.shots:not_array`;
  for (let i = 0; i < shots.length; i++) {
    const shot = shots[i];
    if (!isPlainRecord(shot)) return `${scopeName}.shots[${i}]:not_object`;
    for (const key of Object.getOwnPropertyNames(shot)) {
      if (!AVS_ALLOWED_SHOT_KEYS.has(key)) {
        return `${scopeName}.shots[${i}].${key}:disallowed_shot_key`;
      }
    }
    if (shot.kind !== "template") {
      return `${scopeName}.shots[${i}].kind=${String(shot.kind)}`;
    }
    if (typeof shot.template_id !== "string" || !AVS_TEMPLATE_ID_SET.has(shot.template_id)) {
      return `${scopeName}.shots[${i}].template_id=${String(shot.template_id)}`;
    }
    if (shot.params !== undefined) {
      if (!isPlainRecord(shot.params)) return `${scopeName}.shots[${i}].params:not_object`;
      for (const pKey of Object.getOwnPropertyNames(shot.params)) {
        if (!AVS_ALLOWED_TEMPLATE_PARAM_KEYS.has(pKey)) {
          return `${scopeName}.shots[${i}].params.${pKey}:disallowed_template_param_key`;
        }
      }
    }
  }
  return null;
}

function validateJobAllowlist(job: Record<string, unknown>, scopeName: string): string | null {
  for (const key of Object.getOwnPropertyNames(job)) {
    if (!AVS_ALLOWED_JOB_KEYS.has(key)) {
      return `${scopeName}.${key}:disallowed_job_key`;
    }
  }
  if (typeof job.paid !== "boolean" || job.paid !== false) {
    return `${scopeName}.paid:must_be_strict_false`;
  }
  if (job.render_mode === "ai_video" || job.render_mode === "hybrid_composite") {
    const parsed = HybridRenderJobV1.safeParse(job);
    if (!parsed.success) return scopeName + ":invalid_job";
    const { assets, shots } = parsed.data;
    const videos = new Set(assets.filter(a => a.kind === "video").map(a => a.asset_id));
    if (new Set(assets.map(a => a.asset_id)).size !== assets.length) return scopeName + ":duplicate_asset";
    const clips = shots.filter(s => s.kind === "prerendered_clip");
    if (!clips.length || (job.render_mode === "ai_video" ? clips.length !== shots.length : clips.length === shots.length)) {
      return scopeName + ":strategy_mismatch";
    }
    if (clips.some(c => !videos.has(c.asset_id) || (c.out_frame != null && c.out_frame <= c.in_frame))) return scopeName + ":invalid_clip";
    return null;
  }
  if (job.render_mode !== "code_motion") {
    return `${scopeName}.render_mode=${String(job.render_mode)}`;
  }
  if (job.shots !== undefined) {
    const shotHit = validateShotAllowlist(job.shots, scopeName);
    if (shotHit) return shotHit;
  }
  return null;
}

/**
 * Returns the reason string of any paid / cloud / non-allowlisted marker
 * present on a node (or job) claiming to be a local zero-paid AVS execution, or null if strictly clean.
 *
 * Enforces:
 * - Closed key allowlist at node params, job, shot, and template_params levels
 * - Deep recursive, case-insensitive forbidden key & value scan
 * - Explicit strict boolean `paid === false` (rejects missing, undefined, null, 0, "false", true)
 */
export function findAvsPaidOrNonLocalMarker(
  params: Record<string, unknown>,
  typeId: string,
  scopeName: "params" | "job" = "params",
): string | null {
  if (!isPlainRecord(params)) return `${scopeName}:not_object`;

  // 1. Deep recursive case-insensitive scan across the entire payload FIRST.
  const deepHit = scanAvsForbiddenDeep(params, scopeName);
  if (deepHit) return deepHit;

  // 2. If validating a standalone job payload directly, apply closed job allowlist.
  if (scopeName === "job") {
    return validateJobAllowlist(params, "job");
  }

  // 3. Closed top-level node params allowlist.
  for (const key of Object.getOwnPropertyNames(params)) {
    if (!AVS_ALLOWED_NODE_PARAM_KEYS.has(key)) {
      return `params.${key}:disallowed_key`;
    }
  }

  // 4. Explicit strict boolean `paid === false` required on every AVS local node.
  if (!Object.prototype.hasOwnProperty.call(params, "paid") || typeof params.paid !== "boolean" || params.paid !== false) {
    return "params.paid:must_be_strict_false";
  }

  // 5. Backend claim check (if present, must be strictly "avs_local").
  for (const backendKey of ["preferred_backend", "backend_id", "backend", "execution_backend"] as const) {
    if (Object.prototype.hasOwnProperty.call(params, backendKey) && params[backendKey] !== undefined) {
      if (params[backendKey] !== "avs_local") {
        return `params.${backendKey}=${String(params[backendKey])}`;
      }
    }
  }

  if (params.processing_class !== undefined && params.processing_class !== "local_processing") return "params.processing_class";
  if (typeId === "tool.avs.hybrid_render") {
    if (params.render_mode !== "code_motion") {
      if (!isPlainRecord(params.job) || params.shots !== undefined || params.assets !== undefined) return "params.job:required";
    }
  } else if (params.render_mode !== undefined && params.render_mode !== "code_motion") {
    return "params.render_mode";
  }

  // 7. Nested shots & job closed allowlists.
  if (params.shots !== undefined) {
    const shotHit = validateShotAllowlist(params.shots, "params");
    if (shotHit) return shotHit;
  }
  if (params.job !== undefined) {
    if (!isPlainRecord(params.job)) return "params.job:not_object";
    if (params.job.render_mode !== params.render_mode || typeId !== "tool.avs.hybrid_render") return "params.job:mode_mismatch";
    const jobHit = validateJobAllowlist(params.job, "params.job");
    if (jobHit) return jobHit;
  }

  return null;
}

type PlacementNode = { kind: string; params: Record<string, unknown>; [key: string]: unknown };

// Inspect routing fields even in wrapped request/config objects. Ordinary text (prompts,
// lyrics, titles) on unrelated nodes must not accidentally become a model selection.
const routeFields = new Set(["typeid", "executionbackend", "backend", "backendid", "preferredbackend", "model", "modelid", "provider", "transport"]);
function hasSeedanceIntent(value: unknown, depth = 0, seen = new WeakSet<object>()): boolean {
  if (!value || typeof value !== "object" || seen.has(value) || depth > MAX_SCAN_DEPTH) return false;
  seen.add(value);
  for (const [key, child] of Object.entries(value)) {
    const field = key.toLowerCase().replace(/[^a-z]/g, "");
    if (field === "seedancelive" || field === "seedancemock" || field === "livehttp") return true;
    if (routeFields.has(field) && typeof child === "string" && /seedance|live[_-]?http|offline_mock/i.test(child)) return true;
    if (hasSeedanceIntent(child, depth + 1, seen)) return true;
  }
  return false;
}

/** A backend, model or transport claim is enough to enter the hard gate, never enough to get out. */
export function seedanceBackend(node: PlacementNode): "seedance_live" | "seedance_mock" | null {
  const p = node.params ?? {};
  if (!hasSeedanceIntent(node)) return null;
  const { type_id, processing_class, ...request } = p;
  if (node.kind !== "tool" || type_id !== SEEDANCE_TOOL || (processing_class !== undefined && processing_class !== "local_processing") ||
      node.config !== undefined || Object.keys(node).some(k => !["id", "kind", "params", "title", "type_id", "ports"].includes(k)) ||
      (node.type_id !== undefined && node.type_id !== type_id)) return "seedance_live";
  if (!Object.hasOwn(p, "paid") || ![Object.prototype, null].includes(Object.getPrototypeOf(p))) return "seedance_live";
  const parsed = SeedanceRequest.safeParse(request);
  if (!parsed.success || parsed.data.paid !== false || parsed.data.transport !== "offline_mock" ||
      parsed.data.execution_backend !== "seedance_mock") return "seedance_live";
  // Only data fields from the strict contract remain. Do not treat the model name or a
  // namespace in a local idempotency key as a transport.
  const { prompt, first_frame, reference_images, idempotency_key } = parsed.data;
  const text = [prompt, parsed.data.shot_id, first_frame?.relpath, ...(reference_images?.map(i => i.relpath) ?? []), idempotency_key].join(" ");
  if (/(?:\/\/|runninghub|seedance[_. -]?live|live[_. -]?http|cloud|api[_. -]?key|endpoint|authorization|workflow[_. -]?id|native[_. -]?comfy)/i.test(text)) return "seedance_live";
  return "seedance_mock";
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
  const seedance = seedanceBackend(node);
  if (seedance) return seedance === "seedance_mock" ? "local_processing" : "model_task";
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
  if (explicit === "seedance_mock" || explicit === "seedance_live") {
    if ((explicit === "seedance_mock") !== (kind === "local_processing")) {
      throw new PlatformError("VALIDATION_FAILED", "Seedance 处理类别与执行后端不符", "核对离线通道。", 422);
    }
    return { ...base, backend: explicit, reason: "seedance_isolated" };
  }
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
  const seedance = seedanceBackend(node);
  if (seedance) return seedance;
  if (nodeProcessingClass(node) === "local_processing") {
    return node.kind === "tool" && AVS_LOCAL_TOOL_IDS.has(type) ? "avs_local" : "comfyui";
  }
  const raw = node.params.preferred_backend ?? node.params.backend_id ?? node.params.backend;
  if (raw === "comfyui" || raw === "local") return "comfyui";
  if (raw === "runninghub" || raw === "cloud") return "runninghub";
  if (raw === "avs_local") {
    throw new PlatformError("ADAPTER_UNAVAILABLE", "非 AVS 本地零付费节点不可声明 backend=avs_local", "只有干净的 tool.avs.music_analyze / tool.avs.hybrid_render 节点允许使用 avs_local。", 403);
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
