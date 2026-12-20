import { KREA_REQUIRED_LORAS, assertKreaRequiredLoras } from '@acp/contract/image';
import { machineNetwork } from '@acp/contract/system';
import { randomUUID, createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { PlatformError, QWEN_T2I_DEPRECATED_REASON, IMAGE_EDIT_DEFAULT_WORKFLOWS, ImageEditCapability, LocalVideoTier, LOCAL_VIDEO_TIMEOUT_MS, localImageDefaultSize } from "@acp/contract";
import { buildQwenEditVariantGraph, type QwenEditVariantInputs } from "./qwen-edit-variants.ts";
import { loadQwenEditAssets } from "./qwen-edit-assets.ts";
import { prepareQwenLoRaPrompt } from "./qwen-lora-prompt.ts";
import { WORKFLOW_FILE_EXTENSIONS, validateWorkflowArtifact, safeArtifactFilename, safeArtifactSubfolder } from "./artifact-validator.ts";
export * from "./artifact-validator.ts";
import { watchComfyProgress, type ComfyProgress } from "./progress.ts";
export { watchComfyProgress } from "./progress.ts";
export { buildQwenEditVariantGraph } from "./qwen-edit-variants.ts";
export type { QwenEditVariantGraph } from "./qwen-edit-variants.ts";
export { compileNativeHighRefs, nativeHighWorkflowTemplate, NATIVE_HIGH_CLOUD_CASES, nativeHighVerifiedCase, validateNativeHighBinaryMask, validateNativeHighArtifacts, nativeHighCloudApi, validateNativeHighCloudPrompt } from "./qwen-edit-native-high-refs.ts";
import type { Estimate, PipelineId, SubmitInputs, SubmitOutput, Tier } from "@acp/contract";
import type {
  AdapterCapabilities,
  AdapterHealth,
  AdapterRunContext,
  AdapterRunResult,
  AdapterRecoveryResult,
  ExecutionAdapter,
} from "@acp/sdk";
import {
  buildQwenEditGraph,
  type QwenEditCompileResult,
  type QwenEditEffectiveConfig,
  type QwenEditInputs,
} from "./qwen-edit.ts";
export {
  buildQwenEditGraph,
  type QwenEditCompileResult,
  type QwenEditEffectiveConfig,
  type QwenEditInputs,
};
export { validateDepthExecution } from './depth.ts';
import { buildH3VideoGraph } from "./h3-video.ts";
import { inspectImageBytes, inspectVideoBytes } from "./inspect.ts";
import { comfyPromptHash, verifyComfyRecoveryOwnership } from "./recovery-proof.ts";

/**
 * @acp/adapter-comfyui
 * ---------------------
 * A thin client over the ComfyUI *classic* (non-beta) HTTP API:
 *   - POST  /prompt            enqueue a prompt graph
 *   - GET   /history/{id}      poll run state (WS /ws progress is optional;
 *                               we degrade to polling, per design)
 *   - GET   /view?filename=     fetch a produced artifact
 *   - GET   /system_stats       read-only health probe
 *   - GET   /openapi.json       read-only schema probe
 *
 * It deliberately does NOT depend on the beta @comfyorg/sdk.
 *
 * IMPORTANT (MVP): this adapter is implemented but NOT wired as the default
 * backend. The runtime selects @acp/adapter-mock for E2E. The bundled workflow
 * templates are ComfyUI *UI-export* graphs (nodes/links format); compiling them
 * to the flat `/prompt` API graph is intentionally NOT implemented in this MVP
 * (see docs/failure-ledger.md). `run()` therefore fails fast with an explicit,
 * fixable error rather than silently doing nothing.
 */

const __dirname = dirname(fileURLToPath(import.meta.url));
const RESOURCES_DIR = join(__dirname, "..", "resources");

export const COMFYUI_DEFAULT_BASE_URL = machineNetwork({}).comfyUrl;

export interface ComfyViewQuery {
  filename: string;
  subfolder?: string;
  type?: string;
}

export interface ComfyHealth {
  ok: boolean;
  baseUrl: string;
  status: number;
  system_stats?: unknown;
  error?: string;
}

export interface ComfySchemaProbe {
  ok: boolean;
  baseUrl: string;
  status: number;
  title?: string;
  pathCount?: number;
  error?: string;
}

const comfyCacheKeys = new WeakMap<typeof fetch, Map<string, object>>();

export class ComfyClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(baseUrl: string = COMFYUI_DEFAULT_BASE_URL, fetchImpl: typeof fetch = fetch) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.fetchImpl = fetchImpl;
  }

  /** Managed diagnostic/snapshot reads for persistent SOP executors. */
  async snapshot(path:"object_info"|"queue"|"history"|`history/${string}`):Promise<Record<string,any>> {
    const response=await this.fetchImpl(`${this.baseUrl}/${path}`,{signal:AbortSignal.timeout(30000)});
    if(!response.ok)throw new PlatformError("COMFY_UNAVAILABLE",`ComfyUI ${path} HTTP ${response.status}`,"核查受管后端。",503);
    return await response.json() as Record<string,any>;
  }

  /**
   * One object per (transport, base URL): the key for caches of read-only facts about this ComfyUI (its node catalog, see `loadSiteCatalog`). The Runtime builds
   * a client per call, so a cache keyed by the client itself would never hit.
   */
  siteCacheKey(): object {
    let byUrl = comfyCacheKeys.get(this.fetchImpl);
    if (!byUrl) { byUrl = new Map(); comfyCacheKeys.set(this.fetchImpl, byUrl); }
    let key = byUrl.get(this.baseUrl);
    if (!key) { key = {}; byUrl.set(this.baseUrl, key); }
    return key;
  }

  /**
   * The definition of one node type (`GET /object_info/<type>`), null when this ComfyUI does not have it (it answers 200 with `{}`). The same shape a RunningHub client
   * returns, so the site compiler can check a graph against the local node catalog. Read-only; a missing or unreadable ComfyUI throws COMFY_UNAVAILABLE.
   */
  async getNodeDefinition(type: string): Promise<{ input?: Record<string, unknown>; output?: unknown[] } | null> {
    if (typeof type !== "string" || !type || type.length > 256 || /[\x00-\x1f/\\]/.test(type)) throw new PlatformError("VALIDATION_FAILED", "节点类型名不合法", "使用 ComfyUI 的节点类名。", 422);
    let response: Response;
    try { response = await this.fetchImpl(`${this.baseUrl}/object_info/${encodeURIComponent(type)}`, { signal: AbortSignal.timeout(20_000) }); }
    catch (error) { throw new PlatformError("COMFY_UNAVAILABLE", `无法连接本机 ComfyUI 读取节点 ${type}：${error instanceof Error ? error.message : String(error)}`, "检查本机 ComfyUI 是否在运行。", 503); }
    if (!response.ok) throw new PlatformError("COMFY_UNAVAILABLE", `本机 ComfyUI 读取节点 ${type} 返回 HTTP ${response.status}`, "检查本机 ComfyUI 服务。", 503);
    const payload = await response.json() as Record<string, unknown>;
    const definition = payload && typeof payload === "object" && Object.hasOwn(payload, type) ? payload[type] : null;
    return definition && typeof definition === "object" && !Array.isArray(definition) ? definition as { input?: Record<string, unknown>; output?: unknown[] } : null;
  }

  /** Read-only health probe. Never triggers generation. */
  async health(): Promise<ComfyHealth> {
    try {
      const res = await this.fetchImpl(`${this.baseUrl}/system_stats`, { method: "GET" });
      const text = await res.text();
      let stats: unknown;
      try {
        stats = text ? JSON.parse(text) : undefined;
      } catch {
        stats = text;
      }
      return { ok: res.ok, baseUrl: this.baseUrl, status: res.status, system_stats: stats };
    } catch (e: any) {
      return {
        ok: false,
        baseUrl: this.baseUrl,
        status: 0,
        error: e?.message ?? String(e),
      };
    }
  }

  /** Read-only OpenAPI schema probe. Never triggers generation. */
  async openapi(): Promise<ComfySchemaProbe> {
    try {
      const res = await this.fetchImpl(`${this.baseUrl}/openapi.json`, { method: "GET" });
      const text = await res.text();
      let doc: any;
      try {
        doc = text ? JSON.parse(text) : {};
      } catch {
        doc = {};
      }
      const paths = doc && typeof doc === "object" && doc.paths ? Object.keys(doc.paths) : [];
      return {
        ok: res.ok,
        baseUrl: this.baseUrl,
        status: res.status,
        title: doc?.info?.title,
        pathCount: paths.length,
      };
    } catch (e: any) {
      return {
        ok: false,
        baseUrl: this.baseUrl,
        status: 0,
        error: e?.message ?? String(e),
      };
    }
  }

  /** Enqueue an already-compiled API-format prompt graph. */
  async enqueue(promptGraph: Record<string, unknown>, clientId: string): Promise<{ prompt_id: string; number?: number }> {
    assertKreaRequiredLoras(promptGraph);
    const res = await this.fetchImpl(`${this.baseUrl}/prompt`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: promptGraph, client_id: clientId }),
    });
    if (!res.ok) {
      const body = await res.text();
      throw new PlatformError(
        "ADAPTER_UNAVAILABLE",
        `ComfyUI /prompt rejected the request (HTTP ${res.status}): ${body.slice(0, 500)}`,
        "Verify ComfyUI is healthy and the compiled API graph still matches /object_info.",
        res.status,
      );
    }
    const result = (await res.json()) as { prompt_id?: string; number?: number };
    if (!result.prompt_id) {
      throw new PlatformError(
        "ADAPTER_UNAVAILABLE",
        "ComfyUI /prompt returned no prompt_id.",
        "Inspect the ComfyUI response and server logs before retrying.",
        502,
      );
    }
    return { prompt_id: result.prompt_id, number: result.number };
  }

  /** Cancel only this prompt: delete it if queued; interrupt only if it is active. */
  async cancelPrompt(promptId: string): Promise<void> {
    const queueRes = await this.fetchImpl(`${this.baseUrl}/queue`, { method: "GET" });
    if (!queueRes.ok) {
      throw new PlatformError(
        "ADAPTER_UNAVAILABLE",
        `ComfyUI /queue failed during cancellation (HTTP ${queueRes.status})`,
        "Reconcile the prompt history before retrying.",
        queueRes.status,
      );
    }
    const queue = (await queueRes.json()) as { queue_running?: unknown[]; queue_pending?: unknown[] };
    const containsPrompt = (items: unknown[] | undefined) =>
      (items ?? []).some((item) => Array.isArray(item) && item.some((value) => value === promptId));

    if (containsPrompt(queue.queue_pending)) {
      const deleteRes = await this.fetchImpl(`${this.baseUrl}/queue`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ delete: [promptId] }),
      });
      if (!deleteRes.ok) {
        throw new PlatformError(
          "ADAPTER_UNAVAILABLE",
          `ComfyUI queue delete failed (HTTP ${deleteRes.status})`,
          "The prompt may remain queued; inspect /queue before retrying.",
          deleteRes.status,
        );
      }
      return;
    }

    if (containsPrompt(queue.queue_running)) {
      const interruptRes = await this.fetchImpl(`${this.baseUrl}/interrupt`, { method: "POST" });
      if (!interruptRes.ok) {
        throw new PlatformError(
          "ADAPTER_UNAVAILABLE",
          `ComfyUI /interrupt failed (HTTP ${interruptRes.status})`,
          "The prompt may continue running; reconcile its history before retrying.",
          interruptRes.status,
        );
      }
    }
  }

  /** Poll /history/{id} until a terminal state appears (WS degraded to polling). */
  async pollHistory(
    promptId: string,
    opts: { timeoutMs?: number; intervalMs?: number; signal?: AbortSignal; prompt?:Record<string,unknown>; progress?:(activity:ComfyProgress)=>void; clientId?:string } = {},
  ): Promise<Record<string, unknown>> {
    const timeoutMs = opts.timeoutMs ?? 600_000;
    const intervalMs = opts.intervalMs ?? 1000;
    const address=new URL('/ws',this.baseUrl);address.protocol=address.protocol==='https:'?'wss:':'ws:';address.searchParams.set('clientId',opts.clientId??'');
    const watch=opts.progress&&opts.clientId?watchComfyProgress(address.href,promptId,opts.prompt??{},opts.progress):null;
    try {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (opts.signal?.aborted) {
        try {
          await this.cancelPrompt(promptId);
        } catch {
          // Abort remains authoritative; interrupt is best-effort and may only
          // affect ComfyUI's current execution rather than a queued prompt.
        }
        throw new PlatformError("TASK_NOT_RUNNABLE", "Cancelled while polling", "Re-submit a new task.", 499);
      }
      let res: Response;
      try {
        res = await this.fetchImpl(`${this.baseUrl}/history/${encodeURIComponent(promptId)}`, { method: "GET" });
      } catch (error) {
        throw new PlatformError("COMFY_UNAVAILABLE", `ComfyUI 在执行 prompt ${promptId} 时断开：${error instanceof Error ? error.message : String(error)}`, "检查本地后端崩溃日志；后端恢复后由用户重试该任务。", 503);
      }
      if (res.ok) {
        const doc = (await res.json()) as Record<string, unknown>;
        const entry = doc[promptId] as Record<string, unknown> | undefined;
        if (entry) {
          const status = entry.status as { status_str?: string; completed?: boolean; messages?: unknown[] } | undefined;
          if (status?.status_str === "error") {
            throw new PlatformError(
              "ADAPTER_UNAVAILABLE",
              `ComfyUI execution failed for prompt ${promptId}.`,
              "Inspect ComfyUI history/status messages and fix the workflow or model assets.",
              502,
            );
          }
          if (status?.completed || entry.outputs) return entry;
        }
      }
      await new Promise((r) => setTimeout(r, intervalMs));
    }
    throw new PlatformError("ADAPTER_UNAVAILABLE", "Timed out waiting for ComfyUI history", "Increase timeout or check the ComfyUI queue.", 504);
    } finally {watch?.stop();}
  }

  /** GET /view?filename=... to download a produced artifact. */
  async fetchView(q: ComfyViewQuery, signal?: AbortSignal): Promise<{ kind: string; bytes: Uint8Array }> {
    const params = new URLSearchParams({ filename: q.filename });
    if (q.subfolder) params.set("subfolder", q.subfolder);
    if (q.type) params.set("type", q.type);
    const res = await this.fetchImpl(`${this.baseUrl}/view?${params.toString()}`, { method: "GET", signal });
    if (!res.ok) {
      throw new PlatformError("ADAPTER_UNAVAILABLE", `ComfyUI /view failed (HTTP ${res.status})`, "Verify the artifact filename returned in history.", res.status);
    }
    const kind = res.headers.get("content-type") ?? "application/octet-stream";
    return { kind, bytes: new Uint8Array(await res.arrayBuffer()) };
  }

  /** POST /upload/image to stage an input asset for a LoadImage node. */
  async uploadImage(bytes: Uint8Array, filename: string): Promise<{ name: string; subfolder: string; type: string }> {
    const form = new FormData();
    form.append("image", new Blob([bytes as unknown as Blob], { type: "image/png" }), filename);
    form.append("type", "input");
    form.append("overwrite", "true");
    const res = await this.fetchImpl(`${this.baseUrl}/upload/image`, { method: "POST", body: form });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new PlatformError(
        "ADAPTER_UNAVAILABLE",
        `ComfyUI /upload/image rejected the input (HTTP ${res.status}): ${body.slice(0, 300)}`,
        "Verify ComfyUI is healthy and the bytes are a valid image.",
        res.status,
      );
    }
    const out = (await res.json()) as { name?: string; subfolder?: string; type?: string };
    if (!out.name) {
      throw new PlatformError("ADAPTER_UNAVAILABLE", "ComfyUI /upload/image returned no image name.", "Inspect the upload response.", 502);
    }
    return { name: out.name, subfolder: out.subfolder ?? "", type: out.type ?? "input" };
  }

  /** Stage a typed workflow file under ComfyUI input, never a caller disk path.
   * The stock /upload/image handler saves multipart bytes for audio/video too;
   * the matching LoadAudio/LoadVideo input combo then validates consumption.
   */
  async uploadWorkflowFile(bytes: Uint8Array, filename: string, mime: string): Promise<{ name: string; subfolder: string; type: "input" }> {
    if (!WORKFLOW_FILE_EXTENSIONS[mime] || !bytes.length || !safeArtifactFilename(filename)) throw new PlatformError("VALIDATION_FAILED", "工作流文件类型或文件名不合法", "使用声明类型的真实素材，不填写本机绝对路径。", 422);
    validateWorkflowArtifact(bytes, mime, filename);
    const form = new FormData(); form.append("image", new Blob([bytes as unknown as Blob], { type: mime }), filename);
    form.append("type", "input"); form.append("overwrite", "true");
    const response = await this.fetchImpl(`${this.baseUrl}/upload/image`, { method: "POST", body: form, signal: AbortSignal.timeout(30_000) });
    if (!response.ok) throw new PlatformError("COMFY_UNAVAILABLE", `工作流文件上传失败 HTTP ${response.status}`, "保留原输入，检查本地 ComfyUI。", 502);
    const out = await response.json() as { name?: string; subfolder?: string; type?: string };
    const subfolder = String(out.subfolder ?? "").replace(/\\/g, "/");
    if (!safeArtifactFilename(out.name) || out.type !== "input" || !safeArtifactSubfolder(subfolder)) {
      throw new PlatformError("GRAPH_INVALID", "上传回执不是合法的 input 目录路径", "拒绝消费异常文件路径，核对本地上传回执。", 502);
    }
    validateWorkflowArtifact(bytes, mime, out.name);
    return { name: out.name, subfolder, type: "input" };
  }

  /** POST /upload/audio to stage a reference audio asset for an H3 ref_audios slot. */
  async uploadAudio(bytes: Uint8Array, filename: string): Promise<{ name: string; subfolder: string; type: string }> {
    const form = new FormData();
    form.append("audio", new Blob([bytes as unknown as Blob], { type: "audio/wav" }), filename);
    form.append("type", "input");
    form.append("overwrite", "true");
    const res = await this.fetchImpl(`${this.baseUrl}/upload/audio`, { method: "POST", body: form });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new PlatformError(
        "ADAPTER_UNAVAILABLE",
        `ComfyUI /upload/audio rejected the input (HTTP ${res.status}): ${body.slice(0, 300)}`,
        "Verify ComfyUI is healthy and the bytes are a valid audio file.",
        res.status,
      );
    }
    const out = (await res.json()) as { name?: string; subfolder?: string; type?: string };
    if (!out.name) {
      throw new PlatformError("ADAPTER_UNAVAILABLE", "ComfyUI /upload/audio returned no audio name.", "Inspect the upload response.", 502);
    }
    return { name: out.name, subfolder: out.subfolder ?? "", type: out.type ?? "input" };
  }
}

