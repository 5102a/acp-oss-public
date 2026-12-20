import { createHash, randomUUID } from "node:crypto";
import { PlatformError } from "@acp/contract";
import {
  AUTOPILOT_ERROR_CODES, AUTOPILOT_FINAL_JOB_STATES, AUTOPILOT_FINAL_PRODUCTION_STATES, AutopilotBrief, AutopilotCaps, AutopilotEstimate, MvPreparation,
  type AutopilotEvent, type AutopilotEventPage, type AutopilotJobOutcome, type AutopilotJobState, type AutopilotProductionState,
} from "@acp/contract/autopilot";
import type { Store } from "../../db.ts";
import { snapshotHash } from "../../execution/json-snapshot.ts";
import type { MvPreparationDecision } from "@acp/contract/autopilot";
import { MV_JOB } from "./mv/jobs.ts";
import type {
  AutopilotExternalRef, AutopilotGrantRow, AutopilotJobRow, AutopilotProductionRow, AutopilotSpendCounts, AutopilotSpendKind, AutopilotStateDetail, AutopilotStore,
  JobIntent, JobIntentPayload, JobPatch, NewGrant, NewProduction, ProductionPatch,
} from "./types.ts";

/**
 * The autopilot tables (migration 0091) behind the `AutopilotStore` interface. Every write is one transaction. The tables are append only and the triggers guard final rows; this class
 * adds what a trigger cannot say well: the optimistic lock of `updateProduction`, the idempotent create, and clear PlatformErrors for the cases a caller can meet.
 */
const LABEL_KEY = "_label";
const nowIso = (): string => new Date().toISOString();
const sha = (text: string): string => createHash("sha256").update(text).digest("hex");
const json = (value: unknown): string => JSON.stringify(value);
const parse = <T>(text: string | null | undefined): T | null => (text === null || text === undefined ? null : JSON.parse(text) as T);
type Raw = Record<string, unknown>;

function conflict(code: string, message: string, fix: string, status = 409): never { throw new PlatformError(code, message, fix, status); }

function productionRow(raw: Raw): AutopilotProductionRow {
  return {
    production_id: String(raw.production_id), kind: raw.kind as AutopilotProductionRow["kind"], title: String(raw.title), state: raw.state as AutopilotProductionState,
    state_detail: parse<AutopilotStateDetail>(String(raw.state_detail_json)) ?? {}, brief: AutopilotBrief.parse(JSON.parse(String(raw.brief_json))), brief_sha256: String(raw.brief_sha256),
    idempotency_key: String(raw.idempotency_key), request_sha256: String(raw.request_sha256), created_via: raw.created_via as "page" | "agent",
    project_id: (raw.project_id as string | null) ?? null, sop_run_id: (raw.sop_run_id as string | null) ?? null, song_id: (raw.song_id as string | null) ?? null,
    aspect: (raw.aspect as "9:16" | "16:9" | null) ?? null, version_id: (raw.version_id as string | null) ?? null, run_root: (raw.run_root as string | null) ?? null,
    round: Number(raw.round), revision: Number(raw.revision), end_reason: (raw.end_reason as AutopilotProductionRow["end_reason"]) ?? null,
    end_user_words: (raw.end_user_words as string | null) ?? null, created_at: String(raw.created_at), updated_at: String(raw.updated_at), finished_at: (raw.finished_at as string | null) ?? null,
  };
}

function jobRow(raw: Raw): AutopilotJobRow {
  const stored = JSON.parse(String(raw.intent_json)) as JobIntentPayload;
  const { [LABEL_KEY]: label, ...intent } = stored;
  return {
    job_id: String(raw.job_id), production_id: String(raw.production_id), step: String(raw.step), job_key: String(raw.job_key), label: typeof label === "string" ? label : String(raw.job_key),
    round: Number(raw.round), attempt: Number(raw.attempt), max_attempts: Number(raw.max_attempts), capability: raw.capability as AutopilotJobRow["capability"],
    owner: raw.owner as AutopilotJobRow["owner"], state: raw.state as AutopilotJobState, idempotency_key: String(raw.idempotency_key), intent, intent_sha256: String(raw.intent_sha256),
    external_ref: parse<AutopilotExternalRef>(raw.external_ref_json as string | null), result: raw.result_json === null || raw.result_json === undefined ? null : JSON.parse(String(raw.result_json)),
    outcome: parse<AutopilotJobOutcome>(raw.outcome_json as string | null), transport_retries: Number(raw.transport_retries), not_before_ms: raw.not_before_ms === null ? null : Number(raw.not_before_ms),
    heartbeat_at: (raw.heartbeat_at as string | null) ?? null, coins_estimate: raw.coins_estimate === null ? null : Number(raw.coins_estimate),
    coins_actual: raw.coins_actual === null ? null : Number(raw.coins_actual), created_at: String(raw.created_at), updated_at: String(raw.updated_at), finished_at: (raw.finished_at as string | null) ?? null,
  };
}

