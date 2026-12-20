import { PlatformError } from "@acp/contract";
import { webOriginAllowlist } from "./human-only.ts";

/**
 * Read routes of the music library are for the user's own pages and for local tools (product spec 2.7): a page on another origin must not read the library,
 * and neither may a page that merely embeds its media. The check looks at what the browser says about the caller:
 *  - `Origin` when present (a `null` origin is refused), else `Referer` (media elements send only that);
 *  - allowed: the web origins the Runtime was configured with (`webOriginAllowlist`) and the Runtime's own page on a loopback host;
 *  - neither header: a CLI / agent / address-bar call, allowed, unless the browser marks the request `Sec-Fetch-Site: cross-site`.
 * The Host header only counts as "own origin" for loopback names, so a rebound DNS name cannot call itself same-origin.
 */
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

type HeaderBag = Record<string, string | string[] | undefined>;
const one = (value: string | string[] | undefined): string | undefined => (Array.isArray(value) ? value[0] : value)?.trim() || undefined;
const originOf = (value: string): string | null => { try { const url = new URL(value); return url.origin === "null" ? null : url.origin; } catch { return null; } };

/** Why the request must be refused, or null when it may read. Pure: tests call it with a header bag. */
export function crossOriginReadProblem(headers: HeaderBag | undefined, webOrigins?: readonly string[]): string | null {
  const bag = headers ?? {};
  const allowed = new Set(webOriginAllowlist(webOrigins).map(item => originOf(item)).filter((item): item is string => !!item));
  const host = one(bag.host);
  if (host) {
    const hostname = host.startsWith("[") ? host.slice(0, host.indexOf("]") + 1) : host.split(":")[0]!;
    if (LOOPBACK_HOSTS.has(hostname.toLowerCase())) for (const scheme of ["http", "https"]) { const own = originOf(`${scheme}://${host}`); if (own) allowed.add(own); }
  }
  const origin = one(bag.origin);
  if (origin !== undefined) {
    const parsed = origin === "null" ? null : originOf(origin);
    return parsed && allowed.has(parsed) ? null : `来源 ${origin} 不在曲库允许的页面之内`;
  }
  const referer = one(bag.referer);
  if (referer !== undefined) {
    const parsed = originOf(referer);
    return parsed && allowed.has(parsed) ? null : "引用页不在曲库允许的页面之内";
  }
  return one(bag["sec-fetch-site"]) === "cross-site" ? "浏览器标明这是跨站请求" : null;
}

/** Throws the 403 the library read routes answer with when the caller is a page on another origin. */
export function assertSameOriginRead(request: { headers?: HeaderBag } | undefined, webOrigins?: readonly string[]): void {
  const problem = crossOriginReadProblem(request?.headers, webOrigins);
  if (problem) throw new PlatformError("VALIDATION_FAILED", `曲库只供本机页面读取：${problem}`, "请从曲库页面或歌曲页面打开；脚本和 Agent 不带来源信息即可读取。", 403);
}