export interface ComfyOutputImage {
  filename: string;
  subfolder?: string;
  type?: string;
}

/** Extract the first image descriptor from a terminal /history entry. */
export function firstOutputImage(historyEntry: Record<string, unknown>): ComfyOutputImage {
  const outputs = historyEntry.outputs as Record<string, { images?: ComfyOutputImage[] }> | undefined;
  if (outputs) {
    for (const output of Object.values(outputs)) {
      const image = output.images?.[0];
      if (image?.filename) return image;
    }
  }
  throw new PlatformError(
    "ADAPTER_UNAVAILABLE",
    "ComfyUI completed without an image artifact in history outputs.",
    "Verify the graph terminates in SaveImage and inspect /history for the prompt.",
    502,
  );
}

/**
 * First produced video (VHS_VideoCombine reports under "gifs"; newer builds under
 * "videos"). We inspect the ACTUAL history outputs, not a file extension. If the
 * graph only returned a latent (safetensors) and no decodable video, raise a
 * fixable H3_OUTPUT_LATENT error instead of guessing by extension.
 */
export function firstOutputVideo(historyEntry: Record<string, unknown>): ComfyOutputImage {
  const outputs = historyEntry.outputs as Record<string, { gifs?: ComfyOutputImage[]; videos?: ComfyOutputImage[]; images?: ComfyOutputImage[]; animated?: boolean[] }> | undefined;
  let hasLatent = false;
  if (outputs) {
    for (const output of Object.values(outputs)) {
      const nativeVideo = output.animated?.[0] === true && /\.(mp4|webm|mov|mkv)$/i.test(output.images?.[0]?.filename ?? "") ? output.images?.[0] : undefined;
      const video = output.gifs?.[0] ?? output.videos?.[0] ?? nativeVideo;
      if (video?.filename) return video;
      // an "images" entry whose filename ends in .safetensors is a raw latent
      const img = output.images?.[0];
      if (img?.filename && /\.safetensors$/i.test(img.filename)) hasLatent = true;
    }
  }
  if (hasLatent) {
    throw new PlatformError(
      "H3_OUTPUT_LATENT",
      "ComfyUI returned only a raw latent (safetensors), not a decoded video.",
      "The H3 workflow must end in VAEDecode + VHS_VideoCombine (or SaveVideo); add a latent-decode post step.",
      502,
    );
  }
  throw new PlatformError(
    "ADAPTER_UNAVAILABLE",
    "ComfyUI completed without a video artifact in history outputs.",
    "Verify the graph terminates in VHS_VideoCombine and inspect /history for the prompt.",
    502,
  );
}

