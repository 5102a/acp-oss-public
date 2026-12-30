import { createHash } from "node:crypto";
import { PlatformError } from "@acp/contract";
import { assertZeroPaidAllowed } from "../execution/zero-paid-guard.ts";

export type CollectedCandidate = {
  id: string;
  title: string;
  source_page: string;
  media_url: string;
  preview_url: string;
  mime_type: string;
  size_bytes: number;
  source_sha1: string;
};

type CommonsPage = { title?: string; imageinfo?: Array<{ url?: string; thumburl?: string; descriptionurl?: string; mime?: string; size?: number; sha1?: string }> };
const MAX_MEDIA_BYTES = 24 * 1024 * 1024;
const allowedMime = new Set(["image/png", "image/jpeg", "image/webp", "video/mp4", "video/webm", "video/ogg"]);

export function publicMediaSource(raw: string): { url: URL; source: "wikimedia_commons" | "pexels"; sourcePage: string } {
  let url: URL;
  try { url = new URL(raw); }
  catch { throw new PlatformError("VALIDATION_FAILED", "素材网址无效", "使用 Wikimedia Commons 或 Pexels 的真实公共媒体 URL。", 422); }
  if (url.protocol !== "https:" || url.username || url.password || url.port) {
    throw new PlatformError("VALIDATION_FAILED", "只允许不含凭据或端口的 HTTPS 公共媒体网址", "检查媒体直链。", 422);
  }
  if (url.hostname === "upload.wikimedia.org" && url.pathname.startsWith("/wikipedia/commons/")) {
    const title = decodeURIComponent(url.pathname.split("/").at(-1) ?? "");
    return { url, source: "wikimedia_commons", sourcePage: `https://commons.wikimedia.org/wiki/File:${encodeURIComponent(title)}` };
  }
  const pexels = url.hostname === "images.pexels.com" && /^\/photos\/(\d+)\/pexels-photo-\1\.(?:jpe?g|png)$/i.exec(url.pathname);
  if (pexels) return { url, source: "pexels", sourcePage: `https://www.pexels.com/photo/${pexels[1]}/` };
  throw new PlatformError("VALIDATION_FAILED", "当前采集器只接收 Wikimedia Commons 或 Pexels 公共媒体直链", "先搜索 Commons，或粘贴 Pexels 图片直链。", 422);
}

export async function searchCommons(query: string): Promise<CollectedCandidate[]> {
  assertZeroPaidAllowed("image_search", "searchCommons");
  const trimmed = query.trim();
  if (!trimmed || trimmed.length > 160) throw new PlatformError("VALIDATION_FAILED", "搜索词须为 1–160 字", "输入明确素材关键词。", 422);
  const url = new URL("https://commons.wikimedia.org/w/api.php");
  for (const [key, value] of Object.entries({ action: "query", generator: "search", gsrsearch: trimmed, gsrnamespace: "6", gsrlimit: "24", prop: "imageinfo", iiprop: "url|mime|size|sha1", iiurlwidth: "400", format: "json" })) url.searchParams.set(key, value);
  let response: Response;
  try { response = await fetch(url, { signal: AbortSignal.timeout(20_000), redirect: "error", headers: { "user-agent": "ACP-Creative-Platform/0.2 (public-media-search)" } }); }
  catch { throw new PlatformError("ADAPTER_UNAVAILABLE", "Wikimedia Commons 搜索暂不可达", "检查网络后重试。", 503); }
  if (!response.ok) throw new PlatformError("ADAPTER_UNAVAILABLE", `Wikimedia Commons 搜索返回 ${response.status}`, "稍后重试或改用已下载素材。", 503);
  const payload = await response.json() as { query?: { pages?: Record<string, CommonsPage> } };
  const seen = new Set<string>();
  const candidates: CollectedCandidate[] = [];
  for (const page of Object.values(payload.query?.pages ?? {})) {
    const info = page.imageinfo?.[0];
    if (!info?.url || !info.mime || !allowedMime.has(info.mime) || !info.size || info.size > MAX_MEDIA_BYTES) continue;
    try { publicMediaSource(info.url); } catch { continue; }
    const key = info.sha1 || info.url;
    if (seen.has(key)) continue;
    seen.add(key);
    candidates.push({ id: createHash("sha256").update(info.url).digest("hex").slice(0, 16), title: page.title?.replace(/^File:/, "") ?? "Commons 素材", source_page: info.descriptionurl ?? "https://commons.wikimedia.org/", media_url: info.url, preview_url: info.thumburl ?? info.url, mime_type: info.mime, size_bytes: info.size, source_sha1: info.sha1 ?? "" });
  }
  return candidates;
}

