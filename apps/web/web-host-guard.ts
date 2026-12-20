/**
 * Host check for the web server itself (docs/plans/agent-first-cli-optimization-20261105.md section 3.9).
 *
 * The Runtime refuses requests whose Host header is a foreign name (packages/runtime/src/api/host-guard.ts), but the `/api` proxy in vite.config.ts uses
 * `changeOrigin: true`, which rewrites Host to the Runtime target: a DNS-rebound page that reaches this web server's port was therefore seen by the Runtime as a
 * numeric-address request and could make every write that is not human-only (verified: `POST /api/projects` with `Host: attacker.example.com` returned 200).
 * This middleware closes that gap where the hostile Host header is still visible, before the proxy and before any file is served.
 *
 * Rules (the same as the Runtime guard, kept in step by tests/web-host-guard.test.ts): a request is served only when its Host (port stripped) is
 *   - an IP literal (IPv4, or IPv6 in brackets);
 *   - `localhost` or any `*.localhost` name;
 *   - this machine's own host name (`os.hostname()`);
 *   - a name listed in `ACP_ALLOWED_HOSTS` (the Runtime's variable) or `ACP_WEB_ALLOWED_HOSTS` (the names the page may be served under, web-human-token.ts).
 * A request without a Host header names no domain a browser could be tricked with and is let through.
 *
 * The refusal is 403 with the usual `{code,message,fix}` envelope (VALIDATION_FAILED, as in the Runtime). Node-only: this file is used by vite.config.ts and must
 * never be imported from `src/`. It does not import Runtime code (the web app only talks to the Runtime over HTTP).
 */
import { isIP } from "node:net";
import { hostname as osHostname } from "node:os";
import type { IncomingMessage, ServerResponse } from "node:http";

export const ALLOWED_HOSTS_ENVS = ["ACP_ALLOWED_HOSTS", "ACP_WEB_ALLOWED_HOSTS"] as const;

/** The lower-case host of a Host header or an allow-list entry: port and IPv6 brackets removed, one trailing dot removed. Null when malformed. */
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

/** Whether a request with this Host header may be served. `extra` holds the allow-listed names, `own` this machine's host name (both lower-case). */
export function hostAllowed(header: string | undefined, extra: ReadonlySet<string>, own: string): boolean {
  if (header === undefined || header.trim() === "") return true;
  const host = hostOf(header);
  return host !== null && (isIP(host) !== 0 || host === "localhost" || host.endsWith(".localhost") || host === own || extra.has(host));
}

/** The names the environment adds (malformed entries are ignored). */
export function allowedWebHosts(env: Readonly<Record<string, string | undefined>> = {}): Set<string> {
  const names = ALLOWED_HOSTS_ENVS.flatMap(name => (env[name] ?? "").split(","));
  return new Set(names.map(item => hostOf(item)).filter((item): item is string => item !== null));
}

export type NextFunction = (error?: unknown) => void;

/** Connect-style middleware for the vite dev and preview servers. */
export function webHostGuard(options: { env?: Readonly<Record<string, string | undefined>>; hostname?: string } = {}) {
  const extra = allowedWebHosts(options.env), own = (options.hostname ?? osHostname()).trim().toLowerCase();
  return (req: IncomingMessage, res: ServerResponse, next: NextFunction): void => {
    const header = req.headers.host;
    if (hostAllowed(header, extra, own)) { next(); return; }
    const body = JSON.stringify({
      code: "VALIDATION_FAILED",
      message: `Host 头 "${String(header).slice(0, 80)}" 不在网页服务允许的主机名里（防 DNS 重绑定）`,
      fix: `用 127.0.0.1、localhost、本机 IP 或本机主机名访问；经域名访问时，把该名字加进 ${ALLOWED_HOSTS_ENVS[1]}（逗号分隔）后重启网页服务。`,
    });
    res.statusCode = 403;
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    res.end(body);
  };
}

/** Vite plugin: the guard runs first on the dev server and on `vite preview`, before the proxy and before static files. */
export function hostGuardPlugin(options: Parameters<typeof webHostGuard>[0] = {}) {
  const guard = webHostGuard(options);
  return {
    name: "acp-host-guard",
    enforce: "pre" as const,
    configureServer(server: { middlewares: { use(handler: typeof guard): unknown } }) { server.middlewares.use(guard); },
    configurePreviewServer(server: { middlewares: { use(handler: typeof guard): unknown } }) { server.middlewares.use(guard); },
  };
}
