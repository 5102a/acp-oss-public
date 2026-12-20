import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { OMP_LOCK_FILE, ompLockState } from "@acp/adapter-agent-omp";
import type { AutopilotGrants, AutopilotJobRow, AutopilotProductionRow, Executor, ExecutorContext, JobObservation, OmpJobPayload, OmpJobResult } from "./types.ts";

/**
 * The `omp` executor (docs/plans/production-autopilot-20261111.md sections 3.1, 10.2 and 11): one OMP session, one turn, for a kind's director / bible / rework job. It uses the same AgentService
 * and LocalOmpAgentAdapter as the SOP stage producer and keeps their rule: write the intent first, an unknown outcome is never resent, a receipt on disk is what settles it.
 * - The admission counts one model call per job row (spend key `ap-<hash16(idempotency_key)>`), once, however often the row is started again; which model is used stays the operator's file.
 * - Not submitted (OMP busy, route not verifiable, a session that never got an intent) is `queued` and never counts as an attempt.
 * - Submitted but no verified reply (process lost, timeout, closed turn without text) is `failed`; the next attempt is a new session and a new counted call.
 */
export interface OmpAgentLike {
  createSession(projectId: string, title?: string): Promise<{ session_id: string }>;
  stepSession(sessionId: string, input: { text: string; read_only?: boolean; context?: Record<string, unknown>; trusted_before_step?: () => Promise<void> | void }): Promise<{ reply_text: string }>;
  getSession?(sessionId: string): { messages: Array<{ role: string; metadata: Record<string, unknown> }> } | undefined;
}
/** What the adapter left on disk for one session (the local-omp-process-receipt-v1 file); only what the runner reads. */
export interface OmpReceipt { status?: string; session_id?: string; project_id?: string; stdout_jsonl?: string; stdout_sha256?: string }
export interface OmpReceiptSource {
  /** The receipt file of a session, or null when the adapter never wrote one (then no process was ever started for it). */
  read(sessionId: string): OmpReceipt | null;
  /** Another call holds the OMP state lock right now (not a stale one): wait instead of colliding. */
  lockHeld?(): boolean;
}
export interface OmpRunnerOptions {
  screenwriting?: import("../screenwriting/service.ts").ScreenwritingService;
  grants: Pick<AutopilotGrants, "admit">;
  /** The AgentService of the authorized OMP route; undefined when none is configured (the job waits, never guesses another route). */
  agent: () => OmpAgentLike | undefined;
  /** Throws when the route is not authorized right now (the operator's file, the frozen CLI); the same check the SOP model admission makes. */
  routeCheck: (projectId: string) => void;
  receipts: OmpReceiptSource;
  maxReplyChars?: number;
  deferMs?: number;
  heartbeatMs?: number;
}

const sha = (text: string): string => createHash("sha256").update(text).digest("hex");
export const DEFAULT_MAX_REPLY_CHARS = 64 * 1024;
const queuedFor = (code: string, message: string, fix: string, extra: Partial<JobObservation> = {}): JobObservation => ({ state: "queued", outcome: { code, message, fix, retryable: true, recoverable: true, issues: [] }, ...extra });
const failedWith = (code: string, message: string, fix: string): JobObservation => ({ state: "failed", outcome: { code, message: message.slice(0, 900), fix, retryable: false, recoverable: false, issues: [] } });

/** The `<hash16>` part of the model-call spend key and the downstream session key of a job row. */
export const ompSpendKey = (job: Pick<AutopilotJobRow, "idempotency_key">): string => `ap-${sha(job.idempotency_key).slice(0, 16)}`;

/** The assistant's reply text out of a verified process receipt; null when it is not one. */
export function replyOfReceipt(receipt: OmpReceipt, sessionId: string): { reply_text: string; model?: string; provider_request_id?: string } | null {
  if (receipt.status !== "verified" || typeof receipt.stdout_jsonl !== "string" || (receipt.session_id !== undefined && receipt.session_id !== sessionId)) return null;
  if (receipt.stdout_sha256 !== undefined && receipt.stdout_sha256 !== sha(receipt.stdout_jsonl)) return null;
  try {
    const events = receipt.stdout_jsonl.trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line) as { type?: string; message?: { role?: string; stopReason?: string; model?: string; responseId?: string; content?: Array<{ type: string; text?: string }> } });
    const ended = events.filter(event => event.type === "message_end" && event.message?.role === "assistant");
    const message = ended.length === 1 ? ended[0]!.message! : null;
    if (!message || message.stopReason !== "stop") return null;
    const text = (message.content ?? []).filter(part => part.type === "text").map(part => part.text ?? "").join("\n").trim();
    return text ? { reply_text: text, ...(message.model ? { model: message.model } : {}), ...(message.responseId ? { provider_request_id: message.responseId } : {}) } : null;
  } catch { return null; }
}

