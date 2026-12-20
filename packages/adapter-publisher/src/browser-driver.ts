import { readFileSync } from "node:fs";
import { chromium, type Browser, type Page, type Locator } from "playwright-core";
import type { ChannelPlatform, ChannelPublishReceipt, DistributionAssetSpec, PublishOptions } from "@acp/contract";
import { PublishFailure, httpsUrl, requirePublishConfirmation, requiredId } from "./publish-transport.ts";

export const CREATOR_URLS = {
  douyin: "https://creator.douyin.com/creator-micro/content/upload",
  kuaishou: "https://cp.kuaishou.com/article/publish/video?origin=www.kuaishou.com",
  xiaohongshu: "https://creator.xiaohongshu.com/publish/publish?source=official",
} as const;
type BrowserPlatform = keyof typeof CREATOR_URLS;
/** Profiles bind selectors to the actual creator UI version. There is no guessed private publication API. */
export interface CreatorBrowserProfile {
  storageStatePath: string;
  executablePath: string;
  accountId: string;
  /** Defaults to the official creator page; local URL accepted only in explicit boundary tests. */
  creatorUrl?: string;
  fixture?: boolean;
  /** Playwright action/navigation timeout. */
  timeoutMs?: number;
  /** Post-submit receipt verification window; defaults to timeoutMs. */
  receiptTimeoutMs?: number;
  selectors: {
    account: string;
    accountIdAttribute: string;
    accountIdPattern?: string;
    file: string;
    title: string;
    description?: string;
    coverFile?: string;
    uploadReady: string;
    publishButton: string;
    draftButton: string;
    receipt: string;
    receiptIdAttribute: string;
    /** Regex capture group 1 extracts an ID from an actual href or text field. */
    receiptIdPattern?: string;
    receiptIdSelector?: string;
    receiptTitleAttribute: string;
    receiptTitleSelector?: string;
    receiptStateAttribute: string;
    receiptStateSelector?: string;
    publishedState: string;
    draftState: string;
    receiptTimeAttribute: string;
    receiptTimeSelector?: string;
    receiptShareAttribute?: string;
    /** Optional post-submit management page where the exact receipt is visible. */
    receiptUrl?: string;
  };
}
export function readBrowserProfile(platform: BrowserPlatform): CreatorBrowserProfile | undefined {
  const path = process.env[`ACP_PUBLISHER_${platform.toUpperCase()}_BROWSER_PROFILE`];
  if (!path) return undefined;
  try {
    const profile = JSON.parse(readFileSync(path, "utf8")) as CreatorBrowserProfile;
    if (profile.fixture) throw new Error("fixture not permitted");
    return profile;
  }
  catch { throw new PublishFailure("浏览器发布 profile 读取失败；未尝试上传。"); }
}