function grantRow(raw: Raw): AutopilotGrantRow {
  return {
    grant_id: String(raw.grant_id), production_id: String(raw.production_id), kind: raw.kind as AutopilotGrantRow["kind"], root_grant_id: String(raw.root_grant_id),
    estimate: AutopilotEstimate.parse(JSON.parse(String(raw.estimate_json))), estimate_digest: String(raw.estimate_digest), rate_card_sha256: String(raw.rate_card_sha256),
    caps: AutopilotCaps.parse(JSON.parse(String(raw.caps_json))), actor: "user-web-autopilot", human_auth: JSON.parse(String(raw.human_auth_json)) as Record<string, unknown>, created_at: String(raw.created_at),
  };
}

/** The part of the waiting card that readers watch: a change of it moves the revision, so a stale click on an old card is refused. */
const waitingKey = (detail: AutopilotStateDetail): string => {
  const waiting = detail.waiting;
  return waiting ? json({ kind: waiting.kind, label: waiting.label, href: waiting.href, command: waiting.command }) : "";
};

/** A refund is a second row in the append-only spend table: `refund:<spend_key>`. No spend key starts with it. */
const REFUND_PREFIX = "refund:";

export class SqliteAutopilotStore implements AutopilotStore {
  constructor(private readonly store: Store) {}
  private get db() { return this.store.db; }
  private tx<T>(work: () => T): T { return this.store.transaction(work); }
  private get(id: string): AutopilotProductionRow | null {
    const raw = this.db.prepare("SELECT * FROM autopilot_productions WHERE production_id=?").get(id) as Raw | undefined;
    return raw ? productionRow(raw) : null;
  }

  createProduction(input: NewProduction): { production: AutopilotProductionRow; reused: boolean } {
    return this.tx(() => {
      const existing = this.db.prepare("SELECT * FROM autopilot_productions WHERE idempotency_key=?").get(input.idempotency_key) as Raw | undefined;
      if (existing) {
        if (String(existing.request_sha256) !== input.request_sha256)
          conflict(AUTOPILOT_ERROR_CODES.IDEMPOTENCY_CONFLICT, "这个幂等键已经用在另一份请求上", "同一份请求才能重复提交；要建新的制作，换一个幂等键。");
        return { production: productionRow(existing), reused: true };
      }
      const at = nowIso();
      try {
        this.db.prepare(`INSERT INTO autopilot_productions (production_id,kind,title,state,state_detail_json,brief_json,brief_sha256,idempotency_key,request_sha256,created_via,song_id,aspect,run_root,round,revision,created_at,updated_at)
          VALUES (?,?,?,'draft','{}',?,?,?,?,?,?,?,?,1,1,?,?)`).run(input.production_id, input.kind, input.title, json(input.brief), input.brief_sha256, input.idempotency_key, input.request_sha256,
          input.created_via, input.song_id, input.aspect, input.run_root, at, at);
      } catch (error) {
        if (input.kind === "mv" && /UNIQUE constraint failed: autopilot_productions\.song_id, autopilot_productions\.aspect/.test(String((error as Error).message))) {
          const open = this.db.prepare("SELECT production_id FROM autopilot_productions WHERE kind='mv' AND song_id=? AND aspect=? AND state NOT IN ('completed','failed')").get(input.song_id, input.aspect) as { production_id: string } | undefined;
          conflict(AUTOPILOT_ERROR_CODES.MV_RUN_EXISTS, "这首歌这个画幅已经有一个没结束的 MV 制作", `去原制作继续：acp autopilot get ${open?.production_id ?? "<id>"}；不要另建。`);
        }
        throw error;
      }
      if (input.brief.kind === "mv" && input.brief.flow_version === "script_first") {
        if (!input.song_id || !input.version_id) conflict("VALIDATION_FAILED", "新 MV 缺少歌曲定稿版本", "重新选择已定稿的歌曲。", 422);
        this.db.prepare("INSERT INTO mv_preparations (production_id,song_id,version_id) VALUES (?,?,?)").run(input.production_id, input.song_id, input.version_id);
      }
      this.appendEvent(input.production_id, "production.created", { kind: input.kind, created_via: input.created_via, title: input.title });
      return { production: this.get(input.production_id)!, reused: false };
    });
  }

