import { createHash, randomUUID } from "node:crypto";
import { writeFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DistributionAssetSpec, PlatformError, type ChannelPlatform, type GraphNode, type PublishOptions } from "@acp/contract";
import type { Store } from "../db.ts";
import type { RuntimeService } from "../store.ts";
import type { DistributionManager } from "../distribution/distribution-manager.ts";
import { mediaInfo, mimeExtension } from "./deterministic-tools.ts";
import type { PortMaterial } from "./node-execution.ts";

/** Validates publication specs before the external distribution side effect. */
export class DeliveryNodeExecutor {
  private readonly activeRetries = new Set<string>();
  constructor(private readonly store: Store, private readonly runtime: RuntimeService, private readonly distribution?: DistributionManager) {}

  async executeDistribution(projectId: string, node: GraphNode, inputs: Record<string, PortMaterial>, options: { confirm_publish?: boolean; retry_distribution_run_id?: string; retry_platforms?: string[] }): Promise<Record<string, { bytes: Buffer; mime: string; metadata?: Record<string, unknown> }>> {
    const retryId = options.retry_distribution_run_id;
    const retryPlatforms = options.retry_platforms?.length ? options.retry_platforms : this.distribution?.getDistributionRun(retryId ?? "")?.receipts.filter((receipt) => receipt.status === "failed").map((receipt) => receipt.platform) ?? [];
    const keys = retryId ? [...new Set(retryPlatforms)].map((platform) => `${retryId}:${platform}`) : [];
    if (keys.some((key) => this.activeRetries.has(key))) throw new PlatformError("RUNTIME_BUSY", "所选平台已有重试正在执行", "等待当前重试结果后查看回执。", 409);
    keys.forEach((key) => this.activeRetries.add(key));
    try { return await this.execute(projectId, node, inputs, options); }
    finally { keys.forEach((key) => this.activeRetries.delete(key)); }
  }

