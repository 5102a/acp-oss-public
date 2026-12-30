import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { delimiter } from "node:path";
import { PlatformError } from "@acp/contract";

/**
 * Independent fail-closed zero-paid isolation guard (W1-P0).
 *
 * Three hard layers:
 * 1. Independent master switch (`ACP_ZERO_PAID_MODE=1` or process-level lock) blocking all
 *    external/cloud/LLM/OMP/listening/search/upload/publish/non-commercial-music entry points
 *    before any network I/O or subprocess launch.
 * 2. Minimal allowlisted subprocess environment builder for offline AVS & mv-eval child processes
 *    (zero leakage of `*_API_KEY`, `*_TOKEN`, `*_SECRET`, `HTTP_PROXY`, `HTTPS_PROXY`, etc.).
 * 3. Process-level outbound network guard (`fetch`, `http`, `https`, TCP `net.Socket.connect`)
 *    recording and blocking outbound egress so tests can assert `outboundCount === 0`.
 */

export const ZERO_PAID_MODE_ENV = "ACP_ZERO_PAID_MODE" as const;

export type ZeroPaidBlockedSurface =
  | "image_search"
  | "media_download"
  | "media_upload_publish"
  | "automatic_mv_schedule"
  | "llm_gateway"
  | "omp_cli"
  | "listening_gateway"
  | "cloud_task_submit"
  | "non_commercial_music_generation";

const SURFACE_LABELS: Readonly<Record<ZeroPaidBlockedSurface, string>> = {
  image_search: "外部素材/查图检索",
  media_download: "外网公共媒体下载",
  media_upload_publish: "外部平台上传、发布或草稿投递",
  automatic_mv_schedule: "云端自动 MV 调度",
  llm_gateway: "外部 LLM 网关调用",
  omp_cli: "OMP 外部模型 CLI 调用",
  listening_gateway: "外部听审/音频评审网关调用",
  cloud_task_submit: "云端任务提交或远端下载",
  non_commercial_music_generation: "云端或非商用音乐生成入口",
};

const TRUTHY_ZERO_PAID_VALUES = new Set(["1", "true", "yes", "on", "enforce", "strict"]);

let processZeroPaidOverride: boolean | null = null;
let zeroPaidLockDepth = 0;

/** Programmatically locks or unlocks process-wide zero-paid mode (`null` restores env-driven behavior). */
export function setZeroPaidModeOverride(enabled: boolean | null): void {
  processZeroPaidOverride = enabled;
}

/** Runs an async or sync callback under hard-locked zero-paid mode, restoring prior override on exit. */
export async function withZeroPaidMode<T>(fn: () => T | Promise<T>): Promise<T> {
  zeroPaidLockDepth += 1;
  try {
    return await fn();
  } finally {
    zeroPaidLockDepth = Math.max(0, zeroPaidLockDepth - 1);
  }
}

function envEnablesZeroPaid(env: NodeJS.ProcessEnv | undefined): boolean {
  const raw = env?.[ZERO_PAID_MODE_ENV]?.trim().toLowerCase();
  return raw !== undefined && TRUTHY_ZERO_PAID_VALUES.has(raw);
}

/**
 * True whenever zero-paid isolation is enabled via programmatic lock (`withZeroPaidMode` /
 * `setZeroPaidModeOverride(true)`), process-level `process.env.ACP_ZERO_PAID_MODE`, or the
 * caller-supplied `env`. Always takes the stricter intersection so passing `env: {}` or
 * `env: { ACP_ZERO_PAID_MODE: "0" }` can never downgrade an active process-level lock.
 */
export function isZeroPaidMode(env?: NodeJS.ProcessEnv): boolean {
  if (zeroPaidLockDepth > 0 || processZeroPaidOverride === true) return true;
  if (envEnablesZeroPaid(process.env)) return true;
  if (env !== undefined && envEnablesZeroPaid(env)) return true;
  return false;
}

/**
 * Fail-closed guard invoked at the very top of every external/cloud/non-commercial entry point.
 * Throws `PAID_AUTHORIZATION_REQUIRED` (HTTP 403) before any network I/O or subprocess spawn.
 */