  getProduction(productionId: string): AutopilotProductionRow | null { return this.get(productionId); }
  mvPreparation(productionId: string): MvPreparation | null {
    const row = this.db.prepare("SELECT * FROM mv_preparations WHERE production_id=?").get(productionId) as Raw | undefined;
    if (!row) return null;
    const assets = this.db.prepare("SELECT asset_id,kind,description,outline_description,generation,current_version_id FROM mv_preparation_assets WHERE production_id=? AND active=1 ORDER BY rowid").all(productionId).map(asset => ({ asset_id: String(asset.asset_id), kind: String(asset.kind), description: String(asset.description), outline_description: asset.outline_description === null ? null : String(asset.outline_description), generation: Number(asset.generation), current_version_id: asset.current_version_id === null ? null : String(asset.current_version_id),
      versions: this.db.prepare("SELECT asset_version_id,description,material_id,sha256,source,source_id,created_at FROM mv_preparation_asset_versions WHERE asset_id=? ORDER BY rowid DESC").all(asset.asset_id as string) }));
    const selected = assets.map(asset => ({ asset, version: asset.versions.find(version => version.asset_version_id === asset.current_version_id) }));
    const assetsDigest = row.confirmed_at && assets.some(asset => asset.kind === "scene") && selected.every(item => item.version)
      ? snapshotHash({ production_id: productionId, song_id: row.song_id, version_id: row.version_id, scope_digest: row.scope_digest, outline_version_id: row.outline_version_id, outline_digest: row.outline_digest, assets_epoch: row.assets_epoch,
        assets: selected.map(({ asset, version }) => ({ asset_id: asset.asset_id, kind: asset.kind, description: asset.description, asset_version_id: version!.asset_version_id, material_id: version!.material_id, sha256: version!.sha256 })) }) : null;
    const assetsConfirmed = assetsDigest !== null && Boolean(this.db.prepare("SELECT 1 FROM mv_preparation_asset_confirmations WHERE production_id=? AND outline_digest=? AND assets_digest=?").get(productionId, row.outline_digest as string, assetsDigest));
    const brief = this.get(productionId)?.brief;
    const policy = brief?.kind === "mv" && brief.flow_version === "script_first" ? brief.preflight_policy : undefined;
    const outlineActor = parse(row.actor_json as string | null) as { preflight_review?: unknown } | null;
    const assetConfirmation = assetsDigest ? this.db.prepare("SELECT actor_json FROM mv_preparation_asset_confirmations WHERE production_id=? AND outline_digest=? AND assets_digest=? ORDER BY rowid DESC LIMIT 1").get(productionId, row.outline_digest as string, assetsDigest) : null;
    const assetActor = assetConfirmation ? parse(assetConfirmation.actor_json as string) as { preflight_review?: unknown } : null;
    return MvPreparation.parse({ ...(policy ? { preflight_policy: policy } : {}), ...(outlineActor?.preflight_review ? { outline_review: outlineActor.preflight_review } : {}), ...(assetActor?.preflight_review ? { assets_review: assetActor.preflight_review } : {}), song_id: row.song_id, version_id: row.version_id, scope: row.scope, scope_digest: row.scope_digest, source_digest: row.source_digest,
      outline: parse(row.outline_json as string | null), outline_digest: row.outline_digest, confirmed: row.confirmed_at !== null, outline_version_id: row.outline_version_id, outline_floor_round: row.outline_floor_round, outline_floor_attempt: row.outline_floor_attempt,
      outline_versions: this.db.prepare("SELECT outline_version_id,source_digest,outline_digest,outline_json,confirmed_at FROM mv_outline_versions WHERE production_id=? ORDER BY rowid DESC LIMIT 200").all(productionId).map(item => ({ outline_version_id: item.outline_version_id, source_digest: item.source_digest, outline_digest: item.outline_digest, outline: parse(item.outline_json as string), confirmed_at: item.confirmed_at })),
      assets, assets_digest: assetsDigest, assets_confirmed: assetsConfirmed });
  }
  setMvScope(productionId: string, scope: "excerpt" | "full", digest: string, actor: Record<string, unknown>): void {
    this.db.prepare("UPDATE mv_preparations SET scope=?,scope_digest=?,scope_actor_json=?,scope_confirmed_at=? WHERE production_id=? AND scope IS NULL").run(scope, digest, json(actor), nowIso(), productionId);
  }
  confirmMvOutline(productionId: string, sourceDigest: string, outline: MvPreparation["outline"], outlineDigest: string, actor: Record<string, unknown>): void {
    const time = nowIso(), version = `outline_v_${randomUUID()}`;
    this.db.prepare("INSERT INTO mv_outline_versions(outline_version_id,production_id,source_digest,outline_json,outline_digest,actor_json,confirmed_at) VALUES (?,?,?,?,?,?,?)")
      .run(version, productionId, sourceDigest, json(outline), outlineDigest, json(actor), time);
    this.db.prepare("UPDATE mv_preparations SET source_digest=?,outline_json=?,outline_digest=?,actor_json=?,confirmed_at=?,outline_version_id=? WHERE production_id=?")
      .run(sourceDigest, json(outline), outlineDigest, json(actor), time, version, productionId);
  }
  regenerateMvOutline(productionId: string, round: number, attempt: number): void {
    this.db.prepare("UPDATE mv_preparations SET source_digest=NULL,outline_json=NULL,outline_digest=NULL,actor_json=NULL,confirmed_at=NULL,outline_version_id=NULL,outline_floor_round=?,outline_floor_attempt=? WHERE production_id=?")
      .run(round, attempt, productionId);
  }
  syncMvAssets(productionId: string, outline: NonNullable<MvPreparation["outline"]>, previous?: MvPreparation["outline"]): void {
    const existing = this.db.prepare("SELECT asset_id,kind,outline_description FROM mv_preparation_assets WHERE production_id=? AND active=1 AND from_outline=1 ORDER BY rowid").all(productionId);
    const remaining = [...existing];
    // `was`: the text the same person or scene (`P1`, `C2`) had in the previous confirmed structured outline (the texts follow the structure's order).
    const added: Array<{ kind: "person" | "scene"; description: string; was?: string }> = [];
    const idsOf = (items: ReadonlyArray<{ id: string }> | undefined): string[] => (items ?? []).map(item => item.id);
    for (const [kind, descriptions, ids, before, beforeIds] of [["person", outline.characters, idsOf(outline.structure?.characters), previous?.characters ?? [], idsOf(previous?.structure?.characters)],
      ["scene", outline.scenes, idsOf(outline.structure?.scenes), previous?.scenes ?? [], idsOf(previous?.structure?.scenes)]] as const) descriptions.forEach((description, index) => {
      const at = remaining.findIndex(asset => asset.kind === kind && asset.outline_description === description);
      if (at >= 0) { remaining.splice(at, 1); return; }
      const from = ids[index] === undefined ? -1 : beforeIds.indexOf(ids[index]!);
      added.push({ kind, description, ...(from >= 0 && before[from] !== undefined ? { was: before[from] } : {}) });
    });
    // A person or scene described anew keeps its asset (shot assignments and history), but never reuses its old picture.
    const describe = (asset: (typeof remaining)[number], description: string): void => {
      this.db.prepare("UPDATE mv_preparation_assets SET description=?,outline_description=?,current_version_id=NULL WHERE asset_id=? AND production_id=?").run(description, description, asset.asset_id as string, productionId);
      remaining.splice(remaining.indexOf(asset), 1);
    };
    // A structured outline: each entry whose text changed takes over the asset made from its old text, however many entries changed together (an asset some other entry's text already
    // matched stays with that entry).
    for (const entry of [...added]) {
      const asset = entry.was === undefined ? undefined : remaining.find(item => item.kind === entry.kind && item.outline_description === entry.was);
      if (asset) { describe(asset, entry.description); added.splice(added.indexOf(entry), 1); }
    }
    for (const { kind, description } of added) {
      const replaced = remaining.filter(asset => asset.kind === kind);
      // Otherwise a single changed text of a kind takes over the one asset left of that kind.
      if (replaced.length === 1 && added.filter(asset => asset.kind === kind).length === 1) describe(replaced[0]!, description);
      else this.db.prepare("INSERT INTO mv_preparation_assets(asset_id,production_id,kind,description,from_outline,outline_description) VALUES(?,?,?,?,1,?)").run(`mva_${randomUUID()}`, productionId, kind, description, description);
    }
    for (const asset of remaining) this.db.prepare("UPDATE mv_preparation_assets SET active=0 WHERE asset_id=? AND production_id=?").run(asset.asset_id as string, productionId);
  }
  changeMvAsset(productionId: string, input: Extract<MvPreparationDecision, { kind: "asset_add" | "asset_change" | "asset_remove" | "asset_generate" | "asset_select" | "asset_select_version" }>): void {
    this.db.prepare("UPDATE mv_preparations SET assets_epoch=assets_epoch+1 WHERE production_id=?").run(productionId);
    if (input.kind === "asset_add") { this.db.prepare("INSERT INTO mv_preparation_assets(asset_id,production_id,kind,description,from_outline) VALUES(?,?,?,?,0)").run(`mva_${randomUUID()}`, productionId, input.asset_kind, input.description); return; }
    if (input.kind === "asset_change") this.db.prepare("UPDATE mv_preparation_assets SET description=?,current_version_id=NULL WHERE asset_id=? AND production_id=? AND active=1").run(input.description, input.asset_id, productionId);
    else if (input.kind === "asset_remove") this.db.prepare("UPDATE mv_preparation_assets SET active=0 WHERE asset_id=? AND production_id=? AND active=1").run(input.asset_id, productionId);
    else if (input.kind === "asset_generate") this.db.prepare("UPDATE mv_preparation_assets SET generation=generation+1,current_version_id=NULL WHERE asset_id=? AND production_id=? AND active=1").run(input.asset_id, productionId);
    else if (input.kind === "asset_select_version") this.db.prepare("UPDATE mv_preparation_assets SET current_version_id=? WHERE asset_id=? AND production_id=? AND active=1").run(input.asset_version_id, input.asset_id, productionId);
    else {
      const version = `mvav_${randomUUID()}`;
      this.db.prepare("INSERT INTO mv_preparation_asset_versions(asset_version_id,asset_id,description,material_id,sha256,source,source_id,created_at) SELECT ?,asset_id,description,?,?,?,?,? FROM mv_preparation_assets WHERE production_id=? AND asset_id=? AND active=1")
        .run(version, input.material_id, input.sha256, input.source, input.source_id, nowIso(), productionId, input.asset_id);
      this.db.prepare("UPDATE mv_preparation_assets SET current_version_id=? WHERE asset_id=? AND production_id=? AND active=1").run(version, input.asset_id, productionId);
      if (input.source === "generated") this.db.prepare("UPDATE generated_output_retention SET preserved_at=COALESCE(preserved_at,?) WHERE material_id=? AND expired_at IS NULL").run(nowIso(), input.material_id);
    }
  }
  confirmMvAssets(productionId: string, outlineDigest: string, assetsDigest: string, actor: Record<string, unknown>): void {
    this.db.prepare("INSERT INTO mv_preparation_asset_confirmations SELECT ?,production_id,outline_version_id,?,?,?,? FROM mv_preparations WHERE production_id=? AND outline_version_id IS NOT NULL")
      .run(`mvac_${randomUUID()}`, outlineDigest, assetsDigest, json(actor), nowIso(), productionId);
  }
  findProductionByKey(idempotencyKey: string): AutopilotProductionRow | null {
    const raw = this.db.prepare("SELECT * FROM autopilot_productions WHERE idempotency_key=?").get(idempotencyKey) as Raw | undefined;
    return raw ? productionRow(raw) : null;
  }

