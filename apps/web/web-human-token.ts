/**
 * Web-only credential for the local web proxy (docs/product-spec.md section 6.2).
 *
 * Decisions only the user may make (确认定稿, 不认可, 授权发行, 确认 MV, ...) are accepted by the Runtime only with the header `x-acp-human-token`.
 * The token lives in a file the Runtime creates; this module lets `vite.config.ts` add it to the `/api` requests the user's browser makes, so a click
 * on the page needs nothing extra; the normal CLI and SDK do not carry this credential.
 * This prevents accidental API approvals and cross-site browser requests, not impersonation by a process with the same local-user privileges.
 *
 * Rules (each is covered by tests/web-human-token-proxy.test.ts):
 * - A request is a page request only when it carries `sec-fetch-mode` (the spec's browser test) AND `sec-fetch-site: same-origin`. Browsers always send
 *   both and page scripts cannot forge them. Node's own fetch (undici) sends `sec-fetch-mode` alone, and a page on another origin is cross-site /
 *   same-site, so neither of those gets the token. A raw HTTP client can forge these headers; they are not proof of human presence.
 * - The page must be served under a loopback host name (localhost, 127.0.0.1, [::1]) or one listed in ACP_WEB_ALLOWED_HOSTS, and an Origin, when sent,
 *   must be that same host: a hostile site whose DNS name was rebound to 127.0.0.1 is "same-origin" to itself, but its Host is its own name, so it
 *   never gets the token.
 * - The file is read lazily on the request (it may appear after the Runtime starts) and cached until its size / mtime changes. A missing, empty
 *   or unreadable file means no header: the Runtime then answers HUMAN_ONLY and the song page tells the user to restart the web service.
 * - The token is never logged and never put in an error. The proxy hook (vite.config.ts) first removes any `x-acp-human-token` the client brought,
 *   then adds the file's token for page requests only.
 *
 * Location: ACP_WEB_HUMAN_TOKEN_FILE, else the configured data root's secrets folder (see webHumanTokenPath).
 * This file is Node-only (vite config); it must never be imported from `src/`.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export const WEB_HUMAN_TOKEN_HEADER = "x-acp-human-token";
export const WEB_HUMAN_TOKEN_FILE_ENV = "ACP_WEB_HUMAN_TOKEN_FILE";
const MAX_TOKEN_LENGTH = 512;

export type RequestHeaders = Readonly<Record<string, string | string[] | undefined>>;
export interface TokenFileSystem {
  /** A value that changes whenever the file changes; throws when the file is missing or unreadable. */
  signature(path: string): string;
  read(path: string): string;
}
const nodeFileSystem: TokenFileSystem = {
  signature(path) { const stat = statSync(path); return `${stat.size}:${stat.mtimeMs}:${stat.ino}`; },
  read(path) { return readFileSync(path, "utf8"); },
};

/** Where the token file is: the env override (resolved from the repo root when relative), else `<repo>/runtime-data/secrets/web-human-token`. */
export function webHumanTokenPath(repoRoot: string, env: Readonly<Record<string, string | undefined>>): string {
  const override = env[WEB_HUMAN_TOKEN_FILE_ENV]?.trim();
  if (override) return resolve(repoRoot, override);
  const data = resolve(repoRoot, env.ACP_DATA_DIR?.trim() || env.ACP_DATA_ROOT?.trim() || 'runtime-data/canvas-node-v2-real');
  return join(existsSync(join(data, 'secrets')) ? data : dirname(data), 'secrets', 'web-human-token');
}

const headerValue = (headers: RequestHeaders, name: string): string => {
  const value = headers[name];
  return (Array.isArray(value) ? value[0] ?? "" : value ?? "").trim().toLowerCase();
};

export const WEB_ALLOWED_HOSTS_ENV = "ACP_WEB_ALLOWED_HOSTS";
const LOOPBACK_HOSTS = ["localhost", "127.0.0.1", "[::1]"] as const;
/** The host names the page may be served under: the loopback names plus ACP_WEB_ALLOWED_HOSTS (comma separated, e.g. a LAN name you chose). */
export function allowedPageHosts(env: Readonly<Record<string, string | undefined>> = {}): ReadonlySet<string> {
  const extra = (env[WEB_ALLOWED_HOSTS_ENV] ?? "").split(",").map(item => item.trim().toLowerCase()).filter(Boolean);
  return new Set([...LOOPBACK_HOSTS, ...extra]);
}
const hostnameOf = (host: string): string => host.startsWith("[") ? host.slice(0, host.indexOf("]") + 1) : host.split(":")[0]!;

/** True only for a request the user's browser made from this page's own origin, with the page served under an allowed host name. */
export function isPageRequest(headers: RequestHeaders, hosts: ReadonlySet<string> = allowedPageHosts()): boolean {
  if (headerValue(headers, "sec-fetch-mode") === "" || headerValue(headers, "sec-fetch-site") !== "same-origin") return false;
  const host = headerValue(headers, "host");
  if (!host || !hosts.has(hostnameOf(host))) return false;
  const origin = headerValue(headers, "origin");
  if (origin) { try { if (new URL(origin).host !== host) return false; } catch { return false; } }
  return true;
}

/** The file content as a token: trimmed, printable ASCII only (it becomes a header value), never empty. */
export function normalizeHumanToken(raw: string): string | null {
  const token = raw.trim();
  return token.length > 0 && token.length <= MAX_TOKEN_LENGTH && /^[\x21-\x7e]+$/.test(token) ? token : null;
}

export interface WebHumanTokenSource {
  readonly file: string;
  /** The current token, or null when the file is missing / empty / unreadable. Reads the file only when it changed. */
  current(): string | null;
  /** The token to add to this request, or null (not a page request, or no token available). */
  tokenFor(headers: RequestHeaders): string | null;
}

export function createWebHumanTokenSource(options: { repoRoot: string; env: Readonly<Record<string, string | undefined>>; fs?: TokenFileSystem }): WebHumanTokenSource {
  const file = webHumanTokenPath(options.repoRoot, options.env), fs = options.fs ?? nodeFileSystem, hosts = allowedPageHosts(options.env);
  let cached: { signature: string; token: string } | null = null;
  const current = (): string | null => {
    let signature: string;
    try { signature = fs.signature(file); } catch { cached = null; return null; }
    if (cached && cached.signature === signature) return cached.token;
    let token: string | null = null;
    try { token = normalizeHumanToken(fs.read(file)); } catch { token = null; }
    // Only a good read is cached, so a half-written or locked file is read again on the next request.
    cached = token ? { signature, token } : null;
    return token;
  };
  return { file, current, tokenFor: (headers) => (isPageRequest(headers, hosts) ? current() : null) };
}
