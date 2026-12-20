/**
 * Reads of the unified SOP pages (docs/product-spec.md section 11): the production index, the drama wizard view and the rollback impact preview. All three are
 * read-only routes; the page codes against their paths (`/api` prefix) and checks every answer with the contract's schema, so a Runtime that answers something
 * else shows an error instead of a half-drawn page. The only write the drama wizard makes is the human-only decide (action rework) through `sdk.decideDramaSop`
 * and the checkpoint approval through `sdk.approveDramaSopCheckpoint`; both are page buttons and neither is called from here.
 */
import { DramaSopRevisePreview, DramaSopWizardView, SopWizardIndex, type DramaSopRevisePreviewRequest } from "@acp/contract/sop";
/** The part of a contract schema the page uses (the web does not import zod itself: the schemas come from @acp/contract). */
interface ReadSchema<T> { safeParse(value: unknown): { success: true; data: T } | { success: false } }

/** A failed read, in the shape reviewError / isConflict read (code, message, fix, httpStatus). */
export class SopWizardApiError extends Error {
  readonly code: string;
  readonly fix: string;
  readonly httpStatus: number;
  constructor(message: string, httpStatus: number, code = "", fix = "") {
    super(message);
    this.name = "SopWizardApiError";
    this.code = code;
    this.fix = fix;
    this.httpStatus = httpStatus;
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const READ_DEADLINE_MS = 15_000;

export interface SopWizardClientOptions { transport?: typeof fetch; base?: string; deadlineMs?: number }

export class SopWizardClient {
  protected readonly transport: typeof fetch;
  private readonly base: string;
  private readonly deadlineMs: number;
  constructor(options: SopWizardClientOptions = {}) {
    this.transport = options.transport ?? ((...args) => fetch(...args));
    this.base = (options.base ?? "/api").replace(/\/$/, "");
    this.deadlineMs = options.deadlineMs ?? READ_DEADLINE_MS;
  }

  /** Every drama run and every started MV aspect, for the list screen. */
  index(signal?: AbortSignal): Promise<SopWizardIndex> {
    return this.request(SopWizardIndex, "/sop-wizard/index", undefined, signal);
  }
  dramaView(projectId: string, runId: string, signal?: AbortSignal): Promise<DramaSopWizardView> {
    return this.request(DramaSopWizardView, `/projects/${encodeURIComponent(projectId)}/sop-runs/${encodeURIComponent(runId)}/wizard-view`, undefined, signal);
  }
  /** What a rollback to a stage would redo, keep, cancel and cost. Read-only: nothing changes until the user confirms the decide. */
  reviseImpact(projectId: string, runId: string, body: DramaSopRevisePreviewRequest, signal?: AbortSignal): Promise<DramaSopRevisePreview> {
    return this.request(DramaSopRevisePreview, `/projects/${encodeURIComponent(projectId)}/sop-runs/${encodeURIComponent(runId)}/revise-preview`, body, signal);
  }

  protected async request<T>(schema: ReadSchema<T>, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), this.deadlineMs);
    const onAbort = () => deadline.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    let response: Response;
    try {
      response = await this.transport(`${this.base}${path}`, body === undefined
        ? { method: "GET", signal: deadline.signal }
        : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: deadline.signal });
    } catch (failure) {
      if (signal?.aborted) throw failure;
      throw new SopWizardApiError("无法连接 Runtime，请确认本机服务已启动后再试", 0, "ADAPTER_UNAVAILABLE");
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
    const raw = await response.text();
    let value: unknown = null;
    if (raw) { try { value = JSON.parse(raw); } catch { value = raw; } }
    if (!response.ok) {
      const envelope = isRecord(value) ? (isRecord(value.error) ? value.error : value) : {};
      const fallback = response.status === 500 && !raw ? "后台服务暂时无法响应" : "";
      throw new SopWizardApiError(typeof envelope.message === "string" ? envelope.message : typeof value === "string" ? value : fallback, response.status,
        typeof envelope.code === "string" ? envelope.code : response.status === 500 && !raw ? "ADAPTER_UNAVAILABLE" : "", typeof envelope.fix === "string" ? envelope.fix : "");
    }
    const parsed = schema.safeParse(value);
    if (!parsed.success) throw new SopWizardApiError("Runtime 返回的内容和页面不匹配，请让 Agent 确认版本一致后刷新", response.status, "SCHEMA_MISMATCH");
    return parsed.data;
  }
}

export const defaultSopWizardClient = new SopWizardClient();