  listProductions(query: { state?: AutopilotProductionState; kind?: AutopilotProductionRow["kind"]; limit?: number }): AutopilotProductionRow[] {
    const where: string[] = [], args: Array<string | number> = [];
    if (query.state) { where.push("state=?"); args.push(query.state); }
    if (query.kind) { where.push("kind=?"); args.push(query.kind); }
    args.push(Math.min(Math.max(query.limit ?? 100, 1), 200));
    const rows = this.db.prepare(`SELECT * FROM autopilot_productions ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY updated_at DESC, rowid DESC LIMIT ?`).all(...args) as Raw[];
    return rows.map(productionRow);
  }

  unfinishedProductions(): AutopilotProductionRow[] {
    return (this.db.prepare("SELECT * FROM autopilot_productions WHERE state NOT IN ('completed','failed') ORDER BY created_at, rowid").all() as Raw[]).map(productionRow);
  }

  productionOfProject(projectId: string): AutopilotProductionRow | null {
    const raw = this.db.prepare("SELECT * FROM autopilot_productions WHERE project_id=? AND state NOT IN ('completed','failed') ORDER BY created_at, rowid LIMIT 1").get(projectId) as Raw | undefined;
    return raw ? productionRow(raw) : null;
  }
  transaction<T>(work: () => T): T { return this.tx(work); }