/** Executes real file upload, field entry and draft/public submission through Playwright. */
export class CreatorBrowserDriver {
  private readonly url: string;
  constructor(readonly platform: BrowserPlatform, readonly profile: CreatorBrowserProfile) {
    this.url = profile.creatorUrl || CREATOR_URLS[platform];
    this.validateUrl(this.url);
    if (profile.selectors?.receiptUrl) this.validateUrl(profile.selectors.receiptUrl);
    const selectors = profile.selectors;
    if (!profile.storageStatePath || !profile.executablePath || !profile.accountId || !selectors ||
      ["account", "accountIdAttribute", "file", "title", "uploadReady", "publishButton", "draftButton", "receipt", "receiptIdAttribute", "receiptTitleAttribute", "receiptStateAttribute", "publishedState", "draftState", "receiptTimeAttribute"].some((key) => !String(selectors[key as keyof typeof selectors] || "").trim())) {
      throw new PublishFailure("浏览器发布 profile 缺少账号、上传、提交或精确回执选择器；未尝试上传。");
    }
    if (selectors.publishedState === selectors.draftState) throw new PublishFailure("浏览器 profile 必须区分已发布与草稿状态；未尝试上传。");
    for (const pattern of [selectors.accountIdPattern, selectors.receiptIdPattern]) if (pattern) {
      try { new RegExp(pattern); } catch { throw new PublishFailure("浏览器 profile ID 提取正则无效；未尝试上传。"); }
    }
  }
  private async field(locator: Locator, attribute: string, selector?: string, pattern?: string): Promise<string | null> {
    const element = selector ? locator.locator(selector) : locator;
    if (selector && await element.count() !== 1) return null;
    const value = attribute === "$text" ? (await element.textContent())?.trim() ?? null : attribute === "$value" ? await element.inputValue() : await element.getAttribute(attribute);
    if (!value || !pattern) return value;
    return new RegExp(pattern).exec(value)?.[1] ?? null;
  }
  private validateUrl(value: string): void {
    const actual = new URL(value), expected = new URL(CREATOR_URLS[this.platform]);
    const fixture = this.profile.fixture === true && actual.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(actual.hostname);
    if (this.profile.fixture && !fixture) throw new PublishFailure("fixture 浏览器 profile 只能访问本地 HTTP 服务");
    if (actual.username || actual.password || (!fixture && (actual.origin !== expected.origin || actual.protocol !== "https:"))) throw new PublishFailure("浏览器 profile 地址必须属于对应官方创作者站点");
  }
  private async open(): Promise<{ browser: Browser; page: Page }> {
    const browser = await chromium.launch({ executablePath: this.profile.executablePath, headless: true });
    try {
      const context = await browser.newContext({ storageState: this.profile.storageStatePath });
      if (this.profile.fixture) {
        const origin = new URL(this.url).origin;
        await context.route("**/*", async (route) => {
          if (new URL(route.request().url()).origin !== origin) await route.abort(); else await route.continue();
        });
      }
      const page = await context.newPage(); page.setDefaultTimeout(this.profile.timeoutMs ?? 30000);
      await page.goto(this.url, { waitUntil: "domcontentloaded", timeout: this.profile.timeoutMs ?? 30000 });
      this.validateUrl(page.url());
      const account = page.locator(this.profile.selectors.account);
      await account.waitFor({ state: "visible" });
      if (await this.field(account, this.profile.selectors.accountIdAttribute, undefined, this.profile.selectors.accountIdPattern) !== this.profile.accountId) throw new PublishFailure("浏览器登录账号与配置账号不一致");
      return { browser, page };
    } catch (error) { await browser.close().catch(() => undefined); throw error; }
  }
  async health(): Promise<void> {
    try { const { browser } = await this.open(); await browser.close().catch(() => undefined); }
    catch (error) { throw error instanceof PublishFailure ? error : new PublishFailure("浏览器登录预检失败或超时"); }
  }
  async publish(spec: DistributionAssetSpec, bytes: Uint8Array, options?: PublishOptions): Promise<ChannelPublishReceipt> {
    requirePublishConfirmation(options);
    if (options?.account_id && options.account_id !== this.profile.accountId) throw new PublishFailure("请求账号与浏览器配置账号不一致；未尝试上传。");
    if (!bytes.byteLength) throw new PublishFailure("媒体为空；未尝试上传。");
    const mime = options?.media_mime_type;
    const extensions: Record<string, string> = { "video/mp4": ".mp4", "video/webm": ".webm", "image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp" };
    if (!mime || !extensions[mime]) throw new PublishFailure("浏览器上传媒体格式不受支持；未尝试上传。");
    if (spec.cover_image_id && (!options?.cover_bytes?.byteLength || !this.profile.selectors.coverFile)) throw new PublishFailure("自定义封面缺少媒体或上传选择器；未尝试上传。");
    if ((spec.description || spec.tags.length) && !this.profile.selectors.description) throw new PublishFailure("浏览器 profile 缺少正文选择器；未尝试上传。");
    let browser: Browser | undefined;
    let submitted = false;
    let knownId: string | undefined;
    const selectors = this.profile.selectors;
    try {
      const opened = await this.open(); browser = opened.browser;
      const page = opened.page;
      const startedAt = Date.now();
      // Capture existing receipt IDs before upload; a stale success row cannot satisfy this operation.
      if (selectors.receiptUrl) { await page.goto(selectors.receiptUrl, { waitUntil: "domcontentloaded" }); this.validateUrl(page.url()); }
      const previous = new Set<string | null>();
      const previousRows = page.locator(selectors.receipt);
      for (let i = 0; i < await previousRows.count(); i++) previous.add(await this.field(previousRows.nth(i), selectors.receiptIdAttribute, selectors.receiptIdSelector, selectors.receiptIdPattern));
      if (selectors.receiptUrl) { await page.goto(this.url, { waitUntil: "domcontentloaded" }); this.validateUrl(page.url()); }
      await page.locator(selectors.file).setInputFiles({ name: `delivery${extensions[mime]}`, mimeType: mime, buffer: Buffer.from(bytes) });
      await page.locator(selectors.uploadReady).waitFor({ state: "visible" });
      await page.locator(selectors.title).fill(spec.title);
      if (selectors.description) await page.locator(selectors.description).fill([spec.description || "", ...spec.tags.map((tag) => `#${tag.replace(/^#+/, "")}`)].filter(Boolean).join("\n"));
      if (options?.cover_bytes?.byteLength) {
        const coverMime = options.cover_mime_type || "";
        if (!extensions[coverMime] || !selectors.coverFile) throw new PublishFailure("封面格式或上传选择器无效");
        await page.locator(selectors.coverFile).setInputFiles({ name: `cover${extensions[coverMime]}`, mimeType: coverMime, buffer: Buffer.from(options.cover_bytes) });
      }
      // Verify input value; UI title truncation must not silently change the approved content.
      if (await page.locator(selectors.title).inputValue() !== spec.title) throw new PublishFailure("平台标题与确认内容不一致");
      const draft = options?.mode === "draft_only";
      const button = page.locator(draft ? selectors.draftButton : selectors.publishButton);
      await button.waitFor({ state: "visible" });
      if (!await button.isEnabled()) throw new PublishFailure("平台提交按钮不可用");
      submitted = true;
      await button.click();
      if (selectors.receiptUrl) { await page.goto(selectors.receiptUrl, { waitUntil: "domcontentloaded" }); this.validateUrl(page.url()); }
      const receiptTimeoutMs = this.profile.receiptTimeoutMs ?? this.profile.timeoutMs ?? 30000;
      await page.locator(selectors.receipt).first().waitFor({ state: "visible", timeout: receiptTimeoutMs });
      const deadline = Date.now() + receiptTimeoutMs;
      do {
        const receipts = page.locator(selectors.receipt);
        for (let i = 0; i < await receipts.count(); i++) {
          const row = receipts.nth(i);
          const id = await this.field(row, selectors.receiptIdAttribute, selectors.receiptIdSelector, selectors.receiptIdPattern);
          if (!id || /^https?:\/\//.test(id) || previous.has(id) || await this.field(row, selectors.receiptTitleAttribute, selectors.receiptTitleSelector) !== spec.title) continue;
          knownId = id;
          if (await this.field(row, selectors.receiptStateAttribute, selectors.receiptStateSelector) !== (draft ? selectors.draftState : selectors.publishedState)) continue;
          const observedTime = await this.field(row, selectors.receiptTimeAttribute, selectors.receiptTimeSelector);
          if (!observedTime || !Number.isFinite(Date.parse(observedTime))) throw new PublishFailure("平台回执缺少准确作品时间");
          if (Date.parse(observedTime) < startedAt - 5000 || Date.parse(observedTime) > Date.now() + 60000) continue;
          return { platform: this.platform, work_id: requiredId(id, "work_id"), status: draft ? "draft" : "published",
            published_at: new Date(observedTime).toISOString(), share_url: !draft && selectors.receiptShareAttribute ? httpsUrl(await row.getAttribute(selectors.receiptShareAttribute) || undefined) : undefined };
        }
        await page.waitForTimeout(100);
      } while (Date.now() < deadline);
      throw new PublishFailure("提交后未取得新作品的精确状态回执");
    } catch (error) {
      // Playwright error messages can contain DOM content or paths: do not persist session data or credentials.
      throw new PublishFailure(error instanceof PublishFailure ? error.message : "浏览器发布操作失败或超时", knownId, submitted);
    } finally { await browser?.close().catch(() => undefined); }
  }
}
