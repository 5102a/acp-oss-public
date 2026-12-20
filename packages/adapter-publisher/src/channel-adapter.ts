import {
  DistributionAssetSpec as DistributionAssetSpecSchema,
  ChannelPublishReceipt as ChannelPublishReceiptSchema,
  type ChannelPlatform,
  type DistributionAssetSpec,
  type ChannelPublishReceipt,
  type OfficialChannelAdapter,
  type PublishOptions,
} from "@acp/contract";
import { CreatorBrowserDriver, readBrowserProfile, type CreatorBrowserProfile } from "./browser-driver.ts";
import { NativePublisher, failureReceipt, publicationKey, requirePublishConfirmation, type NativePublishConfig } from "./publish-transport.ts";

export * from "./browser-driver.ts";
export * from "./publish-transport.ts";
export interface ChannelAdapterConfig {
  native?: NativePublishConfig;
  browserProfile?: CreatorBrowserProfile;
  /** False avoids reading production configuration in isolated tests. */
  environment?: boolean;
}

export interface ChannelHealthStatus {
  ok: boolean;
  platform: ChannelPlatform;
  accountName?: string;
  error?: string;
}

export abstract class BaseOfficialChannelAdapter implements OfficialChannelAdapter {
  abstract readonly platform: ChannelPlatform;
  protected defaultAccountName: string;
  private readonly operations = new Map<string, Promise<ChannelPublishReceipt>>();

  constructor(defaultAccountName?: string, protected readonly config: ChannelAdapterConfig = {}) {
    this.defaultAccountName = defaultAccountName || "default_creator";
  }

  abstract publish(
    spec: DistributionAssetSpec,
    mediaBytes: Uint8Array,
    options?: PublishOptions,
  ): Promise<ChannelPublishReceipt>;

  private nativeConfig(): NativePublishConfig | undefined {
    if (this.config.native) return this.config.native;
    if (this.config.environment === false || this.platform === "mock" || this.platform === "xiaohongshu") return undefined;
    const prefix = `ACP_PUBLISHER_${this.platform.toUpperCase()}_`;
    const token = process.env[`${prefix}ACCESS_TOKEN`];
    if (!token) return undefined;
    return { accessToken: token, accountId: process.env[`${prefix}ACCOUNT_ID`] || "", appId: process.env[`${prefix}APP_ID`], scopes: (process.env[`${prefix}SCOPES`] || "").split(/[\s,]+/).filter(Boolean) };
  }
  private browserConfig(): CreatorBrowserProfile | undefined {
    return this.config.browserProfile || (this.config.environment !== false && this.platform !== "mock" ? readBrowserProfile(this.platform as "douyin" | "kuaishou" | "xiaohongshu") : undefined);
  }
  /** Non-secret account binding for durable intent identity; tokens and cookie paths are excluded. */
  getAccountIdentity(options?: PublishOptions): string {
    const browser = options?.transport === "browser_automation" || options?.mode === "browser_automation";
    const account = browser ? this.browserConfig()?.accountId : this.nativeConfig()?.accountId;
    return `${this.platform}:${browser ? "browser_automation" : "official_api"}:${account || this.defaultAccountName}`;
  }
  async checkHealth(options?: PublishOptions): Promise<ChannelHealthStatus> {
    try {
      if (options?.transport === "browser_automation" || options?.mode === "browser_automation") {
        const profile = this.browserConfig();
        if (!profile) throw new Error("浏览器发布 profile 尚未配置");
        await new CreatorBrowserDriver(this.platform as "douyin" | "kuaishou" | "xiaohongshu", profile).health();
      } else {
        if (this.platform === "xiaohongshu") throw new Error("小红书普通笔记未接入官方服务端发布 API；请选择已配置的浏览器模式");
        const config = this.nativeConfig();
        if (!config) throw new Error("官方发布接口尚未配置或账号未授权。");
        await new NativePublisher(this.platform as "douyin" | "kuaishou", config).health();
      }
      return { ok: true, platform: this.platform, accountName: this.defaultAccountName };
    } catch (error) {
      return { ok: false, platform: this.platform, accountName: this.defaultAccountName, error: error instanceof Error ? error.message : "账号预检失败" };
    }
  }
  protected async publishConfigured(spec: DistributionAssetSpec, mediaBytes: Uint8Array, options?: PublishOptions): Promise<ChannelPublishReceipt> {
    try {
      const parsed = DistributionAssetSpecSchema.parse(spec);
      const browser = options?.transport === "browser_automation" || options?.mode === "browser_automation";
      if (options?.mode === "browser_automation" && options.transport === "official_api") throw new Error("浏览器发布模式与官方 API 传输方式不一致；未尝试上传。");
      const profile = browser ? this.browserConfig() : undefined;
      const native = !browser ? this.nativeConfig() : undefined;
      if (!profile && !native) return this.unavailableReceipt(browser ? "浏览器发布 profile 尚未配置；未尝试上传。" : this.platform === "xiaohongshu" ? "小红书普通笔记不支持当前官方 API 接入；请配置并选择浏览器模式；未尝试上传。" : undefined);
      requirePublishConfirmation(options);
      const key = publicationKey(this.platform, profile?.accountId || native!.accountId, parsed, mediaBytes, options);
      const existing = this.operations.get(key);
      if (existing) return structuredClone(await existing);
      const operation = (async () => {
        try {
          const receipt = profile ? await new CreatorBrowserDriver(this.platform as "douyin" | "kuaishou" | "xiaohongshu", profile).publish(parsed, mediaBytes, options)
            : await new NativePublisher(this.platform as "douyin" | "kuaishou", native!).publish(parsed, mediaBytes, options);
          return ChannelPublishReceiptSchema.parse(receipt);
        } catch (error) { return failureReceipt(this.platform, error); }
      })();
      this.operations.set(key, operation);
      const receipt = await operation;
      // Successful operations and unknown commits are never repeated in this adapter instance.
      if (receipt.status === "failed" && !receipt.error?.startsWith("RECONCILIATION_REQUIRED:")) this.operations.delete(key);
      return structuredClone(receipt);
    } catch (error) { return failureReceipt(this.platform, error); }
  }

