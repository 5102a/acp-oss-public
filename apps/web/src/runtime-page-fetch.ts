import { PlatformError } from '@acp/sdk/http-transport';

/** Bound ordinary page reads; model calls, streams, downloads and writes keep their own deadlines. */
export async function fetchRuntimePage(input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> {
  const request = input instanceof Request ? input : undefined;
  const path = new URL(request?.url ?? String(input), 'http://acp.local').pathname;
  if ((init?.method ?? request?.method ?? 'GET').toUpperCase() !== 'GET'
    || !/^\/api\/(?:material-library(?:\/(?:catalog|packs|gallery))?|workbench\/(?:board|tasks)|runtime\/build-info|runninghub\/balance|projects|subjects|singers)$/.test(path)) return fetch(input, init);
  const deadline = AbortSignal.timeout(15000);
  const signal = AbortSignal.any([deadline, ...[request?.signal, init?.signal].filter((value): value is AbortSignal => !!value)]);
  try {
    const response = await fetch(input, { ...init, signal });
    // Vite returns an empty text/plain 500 when the Runtime connection is refused.
    if (response.status === 500 && !response.headers.get('content-type')?.includes('application/json') && !(await response.clone().text()).trim())
      throw new PlatformError('ADAPTER_UNAVAILABLE', '后台服务暂时无法响应', '后台可能正在更新，请稍后点击重试或刷新页面。', 503);
    return response;
  } catch (error) {
    if (deadline.aborted && !request?.signal.aborted && !init?.signal?.aborted)
      throw new PlatformError('ADAPTER_UNAVAILABLE', '页面数据读取超时', '后台响应较慢或暂时不可用；请稍后点击重试或刷新页面。', 503);
    throw error;
  }
}