  updateProduction(productionId: string, expectedRevision: number | null, patch: ProductionPatch): AutopilotProductionRow {
    return this.tx(() => {
      const current = this.get(productionId);
      if (!current) conflict(AUTOPILOT_ERROR_CODES.NOT_FOUND, `制作 ${productionId} 不存在`, "acp autopilot list 查真实 id。", 404);
      if (AUTOPILOT_FINAL_PRODUCTION_STATES.includes(current!.state))
        conflict(AUTOPILOT_ERROR_CODES.PRODUCTION_FINAL, `制作 ${productionId} 已经结束（${current!.state}），不再改变`, "要重做就新建一个制作。");
      if (expectedRevision !== null && expectedRevision !== current!.revision)
        conflict(AUTOPILOT_ERROR_CODES.REVISION_CONFLICT, `页面上的内容已过时（页面是第 ${expectedRevision} 版，现在是第 ${current!.revision} 版）`, "刷新后按最新内容再操作。");
      const next = { ...current!, ...Object.fromEntries(Object.entries(patch).filter(([key, value]) => key !== "bump" && value !== undefined)) } as AutopilotProductionRow;
      const at = nowIso();
      const finalNow = AUTOPILOT_FINAL_PRODUCTION_STATES.includes(next.state);
      const bump = patch.bump === true || next.state !== current!.state || next.round !== current!.round || waitingKey(next.state_detail) !== waitingKey(current!.state_detail);
      this.db.prepare(`UPDATE autopilot_productions SET state=?,state_detail_json=?,project_id=?,sop_run_id=?,version_id=?,run_root=?,round=?,end_reason=?,end_user_words=?,revision=?,updated_at=?,finished_at=? WHERE production_id=?`)
        .run(next.state, json(next.state_detail), next.project_id, next.sop_run_id, next.version_id, next.run_root, next.round, next.end_reason, next.end_user_words,
          current!.revision + (bump ? 1 : 0), at, finalNow ? (current!.finished_at ?? at) : null, productionId);
      if (next.state !== current!.state) this.appendEvent(productionId, "production.state", { from: current!.state, to: next.state, ...(next.state_detail.reason ? { reason: next.state_detail.reason } : {}), ...(next.end_reason ? { end_reason: next.end_reason } : {}) });
      return this.get(productionId)!;
    });
  }

