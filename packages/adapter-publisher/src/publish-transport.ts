import { createHash } from "node:crypto";
import type { ChannelPlatform, ChannelPublishReceipt, DistributionAssetSpec, PublishOptions } from "@acp/contract";

export type NativePlatform = "douyin" | "kuaishou";
export interface NativePublishConfig {
  accessToken: string;
  accountId: string;
  appId?: string;
  /** Explicitly granted OAuth scopes; configuration alone is not a health check. */
  scopes: string[];
  fetch?: typeof fetch;
  timeoutMs?: number;
  pollAttempts?: number;
  pollIntervalMs?: number;
  /** Defaults to the official origin. Override only for controlled boundary tests. */
  apiOrigin?: string;
}

export class PublishFailure extends Error {
  constructor(message: string, readonly workId?: string, readonly reconciliationRequired = false, readonly definitiveRefusal = false) {
    super(message);
  }
}
export function failureReceipt(platform: ChannelPlatform, error: unknown): ChannelPublishReceipt {
  const failure = error instanceof PublishFailure ? error : undefined;
  return { platform, work_id: failure?.workId || `unsubmitted_${platform}`, status: "failed",
    error: `${failure?.reconciliationRequired ? "RECONCILIATION_REQUIRED: " : ""}${error instanceof Error ? error.message : "发布适配器失败"}`,
    published_at: new Date().toISOString() };
}
export function requirePublishConfirmation(options?: PublishOptions): void {
  if (options?.mode !== "draft_only" && options?.confirm_publish !== true) {
    throw new PublishFailure("正式发布前必须明确确认；未尝试上传。");
  }
}
export function publicationKey(platform: ChannelPlatform, account: string, spec: DistributionAssetSpec, bytes: Uint8Array, options?: PublishOptions): string {
  return createHash("sha256").update(JSON.stringify([platform, account, spec, options?.mode || "direct_api", options?.transport || "official_api", options?.media_mime_type, options?.cover_mime_type, options?.account_id]))
    .update(bytes).update(options?.cover_bytes || new Uint8Array()).digest("hex");
}
export function requiredId(value: unknown, field: string): string {
  if (typeof value !== "string" || !value.trim()) throw new PublishFailure(`平台响应缺少 ${field}`);
  return value;
}
export function httpsUrl(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new PublishFailure("平台回执链接无效");
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password) throw new PublishFailure("平台回执链接无效");
  return url.href;
}

