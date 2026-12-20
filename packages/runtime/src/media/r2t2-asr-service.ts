import { machineConfig } from '../config/machine.ts';
import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { createReadStream, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, join, resolve, sep } from "node:path";
import { constants as osConstants, setPriority, tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { ComfyClient } from "@acp/adapter-comfyui";
import { PlatformError, R2T2CpuBinding, R2T2TranscriptionOptions, R2T2TranscriptionResult, type R2T2TranscriptionOptionsInput } from "@acp/contract";
import { mediaInfo, mimeExtension } from "../execution/deterministic-tools.ts";
import type { DirectComfyTasks } from "../execution/direct-comfy-tasks.ts";
import type { NodeOutputs } from "../execution/node-execution.ts";

const runFile = promisify(execFile);
type Execution = { run_id?: string; signal?: AbortSignal };
type Payload = { raw_result: Record<string, unknown>; srt?: string; subtitle_document?: Record<string, unknown> | null };
type ServiceOptions = { comfy_url?: string; plugin_dir?: string; python?: string; direct_comfy?: DirectComfyTasks; fetch_impl?: typeof fetch; worker_gpu_layers?: -1 | 0 };
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

/** Shared default ASR. Both transports use the installed T8 R2T2 implementation; no synthetic or Whisper fallback. */
export class R2T2AsrService {
  private readonly baseUrl: string;
  private readonly pluginDir: string;
  private readonly python: string;
  private readonly fetchImpl: typeof fetch;
  constructor(private readonly options: ServiceOptions = {}) {
    if (options.worker_gpu_layers !== undefined && options.worker_gpu_layers !== -1 && options.worker_gpu_layers !== 0) throw new Error('R2T2 worker supports explicit default GPU or CPU-only execution');
    if (options.worker_gpu_layers === 0 && options.direct_comfy) throw new Error('CPU-only R2T2 uses the isolated worker, not the GPU Comfy transport');
    const machine = machineConfig();
    this.baseUrl = (options.comfy_url ?? machine.comfyUrl).replace(/\/+$/, "");
    this.pluginDir = options.plugin_dir ?? (process.env.ACP_R2T2_NODE_DIR ? resolve(machine.repoRoot, process.env.ACP_R2T2_NODE_DIR) : join(machine.comfyDir, "custom_nodes/comfyui-confucius-r2t2-t8"));
    this.python = options.python ?? process.env.ACP_R2T2_PYTHON ?? [join(this.pluginDir, ".runtime/worker/Scripts/python.exe"), join(machine.comfyDir, ".venv/Scripts/python.exe"), join(machine.comfyDir, "python_embeded/python.exe")].find(existsSync) ?? machine.python;
    this.fetchImpl = options.fetch_impl ?? fetch;
  }

  /** Operator binding, never an untrusted HTTP request field. Defaults retain GPU behavior. */
  get requiresLocalGpu(): boolean { return this.options.worker_gpu_layers !== 0; }

  assertExecutionAllowed(cpuRequested = true): void {
    if (process.env.ACP_R2T2_CPU_ONLY === "1" && (!cpuRequested || this.options.worker_gpu_layers !== 0)) throw new PlatformError("ADAPTER_UNAVAILABLE", "CPU隔离Runtime已禁用默认/GPU R2T2执行", "使用显式CPU请求与Runtime固定CPU worker；不自动降级或重提。", 503);
  }

  /** Only Runtime operator configuration determines executable and model paths. */
  async cpuBinding(): Promise<R2T2CpuBinding> {
    if (this.requiresLocalGpu) throw new Error("CPU binding requires CPU-only worker");
    const digest = async (path: string) => { const hash = createHash("sha256"); for await (const chunk of createReadStream(path)) hash.update(chunk); return hash.digest("hex"); };
    try {
      const source_pins: Record<string, string> = {};
      for (const path of [this.python, fileURLToPath(new URL("./r2t2-worker.py", import.meta.url)), join(this.pluginDir, "nodes.py")]) source_pins[path] = await digest(path);
      const modelDir = join(this.pluginDir, "models/Confucius4-R2T2-GGUF"), model_files = [];
      for (const name of readdirSync(modelDir).filter(name => name.endsWith(".gguf")).sort()) {
        const path = join(modelDir, name); model_files.push({ path, sha256: await digest(path), bytes: statSync(path).size });
      }
      return R2T2CpuBinding.parse({ worker_gpu_layers: 0, source_pins, model_files });
    } catch (error) { throw new PlatformError("ADAPTER_UNAVAILABLE", `CPU R2T2 执行文件或完整Q8模型不可核验：${String(error)}`, "检查Runtime绑定的T8 worker、Python与模型。", 503); }
  }

  async transcribeBytes(input: { bytes: Buffer; mime_type: string }, options: R2T2TranscriptionOptionsInput = {}, execution: Execution = {}): Promise<R2T2TranscriptionResult> {
    this.assertExecutionAllowed();
    if (!input.mime_type.startsWith("audio/") && !input.mime_type.startsWith("video/")) throw new PlatformError("VALIDATION_FAILED", "转写输入必须是音频或视频", "引用有真实音轨的媒体素材。", 422);
    if (!input.bytes.length || input.bytes.length > 512 * 1024 * 1024) throw new PlatformError("VALIDATION_FAILED", "转写输入为空或超过 512 MiB", "裁剪或压缩源媒体。", 422);
    const temp = mkdtempSync(join(tmpdir(), "acp-r2t2-source-"));
    try {
      const path = join(temp, `source${mimeExtension(input.mime_type)}`);
      writeFileSync(path, input.bytes);
      return await this.transcribeFile(path, options, execution);
    } finally { this.cleanup(temp, "acp-r2t2-source-"); }
  }

  async transcribeFile(path: string, rawOptions: R2T2TranscriptionOptionsInput = {}, execution: Execution = {}): Promise<R2T2TranscriptionResult> {
    this.assertExecutionAllowed();
    const options = R2T2TranscriptionOptions.parse(rawOptions);
    execution.signal?.throwIfAborted();
    const sourceBytes = readFileSync(path);
    if (!sourceBytes.length || sourceBytes.length > 512 * 1024 * 1024) throw new PlatformError("VALIDATION_FAILED", "转写源文件为空或过大", "提供非空音频或视频。", 422);
    const probe = await mediaInfo(path);
    if (!probe.hasAudio || !Number.isFinite(probe.duration) || probe.duration <= 0) throw new PlatformError("VALIDATION_FAILED", "素材没有可识别音轨", "请选择含语音的音频或视频。", 422);
    const temp = mkdtempSync(join(tmpdir(), "acp-r2t2-run-"));
    try {
      const pcmPath = join(temp, "speech.f32");
      const filters = options.channel === "mean" ? [] : ["-af", `pan=mono|c0=c${options.channel === "left" ? 0 : 1}`];
      try {
        await runFile("ffmpeg", ["-hide_banner", "-loglevel", "error", "-nostdin", "-y", "-i", path, "-map", "0:a:0", ...filters, "-ar", "16000", "-ac", "1", "-f", "f32le", pcmPath],
          { timeout: 120_000, windowsHide: true, maxBuffer: 1024 * 1024, ...(execution.signal ? { signal: execution.signal } : {}) });
      } catch (error) { throw new PlatformError("VALIDATION_FAILED", `音轨解码失败：${String((error as { stderr?: string }).stderr ?? error).slice(-240)}`, "检查音轨或所选声道。", 422); }
      const size = statSync(pcmPath).size;
      if (!size || size > 512 * 1024 * 1024) throw new PlatformError("VALIDATION_FAILED", "解码音轨为空或超过 T8 PCM 输入上限", "裁剪后重试。", 422);
      const runId = execution.run_id ?? `asr_${randomUUID()}`;
      let payload: Payload;
      let provider: R2T2TranscriptionResult["provider"] = "t8-r2t2-worker";
      let promptId: string | undefined;
      // Durable Comfy submission is used only with the graph's owned run receipt.
      if (this.options.direct_comfy && await this.comfyNodesLoaded()) {
        const wavPath = join(temp, "speech.wav");
        await runFile("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "f32le", "-ar", "16000", "-ac", "1", "-i", pcmPath, "-c:a", "pcm_f32le", wavPath], { timeout: 60_000, windowsHide: true });
        const client = new ComfyClient(this.baseUrl, this.fetchImpl);
        const staged = await client.uploadWorkflowFile(readFileSync(wavPath), `acp_${runId}.wav`, "audio/wav");
        const audio = staged.subfolder ? `${staged.subfolder}/${staged.name}` : staged.name;
        const graph = buildR2T2ApiGraph(audio, options, runId);
        const outputs = await this.options.direct_comfy.run(runId, { base_url: this.baseUrl, client_id: `acp-${runId}`, prompt: graph, family: "workflow", timeout_ms: 600_000,
          outputs: { transcript_json: { node_id: "4", metadata: { model: "Confucius4-R2T2-GGUF-Q8" } } } }, "r2t2_transcribe", 1, execution.signal);
        const transcript = outputs.transcript_json;
        if (!transcript) throw new PlatformError("TASK_NOT_RUNNABLE", "T8 未输出真实转写 JSON", "检查原 Comfy prompt 回执。", 502);
        payload = { raw_result: JSON.parse(transcript.bytes.toString("utf8")) };
        promptId = String(transcript.metadata?.comfy_prompt_id ?? "") || undefined;
        provider = "comfyui.t8-r2t2";
        if (options.generate_srt) payload = await this.worker(temp, { operation: "subtitle_only", raw_result: payload.raw_result, options }, execution.signal);
      } else {
        payload = await this.worker(temp, { pcm_path: pcmPath, options }, execution.signal);
      }
      return normalizeR2T2Result(payload, sha(sourceBytes), provider, size / 4 / 16000, promptId, options);
    } finally { this.cleanup(temp, "acp-r2t2-run-"); }
  }

  private async comfyNodesLoaded(): Promise<boolean> {
    let loaded = false;
    try {
      const response = await this.fetchImpl(`${this.baseUrl}/object_info/R2T2Transcribe`, { signal: AbortSignal.timeout(5000) });
      loaded = response.ok && Object.hasOwn(await response.json() as object, "R2T2Transcribe");
    } catch { return false; }
    if (!loaded) return false;
    const response = await this.fetchImpl(`${this.baseUrl}/object_info/R2T2Unload`, { signal: AbortSignal.timeout(5000) });
    const info = response.ok ? await response.json() as Record<string, { input?: { optional?: Record<string, unknown> } }> : {};
    if (!info.R2T2Unload?.input?.optional?.after) throw new PlatformError("ADAPTER_UNAVAILABLE", "已加载 T8 节点缺少保存后的卸载依赖", "应用受控 R2T2Unload after 参数补丁并由服务负责人重新加载扩展。", 503);
    return true;
  }
  private async worker(temp: string, request: Record<string, unknown>, signal?: AbortSignal): Promise<Payload> {
    if (!existsSync(join(this.pluginDir, "nodes.py"))) throw new PlatformError("ADAPTER_UNAVAILABLE", "T8 R2T2 节点尚未安装", "安装并配置 T8 worker 与模型，不会使用模拟转写。", 503);
    const resultPath = join(temp, "result.json"), requestPath = join(temp, "request.json");
    writeFileSync(requestPath, JSON.stringify({ ...request, plugin_dir: this.pluginDir, result_path: resultPath, worker_gpu_layers: this.options.worker_gpu_layers ?? -1 }));
    try {
      const running = runFile(this.python, [fileURLToPath(new URL("./r2t2-worker.py", import.meta.url)), requestPath],
        { timeout: 600_000, windowsHide: true, maxBuffer: 4 * 1024 * 1024, env: { ...process.env, PYTHONIOENCODING: "utf-8" }, ...(signal ? { signal } : {}) });
      // Below normal priority: a normal-priority local ASR once starved the Runtime until its host-lease heartbeat failed (the same rule as the other CPU-heavy children).
      try { if (running.child.pid !== undefined) setPriority(running.child.pid, osConstants.priority.PRIORITY_BELOW_NORMAL); } catch { /* best effort: the child may already be gone */ }
      await running;
      if (!existsSync(resultPath)) throw new Error("worker did not produce a result file");
      return JSON.parse(readFileSync(resultPath, "utf8")) as Payload;
    } catch (error) {
      if (signal?.aborted) signal.throwIfAborted();
      const detail = String((error as { stderr?: string }).stderr ?? error).trim().split(/\r?\n/).slice(-3).join("; ").slice(-400);
      throw new PlatformError("ADAPTER_UNAVAILABLE", `R2T2 真实转写失败：${detail}`, "检查 T8 worker、Q8 模型与解码音轨；保留失败证据。", 503);
    }
  }
  private cleanup(path: string, prefix: string): void {
    const target = resolve(path);
    if (!target.startsWith(resolve(tmpdir()) + sep) || !basename(target).startsWith(prefix)) throw new Error("Unexpected ASR temporary path");
    rmSync(target, { recursive: true, force: true });
  }
}

export function buildR2T2ApiGraph(audio: string, options: R2T2TranscriptionOptions, prefix: string): Record<string, unknown> {
  return {
    "1": { class_type: "LoadAudio", inputs: { audio } },
    "2": { class_type: "R2T2GGUFLoader", inputs: { n_ctx: 8192, n_batch: 1024, n_threads: 8, gpu_layers: -1 } },
    "3": { class_type: "R2T2Transcribe", inputs: { model: ["2", 0], audio: ["1", 0], mode: options.mode, language: options.language, context: options.context, hotwords: options.hotwords, channel: "mean", auto_gain: options.auto_gain, stream_chunk_ms: 160, subtitle_timings: true } },
    "4": { class_type: "R2T2SaveTranscript", inputs: { result_json: ["3", 2], format: "json", prefix } },
    "5": { class_type: "R2T2Unload", inputs: { model: ["2", 0], after: ["4", 0] } },
  };
}

export function normalizeR2T2Result(payload: Payload, sourceSha: string, provider: R2T2TranscriptionResult["provider"], duration: number, promptId?: string, options?: Pick<R2T2TranscriptionOptions, "context">): R2T2TranscriptionResult {
  const raw = payload.raw_result;
  if (!raw || !["complete", "finalized", "requires_review", "truncated"].includes(String(raw.status)) || typeof raw.text !== "string") throw new PlatformError("TASK_NOT_RUNNABLE", "R2T2 尚无完整或明确需复核的真实转写", "查看模型回执与原音轨。", 502);
  const segments = Array.isArray(raw.segments) ? raw.segments.map((entry) => {
    const segment = entry as Record<string, unknown>;
    if (typeof segment.text !== "string" || !Number.isInteger(segment.start_sample) || !Number.isInteger(segment.end_sample)) throw new PlatformError("TASK_NOT_RUNNABLE", "R2T2 分段缺少真实文本或采样时标", "开启 subtitle_timings 后重跑。", 502);
    return { text: segment.text, start_sec: Number(segment.speech_start_sample ?? segment.start_sample) / 16000, end_sec: Number(segment.speech_end_sample ?? segment.end_sample) / 16000 };
  }) : [];
  const document = payload.subtitle_document ?? null;
  const context = options?.context ?? "";
  const compactContext = context.replace(/[\p{P}\s]/gu, "");
  const possibleContextEcho = context.length >= 8 && compactContext.length > 0 && raw.text.replace(/[\p{P}\s]/gu, "").includes(compactContext);
  const warnings = [...new Set([...(Array.isArray(raw.warnings) ? raw.warnings.map(String) : []), ...(Array.isArray(document?.warnings) ? document.warnings.map(String) : []), ...(raw.subtitle_export_error ? [String(raw.subtitle_export_error)] : []), ...(segments.length ? ["approximate_segment_timing"] : []), ...(possibleContextEcho ? ["possible_context_echo"] : [])])];
  return R2T2TranscriptionResult.parse({ model: "Confucius4-R2T2-GGUF-Q8", provider, text: raw.text, language: String(raw.language ?? ""), duration_sec: Number(raw.audio_seconds ?? duration), segments,
    srt: payload.srt ?? "", cue_count: Number(document?.cue_count ?? 0), timing_precision: "vad_segment", requires_review: warnings.length > 0 || raw.status === "requires_review" || Boolean(raw.truncated),
    warnings, source_sha256: sourceSha, raw_result: raw, subtitle_document: document, ...(promptId ? { comfy_prompt_id: promptId } : {}) });
}

export function r2t2NodeOutputs(result: R2T2TranscriptionResult): NodeOutputs {
  const metadata = { model: result.model, provider: result.provider, source_sha256: result.source_sha256, requires_review: result.requires_review, timing_precision: result.timing_precision, warnings: result.warnings, ...(result.comfy_prompt_id ? { comfy_prompt_id: result.comfy_prompt_id } : {}) };
  return { transcript_json: { bytes: Buffer.from(JSON.stringify(result)), mime: "application/json", metadata },
    ...(result.text ? { text: { bytes: Buffer.from(result.text), mime: "text/plain", metadata } } : {}),
    ...(result.srt ? { srt: { bytes: Buffer.from(result.srt), mime: "text/srt", metadata } } : {}) };
}