  insertJob(production: AutopilotProductionRow, intent: JobIntent, round: number, attempt: number): AutopilotJobRow {
    return this.tx(() => {
      // A tick that planned before the user's 「结束」 landed must not add work to the ended production (review2 finding 8): the check is in the same transaction as the insert.
      const current = this.get(production.production_id);
      if (current && AUTOPILOT_FINAL_PRODUCTION_STATES.includes(current.state))
        conflict(AUTOPILOT_ERROR_CODES.PRODUCTION_FINAL, `制作 ${production.production_id} 已经结束（${current.state}），不再排新作业`, "要重做就新建一个制作。");
      const id = `apjob_${randomUUID()}`, at = nowIso();
      const key = `ap:${production.production_id}:${intent.job_key}:r${round}:a${attempt}`;
      const stored = json({ ...intent.payload, [LABEL_KEY]: intent.label });
      this.db.prepare(`INSERT INTO autopilot_jobs (job_id,production_id,step,job_key,round,attempt,max_attempts,capability,owner,state,idempotency_key,intent_json,intent_sha256,coins_estimate,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,'queued',?,?,?,?,?,?)`).run(id, production.production_id, intent.step, intent.job_key, round, attempt, Math.min(3, Math.max(1, intent.max_attempts)), intent.capability, intent.owner,
        key, stored, sha(stored), intent.coins_estimate ?? null, at, at);
      this.appendEvent(production.production_id, "job.queued", { job_key: intent.job_key, step: intent.step, round, attempt, capability: intent.capability });
      return jobRow(this.db.prepare("SELECT * FROM autopilot_jobs WHERE job_id=?").get(id) as Raw);
    });
  }

  updateJob(jobId: string, patch: JobPatch): AutopilotJobRow {
    return this.tx(() => {
      const raw = this.db.prepare("SELECT * FROM autopilot_jobs WHERE job_id=?").get(jobId) as Raw | undefined;
      if (!raw) conflict("AUTOPILOT_JOB_NOT_FOUND", `作业 ${jobId} 不存在`, "核对作业 id。", 404);
      const current = jobRow(raw!);
      if (AUTOPILOT_FINAL_JOB_STATES.includes(current.state)) conflict("AUTOPILOT_JOB_FINAL", `作业 ${current.job_key} 已经结束（${current.state}），不再改变`, "要再做一次由规划器开新的尝试。");
      const has = (key: keyof JobPatch) => Object.prototype.hasOwnProperty.call(patch, key) && patch[key] !== undefined;
      const state = patch.state ?? current.state, at = nowIso();
      const finished = AUTOPILOT_FINAL_JOB_STATES.includes(state);
      const kept = (key: string): string | null => (raw![key] as string | null | undefined) ?? null;
      this.db.prepare(`UPDATE autopilot_jobs SET state=?,external_ref_json=?,result_json=?,outcome_json=?,transport_retries=?,not_before_ms=?,heartbeat_at=?,coins_actual=?,updated_at=?,finished_at=? WHERE job_id=?`)
        .run(state, has("external_ref") ? (patch.external_ref === null ? null : json(patch.external_ref)) : kept("external_ref_json"),
          has("result") ? json(patch.result) : kept("result_json"), has("outcome") ? (patch.outcome === null ? null : json(patch.outcome)) : kept("outcome_json"),
          patch.transport_retries ?? current.transport_retries, has("not_before_ms") ? patch.not_before_ms ?? null : current.not_before_ms,
          has("heartbeat_at") ? patch.heartbeat_at ?? null : current.heartbeat_at, has("coins_actual") ? patch.coins_actual ?? null : current.coins_actual, at, finished ? (current.finished_at ?? at) : null, jobId);
      return jobRow(this.db.prepare("SELECT * FROM autopilot_jobs WHERE job_id=?").get(jobId) as Raw);
    });
  }