  private async execute(projectId: string, node: GraphNode, inputs: Record<string, PortMaterial>, options: { confirm_publish?: boolean; retry_distribution_run_id?: string; retry_platforms?: string[] }): Promise<Record<string, { bytes: Buffer; mime: string; metadata?: Record<string, unknown> }>> {
    const media = inputs.video ?? inputs.image;
    if (!media) throw new PlatformError("PAUSE_MISSING_MATERIAL", `${node.title} 缺少真实视频或图片输入`, "连接通过质检门禁的媒体输出。", 422);
    const raw = Array.isArray(node.params.platforms) ? node.params.platforms : node.params.channel ? [node.params.channel] : [];
    let platforms = [...new Set(raw.map(String))];
    if (platforms.length === 0 || platforms.some((value) => !["douyin", "kuaishou", "xiaohongshu"].includes(value))) {
      throw new PlatformError("VALIDATION_FAILED", `${node.title} 未选择有效的真实发布平台`, "选择抖音、快手或小红书；Mock 不能用于真实分发。", 422);
    }
    if (!this.distribution) throw new PlatformError("ADAPTER_UNAVAILABLE", "平台分发服务未接入", "配置真实平台授权后重试。", 503);
    const retryOf = String(options.retry_distribution_run_id ?? "");
    if (!retryOf && options.retry_platforms?.length) throw new PlatformError("VALIDATION_FAILED", "重试平台缺少原分发回执", "从失败回执发起重试。", 422);
    if (retryOf) {
      const previous = this.distribution.getDistributionRun(retryOf);
      if (!previous || previous.delivery_id !== media.material_id) throw new PlatformError("GRAPH_CONFLICT", "重试记录与当前媒体不匹配", "从当前媒体对应的失败回执发起重试。", 409);
      if (["pending", "running"].includes(previous.status)) throw new PlatformError("TASK_NOT_RUNNABLE", "原分发仍在执行或待对账，不能重复提交", "先核对原平台回执及作品状态。", 409);
      const failed = new Set(previous.receipts.filter((receipt) => receipt.status === "failed").map((receipt) => receipt.platform));
      const requested = options.retry_platforms?.length ? [...new Set(options.retry_platforms.map(String))] : [...failed];
      if (requested.length === 0 || requested.some((platform) => !failed.has(platform as ChannelPlatform) || !platforms.includes(platform))) throw new PlatformError("VALIDATION_FAILED", "只能重试当前节点已选且上次失败的平台", "选择失败回执对应的平台。", 422);
      const children = this.store.db.prepare("SELECT new_distribution_run_id FROM graph_distribution_retries WHERE previous_distribution_run_id=?").all(retryOf) as Array<{ new_distribution_run_id: string }>;
      for (const child of children) {
        const retried = this.distribution.getDistributionRun(child.new_distribution_run_id);
        if (retried?.receipts.some((receipt) => requested.includes(receipt.platform) && (receipt.status !== "failed" || /RECONCILIATION_REQUIRED/.test(receipt.error ?? "")))) {
          throw new PlatformError("GRAPH_CONFLICT", "所选平台已重试成功或仍需对账，不能再次发布", "查看最新重试回执；仅重试仍明确失败的平台。", 409);
        }
      }
      if (previous.receipts.some((receipt) => requested.includes(receipt.platform) && /RECONCILIATION_REQUIRED/.test(receipt.error ?? ""))) throw new PlatformError("TASK_NOT_RUNNABLE", "原平台提交结果尚未确认，不能重复发布", "先按原作品 ID 向平台对账，确认未发布后再发起新分发。", 409);
      platforms = requested;
    }
    if (!["draft", "publish"].includes(String(node.params.mode ?? "draft"))) throw new PlatformError("VALIDATION_FAILED", "分发模式不受支持", "选择草稿或正式发布。", 422);
    const transport = node.params.publish_transport === "browser_automation" ? "browser_automation" : "official_api";
    const mode = String(node.params.mode ?? "draft") === "publish" ? transport === "browser_automation" ? "browser_automation" : "direct_api" : "draft_only";
    if (mode !== "draft_only" && options.confirm_publish !== true) {
      throw new PlatformError("VALIDATION_FAILED", "正式发布前必须明确确认", "在分发节点确认本次正式发布后重试。", 422);
    }
    const tags = Array.isArray(node.params.tags) ? node.params.tags.map(String) : String(node.params.tags ?? "").split(/[\s,，]+/).filter(Boolean);
    const platformSpecs = node.params.platform_specs && typeof node.params.platform_specs === "object" && !Array.isArray(node.params.platform_specs)
      ? node.params.platform_specs as Partial<Record<ChannelPlatform, { title?: string; description?: string; tags?: string[]; cover_image_id?: string }>>
      : undefined;
    if (retryOf) {
      const snapshots = this.distribution.getRunSpecs(retryOf);
      const hash = createHash("sha256").update(media.bytes).digest("hex");
      for (const platform of platforms as ChannelPlatform[]) {
        const snapshot = snapshots.find((entry) => entry.platform === platform);
        const override = platformSpecs?.[platform];
        const currentSpec = DistributionAssetSpec.parse({
          description: String(node.params.description || ""), tags, cover_image_id: String(node.params.cover_image_id || "") || undefined,
          target_aspect_ratio: node.params.target_aspect_ratio === "16:9" ? "16:9" : "9:16", ...override,
          title: String(override?.title ?? (node.params.title || node.title)).trim(), delivery_id: media.material_id });
        if (!snapshot || snapshot.media_sha256 !== hash || JSON.stringify(DistributionAssetSpec.parse(snapshot.spec)) !== JSON.stringify(currentSpec)) {
          throw new PlatformError("GRAPH_CONFLICT", "重试媒体或平台发布内容已改变", "恢复原分发内容后重试；修改内容请发起新分发。", 409);
        }
      }
    }
    const preflight = await this.preflightDistribution({ ...node, params: { ...node.params, platforms } }, inputs);
    if (!preflight.ok) throw new PlatformError("VALIDATION_FAILED", `分发预检未通过：${preflight.checks.filter((entry) => entry.issues.length).map((entry) => `${entry.platform}: ${entry.issues.join("；")}`).join("；")}`, "修复对应平台预检问题后重试。", 422);
    const platformOptions: Partial<Record<ChannelPlatform, PublishOptions>> = {};
    for (const platform of platforms as ChannelPlatform[]) {
      const coverId = String(platformSpecs?.[platform]?.cover_image_id || node.params.cover_image_id || "");
      if (coverId) {
        const cover = this.runtime.readMaterialV2Bytes(coverId);
        platformOptions[platform] = { cover_bytes: new Uint8Array(cover.bytes), cover_mime_type: cover.mime };
      }
    }
    const run = await this.distribution.startDistributionRun({
      delivery_id: media.material_id,
      media_bytes: new Uint8Array(media.bytes),
      platforms: platforms as ChannelPlatform[],
      title: String(node.params.title || node.title),
      description: String(node.params.description || ""),
      tags,
      platform_specs: platformSpecs,
      platform_options: platformOptions,
      cover_image_id: String(node.params.cover_image_id || "") || undefined,
      target_aspect_ratio: node.params.target_aspect_ratio === "16:9" ? "16:9" : "9:16",
      options: { mode, transport, confirm_publish: options.confirm_publish === true, media_mime_type: media.mime_type },
      retry_of: retryOf || undefined,
    });
    if (retryOf) this.store.db.prepare("INSERT INTO graph_distribution_retries VALUES (?,?,?,?,?)").run(run.distribution_run_id, retryOf, projectId, node.id, new Date().toISOString());
    if (run.status !== "succeeded") {
      const failed = run.receipts.filter((entry) => entry.status === "failed").map((entry) => `${entry.platform}: ${entry.error || "上传失败"}`).join("；");
      throw new PlatformError("ADAPTER_UNAVAILABLE", `平台分发未全部成功（${run.distribution_run_id}）：${failed}`, "检查各平台授权与失败回执，只重试失败平台。", 503);
    }
    return { receipt: { bytes: Buffer.from(JSON.stringify(run, null, 2)), mime: "application/vnd.acp.distribution+json", metadata: { distribution_run_id: run.distribution_run_id, distribution_status: run.status, source_material_id: media.material_id } } };
  }

