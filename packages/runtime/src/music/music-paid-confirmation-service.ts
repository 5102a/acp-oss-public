import { randomUUID } from "node:crypto";
import {
  ConsumeMusicPaidConfirmationInput, CreateMusicPaidConfirmationInput, MUSIC_PAID_CONFIRMATION_DECIDER, MUSIC_PAID_RENDER_STANDING_AUTHORIZATION_REASON, MusicPaidConfirmation,
  MusicPaidConfirmationDecisionInput, MusicPaidConfirmationListQuery, PlatformError, WithdrawMusicPaidConfirmationInput, type MusicPaidConfirmationItem,
} from "@acp/contract";
import type { RuntimeService } from "../store.ts";
import { snapshotHash } from "../execution/json-snapshot.ts";
import { canonicalSongJson } from "./song-service.ts";

type Row = { confirmation_id: string; project_id: string; batch_id: string; items_json: string; estimate_json: string; request_digest: string;
  state: string; created_at: string; decided_at: string | null; consumed_at: string | null; decided_by_json: string | null;
  withdrawn_at: string | null; withdraw_reason: string | null };

/**
 * request_digest of a paid confirmation: sha256 of the canonical JSON snapshot of the
 * items exactly as the client sent them (snapshotHash: keys sorted, omitted optionals
 * dropped). The CLI computes the same value over the attempts it is about to submit.
 */
export function musicPaidConfirmationDigest(items: MusicPaidConfirmationItem[]): string { return snapshotHash(items); }

const invalid = (issues: Array<{ path: ReadonlyArray<PropertyKey>; message: string }>, fix: string): never => {
  throw new PlatformError("VALIDATION_FAILED", issues.map(issue => `${issue.path.join(".")}: ${issue.message}`).join("; "), fix, 400);
};
const conflict = (message: string, fix: string): never => { throw new PlatformError("GRAPH_CONFLICT", message, fix, 409); };
const STATE_TEXT: Record<string, string> = { pending: "待继续执行", approved: "已确认", declined: "已暂不提交", consumed: "已提交", superseded: "已被新清单替代", withdrawn: "已按常设授权撤下确认" };
/** Fixed server-side; request bodies cannot carry it. */
const DECIDED_BY_JSON = canonicalSongJson(MUSIC_PAID_CONFIRMATION_DECIDER);

/**
 * Paid render confirmations for the song pipeline page (spec §1.2, §2.1–§2.2).
 * Legal transitions: pending → approved | declined | superseded | withdrawn, approved → consumed.
 * The same rule is enforced again by the migration-0043/0044 trigger.
 */
export class MusicPaidConfirmationService {
  constructor(private readonly runtime: RuntimeService, private readonly options: { policy?: "automatic" | "manual" } = {}) {}

  private get db() { return this.runtime.getStore().db; }
  private ready(): void {
    if (!this.runtime.getStore().hasTable('music_paid_confirmations'))
      throw new PlatformError("ADAPTER_UNAVAILABLE", "付费确认持久层未迁移", "应用版本化迁移 0043 后使用付费确认接口。", 503);
  }
  private assertActive(projectId: string): void {
    if (this.runtime.getProject(projectId).status !== "active")
      throw new PlatformError("TASK_NOT_RUNNABLE", "付费确认所属项目不是活动状态", "恢复项目后再操作。", 409);
  }
  private row(confirmationId: string): Row {
    this.ready();
    const row = this.db.prepare("SELECT * FROM music_paid_confirmations WHERE confirmation_id=?").get(confirmationId) as Row | undefined;
    if (!row) throw new PlatformError("TASK_NOT_FOUND", "付费确认不存在", "使用创建付费确认返回的 confirmation_id。", 404);
    return row;
  }
  private record(row: Row): MusicPaidConfirmation {
    let parsed: MusicPaidConfirmation;
    try {
      parsed = MusicPaidConfirmation.parse({ confirmation_id: row.confirmation_id, project_id: row.project_id, batch_id: row.batch_id,
        items: JSON.parse(row.items_json), estimate: JSON.parse(row.estimate_json), request_digest: row.request_digest, state: row.state,
        created_at: row.created_at, decided_at: row.decided_at, consumed_at: row.consumed_at, withdrawn_at: row.withdrawn_at, withdraw_reason: row.withdraw_reason,
        decided_by: row.decided_by_json === null ? null : JSON.parse(row.decided_by_json) });
    } catch { return conflict("付费确认记录已损坏", "付费确认只按规定转移状态；从备份恢复表行。"); }
    if (musicPaidConfirmationDigest(parsed.items) !== parsed.request_digest) conflict("付费确认清单与 request_digest 不一致", "付费确认清单不可改写；从备份恢复表行。");
    return parsed;
  }