export function assertZeroPaidAllowed(
  surface: ZeroPaidBlockedSurface,
  detail?: string,
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (!isZeroPaidMode(env)) return;
  const label = SURFACE_LABELS[surface];
  const suffix = detail ? `（${detail}）` : "";
  throw new PlatformError(
    "PAID_AUTHORIZATION_REQUIRED",
    `零付费硬隔离已开启（${ZERO_PAID_MODE_ENV}），禁止执行${label}${suffix}`,
    "关闭付费/外网路径，仅使用本地离线零付费通道（AVS 离线渲染、本地授权母带与离线 mv-eval）。",
    403,
  );
}

function normalizeMusicSourceToken(value: string): { spaced: string; compact: string } {
  const spaced = value
    .toLowerCase()
    .replace(/[_\-./\\:()[\]{},;|"'\s]+/g, " ")
    .trim();
  return { spaced, compact: spaced.replace(/\s+/g, "") };
}

const NON_COMMERCIAL_OR_CLOUD_MUSIC_RULES: ReadonlyArray<{
  token: string;
  spaced?: RegExp;
  compact?: RegExp;
}> = [
  { token: "yue", spaced: /\byue(?:\s*\d+)?\b/, compact: /yue\d*/ },
  { token: "musicgen", spaced: /\bmusic\s*gen(?:[a-z0-9]*)?\b/, compact: /musicgen/ },
  { token: "audiocraft", spaced: /\baudio\s*craft\b/, compact: /audiocraft/ },
  { token: "cc-by-nc", spaced: /\bcc\s*by\s*nc\b|\bnon\s*commercial\b|\bnc\s*(?:4(?:\s*0)?|3(?:\s*0)?|sa|nd)?\b/, compact: /ccbync|noncommercial|nc(?:40|30|sa|nd)/ },
  { token: "suno", spaced: /\bsuno(?:v?\d+)?\b/, compact: /suno/ },
  { token: "udio", spaced: /\budio(?:\s*v?\d+)?\b/, compact: /(?<![at])udio(?:v?\d+)?/ },
  { token: "minimax-music", spaced: /\bminimax\s*music\b/, compact: /minimaxmusic/ },
  { token: "mulacover", spaced: /\bmula\s*cover(?:v?\d+)?\b/, compact: /mulacover/ },
  { token: "runninghub", spaced: /\brunning\s*hub\b/, compact: /runninghub/ },
];

const ALLOWED_ZERO_PAID_ENGINE_PATTERNS: ReadonlyArray<RegExp> = [
  /^local\s+(?:licensed|synthesized|ffmpeg|offline|original)\b/,
  /^ace\s+step(?:\s+\d+(?:\s+\d+)*)?(?:\s+(?:mit|apache(?:\s+2\s+0)?))?$/,
  /^(?:original|user\s+(?:owned|uploaded|licensed)|self\s+owned)(?:\s+master|\s+audio)?$/,
  /^synthesized\s+master$/,
];

const ALLOWED_ZERO_PAID_LICENSE_PATTERNS: ReadonlyArray<RegExp> = [
  /^mit(?:\s+license)?$/,
  /^cc\s*0(?:\s+1\s+0)?(?:\s+universal)?$/,
  /^apache(?:\s+2(?:\s+0)?)?$/,
  /^bsd(?:\s+[23]\s+clause)?$/,
  /^isc$/,
  /^public\s+domain$/,
  /^(?:licensed\s+local|local\s+licensed|commercial\s+licensed|self\s+owned|original\s+self\s+owned|user\s+owned|proprietary|zero\s+paid\s+local)$/,
];

function assertRuleNotBlocked(field: string, value: string): void {
  const { spaced, compact } = normalizeMusicSourceToken(value);
  for (const rule of NON_COMMERCIAL_OR_CLOUD_MUSIC_RULES) {
    if ((rule.spaced && rule.spaced.test(spaced)) || (rule.compact && rule.compact.test(compact))) {
      throw new PlatformError(
        "PAID_AUTHORIZATION_REQUIRED",
        `零付费商用隔离拒绝非商用权重或云端音乐来源（${field} 命中 ${rule.token}）`,
        "仅允许合法授权的本地成品歌母带、本地 FFmpeg 合成 48kHz 母带或符合商用许可的离线音源（如 ACE-Step 1.5 MIT / MIT / CC0 / Apache-2.0 / 自有授权），严禁接入 YuE / MusicGen / CC-BY-NC 4.0 权重或云端生成接口。",
        403,
      );
    }
  }
}

/**
 * Rejects non-commercial CC-BY-NC 4.0 weights (e.g. YuE / MusicGen) and cloud music generators
 * in the zero-paid local audio registration and matrix pipeline, normalizing separators
 * (`_`, `-`, `.`, `/`, whitespace) and enforcing source/license allowlists.
 */
export function assertZeroPaidMusicSourceAllowed(source: {
  engine?: string | null;
  provider?: string | null;
  source?: string | null;
  license?: string | null;
  license_note?: string | null;
  licenseNote?: string | null;
  model?: string | null;
  model_id?: string | null;
  modelId?: string | null;
  origin?: string | null;
}): void {
  const fields: Array<[string, string | null | undefined]> = [
    ["engine", source.engine],
    ["provider", source.provider],
    ["source", source.source],
    ["license", source.license],
    ["license_note", source.license_note],
    ["licenseNote", source.licenseNote],
    ["model", source.model],
    ["model_id", source.model_id],
    ["modelId", source.modelId],
    ["origin", source.origin],
  ];
  // First pass: blacklist always takes precedence over any allowlist prefix across all fields.
  for (const [field, value] of fields) {
    if (!value || !value.trim()) continue;
    assertRuleNotBlocked(field, value);
  }
  // Second pass: enforce source/license allowlist on engine, provider, and license when supplied.
  if (source.engine && source.engine.trim()) {
    const { spaced } = normalizeMusicSourceToken(source.engine);
    if (!ALLOWED_ZERO_PAID_ENGINE_PATTERNS.some(pattern => pattern.test(spaced))) {
      throw new PlatformError(
        "PAID_AUTHORIZATION_REQUIRED",
        `零付费商用隔离拒绝未在白名单内的音乐来源引擎（engine=${source.engine.trim().slice(0, 64)}）`,
        "请使用受支持的本地授权音源引擎标识（local_licensed_master / local_synthesized_master / local_ffmpeg_48k_master / ACE-Step 1.5 MIT）。",
        403,
      );
    }
  }
  if (source.provider && source.provider.trim()) {
    const { spaced } = normalizeMusicSourceToken(source.provider);
    if (!ALLOWED_ZERO_PAID_ENGINE_PATTERNS.some(pattern => pattern.test(spaced))) {
      throw new PlatformError(
        "PAID_AUTHORIZATION_REQUIRED",
        `零付费商用隔离拒绝未在白名单内的音乐来源提供方（provider=${source.provider.trim().slice(0, 64)}）`,
        "请使用受支持的本地授权音源提供方标识，严禁接入未核验云端接口。",
        403,
      );
    }
  }
  if (source.license && source.license.trim()) {
    const { spaced } = normalizeMusicSourceToken(source.license);
    if (!ALLOWED_ZERO_PAID_LICENSE_PATTERNS.some(pattern => pattern.test(spaced))) {
      throw new PlatformError(
        "PAID_AUTHORIZATION_REQUIRED",
        `零付费商用隔离拒绝未在白名单内的音乐许可（license=${source.license.trim().slice(0, 64)}）`,
        "仅放行 MIT / CC0 / Apache-2.0 / BSD / ISC / licensed_local / original-self-owned 等商用或自有授权许可。",
        403,
      );
    }
  }
}

/** Strict allowlist of non-sensitive local runtime variables forwarded to offline subprocesses. */
export const OFFLINE_SUBPROCESS_ENV_ALLOWLIST: ReadonlySet<string> = new Set([
  "PATH",
  "HOME",
  "USERPROFILE",
  "TMPDIR",
  "TEMP",
  "TMP",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TERM",
  "TZ",
  "SYSTEMROOT",
  "WINDIR",
  "COMSPEC",
  "PYTHONPATH",
  "PYTHONNOUSERSITE",
  "PYTHONDONTWRITEBYTECODE",
  "PYTHONUTF8",
  "PYTHONIOENCODING",
]);

/**
 * Builds a minimal, credential-free and proxy-free environment for offline AVS / mv-eval / FFmpeg
 * child processes. Never copies `*_API_KEY`, `*_TOKEN`, `*_SECRET`, `HTTP_PROXY`, `HTTPS_PROXY`, etc.
 */
export function buildOfflineSubprocessEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  options: { avsRepoRoot?: string } = {},
): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const key of OFFLINE_SUBPROCESS_ENV_ALLOWLIST) {
    const value = baseEnv[key];
    if (typeof value === "string" && value.length > 0) {
      clean[key] = value;
    }
  }
  const repoRoot = options.avsRepoRoot?.trim() || baseEnv.ACP_AVS_REPO_ROOT?.trim();
  if (repoRoot) {
    const existing = clean.PYTHONPATH?.trim();
    clean.PYTHONPATH = existing ? `${repoRoot}${delimiter}${existing}` : repoRoot;
  }
  // Inject explicit offline & zero-paid isolation markers.
  clean[ZERO_PAID_MODE_ENV] = "1";
  clean.ACP_OFFLINE_ONLY = "1";
  clean.HF_HUB_OFFLINE = "1";
  clean.TRANSFORMERS_OFFLINE = "1";
  clean.PIP_NO_INDEX = "1";
  clean.PYTHONNOUSERSITE = "1";
  clean.PYTHONDONTWRITEBYTECODE = "1";
  return clean;
}

