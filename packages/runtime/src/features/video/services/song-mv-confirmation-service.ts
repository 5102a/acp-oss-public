import { createHash, randomUUID } from "node:crypto";
import { createReadStream, statSync } from "node:fs";
import { join } from "node:path";
import {
  CreateSongMVConfirmationInput, MUSIC_PIPELINE_RUN_KEY_PREFIX, MV_FAILURES, MV_REJECT_REASON_LABELS, MusicMvCandidateSummary, PlatformError, SONG_MV_CONFIRMATION_ACTOR,
  SongMVConfirmation, type MVAspectRatio, type MaterialDescriptor, type Song,
} from "@acp/contract";
import type { RuntimeService } from "../../../store.ts";
import { SongService, canonicalSongJson } from "../../../music/song-service.ts";
import { sha256Hex } from "../execution/avs-workspace.ts";
import type { Session } from "../../mv-eval/session.ts";
import { MV_PROPOSAL_EVENT } from "./mv-proposal-service.ts";

type Row = { confirmation_id: string; song_id: string; version_id: string; project_id: string; mv_material_id: string; mv_sha256: string; aspect: string;
  scope: string; window_json: string | null; run_key: string; proposal_digest: string; decision: string; note: string | null; actor_json: string; created_at: string;
  /** Migration 0054 (song_mv_reject_details, joined in): the shots a reject names and its structured reasons (null on an approve and on rows written before). */
  rejected_shots_json?: string | null; reasons_json?: string | null };
/** The mv_candidate run fields a confirmation depends on (music_pipeline_runs row or the pipeline's parsed run). */
export type MvRunLike = { run_key: string; project_id: string; version_id: string | null; summary: Record<string, unknown>; updated_at: string };

/** run_key of the song's MV proposal. */
export const mvRunKey = (songId: string): string => `${MUSIC_PIPELINE_RUN_KEY_PREFIX.mv_candidate}${songId}`;

/** The proposal summary of an mv_candidate run, or null when it does not parse (a bad snapshot never reads as a wrong value). */
export function mvProposalOf(run: Pick<MvRunLike, "summary"> | null): MusicMvCandidateSummary | null {
  if (!run) return null;
  const parsed = MusicMvCandidateSummary.safeParse(run.summary);
  return parsed.success ? parsed.data : null;
}

/** A JSON list column that is null on rows written before migration 0054. */
const parseList = (text: string | null | undefined): string[] => { if (!text) return []; try { const value = JSON.parse(text); return Array.isArray(value) ? value : []; } catch { return []; } };
/** A confirmation row with the reject details of migration 0054 (the side table is empty for approves and for decisions written before). */
const SELECT_ROW = "SELECT c.*, d.rejected_shots_json AS rejected_shots_json, d.reasons_json AS reasons_json FROM song_mv_confirmations c LEFT JOIN song_mv_reject_details d ON d.confirmation_id=c.confirmation_id";
const corrupt = (message: string): never => { throw new PlatformError("GRAPH_CONFLICT", message, "MV 确认记录只追加不改写；从备份恢复原表行。", 409); };
const refuse = (message: string, fix: string): never => { throw new PlatformError("TASK_NOT_RUNNABLE", message, fix, 409); };
const stale = (message: string): never => { throw new PlatformError("GRAPH_CONFLICT", message, "刷新页面，确认最新的 MV 提议后再操作。", 409); };

async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

/**
 * Append-only MV confirmations (migration 0048): the user's 「确认 MV」 / 「不认可」 click on the song pipeline page. Same trust model as
 * SongHumanAcceptanceService and SongReleaseAuthorizationService: the page button is the only intended caller (the CLI, the SDK and agents never write
 * this table; nothing here verifies identity), the actor is fixed and written server-side, and the body carries only the MV bytes and the proposal
 * digest the user saw. Never changes the song, its versions or the release files: an MV is not a song version and is not part of release_manifest.json.
 */
export class SongMVConfirmationService {
  constructor(private readonly runtime: RuntimeService) {}

