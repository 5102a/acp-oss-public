import { dirname } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import {
  DistributionAssetSpec as DistributionAssetSpecSchema,
  ChannelPlatform as ChannelPlatformSchema,
  PublishMode as PublishModeSchema,
  type ChannelPlatform,
  type DistributionAssetSpec,
  type DistributionRun,
  type PublishOptions,
  PlatformError,
  authorizationExpired,
} from "@acp/contract";
import {
  MultiPlatformPublisher,
  type ChannelHealthStatus,
  DouyinChannelAdapter,
  KuaishouChannelAdapter,
  XiaohongshuChannelAdapter,
  MockChannelAdapter,
} from "@acp/adapter-publisher";
import type { Store, DistributionRunRow } from "../db.ts";
import { LocalSopHumanIdentityProvider } from "../bootstrap/sop-human-identity.ts";
import { AttentionService } from './attention-service.ts';
import { ReleaseEvaluationService } from './release-evaluation-service.ts';
import type {ReleaseModelRoute} from './release-native-observation.ts';
import type {RuntimeService} from '../store.ts';
import type { AttentionContext } from '@acp/contract';
import { assertZeroPaidAllowed } from "../execution/zero-paid-guard.ts";

export interface DistributionRunOptions extends PublishOptions {
  platforms?: ChannelPlatform[];
  assetSpec?: Partial<DistributionAssetSpec>;
}

export class DistributionManager {
  private readonly store?: Store;
  private readonly publisher: MultiPlatformPublisher;
  private inMemoryRuns = new Map<string, DistributionRun>();
  private inMemorySpecs = new Map<string, Array<{ platform: ChannelPlatform; spec: DistributionAssetSpec; media_sha256: string }>>();
  private inMemoryIntents = new Map<string, string>();
  private inMemoryRetryParents = new Map<string, string>();

  constructor(options: {
    store?: Store;
    publisher?: MultiPlatformPublisher;
  } = {}) {
    this.store = options.store;
    this.publisher =
      options.publisher ??
      new MultiPlatformPublisher({
        adapters: [
          new DouyinChannelAdapter(),
          new KuaishouChannelAdapter(),
          new XiaohongshuChannelAdapter(),
          ...(process.env.ACP_REAL_ONLY === "1" ? [] : [new MockChannelAdapter()]),
        ],
      });
  }

  getPublisher(): MultiPlatformPublisher {
    return this.publisher;
  }

  getAttentionService(): AttentionService {
    if (!this.store) throw new PlatformError('ADAPTER_UNAVAILABLE','发布评测需要持久Runtime','使用目标Runtime记录真实评测。',503);
    return new AttentionService(this.store);
  }

  getReleaseEvaluationService(runtime?:Pick<RuntimeService,'resolveMaterialFile'>,modelRoute?:()=>ReleaseModelRoute):ReleaseEvaluationService{
    if(!this.store)throw new PlatformError('ADAPTER_UNAVAILABLE','准出评测需要持久Runtime','使用目标Runtime。',503);
    return new ReleaseEvaluationService(this.store,runtime?.resolveMaterialFile.bind(runtime),undefined,modelRoute);
  }

  /**
   * Check login health status across all configured social media channels.
   */
  async checkChannelsHealth(options?: PublishOptions): Promise<Record<ChannelPlatform, ChannelHealthStatus>> {
    assertZeroPaidAllowed("media_upload_publish", "DistributionManager.checkChannelsHealth");
    return this.publisher.checkAllHealth(options);
  }