/** The receipt source over the adapter's own directory (`<dataRoot>/local-omp-process-receipts`). `lockHeld` is true only for a lock a live turn holds: a stale one is reclaimed by the next turn, so it never defers a job. */
export function fileReceiptSource(receiptDir: string, lockHeld?: () => boolean): OmpReceiptSource {
  return {
    read(sessionId) {
      const file = join(receiptDir, `${sha(sessionId)}.json`);
      if (!existsSync(file)) return null;
      try { return JSON.parse(readFileSync(file, "utf8")) as OmpReceipt; } catch { return { status: "unreadable" }; }
    },
    ...(lockHeld ? { lockHeld } : { lockHeld: () => ompLockState(join(receiptDir, OMP_LOCK_FILE)).state === "live" }),
  };
}

const isOmpBusy = (error: unknown): boolean => (error as { code?: string } | null)?.code === "OMP_BUSY";
const isRouteUnavailable = (error: unknown): boolean => (error as { code?: string } | null)?.code === "ADAPTER_UNAVAILABLE";

export class OmpRunner implements Executor {
  readonly capability = "omp" as const;
  constructor(private readonly options: OmpRunnerOptions) {}

  async start(job: AutopilotJobRow, production: AutopilotProductionRow, context: ExecutorContext): Promise<JobObservation> {
    const payload = job.intent as unknown as Partial<OmpJobPayload>;
    if (typeof payload.project_id !== "string" || !payload.project_id || typeof payload.prompt !== "string" || !payload.prompt.trim() || (production.project_id !== null && payload.project_id !== production.project_id))
      return failedWith("OMP_INTENT_INVALID", "导演或写作任务缺少项目或提示词，或项目不是这个制作的项目", "平台缺陷：规划器给出的作业不合法。");
    const projectId = payload.project_id;
    if (this.options.receipts.lockHeld?.())
      return queuedFor("OMP_DEFERRED", "OMP 正被别的任务占用，稍后再试", "不用处理。", { not_before_ms: context.now_ms + (this.options.deferMs ?? 10_000) });
    const admission = this.options.grants.admit(projectId, "model_call", ompSpendKey(job));
    if (!admission.admitted) return queuedFor(admission.code, admission.message, "在页面加预算，或结束这个制作。");
    const agent = this.options.agent();
    if (!agent) return this.transport("OMP_ROUTE_UNAVAILABLE", "没有可用的 OMP 路由（运营文件没有授权，或固定 CLI 已变化）", "配置并授权 OMP 路由；Runtime 会自动重试。", context);
    try { this.options.routeCheck(projectId); } catch (error) { return this.transport("OMP_ROUTE_UNAVAILABLE", `OMP 路由现在不可用：${errorText(error)}`, "核对 review-agent.json 与固定 OMP CLI；Runtime 会自动重试。", context); }
    const beat = setInterval(() => context.heartbeat(), this.options.heartbeatMs ?? 30_000);
    beat.unref?.();
    let sessionId: string | undefined;
    try {
      const session = await agent.createSession(projectId, payload.title ?? `自动制作 ${job.job_key}`);
      sessionId = session.session_id;
      context.record({ omp_session_id: sessionId });
      const turn = (text: string) => agent.stepSession(sessionId!, { text, read_only: true, context: { professional_role: payload.role ?? "Director" }, trusted_before_step: async () => this.options.routeCheck(projectId) });
      const writing = /writer/i.test(payload.role ?? '') || /outline|bible/.test(job.job_key);
      const response = writing && this.options.screenwriting
        ? await this.options.screenwriting.runBound({ projectId, kind: production.brief.kind === 'mv' ? 'mv' : 'comic', key: job.idempotency_key,
          title: payload.title ?? job.label, stage: /bible/.test(job.job_key) ? 'bible' : 'outline', prompt: payload.prompt }, turn, result => result.reply_text)
        : await turn(payload.prompt);
      return this.settled(response.reply_text, sessionId, agent, payload.max_reply_chars);
    } catch (error) {
      return this.failure(error, sessionId, context, payload.max_reply_chars);
    } finally { clearInterval(beat); }
  }

