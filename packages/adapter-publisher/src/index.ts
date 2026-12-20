import {
  DistributionAssetSpec as DistributionAssetSpecSchema,
  ChannelPublishReceipt as ChannelPublishReceiptSchema,
  ChannelPlatform as ChannelPlatformSchema,
  type ChannelPlatform,
  type DistributionAssetSpec,
  type ChannelPublishReceipt,
  type DistributionRun,
  type PublishOptions,
  type OfficialChannelAdapter,
} from "@acp/contract";
import {
  DouyinChannelAdapter,
  KuaishouChannelAdapter,
  XiaohongshuChannelAdapter,
  MockChannelAdapter,
  requirePublishConfirmation,
  type ChannelHealthStatus,
} from "./channel-adapter.ts";

export * from "./channel-adapter.ts";

export interface DistributionLogEntry {
  timestamp: string;
  distribution_run_id: string;
  platform: ChannelPlatform;
  action: "start" | "success" | "failure";
  message?: string;
  receipt?: ChannelPublishReceipt;
}

export interface MultiPlatformPublisherOptions {
  adapters?:
    | Map<ChannelPlatform, OfficialChannelAdapter>
    | Record<string, OfficialChannelAdapter>
    | OfficialChannelAdapter[];
}
export interface DistributionExecutionOptions {
  runId?: string;
  onReceipt?: (receipt: ChannelPublishReceipt) => void | Promise<void>;
}

export class MultiPlatformPublisher {
  private adapters = new Map<ChannelPlatform, OfficialChannelAdapter>();
  private logs: DistributionLogEntry[] = [];

  constructor(options?: MultiPlatformPublisherOptions) {
    if (options?.adapters) {
      if (options.adapters instanceof Map) {
        for (const [platform, adapter] of options.adapters.entries()) {
          if (adapter.platform !== platform) throw new Error("Adapter registration platform mismatch");
          this.registerAdapter(adapter);
        }
      } else if (Array.isArray(options.adapters)) {
        for (const adapter of options.adapters) {
          this.registerAdapter(adapter);
        }
      } else {
        for (const [platform, adapter] of Object.entries(options.adapters)) {
          if (adapter.platform !== platform) throw new Error("Adapter registration platform mismatch");
          this.registerAdapter(adapter);
        }
      }
    } else {
      // Register defaults
      this.registerAdapter(new DouyinChannelAdapter());
      this.registerAdapter(new KuaishouChannelAdapter());
      this.registerAdapter(new XiaohongshuChannelAdapter());
      this.registerAdapter(new MockChannelAdapter());
    }
  }

  registerAdapter(adapter: OfficialChannelAdapter): void {
    ChannelPlatformSchema.parse(adapter.platform);
    this.adapters.set(adapter.platform, adapter);
  }

  getAdapter(platform: ChannelPlatform): OfficialChannelAdapter | undefined {
    return this.adapters.get(platform);
  }

  async checkAllHealth(options?: PublishOptions): Promise<Record<ChannelPlatform, ChannelHealthStatus>> {
    const results: Partial<Record<ChannelPlatform, ChannelHealthStatus>> = {};
    for (const [platform, adapter] of this.adapters.entries()) {
      try {
        if (!adapter.checkHealth) throw new Error("Adapter does not implement account health verification");
        const health = await adapter.checkHealth(options);
        if (typeof health.ok !== "boolean") throw new Error("Adapter health response is invalid");
        results[platform] = {
          ok: health.ok,
          platform,
          accountName: (health as any).accountName,
          error: (health as any).error || (health as any).message,
        };
      } catch (error) {
        results[platform] = {
          ok: false,
          platform,
          error: error instanceof Error ? error.message : "Account health check failed",
        };
      }
    }
    return results as Record<ChannelPlatform, ChannelHealthStatus>;
  }

  getLogs(distributionRunId?: string): DistributionLogEntry[] {
    if (!distributionRunId) {
      return structuredClone(this.logs);
    }
    return structuredClone(this.logs.filter((l) => l.distribution_run_id === distributionRunId));
  }