export interface OutboundNetworkAttempt {
  transport:
    | "fetch"
    | "http.request"
    | "http.get"
    | "https.request"
    | "https.get"
    | "net.socket"
    | "dns.lookup"
    | "dns.lookupService"
    | "dns.resolve"
    | "dns.promises"
    | "dns.Resolver"
    | "dns.promises.Resolver";
  target: string;
  at: string;
}

export interface OutboundNetworkGuardHandle {
  getOutboundCount(): number;
  getBlockedAttempts(): OutboundNetworkAttempt[];
  reset(): void;
  restore(): void;
  uninstall(): void;
}

const DNS_MODULE_METHODS = [
  "lookup",
  "lookupService",
  "resolve",
  "resolve4",
  "resolve6",
  "resolveAny",
  "resolveCname",
  "resolveCaa",
  "resolveMx",
  "resolveNaptr",
  "resolveNs",
  "resolvePtr",
  "resolveSoa",
  "resolveSrv",
  "resolveTlsa",
  "resolveTxt",
  "reverse",
] as const;

const DNS_RESOLVER_METHODS = [
  "resolve",
  "resolve4",
  "resolve6",
  "resolveAny",
  "resolveCname",
  "resolveCaa",
  "resolveMx",
  "resolveNaptr",
  "resolveNs",
  "resolvePtr",
  "resolveSoa",
  "resolveSrv",
  "resolveTlsa",
  "resolveTxt",
  "reverse",
] as const;

