import { isIP } from "node:net";
import { hostname as osHostname } from "node:os";
import type { FastifyInstance } from "fastify";

/**
 * Browser-borne attacks on a Runtime that listens on a local address (docs/plans/agent-first-cli-optimization-20261105.md section 3.9).
 *
 * DNS rebinding: a hostile page whose domain is re-pointed at 127.0.0.1 is "same-origin" to itself, so CORS never applies and its scripts can call every
 * route, including the writes. What it cannot change is the `Host` header: the browser sends the hostile domain. So every request is refused unless its
 * Host (port stripped) is one of:
 *   - an IP literal (IPv4 or IPv6 in brackets): CLI, SDK, scripts, the vite proxy and the LAN address all use one;
 *   - `localhost` or any `*.localhost` name (loopback by specification);
 *   - this machine's own host name (`os.hostname()`);
 *   - a name listed in `ACP_ALLOWED_HOSTS` (comma separated, ports optional): the way to reach the Runtime through a DNS name or a reverse proxy.
 * A request without a Host header (HTTP/1.0 tools) names no domain a browser could be tricked with and is let through.
 *
 * Cross-site writes: a hostile page can also fire a "simple" request (form post, text/plain fetch) at the numeric address, which carries an allowed Host. Browsers
 * mark those `Sec-Fetch-Site: cross-site` and page scripts cannot forge the header, so every method except GET / HEAD / OPTIONS with that value is refused.
 * Callers that are not browsers (CLI, SDK, Node fetch, curl) send no such header.
 *
 * The web page keeps working because it never reaches the Runtime under its own name: the page calls its own `/api`, the vite proxy (`apps/web/vite.config.ts`,
 * `changeOrigin: true`) rewrites Host to the Runtime target (`ACP_WEB_RUNTIME_URL`, default `http://127.0.0.1:8789`, an IP literal), forwards the browser's
 * `Sec-Fetch-Site: same-origin` untouched and adds the web credential (`x-acp-human-token`) exactly as before; the credential check in `human-only.ts` is
 * independent and runs after this guard. If `ACP_WEB_RUNTIME_URL` or `ACP_URL` names a host (not an IP), it must be this machine's host name or be listed in
 * `ACP_ALLOWED_HOSTS` on the Runtime side. Known limit: because that proxy rewrites Host, a rebound name that reaches the web server's own port is not seen here; the proxy still
 * withholds the credential from such pages (`web-human-token.ts`), so the user's decisions stay safe, but other writes need a Host check in the web server itself.
 *
 * The refusal is 403 VALIDATION_FAILED (exit 2 in the CLI, the same code `same-origin.ts` uses for foreign pages) in the usual `{code,message,fix,request_id}` envelope. The hook
 * answers it itself instead of throwing a PlatformError, so this module adds no workspace import (the architecture inventory counts them) and needs no new error code.
 */
export const ALLOWED_HOSTS_ENV = "ACP_ALLOWED_HOSTS";
const READ_ONLY_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/** The lower-case host of a Host header or an ACP_ALLOWED_HOSTS entry: port and IPv6 brackets removed, one trailing dot removed. Null when malformed. */
export function hostOf(value: string): string | null {
  const text = value.trim().toLowerCase();
  if (!text) return null;
  if (text.startsWith("[")) {
    const end = text.indexOf("]"), rest = end < 0 ? "x" : text.slice(end + 1);
    return end > 1 && /^(:\d{1,5})?$/.test(rest) && isIP(text.slice(1, end)) === 6 ? text.slice(1, end) : null;
  }
  const first = text.indexOf(":");
  if (first >= 0 && text.indexOf(":", first + 1) >= 0) return isIP(text) === 6 ? text : null; // a bare IPv6 literal
  if (first >= 0 && !/^\d{1,5}$/.test(text.slice(first + 1))) return null;
  const host = (first >= 0 ? text.slice(0, first) : text).replace(/\.$/, "");
  return host || null;
}

/** Whether a request with this Host header may be served. `extra` holds the ACP_ALLOWED_HOSTS names, `own` this machine's host name (both lower-case). */
export function hostAllowed(header: string | undefined, extra: ReadonlySet<string>, own: string): boolean {
  if (header === undefined || header.trim() === "") return true;
  const host = hostOf(header);
  return host !== null && (isIP(host) !== 0 || host === "localhost" || host.endsWith(".localhost") || host === own || extra.has(host));
}

/** The names ACP_ALLOWED_HOSTS lists (malformed entries are ignored). */
export function allowedHostsFromEnv(env: NodeJS.ProcessEnv = process.env): Set<string> {
  return new Set((env[ALLOWED_HOSTS_ENV] ?? "").split(",").map(item => hostOf(item)).filter((item): item is string => item !== null));
}

/** Global `onRequest` hook; the allowed names are read once at registration (restart the Runtime after changing ACP_ALLOWED_HOSTS). */
export function registerHostGuard(app: FastifyInstance, options: { env?: NodeJS.ProcessEnv; hostname?: string } = {}): void {
  const extra = allowedHostsFromEnv(options.env), own = (options.hostname ?? osHostname()).trim().toLowerCase();
  app.addHook("onRequest", async (req, reply) => {
    const header = req.headers.host;
    const refuse = (message: string, fix: string) => reply.code(403).send({ code: "VALIDATION_FAILED", message, fix, request_id: req.id });
    if (!hostAllowed(header, extra, own))
      return refuse(`Host 头 "${String(header).slice(0, 80)}" 不在 Runtime 允许的主机名里（防 DNS 重绑定）`,
        `用 127.0.0.1、localhost、本机 IP 或本机主机名访问；经域名或反向代理访问时，把该名字加进 Runtime 的 ${ALLOWED_HOSTS_ENV}（逗号分隔）后重启。`);
    if (!READ_ONLY_METHODS.has(req.method) && String(req.headers["sec-fetch-site"] ?? "").trim().toLowerCase() === "cross-site")
      return refuse("拒绝来自其他网站页面的写请求（Sec-Fetch-Site: cross-site）", "写操作只接受 CLI、SDK 和本平台页面（同源）；不要从别的网站页面调用 Runtime。");
  });
}