  /**
   * Publish matrix across multiple platforms concurrently.
   */
  async publishMatrix(
    spec: DistributionAssetSpec,
    mediaBytes: Uint8Array,
    platforms: ChannelPlatform[],
    options?: PublishOptions,
    platformSpecs?: Partial<Record<ChannelPlatform, Partial<DistributionAssetSpec>>>,
    platformOptions?: Partial<Record<ChannelPlatform, PublishOptions>>,
    execution?: DistributionExecutionOptions,
  ): Promise<DistributionRun> {
    if (!platforms.length || new Set(platforms).size !== platforms.length) throw new Error("Target platforms must be non-empty and unique");
    platforms.forEach((platform) => ChannelPlatformSchema.parse(platform));
    const effectiveSpecs = new Map(platforms.map((platform) => {
      const override = platformSpecs?.[platform];
      return [platform, DistributionAssetSpecSchema.parse({ ...spec, ...override, title: String(override?.title ?? spec.title).trim(), delivery_id: spec.delivery_id })];
    }));
    // Reject an invalid matrix before any target receives an upload, including custom adapters.
    if (platforms.some((platform) => platform !== "mock")) requirePublishConfirmation(options);
    const runId = execution?.runId || `dist_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const createdAt = new Date().toISOString();

    const publishPromises = platforms.map(async (platform): Promise<ChannelPublishReceipt> => {
      this.logs.push({
        timestamp: new Date().toISOString(),
        distribution_run_id: runId,
        platform,
        action: "start",
        message: `Starting distribution to ${platform} for delivery ${spec.delivery_id}`,
      });

      const adapter = this.adapters.get(platform);
      if (!adapter) {
        const receipt: ChannelPublishReceipt = {
          platform,
          work_id: `err_no_adapter_${Date.now()}`,
          status: "failed",
          error: `No adapter registered for platform: ${platform}`,
          published_at: new Date().toISOString(),
        };
        this.logs.push({
          timestamp: new Date().toISOString(),
          distribution_run_id: runId,
          platform,
          action: "failure",
          message: receipt.error,
          receipt,
        });
        return receipt;
      }

      let observed: unknown;
      try {
        const platformSpec = effectiveSpecs.get(platform)!;
        const effectiveOptions = { ...options, ...platformOptions?.[platform], mode: options?.mode, transport: options?.transport, confirm_publish: options?.confirm_publish };
        observed = await adapter.publish(platformSpec, mediaBytes, effectiveOptions);
        const receipt = ChannelPublishReceiptSchema.parse(observed);
        if (receipt.platform !== platform) throw new Error(`Adapter receipt platform mismatch: expected ${platform}, received ${receipt.platform}`);
        if (options?.mode === "draft_only" && receipt.status === "published") throw new Error(`Adapter ${platform} reported public publication in draft-only mode`);
        if (options?.mode !== "draft_only" && (receipt.status === "draft" || receipt.status === "uploaded")) throw new Error(`Adapter ${platform} did not report a published work in publication mode`);
        if (!Number.isFinite(Date.parse(receipt.published_at))) throw new Error(`Adapter ${platform} reported an invalid receipt timestamp`);
        if (receipt.status !== "failed" && receipt.error) throw new Error(`Adapter ${platform} reported success with an error`);
        if (receipt.status === "failed" && !receipt.error?.trim()) throw new Error(`Adapter ${platform} reported failure without a reason`);
        if (receipt.share_url) {
          const url = new URL(receipt.share_url);
          if (url.protocol !== "https:" || url.username || url.password || receipt.status !== "published") throw new Error(`Adapter ${platform} reported an invalid publication URL`);
        }

        const isSuccess = receipt.status !== "failed";
        this.logs.push({
          timestamp: new Date().toISOString(),
          distribution_run_id: runId,
          platform,
          action: isSuccess ? "success" : "failure",
          message: isSuccess ? `${receipt.status} on ${platform}: ${receipt.work_id}` : receipt.error,
          receipt,
        });
        return receipt;
      } catch (err: any) {
        const receipt: ChannelPublishReceipt = {
          platform,
          work_id: observed && typeof observed === "object" && "work_id" in observed && typeof observed.work_id === "string" && observed.work_id.trim() ? observed.work_id : `err_exception_${Date.now()}`,
          status: "failed",
          error: `RECONCILIATION_REQUIRED: ${err?.message || "Adapter result could not be verified"}`,
          published_at: new Date().toISOString(),
        };
        this.logs.push({
          timestamp: new Date().toISOString(),
          distribution_run_id: runId,
          platform,
          action: "failure",
          message: receipt.error,
          receipt,
        });
        return receipt;
      }
    }).map(async (promise) => {
      const receipt = await promise;
      // Persistence is outside the publication catch: a database error cannot rewrite a real success.
      await execution?.onReceipt?.(structuredClone(receipt));
      return receipt;
    });

    const settled = await Promise.allSettled(publishPromises);
    if (settled.some((entry) => entry.status === "rejected")) throw new Error(`RECONCILIATION_REQUIRED: receipt persistence failed for ${runId}; do not resubmit`);
    const receipts = settled.map((entry) => (entry as PromiseFulfilledResult<ChannelPublishReceipt>).value);
    const finishedAt = new Date().toISOString();

    const failedCount = receipts.filter((r) => r.status === "failed").length;

    let status: DistributionRun["status"] = "succeeded";
    if (failedCount === receipts.length) {
      status = "failed";
    } else if (failedCount > 0) {
      status = "partially_failed";
    }

    return {
      distribution_run_id: runId,
      delivery_id: spec.delivery_id,
      platforms,
      status,
      receipts,
      created_at: createdAt,
      finished_at: finishedAt,
    };
  }
}