export async function downloadPublicMedia(rawUrl: string): Promise<{ bytes: Buffer; mime: string; sha256: string }> {
  assertZeroPaidAllowed("media_download", "downloadPublicMedia");
  const { url, source } = publicMediaSource(rawUrl);
  let response: Response;
  try { response = await fetch(url, { signal: AbortSignal.timeout(45_000), redirect: "error", headers: { "user-agent": "ACP-Creative-Platform/0.2 (public-media-import)" } }); }
  catch { throw new PlatformError("ADAPTER_UNAVAILABLE", "公共素材下载失败", "检查来源地址或稍后重试。", 503); }
  if (!response.ok) throw new PlatformError("ADAPTER_UNAVAILABLE", `公共素材下载返回 ${response.status}`, "选择另一项素材。", 503);
  const length = Number(response.headers.get("content-length") ?? 0);
  if (length > MAX_MEDIA_BYTES) throw new PlatformError("VALIDATION_FAILED", "公共素材超过 24 MiB 限制", "选择较小的真实素材。", 422);
  const mime = (response.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
  if (!allowedMime.has(mime)) throw new PlatformError("VALIDATION_FAILED", `公共素材类型 ${mime || "未知"} 暂不支持`, "选择 PNG/JPEG/WebP/MP4/WebM/Ogg。", 422);
  if (source === "pexels" && !mime.startsWith("image/")) throw new PlatformError("VALIDATION_FAILED", "Pexels 直链目前只支持图片", "选择 Pexels JPG 或 PNG。", 422);
  if (!response.body) throw new PlatformError("ADAPTER_UNAVAILABLE", "公共素材没有可读取的响应体", "稍后重试或选择另一项素材。", 503);
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  while (true) {
    const part = await reader.read();
    if (part.done) break;
    total += part.value.byteLength;
    if (total > MAX_MEDIA_BYTES) {
      await reader.cancel();
      throw new PlatformError("VALIDATION_FAILED", "公共素材超过 24 MiB 限制", "选择较小的真实素材。", 422);
    }
    chunks.push(Buffer.from(part.value));
  }
  const bytes = Buffer.concat(chunks, total);
  if (bytes.length === 0 || bytes.length > MAX_MEDIA_BYTES) throw new PlatformError("VALIDATION_FAILED", "公共素材为空或超过 24 MiB", "选择有效的较小媒体。", 422);
  const magicImage = (mime === "image/png" && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) || (mime === "image/jpeg" && bytes[0] === 0xff && bytes[1] === 0xd8) || (mime === "image/webp" && bytes.subarray(0, 4).toString() === "RIFF" && bytes.subarray(8, 12).toString() === "WEBP");
  const magicVideo = (mime === "video/mp4" && bytes.subarray(4, 8).toString() === "ftyp") || (mime === "video/webm" && bytes.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))) || (mime === "video/ogg" && bytes.subarray(0, 4).toString() === "OggS");
  if (!magicImage && !magicVideo) throw new PlatformError("VALIDATION_FAILED", "公共媒体文件内容与类型不符", "选择可解码的真实媒体。", 422);
  return { bytes, mime, sha256: createHash("sha256").update(bytes).digest("hex") };
}
