import { assertCurrentMusicGeneration } from '../music/generation-retirement.ts';
import { assertLocalGpuEnabled } from '../system/local-gpu.ts';
import { createHash } from "node:crypto";
import { PlatformError } from "@acp/contract";
import { watchComfyProgress, validateArtifactLocator, resolveWorkflowArtifact } from "@acp/adapter-comfyui";
import { ProviderTaskReceipts } from "./provider-task-receipts.ts";
import type { NodeOutputs } from "./node-execution.ts";
import { jsonSnapshot, snapshotHash as hash } from "./json-snapshot.ts";

export const DIRECT_COMFY_PROVIDER = "comfyui.direct";
/** What a local inline run froze next to its prompt (the prompt IS the compiled workflow): the canonical graph it came from, the compile plan and the hashes. */
export type DirectComfyInline = {
  submit_mode: "inline"; target: "local"; inline_graph_ref: { kind: string; binding_id: string };
  provider_prompt_sha256: string; canonical_graph_sha256: string;
  compile_plan: Record<string, unknown>; compile_plan_sha256: string; compiled_workflow_sha256: string;
};
export type DirectComfyContext = {
  base_url: string; client_id: string; prompt: Record<string, unknown>;
  family: "workflow" | "image-tool"; timeout_ms: number;
  outputs: Record<string, { node_id: string; file_index?: number; metadata?: Record<string, unknown> }>;
  /** Only a local inline run has it; a receipt without it hashes and recovers exactly as before. */
  inline?: DirectComfyInline;
};
const isHash = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const isPlain = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const sha256Json = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
/** A local inline receipt must carry every frozen fact, with hashes that match the plan and the prompt it holds (the counterpart of the RunningHub inline receipt check). */
function assertInlineFrozen(context: DirectComfyContext): void {
  const inline = context.inline;
  if (inline === undefined) return;
  const ref = inline.inline_graph_ref as unknown;
  const broken = () => new PlatformError("GRAPH_CONFLICT", "本机内联提交的冻结图或编译计划与回执不一致", "核对原回执，不重新提交推理。", 409);
  if (!isPlain(inline) || inline.submit_mode !== "inline" || inline.target !== "local" || !isHash(inline.provider_prompt_sha256) || !isHash(inline.canonical_graph_sha256)
    || !isHash(inline.compile_plan_sha256) || !isHash(inline.compiled_workflow_sha256) || !isPlain(inline.compile_plan) || sha256Json(inline.compile_plan) !== inline.compile_plan_sha256
    || sha256Json(context.prompt) !== inline.compiled_workflow_sha256 || !isPlain(ref) || typeof ref.kind !== "string" || typeof ref.binding_id !== "string" || !ref.binding_id) throw broken();
}
type Queue = { queue_pending?: unknown[][]; queue_running?: unknown[][] };
type History = { prompt?: unknown[]; status?: { completed?: boolean; status_str?: string; messages?: unknown[] }; outputs?: Record<string, Record<string, unknown>> };

/** ComfyUI validates a prompt before it queues it: these error types (or any body with `node_errors`) on HTTP 400 mean the prompt was refused and nothing was queued. */
const PROMPT_REFUSAL_TYPES = new Set(["prompt_outputs_failed_validation", "prompt_no_outputs", "invalid_prompt"]);
/** The refusal ComfyUI's /prompt answered with, as a short readable text plus the capped evidence to keep in the receipt; null when the answer is not a validation refusal. */
function promptRefusal(status: number, text: string): { summary: string; evidence: Record<string, unknown> } | null {
  if (status !== 400) return null;
  let body: unknown; try { body = JSON.parse(text); } catch { return null; }
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const error = (body as { error?: unknown }).error as { type?: unknown; message?: unknown; details?: unknown } | undefined;
  const nodeErrors = (body as { node_errors?: unknown }).node_errors;
  const typed = typeof error === "object" && error !== null && typeof error.type === "string" && PROMPT_REFUSAL_TYPES.has(error.type);
  const withNodes = !!nodeErrors && typeof nodeErrors === "object" && !Array.isArray(nodeErrors) && Object.keys(nodeErrors).length > 0;
  if (!typed && !withNodes) return null;
  const parts: string[] = [];
  if (typeof error === "object" && error !== null && typeof error.message === "string") parts.push(error.message);
  if (withNodes) for (const [id, info] of Object.entries(nodeErrors as Record<string, { class_type?: unknown; errors?: Array<{ message?: unknown; details?: unknown }> }>).slice(0, 5))
    parts.push(`节点 ${id}${typeof info?.class_type === "string" ? `(${info.class_type})` : ""}：${(info?.errors ?? []).slice(0, 3).map(item => `${String(item?.message ?? "")}${item?.details ? " " + String(item.details) : ""}`.trim()).join("；")}`);
  return { summary: parts.join("；").slice(0, 600), evidence: { http_status: 400, error_type: typeof error === "object" && error !== null && typeof error.type === "string" ? error.type : null, body: text.slice(0, 8000) } };
}
/** The submit answer ComfyUI gave before queueing anything: recorded as `failed`, never as an unknown outcome. */
class PromptRefusedError extends PlatformError {}