/** Load a bundled workflow template (UI-export JSON) by file name. */
export function loadWorkflowTemplate(fileName: string): unknown {
  const p = join(RESOURCES_DIR, fileName);
  return JSON.parse(readFileSync(p, "utf8"));
}

export const WORKFLOW_TEMPLATES = [
  "krea2_turbo_t2i_i2i.json",
  "qwen_image_2_1_image_edit.json",
] as const;

/**
 * ---------------------------------------------------------------------------
 * Krea T2I classic-API graph compilation (dry-run only).
 *
 * The node chain below mirrors a proven working graph layout.
 * We build the flat `/prompt` API graph (node_id -> {class_type, inputs});
 * link references are [node_id, output_index]. LoRA file names live in an
 * INTERNAL mapping table and NEVER cross the public surface.
 * ---------------------------------------------------------------------------
 */

/** Internal semantic asset_id -> ComfyUI LoRA file name. NOT public. */
const LORA_FILES: Record<string, string> = {
  ...Object.fromEntries(KREA_REQUIRED_LORAS.map(lora => [lora.asset_id, join("krea", lora.file)])),
  "krea.character_card": join("krea", "Krea2_Character_Design_4-View_V1.safetensors"),
  "krea.fqwz_portrait": join("krea", "krea2-Cc风情万种-人像.safetensors"),
  "krea.fqwz_style": join("krea", "krea2-Cc风情万种-风格.safetensors"),
  "krea.realism": join("krea", "krea2_realism_lora.safetensors"),
  "krea.phone": join("krea", "phone_photography_2025_krea2.safetensors"),
  "krea.filterbypass": join("krea", "krea2filterbypass3.safetensors"),
};

export const KREA_DEFAULT_LORAS = [...KREA_REQUIRED_LORAS.map(({ asset_id, strength }) => ({ asset_id, strength })), { asset_id: "krea.fqwz_style", strength: 0.5 }];

/** Proven default negative prompt for Krea2 Turbo. */
export const KREA_DEFAULT_NEGATIVE =
  "low quality, blurry, distorted, watermark, text, deformed, bad anatomy, extra limbs, unrealistic, ugly, pixelated, noisy, jpeg artifacts";

const [KREA_DEFAULT_WIDTH, KREA_DEFAULT_HEIGHT] = localImageDefaultSize();
const KREA_STEPS = 8;
const KREA_CFG = 1.0;

export interface KreaEffectiveConfig {
  seed: number;
  width: number;
  height: number;
  steps: number;
  cfg: number;
  lora_asset_ids: string[];
  character_card_template_sha256?: string;
}

export interface KreaCompileResult {
  graph: Record<string, { class_type: string; inputs: Record<string, unknown> }>;
  effective_config: KreaEffectiveConfig;
}

interface KreaInputs {
  text?: string;
  negative_prompt?: string;
  width?: number;
  height?: number;
  seed?: number;
  lora_stack?: { asset_id: string; strength: number }[];
  card_style?: string;
}

/** Resolve a semantic profile_ref into an internal LoRA file name (or null). */
function resolveProfileLora(profileRef?: string): string | null {
  if (!profileRef) return null;
  if (profileRef === "krea.filterbypass" || profileRef === "krea.turbo") return null; // both use base node 50
  const file = LORA_FILES[profileRef];
  if (!file) {
    throw new PlatformError(
      "VALIDATION_FAILED",
      `Unknown profile_ref "${profileRef}".`,
      `Supported profiles: ${Object.keys(LORA_FILES).join(", ")}.`,
      400,
    );
  }
  return file;
}

/**
 * Pure function: build the Krea2 Turbo T2I API graph from semantic inputs.
 * Throws PlatformError(VALIDATION_FAILED) on unknown lora asset_id / bad dims.
 */