  /**
   * Start a distribution run for a delivery asset.
   */
  async startDistributionRun(params: {
    delivery_id: string;
    platforms: ChannelPlatform[];
    title?: string;
    description?: string;
    tags?: string[];
    cover_image_id?: string;
    target_aspect_ratio?: "9:16" | "16:9";
    attention_context?: AttentionContext;
    platform_specs?: Partial<Record<ChannelPlatform, Partial<DistributionAssetSpec>>>;
    /** Internal resolved assets; HTTP requests never accept raw cover bytes. */
    platform_options?: Partial<Record<ChannelPlatform, PublishOptions>>;
    options?: PublishOptions;
    confirm_publish?: boolean;
    /** A user explicitly retries a prior failed receipt, rather than reposting it. */
    retry_of?: string;
    media_bytes?: Uint8Array;
    /** Owning project of the registered media. */
    project_id?: string;
  }, authority: { credential?: string } = {}): Promise<DistributionRun> {
    assertZeroPaidAllowed("media_upload_publish", "DistributionManager.startDistributionRun");
    const { delivery_id, title, description, tags, cover_image_id, target_aspect_ratio } = params;
    const platforms = [...new Set(params.platforms)];

    if (platforms.length === 0 || platforms.some((platform) => !ChannelPlatformSchema.safeParse(platform).success)) {
      throw new PlatformError("VALIDATION_FAILED", "At least one target platform must be specified.", "Provide platforms array with at least one supported channel.");
    }
    const mode = params.options?.mode ?? "draft_only";
    if (!PublishModeSchema.safeParse(mode).success) throw new PlatformError("VALIDATION_FAILED", "不支持的分发模式", "选择草稿上传或明确确认的正式发布模式。", 400);
    const confirmed = params.confirm_publish === true || params.options?.confirm_publish === true;
    if (mode !== "draft_only" && !confirmed) throw new PlatformError("VALIDATION_FAILED", "正式发布前必须明确确认", "确认本次正式发布后重试。", 422);
    // The body flag only states intent. Formal publication is the user's decision and needs the target Runtime's
    // operator-installed human credential; agents, MCP and slash commands can still prepare draft_only uploads.
    const formal = mode !== "draft_only";
    if (formal && !authority.credential?.trim()) throw new PlatformError("VALIDATION_FAILED", "正式发布需要目标Runtime的真实人工身份，未上传或发布", "由用户本人以ACP_SOP_HUMAN_TOKEN（Bearer）发起；Agent、MCP和斜杠命令只能准备draft_only草稿。", 403);
    const options: PublishOptions = { ...params.options, mode, confirm_publish: confirmed };

    const mediaBytes = params.media_bytes;
    const projectId = params.project_id;

    if (!mediaBytes || mediaBytes.byteLength === 0) {
      throw new PlatformError(
        "VALIDATION_FAILED",
        `Delivery '${delivery_id}' has no readable media bytes.`,
        "Provide the registered media bytes before starting distribution.",
        400,
      );
    }

    const spec: DistributionAssetSpec = {
      delivery_id,
      title: title || `Delivery ${delivery_id}`,
      description,
      tags: tags ?? [],
      cover_image_id,
      target_aspect_ratio: target_aspect_ratio ?? "9:16",
      ...(params.attention_context ? { attention_context: params.attention_context } : {}),
    };

    // Validate every target before the first external side effect. The same exact
    // effective specifications are passed to the publisher and saved as receipts.
    const effectiveSpecs: Partial<Record<ChannelPlatform, DistributionAssetSpec>> = {};
    for (const platform of platforms) {
      const override = params.platform_specs?.[platform];
      const parsed = DistributionAssetSpecSchema.safeParse({ ...spec, ...override, title: String(override?.title ?? spec.title).trim(), delivery_id });
      if (!parsed.success) throw new PlatformError("VALIDATION_FAILED", `${platform} 发布内容不符合契约`, "检查标题、正文、话题及封面配置。", 400);
      effectiveSpecs[platform] = parsed.data;
    }

    const mediaSha256 = createHash("sha256").update(mediaBytes).digest("hex");
    const snapshots = platforms.map((platform) => ({ platform, spec: effectiveSpecs[platform]!, media_sha256: mediaSha256 }));
    const transport = options.transport ?? (mode === "browser_automation" ? "browser_automation" : "official_api");
    const accountOf = (platform: ChannelPlatform): string => this.publisher.getAdapter(platform)?.getAccountIdentity?.(options) ?? options.account_id ?? "";
    const targets = [...snapshots].sort((a, b) => a.platform.localeCompare(b.platform)).map((snapshot) => ({ platform: snapshot.platform, account_identity: accountOf(snapshot.platform) }));
    const intentSha256 = createHash("sha256").update(JSON.stringify({ delivery_id, mode, transport, account_id: options.account_id ?? "",
      media_sha256: mediaSha256, specs: [...snapshots].sort((a, b) => a.platform.localeCompare(b.platform)).map((snapshot) => ({
        platform: snapshot.platform, account_identity: accountOf(snapshot.platform),
        spec: snapshot.spec, cover_sha256: params.platform_options?.[snapshot.platform]?.cover_bytes
          ? createHash("sha256").update(params.platform_options[snapshot.platform]!.cover_bytes!).digest("hex") : "" })) })).digest("hex");
    if (params.retry_of) {
      const previous = this.getDistributionRun(params.retry_of);
      if (!previous || previous.delivery_id !== delivery_id || ["pending", "running"].includes(previous.status)) throw new PlatformError("GRAPH_CONFLICT", "原分发回执不存在、不属于当前媒体或仍需对账", "使用当前媒体对应的明确失败回执。", 409);
      const priorSpecs = this.getRunSpecs(params.retry_of);
      const intentSettings = this.store?.db.prepare("SELECT mode,transport FROM distribution_run_intents WHERE distribution_run_id=?")
        .get(params.retry_of) as { mode: string; transport: string } | undefined;
      if (intentSettings && (intentSettings.mode !== mode || intentSettings.transport !== transport)) throw new PlatformError("GRAPH_CONFLICT", "重试发布模式或接入方式已改变", "保留原发布模式和接入方式后重试。", 409);
      for (const snapshot of snapshots) {
        const receipt = previous.receipts.find((entry) => entry.platform === snapshot.platform);
        const oldSpec = priorSpecs.find((entry) => entry.platform === snapshot.platform);
        if (!receipt || receipt.status !== "failed" || /RECONCILIATION_REQUIRED/.test(receipt.error ?? "") || !oldSpec || oldSpec.media_sha256 !== mediaSha256 || JSON.stringify(oldSpec.spec) !== JSON.stringify(snapshot.spec)) {
          throw new PlatformError("GRAPH_CONFLICT", "只能按原内容重试明确失败且无需对账的平台", "核对原素材、发布内容及平台失败回执。", 409);
        }
      }
    }
    // Authenticate after every cheap refusal and before any write: the identity is bound to this project, media,
    // platform accounts and exact intent, and its event commits in the same transaction as the run intent.
    let authorized: { project_id: string; identity: { subject_id: string; kind: "human"; auth_event_id: string; expires_at?: string | null } } | undefined;
    if (formal) {
      const file = this.store?.db.prepare("PRAGMA database_list").all().find((row) => row.name === "main")?.file;
      if (typeof file !== "string" || !file) throw new PlatformError("ADAPTER_UNAVAILABLE", "正式发布需要持久Runtime核验人工身份，未上传或发布", "在目标Runtime上发起正式发布。", 503);
      if (!projectId) throw new PlatformError("GRAPH_CONFLICT", "无法确定交付所属项目，不能核验人工发布授权", "从项目内的已完成交付发起正式发布。", 409);
      const identity = await new LocalSopHumanIdentityProvider(dirname(file)).authenticate(authority.credential!, projectId, `distribution/${projectId}/${mediaSha256}/${intentSha256}`);
      if (!identity || identity.kind !== "human" || !identity.subject_id || !identity.auth_event_id || authorizationExpired(identity.expires_at, Date.now())) {
        throw new PlatformError("VALIDATION_FAILED", "缺少该项目有效的真实人工身份，未上传或发布", "核对目标Runtime的人工凭据与项目范围。", 403);
      }
      authorized = { project_id: projectId, identity: { ...identity } };
    }
    const assertNoActiveOrSuccessfulRetry = (): void => {
      if (!params.retry_of) return;
      let descendants: DistributionRun[];
      if (this.store) {
        const rows = this.store.db.prepare(`WITH RECURSIVE retry_tree(id) AS (
          SELECT distribution_run_id FROM distribution_run_intents WHERE retry_of=?
          UNION ALL SELECT i.distribution_run_id FROM distribution_run_intents i JOIN retry_tree t ON i.retry_of=t.id
        ) SELECT r.* FROM distribution_runs r JOIN retry_tree t ON r.distribution_run_id=t.id`).all(params.retry_of) as unknown as DistributionRunRow[];
        descendants = rows.map((row) => this.rowToRun(row));
      } else {
        const ids = new Set([params.retry_of]);
        let added = true;
        while (added) {
          added = false;
          for (const [child, parent] of this.inMemoryRetryParents) if (ids.has(parent) && !ids.has(child)) { ids.add(child); added = true; }
        }
        ids.delete(params.retry_of);
        descendants = [...ids].map((id) => this.getDistributionRun(id)!).filter(Boolean);
      }
      for (const child of descendants) {
        const overlapping = child.platforms.some((platform) => platforms.includes(platform));
        if ((overlapping && ["pending", "running"].includes(child.status)) || child.receipts.some((receipt) => platforms.includes(receipt.platform) &&
          (receipt.status !== "failed" || /RECONCILIATION_REQUIRED/.test(receipt.error ?? "")))) throw new PlatformError("GRAPH_CONFLICT", "所选平台已有重试成功、正在执行或待对账", "查看最新回执，仅重试仍明确失败的平台。", 409);
      }
    };
    const at = new Date().toISOString();
    const intent: DistributionRun = { distribution_run_id: `dist_${randomUUID()}`, delivery_id, platforms, status: "pending", receipts: [], created_at: at };
    const prepare = (): DistributionRun | undefined => {
      assertNoActiveOrSuccessfulRetry();
      const existingId = this.store ? (this.store.db.prepare(`SELECT i.distribution_run_id FROM distribution_run_intents i
        JOIN distribution_runs r ON r.distribution_run_id=i.distribution_run_id WHERE i.intent_sha256=? ORDER BY r.rowid DESC LIMIT 1`)
        .get(intentSha256) as { distribution_run_id: string } | undefined)?.distribution_run_id : this.inMemoryIntents.get(intentSha256);
      const existing = existingId ? this.getDistributionRun(existingId) : undefined;
      if (existing) {
        if (["pending", "running"].includes(existing.status)) throw new PlatformError("TASK_NOT_RUNNABLE", `分发 ${existing.distribution_run_id} 已提交或结果尚未确认`, "按原回执对账；不能重复上传或发布相同内容。", 409);
        if (existing.status === "succeeded") return existing;
        if (!params.retry_of) throw new PlatformError("GRAPH_CONFLICT", `相同内容已有失败回执 ${existing.distribution_run_id}`, "从原失败回执仅重试明确失败的平台。", 409);
      }
      for (const platform of platforms) {
        if (platform === 'mock') continue;
        const current = effectiveSpecs[platform]!, context = current.attention_context;
        const bytes = params.platform_options?.[platform]?.cover_bytes;
        const coverSha = bytes ? createHash('sha256').update(bytes).digest('hex') : undefined;
        const registered = current.cover_image_id ? this.store?.getMaterialV2(current.cover_image_id)?.sha256 : undefined;
        if (!context || !coverSha || registered && registered !== coverSha) throw new PlatformError('VALIDATION_FAILED','发布前评测缺少受众、入口或真实封面，未上传','在 attention_context 填写受众/入口/作品名，并提供已评测的封面素材。',422);
        this.getReleaseEvaluationService().require({...context,platform,aspect_ratio:current.target_aspect_ratio??'9:16',title:current.title,description:current.description??'',tags:current.tags,media_sha256:mediaSha256,cover_sha256:coverSha});
      }

      this.assertNoUnresolvedTarget(mediaSha256, targets);
      if (authorized && authorizationExpired(authorized.identity.expires_at, Date.now())) throw new PlatformError("VALIDATION_FAILED", "人工发布身份已过期，未上传或发布", "重新以有效人工凭据发起。", 403);
      if (this.store) {
        this.saveRun(intent);
        const recorded = { delivery_id, media_sha256: mediaSha256, intent_sha256: intentSha256, mode, transport, targets, retry_of: params.retry_of ?? null };
        this.recordEvent(intent.distribution_run_id, "distribution_intent", recorded);
        if (authorized) this.recordEvent(intent.distribution_run_id, "distribution_human_authorized", { ...recorded, project_id: authorized.project_id, identity: authorized.identity });
        this.store.db.prepare("INSERT INTO distribution_run_intents (distribution_run_id,intent_sha256,mode,transport,created_at,retry_of) VALUES (?,?,?,?,?,?)")
          .run(intent.distribution_run_id, intentSha256, mode, transport, at, params.retry_of ?? null);
        const insert = this.store!.db.prepare("INSERT OR REPLACE INTO distribution_run_specs VALUES (?,?,?,?)");
        for (const snapshot of snapshots) insert.run(intent.distribution_run_id, snapshot.platform, JSON.stringify(snapshot.spec), mediaSha256);
      }
      return undefined;
    };
    const duplicate = this.store ? this.store.transaction(prepare) : prepare();
    if (duplicate) return duplicate;
    this.inMemoryRuns.set(intent.distribution_run_id, intent);
    this.inMemorySpecs.set(intent.distribution_run_id, snapshots);
    this.inMemoryIntents.set(intentSha256, intent.distribution_run_id);
    if (params.retry_of) this.inMemoryRetryParents.set(intent.distribution_run_id, params.retry_of);
    intent.status = "running";
    this.saveRun(intent);
    // Receipt writes sit outside the adapter exception handler. A persistence or
    // process failure leaves a durable running intent for reconciliation.
    const run = await this.publisher.publishMatrix(spec, mediaBytes, platforms, options, effectiveSpecs, params.platform_options, {
      runId: intent.distribution_run_id,
      onReceipt: (receipt) => {
        const next = { ...intent, receipts: [...intent.receipts.filter((entry) => entry.platform !== receipt.platform), receipt] };
        this.saveRun(next);
        intent.receipts = next.receipts;
        this.inMemoryRuns.set(intent.distribution_run_id, { ...intent });
      },
    });
    this.saveRun(run);
    this.inMemoryRuns.set(run.distribution_run_id, run);
    this.inMemorySpecs.set(run.distribution_run_id, snapshots);

    return run;
  }