/** Durable direct-Comfy submit/query/cancel, never resubmits an uncertain intent. */
/** A read of ComfyUI that failed without an answer about the prompt: a timeout or abort of the request itself, a network error, or an HTTP error status from a read. */
export function transientComfyRead(error: unknown): boolean {
  if (error instanceof PlatformError) return error.code === "COMFY_UNAVAILABLE" && error.httpStatus === 502;
  if (!(error instanceof Error)) return false;
  return error.name === "TimeoutError" || error.name === "AbortError" || (error instanceof TypeError && /fetch failed/i.test(error.message)) || /ECONNREFUSED|ECONNRESET|socket hang up/i.test(error.message);
}

/** Longest a local run may wait in the ComfyUI queue before its own execution timeout starts counting anyway. */
const LOCAL_QUEUE_WAIT_CAP_MS = 2 * 60 * 60_000;

/**
 * The error `run` ends with when its execution deadline passes while ComfyUI still holds the prompt: the outcome is unknown, the prompt may still finish, and the
 * receipt keeps its id. It is not a failure: the graph job moves to `reconciling` on it and the reconcile timer collects the original prompt (recover), never a resubmit.
 */
export const LOCAL_RUN_DEADLINE_STATUS = 504;
export const isLocalRunDeadline = (error: unknown): error is PlatformError => error instanceof PlatformError && error.code === "COMFY_UNAVAILABLE" && error.httpStatus === LOCAL_RUN_DEADLINE_STATUS;

export class DirectComfyTasks {
  private readonly canceling = new Map<string, Promise<void>>();
  /** Runs whose prompt is still waiting in the ComfyUI queue behind other work: their run timeout starts when execution starts, up to a queue-wait cap. */
  private readonly waitingInQueue = new Set<string>();
  constructor(private readonly receipts: ProviderTaskReceipts, private readonly assertRunning: (runId: string) => void, private readonly fetchImpl: typeof fetch = fetch) {}

