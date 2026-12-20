import { z } from "zod";
import { AttentionContext } from './attention.ts';

/** Supported target distribution platforms */
export const ChannelPlatform = z.enum(["douyin", "kuaishou", "xiaohongshu", "mock"]);
export type ChannelPlatform = z.infer<typeof ChannelPlatform>;

/** Publishing execution mode */
export const PublishMode = z.enum(["direct_api", "browser_automation", "draft_only"]);
export type PublishMode = z.infer<typeof PublishMode>;
export const PublishTransport = z.enum(["official_api", "browser_automation"]);
export type PublishTransport = z.infer<typeof PublishTransport>;
export const DistributionHealthQuery = z.object({ transport: PublishTransport.optional() }).strict();
export type DistributionHealthQuery = z.infer<typeof DistributionHealthQuery>;

/** Distribution target asset specification */
export const DistributionAssetSpec = z
  .object({
    delivery_id: z.string().min(1),
    title: z.string().min(1),
    description: z.string().optional(),
    tags: z.array(z.string()).default([]),
    cover_image_id: z.string().optional(),
    target_aspect_ratio: z.enum(["9:16", "16:9"]).optional(),
    attention_context: AttentionContext.optional(),
  })
  .strict();
export type DistributionAssetSpec = z.infer<typeof DistributionAssetSpec>;

/** Request boundary for a distribution run; media execution remains a separate step. */
export const DistributionStartInput = z.object({
  delivery_id: z.string().trim().min(1),
  platforms: z.array(ChannelPlatform).min(1).refine(values => new Set(values).size === values.length, "platforms must be unique"),
  confirm_publish: z.boolean().optional(),
  title: z.string().optional(),
  description: z.string().optional(),
  tags: z.array(z.string()).optional(),
  cover_image_id: z.string().optional(),
  target_aspect_ratio: z.enum(["9:16", "16:9"]).optional(),
  attention_context: AttentionContext.optional(),
  platform_specs: z.partialRecord(ChannelPlatform, DistributionAssetSpec.partial()).optional(),
  options: z.object({
    mode: PublishMode.optional(),
    transport: PublishTransport.optional(),
    confirm_publish: z.boolean().optional(),
    account_id: z.string().optional(),
    video_file_path: z.string().optional(),
  }).strict().optional(),
}).strict();
export type DistributionStartInput = z.infer<typeof DistributionStartInput>;

/** Individual channel publishing execution receipt */
export const ChannelPublishReceipt = z
  .object({
    platform: ChannelPlatform,
    work_id: z.string().min(1),
    share_url: z.string().optional(),
    // uploaded is an authenticated platform media upload, not a platform draft or public work.
    status: z.enum(["uploaded", "published", "draft", "failed"]),
    error: z.string().optional(),
    published_at: z.string().min(1),
  })
  .strict();
export type ChannelPublishReceipt = z.infer<typeof ChannelPublishReceipt>;

/** Overall multi-channel distribution run status & record */
export const DistributionRun = z
  .object({
    distribution_run_id: z.string().min(1),
    delivery_id: z.string().min(1),
    platforms: z.array(ChannelPlatform).min(1),
    status: z.enum(["pending", "running", "succeeded", "partially_failed", "failed"]),
    receipts: z.array(ChannelPublishReceipt).default([]),
    created_at: z.string().min(1),
    finished_at: z.string().optional(),
  })
  .strict();
export type DistributionRun = z.infer<typeof DistributionRun>;

/** Read-only channel health and persisted per-platform specifications. */
export const ChannelHealthStatus = z.object({
  ok: z.boolean(),
  platform: ChannelPlatform,
  accountName: z.string().optional(),
  error: z.string().optional(),
}).strict();
export type ChannelHealthStatus = z.infer<typeof ChannelHealthStatus>;

export const DistributionChannelHealth = z.record(z.string(), ChannelHealthStatus).superRefine((channels, context) => {
  for (const [key, status] of Object.entries(channels)) {
    if (!ChannelPlatform.safeParse(key).success || status.platform !== key) {
      context.addIssue({ code: "custom", path: [key], message: "channel key must match a supported platform" });
    }
  }
});
export type DistributionChannelHealth = z.infer<typeof DistributionChannelHealth>;

export const DistributionRunSpecsResponse = z.object({
  distribution_run_id: z.string().min(1),
  specs: z.array(z.object({
    platform: ChannelPlatform,
    spec: DistributionAssetSpec,
    media_sha256: z.string().regex(/^[a-f0-9]{64}$/),
  }).strict()),
}).strict();
export type DistributionRunSpecsResponse = z.infer<typeof DistributionRunSpecsResponse>;

/** Read-only discovery of persisted distribution runs; no publication is requested. */
export const DistributionRunsQuery = z.object({
  delivery_id: z.string().trim().min(1).optional(),
}).strict();
export type DistributionRunsQuery = z.infer<typeof DistributionRunsQuery>;
export const DistributionRunsResponse = z.object({ runs: z.array(DistributionRun) }).strict();
export type DistributionRunsResponse = z.infer<typeof DistributionRunsResponse>;

/** Options passed into an OfficialChannelAdapter publish call */
export interface PublishOptions {
  mode?: PublishMode;
  transport?: PublishTransport;
  confirm_publish?: boolean;
  account_id?: string;
  video_file_path?: string;
  /** Internal resolved bytes; never accepted from the public HTTP options object. */
  media_mime_type?: string;
  cover_bytes?: Uint8Array;
  cover_mime_type?: string;
}

/** Official channel distribution adapter interface */
export interface OfficialChannelAdapter {
  readonly platform: ChannelPlatform;
  /** Non-secret identity used to bind durable publication deduplication to an account. */
  getAccountIdentity?(options?: PublishOptions): string | undefined;
  publish(asset: DistributionAssetSpec, mediaBytes: Uint8Array, options?: PublishOptions): Promise<ChannelPublishReceipt>;
  checkHealth?(options?: PublishOptions): Promise<{ ok: boolean; message?: string }>;
}