  /** An unresolved run blocks any new upload of the same media to the same platform account, whatever its title or text.
   * Runs recorded before account capture count as the same account. Explicitly failed runs keep the original retry rules. */
  private assertNoUnresolvedTarget(mediaSha256: string, targets: Array<{ platform: ChannelPlatform; account_identity: string }>): void {
    for (const target of targets) {
      const ids = this.store
        ? (this.store.db.prepare("SELECT r.distribution_run_id FROM distribution_run_specs s JOIN distribution_runs r ON r.distribution_run_id=s.distribution_run_id WHERE s.media_sha256=? AND s.platform=? AND r.status IN ('pending','running')")
          .all(mediaSha256, target.platform) as Array<{ distribution_run_id: string }>).map((row) => row.distribution_run_id)
        : [...this.inMemoryRuns.values()].filter((run) => ["pending", "running"].includes(run.status) && (this.inMemorySpecs.get(run.distribution_run_id) ?? [])
          .some((snapshot) => snapshot.platform === target.platform && snapshot.media_sha256 === mediaSha256)).map((run) => run.distribution_run_id);
      for (const id of ids) {
        const account = this.recordedTargets(id)?.find((entry) => entry.platform === target.platform)?.account_identity;
        if (account === undefined || account === target.account_identity) {
          throw new PlatformError("TASK_NOT_RUNNABLE", `同一媒体在 ${target.platform}${target.account_identity ? `（${target.account_identity}）` : ""} 已有结果未确认的分发 ${id}`, "先按原回执对账；修改标题或文案不能绕过未决结果重新上传。", 409);
        }
      }
    }
  }