  protected unavailableReceipt(message?: string): ChannelPublishReceipt {
    return {
      platform: this.platform,
      work_id: `unsubmitted_${this.platform}`,
      status: "failed",
      error: message || "官方发布接口尚未配置；未尝试上传。",
      published_at: new Date().toISOString(),
    };
  }
}

export class DouyinChannelAdapter extends BaseOfficialChannelAdapter {
  readonly platform: ChannelPlatform = "douyin";

  constructor(accountName = "douyin_creator", config?: ChannelAdapterConfig) {
    super(accountName, config);
  }

  async publish(
    spec: DistributionAssetSpec,
    mediaBytes: Uint8Array,
    options?: PublishOptions,
  ): Promise<ChannelPublishReceipt> {
    return this.publishConfigured(spec, mediaBytes, options);
  }
}

export class KuaishouChannelAdapter extends BaseOfficialChannelAdapter {
  readonly platform: ChannelPlatform = "kuaishou";

  constructor(accountName = "ks_creator", config?: ChannelAdapterConfig) {
    super(accountName, config);
  }

  async publish(
    spec: DistributionAssetSpec,
    mediaBytes: Uint8Array,
    options?: PublishOptions,
  ): Promise<ChannelPublishReceipt> {
    return this.publishConfigured(spec, mediaBytes, options);
  }
}

export class XiaohongshuChannelAdapter extends BaseOfficialChannelAdapter {
  readonly platform: ChannelPlatform = "xiaohongshu";

  constructor(accountName = "xhs_creator", config?: ChannelAdapterConfig) {
    super(accountName, config);
  }

  async publish(
    spec: DistributionAssetSpec,
    mediaBytes: Uint8Array,
    options?: PublishOptions,
  ): Promise<ChannelPublishReceipt> {
    return this.publishConfigured(spec, mediaBytes, options);
  }
}

export class MockChannelAdapter extends BaseOfficialChannelAdapter {
  readonly platform: ChannelPlatform = "mock";
  private shouldFail = false;
  private failureError = "Simulated publish failure";

  constructor(accountName = "mock_creator", options?: { fail?: boolean; errorMessage?: string }) {
    super(accountName);
    if (options?.fail) {
      this.shouldFail = true;
    }
    if (options?.errorMessage) {
      this.failureError = options.errorMessage;
    }
  }

  setFailure(fail: boolean, errorMessage = "Simulated publish failure"): void {
    this.shouldFail = fail;
    this.failureError = errorMessage;
  }

  async checkHealth(): Promise<ChannelHealthStatus> {
    if (this.shouldFail) {
      return {
        ok: false,
        platform: this.platform,
        accountName: this.defaultAccountName,
        error: this.failureError,
      };
    }
    return { ok: true, platform: "mock", accountName: this.defaultAccountName };
  }

  async publish(
    spec: DistributionAssetSpec,
    _mediaBytes: Uint8Array,
    options?: PublishOptions,
  ): Promise<ChannelPublishReceipt> {
    if (this.shouldFail) {
      return {
        platform: "mock",
        work_id: `mock_failed_${Date.now()}`,
        status: "failed",
        error: this.failureError,
        published_at: new Date().toISOString(),
      };
    }

    const workId = `mock_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const isDraft = options?.mode === "draft_only";

    return {
      platform: "mock",
      work_id: workId,
      share_url: isDraft ? undefined : `https://example.com/mock/${workId}`,
      status: isDraft ? "draft" : "published",
      published_at: new Date().toISOString(),
    };
  }
}