export function buildKreaT2IGraph(
  inputs: KreaInputs,
  profileRef?: string,
): KreaCompileResult {
  const width = inputs.width ?? (profileRef === "krea.character_card" ? 1536 : KREA_DEFAULT_WIDTH);
  const height = inputs.height ?? (profileRef === "krea.character_card" ? 864 : KREA_DEFAULT_HEIGHT);
  if (!Number.isInteger(width) || width <= 0 || width > 8192) {
    throw new PlatformError("VALIDATION_FAILED", `width must be a positive integer (<=8192), got ${inputs.width}.`, "Set parameters.width to a positive integer.", 400);
  }
  if (!Number.isInteger(height) || height <= 0 || height > 8192) {
    throw new PlatformError("VALIDATION_FAILED", `height must be a positive integer (<=8192), got ${inputs.height}.`, "Set parameters.height to a positive integer.", 400);
  }
  const seed = inputs.seed ?? 0;
  if (!Number.isInteger(seed) || seed < 0 || seed > 2 ** 32 - 1) {
    throw new PlatformError("VALIDATION_FAILED", `seed must be an integer in [0, 2^32-1], got ${inputs.seed}.`, "Set parameters.seed to a non-negative 32-bit integer.", 400);
  }
  const description = (inputs.text ?? "").trim();
  let prompt = description;
  let cardTemplateSha: string | undefined;
  if (profileRef === "krea.character_card") {
    const raw = readFileSync(join(__dirname, "../../../.agents/skills/image-edit-forge/references/character-card-fixed-v1.json"));
    const fixed = JSON.parse(raw.toString("utf8")) as { profile: string; krea_prompt: string };
    if (fixed.profile !== "character-card-v1") throw new Error("Character-card fixed profile identity differs");
    prompt = fixed.krea_prompt.replace("{description}", description).replace("{style}", inputs.card_style ?? "realistic studio photography");
    cardTemplateSha = createHash("sha256").update(raw).digest("hex");
  }
  if (!description) {
    throw new PlatformError("VALIDATION_FAILED", "text-to-image requires a non-empty inputs.text.", "Provide inputs.text.", 400);
  }
  const negative = inputs.negative_prompt ?? KREA_DEFAULT_NEGATIVE;

  const lora_asset_ids: string[] = [];
  const graph: KreaCompileResult["graph"] = {};

  // Backbone loaders.
  graph["2"] = { class_type: "UNETLoader", inputs: { unet_name: "krea2_turbo_bf16.safetensors", weight_dtype: "default" } };
  graph["3"] = { class_type: "CLIPLoader", inputs: { clip_name: "qwen3vl_4b_fp8_scaled.safetensors", type: "krea2", device: "default" } };
  graph["4"] = { class_type: "VAELoader", inputs: { vae_name: "qwen_image_vae.safetensors" } };

  // The installed Krea Turbo quantized model produces valid output directly.
  // Its legacy filter-bypass LoRA fails in the current ComfyUI weight adapter;
  // keep that path only for profiles that explicitly require the older chain.
  const useBaseLora = Boolean(profileRef && !["krea.turbo", "krea.character_card"].includes(profileRef) && !KREA_REQUIRED_LORAS.some(lora => lora.asset_id === profileRef));
  if (useBaseLora) {
    graph["50"] = {
      class_type: "LoraLoader",
      inputs: { model: ["2", 0], clip: ["3", 0], lora_name: LORA_FILES["krea.filterbypass"], strength_model: 1.0, strength_clip: 1.0 },
    };
  }
  let lastModel = useBaseLora ? "50" : "2";
  let lastClip = useBaseLora ? "50" : "3";
  let lastClipOutput = useBaseLora ? 1 : 0;
  let nextId = 51;

  // profile_ref -> one optional profile LoRA chained after the selected base.
  const profileFile = resolveProfileLora(profileRef);
  if (profileFile && !KREA_REQUIRED_LORAS.some(lora => lora.asset_id === profileRef)) {
    const id = String(nextId++);
    graph[id] = { class_type: "LoraLoader", inputs: { model: [lastModel, 0], clip: [lastClip, lastClipOutput], lora_name: profileFile, strength_model: 1.0, strength_clip: 1.0 } };
    lora_asset_ids.push(profileRef!);
    lastModel = id;
    lastClip = id;
    lastClipOutput = 1;
  }

  // parameters.lora_stack -> chained LoRAs. Unknown asset_id = hard error.
  for (const entry of [...KREA_DEFAULT_LORAS.map(lora => inputs.lora_stack?.find(entry => entry.asset_id === lora.asset_id) ?? lora), ...(inputs.lora_stack ?? []).filter(lora => !KREA_DEFAULT_LORAS.some(defaultLora => defaultLora.asset_id === lora.asset_id))]) {
    const file = LORA_FILES[entry.asset_id];
    if (!file) {
      throw new PlatformError(
        "VALIDATION_FAILED",
        `Unknown lora asset_id "${entry.asset_id}".`,
        `Supported lora asset_ids: ${Object.keys(LORA_FILES).join(", ")}.`,
        400,
      );
    }
    const id = String(nextId++);
    graph[id] = { class_type: "LoraLoader", inputs: { model: [lastModel, 0], clip: [lastClip, lastClipOutput], lora_name: file, strength_model: entry.strength, strength_clip: entry.strength } };
    lora_asset_ids.push(entry.asset_id);
    lastModel = id;
    lastClip = id;
    lastClipOutput = 1;
  }

  // Text encodes clip from the final chained CLIP output.
  graph["6"] = { class_type: "CLIPTextEncode", inputs: { clip: [lastClip, lastClipOutput], text: prompt } };
  graph["7"] = { class_type: "CLIPTextEncode", inputs: { clip: [lastClip, lastClipOutput], text: negative } };
  graph["9"] = { class_type: "EmptyLatentImage", inputs: { width, height, batch_size: 1 } };
  graph["16"] = {
    class_type: "KSampler",
    inputs: {
      model: [lastModel, 0],
      positive: ["6", 0],
      negative: ["7", 0],
      latent_image: ["9", 0],
      seed,
      steps: KREA_STEPS,
      cfg: KREA_CFG,
      sampler_name: "euler",
      scheduler: "simple",
      denoise: 1.0,
    },
  };
  graph["17"] = { class_type: "VAEDecode", inputs: { samples: ["16", 0], vae: ["4", 0] } };
  graph["18"] = { class_type: "SaveImage", inputs: { images: ["17", 0], filename_prefix: "acp" } };

  return { graph, effective_config: { seed, width, height, steps: KREA_STEPS, cfg: KREA_CFG, lora_asset_ids, ...(cardTemplateSha ? { character_card_template_sha256: cardTemplateSha } : {}) } };
}

export interface ObjectInfoValidation {
  ok: boolean;
  missing_class_types: string[];
  missing_input_keys: string[];
  checked: number;
}

/**
 * Read-only validation against GET /object_info. Verifies every class_type in
 * the graph exists on the server and that required input keys are present.
 * Never POSTs. Accepts an injectable fetch for offline/mock testing.
 */
export async function validateAgainstObjectInfo(
  graph: KreaCompileResult["graph"],
  baseUrl: string = COMFYUI_DEFAULT_BASE_URL,
  fetchImpl: typeof fetch = fetch,
  scope: "all" | "graph" = "all",
): Promise<ObjectInfoValidation> {
  const root = `${baseUrl.replace(/\/+$/, "")}/object_info`;
  let objectInfo: Record<string, any> = {};
  if (scope === "graph") {
    for (const classType of new Set(Object.values(graph).map((node) => node.class_type))) {
      const res = await fetchImpl(`${root}/${encodeURIComponent(classType)}`, { method: "GET" });
      if (!res.ok) throw new PlatformError("ADAPTER_UNAVAILABLE", `GET /object_info/${classType} failed (HTTP ${res.status})`, "Check the installed ComfyUI node definition.", res.status);
      Object.assign(objectInfo, await res.json());
    }
  } else {
    const res = await fetchImpl(root, { method: "GET" });
    if (!res.ok) throw new PlatformError("ADAPTER_UNAVAILABLE", `GET /object_info failed (HTTP ${res.status})`, "Is ComfyUI up?", res.status);
    objectInfo = (await res.json()) as Record<string, any>;
  }
  const missing_class_types: string[] = [];
  const missing_input_keys: string[] = [];
  let checked = 0;
  for (const [, node] of Object.entries(graph)) {
    checked++;
    const def = objectInfo[node.class_type];
    if (!def) {
      missing_class_types.push(node.class_type);
      continue;
    }
    const allowedKeys = new Set<string>();
    const addDynamicChildren = (key: string, descriptor: unknown, depth = 0) => {
      if (depth > 16) throw new PlatformError("GRAPH_INVALID", "动态工作流控件嵌套过深", "简化动态参数。", 422);
      allowedKeys.add(key);
      if (!Array.isArray(descriptor) || descriptor[0] !== "COMFY_DYNAMICCOMBO_V3") return;
      const options = descriptor[1]?.options;
      const selected = Array.isArray(options) ? options.find((option: { key?: string }) => option.key === node.inputs[key]) : undefined;
      for (const section of [selected?.inputs?.required, selected?.inputs?.optional]) {
        for (const [name, child] of Object.entries(section ?? {})) addDynamicChildren(`${key}.${name}`, child, depth + 1);
      }
    };
    for (const section of [def?.input?.required, def?.input?.optional] as (Record<string, unknown> | undefined)[]) {
      if (section && typeof section === "object") {
        for (const [key, descriptor] of Object.entries(section)) {
          if (Array.isArray(descriptor) && descriptor[0] === "COMFY_AUTOGROW_V3") {
            const template = descriptor[1]?.template;
            const names: string[] = Array.isArray(template?.names) ? template.names
              : typeof template?.prefix === "string" && Number.isInteger(template?.max) && template.max <= 256
                ? Array.from({ length: template.max }, (_, index) => `${template.prefix}${index}`) : [];
            for (const child of names) allowedKeys.add(`${key}.${child}`);
          } else addDynamicChildren(key, descriptor);
        }
      }
    }
    for (const providedKey of Object.keys(node.inputs)) {
      if (!allowedKeys.has(providedKey)) {
        missing_input_keys.push(`${node.class_type}:${providedKey}`);
      }
    }
  }
  return { ok: missing_class_types.length === 0 && missing_input_keys.length === 0, missing_class_types, missing_input_keys, checked };
}