  private recordedTargets(runId: string): Array<{ platform: string; account_identity: string }> | undefined {
    const row = this.store?.db.prepare("SELECT payload_json FROM events WHERE task_handle=? AND type='distribution_intent' ORDER BY seq LIMIT 1").get(runId) as { payload_json: string } | undefined;
    return row ? (JSON.parse(row.payload_json) as { targets: Array<{ platform: string; account_identity: string }> }).targets : undefined;
  }

  /** Writes to the existing events outbox keyed by the run id; a distribution run is not a task, so no task.updated broadcast. */
  private recordEvent(runId: string, type: string, payload: unknown): void {
    const seq = (this.store!.db.prepare("SELECT COALESCE(MAX(seq),0)+1 seq FROM events WHERE task_handle=?").get(runId) as { seq: number }).seq;
    this.store!.db.prepare("INSERT INTO events (task_handle,seq,type,payload_json,at) VALUES (?,?,?,?,?)").run(runId, seq, type, JSON.stringify(payload), new Date().toISOString());
  }

  getRunSpecs(distributionRunId: string): Array<{ platform: ChannelPlatform; spec: DistributionAssetSpec; media_sha256: string }> {
    if (!this.store) return structuredClone(this.inMemorySpecs.get(distributionRunId) ?? []);
    const rows = this.store.db.prepare("SELECT platform,spec_json,media_sha256 FROM distribution_run_specs WHERE distribution_run_id=? ORDER BY platform")
      .all(distributionRunId) as Array<{ platform: ChannelPlatform; spec_json: string; media_sha256: string }>;
    return rows.map((row) => ({ platform: row.platform, spec: JSON.parse(row.spec_json) as DistributionAssetSpec, media_sha256: row.media_sha256 }));
  }