  /** After a restart (or any time a running row has no call in this process): the receipt on disk settles it, nothing is resent. */
  async observe(job: AutopilotJobRow, production: AutopilotProductionRow, context: ExecutorContext): Promise<JobObservation> {
    const sessionId = job.external_ref?.omp_session_id;
    const receipt = sessionId ? this.options.receipts.read(sessionId) : null;
    // No session, or a session the adapter never wrote an intent for: no process was started, so nothing was sent; the row simply starts again.
    if (!sessionId || !receipt) return { state: "queued", not_before_ms: context.now_ms };
    const reply = replyOfReceipt(receipt, sessionId);
    if (reply) {
      const payload = job.intent as unknown as Partial<OmpJobPayload>;
      if (this.options.screenwriting && payload.project_id && payload.prompt && (/writer/i.test(payload.role ?? '') || /outline|bible/.test(job.job_key))) {
        await this.options.screenwriting.runBound({ projectId: payload.project_id, kind: production.brief.kind === 'mv' ? 'mv' : 'comic', key: job.idempotency_key,
          title: payload.title ?? job.label, stage: /bible/.test(job.job_key) ? 'bible' : 'outline', prompt: payload.prompt, prepared: true }, async () => reply, result => result.reply_text);
      }
      return this.settled(reply.reply_text, sessionId, undefined, undefined, reply);
    }
    return failedWith("OMP_RESULT_UNKNOWN", "进程中断，结果未知；未重提。下一次尝试是新的会话", "不用处理：规划器会用新的会话再试，计入模型调用次数。");
  }

  private transport(code: string, message: string, fix: string, context: ExecutorContext): JobObservation {
    return queuedFor(code, message, fix, { transport_failure: true, not_before_ms: context.now_ms + 30_000 });
  }

  private settled(replyText: string, sessionId: string, agent?: OmpAgentLike, maxChars?: number, receiptReply?: { model?: string; provider_request_id?: string }): JobObservation {
    const text = replyText.trim(), limit = Math.min(maxChars ?? Infinity, this.options.maxReplyChars ?? DEFAULT_MAX_REPLY_CHARS);
    if (!text) return failedWith("OMP_EMPTY_REPLY", "OMP 回合结束但没有回复文本", "不用处理：规划器会用新的会话再试。");
    if (text.length > limit) return failedWith("OMP_REPLY_TOO_LARGE", `OMP 的回复有 ${text.length} 个字符，超过上限 ${limit}`, "不用处理：规划器会用新的会话再试，提示词里要求更短的输出。");
    const meta = agent?.getSession?.(sessionId)?.messages.filter(message => message.role === "assistant").at(-1)?.metadata;
    const result: OmpJobResult = { reply_text: text, session_id: sessionId,
      ...(typeof (meta?.model ?? receiptReply?.model) === "string" ? { model: String(meta?.model ?? receiptReply?.model) } : {}),
      ...(typeof (meta?.provider_request_id ?? receiptReply?.provider_request_id) === "string" ? { provider_request_id: String(meta?.provider_request_id ?? receiptReply?.provider_request_id) } : {}) };
    return { state: "passed", result, heartbeat: true };
  }

  private failure(error: unknown, sessionId: string | undefined, context: ExecutorContext, maxChars?: number): JobObservation {
    const receipt = sessionId ? this.options.receipts.read(sessionId) : null;
    if (receipt && sessionId) {
      const reply = replyOfReceipt(receipt, sessionId);
      if (reply) return this.settled(reply.reply_text, sessionId, undefined, maxChars, reply);
      if ((error as { code?: string } | null)?.code === "OMP_EMPTY_REPLY") return failedWith("OMP_EMPTY_REPLY", "OMP 回合结束但没有回复文本", "不用处理：规划器会用新的会话再试。");
      return failedWith("OMP_RESULT_UNKNOWN", `OMP 已提交但没有核验过的回复：${errorText(error)}；未重提`, "不用处理：规划器会用新的会话再试，计入模型调用次数。");
    }
    if (isOmpBusy(error)) return this.transport("OMP_BUSY", "OMP 正被别的任务占用，没有提交，稍后自动重试", "不用处理。", context);
    if (isRouteUnavailable(error)) return this.transport("OMP_ROUTE_UNAVAILABLE", `OMP 路由现在不可用，没有提交：${errorText(error)}`, "核对 review-agent.json 与固定 OMP CLI；Runtime 会自动重试。", context);
    return failedWith("OMP_CALL_FAILED", `OMP 调用失败：${errorText(error)}`, "不用处理：规划器会用新的会话再试。");
  }
}

function errorText(error: unknown): string { return (error instanceof Error ? error.message : String(error)).slice(0, 300); }