/** Native, documented HTTP APIs. No creator private API, generated IDs or guessed share links. */
export class NativePublisher {
  private readonly fetcher: typeof fetch;
  private readonly origin: string;
  constructor(readonly platform: NativePlatform, readonly config: NativePublishConfig) {
    this.fetcher = config.fetch || fetch;
    this.origin = config.apiOrigin || `https://open.${platform}.com`;
    const url = new URL(this.origin);
    const fixture = url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
    if (url.username || url.password || (!fixture && url.origin !== `https://open.${platform}.com`)) {
      throw new PublishFailure("发布 API 地址须为对应官方站点（本地 fixture 除外）");
    }
  }
  private url(path: string, extra: Record<string, string> = {}): URL {
    const url = new URL(path, this.origin);
    const auth = this.platform === "douyin" ? { open_id: this.config.accountId } : { app_id: this.config.appId || "", access_token: this.config.accessToken };
    for (const [key, value] of Object.entries({ ...auth, ...extra })) url.searchParams.set(key, value);
    return url;
  }
  private validateConfig(): void {
    if (!this.config.accessToken || !this.config.accountId || (this.platform === "kuaishou" && !this.config.appId)) throw new PublishFailure("官方发布接口尚未配置；未尝试上传。");
    const needed = this.platform === "douyin" ? ["video.create.bind", "video.data", "video.list"] : ["user_video_publish", "user_video_info"];
    if (needed.some((scope) => !this.config.scopes.includes(scope))) throw new PublishFailure(`账号缺少发布及查询权限：${needed.join(", ")}；未尝试上传。`);
  }
  private async request(url: URL, init: RequestInit = {}): Promise<any> {
    // Deliberately no automatic retries of uploads or commits. Never include URLs, tokens or raw response bodies in errors.
    let response: Response;
    try {
      response = await this.fetcher(url, { ...init, redirect: "error", signal: AbortSignal.timeout(this.config.timeoutMs ?? 30000),
        headers: { ...(this.platform === "douyin" ? { "access-token": this.config.accessToken } : {}), ...init.headers } });
    } catch { throw new PublishFailure("平台请求中断或超时"); }
    if (!response.ok) throw new PublishFailure(`平台 HTTP ${response.status}`);
    let body: any;
    try { body = await response.json(); } catch { throw new PublishFailure("平台响应不是有效 JSON"); }
    if (!body || typeof body !== "object") throw new PublishFailure("平台响应结构无效");
    if (this.platform === "douyin") {
      if (body.data?.error_code !== 0 || (body.extra && body.extra.error_code !== 0) || (body.extra?.sub_error_code && body.extra.sub_error_code !== 0)) {
        const code = body.data?.error_code;
        throw new PublishFailure(`抖音业务失败（code=${typeof code === "number" ? code : "invalid"}）`, undefined, false, typeof code === "number" && code !== 0);
      }
      return body.data;
    }
    if (body.result !== 1) throw new PublishFailure(`快手业务失败（code=${typeof body.result === "number" ? body.result : "invalid"}）`, undefined, false, typeof body.result === "number");
    return body;
  }
  async health(): Promise<void> {
    this.validateConfig();
    if (this.platform === "douyin") {
      const data = await this.request(this.url("/video/list/", { count: "1", cursor: "0" }));
      if (!Array.isArray(data.list)) throw new PublishFailure("抖音账号查询响应缺少视频列表");
    } else {
      const data = await this.request(this.url("/openapi/photo/list", { count: "1" }));
      if (!Array.isArray(data.video_list)) throw new PublishFailure("快手账号查询响应缺少视频列表");
    }
  }
  async publish(spec: DistributionAssetSpec, bytes: Uint8Array, options?: PublishOptions): Promise<ChannelPublishReceipt> {
    requirePublishConfirmation(options);
    this.validateConfig();
    if (options?.account_id && options.account_id !== this.config.accountId) throw new PublishFailure("请求账号与配置账号不一致；未尝试上传。");
    const mime = options?.media_mime_type;
    if (!bytes.byteLength || (mime !== "video/mp4" && !(this.platform === "douyin" && mime === "video/webm"))) throw new PublishFailure("原生发布只支持真实 MP4 视频（抖音另支持 WebM）；未尝试上传。");
    if (this.platform === "douyin" && bytes.byteLength > 300 * 1024 * 1024) throw new PublishFailure("当前抖音直接上传最大 300MB；未尝试上传。");
    if (this.platform === "douyin" && spec.cover_image_id) throw new PublishFailure("抖音原生自定义封面未接入图片上传；请使用浏览器配置；未尝试上传。");
    if (this.platform === "kuaishou" && options?.mode !== "draft_only" && (!options?.cover_bytes?.byteLength || options.cover_mime_type !== "image/jpeg" || options.cover_bytes.byteLength >= 10 * 1024 * 1024)) throw new PublishFailure("快手正式发布需要小于 10MB 的 JPEG 封面；未尝试上传。");
    const text = [spec.title, spec.description || "", ...spec.tags.map((tag) => `#${tag.replace(/^#+/, "")}`)].filter(Boolean).join("\n");
    if (this.platform === "douyin" && Array.from(text).length > 1000) throw new PublishFailure("抖音正文含标签超过 1000 字符；未尝试上传。");
    let mediaId: string;
    let uploadOrigin: URL | undefined;
    if (this.platform === "douyin") {
      const form = new FormData();
      form.set("video", new Blob([Buffer.from(bytes)], { type: mime }), mime === "video/webm" ? "video.webm" : "video.mp4");
      const data = await this.request(this.url("/api/douyin/v1/video/upload_video/"), { method: "POST", body: form });
      mediaId = requiredId(data.video?.video_id, "video.video_id");
    } else {
      const start = await this.request(this.url("/openapi/photo/start_upload"), { method: "POST" });
      mediaId = requiredId(start.upload_token, "upload_token");
      const endpoint = requiredId(start.endpoint, "endpoint");
      if (!/^[a-zA-Z0-9.-]+(?::\d+)?$/.test(endpoint)) throw new PublishFailure("快手上传网关格式无效");
      uploadOrigin = new URL(`http://${endpoint}`);
      const fixture = ["127.0.0.1", "localhost", "[::1]"].includes(new URL(this.origin).hostname);
      if (fixture && uploadOrigin.origin !== new URL(this.origin).origin) throw new PublishFailure("本地 fixture 上传网关必须同源");
      if (!fixture && !["gifshow.com", "kuaishou.com", "kwai.com"].some((domain) => uploadOrigin!.hostname.endsWith(`.${domain}`))) throw new PublishFailure("快手返回了未允许的上传网关");
      const chunkSize = 8 * 1024 * 1024;
      const count = Math.ceil(bytes.byteLength / chunkSize);
      for (let i = 0; i < count; i++) {
        const url = new URL(count === 1 ? "/api/upload" : "/api/upload/fragment", uploadOrigin);
        url.searchParams.set("upload_token", mediaId);
        if (count > 1) url.searchParams.set("fragment_id", String(i));
        await this.request(url, { method: "POST", headers: { "Content-Type": "video/mp4" }, body: Buffer.from(bytes.subarray(i * chunkSize, (i + 1) * chunkSize)) });
      }
      if (count > 1) {
        const url = new URL("/api/upload/complete", uploadOrigin);
        url.searchParams.set("upload_token", mediaId); url.searchParams.set("fragment_count", String(count));
        await this.request(url, { method: "POST" });
      }
    }
    if (options?.mode === "draft_only") return { platform: this.platform, work_id: mediaId, status: "uploaded", published_at: new Date().toISOString() };
    let workId: string | undefined;
    try {
      if (this.platform === "douyin") {
        const data = await this.request(this.url("/api/douyin/v1/video/create_video/"), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ video_id: mediaId, text }) });
        workId = requiredId(data.item_id, "item_id");
      } else {
        const form = new FormData(); form.set("caption", text);
        form.set("cover", new Blob([Buffer.from(options!.cover_bytes!)], { type: "image/jpeg" }), "cover.jpg");
        const data = await this.request(this.url("/openapi/photo/publish", { upload_token: mediaId }), { method: "POST", body: form });
        workId = requiredId(data.video_info?.photo_id, "video_info.photo_id");
      }
      const attempts = this.config.pollAttempts ?? 24;
      for (let i = 0; i < attempts; i++) {
        const data = this.platform === "douyin"
          ? await this.request(this.url("/video/data/"), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ item_ids: [workId] }) })
          : await this.request(this.url("/openapi/photo/info", { photo_id: workId }));
        const item = this.platform === "douyin" ? data.list?.find((entry: any) => entry.item_id === workId) : data.video_info;
        if (item && (this.platform === "douyin" ? item.is_reviewed === true && item.create_time > 0 : item.photo_id === workId && item.pending === false && item.create_time > 0)) {
          const share = this.platform === "douyin" ? item.share_url : undefined;
          const timestamp = new Date(item.create_time * (this.platform === "douyin" ? 1000 : 1)).toISOString();
          return { platform: this.platform, work_id: workId!, status: "published", share_url: httpsUrl(share), published_at: timestamp };
        }
        if (i + 1 < attempts) await new Promise((resolve) => setTimeout(resolve, this.config.pollIntervalMs ?? 5000));
      }
      throw new PublishFailure("平台仍在处理作品，需查询核对后再操作");
    } catch (error) {
      if (!workId && error instanceof PublishFailure && error.definitiveRefusal) throw error;
      throw new PublishFailure(error instanceof Error ? error.message : "发布结果未知", workId || mediaId, true);
    }
  }
}