  /**
   * Get a distribution run by its ID.
   */
  getDistributionRun(distributionRunId: string): DistributionRun | undefined {
    // Check store
    if (this.store) {
      const row = this.store.getDistributionRun(distributionRunId);
      if (row) {
        const run = this.rowToRun(row);
        this.inMemoryRuns.set(run.distribution_run_id, run);
        return structuredClone(run);
      }
    }

    return structuredClone(this.inMemoryRuns.get(distributionRunId));
  }

  /**
   * List distribution runs, optionally filtered by delivery_id.
   */
  listDistributionRuns(deliveryId?: string): DistributionRun[] {
    if (this.store) {
      const rows = this.store.listDistributionRuns(deliveryId);
      return rows.map((r) => this.rowToRun(r));
    }
    const all = structuredClone(Array.from(this.inMemoryRuns.values()));
    if (deliveryId) {
      return all.filter((r) => r.delivery_id === deliveryId);
    }
    return all;
  }

  private saveRun(run: DistributionRun): void {
    if (this.store) {
      const row: DistributionRunRow = {
        distribution_run_id: run.distribution_run_id,
        delivery_id: run.delivery_id,
        platforms_json: JSON.stringify(run.platforms),
        status: run.status,
        receipts_json: JSON.stringify(run.receipts),
        created_at: run.created_at,
        finished_at: run.finished_at ?? null,
      };
      this.store.insertDistributionRun(row);
    }
  }

  private rowToRun(row: DistributionRunRow): DistributionRun {
    return {
      distribution_run_id: row.distribution_run_id,
      delivery_id: row.delivery_id,
      platforms: JSON.parse(row.platforms_json),
      status: row.status as DistributionRun["status"],
      receipts: JSON.parse(row.receipts_json),
      created_at: row.created_at,
      finished_at: row.finished_at ?? undefined,
    };
  }
}