  context(runId: string): DirectComfyContext {
    const row = this.receipts.get(runId);
    if (!row || row.provider !== DIRECT_COMFY_PROVIDER) throw new PlatformError("TASK_NOT_FOUND", "本地持久任务回执不存在", "查看原节点运行回执。", 404);
    const context = JSON.parse(row.receipt_json).context as DirectComfyContext;
    if (!context || row.request_hash !== hash(context)) throw new PlatformError("GRAPH_CONFLICT", "本地持久任务的请求摘要不匹配", "核对原回执，禁止按已损坏的快照恢复或取消。", 409);
    assertInlineFrozen(context);
    return context;
  }
  /** The request frozen in this run's direct receipt, null when the run has none: a run that was already submitted continues from it, never from today's bindings. */
  frozenContext(runId: string): DirectComfyContext | null {
    return this.receipts.get(runId)?.provider === DIRECT_COMFY_PROVIDER ? this.context(runId) : null;
  }
  private async request(context: DirectComfyContext, path: string, body?: unknown): Promise<Response> {
    const response = await this.fetchImpl(`${context.base_url}${path}`, { method: body === undefined ? "GET" : "POST", signal: AbortSignal.timeout(20_000),
      ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) });
    if (!response.ok) throw new PlatformError("COMFY_UNAVAILABLE", `本地任务 ${path} 返回 HTTP ${response.status}`, "保留原 prompt ID 后核对后端，不要重复提交。", 502);
    return response;
  }
  private async history(context: DirectComfyContext, promptId: string): Promise<History | undefined> {
    return ((await (await this.request(context, `/history/${encodeURIComponent(promptId)}`)).json()) as Record<string, History>)[promptId];
  }
  private owned(context: DirectComfyContext, promptId: string, entry: History | unknown[]): { original_prompt_hash: string; backend_prompt_hash: string; verified_rewrite_nodes: string[] } {
    const tuple = Array.isArray(entry) ? entry : entry.prompt;
    const backendGraph = tuple?.[2];
    const comparable = backendGraph && typeof backendGraph === "object" && !Array.isArray(backendGraph) ? structuredClone(backendGraph) as Record<string, unknown> : {};
    const rewritten: string[] = [];
    // The installed Image-Provenance prompt handler upgrades only SaveImage's
    // class to SaveImageWithMetadata. Every other field remains hash-checked.
    // No reverse alias, arbitrary class mapping, added input or changed seed is
    // accepted; this preserves ownership with the real server's fixed rewrite.
    for (const [id, expected] of Object.entries(context.prompt)) {
      const original = expected as { class_type?: string };
      const actual = comparable[id] as { class_type?: string } | undefined;
      if (original?.class_type === "SaveImage" && actual?.class_type === "SaveImageWithMetadata") {
        comparable[id] = { ...actual, class_type: "SaveImage" }; rewritten.push(id);
      }
    }
    if (!tuple || tuple[1] !== promptId || hash(comparable) !== hash(context.prompt) || (tuple[3] as { client_id?: string } | undefined)?.client_id !== context.client_id) {
      throw new PlatformError("GRAPH_CONFLICT", "后端 prompt 与原任务所有权或固定图不相符", "不能中断或接收陌生任务；核对原 client ID 和工作流快照。", 409);
    }
    return { original_prompt_hash: hash(context.prompt), backend_prompt_hash: hash(backendGraph), verified_rewrite_nodes: rewritten };
  }
  async run(runId: string, context: DirectComfyContext, workflowId: string, revision: number, signal?: AbortSignal): Promise<NodeOutputs> {
    context = jsonSnapshot({ ...context, base_url: context.base_url.replace(/\/+$/, "") });
    let row = this.receipts.get(runId);
    if (!row) {
      assertCurrentMusicGeneration({ workflow_id: workflowId }, undefined, context.prompt);
      assertLocalGpuEnabled();
      this.assertRunning(runId); signal?.throwIfAborted();
      this.receipts.begin({ node_run_id: runId, provider: DIRECT_COMFY_PROVIDER, workflow_id: workflowId, workflow_revision: revision, request_hash: hash(context), receipt_json: JSON.stringify({ context }) });
      try {
        const response = await this.fetchImpl(`${context.base_url}/prompt`, { method: "POST", signal: AbortSignal.timeout(20_000), headers: { "content-type": "application/json" },
          body: JSON.stringify({ prompt: context.prompt, client_id: context.client_id }) });
        if (!response.ok) {
          // ComfyUI checks the prompt before queueing it: a 400 with its validation error is a definite refusal (nothing queued), anything else stays unknown.
          const refusal = promptRefusal(response.status, await response.text().catch(() => ""));
          if (refusal) {
            this.receipts.record(runId, "failed", { submit_refused: { ...refusal.evidence, refused_at: new Date().toISOString() } });
            throw new PromptRefusedError("GRAPH_INVALID", `本机 ComfyUI 拒绝了这次提交（校验未通过，任务没有入队）：${refusal.summary}`, "按提示修正输入或原件图后重新提交；本次没有生成，可以放心重试新任务。", 422);
          }
          throw new PlatformError("COMFY_UNAVAILABLE", `本地任务 /prompt 返回 HTTP ${response.status}`, "保留原 prompt ID 后核对后端，不要重复提交。", 502);
        }
        const result = await response.json() as { prompt_id?: string };
        if (!result.prompt_id) throw new Error("ComfyUI 未返回 prompt_id");
        this.receipts.record(runId, "submitted", { acknowledged_at: new Date().toISOString() }, result.prompt_id);
      } catch (error) {
        if (!(error instanceof PromptRefusedError)) this.receipts.record(runId, "unknown", { submit_error: error instanceof Error ? error.message : String(error) });
        throw error;
      }
      row = this.receipts.get(runId);
    }
    if (row?.provider !== DIRECT_COMFY_PROVIDER || row.workflow_id !== workflowId || row.workflow_revision !== revision || row.request_hash !== hash({ ...context, base_url: context.base_url.replace(/\/+$/, "") })) {
      throw new PlatformError("GRAPH_CONFLICT", "本地任务的固定请求不匹配", "使用原持久回执恢复，不要复用运行 ID。", 409);
    }
    if (!row.external_task_id && row.state === "failed") throw new PlatformError("TASK_NOT_RUNNABLE", "原本地提交已被 ComfyUI 校验拒绝，没有入队", "查看回执里的 submit_refused；用新的运行重新提交，不复用这个运行 ID。", 409);
    if (!row.external_task_id) throw new PlatformError("RUNTIME_BUSY", "原本地提交结果未知，不能再次提交", "核对原 prompt ID 后恢复；保留提交意图，不要盲重试。", 409);
    this.receipts.progress(runId,{stage:'queued'});
    const address=new URL('/ws',context.base_url);address.protocol=address.protocol==='https:'?'wss:':'ws:';address.searchParams.set('clientId',context.client_id);
    const watch=watchComfyProgress(address.href,row.external_task_id,context.prompt,activity=>this.receipts.progress(runId,activity));
    try {
    // The run timeout covers execution only: the local GPU runs one prompt at a time, so a run queued behind a long video must not time out while it waits.
    let until = Date.now() + context.timeout_ms;
    const queueDeadline = Date.now() + LOCAL_QUEUE_WAIT_CAP_MS + context.timeout_ms;
    while (Date.now() < until) {
      if (signal?.aborted) { await this.cancel(runId); signal.throwIfAborted(); }
      this.assertRunning(runId);
      let outputs: NodeOutputs | null;
      try { outputs = await this.recover(runId); }
      catch (error) {
        // A busy ComfyUI may answer a history, queue or file read slowly or not at all (a 20 s read timeout, a dropped connection, a 5xx): the prompt it holds is still
        // running, so this says nothing about the run. Keep watching until the run's own deadline (then the outcome stays unknown, never failed). Every other refusal
        // (a failed or canceled receipt, a graph the backend changed, an output that does not verify) still ends the run here.
        if (!transientComfyRead(error)) throw error;
        outputs = null;
      }
      if (outputs) return outputs;
      if (this.waitingInQueue.has(runId)) until = Math.min(queueDeadline, Math.max(until, Date.now() + context.timeout_ms));
      await new Promise((done) => setTimeout(done, 1000));
    }
    throw new PlatformError("COMFY_UNAVAILABLE", "本地任务尚未终结，已保留原 prompt ID", "查询原任务等待完成，不要重复提交。", LOCAL_RUN_DEADLINE_STATUS);
    } finally {watch.stop(); this.waitingInQueue.delete(runId);}
  }
  async recover(runId: string): Promise<NodeOutputs | null> {
    const row = this.receipts.get(runId);
    if (!row || row.provider !== DIRECT_COMFY_PROVIDER) return null;
    if (row.state === "canceled" || row.state === "failed") throw new PlatformError("TASK_NOT_RUNNABLE", "原本地任务已失败或确认取消", "查看原 history 与保留的部分产物。", 409);
    if (!row.external_task_id) return null;
    const context = this.context(runId);
    const promptId = row.external_task_id;
    let entry = await this.history(context, promptId);
    if (!entry && !this.canceling.has(runId)) {
      let absentFromQueue = false;
      try {
        const queue = await (await this.request(context, '/queue')).json() as Queue;
        this.waitingInQueue.delete(runId);
        if (queue.queue_running?.some(item => item[1] === promptId)) this.receipts.running(runId);
        else if (queue.queue_pending?.some(item => item[1] === promptId)) { this.receipts.progress(runId, { stage: 'queued' }); this.waitingInQueue.add(runId); }
        else absentFromQueue = Array.isArray(queue.queue_running) && Array.isArray(queue.queue_pending);
      } catch { /* Queue telemetry is optional; original history remains authoritative. */ }
      if (absentFromQueue) {
        // ComfyUI moves a prompt from its queue to its history in one step, so a prompt that was in neither at the two reads may have finished in between: the history
        // is read once more after the queue. Only an answer that still has no entry means ComfyUI no longer holds the prompt (restarted, history cleared, or the
        // queued item deleted): nothing will ever finish, and waiting would keep the run unknown for good. A failed read is no answer and changes nothing.
        let confirmedAbsent = false;
        try { entry = await this.history(context, promptId); confirmedAbsent = !entry; } catch { /* a busy or restarting ComfyUI: ask again later */ }
        if (confirmedAbsent) {
          this.receipts.record(runId, "failed", { vanished_from_backend: { prompt_id: promptId, checked_at: new Date().toISOString() } });
          throw new PlatformError("TASK_NOT_RUNNABLE", "原本地 prompt 已不在 ComfyUI 的队列和历史记录里（ComfyUI 可能重启过或清过历史）", "原任务拿不到产物，也不会重新提交；需要时用新的运行重新生成。", 502);
        }
      }
    }
    if (!entry || this.canceling.has(runId)) return null;
    const graphVerification = this.owned(context, row.external_task_id, entry);
    if (entry.status?.status_str === "error") {
      this.receipts.record(runId, "failed", { history_status: entry.status, partial_outputs: entry.outputs ?? {} });
      throw new PlatformError("TASK_NOT_RUNNABLE", "原本地 prompt 执行失败", "查看后端错误与部分产物；恢复不会重提生成。", 502);
    }
    if (entry.status?.completed !== true || entry.status.status_str !== "success") return null;
    this.receipts.record(runId, "succeeded", { history_status: entry.status, partial_outputs: entry.outputs ?? {}, backend_terminal_confirmed: true, backend_graph_verification: graphVerification });
    this.receipts.progress(runId,{stage:'downloading'});
    return this.downloadOutputs(context, row.external_task_id, entry);
  }
  private async downloadOutputs(context: DirectComfyContext, promptId: string, entry: History): Promise<NodeOutputs> {
    const outputs: NodeOutputs = {};
    const selectedFiles = new Set<string>();
    for (const [port, binding] of Object.entries(context.outputs)) {
      const output = entry.outputs?.[binding.node_id];
      const descriptors = ["images", "videos", "gifs", "audio", "files", "latents"].flatMap((key) => Array.isArray(output?.[key]) ? output[key] as Array<{ filename?: string; subfolder?: string; type?: string }> : []);
      if (binding.file_index === undefined && descriptors.length !== 1) throw new PlatformError("GRAPH_INVALID", `原本地任务 ${port} 的文件输出缺失或不唯一`, "批量输出须固定 file_index；已保留部分输出描述，不得猜测第一个文件。", 502);
      const index = binding.file_index ?? 0;
      const descriptor = descriptors[index];
      if (!Number.isInteger(index) || index < 0 || !descriptor?.filename) throw new PlatformError("GRAPH_INVALID", `原本地任务 ${port} 的文件索引 ${index} 越界或文件缺失`, "核对固定 file_index 与原 history 文件描述。", 502);
      validateArtifactLocator(descriptor);
      const fileIdentity = JSON.stringify([descriptor.type ?? "output", descriptor.subfolder ?? "", descriptor.filename]);
      if (selectedFiles.has(fileIdentity)) throw new PlatformError("GRAPH_INVALID", `原本地任务 ${port} 重复选择同一文件`, "各具名输出须绑定独立文件。", 502);
      selectedFiles.add(fileIdentity);
      const query = new URLSearchParams({ filename: descriptor.filename!, ...(descriptor.subfolder ? { subfolder: descriptor.subfolder } : {}), ...(descriptor.type ? { type: descriptor.type } : {}) });
      const response = await this.request(context, `/view?${query}`);
      const bytes = Buffer.from(await response.arrayBuffer());
      const responseMime = (response.headers.get("content-type") ?? "application/octet-stream").split(";")[0]!;
      const { mime, validation } = resolveWorkflowArtifact(bytes, responseMime, descriptor.filename);
      outputs[port] = { bytes, mime, metadata: { ...binding.metadata, comfy_prompt_id: promptId, comfy_filename: descriptor.filename, provider: DIRECT_COMFY_PROVIDER,
        source_artifact: { ...descriptor, node_id: binding.node_id, file_index: index, ...validation } } };
    }
    return outputs;
  }
  /** Explicit failed-Job recovery proof; only existing history/view is queried. */
  async acceptVerifiedOriginalOutputs(runId: string): Promise<NodeOutputs> {
    const row = this.receipts.get(runId);
    const outputs = await this.recover(runId);
    if (!row?.external_task_id || !outputs) throw new PlatformError("RUNTIME_BUSY", "原本地 prompt 尚无可验证的完整终态产物", "继续查询原任务，不要重复提交。", 409);
    const context = this.context(runId);
    const verified = JSON.parse(this.receipts.get(runId)!.receipt_json).backend_graph_verification;
    this.receipts.record(runId, "succeeded", { verified_recovery: {
      kind: "direct-comfy-owned-terminal", task_id: row.external_task_id, client_id: context.client_id, request_hash: row.request_hash,
      output_hashes: Object.fromEntries(Object.entries(outputs).map(([port, item]) => [port, createHash("sha256").update(item.bytes).digest("hex")])),
      backend_graph_verification: verified, gpu_resubmitted: false, accepted_at: new Date().toISOString(),
    } });
    return outputs;
  }
  async cancel(runId: string): Promise<void> {
    const row = this.receipts.get(runId);
    if (!row || row.provider !== DIRECT_COMFY_PROVIDER || ["succeeded", "failed", "canceled"].includes(row.state)) return;
    if (!row.external_task_id) throw new PlatformError("RUNTIME_BUSY", "本地提交结果未知，无法确认取消", "核对确切 prompt ID；禁止盲目 interrupt。", 409);
    const existing = this.canceling.get(runId); if (existing) return existing;
    const operation = this.cancelOwned(runId, row.external_task_id);
    this.canceling.set(runId, operation);
    try { await operation; } finally { this.canceling.delete(runId); }
  }
  private async cancelOwned(runId: string, promptId: string): Promise<void> {
    const context = this.context(runId);
    this.receipts.record(runId, this.receipts.get(runId)!.state, { cancel_requested_at: new Date().toISOString() });
    const history = await this.history(context, promptId);
    if (history) {
      this.owned(context, promptId, history);
      if (history.status?.completed || history.status?.status_str === "error") {
        this.receipts.record(runId, history.status.status_str === "success" ? "succeeded" : "failed", { history_status: history.status, partial_outputs: history.outputs ?? {}, backend_terminal_confirmed: true });
        return;
      }
    }
    const queue = await (await this.request(context, "/queue")).json() as Queue;
    const pending = (queue.queue_pending ?? []).find((item) => item[1] === promptId);
    const running = (queue.queue_running ?? []).find((item) => item[1] === promptId);
    if (pending) {
      this.owned(context, promptId, pending);
      await this.request(context, "/queue", { delete: [promptId] });
    } else if (running) {
      this.owned(context, promptId, running);
      // /interrupt is global. Only an owned, sole running prompt may receive it.
      if ((queue.queue_running ?? []).length !== 1 || (queue.queue_pending ?? []).length !== 0) throw new PlatformError("RUNTIME_BUSY", "共享后端存在其他 prompt，拒绝全局中断", "等待队列归属明确后再次取消。", 409);
      await this.request(context, "/interrupt", {});
    } else {
      throw new PlatformError("RUNTIME_BUSY", "原 prompt 不在队列且没有终态记录", "保留未知回执继续对账，不能假定已取消。", 409);
    }
    const until = Date.now() + 40_000;
    while (Date.now() < until) {
      const queueAfter = await (await this.request(context, "/queue")).json() as Queue;
      const stillQueued = [...(queueAfter.queue_pending ?? []), ...(queueAfter.queue_running ?? [])].some((item) => item[1] === promptId);
      const entry = await this.history(context, promptId);
      if (entry) this.owned(context, promptId, entry);
      if (!stillQueued && (pending || entry?.status?.completed || entry?.status?.status_str === "error")) {
        const succeeded = entry?.status?.status_str === "success" && entry.status.completed === true;
        this.receipts.record(runId, succeeded ? "succeeded" : "canceled", { cancel_receipt: { prompt_id: promptId, client_id: context.client_id, backend_terminal_confirmed: true, queue_removed: Boolean(pending), history_status: entry?.status, partial_outputs: entry?.outputs ?? {} } });
        return;
      }
      await new Promise((done) => setTimeout(done, 250));
    }
    this.receipts.record(runId, "unknown", { cancel_error: "backend_terminal_ack_timeout" });
    throw new PlatformError("RUNTIME_BUSY", "取消请求尚未确认后端终态", "按原 prompt ID 继续对账，不能直接标记取消。", 409);
  }
}
