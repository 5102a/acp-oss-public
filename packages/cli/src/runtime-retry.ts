/** One shared policy for "the Runtime is restarting or draining": wait, say so on stderr, send the same request again.
 * Only outcomes that prove the request did no work are always resent: the connection was refused (nothing listened) and 503 RUNTIME_MAINTENANCE
 * (the Runtime refused new work while draining). A reset or closed socket is also resent for reads, and for writes only when the caller says every
 * write carries its idempotency key (`idempotentWrites`). The wait is bounded by ACP_RUNTIME_RETRY_MAX_MIN (default 10 minutes);
 * past it the failure is ADAPTER_UNAVAILABLE (exit 6). */
import { PlatformError } from '@acp/contract';
import { EXIT_CODE } from './exit-codes.ts';

/** Exit codes shared by every command group (docs/cli-operations.md, `acp help`). */
export const EXIT_RUNTIME_UNREACHABLE = EXIT_CODE.ADAPTER_UNAVAILABLE!;
export const EXIT_INTERNAL_ERROR = EXIT_CODE.INTERNAL_ERROR!;
export const EXIT_RETRY_LATER = EXIT_CODE.RUNTIME_MAINTENANCE!;

export const DEFAULT_RUNTIME_RETRY_MAX_MIN = 10;
/** ACP_RUNTIME_RETRY_MAX_MIN in milliseconds; 0 means do not wait; a missing or invalid value means the default. */
export function runtimeRetryMaxMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.ACP_RUNTIME_RETRY_MAX_MIN?.trim();
  const minutes = raw ? Number(raw) : NaN;
  return (Number.isFinite(minutes) && minutes >= 0 ? minutes : DEFAULT_RUNTIME_RETRY_MAX_MIN) * 60_000;
}

export type RuntimeWaitReason = 'maintenance' | 'refused' | 'reset';

/** The Runtime stayed unreachable or draining for the whole wait budget. */
export class RuntimeUnavailable extends PlatformError {
  readonly runtimeUrl: string;
  readonly reason: RuntimeWaitReason;
  readonly waitedMs: number;
  constructor(runtimeUrl: string, reason: RuntimeWaitReason, waitedMs: number, maxWaitMs: number, detail: string) {
    const url = JSON.stringify(runtimeUrl);
    super('ADAPTER_UNAVAILABLE',
      `Runtime ${runtimeUrl} ${REASON_TEXT[reason]}，${maxWaitMs === 0 ? '未等待（ACP_RUNTIME_RETRY_MAX_MIN=0）' : `已等待 ${seconds(waitedMs)}仍未恢复（上限 ${maxWaitMs / 60_000} 分钟）`}${detail ? `：${detail}` : ''}`,
      `用 acp service maintenance-status --base-url ${url} 看 Runtime 是否在维护排空、是否可安全重启；Runtime 进程不在线时这条命令同样退出 6，用 acp service runtime-start 拉起（已在线时它什么都不做；service status 查的是 ComfyUI，不是 Runtime），恢复后用 acp service build-info 确认版本；`
      + '已完成的步骤会沿用原任务和原提交键，不重复提交；等待上限用 ACP_RUNTIME_RETRY_MAX_MIN（分钟）调整。', 503);
    this.runtimeUrl = runtimeUrl; this.reason = reason; this.waitedMs = waitedMs;
  }
}
const REASON_TEXT: Record<RuntimeWaitReason, string> = { maintenance: '正在维护排空（503 RUNTIME_MAINTENANCE）', refused: '连接被拒绝（ECONNREFUSED）', reset: '连接被重置（没有收到任何 HTTP 响应）' };
const seconds = (ms: number): string => ms < 90_000 ? `${Math.round(ms / 1000)} 秒` : `${(ms / 60_000).toFixed(1)} 分钟`;

