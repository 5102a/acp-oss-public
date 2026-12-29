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

/** Programmatically locks or unlocks process-wide zero-paid mode (`null` restores env-driven behavior). */
export function setZeroPaidModeOverride(enabled: boolean | null): void {
  processZeroPaidOverride = enabled;
}

/** Runs an async or sync callback under hard-locked zero-paid mode, restoring prior override on exit. */
export async function withZeroPaidMode<T>(fn: () => T | Promise<T>): Promise<T> {
  const prev = processZeroPaidOverride;
  processZeroPaidOverride = true;
  try {
    return await fn();
  } finally {
    processZeroPaidOverride = prev;
  }
}

/** True whenever zero-paid isolation is enabled via programmatic lock or `ACP_ZERO_PAID_MODE`. */
export function isZeroPaidMode(env: NodeJS.ProcessEnv = process.env): boolean {
  if (processZeroPaidOverride !== null) return processZeroPaidOverride;
  const raw = env[ZERO_PAID_MODE_ENV]?.trim().toLowerCase();
  return raw !== undefined && TRUTHY_ZERO_PAID_VALUES.has(raw);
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

const NON_COMMERCIAL_OR_CLOUD_MUSIC_PATTERNS: ReadonlyArray<{ token: string; pattern: RegExp }> = [
  { token: "yue", pattern: /\byue2?\b/i },
  { token: "musicgen", pattern: /\bmusicgen(?:[-_][a-z0-9]+)?\b/i },
  { token: "audiocraft", pattern: /\baudiocraft\b/i },
  { token: "cc-by-nc", pattern: /\bcc[-_\s]?by[-_\s]?nc\b|non[-_\s]?commercial/i },
  { token: "suno", pattern: /\bsuno\b/i },
  { token: "udio", pattern: /\budio\b/i },
  { token: "minimax-music", pattern: /\bminimax[-_\s]?music\b/i },
  { token: "mulacover", pattern: /\bmulacover\b/i },
  { token: "runninghub", pattern: /\brunninghub\b/i },
];

/**
 * Rejects non-commercial CC-BY-NC 4.0 weights (e.g. YuE / MusicGen) and cloud music generators
 * in the zero-paid local audio registration and matrix pipeline.
 */
export function assertZeroPaidMusicSourceAllowed(source: {
  engine?: string | null;
  license?: string | null;
  license_note?: string | null;
  provider?: string | null;
}): void {
  const fields: Array<[string, string | null | undefined]> = [
    ["engine", source.engine],
    ["license", source.license],
    ["license_note", source.license_note],
    ["provider", source.provider],
  ];
  for (const [field, value] of fields) {
    if (!value || !value.trim()) continue;
    for (const rule of NON_COMMERCIAL_OR_CLOUD_MUSIC_PATTERNS) {
      if (rule.pattern.test(value)) {
        throw new PlatformError(
          "PAID_AUTHORIZATION_REQUIRED",
          `零付费商用隔离拒绝非商用权重或云端音乐来源（${field} 命中 ${rule.token}）`,
          "仅允许合法授权的本地成品歌母带、本地 FFmpeg 合成 48kHz 母带或符合商用许可的离线音源，严禁接入 YuE / MusicGen / CC-BY-NC 4.0 权重或云端生成接口。",
          403,
        );
      }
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
  transport: "fetch" | "http.request" | "http.get" | "https.request" | "https.get" | "net.socket";
  target: string;
  at: string;
}

export interface OutboundNetworkGuardHandle {
  getOutboundCount(): number;
  getBlockedAttempts(): OutboundNetworkAttempt[];
  reset(): void;
  restore(): void;
}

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

  return {
    getOutboundCount: () => attempts.length,
    getBlockedAttempts: () => attempts.map(item => ({ ...item })),
    reset: () => { attempts.length = 0; },
    restore: () => {
      if (restored) return;
      restored = true;
      globalThis.fetch = origFetch;
      http.request = origHttpRequest;
      http.get = origHttpGet;
      https.request = origHttpsRequest;
      https.get = origHttpsGet;
      net.Socket.prototype.connect = origSocketConnect;
    },
  };
}