  async preflightDistribution(node: GraphNode, inputs: Record<string, PortMaterial>): Promise<{ ok: boolean; media: { material_id: string; mime_type: string; size_bytes: number; width: number; height: number; duration_seconds: number }; checks: Array<{ platform: ChannelPlatform; account_ready: boolean; issues: string[] }> }> {
    const media = inputs.video ?? inputs.image;
    if (!media) throw new PlatformError("PAUSE_MISSING_MATERIAL", `${node.title} 缺少真实视频或图片输入`, "连接通过质检门禁的媒体输出。", 422);
    const raw = Array.isArray(node.params.platforms) ? node.params.platforms : node.params.channel ? [node.params.channel] : [];
    const platforms = [...new Set(raw.map(String))];
    if (platforms.length === 0 || platforms.some((value) => !["douyin", "kuaishou", "xiaohongshu"].includes(value))) throw new PlatformError("VALIDATION_FAILED", "未选择有效平台", "选择抖音、快手或小红书。", 422);
    const signature = media.bytes;
    const validSignature = media.mime_type === "video/mp4" ? signature.subarray(4, 8).toString("ascii") === "ftyp"
      : media.mime_type === "video/webm" ? signature.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))
      : media.mime_type === "image/jpeg" ? signature[0] === 255 && signature[1] === 216
      : media.mime_type === "image/png" ? signature.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) : true;
    if (!validSignature) throw new PlatformError("VALIDATION_FAILED", "分发素材真实内容与声明格式不符", "提供格式正确且可解码的图片或视频。", 422);
    const probe = await this.probeMedia(media.bytes, media.mime_type);
    if (probe.width < 1 || probe.height < 1) throw new PlatformError("VALIDATION_FAILED", "分发媒体无法解码出画面", "使用真实可解码的图片或视频。", 422);
    const transport = node.params.publish_transport === "browser_automation" ? "browser_automation" : "official_api";
    const publishing = node.params.mode === "publish";
    const health = this.distribution ? await this.distribution.checkChannelsHealth({ transport }) : null;
    const specs = node.params.platform_specs && typeof node.params.platform_specs === "object" && !Array.isArray(node.params.platform_specs)
      ? node.params.platform_specs as Record<string, Partial<DistributionAssetSpec>> : {};
    const checks = await Promise.all(platforms.map(async (value) => {
      const platform = value as ChannelPlatform;
      const issues: string[] = [];
      if (!health?.[platform]?.ok) issues.push(`平台账号未授权或发布能力未接通：${health?.[platform]?.error || "未配置"}`);
      if (!String(specs[platform]?.title || node.params.title || node.title).trim()) issues.push("缺少发布标题");
      const override = specs[platform];
      const parsedSpec = DistributionAssetSpec.safeParse({ description: String(node.params.description || ""),
        tags: Array.isArray(node.params.tags) ? node.params.tags.map(String) : String(node.params.tags ?? "").split(/[\s,，]+/).filter(Boolean),
        cover_image_id: String(node.params.cover_image_id || "") || undefined, target_aspect_ratio: node.params.target_aspect_ratio === "16:9" ? "16:9" : "9:16", ...override,
        title: String(override?.title ?? (node.params.title || node.title)).trim(), delivery_id: media.material_id });
      if (!parsedSpec.success) issues.push("平台标题、正文、话题或封面配置不符合契约");
      if (media.mime_type.startsWith("video/")) {
        if (transport === "official_api" && media.mime_type !== "video/mp4" && !(platform === "douyin" && media.mime_type === "video/webm")) issues.push("当前接入只接受 MP4 视频（抖音另接受 WebM）");
        if (transport === "official_api" && platform === "douyin" && probe.duration > 900) issues.push("抖音视频超过 15 分钟");
      } else if (!media.mime_type.startsWith("image/")) issues.push("输入不是图片或视频");
      else if (transport === "official_api") issues.push("当前官方 API 接入只支持视频素材上传");
      if (transport === "official_api" && platform === "xiaohongshu") issues.push("小红书普通笔记未接入官方发布 API，请选择浏览器模式");
      if (transport === "official_api" && platform === "douyin") {
        if (media.bytes.length > 300 * 1024 * 1024) issues.push("当前抖音直接上传最大 300MB");
        if (parsedSpec.success) {
          const text = [parsedSpec.data.title, parsedSpec.data.description || "", ...parsedSpec.data.tags.map((tag) => `#${tag.replace(/^#+/, "")}`)].filter(Boolean).join("\n");
          if (Array.from(text).length > 1000) issues.push("抖音正文含话题超过 1000 字符");
        }
      }
      const coverId = String(specs[platform]?.cover_image_id || node.params.cover_image_id || "");
      if (transport === "official_api" && platform === "douyin" && coverId) issues.push("抖音原生自定义封面尚未接入，请选择浏览器模式");
      if (transport === "official_api" && publishing && platform === "kuaishou" && media.mime_type.startsWith("video/") && !coverId) issues.push("快手正式发布需要 JPEG 封面");
      if (coverId) {
        try {
          const cover = this.runtime.getMaterialV2(coverId);
          if (!cover.mime_type.startsWith("image/")) issues.push("封面素材必须是图片");
          if (transport === "official_api" && publishing && platform === "kuaishou" && cover.mime_type !== "image/jpeg") issues.push("快手封面须为 JPEG");
          const bytes = this.runtime.readMaterialV2Bytes(coverId).bytes;
          if (transport === "official_api" && publishing && platform === "kuaishou" && bytes.length >= 10 * 1024 * 1024) issues.push("快手正式发布 JPEG 封面须小于 10MB");
          if (cover.mime_type === "image/jpeg" && !(bytes[0] === 255 && bytes[1] === 216)) issues.push("JPEG 封面内容与格式不符");
          const coverProbe = await this.probeMedia(bytes, cover.mime_type);
          if (coverProbe.width < 1 || coverProbe.height < 1) issues.push("封面素材无法解码出画面");
        } catch { issues.push("封面素材不存在或无法解码"); }
      }
      return { platform, account_ready: Boolean(health?.[platform]?.ok), issues };
    }));
    return { ok: checks.every((entry) => entry.issues.length === 0), media: { material_id: media.material_id, mime_type: media.mime_type, size_bytes: media.bytes.length, width: probe.width, height: probe.height, duration_seconds: probe.duration }, checks };
  }

  private async probeMedia(bytes: Buffer, mime: string): Promise<Awaited<ReturnType<typeof mediaInfo>>> {
    const temporary = join(tmpdir(), `acp-distribution-preflight-${randomUUID()}${mimeExtension(mime)}`);
    writeFileSync(temporary, bytes);
    try { return await mediaInfo(temporary); }
    finally { unlinkSync(temporary); }
  }

}