function isLoopbackHost(host: string | null | undefined): boolean {
  if (!host) return false;
  const normalized = host.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  return normalized === "localhost"
    || normalized.endsWith(".localhost")
    || normalized === "::1"
    || normalized === "0.0.0.0"
    || normalized.startsWith("127.");
}

function targetFromUrlLike(input: unknown): { target: string; host: string | null } {
  if (typeof input === "string") {
    try {
      const parsed = new URL(input);
      return { target: `${parsed.protocol}//${parsed.host}${parsed.pathname}`, host: parsed.hostname };
    } catch {
      return { target: input.slice(0, 200), host: null };
    }
  }
  if (input instanceof URL) {
    return { target: `${input.protocol}//${input.host}${input.pathname}`, host: input.hostname };
  }
  if (input && typeof input === "object") {
    const rec = input as Record<string, unknown>;
    if (typeof rec.url === "string") return targetFromUrlLike(rec.url);
    const host = typeof rec.hostname === "string"
      ? rec.hostname
      : typeof rec.host === "string"
        ? rec.host.split(":")[0] ?? null
        : null;
    const port = rec.port !== undefined ? `:${String(rec.port)}` : "";
    const path = typeof rec.path === "string" ? rec.path : "";
    const protocol = typeof rec.protocol === "string" ? rec.protocol : "";
    return { target: `${protocol}//${host ?? "unknown"}${port}${path}`, host };
  }
  return { target: "unknown", host: null };
}