const codesOf = (error: unknown): string[] => {
  const codes: string[] = [];
  for (let cause: any = error, depth = 0; cause && depth < 5; cause = cause.cause, depth++) if (typeof cause.code === 'string') codes.push(cause.code);
  return codes;
};
/** The request got no HTTP answer: refused (nothing was delivered) or reset / closed (it may have been delivered). */
export function connectionFailure(error: unknown): 'refused' | 'reset' | null {
  if (error instanceof RuntimeUnavailable) return error.reason === 'refused' ? 'refused' : error.reason === 'reset' ? 'reset' : null;
  const codes = codesOf(error);
  if (codes.includes('ECONNREFUSED')) return 'refused';
  return codes.some(code => ['ECONNRESET', 'UND_ERR_SOCKET', 'EPIPE'].includes(code)) ? 'reset' : null;
}
/** Any failure to talk to the Runtime (no answer, timeout, DNS, abort): reported as ADAPTER_UNAVAILABLE (exit 6) instead of a bare INTERNAL_ERROR. */
export function isNetworkError(error: unknown): boolean {
  if (error instanceof PlatformError) return error instanceof RuntimeUnavailable;
  if (connectionFailure(error)) return true;
  if (codesOf(error).some(code => /^(ECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|UND_ERR_)/.test(code))) return true;
  const named = error as { name?: unknown; message?: unknown };
  return ['TimeoutError', 'AbortError'].includes(String(named?.name)) || (error instanceof TypeError && /fetch failed/i.test(String(named?.message)));
}
/** What a caller should wait out: the Runtime said "draining" (503 RUNTIME_MAINTENANCE: it refused before creating anything), or nobody answered
 * (still unreachable after the wait budget, or a connection refused / reset). null for every other failure. */
export function runtimeWaitKind(error: unknown): 'maintenance' | 'unreachable' | null {
  if (error instanceof RuntimeUnavailable) return 'unreachable';
  if (error instanceof PlatformError && error.code === 'RUNTIME_MAINTENANCE') return 'maintenance';
  return connectionFailure(error) ? 'unreachable' : null;
}

export interface RuntimeFetchOptions {
  runtimeUrl: string;
  fetch?: typeof fetch;
  /** Wait budget in milliseconds; defaults to ACP_RUNTIME_RETRY_MAX_MIN. */
  maxWaitMs?: number;
  /** Resend a write after a reset too (the caller's writes all carry an idempotency key, so a replay returns the original result). */
  idempotentWrites?: boolean;
  firstDelayMs?: number;
  maxDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** One line per wait; defaults to stderr. */
  log?: (line: string) => void;
}

const methodOf = (input: Parameters<typeof fetch>[0], init?: RequestInit): string => (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
async function isMaintenance(response: Response): Promise<boolean> {
  if (response.status !== 503) return false;
  try { return (await response.clone().json())?.code === 'RUNTIME_MAINTENANCE'; } catch { return false; }
}

/** A fetch that waits through a restarting or draining Runtime. Everything else (any other status, any other error) is returned or thrown at once. */
export function createRuntimeFetch(options: RuntimeFetchOptions): typeof fetch {
  const base = options.fetch ?? globalThis.fetch.bind(globalThis);
  const runtimeUrl = options.runtimeUrl.replace(/\/+$/, '');
  const maxWaitMs = options.maxWaitMs ?? runtimeRetryMaxMs();
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>(done => setTimeout(done, ms)));
  const now = options.now ?? Date.now;
  const log = options.log ?? ((line: string) => { process.stderr.write(line + '\n'); });
  const firstDelay = options.firstDelayMs ?? 2000, maxDelay = options.maxDelayMs ?? 15_000;
  return async (input, init) => {
    const started = now(), method = methodOf(input, init), read = method === 'GET' || method === 'HEAD';
    for (let delay = firstDelay; ; delay = Math.min(maxDelay, delay * 2)) {
      let reason: RuntimeWaitReason, detail = '', draining: Response | null = null, failed: unknown = null;
      try {
        const response = await base(input instanceof Request ? input.clone() : input, init);
        if (!await isMaintenance(response)) return response;
        draining = response; reason = 'maintenance';
      } catch (error) {
        const failure = connectionFailure(error);
        if (!failure || (failure === 'reset' && !read && !options.idempotentWrites)) throw error;
        failed = error; reason = failure; detail = String((error as { cause?: { message?: unknown } })?.cause?.message ?? (error as Error)?.message ?? '').slice(0, 200);
      }
      const waited = now() - started;
      if (waited + delay > maxWaitMs) {
        // No wait budget at all: hand the caller exactly what happened (the 503 envelope becomes RUNTIME_MAINTENANCE, exit 26; a refusal stays a plain network error).
        if (maxWaitMs === 0) { if (draining) return draining; throw failed; }
        void draining?.body?.cancel().catch(() => undefined);
        throw new RuntimeUnavailable(runtimeUrl, reason, waited, maxWaitMs, detail);
      }
      void draining?.body?.cancel().catch(() => undefined);
      log(`[acp] Runtime ${runtimeUrl} ${REASON_TEXT[reason]}，已等待 ${seconds(waited)}（上限 ${maxWaitMs / 60_000} 分钟），${seconds(delay)}后重试 ${method}`);
      await sleep(delay);
    }
  };
}