  getJob(jobId: string): AutopilotJobRow | null {
    const raw = this.db.prepare("SELECT * FROM autopilot_jobs WHERE job_id=?").get(jobId) as Raw | undefined;
    return raw ? jobRow(raw) : null;
  }
  jobs(productionId: string): AutopilotJobRow[] {
    return (this.db.prepare("SELECT * FROM autopilot_jobs WHERE production_id=? ORDER BY rowid").all(productionId) as Raw[]).map(jobRow);
  }
  passedWindowJob(productionId: string): boolean {
    const row = this.db.prepare(`SELECT MAX(job_key=? AND state IN ('passed','passed_with_issues')) AS passed,
      MIN(typeof(intent_json)='text' AND json_valid(intent_json) AND instr(intent_json,char(0))=0 AND trim(intent_json, char(9)||char(10)||char(13)||' ')<>'null'
        AND (external_ref_json IS NULL OR (typeof(external_ref_json)='text' AND json_valid(external_ref_json) AND instr(external_ref_json,char(0))=0))
        AND (result_json IS NULL OR (typeof(result_json)='text' AND json_valid(result_json) AND instr(result_json,char(0))=0))
        AND (outcome_json IS NULL OR (typeof(outcome_json)='text' AND json_valid(outcome_json) AND instr(outcome_json,char(0))=0))) AS readable
      FROM autopilot_jobs WHERE production_id=?`).get(MV_JOB.window, productionId)!;
    // Retain the original decoding errors for abnormal historical payloads.
    if (row.readable === 0) return this.jobs(productionId).some(job => job.job_key === MV_JOB.window && (job.state === "passed" || job.state === "passed_with_issues"));
    return row.passed === 1;
  }
  openJobs(productionId: string): AutopilotJobRow[] {
    return (this.db.prepare("SELECT * FROM autopilot_jobs WHERE production_id=? AND state IN ('queued','running','unknown') ORDER BY rowid").all(productionId) as Raw[]).map(jobRow);
  }

  insertGrant(grant: NewGrant): { grant: AutopilotGrantRow; reused: boolean } {
    return this.tx(() => {
      const existing = this.db.prepare("SELECT * FROM autopilot_grants WHERE production_id=? AND kind=? AND estimate_digest=?").get(grant.production_id, grant.kind, grant.estimate.digest) as Raw | undefined;
      if (existing) return { grant: grantRow(existing), reused: true };
      const id = `apgrant_${randomUUID()}`, at = nowIso();
      let root = id;
      if (grant.kind !== "start") {
        const start = this.rootGrant(grant.production_id);
        if (!start) conflict("AUTOPILOT_NO_START_GRANT", "这个制作还没有开工确认", "先由用户在页面确认费用并开工。");
        root = grant.root_grant_id ?? start!.grant_id;
        if (root !== start!.grant_id) conflict("AUTOPILOT_GRANT_ROOT_MISMATCH", "追加确认必须指向这个制作的开工确认", "用 acp autopilot get 看当前确认。");
      }
      this.db.prepare(`INSERT INTO autopilot_grants (grant_id,production_id,kind,root_grant_id,estimate_json,estimate_digest,rate_card_sha256,caps_json,actor,human_auth_json,created_at)
        VALUES (?,?,?,?,?,?,?,?,'user-web-autopilot',?,?)`).run(id, grant.production_id, grant.kind, root, json(grant.estimate), grant.estimate.digest, grant.estimate.rate_card_sha256, json(grant.caps), json(grant.human_auth), at);
      this.appendEvent(grant.production_id, "grant.recorded", { grant_id: id, kind: grant.kind, estimate_digest: grant.estimate.digest, caps: grant.caps });
      return { grant: grantRow(this.db.prepare("SELECT * FROM autopilot_grants WHERE grant_id=?").get(id) as Raw), reused: false };
    });
  }
  grants(productionId: string): AutopilotGrantRow[] {
    return (this.db.prepare("SELECT * FROM autopilot_grants WHERE production_id=? ORDER BY rowid").all(productionId) as Raw[]).map(grantRow);
  }
  rootGrant(productionId: string): AutopilotGrantRow | null {
    const raw = this.db.prepare("SELECT * FROM autopilot_grants WHERE production_id=? AND kind='start' ORDER BY rowid LIMIT 1").get(productionId) as Raw | undefined;
    return raw ? grantRow(raw) : null;
  }
  currentCaps(productionId: string): AutopilotCaps | null {
    const raw = this.db.prepare("SELECT caps_json FROM autopilot_grants WHERE production_id=? ORDER BY rowid DESC LIMIT 1").get(productionId) as { caps_json: string } | undefined;
    return raw ? AutopilotCaps.parse(JSON.parse(raw.caps_json)) : null;
  }