export interface ComfyUIAdapterOptions {
  /** Explicit safety gate. Defaults to false even when the adapter is selected. */
  generationEnabled?: boolean;
  /** Validate the compiled graph against live GET /object_info before enqueue. */
  validateObjectInfo?: boolean;
  timeoutMs?: number;
  /** Injectable transport used only by deterministic adapter tests. */
  fetchImpl?: typeof fetch;
  /**
   * Resolve a registered Material v2 id to its raw bytes + mime. Wired by the
   * Runtime Host (Material Registry v2) so image-edit / video can stage input
   * assets to ComfyUI. Without it, pipelines needing input materials fail.
   */
  materialResolver?: (materialId: string) => Promise<{ bytes: Uint8Array; mime: string }>;
}

/** Build a ComfyUI LoadImage image name from an upload/upload result. */
function loadImageName(upload: { name: string; subfolder: string }): string {
  return upload.subfolder ? `${upload.subfolder}/${upload.name}` : upload.name;
}

/**
 * ComfyUI ExecutionAdapter. Implements the port so the Runtime can select it.
 * Krea T2I is compiled from the public semantic contract into an API graph.
 * Real execution requires an explicit generationEnabled option.
 */
export class ComfyUIAdapter implements ExecutionAdapter {
  readonly id = "comfyui";
  readonly supportedPipelines: readonly PipelineId[] = ["text-to-image", "image-to-image", "image-edit", "reference-assets-to-video"];
  readonly capabilities: AdapterCapabilities = {
    supportedPipelines: ["text-to-image", "image-to-image", "image-edit", "reference-assets-to-video"],
    executionMode: "local",
    inputFormat: "graph_json",
    supportsCancel: true,
    supportsProgress: true,
    estimatedCostCoins: 0,
  };
  private readonly client: ComfyClient;
  private readonly baseUrl: string;
  private readonly generationEnabled: boolean;
  private readonly validateObjectInfo: boolean;
  private readonly timeoutMs: number;
  private readonly videoTimeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private materialResolver: ComfyUIAdapterOptions["materialResolver"];

