/** SDK clients for CLI code that talks to the Runtime on its own (music-eval, service maintenance) instead of using the `api` that index.ts hands in. Every Runtime call of the
 * CLI goes through the SDK (HttpCreativePlatformApi): a Runtime error answer arrives as a PlatformError with the Runtime's own code, fix, request_id and details. Two policies:
 *   waitingRuntimeApi   the long-running writers (finish, release-prepare, cover candidates): waits through a restarting or draining Runtime (runtime-retry.ts, bounded by
 *                       ACP_RUNTIME_RETRY_MAX_MIN) and puts no deadline on a request: many routes legitimately hold it for minutes.
 *   failFastRuntimeApi  reads and maintenance: one request with a deadline, no waiting and no retry, so a draining or restarting Runtime is seen as it is. */
import { HttpCreativePlatformApi } from '@acp/sdk/client';
import { createRuntimeFetch, type RuntimeFetchOptions } from './runtime-retry.ts';

/** `retry` overrides the wait policy (budget, delays, sleep, log); tests use it, the commands do not. */
export function waitingRuntimeApi(baseUrl: string, fetchImpl?: typeof fetch, retry: Partial<Omit<RuntimeFetchOptions, 'runtimeUrl' | 'fetch'>> = {}): HttpCreativePlatformApi {
  return new HttpCreativePlatformApi({ baseUrl, fetch: createRuntimeFetch({ runtimeUrl: baseUrl, ...retry, ...(fetchImpl ? { fetch: fetchImpl } : {}) }) });
}

export function failFastRuntimeApi(baseUrl: string, timeoutMs: number, fetchImpl?: typeof fetch): HttpCreativePlatformApi {
  return new HttpCreativePlatformApi({ baseUrl, timeoutMs, ...(fetchImpl ? { fetch: fetchImpl } : {}) });
}
