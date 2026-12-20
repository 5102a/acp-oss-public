/**
 * materialThumb.ts - 统一媒体资源解析器与缩略图/元数据/探针管线
 *
 * 核心契约：
 * 1. resolveMaterialThumb(source): Promise<string | undefined>
 *    - 签名与语义保持（图片返回 URL，视频返回 seek 0.5s 提取的封面帧，音频/其他返回 undefined 回退图标）
 *    - 模块级 60s 缓存
 * 2. resolveMedia(source, opts?: { probe?: boolean; waveform?: boolean }): Promise<ResolvedMedia>
 * 3. resolveMediaSet(sources, opts?: { probe?: boolean; waveform?: boolean }): Promise<ResolvedMedia[]>
 * 4. formatDuration(sec?: number): string -> "m:ss" 格式化
 */

import { materialDownloadUrl, materialPosterUrl, materialThumbUrl } from "./runtime-api.ts";

export type MediaKind = "image" | "video" | "audio" | "unknown";

export type ResolvedMedia = {
  kind: MediaKind;
  url?: string;
  durationSec?: number;
  peaks?: number[];
};

export type MaterialThumbSource =
  | string
  | {
      material_id?: string;
      url?: string;
      thumb_url?: string;
      mime_type?: string;
      mime?: string;
      content_type?: string;
      kind?: string;
      type_id?: string;
      material_type?: string;
      role?: string;
      title?: string;
      label?: string;
      filename?: string;
      path?: string;
      duration_sec?: number;
      duration?: number;
      peaks?: number[];
      metadata_json?: Record<string, unknown>;
      metadata?: Record<string, unknown>;
      params?: Record<string, unknown>;
      [key: string]: unknown;
    };