/**
 * Installs a process-level outbound network guard over `fetch`, `http.request`, `http.get`,
 * `https.request`, `https.get`, and TCP `net.Socket.prototype.connect`.
 * Every blocked outbound attempt increments `getOutboundCount()` and throws synchronously
 * (or rejects for `fetch`) with `PAID_AUTHORIZATION_REQUIRED` before opening any socket.
 */
export function installOutboundNetworkGuard(options: {
  allowLoopback?: boolean;
  onBlocked?: (attempt: OutboundNetworkAttempt) => void;
} = {}): OutboundNetworkGuardHandle {
  const allowLoopback = options.allowLoopback ?? false;
  const attempts: OutboundNetworkAttempt[] = [];
  let restored = false;

  const origFetch = globalThis.fetch;
  const origHttpRequest = http.request;
  const origHttpGet = http.get;
  const origHttpsRequest = https.request;
  const origHttpsGet = https.get;
  const origSocketConnect = net.Socket.prototype.connect;
  const restorers: Array<() => void> = [];

  const patchMethod = (
    owner: Record<string, unknown>,
    method: string,
    replacement: unknown,
  ): void => {
    const desc = Object.getOwnPropertyDescriptor(owner, method);
    if (!desc) return;
    if (desc.writable) {
      owner[method] = replacement;
      restorers.push(() => {
        owner[method] = desc.value;
      });
    } else if (desc.configurable) {
      Object.defineProperty(owner, method, { ...desc, value: replacement });
      restorers.push(() => {
        Object.defineProperty(owner, method, desc);
      });
    }
  };

  const recordAndBlock = (transport: OutboundNetworkAttempt["transport"], target: string): never => {
    const attempt: OutboundNetworkAttempt = { transport, target, at: new Date().toISOString() };
    attempts.push(attempt);
    options.onBlocked?.(attempt);
    throw new PlatformError(
      "PAID_AUTHORIZATION_REQUIRED",
      `零付费进程断外网守卫拦截了出站网络请求 [${transport}] ${target}`,
      "零付费离线模式禁止任何外网请求，请使用本地离线通道与受管工作区文件。",
      403,
    );
  };

  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const { target, host } = targetFromUrlLike(input);
    if (allowLoopback && isLoopbackHost(host)) {
      return origFetch(input, init);
    }
    recordAndBlock("fetch", target);
  }) as typeof fetch;

  const wrapHttp = (
    transport: "http.request" | "http.get" | "https.request" | "https.get",
    original: typeof http.request,
  ): typeof http.request => {
    return ((...args: unknown[]) => {
      const first = args[0];
      const { target, host } = targetFromUrlLike(first);
      if (allowLoopback && isLoopbackHost(host)) {
        return (original as (...a: unknown[]) => http.ClientRequest)(...args);
      }
      recordAndBlock(transport, target);
    }) as typeof http.request;
  };

  http.request = wrapHttp("http.request", origHttpRequest);
  http.get = wrapHttp("http.get", origHttpGet);
  https.request = wrapHttp("https.request", origHttpsRequest);
  https.get = wrapHttp("https.get", origHttpsGet);

  net.Socket.prototype.connect = function guardedConnect(this: net.Socket, ...args: unknown[]) {
    const first = args[0];
    // Allow local IPC / Unix domain sockets (`path` without TCP port).
    if (typeof first === "string" && !/^\d+$/.test(first)) {
      return (origSocketConnect as (...a: unknown[]) => net.Socket).apply(this, args);
    }
    if (first && typeof first === "object" && "path" in first && typeof (first as { path?: unknown }).path === "string" && !("port" in first && (first as { port?: unknown }).port !== undefined)) {
      return (origSocketConnect as (...a: unknown[]) => net.Socket).apply(this, args);
    }
    let host: string | null = null;
    let port: string | number | undefined;
    if (Array.isArray(first) && first.length > 0 && typeof first[0] === "object" && first[0] !== null) {
      const normalized = first[0] as Record<string, unknown>;
      if (typeof normalized.path === "string" && normalized.port === undefined) {
        return (origSocketConnect as (...a: unknown[]) => net.Socket).apply(this, args);
      }
      host = typeof normalized.host === "string" ? normalized.host : "127.0.0.1";
      port = typeof normalized.port === "number" || typeof normalized.port === "string" ? normalized.port : undefined;
    } else if (typeof first === "number" || (typeof first === "string" && /^\d+$/.test(first))) {
      port = first;
      host = typeof args[1] === "string" ? args[1] : "127.0.0.1";
    } else if (first && typeof first === "object") {
      const opts = first as Record<string, unknown>;
      host = typeof opts.host === "string" ? opts.host : "127.0.0.1";
      port = typeof opts.port === "number" || typeof opts.port === "string" ? opts.port : undefined;
    }
    if (allowLoopback && isLoopbackHost(host)) {
      return (origSocketConnect as (...a: unknown[]) => net.Socket).apply(this, args);
    }
    recordAndBlock("net.socket", `${host ?? "unknown"}:${port ?? "?"}`);
  } as typeof net.Socket.prototype.connect;

  const dnsTarget = (method: string, args: unknown[]): { target: string; host: string | null } => {
    const first = typeof args[0] === "string" ? args[0] : "unknown";
    const port = method === "lookupService" && (typeof args[1] === "number" || typeof args[1] === "string")
      ? `:${String(args[1])}`
      : "";
    return { target: `${method}:${first}${port}`, host: first === "unknown" ? null : first };
  };

  const dnsRecord = dns as unknown as Record<string, unknown>;
  for (const method of DNS_MODULE_METHODS) {
    const original = dnsRecord[method];
    if (typeof original !== "function") continue;
    const transport: OutboundNetworkAttempt["transport"] =
      method === "lookup" ? "dns.lookup"
        : method === "lookupService" ? "dns.lookupService"
          : "dns.resolve";
    patchMethod(dnsRecord, method, function guardedDns(this: unknown, ...args: unknown[]) {
      const { target, host } = dnsTarget(method, args);
      if (allowLoopback && isLoopbackHost(host)) {
        return (original as (...a: unknown[]) => unknown).apply(this, args);
      }
      recordAndBlock(transport, target);
    });
  }

  const dnsPromisesRecord = dns.promises as unknown as Record<string, unknown>;
  for (const method of DNS_MODULE_METHODS) {
    const original = dnsPromisesRecord[method];
    if (typeof original !== "function") continue;
    patchMethod(dnsPromisesRecord, method, async function guardedDnsPromises(this: unknown, ...args: unknown[]) {
      const { target, host } = dnsTarget(method, args);
      if (allowLoopback && isLoopbackHost(host)) {
        return (original as (...a: unknown[]) => unknown).apply(this, args);
      }
      recordAndBlock("dns.promises", target);
    });
  }

  const resolverProto = dns.Resolver.prototype as unknown as Record<string, unknown>;
  for (const method of DNS_RESOLVER_METHODS) {
    const original = resolverProto[method];
    if (typeof original !== "function") continue;
    patchMethod(resolverProto, method, function guardedResolver(this: unknown, ...args: unknown[]) {
      const { target, host } = dnsTarget(method, args);
      if (allowLoopback && isLoopbackHost(host)) {
        return (original as (...a: unknown[]) => unknown).apply(this, args);
      }
      recordAndBlock("dns.Resolver", target);
    });
  }

  const promiseResolverProto = dns.promises.Resolver.prototype as unknown as Record<string, unknown>;
  for (const method of DNS_RESOLVER_METHODS) {
    const original = promiseResolverProto[method];
    if (typeof original !== "function") continue;
    patchMethod(promiseResolverProto, method, async function guardedPromiseResolver(this: unknown, ...args: unknown[]) {
      const { target, host } = dnsTarget(method, args);
      if (allowLoopback && isLoopbackHost(host)) {
        return (original as (...a: unknown[]) => unknown).apply(this, args);
      }
      recordAndBlock("dns.promises.Resolver", target);
    });
  }

  const restore = (): void => {
    if (restored) return;
    restored = true;
    globalThis.fetch = origFetch;
    http.request = origHttpRequest;
    http.get = origHttpGet;
    https.request = origHttpsRequest;
    https.get = origHttpsGet;
    net.Socket.prototype.connect = origSocketConnect;
    for (let i = restorers.length - 1; i >= 0; i--) {
      restorers[i]!();
    }
  };

  return {
    getOutboundCount: () => attempts.length,
    getBlockedAttempts: () => attempts.map(item => ({ ...item })),
    reset: () => { attempts.length = 0; },
    restore,
    uninstall: restore,
  };
}