  private get db() { return this.runtime.getStore().db; }
  hasTable(): boolean { return this.runtime.getStore().hasTable('song_mv_confirmations'); }
  private ready(): void {
    if (!this.hasTable()) throw new PlatformError("ADAPTER_UNAVAILABLE", "MV 确认持久层未迁移", "应用版本化迁移 0048 后使用 MV 确认接口。", 503);
  }
  private assertActive(projectId: string): void {
    if (this.runtime.getProject(projectId).status !== "active") refuse("歌曲所属项目不是活动状态", "恢复项目后再确认 MV。");
  }
  /** The song's mv_candidate run (mv:<song_id>) as stored, or null. An unreadable summary reads as {} so it never matches a request. */
  mvRun(songId: string): MvRunLike | null {
    const row = this.db.prepare("SELECT run_key,project_id,version_id,summary_json,updated_at FROM music_pipeline_runs WHERE run_key=? AND kind='mv_candidate'")
      .get(mvRunKey(songId)) as { run_key: string; project_id: string; version_id: string | null; summary_json: string; updated_at: string } | undefined;
    if (!row) return null;
    let summary: Record<string, unknown> = {};
    try { const parsed = JSON.parse(row.summary_json); if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) summary = parsed; } catch { /* unreadable: no proposal */ }
    return { run_key: row.run_key, project_id: row.project_id, version_id: row.version_id, summary, updated_at: row.updated_at };
  }

  /**
   * The proposals of the song's MVs, one per aspect (migration 0054: mv_runs.proposal_json, written by the proposal service together with the legacy mv:<song_id> run).
   * Each carries a run-shaped record so the checks that took the legacy run keep working per aspect.
   */
  proposalsOf(songId: string): Array<{ aspect: MVAspectRatio; run: MvRunLike; proposal: MusicMvCandidateSummary }> {
    if (!this.runtime.getStore().hasTable('mv_runs')) return [];
    const rows = this.db.prepare("SELECT aspect,project_id,version_id,proposal_json,proposal_at,updated_at FROM mv_runs WHERE song_id=? AND proposal_json IS NOT NULL ORDER BY aspect")
      .all(songId) as Array<{ aspect: MVAspectRatio; project_id: string; version_id: string; proposal_json: string; proposal_at: string | null; updated_at: string }>;
    const found: Array<{ aspect: MVAspectRatio; run: MvRunLike; proposal: MusicMvCandidateSummary }> = [];
    for (const row of rows) {
      let summary: Record<string, unknown> = {};
      try { const parsed = JSON.parse(row.proposal_json); if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) summary = parsed; } catch { /* unreadable: no proposal */ }
      const run: MvRunLike = { run_key: mvRunKey(songId), project_id: row.project_id, version_id: row.version_id, summary, updated_at: row.proposal_at ?? row.updated_at };
      const proposal = mvProposalOf(run);
      if (proposal) found.push({ aspect: row.aspect, run, proposal });
    }
    return found;
  }
  /**
   * The proposal of the song's legacy mv:<song_id> run for one aspect, or null. An MV proposed before migration 0054 has no per-aspect row: the page still has to show it
   * (waiting for the user, or decided) and let the user decide it, so the pipeline view falls back to this.
   */
  legacyProposalOf(songId: string, aspect: MVAspectRatio): { aspect: MVAspectRatio; run: MvRunLike; proposal: MusicMvCandidateSummary } | null {
    const run = this.mvRun(songId), proposal = mvProposalOf(run);
    return run && proposal && proposal.aspect === aspect ? { aspect, run, proposal } : null;
  }
  /** The proposal a request names (by the MV bytes and, when given, the proposal digest): a per-aspect proposal first, else the song's legacy mv:<song_id> run. */
  proposalFor(songId: string, match: { mv_sha256: string; proposal_digest?: string | undefined }): { run: MvRunLike; proposal: MusicMvCandidateSummary } | null {
    const fits = (proposal: MusicMvCandidateSummary) => proposal.mv_sha256 === match.mv_sha256 && (match.proposal_digest === undefined || proposal.proposal_digest === match.proposal_digest);
    for (const candidate of this.proposalsOf(songId)) if (fits(candidate.proposal)) return { run: candidate.run, proposal: candidate.proposal };
    const legacy = this.mvRun(songId), proposal = mvProposalOf(legacy);
    return legacy && proposal && fits(proposal) ? { run: legacy, proposal } : null;
  }

  /** Why the user cannot decide on this proposal right now (null = they can). Shared by the POST and the pipeline page view. */
  static blocker(song: Song, run: MvRunLike | null): string | null {
    const fin = song.finalization;
    if (!fin || !song.finalized_version_id || fin.version_id !== song.finalized_version_id) return "这首歌还没有定稿：先试听后「确认定稿」";
    if (fin.kind !== "human") return "当前定稿不是你在页面上的真人定稿";
    if (!run) return "还没有 MV 提议：由流水线生成并提议 MV 后再确认";
    if (!mvProposalOf(run)) return "MV 提议快照无法读取：由流水线重新提议";
    if (run.version_id !== song.finalized_version_id) return "MV 提议针对的不是当前定稿版本：对当前定稿重新生成并提议 MV";
    return null;
  }

  /**
   * W1-P4 AVS evidence verification branch:
   * Resolves and strictly verifies a candidate from `mv_matrix_variants` backed by:
   * 1) `mv_matrix_variants` + `mv_matrix_batches` ownership (`song_id`, `version_id`, `project_id`),
   * 2) an immutable `mv.proposal.verified` event matching `proposal_digest` and `mv_sha256`,
   * 3) `ingestAvsReceipt` zero-paid lineage (`produced_by LIKE 'avs_offline:%'`, `paid: false`, `receipt_sha256`),
   * 4) Stage 1 `mv-eval` ledger verification (projection hash, latest revision, non-synthetic, L0 pass,
   *    zero open L0 events, zero unresolved blocker/major review failures, and owner `approve` decision on approve).
   */
  private verifyAvsMatrixEvidence(
    song: Song,
    versionId: string,
    input: { decision: "approve" | "reject"; mv_material_id: string; mv_sha256: string; proposal_digest: string },
  ): { variantId: string; aspect: MVAspectRatio; projectId: string; runKey: string } | null {
    const store = this.runtime.getStore();
    if (!store.hasTable("mv_matrix_variants") || !store.hasTable("mv_matrix_batches")) return null;
    const variant = this.db.prepare(`
      SELECT variant_id, batch_id, project_id, song_id, version_id, avs_aspect_preset,
             final_mv_material_id, final_mv_sha256, receipt_sha256,
             eval_task_id, eval_sample_id, eval_record_id,
             proposal_digest, proposal_event_id
      FROM mv_matrix_variants
      WHERE song_id=? AND version_id=? AND final_mv_sha256=? AND proposal_digest=?
      ORDER BY updated_at DESC, rowid DESC LIMIT 1
    `).get(song.song_id, versionId, input.mv_sha256, input.proposal_digest) as {
      variant_id: string;
      batch_id: string;
      project_id: string;
      song_id: string;
      version_id: string;
      avs_aspect_preset: MVAspectRatio;
      final_mv_material_id: string | null;
      final_mv_sha256: string | null;
      receipt_sha256: string | null;
      eval_task_id: string | null;
      eval_sample_id: string | null;
      eval_record_id: string | null;
      proposal_digest: string | null;
      proposal_event_id: string | null;
    } | undefined;
    if (!variant) return null;

    if (!song.finalization || song.finalization.kind !== "human" || song.finalized_version_id !== versionId) {
      return refuse("当前定稿不是你在页面上的真人定稿", "先在页面完成歌曲真人定稿后再确认 MV。");
    }
    if (variant.project_id !== song.project_id || variant.final_mv_material_id !== input.mv_material_id) {
      return stale("页面上的 AVS MV 已不是最新提议");
    }
    if (!variant.receipt_sha256 || !variant.eval_sample_id || !variant.eval_record_id || !variant.proposal_event_id) {
      return refuse("AVS MV 缺少完整回执、mv-eval 或提议事件证据", "先完成回执入库、mv-eval 评测与提议核验。");
    }

    // 1. Verify immutable mv.proposal.verified event matching proposal_digest and mv_sha256.
    const handle = `mv-proposal:${song.song_id}`;
    const events = store.listEvents(handle).filter(ev => ev.type === MV_PROPOSAL_EVENT);
    const matchedProposalEvent = events.find(ev => {
      try {
        const parsed = JSON.parse(ev.payload_json) as Record<string, unknown>;
        return (
          parsed.source === "avs_mv_matrix" &&
          parsed.proposal_event_id === variant.proposal_event_id &&
          parsed.proposal_digest === input.proposal_digest &&
          parsed.mv_material_id === input.mv_material_id &&
          parsed.mv_sha256 === input.mv_sha256 &&
          parsed.variant_id === variant.variant_id
        );
      } catch {
        return false;
      }
    });
    if (!matchedProposalEvent) {
      return refuse("缺少对应的 mv.proposal.verified 核验事件", "重新执行 AVS 变体提议核验后再确认。");
    }

    // 2. Verify ingestAvsReceipt zero-paid lineage provenance.
    let lineage: ReturnType<RuntimeService["getLineage"]>;
    try {
      lineage = this.runtime.getLineage(input.mv_material_id);
    } catch {
      return refuse("AVS MV 缺少入库血缘记录", "确认该成片已通过 ingestAvsReceipt 入库。");
    }
    const bindings = lineage.input_bindings as Record<string, unknown>;
    if (
      !lineage.produced_by?.startsWith("avs_offline:") ||
      bindings.paid !== false ||
      bindings.receipt_sha256 !== variant.receipt_sha256 ||
      bindings.artifact_role !== "final_mv"
    ) {
      return refuse("AVS MV 血缘与零付费回执不匹配", "仅允许确认通过离线零付费回执核验入库的 AVS MV。");
    }

    // 3. Verify Stage 1 mv-eval ledger evidence (projection hash, latest revision, L0 pass, zero unresolved blockers).
    if (!store.hasTable("mv_eval_batches") || !store.hasTable("mv_eval_revisions") || !store.hasTable("mv_eval_events")) {
      return refuse("mv-eval 评测账本未迁移", "应用 mv-eval 迁移后重试。");
    }
    const revRow = this.db.prepare("SELECT * FROM mv_eval_revisions WHERE sample_id=?")
      .get(variant.eval_sample_id) as { sample_id: string; task_id: string; artifact_sha256: string; attempt: number; session_id: string } | undefined;
    if (!revRow || revRow.artifact_sha256 !== input.mv_sha256) {
      return refuse("mv-eval 样本修订记录缺失或摘要不符", "重新核验该样本的 mv-eval 记录。");
    }
    const latestRev = this.db.prepare("SELECT sample_id FROM mv_eval_revisions WHERE task_id=? ORDER BY attempt DESC LIMIT 1")
      .get(revRow.task_id) as { sample_id: string } | undefined;
    if (latestRev?.sample_id !== variant.eval_sample_id) {
      return stale("该 AVS MV 样本已被更新的修订替代");
    }
    const evalBatch = this.db.prepare("SELECT * FROM mv_eval_batches WHERE session_id=?")
      .get(revRow.session_id) as { session_id: string; batch_id: string; state: string; snapshot_event: string | null } | undefined;
    const lastEv = this.db.prepare("SELECT state_hash FROM mv_eval_events WHERE session_id=? ORDER BY seq DESC LIMIT 1")
      .get(revRow.session_id) as { state_hash: string } | undefined;
    if (!evalBatch || !lastEv || lastEv.state_hash !== sha256Hex(evalBatch.state)) {
      return corrupt("mv-eval 会话投影哈希损坏，拒绝确认");
    }
    const session = JSON.parse(evalBatch.state) as Session;
    const sample = session.samples.find(s => s.bundle.task.sample_id === variant.eval_sample_id);
    if (!sample || !sample.record || sample.record.record_id !== variant.eval_record_id || sample.artifact_sha256 !== input.mv_sha256) {
      return refuse("mv-eval 样本评测回执缺失或摘要不一致", "确认 submit_qc_receipt 已入账。");
    }
    if (sample.bundle.synthetic) {
      return refuse("合成演练样本不可通过真人终审确认", "请对真实非合成 MV 样本完成评测与确认。");
    }
    if (
      sample.record.l0.status !== "complete" ||
      sample.record.l0.result !== "pass" ||
      sample.record.l0.action !== "none" ||
      sample.record.l0.events.some(e => e.disposition === "open")
    ) {
      return refuse("mv-eval L0 门禁未通过或存在未关闭事件，不能确认", "修复阻断项并通过全片 L0 复验后再确认。");
    }
    if (sample.stopped || sample.review?.failures.some(f => MV_FAILURES[f.id][1] !== "minor")) {
      return refuse("mv-eval 存在未解决的阻断/严重审片问题，不能确认", "处理完所有 blocker/major 项后再确认。");
    }
    if (input.decision === "approve") {
      if (!evalBatch.snapshot_event || !sample.review) {
        return refuse("mv-eval 盲评尚未封卷揭盲，不能最终确认", "先完成盲评审片、成对投票与揭盲后再确认。");
      }
      if (sample.decision !== "approve") {
        return refuse("mv-eval 尚未记录真人 owner approve 签核", "先通过 record_owner_decision 签核 approve 后再最终确认 MV。");
      }
    }

    return {
      variantId: variant.variant_id,
      aspect: variant.avs_aspect_preset,
      projectId: variant.project_id,
      runKey: mvRunKey(song.song_id),
    };
  }

  async create(songId: string, versionId: string, raw: unknown): Promise<SongMVConfirmation> {
    this.ready();
    const parsed = CreateSongMVConfirmationInput.safeParse(raw);
    if (!parsed.success) throw new PlatformError("VALIDATION_FAILED", parsed.error.issues.map(issue => `${issue.path.join(".")}: ${issue.message}`).join("; "),
      "请求体只允许 decision、mv_material_id、mv_sha256、proposal_digest、note；不认可还要点名镜头 rejected_shots，并勾选原因 reasons 或写备注。", 400);
    const input = parsed.data, songs = new SongService(this.runtime), song = songs.get(songId);
    songs.getVersion(songId, versionId);
    this.assertActive(song.project_id);
    if (song.finalized_version_id !== versionId) refuse("该版本不是这首歌当前的定稿版本", "只能确认当前定稿版本的 MV；先在页面「确认定稿」。");

    // Check legacy mv_runs / music_pipeline_runs proposal first; fall back to AVS matrix evidence branch.
    const found = this.proposalFor(songId, { mv_sha256: input.mv_sha256, proposal_digest: input.proposal_digest });
    if (!found) {
      const avsEvidence = this.verifyAvsMatrixEvidence(song, versionId, input);
      if (avsEvidence) {
        const aspect: MVAspectRatio = avsEvidence.aspect;
        const rejectedShots = input.decision === "reject" ? input.rejected_shots ?? [] : [];
        const reasons = input.decision === "reject" ? input.reasons ?? [] : [];
        const material = await this.verifiedMaterial(input.mv_material_id, input.mv_sha256, avsEvidence.projectId);
        return this.runtime.getStore().transaction(() => {
          this.assertActive(song.project_id);
          const rechecked = this.verifyAvsMatrixEvidence(song, versionId, input);
          if (!rechecked || rechecked.variantId !== avsEvidence.variantId) return stale("页面上的 AVS MV 已不是最新提议");
          const labels = reasons.map(reason => MV_REJECT_REASON_LABELS[reason]).join("、");
          const note = input.note ? input.note : input.decision === "reject" ? `不认可镜头 ${rejectedShots.join("、")}${labels ? `（${labels}）` : ""}` : null;
          const last = this.db.prepare(`${SELECT_ROW} WHERE c.version_id=? AND c.aspect=? ORDER BY c.created_at DESC, c.rowid DESC LIMIT 1`)
            .get(versionId, aspect) as Row | undefined;
          if (last && last.mv_sha256 === input.mv_sha256 && last.decision === input.decision && last.note === note && last.proposal_digest === input.proposal_digest
            && JSON.stringify(parseList(last.rejected_shots_json)) === JSON.stringify(rejectedShots) && JSON.stringify(parseList(last.reasons_json)) === JSON.stringify(reasons)) return this.record(last);
          const newest = (this.db.prepare("SELECT MAX(created_at) AS at FROM song_mv_confirmations WHERE song_id=?").get(songId) as { at: string | null }).at;
          const now = new Date().toISOString();
          const created_at = newest && newest >= now ? new Date(Date.parse(newest) + 1).toISOString() : now;
          const record = SongMVConfirmation.parse({
            confirmation_id: `songmvc_${randomUUID()}`, song_id: songId, version_id: versionId, project_id: song.project_id,
            mv_material_id: material.material_id, mv_sha256: material.sha256, aspect, scope: "full", window: null,
            run_key: rechecked.runKey, proposal_digest: input.proposal_digest, decision: input.decision, note, rejected_shots: rejectedShots, reasons, actor: { ...SONG_MV_CONFIRMATION_ACTOR }, created_at,
          });
          this.db.prepare(`INSERT INTO song_mv_confirmations (confirmation_id,song_id,version_id,project_id,mv_material_id,mv_sha256,aspect,scope,window_json,run_key,
            proposal_digest,decision,note,actor_json,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
            .run(record.confirmation_id, songId, versionId, record.project_id, record.mv_material_id, record.mv_sha256, record.aspect, record.scope,
              null, record.run_key, record.proposal_digest, record.decision, record.note,
              canonicalSongJson(record.actor), record.created_at);
          if (record.decision === "reject" && rejectedShots.length)
            this.db.prepare("INSERT INTO song_mv_reject_details (confirmation_id,rejected_shots_json,reasons_json) VALUES (?,?,?)").run(record.confirmation_id, JSON.stringify(rejectedShots), JSON.stringify(reasons));
          this.db.prepare("UPDATE mv_matrix_variants SET status=?, updated_at=? WHERE variant_id=?")
            .run(record.decision === "approve" ? "approved" : "rejected", created_at, rechecked.variantId);
          return record;
        });
      }
    }

    // Each aspect has its own proposal (migration 0054); a song without per-aspect state is decided against its legacy mv:<song_id> run, as before.
    const blocker = SongMVConfirmationService.blocker(song, found?.run ?? this.mvRun(songId));
    if (blocker) refuse(blocker, "刷新页面；MV 提议到位后再确认。");
    if (!found || found.proposal.mv_material_id !== input.mv_material_id) return stale("页面上的 MV 已不是最新提议");
    const aspect: MVAspectRatio = found.proposal.aspect;
    this.assertSubtitleReady(songId, aspect);
    const rejectedShots = input.decision === "reject" ? input.rejected_shots ?? [] : [], reasons = input.decision === "reject" ? input.reasons ?? [] : [];
    this.assertShotsKnown(songId, aspect, rejectedShots);
    const material = await this.verifiedMaterial(input.mv_material_id, input.mv_sha256, found.run.project_id);

    return this.runtime.getStore().transaction(() => {
      this.assertActive(song.project_id);
      this.assertSubtitleReady(songId, aspect);
      // The page state may have been overwritten while the bytes were hashed: re-read it inside the transaction.
      const again = this.proposalFor(songId, { mv_sha256: input.mv_sha256, proposal_digest: input.proposal_digest }), proposalNow = again?.proposal;
      if (!again || !proposalNow || again.run.version_id !== versionId || proposalNow.mv_material_id !== input.mv_material_id) return stale("页面上的 MV 已不是最新提议");
      // A reject without a sentence gets a summary of what the user ticked, because a reject always carries a note (the table requires it).
      const labels = reasons.map(reason => MV_REJECT_REASON_LABELS[reason]).join("、");
      const note = input.note ? input.note : input.decision === "reject" ? `不认可镜头 ${rejectedShots.join("、")}${labels ? `（${labels}）` : ""}` : null;
      const last = this.db.prepare(`${SELECT_ROW} WHERE c.version_id=? AND c.aspect=? ORDER BY c.created_at DESC, c.rowid DESC LIMIT 1`)
        .get(versionId, aspect) as Row | undefined;
      // A repeated click is idempotent: the same (version, aspect, MV bytes, decision) with the same proposal, note and named shots as the NEWEST record of the version
      // and aspect returns that record. Anything else appends a new row, so a flip-flop (approve, reject, approve; or approve X, reject Y, approve X) always ends with the
      // user's last click as the newest record and latestApproved never serves a decision the user has since reversed.
      if (last && last.mv_sha256 === input.mv_sha256 && last.decision === input.decision && last.note === note && last.proposal_digest === input.proposal_digest
        && JSON.stringify(parseList(last.rejected_shots_json)) === JSON.stringify(rejectedShots) && JSON.stringify(parseList(last.reasons_json)) === JSON.stringify(reasons)) return this.record(last);
      const newest = (this.db.prepare("SELECT MAX(created_at) AS at FROM song_mv_confirmations WHERE song_id=?").get(songId) as { at: string | null }).at;
      const now = new Date().toISOString();
      // created_at strictly increases per song so "latest" never depends on rowid ties.
      const created_at = newest && newest >= now ? new Date(Date.parse(newest) + 1).toISOString() : now;
      const record = SongMVConfirmation.parse({
        confirmation_id: `songmvc_${randomUUID()}`, song_id: songId, version_id: versionId, project_id: song.project_id,
        mv_material_id: material.material_id, mv_sha256: material.sha256, aspect: proposalNow.aspect, scope: proposalNow.scope, window: proposalNow.window ?? null,
        run_key: again.run.run_key, proposal_digest: input.proposal_digest, decision: input.decision, note, rejected_shots: rejectedShots, reasons, actor: { ...SONG_MV_CONFIRMATION_ACTOR }, created_at,
      });
      this.db.prepare(`INSERT INTO song_mv_confirmations (confirmation_id,song_id,version_id,project_id,mv_material_id,mv_sha256,aspect,scope,window_json,run_key,
        proposal_digest,decision,note,actor_json,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(record.confirmation_id, songId, versionId, record.project_id, record.mv_material_id, record.mv_sha256, record.aspect, record.scope,
          record.window ? canonicalSongJson(record.window) : null, record.run_key, record.proposal_digest, record.decision, record.note,
          canonicalSongJson(record.actor), record.created_at);
      if (record.decision === "reject" && rejectedShots.length)
        this.db.prepare("INSERT INTO song_mv_reject_details (confirmation_id,rejected_shots_json,reasons_json) VALUES (?,?,?)").run(record.confirmation_id, JSON.stringify(rejectedShots), JSON.stringify(reasons));
      return record;
    });
  }

  private assertSubtitleReady(songId: string, aspect: MVAspectRatio): void {
    if (!this.runtime.getStore().hasTable('mv_runs')) return;
    const row = this.db.prepare("SELECT json_extract(progress_json,'$.automatic.restyle') AS pending FROM mv_runs WHERE song_id=? AND aspect=?").get(songId, aspect);
    if (row?.pending) refuse('所选字幕尚未合成完成，不能确认旧成片', '完成字幕处理后，再观看并确认新成片。');
  }

  /**
   * The MV must be a video material of the project recorded in the mv:<song_id> page state, whose registered AND stored bytes are the named SHA.
   * That project is the song's own project: the PUT refuses a song-bound run of any other project.
   */
  private async verifiedMaterial(materialId: string, sha: string, runProjectId: string): Promise<MaterialDescriptor> {
    let material: MaterialDescriptor;
    try { material = this.runtime.getMaterialV2(materialId); }
    catch { throw new PlatformError("TASK_NOT_FOUND", "MV 素材不存在", "先把 MV 登记为歌曲项目的视频素材并重新提议。", 404); }
    if (material.project_id !== runProjectId)
      throw new PlatformError("GRAPH_CONFLICT", "MV 素材不属于这首歌的项目", "MV 须登记在歌曲所属项目里。", 409);
    if (material.type_id !== "video" || !material.mime_type.startsWith("video/"))
      throw new PlatformError("GRAPH_INVALID", "MV 素材不是视频", "只能确认已登记为视频素材的 MV。", 422);
    if (material.sha256 !== sha) throw new PlatformError("GRAPH_CONFLICT", "MV 素材的登记 SHA 与请求不一致", "刷新页面后用最新提议的 MV 再确认。", 409);
    const path = join(this.runtime.getMaterialStorageRoot(), material.storage_object_id);
    let size: number;
    try { size = statSync(path).size; }
    catch { throw new PlatformError("TASK_NOT_FOUND", "MV 素材字节不可读取", "恢复素材对象后重试。", 404); }
    if (size !== material.size_bytes || (await sha256File(path)) !== sha)
      throw new PlatformError("GRAPH_CONFLICT", "MV 实际字节与登记的 SHA 不一致", "恢复与登记 SHA 一致的真实 MV 字节。", 409);
    return material;
  }

  /** GET by song: every decision on the song's MVs, oldest first. */
  list(songId: string): SongMVConfirmation[] {
    this.ready();
    new SongService(this.runtime).get(songId);
    return this.rows(songId);
  }
  /** Display callers: [] while the table is not migrated. */
  listForSong(songId: string): SongMVConfirmation[] { return this.hasTable() ? this.rows(songId) : []; }
  private rows(songId: string): SongMVConfirmation[] {
    return (this.db.prepare(`${SELECT_ROW} WHERE c.song_id=? ORDER BY c.created_at, c.rowid`).all(songId) as Row[]).map(row => this.record(row));
  }
  /**
   * The newest decision on the song's CURRENT finalized version, or null. `song` saves a read when the caller already has it. Each aspect is its own MV: with `aspect` the
   * newest decision on that aspect's MV; without it the newest decision of any aspect (the single-MV behavior of songs that never had two).
   */
  latestOnFinalized(songId: string, song: Song = new SongService(this.runtime).get(songId), aspect?: MVAspectRatio): SongMVConfirmation | null {
    if (!this.hasTable() || !song.finalized_version_id) return null;
    const row = (aspect === undefined
      ? this.db.prepare(`${SELECT_ROW} WHERE c.song_id=? AND c.version_id=? ORDER BY c.created_at DESC, c.rowid DESC LIMIT 1`).get(songId, song.finalized_version_id)
      : this.db.prepare(`${SELECT_ROW} WHERE c.song_id=? AND c.version_id=? AND c.aspect=? ORDER BY c.created_at DESC, c.rowid DESC LIMIT 1`).get(songId, song.finalized_version_id, aspect)) as Row | undefined;
    return row ? this.record(row) : null;
  }
  /**
   * The approved MV the music library serves. With `aspect`: that aspect's newest decision when it is an approve. Without it: the newest approve among the aspects whose
   * newest decision is an approve, so rejecting one aspect never hides the other's approved MV.
   */
  latestApproved(songId: string, song?: Song, aspect?: MVAspectRatio): SongMVConfirmation | null {
    const resolved = song ?? new SongService(this.runtime).get(songId);
    if (aspect !== undefined) { const latest = this.latestOnFinalized(songId, resolved, aspect); return latest?.decision === "approve" ? latest : null; }
    const approved = (["9:16", "16:9"] as const).map(candidate => this.latestOnFinalized(songId, resolved, candidate)).filter((record): record is SongMVConfirmation => record?.decision === "approve");
    return approved.sort((a, b) => a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : 0)[0] ?? null;
  }
  /** A reject may only name shots of the aspect's pushed storyboard (when it has one; older MVs had none). */
  private assertShotsKnown(songId: string, aspect: MVAspectRatio, shots: readonly string[]): void {
    if (!shots.length || !this.runtime.getStore().hasTable('mv_storyboards')) return;
    const row = this.db.prepare("SELECT summary_json FROM mv_storyboards WHERE song_id=? AND aspect=? ORDER BY created_at DESC, rowid DESC LIMIT 1").get(songId, aspect) as { summary_json: string } | undefined;
    if (!row) return;
    let known: string[] = [];
    try { known = (JSON.parse(row.summary_json).shots as Array<{ id: string }>).map(shot => shot.id); } catch { return; }
    const unknown = shots.filter(shot => !known.includes(shot));
    if (unknown.length) throw new PlatformError("VALIDATION_FAILED", `分镜里没有镜头 ${unknown.join("、")}`, `只能点名这版分镜的镜头：${known.join("、")}`, 422);
  }

  private record(row: Row): SongMVConfirmation {
    try {
      return SongMVConfirmation.parse({ confirmation_id: row.confirmation_id, song_id: row.song_id, version_id: row.version_id, project_id: row.project_id,
        mv_material_id: row.mv_material_id, mv_sha256: row.mv_sha256, aspect: row.aspect, scope: row.scope, window: row.window_json === null ? null : JSON.parse(row.window_json),
        run_key: row.run_key, proposal_digest: row.proposal_digest, decision: row.decision, note: row.note, rejected_shots: parseList(row.rejected_shots_json), reasons: parseList(row.reasons_json),
        actor: JSON.parse(row.actor_json), created_at: row.created_at });
    } catch { return corrupt("MV 确认表行已损坏"); }
  }
}
