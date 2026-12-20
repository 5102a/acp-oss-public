import { ErrorEnvelope, PlatformError } from '@acp/contract/errors';
export { PlatformError } from '@acp/contract/errors';

export interface HttpRequestOptions {
  /** No deadline unless this, a per-request timeoutMs or ACP_HTTP_TIMEOUT_MS is set: many Runtime routes legitimately hold the request for minutes. */
  timeoutMs?: number;
  signal?: AbortSignal;
}

function timeout(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > 2_147_483_647) {
    throw new PlatformError('VALIDATION_FAILED', 'HTTP timeout must be a positive integer up to 2147483647 ms', 'Set timeoutMs or ACP_HTTP_TIMEOUT_MS to a valid duration.', 400);
  }
  return value;
}

export function createRuntimeFetch(fetchImpl: typeof fetch, options: HttpRequestOptions = {}) {
  const envTimeout = typeof process !== 'undefined' ? process.env.ACP_HTTP_TIMEOUT_MS : undefined;
  const configured = options.timeoutMs ?? (envTimeout ? Number(envTimeout) : undefined);
  const timeoutMs = configured === undefined ? undefined : timeout(configured);
  return (input: Parameters<typeof fetch>[0], init: RequestInit & HttpRequestOptions = {}) => {
    const { timeoutMs: requestTimeout, ...request } = init;
    const deadline = requestTimeout ?? timeoutMs;
    const signals = [deadline === undefined ? undefined : AbortSignal.timeout(timeout(deadline)), options.signal, init.signal].filter((signal): signal is AbortSignal => !!signal);
    // Every request still carries a signal (callers and wrappers rely on one being present); without a deadline or a caller signal it never aborts.
    const signal = signals.length === 0 ? new AbortController().signal : signals.length === 1 ? signals[0]! : AbortSignal.any(signals);
    signal.throwIfAborted();
    return fetchImpl(input, { ...request, signal });
  };
}

export async function parseRuntimeResponse(response: Response): Promise<unknown> {
  if (response.status === 204) return undefined;
  const text = await response.text();
  if (!text) return undefined;
  try { return JSON.parse(text); }
  catch {
    throw new PlatformError('INTERNAL_ERROR', `Runtime returned non-JSON body (${response.status})`, 'Ensure the Runtime Host is healthy and the URL is correct.', response.status);
  }
}

export async function readRuntimeResponse<T>(method: string, path: string, response: Response): Promise<T> {
  if (response.ok) return await parseRuntimeResponse(response) as T;
  let value: unknown;
  try { value = await parseRuntimeResponse(response); } catch { /* Invalid error bodies use the generic failure below. */ }
  const parsed = ErrorEnvelope.safeParse(value);
  const error = parsed.success
    ? PlatformError.fromEnvelope(parsed.data, response.status)
    : new PlatformError('INTERNAL_ERROR', `Runtime request failed: ${method} ${path} -> HTTP ${response.status}`, 'Check Runtime Host logs; retry after resolving the underlying error.', response.status);
  // Existing standalone-client callers read status/envelope as well as PlatformError fields.
  throw Object.assign(error, { status: response.status, envelope: value });
}

export function parseRuntimeSchema<T>(schema: { parse(data: unknown): T }, data: unknown, endpoint: string): T {
  try {
    return schema.parse(data);
  } catch {
    throw new PlatformError("INTERNAL_ERROR", `Runtime response violates the contract: ${endpoint}`, "Update the Runtime Host and SDK to compatible versions.", 502);
  }
}

export function parseRuntimeInput<T>(schema: { parse(data: unknown): T }, input: unknown): T {
  try { return schema.parse(input); }
  catch (cause) {
    // Name the rejected fields: without them a page only shows "violates the public contract" and nobody can tell which input to change.
    const raw = (cause as { issues?: unknown }).issues;
    const issues = Array.isArray(raw) ? raw.slice(0, 20).map((issue: { path?: unknown; message?: unknown }) => ({ path: Array.isArray(issue.path) ? issue.path.join(".") : "", message: String(issue.message ?? "") })) : [];
    const fields = [...new Set(issues.map(issue => issue.path || "(root)"))].slice(0, 5);
    const error = new PlatformError("VALIDATION_FAILED", `SDK input violates the public contract${fields.length ? `: ${fields.join(", ")}` : ""}`, "Check the documented fields and values before submitting.", 400);
    if (issues.length) Object.defineProperty(error, "details", { value: { issues }, enumerable: false, writable: true, configurable: true });
    throw error;
  }
}

export function createRuntimeRequests(baseUrl: string, doFetch: ReturnType<typeof createRuntimeFetch>) {
  async function request<T>(method: string, path: string, body?: unknown, headers?: Record<string, string>, options?: HttpRequestOptions): Promise<T> {
    const res = await doFetch(`${baseUrl}${path}`, {
      ...options,
      method,
      ...(method === 'GET' || method === 'HEAD' ? {} : { redirect: 'error' as const }),
      headers: headers ? { ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers } : body !== undefined ? { "content-type": "application/json" } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return readRuntimeResponse<T>(method, path, res);
  }

  async function requestSchema<T>(schema: { parse(data: unknown): T }, method: string, path: string, body?: unknown, headers?: Record<string, string>, options?: HttpRequestOptions): Promise<T> {
    const data = await request(method, path, body, headers, options);
    return parseRuntimeSchema(schema, data, `${method} ${path}`);
  }

  return { request, requestSchema };
}