  recordSpend(productionId: string, kind: AutopilotSpendKind, spendKey: string, grantId: string): boolean {
    return Number(this.db.prepare("INSERT OR IGNORE INTO autopilot_spend (production_id,kind,spend_key,grant_id,created_at) VALUES (?,?,?,?,?)").run(productionId, kind, spendKey, grantId, nowIso()).changes) === 1;
  }
  /** Counted and not refunded. A refunded key stays in the table (it is append-only) together with its refund row. */
  hasSpend(productionId: string, kind: AutopilotSpendKind, spendKey: string): boolean {
    return Boolean(this.db.prepare("SELECT 1 FROM autopilot_spend s WHERE s.production_id=? AND s.kind=? AND s.spend_key=? AND NOT EXISTS (SELECT 1 FROM autopilot_spend r WHERE r.production_id=s.production_id AND r.kind=s.kind AND r.spend_key=?)")
      .get(productionId, kind, spendKey, REFUND_PREFIX + spendKey));
  }
  removeSpend(productionId: string, kind: AutopilotSpendKind, spendKey: string): boolean {
    if (spendKey.startsWith(REFUND_PREFIX)) return false;
    return this.tx(() => {
      const counted = this.db.prepare("SELECT grant_id FROM autopilot_spend WHERE production_id=? AND kind=? AND spend_key=?").get(productionId, kind, spendKey) as { grant_id: string } | undefined;
      if (!counted || !this.hasSpend(productionId, kind, spendKey)) return false;
      return Number(this.db.prepare("INSERT OR IGNORE INTO autopilot_spend (production_id,kind,spend_key,grant_id,created_at) VALUES (?,?,?,?,?)").run(productionId, kind, REFUND_PREFIX + spendKey, counted.grant_id, nowIso()).changes) === 1;
    });
  }
  spendCounts(productionId: string): AutopilotSpendCounts {
    const rows = this.db.prepare("SELECT s.kind AS kind,count(*) AS n FROM autopilot_spend s WHERE s.production_id=? AND substr(s.spend_key,1,?)<>? AND NOT EXISTS (SELECT 1 FROM autopilot_spend r WHERE r.production_id=s.production_id AND r.kind=s.kind AND r.spend_key=?||s.spend_key) GROUP BY s.kind")
      .all(productionId, REFUND_PREFIX.length, REFUND_PREFIX, REFUND_PREFIX) as Array<{ kind: string; n: number }>;
    const count = (kind: string) => Number(rows.find(row => row.kind === kind)?.n ?? 0);
    // Older direct workspace runs have provider evidence but no automatic-authorizer spend row.
    const historicalImages = Number(this.db.prepare(`SELECT count(DISTINCT j.job_id) n FROM graph_jobs j
      WHERE j.status='succeeded' AND (j.project_id=(SELECT project_id FROM autopilot_productions WHERE production_id=?)
        OR EXISTS(SELECT 1 FROM autopilot_jobs a WHERE a.production_id=? AND json_extract(a.external_ref_json,'$.image_work_project_id')=j.project_id))
      AND EXISTS(SELECT 1 FROM json_each(j.outputs_json) o JOIN materials_v2 m ON m.material_id=o.value WHERE m.mime_type LIKE 'image/%')
      AND EXISTS(SELECT 1 FROM json_each(j.run_ids_json) r JOIN graph_provider_tasks p ON p.node_run_id=r.value WHERE p.state='succeeded')
      AND NOT EXISTS(SELECT 1 FROM autopilot_spend s WHERE s.production_id=? AND s.kind='keyframe' AND s.spend_key='kf:'||j.project_id||':'||j.idempotency_key)
      AND NOT EXISTS(SELECT 1 FROM autopilot_jobs a WHERE a.production_id=? AND json_extract(a.external_ref_json,'$.graph_job_id')=j.job_id)`)
      .get(productionId, productionId, productionId, productionId)!.n);
    return { model_calls: count("model_call"), keyframes: count("keyframe") + historicalImages };
  }

  appendEvent(productionId: string, type: string, data: Record<string, unknown>): AutopilotEvent {
    const at = nowIso();
    const info = this.db.prepare("INSERT INTO autopilot_events (production_id,type,data_json,created_at) VALUES (?,?,?,?)").run(productionId, type, json(data), at);
    return { seq: Number(info.lastInsertRowid), production_id: productionId, type, data, created_at: at };
  }
  eventsAfter(productionId: string, after: number, limit: number): AutopilotEventPage {
    const rows = this.db.prepare("SELECT seq,production_id,type,data_json,created_at FROM autopilot_events WHERE production_id=? AND seq>? ORDER BY seq LIMIT ?").all(productionId, after, limit + 1) as Raw[];
    const page = rows.slice(0, limit).map(row => ({ seq: Number(row.seq), production_id: String(row.production_id), type: String(row.type), data: JSON.parse(String(row.data_json)) as Record<string, unknown>, created_at: String(row.created_at) }));
    return { production_id: productionId, events: page, next_after: page.length ? page[page.length - 1]!.seq : after, has_more: rows.length > limit };
  }
}