  create(raw: unknown): MusicPaidConfirmation {
    this.ready();
    const parsed = CreateMusicPaidConfirmationInput.safeParse(raw);
    if (!parsed.success) invalid(parsed.error.issues, "请求体只允许 project_id、batch_id、items、estimate。");
    const input = parsed.data!;
    this.assertActive(input.project_id);
    for (const item of input.items) {
      if (!item.song_id) continue;
      const song = this.db.prepare("SELECT project_id FROM songs WHERE song_id=?").get(item.song_id) as { project_id: string } | undefined;
      if (!song) throw new PlatformError("TASK_NOT_FOUND", `付费确认条目 ${item.item_key} 的歌曲不存在`, "使用实际 song_id，或新歌省略 song_id。", 404);
      if (song.project_id !== input.project_id) throw new PlatformError("GRAPH_INVALID", `付费确认条目 ${item.item_key} 的歌曲属于其他项目`, "付费确认只能包含本项目的歌曲。", 422);
    }
    const digest = musicPaidConfirmationDigest(input.items);
    return this.runtime.getStore().transaction(() => {
      this.assertActive(input.project_id);
      if (this.options.policy !== "manual") {
        // Reuse the latest identity even if the local CLI journal lost its pointer.
        // A changed estimate must never erase a refusal, consumption or other outcome.
        // The CLI decides how to continue each existing state; create never revives it.
        const existing = this.db.prepare(`SELECT * FROM music_paid_confirmations WHERE project_id=? AND batch_id=? AND request_digest=?
          ORDER BY created_at DESC,rowid DESC LIMIT 1`).get(input.project_id, input.batch_id, digest) as Row | undefined;
        if (existing) return this.record(existing);
        // No prior identity: record standing automation without a page decision.
        const now = new Date().toISOString(), confirmationId = `musicpay_${randomUUID()}`;
        this.db.prepare(`INSERT INTO music_paid_confirmations (confirmation_id,project_id,batch_id,items_json,estimate_json,request_digest,state,created_at,
          decided_at,consumed_at,decided_by_json,withdrawn_at,withdraw_reason) VALUES (?,?,?,?,?,?,'withdrawn',?,NULL,NULL,NULL,?,?)`)
          .run(confirmationId, input.project_id, input.batch_id, JSON.stringify(input.items), JSON.stringify(input.estimate), digest, now, now,
            MUSIC_PAID_RENDER_STANDING_AUTHORIZATION_REASON);
        return this.record(this.row(confirmationId));
      }
      const now = new Date().toISOString(), confirmationId = `musicpay_${randomUUID()}`;
      // An open confirmation of the same batch is replaced, never left beside the new list.
      this.db.prepare("UPDATE music_paid_confirmations SET state='superseded' WHERE project_id=? AND batch_id=? AND state='pending'").run(input.project_id, input.batch_id);
      this.db.prepare(`INSERT INTO music_paid_confirmations (confirmation_id,project_id,batch_id,items_json,estimate_json,request_digest,state,created_at,
        decided_at,consumed_at,decided_by_json) VALUES (?,?,?,?,?,?,'pending',?,NULL,NULL,NULL)`)
        .run(confirmationId, input.project_id, input.batch_id, JSON.stringify(input.items), JSON.stringify(input.estimate), digest, now);
      return this.record(this.row(confirmationId));
    });
  }

  get(confirmationId: string): MusicPaidConfirmation { return this.record(this.row(confirmationId)); }

  /** Newest first. */
  list(rawQuery: unknown = {}): MusicPaidConfirmation[] {
    this.ready();
    const parsed = MusicPaidConfirmationListQuery.safeParse(rawQuery);
    if (!parsed.success) invalid(parsed.error.issues, "查询参数只允许 state、project_id、batch_id。");
    const query = parsed.data!, where: string[] = [], values: string[] = [];
    if (query.state) { where.push("state=?"); values.push(query.state); }
    if (query.project_id) { where.push("project_id=?"); values.push(query.project_id); }
    if (query.batch_id) { where.push("batch_id=?"); values.push(query.batch_id); }
    return (this.db.prepare(`SELECT * FROM music_paid_confirmations${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at DESC, rowid DESC`)
      .all(...values) as Row[]).map(row => this.record(row));
  }