export const IMAGE_EXTENSIONS = /\.(png|jpe?g|webp|gif|bmp|svg|avif)($|\?|#)/i;
export const VIDEO_EXTENSIONS = /\.(mp4|webm|mov|mkv|avi|m4v|ogv)($|\?|#)/i;
export const AUDIO_EXTENSIONS = /\.(mp3|wav|ogg|flac|m4a|aac|opus|wma)($|\?|#)/i;

export const DEFAULT_AUDIO_PEAKS: number[] = [
  0.25, 0.45, 0.7, 0.55, 0.85, 0.6, 0.95, 0.8,
  0.5, 0.65, 0.9, 1.0, 0.75, 0.6, 0.45, 0.7,
  0.8, 0.55, 0.4, 0.6, 0.5, 0.35, 0.3, 0.2,
];

// 模块级缓存
const videoProbeCache = new Map<string, { durationSec: number; coverUrl?: string }>();
const audioProbeCache = new Map<string, { durationSec: number; peaks?: number[] }>();
const thumbCache = new Map<string, { url?: string; expiresAt: number }>();

/**
 * 格式化媒体秒数为 "m:ss"（如 75 -> "1:15", 9 -> "0:09"）
 */
export function formatDuration(sec?: number): string {
  if (sec == null || isNaN(sec) || sec < 0) return "0:00";
  const total = Math.round(sec);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${s.toString().padStart(2, "0")}`;
}

/**
 * 启发式检测媒体类型：kind / mime_type / extension / role
 */
export function detectMediaKind(source: MaterialThumbSource | undefined | null): MediaKind {
  if (!source) return "unknown";

  if (typeof source === "string") {
    const s = source.trim();
    if (s.startsWith("data:image/")) return "image";
    if (s.startsWith("data:video/")) return "video";
    if (s.startsWith("data:audio/")) return "audio";
    if (IMAGE_EXTENSIONS.test(s)) return "image";
    if (VIDEO_EXTENSIONS.test(s)) return "video";
    if (AUDIO_EXTENSIONS.test(s)) return "audio";
    return "unknown";
  }

  // 1. mime 检查 (直接属性或 params 中)
  const mime = String(
    source.mime_type ||
      source.mime ||
      source.content_type ||
      source.params?.mime_type ||
      source.params?.mime ||
      source.metadata_json?.mime_type ||
      ""
  ).toLowerCase();

  if (mime) {
    if (mime.startsWith("image/")) return "image";
    if (mime.startsWith("video/")) return "video";
    if (mime.startsWith("audio/")) return "audio";
  }

  // 2. kind / type_id 检查
  const rawKind = String(
    source.kind ||
      source.type_id ||
      source.material_type ||
      source.params?.kind ||
      source.params?.type_id ||
      ""
  ).toLowerCase();

  if (rawKind === "image") return "image";
  if (rawKind === "video") return "video";
  if (rawKind === "audio") return "audio";

  // 3. 扩展名检查 (url, path, filename, label, title, material_id)
  const candidates = [
    source.url,
    source.thumb_url,
    source.path,
    source.filename,
    source.label,
    source.title,
    source.material_id,
    source.params?.url,
    source.params?.path,
    source.params?.filename,
    source.params?.label,
    source.params?.material_id,
  ];

  for (const c of candidates) {
    if (typeof c === "string" && c.trim()) {
      if (IMAGE_EXTENSIONS.test(c)) return "image";
      if (VIDEO_EXTENSIONS.test(c)) return "video";
      if (AUDIO_EXTENSIONS.test(c)) return "audio";
    }
  }

  // 4. role 角色检查
  const role = String(source.role || source.params?.role || "").toLowerCase();
  if (["first_frame", "storyboard", "reference_image", "subject_reference", "cover"].includes(role)) {
    return "image";
  }
  if (["video", "motion_transfer", "rendered_video"].includes(role)) {
    return "video";
  }
  if (["audio", "bgm", "dialogue", "sfx", "voice", "dubbing"].includes(role)) {
    return "audio";
  }

  // 5. fallback: isImageMaterial 兼容
  if (isImageMaterial(source)) {
    return "image";
  }

  return "unknown";
}

/**
 * 判定 node 或 params 是否为图片素材 (保持与既有启发式完全兼容)
 */
export function isImageMaterial(
  nodeOrParams:
    | {
        kind?: string;
        title?: string;
        material_id?: string;
        params?: Record<string, unknown>;
        ports?: Array<{ kind?: string; name?: string }>;
      }
    | Record<string, unknown>
    | string
    | null
    | undefined
): boolean {
  if (!nodeOrParams) return false;
  if (typeof nodeOrParams === "string") {
    return IMAGE_EXTENSIONS.test(nodeOrParams);
  }

  const params: Record<string, unknown> =
    "params" in nodeOrParams && typeof nodeOrParams.params === "object" && nodeOrParams.params
      ? (nodeOrParams.params as Record<string, unknown>)
      : (nodeOrParams as Record<string, unknown>);

  const kind = String(("kind" in nodeOrParams ? nodeOrParams.kind : params.kind) || "");
  if (kind && kind !== "material" && kind !== "image") return false;

  const mime = String(params.mime_type || params.mime || params.content_type || "").toLowerCase();
  if (mime) {
    if (mime.startsWith("image/")) return true;
    if (mime.startsWith("video/") || mime.startsWith("audio/") || mime.startsWith("text/")) {
      return false;
    }
  }

  const candidates = [
    params.material_id,
    "material_id" in nodeOrParams ? (nodeOrParams as any).material_id : undefined,
    params.path,
    params.url,
    params.filename,
    params.label,
    "title" in nodeOrParams ? (nodeOrParams as any).title : undefined,
  ];

  const NON_IMAGE_EXTENSIONS = /\.(mp4|webm|mov|mkv|avi|mp3|wav|ogg|flac|m4a|txt|json|md|csv)($|\?|#)/i;
  for (const c of candidates) {
    if (typeof c === "string" && c.trim()) {
      if (IMAGE_EXTENSIONS.test(c)) return true;
      if (NON_IMAGE_EXTENSIONS.test(c)) return false;
    }
  }

  const typeId = String(params.type_id || params.material_type || "").toLowerCase();
  if (typeId) {
    if (typeId.includes("image")) return true;
    if (typeId.includes("video") || typeId.includes("audio") || typeId.includes("text")) {
      return false;
    }
  }

  const role = String(params.role || "").toLowerCase();
  if (["first_frame", "storyboard", "reference_image", "subject_reference"].includes(role)) {
    return true;
  }
  if (["video", "audio", "text"].includes(role)) {
    return false;
  }

  const ports =
    "ports" in nodeOrParams && Array.isArray((nodeOrParams as any).ports)
      ? (nodeOrParams as any).ports
      : [];
  if (ports.some((p: any) => p?.kind === "material.image" || p?.name === "image")) {
    return true;
  }

  // 默认：如果有 material_id 且未被排除，作为图片候选
  if (params.material_id || ("material_id" in nodeOrParams && (nodeOrParams as any).material_id)) {
    return true;
  }

  return false;
}

/**
 * 解析并生成资产直接访问 URL (处理 material_id / relative / absolute URLs)
 */
export function resolveAssetUrl(source: MaterialThumbSource | undefined | null): string | undefined {
  if (!source) return undefined;

  if (typeof source === "string") {
    const s = source.trim();
    if (!s) return undefined;
    if (
      s.startsWith("http://") ||
      s.startsWith("https://") ||
      s.startsWith("data:") ||
      s.startsWith("blob:") ||
      s.startsWith("/api/") ||
      s.startsWith("/materials/")
    ) {
      return s;
    }
    // 看起来像纯 materialId
    if (/^[a-zA-Z0-9_\-]+$/.test(s) && !s.includes(".")) {
      return materialDownloadUrl(s);
    }
    return s;
  }

  if (typeof source.url === "string" && source.url.trim()) {
    return source.url.trim();
  }
  if (typeof source.thumb_url === "string" && source.thumb_url.trim()) {
    return source.thumb_url.trim();
  }
  if (typeof source.material_id === "string" && source.material_id.trim()) {
    return materialDownloadUrl(source.material_id.trim());
  }

  const params = source.params;
  if (params) {
    if (typeof params.url === "string" && params.url.trim()) return params.url.trim();
    if (typeof params.thumb_url === "string" && params.thumb_url.trim()) return params.thumb_url.trim();
    if (typeof params.material_id === "string" && params.material_id.trim()) {
      return materialDownloadUrl(params.material_id.trim());
    }
  }

  return undefined;
}

/**
 * 提取元数据中已记录的 duration (若存在)
 */
function extractPresetDuration(source: MaterialThumbSource): number | undefined {
  if (typeof source === "string") return undefined;
  if (typeof source.duration_sec === "number" && source.duration_sec > 0) return source.duration_sec;
  if (typeof source.duration === "number" && source.duration > 0) return source.duration;

  const meta = (source.metadata_json || source.metadata || source.params) as Record<string, unknown> | undefined;
  if (meta) {
    if (typeof meta.duration_sec === "number" && meta.duration_sec > 0) return meta.duration_sec;
    if (typeof meta.duration === "number" && meta.duration > 0) return meta.duration;
    if (typeof (meta.video_meta as any)?.duration_sec === "number") return (meta.video_meta as any).duration_sec;
    if (typeof (meta.audio_meta as any)?.duration_sec === "number") return (meta.audio_meta as any).duration_sec;
  }
  return undefined;
}

/**
 * 提取元数据中已记录的 peaks (若存在)
 */
function extractPresetPeaks(source: MaterialThumbSource): number[] | undefined {
  if (typeof source === "string") return undefined;
  if (Array.isArray(source.peaks) && source.peaks.length === 24) return source.peaks;

  const meta = (source.metadata_json || source.metadata || source.params) as Record<string, unknown> | undefined;
  if (meta && Array.isArray(meta.peaks) && meta.peaks.length === 24) {
    return meta.peaks;
  }
  return undefined;
}

const videoProbes = new Map<string, ReturnType<typeof runVideoProbe>>();
const audioProbes = new Map<string, ReturnType<typeof runAudioProbe>>();
function probeVideo(url: string) {
  const hit = videoProbes.get(url);
  if (hit) return hit;
  const pending = runVideoProbe(url).finally(() => videoProbes.delete(url));
  videoProbes.set(url, pending);
  return pending;
}
function probeAudio(url: string, waveform = false) {
  const key = url + (waveform ? ':waveform' : ':metadata');
  const hit = audioProbes.get(key);
  if (hit) return hit;
  const pending = runAudioProbe(url, waveform).finally(() => audioProbes.delete(key));
  audioProbes.set(key, pending);
  return pending;
}

// 视频元数据与封面帧探针 (seek 0.5s -> canvas toDataURL)
async function runVideoProbe(url: string): Promise<{ durationSec: number; coverUrl?: string }> {
  if (videoProbeCache.has(url)) {
    return videoProbeCache.get(url)!;
  }
  if (typeof window === "undefined" || typeof document === "undefined") {
    return { durationSec: 0 };
  }

  return new Promise((resolve) => {
    let resolved = false;
    const timeout = setTimeout(() => {
      if (!resolved) {
        resolved = true;
        const res = { durationSec: 0 };
        cleanup();
        resolve(res);
      }
    }, 4000);

    const video = document.createElement("video");
    video.crossOrigin = "anonymous";
    video.preload = "metadata";
    video.muted = true;
    video.playsInline = true;

    const cleanup = () => {
      clearTimeout(timeout);
      video.onloadedmetadata = video.onseeked = video.onerror = null;
      video.removeAttribute("src");
      video.load();
    };

    video.onloadedmetadata = () => {
      const durationSec = isFinite(video.duration) ? video.duration : 0;
      const seekTime = Math.min(0.5, Math.max(0, durationSec > 0 ? durationSec / 2 : 0));
      video.currentTime = seekTime;
    };

    video.onseeked = () => {
      if (resolved) return;
      resolved = true;
      const durationSec = isFinite(video.duration) ? video.duration : 0;
      let coverUrl: string | undefined;
      try {
        const canvas = document.createElement("canvas");
        const w = video.videoWidth || 320;
        const h = video.videoHeight || 180;
        canvas.width = Math.min(w, 640);
        canvas.height = Math.round((canvas.width / w) * h) || 180;
        const ctx = canvas.getContext("2d");
        if (ctx) {
          ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
          coverUrl = canvas.toDataURL("image/jpeg", 0.8);
        }
      } catch {
        // Tainted canvas or security exception
      }
      cleanup();
      const res = { durationSec, coverUrl };
      videoProbeCache.set(url, res);
      resolve(res);
    };

    video.onerror = () => {
      if (resolved) return;
      resolved = true;
      cleanup();
      const res = { durationSec: 0 };
      resolve(res);
    };

    video.src = url;
  });
}

// 音频上下文单例
let sharedAudioCtx: AudioContext | null = null;
function getAudioContext(): AudioContext | null {
  if (typeof window === "undefined") return null;
  const AudioCtx = window.AudioContext || (window as any).webkitAudioContext;
  if (!AudioCtx) return null;
  if (!sharedAudioCtx || sharedAudioCtx.state === "closed") {
    try {
      sharedAudioCtx = new AudioCtx();
    } catch {
      return null;
    }
  }
  return sharedAudioCtx;
}

function computePeaksFromBuffer(buffer: AudioBuffer, numBars = 24): number[] {
  const channelData = buffer.getChannelData(0);
  const step = Math.floor(channelData.length / numBars);
  const peaks: number[] = [];
  let maxVal = 0;

  for (let i = 0; i < numBars; i++) {
    const start = i * step;
    const end = Math.min(start + step, channelData.length);
    let sum = 0;
    for (let j = start; j < end; j++) {
      sum += Math.abs(channelData[j]);
    }
    const avg = step > 0 ? sum / (end - start) : 0;
    peaks.push(avg);
    if (avg > maxVal) maxVal = avg;
  }

  if (maxVal <= 0.0001) return DEFAULT_AUDIO_PEAKS;
  return peaks.map((p) => Math.max(0.1, Math.min(1.0, Math.round((p / maxVal) * 100) / 100)));
}

// 音频元数据与 24 柱波形探针
async function runAudioProbe(url: string, waveform = false): Promise<{ durationSec: number; peaks?: number[] }> {
  const cacheKey = url + (waveform ? ":waveform" : ":metadata");
  if (audioProbeCache.has(cacheKey)) {
    return audioProbeCache.get(cacheKey)!;
  }
  if (typeof window === "undefined") {
    return { durationSec: 0, peaks: DEFAULT_AUDIO_PEAKS };
  }

  // 1. 尝试 Fetch + AudioContext 解码真实波形
  try {
    const audioCtx = waveform ? getAudioContext() : null;
    if (waveform && audioCtx) {
      const resp = await fetch(url);
      if (resp.ok) {
        const arrayBuf = await resp.arrayBuffer();
        const audioBuffer = await audioCtx.decodeAudioData(arrayBuf);
        const durationSec = audioBuffer.duration;
        const peaks = computePeaksFromBuffer(audioBuffer, 24);
        const res = { durationSec, peaks };
        audioProbeCache.set(cacheKey, res);
        return res;
      }
    }
  } catch {
    // 解码失败或跨域，退回 Audio 标签
  }

  // 2. 回退到 HTMLAudioElement 获取 duration
  return new Promise((resolve) => {
    let resolved = false;
    const timeout = setTimeout(() => {
      if (!resolved) {
        resolved = true;
        const res = { durationSec: 0, peaks: DEFAULT_AUDIO_PEAKS };
        cleanup();
        resolve(res);
      }
    }, 3000);

    const audio = document.createElement("audio");
    audio.preload = "metadata";

    const cleanup = () => {
      clearTimeout(timeout);
      audio.onloadedmetadata = audio.onerror = null;
      audio.removeAttribute("src");
      audio.load();
    };

    audio.onloadedmetadata = () => {
      if (resolved) return;
      resolved = true;
      const durationSec = isFinite(audio.duration) ? audio.duration : 0;
      cleanup();
      const res = { durationSec, peaks: DEFAULT_AUDIO_PEAKS };
      if (!waveform && durationSec > 0) audioProbeCache.set(cacheKey, res);
      resolve(res);
    };

    audio.onerror = () => {
      if (resolved) return;
      resolved = true;
      cleanup();
      const res = { durationSec: 0, peaks: DEFAULT_AUDIO_PEAKS };
      resolve(res);
    };

    audio.src = url;
  });
}

/**
 * 解析单个媒体资源信息 (kind, url, durationSec, peaks)
 */
/** 素材登记表元数据缓存（material_id -> mime/type_id 真值），60s TTL */
const assetMetaCache = new Map<string, { at: number; meta?: MaterialThumbSource }>();

const assetMetaPending = new Map<string, Promise<MaterialThumbSource | undefined>>();
function fetchAssetMeta(id: string): Promise<MaterialThumbSource | undefined> {
  const pending = assetMetaPending.get(id);
  if (pending) return pending;
  const request = readAssetMeta(id).finally(() => assetMetaPending.delete(id));
  assetMetaPending.set(id, request);
  return request;
}

async function readAssetMeta(id: string): Promise<MaterialThumbSource | undefined> {
  const hit = assetMetaCache.get(id);
  if (hit && Date.now() - hit.at < 60_000) return hit.meta;
  let meta: MaterialThumbSource | undefined;
  try {
    let r = await fetch(`/api/materials-v2/${encodeURIComponent(id)}`);
    if (!r.ok) r = await fetch(`/api/materials/${encodeURIComponent(id)}`);
    if (r.ok) meta = (await r.json()) as MaterialThumbSource;
  } catch {
    /* 离线时回退本地启发式 */
  }
  if (meta) assetMetaCache.set(id, { at: Date.now(), meta });
  return meta;
}

export async function resolveMedia(
  source: MaterialThumbSource | undefined | null,
  opts?: { probe?: boolean; waveform?: boolean }
): Promise<ResolvedMedia> {
  if (!source) {
    return { kind: "unknown" };
  }

  // 登记表 mime/type_id 真值优先（role/标题启发式只作离线回退）
  const refId =
    typeof source === "string"
      ? /^(mat_|matv2_)/.test(source)
        ? source
        : undefined
      : typeof source.material_id === "string"
      ? source.material_id
      : typeof source.asset_id === "string"
      ? source.asset_id
      : undefined;
  const meta = refId ? await fetchAssetMeta(refId) : undefined;
  const registryKind = meta ? detectMediaKind(meta) : "unknown";
  const kind = registryKind !== "unknown" ? registryKind : detectMediaKind(source);
  const url = resolveAssetUrl(source);

  let durationSec = extractPresetDuration(source) ?? (meta ? extractPresetDuration(meta) : undefined);
  let peaks = extractPresetPeaks(source) ?? (meta ? extractPresetPeaks(meta) : undefined);

  if (opts?.probe && url && (durationSec === undefined || (opts.waveform && !peaks))) {
    if (kind === "video") {
      const probeRes = await probeVideo(url);
      if (durationSec === undefined && probeRes.durationSec > 0) {
        durationSec = probeRes.durationSec;
      }
    } else if (kind === "audio") {
      const probeRes = await probeAudio(url, opts.waveform);
      if (durationSec === undefined && probeRes.durationSec > 0) {
        durationSec = probeRes.durationSec;
      }
      if (!peaks && probeRes.peaks) {
        peaks = probeRes.peaks;
      }
    }
  }

  return {
    kind,
    url,
    durationSec,
    peaks: kind === "audio" ? peaks || DEFAULT_AUDIO_PEAKS : peaks,
  };
}

/**
 * 批量解析媒体资源列表
 */
export async function resolveMediaSet(
  sources: (MaterialThumbSource | undefined | null)[],
  opts?: { probe?: boolean; waveform?: boolean }
): Promise<ResolvedMedia[]> {
  if (!Array.isArray(sources)) return [];
  return Promise.all(sources.map((s) => resolveMedia(s, opts)));
}

/**
 * 保持 Contract 签名：获取用于缩略图展示的图片 URL
 * - 图片：返回原图或 thumb URL
 * - 视频：探针提取第 0.5s 封面帧（并缓存）
 * - 音频 / 其他：返回 undefined，以便调用方使用特定类型图标占位
 */
export async function resolveMaterialThumb(
  source: MaterialThumbSource | undefined | null
): Promise<string | undefined> {
  if (!source) return undefined;

  const cacheKey =
    typeof source === "string"
      ? source
      : String(source.material_id || source.url || source.thumb_url || JSON.stringify(source));

  const cached = thumbCache.get(cacheKey);
  const now = Date.now();
  if (cached && cached.expiresAt > now) {
    return cached.url;
  }

  const media = await resolveMedia(source);
  const id = typeof source === "string" ? (/^(mat_|matv2_)/.test(source) ? source : undefined) : source.material_id;
  const registry = id ? await fetchAssetMeta(id) : undefined;
  const sourceMime = typeof source === "object" ? source.mime_type || source.mime : undefined;
  const mime = String((typeof registry === "object" ? registry.mime_type || registry.mime : undefined) || sourceMime || "").toLowerCase();
  if (id && (media.kind === "video" || /^image\/(png|jpeg|webp)$/.test(mime))) {
    return materialPosterUrl(id);
  }
  let thumbUrl: string | undefined;

  if (media.kind === "image") {
    thumbUrl = media.url;
  } else if (media.kind === "video" && media.url) {
    const probeRes = await probeVideo(media.url);
    thumbUrl = probeRes.coverUrl;
  } else {
    thumbUrl = undefined;
  }

  if (thumbUrl) thumbCache.set(cacheKey, { url: thumbUrl, expiresAt: now + 60_000 });
  return thumbUrl;
}