  constructor(baseUrl: string = COMFYUI_DEFAULT_BASE_URL, options: ComfyUIAdapterOptions = {}) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.client = new ComfyClient(baseUrl, this.fetchImpl);
    this.generationEnabled = options.generationEnabled ?? false;
    this.validateObjectInfo = options.validateObjectInfo ?? true;
    this.timeoutMs = options.timeoutMs ?? 600_000;
    this.videoTimeoutMs = options.timeoutMs ?? LOCAL_VIDEO_TIMEOUT_MS;
    this.materialResolver = options.materialResolver;
  }

  /** Runtime Host wires the Material v2 byte resolver after construction. */
  attachMaterialResolver(fn: NonNullable<ComfyUIAdapterOptions["materialResolver"]>): void {
    this.materialResolver = fn;
  }

  /** Read-only health probe returning standardized AdapterHealth. */
  async health(): Promise<AdapterHealth> {
    const raw = await this.client.health();
    let vramFreeMb: number | undefined;
    const stats = raw.system_stats as { devices?: Array<{ torch_vram_free?: number; vram_free?: number }> } | undefined;
    if (stats?.devices && stats.devices.length > 0) {
      const dev = stats.devices[0];
      const rawBytes = dev?.torch_vram_free ?? dev?.vram_free;
      if (typeof rawBytes === "number") {
        vramFreeMb = Math.round(rawBytes / (1024 * 1024));
      }
    }
    return {
      ok: raw.ok,
      status: raw.status,
      backendId: this.id,
      vramFreeMb,
      error: raw.error,
      details: {
        baseUrl: raw.baseUrl,
        system_stats: raw.system_stats,
      },
    };
  }

  /** Dry-run compile. Never submits. image-edit uses a placeholder LoadImage. */
  compile(req: {
    pipeline: PipelineId;
    inputs?: {
      text?: string;
      first_frame?: string;
      last_frame?: string;
      ref_images?: string[];
      ref_audios?: string[];
      mask_image?: string;
      profile_ref?: string;
      workflow_id?: string;
      parameters?: KreaInputs & { resolution?: number; denoise?: number; local_video_tier?: LocalVideoTier; length?: number } & Partial<Omit<QwenEditVariantInputs, "text" | "first_frame" | "capability">> & { image_edit_capability?: ImageEditCapability };
    };
  }):
    | KreaCompileResult
    | ReturnType<typeof buildQwenEditGraph>
    | ReturnType<typeof buildQwenEditVariantGraph>
    | ReturnType<typeof buildH3VideoGraph> {
    if (req.pipeline === "text-to-image") {
      const isQwen =
        req.inputs?.workflow_id === "qwen_t2i" ||
        (typeof req.inputs?.profile_ref === "string" && req.inputs.profile_ref.includes("qwen"));
      // Qwen Image 2.1 only edits (user 2026-11-07): its text-to-image graph is gone, a request for it is refused.
      if (isQwen) throw new PlatformError("VALIDATION_FAILED", QWEN_T2I_DEPRECATED_REASON, "文生图改用 Krea 2（krea2_turbo_t2i_i2i / krea.turbo）。", 400);
      return buildKreaT2IGraph(
        {
          text: req.inputs?.text,
          negative_prompt: req.inputs?.parameters?.negative_prompt,
          width: req.inputs?.parameters?.width,
          height: req.inputs?.parameters?.height,
          seed: req.inputs?.parameters?.seed,
          lora_stack: req.inputs?.parameters?.lora_stack,
          card_style: req.inputs?.parameters?.card_style,
        },
        req.inputs?.workflow_id === "krea2_character_card" ? "krea.character_card" : req.inputs?.profile_ref,
      );
    }
    if (req.pipeline === "image-to-image") {
      const prepared = prepareQwenLoRaPrompt(req.inputs?.text ?? "", req.inputs?.parameters?.lora_stack);
      return buildQwenEditGraph({
        lora_files: loadQwenEditAssets().lora_files,
        reference_images: req.inputs?.ref_images?.map((_, index) => `acp_placeholder_ref_${index}.png`),
        first_frame: "acp_placeholder_firstframe.png",
        text: prepared.text,
        negative_prompt: req.inputs?.parameters?.negative_prompt,
        width: req.inputs?.parameters?.width,
        height: req.inputs?.parameters?.height,
        seed: req.inputs?.parameters?.seed,
        resolution: req.inputs?.parameters?.resolution,
        lora_stack: req.inputs?.parameters?.lora_stack,
      });
    }
    if (req.pipeline === "image-edit") {
      const prepared = prepareQwenLoRaPrompt(req.inputs?.text ?? "", req.inputs?.parameters?.lora_stack);
      const capability = this.imageEditVariant(req.inputs);
      if (capability) return buildQwenEditVariantGraph({
        ...loadQwenEditAssets(), capability, first_frame: "acp_placeholder_firstframe.png", text: prepared.text,
        ...this.imageEditParameters(req.inputs?.parameters, capability),
        reference_images: req.inputs?.ref_images?.map((_, index) => `acp_placeholder_ref_${index}.png`),
        mask_image: req.inputs?.mask_image ? "acp_placeholder_mask.png" : undefined,
      });
      // Dry-run / plan: stage a placeholder LoadImage name; run() uploads the
      // real material bytes and rebuilds with the real ComfyUI image name.
      return buildQwenEditGraph({
        lora_files: loadQwenEditAssets().lora_files,
        reference_images: req.inputs?.ref_images?.map((_, index) => `acp_placeholder_ref_${index}.png`),
        first_frame: "acp_placeholder_firstframe.png",
        text: prepared.text,
        negative_prompt: req.inputs?.parameters?.negative_prompt,
        width: req.inputs?.parameters?.width,
        height: req.inputs?.parameters?.height,
        seed: req.inputs?.parameters?.seed,
        resolution: req.inputs?.parameters?.resolution,
        lora_stack: req.inputs?.parameters?.lora_stack,
      });
    }
    if (req.pipeline === "reference-assets-to-video") {
      // Dry-run / plan: placeholder LoadImage names; run() uploads real materials.
      const params = (req.inputs?.parameters ?? {}) as Record<string, unknown>;
      return buildH3VideoGraph({
        first_frame: req.inputs?.first_frame || !req.inputs?.ref_images?.length && !req.inputs?.last_frame ? "acp_placeholder_firstframe.png" : undefined,
        last_frame: req.inputs?.last_frame ? "acp_placeholder_lastframe.png" : undefined,
        ref_images: req.inputs?.ref_images?.map((_, index) => `acp_placeholder_ref_${index}.png`),
        ref_audios: req.inputs?.ref_audios,
        text: req.inputs?.text,
        seed: typeof params.seed === "number" ? params.seed : undefined,
        width: typeof params.width === "number" ? params.width : undefined,
        height: typeof params.height === "number" ? params.height : undefined,
        length: typeof params.length === "number" ? params.length : undefined,
        local_video_tier: params.local_video_tier === undefined ? undefined : LocalVideoTier.parse(params.local_video_tier),
        combat: req.inputs?.profile_ref === "combat.production" || params.combat === true,
      });
    }
    throw new PlatformError(
      "VALIDATION_FAILED",
      `ComfyUI adapter does not compile pipeline '${req.pipeline}'.`,
      "Use the mock adapter for this pipeline.",
      400,
    );
  }

  estimate(req: { pipeline: PipelineId; tier: Tier; inputs: SubmitInputs; output: SubmitOutput }): Estimate {
    // Local GPU: cost ~0 (abstract credit). Egress scales with pixel count.
    const defaultW = req.inputs.profile_ref === "krea.character_card" ? 1536 : KREA_DEFAULT_WIDTH;
    const defaultH = req.inputs.profile_ref === "krea.character_card" ? 864 : KREA_DEFAULT_HEIGHT;
    const px = (req.inputs.parameters?.width ?? defaultW) * (req.inputs.parameters?.height ?? defaultH);
    const egress = Math.round((px / (1024 * 1024)) * 100) / 100; // ~1MB per megapixel PNG
    return { cost: 0, egress };
  }

  /** Inspect the original provider task; recovery never stages inputs or submits work. */
  async recoverExternalTask(taskId: string, pipeline: PipelineId, signal: AbortSignal, context: Record<string, unknown> = {}): Promise<AdapterRecoveryResult> {
    signal.throwIfAborted();
    if (!this.supportedPipelines.includes(pipeline) || context.pipeline !== pipeline || context.external_task_id !== taskId) {
      throw new PlatformError("GRAPH_CONFLICT", "原 ComfyUI 任务管线或 ID 与快照不符", "保留原任务核对，不能创建替代任务。", 409);
    }
    if (typeof context.client_id !== "string" || !context.client_id.trim() || context.comfy_base_url !== this.baseUrl ||
        typeof context.prompt_sha256 !== "string" || !/^[a-f0-9]{64}$/.test(context.prompt_sha256) || !Array.isArray(context.save_image_node_ids) ||
        context.save_image_node_ids.some((id) => typeof id !== "string" || !id) || new Set(context.save_image_node_ids).size !== context.save_image_node_ids.length) {
      throw new PlatformError("GRAPH_CONFLICT", "原 ComfyUI 任务缺少固定图证据", "保留旧快照核对，不要重新提交。", 409);
    }
    const response = await this.fetchImpl(`${this.baseUrl}/history/${encodeURIComponent(taskId)}`, { signal });
    if (!response.ok) throw new PlatformError("COMFY_UNAVAILABLE", `原任务查询失败 HTTP ${response.status}`, "保留原任务回执，等待后端恢复。", 503);
    const history = await response.json() as Record<string, Record<string, unknown>>;
    const entry = history[taskId];
    if (!entry) {
      const queueResponse = await this.fetchImpl(`${this.baseUrl}/queue`, { signal });
      if (!queueResponse.ok) throw new PlatformError("COMFY_UNAVAILABLE", `原队列查询失败 HTTP ${queueResponse.status}`, "等待后端恢复后继续查询原任务。", 503);
      const queue = await queueResponse.json() as { queue_running?: unknown[][]; queue_pending?: unknown[][] };
      const row = [...(queue.queue_running ?? []), ...(queue.queue_pending ?? [])].find((item) => item[1] === taskId);
      if (row) verifyComfyRecoveryOwnership(taskId, { prompt: row }, context, this.baseUrl);
      return { status: "pending" };
    }
    verifyComfyRecoveryOwnership(taskId, entry, context, this.baseUrl);
    const status = entry.status as { status_str?: string; completed?: boolean } | undefined;
    if (status?.status_str === "error") return { status: "failed", message: `ComfyUI execution failed for original prompt ${taskId}` };
    if (!status?.completed) return { status: "pending" };
    signal.throwIfAborted();
    const video = pipeline === "reference-assets-to-video";
    const descriptor = video ? firstOutputVideo(entry) : firstOutputImage({ ...entry, outputs: Object.fromEntries(
      (context.save_image_node_ids as string[]).map(id => [id, (entry.outputs as Record<string, unknown> | undefined)?.[id]]).filter(([, output]) => output),
    ) });
    const { kind, bytes } = await this.client.fetchView(descriptor, signal);
    signal.throwIfAborted();
    const inspected = video ? inspectVideoBytes(bytes) : inspectImageBytes(bytes);
    return { status: "succeeded", result: { kind, bytes, metadata: { ...inspected, adapter: "comfyui", pipeline, comfy_prompt_id: taskId, recovered_original_task: true } } };
  }

  private async submitGraph(ctx: AdapterRunContext, graph: Record<string, { class_type: string; inputs: Record<string, unknown> }>): Promise<{ prompt_id: string; number?: number; client_id:string }> {
    ctx.signal.throwIfAborted();
    const proof = {
      client_id: `acp-${randomUUID()}`,
      prompt_sha256: comfyPromptHash(graph),
      save_image_node_ids: Object.entries(graph).filter(([, node]) => node.class_type === "SaveImage").map(([id]) => id),
      comfy_base_url: this.baseUrl,
    };
    ctx.emit({ type: "progress", payload: { stage: "submitting_to_comfyui", ...proof } });
    const submitted = await this.client.enqueue(graph, proof.client_id);
    ctx.emit({ type: "progress", payload: { stage: "waiting_for_comfyui", external_task_id: submitted.prompt_id, ...proof } });
    return {...submitted,client_id:proof.client_id};
  }

  /** Execute one ComfyUI run through the official classic HTTP API. */
  async run(ctx: AdapterRunContext): Promise<AdapterRunResult> {
    if (!this.generationEnabled) {
      throw new PlatformError(
        "COMFY_GEN_DISABLED",
        "The ComfyUI adapter is selected, but real generation is not explicitly enabled.",
        "Set ACP_ENABLE_COMFY_GEN=1 (and ACP_ADAPTER=comfyui) for an approved local generation run.",
        501,
      );
    }

    // E02: read-only health probe before any real generation. Never silently
    // degrade to mock; if ComfyUI is unreachable, fail loudly.
    const health = await this.client.health();
    if (!health.ok) {
      throw new PlatformError(
        "COMFY_UNAVAILABLE",
        `ComfyUI at ${this.baseUrl} is not reachable (status=${health.status}, ${health.error ?? "no system_stats"}).`,
        "Start the local ComfyUI server, or run with ACP_ADAPTER=mock. We do not fall back to mock automatically.",
        503,
      );
    }

    if (ctx.pipeline === "image-edit") {
      return this.runImageEdit(ctx);
    }
    if (ctx.pipeline === "image-to-image") {
      return this.runImageToImage(ctx);
    }
    if (ctx.pipeline === "reference-assets-to-video") {
      return this.runVideo(ctx);
    }
    return this.runTextToImage(ctx);
  }

  /**
   * H3 reference-to-video: upload first_frame + reference materials, compile,
   * validate, enqueue, poll (slow encode), download and inspect the video.
   */
  private async runVideo(ctx: AdapterRunContext): Promise<AdapterRunResult> {
    const requestedAudio = (ctx.inputs as Record<string, unknown>).ref_audios;
    if (requestedAudio !== undefined && (!Array.isArray(requestedAudio) || requestedAudio.length > 3 || requestedAudio.some((id) => typeof id !== "string" || !id.trim()))) {
      throw new PlatformError("VALIDATION_FAILED", "H3参考音色须为最多3个有效素材ID，禁止截断说话人", "在ACP分镜阶段拆段或修正音色绑定。", 422);
    }
    const inputs = ctx.inputs as {
      text?: string;
      first_frame?: string;
      last_frame?: string;
      ref_images?: string[];
      profile_ref?: string;
      parameters?: Record<string, unknown>;
    };
    const firstFrameMat = (inputs.first_frame ?? "").trim();
    if (!firstFrameMat) {
      throw new PlatformError("VALIDATION_FAILED", "本地视频生成需要首帧，不支持仅参考图或仅尾帧", "连接首帧。", 400);
    }
    if (inputs.last_frame && inputs.profile_ref === "combat.production") throw new PlatformError("VALIDATION_FAILED", "战斗专用配置尚未接入尾帧", "使用标准H3档位。", 400);
    if (!this.materialResolver) {
      throw new PlatformError(
        "ADAPTER_UNAVAILABLE",
        "The ComfyUI adapter has no Material v2 resolver wired; video cannot stage inputs.",
        "Run through the Runtime Host (which wires the resolver).",
        500,
      );
    }

    ctx.emit({ type: "progress", payload: { stage: "uploading_first_frame" } });
    const firstUpload = firstFrameMat ? await this.client.uploadImage((await this.materialResolver(firstFrameMat)).bytes, "acp_firstframe.png") : null;
    const lastUpload = inputs.last_frame ? await this.client.uploadImage((await this.materialResolver(inputs.last_frame)).bytes, "acp_lastframe.png") : null;

    const refUploads: string[] = [];
    const refMats = Array.isArray(inputs.ref_images) ? inputs.ref_images.filter(Boolean) : [];
    for (let i = 0; i < refMats.length; i++) {
      const r = await this.materialResolver(refMats[i]!);
      const u = await this.client.uploadImage(r.bytes, `acp_ref_${i}.png`);
      refUploads.push(loadImageName(u));
    }

    // F01: stage 0-3 reference audio clips to /upload/audio.
    const refAudioMats: string[] = Array.isArray((inputs as Record<string, unknown>).ref_audios)
      ? ((inputs as Record<string, unknown>).ref_audios as string[])
      : [];
    const refAudioNames: string[] = [];
    for (let i = 0; i < refAudioMats.length; i++) {
      const a = await this.materialResolver(refAudioMats[i]!);
      const u = await this.client.uploadAudio(a.bytes, `acp_ref_audio_${i}.wav`);
      refAudioNames.push(u.name);
    }

    const params = inputs.parameters ?? {};
    const { graph, effective_config } = buildH3VideoGraph({
      first_frame: firstUpload ? loadImageName(firstUpload) : undefined,
      last_frame: lastUpload ? loadImageName(lastUpload) : undefined,
      ref_images: refUploads,
      ref_audios: refAudioNames,
      text: inputs.text,
      seed: typeof params.seed === "number" ? params.seed : undefined,
      width: typeof params.width === "number" ? params.width : undefined,
      height: typeof params.height === "number" ? params.height : undefined,
      length: typeof params.length === "number" ? params.length : undefined,
      local_video_tier: params.local_video_tier === undefined ? undefined : LocalVideoTier.parse(params.local_video_tier),
      combat: inputs.profile_ref === "combat.production" || params.combat === true,
    });

    ctx.emit({ type: "progress", payload: { stage: "validating_graph" } });
    if (this.validateObjectInfo) {
      await this.validateGraph(graph);
    }

    const submitted = await this.submitGraph(ctx, graph);
    const historyEntry = await this.client.pollHistory(submitted.prompt_id, { clientId:submitted.client_id, prompt:graph, progress:activity=>ctx.emit({type:"progress",payload:{stage:activity.stage,execution_activity:activity}}),
      timeoutMs: this.videoTimeoutMs,
      signal: ctx.signal,
    });
    const video = firstOutputVideo(historyEntry);
    ctx.emit({ type: "progress", payload: { stage: "downloading_artifact" } });
    const { kind, bytes } = await this.client.fetchView(video);
    const inspected = inspectVideoBytes(bytes);
    return {
      kind,
      bytes,
      metadata: { ...inspected, adapter: "comfyui", pipeline: ctx.pipeline, comfy_prompt_id: submitted.prompt_id, effective_config },
    };
  }

  /** Text-to-image (Krea or Qwen): compile, validate, enqueue, poll, download image. */
  private async runTextToImage(ctx: AdapterRunContext): Promise<AdapterRunResult> {
    const { graph, effective_config } = this.compile({
      pipeline: ctx.pipeline,
      inputs: ctx.inputs as { text?: string; profile_ref?: string; workflow_id?: string; parameters?: KreaInputs },
    });

    ctx.emit({ type: "progress", payload: { stage: "validating_graph" } });
    if (this.validateObjectInfo) {
      await this.validateGraph(graph);
    }

    const submitted = await this.submitGraph(ctx, graph);
    const historyEntry = await this.client.pollHistory(submitted.prompt_id, { clientId:submitted.client_id, prompt:graph, progress:activity=>ctx.emit({type:"progress",payload:{stage:activity.stage,execution_activity:activity}}),
      timeoutMs: this.timeoutMs,
      signal: ctx.signal,
    });
    const image = firstOutputImage(historyEntry);
    ctx.emit({ type: "progress", payload: { stage: "downloading_artifact" } });
    const { kind, bytes } = await this.client.fetchView(image);
    const inspected = inspectImageBytes(bytes);
    return { kind, bytes, metadata: { ...inspected, adapter: "comfyui", pipeline: ctx.pipeline, comfy_prompt_id: submitted.prompt_id, effective_config } };
  }

  /** Upload a real source image and execute image-to-image via Qwen-Image-2.1. */
  private async runImageToImage(ctx: AdapterRunContext): Promise<AdapterRunResult> {
    const inputs = ctx.inputs as {
      text?: string;
      first_frame?: string;
      ref_images?: string[];
      profile_ref?: string;
      parameters?: KreaInputs & { resolution?: number; denoise?: number };
    };
    const materialId = inputs.first_frame?.trim();
    if (!materialId) throw new PlatformError("VALIDATION_FAILED", "image-to-image requires a source image material.", "Connect a real image.", 400);
    if (!this.materialResolver) throw new PlatformError("ADAPTER_UNAVAILABLE", "Material resolver is not configured.", "Run through the Runtime Host.", 500);
    ctx.emit({ type: "progress", payload: { stage: "uploading_first_frame" } });
    const resolved = await this.materialResolver(materialId);
    if (!resolved.mime.startsWith("image/")) throw new PlatformError("VALIDATION_FAILED", "image-to-image source must be an image.", "Connect an image material.", 400);
    const uploaded = await this.client.uploadImage(resolved.bytes, `acp_i2i_${randomUUID()}.png`);
    const prepared = prepareQwenLoRaPrompt(inputs.text ?? "", inputs.parameters?.lora_stack);
    const { graph, effective_config } = buildQwenEditGraph({
      lora_files: loadQwenEditAssets().lora_files,
      reference_images: await this.uploadQwenReferences(inputs.ref_images),
      first_frame: loadImageName(uploaded),
      text: prepared.text,
      negative_prompt: inputs.parameters?.negative_prompt,
      width: inputs.parameters?.width,
      height: inputs.parameters?.height,
      seed: inputs.parameters?.seed,
      resolution: inputs.parameters?.resolution,
      lora_stack: inputs.parameters?.lora_stack,
    });
    ctx.emit({ type: "progress", payload: { stage: "validating_graph" } });
    if (this.validateObjectInfo) await this.validateGraph(graph);
    const submitted = await this.submitGraph(ctx, graph);
    const historyEntry = await this.client.pollHistory(submitted.prompt_id, { clientId:submitted.client_id, prompt:graph, progress:activity=>ctx.emit({type:"progress",payload:{stage:activity.stage,execution_activity:activity}}), timeoutMs: this.timeoutMs, signal: ctx.signal });
    const image = firstOutputImage(historyEntry);
    ctx.emit({ type: "progress", payload: { stage: "downloading_artifact" } });
    const { kind, bytes } = await this.client.fetchView(image);
    const inspected = inspectImageBytes(bytes);
    return { kind, bytes, metadata: { ...inspected, adapter: "comfyui", pipeline: ctx.pipeline, comfy_prompt_id: submitted.prompt_id, effective_config: { ...effective_config, lora_triggers: prepared.triggers, effective_prompt: prepared.text } } };
  }

  /**
   * Qwen image edit: resolve the first_frame material bytes, upload them to
   * ComfyUI, compile the real graph, validate, enqueue, poll, download, inspect.
   */
  private async runImageEdit(ctx: AdapterRunContext): Promise<AdapterRunResult> {
    const inputs = ctx.inputs as {
      text?: string;
      first_frame?: string;
      ref_images?: string[];
      mask_image?: string;
      workflow_id?: string;
      profile_ref?: string;
      parameters?: KreaInputs & { resolution?: number } & Partial<QwenEditVariantInputs> & { image_edit_capability?: ImageEditCapability };
    };
    const firstFrameMat = (inputs.first_frame ?? "").trim();
    if (!firstFrameMat) {
      throw new PlatformError("VALIDATION_FAILED", "image-edit requires inputs.first_frame (a material id).", "Bind an anchor material.", 400);
    }
    if (!this.materialResolver) {
      throw new PlatformError(
        "ADAPTER_UNAVAILABLE",
        "The ComfyUI adapter has no Material v2 resolver wired; image-edit cannot stage inputs.",
        "Run through the Runtime Host (which wires the resolver).",
        500,
      );
    }

    ctx.emit({ type: "progress", payload: { stage: "uploading_first_frame" } });
    const resolved = await this.materialResolver(firstFrameMat);
    if (!resolved.mime.startsWith("image/")) throw new PlatformError("VALIDATION_FAILED", "图像编辑原图必须是图片", "选择真实图片素材。", 400);
    const uploaded = await this.client.uploadImage(resolved.bytes, `acp_edit_base_${randomUUID()}.png`);

    const capability = this.imageEditVariant(inputs);
    const prepared = prepareQwenLoRaPrompt(inputs.text ?? "", inputs.parameters?.lora_stack);
    const references = await this.uploadQwenReferences(inputs.ref_images);
    let mask: string | undefined;
    {
      if (inputs.mask_image) {
        const resource = await this.materialResolver(inputs.mask_image);
        if (!resource.mime.startsWith("image/")) throw new PlatformError("VALIDATION_FAILED", "编辑遮罩必须是图片", "选择灰度遮罩图片。", 400);
        mask = loadImageName(await this.client.uploadImage(resource.bytes, `acp_edit_mask_${randomUUID()}.png`));
      }
    }
    const { graph, effective_config } = capability ? buildQwenEditVariantGraph({
      ...loadQwenEditAssets(), capability, first_frame: loadImageName(uploaded), text: prepared.text,
      ...this.imageEditParameters(inputs.parameters, capability), reference_images: references, mask_image: mask,
    }) : buildQwenEditGraph({
      lora_files: loadQwenEditAssets().lora_files,
      reference_images: references,
      first_frame: loadImageName(uploaded),
      text: prepared.text,
      negative_prompt: inputs.parameters?.negative_prompt,
      width: inputs.parameters?.width,
      height: inputs.parameters?.height,
      seed: inputs.parameters?.seed,
      resolution: inputs.parameters?.resolution,
      lora_stack: inputs.parameters?.lora_stack,
    });

    ctx.emit({ type: "progress", payload: { stage: "validating_graph" } });
    if (this.validateObjectInfo) {
      await this.validateGraph(graph);
    }

    const submitted = await this.submitGraph(ctx, graph);
    const historyEntry = await this.client.pollHistory(submitted.prompt_id, { clientId:submitted.client_id, prompt:graph, progress:activity=>ctx.emit({type:"progress",payload:{stage:activity.stage,execution_activity:activity}}),
      timeoutMs: this.timeoutMs,
      signal: ctx.signal,
    });
    const image = firstOutputImage(historyEntry);
    ctx.emit({ type: "progress", payload: { stage: "downloading_artifact" } });
    const { kind, bytes } = await this.client.fetchView(image);
    const inspected = inspectImageBytes(bytes);
    return {
      kind,
      bytes,
      metadata: { ...inspected, adapter: "comfyui", pipeline: ctx.pipeline, comfy_prompt_id: submitted.prompt_id, effective_config: { ...effective_config, lora_triggers: prepared.triggers, effective_prompt: prepared.text } },
    };
  }

  private imageEditVariant(inputs?: { workflow_id?: string; parameters?: { image_edit_capability?: ImageEditCapability } }): ImageEditCapability | undefined {
    const selected = Object.entries(IMAGE_EDIT_DEFAULT_WORKFLOWS).find(([, id]) => id === inputs?.workflow_id)?.[0] as ImageEditCapability | undefined;
    const requested = inputs?.parameters?.image_edit_capability;
    if (requested !== undefined) ImageEditCapability.parse(requested);
    if (selected && requested && selected !== requested) throw new PlatformError("VALIDATION_FAILED", "工作流与图像编辑功能不一致", "重新选择当前功能下的工作流。", 400);
    if (selected) return selected;
    if (requested && !inputs?.workflow_id) return requested;
    if (inputs?.workflow_id && !["qwen_edit_basic", "qwen_edit_multi_ref", "qwen_edit_upscale"].includes(inputs.workflow_id)) throw new PlatformError("ADAPTER_UNAVAILABLE", "所选图像编辑工作流尚未接通执行实现", "注册其真实工作流模板与编译映射。", 503);
    if (requested && requested !== "regular_edit") throw new PlatformError("VALIDATION_FAILED", "该工作流不实现所选图像编辑功能", "选择对应功能的工作流。", 400);
    return undefined;
  }

  private async uploadQwenReferences(materialIds: string[] = []): Promise<string[]> {
    if (materialIds.length > 15) throw new PlatformError("VALIDATION_FAILED", "最多支持15张编辑参考图", "减少参考图数量。", 400);
    const names: string[] = [];
    for (const materialId of materialIds) {
      if (!this.materialResolver) throw new PlatformError("ADAPTER_UNAVAILABLE", "素材解析服务未配置", "通过Runtime运行。", 500);
      const resource = await this.materialResolver(materialId);
      if (!resource.mime.startsWith("image/")) throw new PlatformError("VALIDATION_FAILED", "编辑参考素材必须是图片", "选择图片素材。", 400);
      names.push(loadImageName(await this.client.uploadImage(resource.bytes, `acp_edit_ref_${randomUUID()}.png`)));
    }
    return names;
  }

  private imageEditParameters(parameters: Partial<QwenEditVariantInputs> | undefined, capability: ImageEditCapability): Partial<QwenEditVariantInputs> {
    return { seed: parameters?.seed, steps: parameters?.steps ?? 25, negative_prompt: parameters?.negative_prompt,
      batch_size: parameters?.batch_size, lora_stack: parameters?.lora_stack,
        ...(capability === "high_res_local_edit" ? { high_edit_input_layout: parameters?.high_edit_input_layout, crop_size: parameters?.crop_size, mask_expand_pixels: parameters?.mask_expand_pixels, mask_blend_pixels: parameters?.mask_blend_pixels, context_expand_factor: parameters?.context_expand_factor } : { width: parameters?.width, height: parameters?.height }),
      ...(capability === "outpaint" ? { outpaint: parameters?.outpaint } : {}),
    };
  }

  private async validateGraph(graph: Record<string, { class_type: string; inputs: Record<string, unknown> }>): Promise<void> {
    const validation = await validateAgainstObjectInfo(graph, this.baseUrl, this.fetchImpl, "graph");
    if (!validation.ok) {
      throw new PlatformError(
        "ADAPTER_UNAVAILABLE",
        `ComfyUI graph validation failed: missing classes=${validation.missing_class_types.join(",") || "none"}; missing inputs=${validation.missing_input_keys.join(",") || "none"}.`,
        "Update the ExecutionVariant graph compiler or restore the required ComfyUI nodes before retrying.",
        409,
      );
    }
  }
}
export { buildH3SingingGraph, type H3SingingInputs, type H3SingingProfile, type AtomicComfyGraph } from "./h3-singing.ts";
export { validateSingingExecutionGraph, type SingingExecutionContract, type SingingContextProvenance } from "./singing-execution.ts";
export { h3SingingCanonicalGraph, h3SingingWorkflowResources, mvShotCanonicalGraph, MV_H3_UNET } from "./h3-canonical-graphs.ts";
export { buildNativeUpscaleGraph, type NativeUpscaleInputs } from "./upscale-native.ts";
export * from "./video-generation-stage.ts";
export { SOP_STAGE_IDS, isSopStageId, sopStageCanonicalGraph, sopStageWorkflowResources, sopStageResourcePins, sopStageManifest, type SopStageId, type SopStageKind, type SopStageManifestEntry } from "./sop-stage-graphs.ts";