  /** Page button only: approve or decline a pending confirmation. */
  decide(confirmationId: string, raw: unknown): MusicPaidConfirmation {
    const parsed = MusicPaidConfirmationDecisionInput.safeParse(raw);
    if (!parsed.success) invalid(parsed.error.issues, "请求体只允许 decision（approve 或 decline）。");
    const decision = parsed.data!.decision;
    return this.runtime.getStore().transaction(() => {
      const current = this.record(this.row(confirmationId));
      this.assertActive(current.project_id);
      if (current.state !== "pending")
        conflict(`付费确认当前为「${STATE_TEXT[current.state]}」，只有待确认的清单可以确认或暂不提交`, "刷新页面，按最新的待确认清单操作。");
      const now = new Date().toISOString();
      this.db.prepare("UPDATE music_paid_confirmations SET state=?,decided_at=?,decided_by_json=? WHERE confirmation_id=? AND state='pending'")
        .run(decision === "approve" ? "approved" : "declined", now, DECIDED_BY_JSON, confirmationId);
      return this.record(this.row(confirmationId));
    });
  }

  /**
   * CLI only: retire a pending card after the batch was confirmed by conversation token. Not a decision: decided_at/decided_by stay NULL, so it can
   * never look human-approved. Only `pending` moves; the same reason on an already withdrawn card is a no-op, everything else is a 409.
   */
  withdraw(confirmationId: string, raw: unknown): MusicPaidConfirmation {
    const parsed = WithdrawMusicPaidConfirmationInput.safeParse(raw);
    if (!parsed.success) invalid(parsed.error.issues, "请求体只允许 reason（1..300 字）和 confirmed_via（conversation_token 或 standing_authorization）。");
    const reason = parsed.data!.reason;
    return this.runtime.getStore().transaction(() => {
      const current = this.record(this.row(confirmationId));
      if (current.state === "withdrawn" && current.withdraw_reason === reason) return current;
      this.assertActive(current.project_id);
      if (current.state !== "pending")
        conflict(`付费确认当前为「${STATE_TEXT[current.state]}」，只有待确认的清单可以撤下`, "已确认、已暂不提交、已提交、已替代或已撤下的清单保持原状；需要时重新 prepare。");
      this.db.prepare("UPDATE music_paid_confirmations SET state='withdrawn',withdrawn_at=?,withdraw_reason=? WHERE confirmation_id=? AND state='pending'")
        .run(new Date().toISOString(), reason, confirmationId);
      return this.record(this.row(confirmationId));
    });
  }

  /** CLI only: mark an approved confirmation consumed when its digest equals the attempts being submitted. */
  consume(confirmationId: string, raw: unknown): MusicPaidConfirmation {
    const parsed = ConsumeMusicPaidConfirmationInput.safeParse(raw);
    if (!parsed.success) invalid(parsed.error.issues, "请求体只允许 request_digest。");
    const digest = parsed.data!.request_digest;
    return this.runtime.getStore().transaction(() => {
      const current = this.record(this.row(confirmationId));
      this.assertActive(current.project_id);
      if (current.state === "consumed") conflict("付费确认已被消费，不能重复提交", "同一确认只能提交一次；需要再次付费时重新 prepare 并由用户在页面确认。");
      if (current.state !== "approved") conflict(`付费确认当前为「${STATE_TEXT[current.state]}」，只有用户已确认的清单可以提交`, "请用户在歌曲流水线页面确认后再提交。");
      if (current.request_digest !== digest)
        conflict("待提交内容与用户确认的清单不一致（request_digest 不符）", "清单变化后必须重新 prepare，并由用户在页面重新确认。");
      this.db.prepare("UPDATE music_paid_confirmations SET state='consumed',consumed_at=? WHERE confirmation_id=? AND state='approved' AND request_digest=?")
        .run(new Date().toISOString(), confirmationId, digest);
      return this.record(this.row(confirmationId));
    });
  }
}
