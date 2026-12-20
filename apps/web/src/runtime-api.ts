import { PlatformError } from '@acp/sdk/http-transport';
import { HUMAN_ONLY_MESSAGE } from './human-only.ts';

export const RUNTIME_API_BASE = '/api';

export function materialDownloadUrl(materialId: string): string {
  return `${RUNTIME_API_BASE}/materials/${encodeURIComponent(materialId)}/download`;
}

/**
 * The material id behind a Runtime media URL (`/api/materials/<id>/download` or `/poster`, also with a host in front); null for anything else
 * (a /showcase/ sample, an external link, a blob URL), which has no Runtime record to describe.
 */
export function materialIdFromUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  const match = /^(?:https?:\/\/[^/?#]+)?\/api\/materials\/([^/?#]+)\/(?:download|poster)(?:[?#]|$)/.exec(url.trim());
  if (!match) return null;
  try { const id = decodeURIComponent(match[1]!); return id && !/[\s/\\]/.test(id) ? id : null; } catch { return null; }
}

export function materialThumbUrl(materialId: string, mime = ""): string {
  return /^image\/(png|jpeg|webp)$/.test(mime.toLowerCase()) || mime.toLowerCase().startsWith("video/")
    ? materialPosterUrl(materialId) : materialDownloadUrl(materialId);
}

export function materialPosterUrl(materialId: string): string {
  return `${RUNTIME_API_BASE}/materials/${encodeURIComponent(materialId)}/poster`;
}

/**
 * 把后端/SDK 的技术错误翻译成用户能看懂的话。
 *
 * SDK 层会把 HTTP 方法、路径和状态码拼进 message（这对排查有价值，
 * 不该在 SDK 里删掉），但它被直接渲染到界面上就变成了：
 *   "Runtime request failed: GET /workbench/tasks?limit=25&offset=0 -> HTTP 500
 *    处理建议：Check Runtime Host logs; retry after resolving the underlying error."
 * 普通用户看到 HTTP 状态码和英文排查建议，既看不懂也不知道下一步做什么。
 *
 * 这里做一次面向用户的改写：保留"发生了什么"和"你可以做什么"，
 * 把路径与状态码收进括号作为附注，技术细节仍可查但不喧宾夺主。
 */
function humanizeRuntimeError(message: string, fix?: unknown): string | null {
  // SDK 的通用运行时失败：Runtime request failed: <METHOD> <path> -> HTTP <code>
  const requestFailed = /Runtime request failed:\s*(\w+)\s+(\S+?)\s*->\s*HTTP\s*(\d{3})/i.exec(message);
  if (requestFailed) {
    const [, method, rawPath, status] = requestFailed;
    const pathOnly = rawPath.split('?')[0];
    const code = Number(status);
    const what = /\/runtime\/|Runtime 处理失败/.test(message) || pathOnly.startsWith('/runtime')
      ? '后台服务'
      : '数据服务';
    const action = code >= 500
      ? `请稍后重试；若持续出现，检查${what}是否在运行。`
      : code === 404
        ? '请求的内容不存在，可能已被删除。'
        : code === 403 || code === 401
          ? '当前账号没有权限，或登录已失效。'
          : '请检查输入后重试。';
    return `暂时读不到数据。${action}（${method} ${pathOnly} · HTTP ${code}）`;
  }
  // 后端统一信封里的英文排查建议不直接展示给用户
  if (typeof fix === 'string' && /Check Runtime Host logs|retry after resolving the underlying error/i.test(fix)) {
    return /HTTP 5\d\d|[Rr]untime/.test(message)
      ? '暂时读不到数据。请稍后重试；若持续出现，检查后台服务是否在运行。'
      : null;
  }
  return null;
}

export function formatApiError(error: unknown): string {
  if (error instanceof PlatformError && error.code === "HUMAN_ONLY") return HUMAN_ONLY_MESSAGE;
  if (error instanceof PlatformError) {
    const human = humanizeRuntimeError(error.message, error.fix);
    if (human) return human;
    return `${error.message} 处理建议：${error.fix}`;
  }
  const message = error instanceof Error ? error.message : String(error);
  const jsonStart = message.indexOf("{");
  if (jsonStart >= 0) {
    try {
      const detail = JSON.parse(message.slice(jsonStart)) as { message?: unknown; fix?: unknown };
      if (typeof detail.message === "string") {
        const human = humanizeRuntimeError(detail.message, detail.fix);
        if (human) return human;
        return `${detail.message}${typeof detail.fix === "string" && detail.fix ? `。建议：${detail.fix}` : ""}`;
      }
    } catch {
      // Keep the original message when the backend did not return an error envelope.
    }
  }
  const human = humanizeRuntimeError(message);
  return human ?? message;
}
