import { createHash, randomUUID } from "node:crypto";
import {
  CreateSongReleaseChoiceInput, MUSIC_PIPELINE_RUN_KEY_PREFIX, MusicCoverCandidatesSummary, MusicLyricsAlignmentSummary, PlatformError,
  SONG_RELEASE_CHOICE_ACTOR, SONG_RELEASE_CHOICE_MIME, SongReleaseChoice, SongReleaseChoicePayload, type SongMaterialIdentity,
} from "@acp/contract";
import type { RuntimeService } from "../store.ts";
import { SongService, canonicalSongJson } from "./song-service.ts";

type Row = { choice_id: string; song_id: string; version_id: string; project_id: string; candidate_material_id: string; candidate_sha256: string;
  audio_role: string; cover_json: string | null; lyrics_alignment_json: string | null; lyrics_evidence_sha256: string | null; actor_json: string;
  material_id: string; material_sha256: string; created_at: string };
type RunRow = { run_key: string; kind: string; song_id: string | null; version_id: string | null; state: string; summary_json: string; updated_at: string };

const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const corrupt = (message: string): never => {
  throw new PlatformError("GRAPH_CONFLICT", message, "发行选择记录只追加不改写；从备份恢复原素材与表行。", 409);
};
const invalid = (message: string, fix: string): never => { throw new PlatformError("GRAPH_INVALID", message, fix, 422); };
const sameRef = (a: SongMaterialIdentity | null | undefined, b: SongMaterialIdentity | null | undefined) =>
  !!a && !!b && a.material_id === b.material_id && a.sha256 === b.sha256;

export const coversRunKey = (songId: string) => `${MUSIC_PIPELINE_RUN_KEY_PREFIX.cover_candidates}${songId}`;
export const alignmentRunKey = (songId: string, versionId: string) => `${MUSIC_PIPELINE_RUN_KEY_PREFIX.lyrics_alignment}${songId}:${versionId}`;

/**
 * Append-only user release choices (docs/music-pipeline-page-spec-20261017.md §7): the cover picked among the song's latest cover candidates and the
 * 正确/不正确 decision on every line the pre-human alignment of this version's master left open. Same trust model as SongHumanAcceptanceService:
 * the page button 「保存发行选择」 is the only intended caller (agents never call the POST; nothing here verifies identity), the actor is written
 * server-side, and every record is an immutable canonical-JSON material plus a table row, re-verified on read. Never finalizes, never changes the song.
 */
export class SongReleaseChoiceService {
  constructor(private readonly runtime: RuntimeService) {}

  private get db() { return this.runtime.getStore().db; }
  private ready(): void {
    if (!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='song_release_choices'").get())
      throw new PlatformError("ADAPTER_UNAVAILABLE", "发行选择持久层未迁移", "应用版本化迁移 0045 后使用发行选择接口。", 503);
  }
  private assertActive(projectId: string): void {
    if (this.runtime.getProject(projectId).status !== "active")
      throw new PlatformError("TASK_NOT_RUNNABLE", "歌曲所属项目不是活动状态", "恢复项目后再记录发行选择。", 409);
  }
  private run(runKey: string, kind: string): RunRow | null {
    const row = this.db.prepare("SELECT run_key,kind,song_id,version_id,state,summary_json,updated_at FROM music_pipeline_runs WHERE run_key=?").get(runKey) as RunRow | undefined;
    return row && row.kind === kind ? row : null;
  }
  /** The song's latest cover_candidates run (covers:<song_id>), strictly parsed; null when there is none or it no longer parses. */
  coverRun(songId: string): { run: RunRow; summary: MusicCoverCandidatesSummary } | null {
    const run = this.run(coversRunKey(songId), "cover_candidates");
    if (!run || run.song_id !== songId) return null;
    try { const parsed = MusicCoverCandidatesSummary.safeParse(JSON.parse(run.summary_json)); return parsed.success ? { run, summary: parsed.data } : null; } catch { return null; }
  }
  /** The pre-human alignment run of this version (align:<song_id>:<version_id>), strictly parsed; null otherwise. */
  alignmentRun(songId: string, versionId: string): { run: RunRow; summary: MusicLyricsAlignmentSummary } | null {
    const run = this.run(alignmentRunKey(songId, versionId), "lyrics_alignment");
    if (!run || run.song_id !== songId || run.version_id !== versionId) return null;
    try {
      const parsed = MusicLyricsAlignmentSummary.safeParse(JSON.parse(run.summary_json));
      return parsed.success && parsed.data.master_version_id === versionId ? { run, summary: parsed.data } : null;
    } catch { return null; }
  }

  create(songId: string, versionId: string, raw: unknown): SongReleaseChoice {
    this.ready();
    const parsed = CreateSongReleaseChoiceInput.safeParse(raw);
    if (!parsed.success) throw new PlatformError("VALIDATION_FAILED",
      parsed.error.issues.map(issue => `${issue.path.join(".")}: ${issue.message}`).join("; "),
      "请求体只允许 candidate、cover、lyrics_alignment（至少给出 cover 或 lyrics_alignment）。", 400);
    const input = parsed.data;
    const version = new SongService(this.runtime).getVersion(songId, versionId);
    this.assertActive(version.project_id);

    // The candidate: this version's master (preferred) or audio asset, real bytes.
    const matching = (role: "master" | "audio") => version.assets.some(asset => asset.role === role && sameRef(asset, input.candidate));
    const audio_role = matching("master") ? "master" : matching("audio") ? "audio" : invalid("候选不是该版本的 master 或 audio 资产", "使用该版本母带（或交付音频）资产的准确 ID 与 SHA。");
    const candidateMaterial = this.runtime.getMaterialV2(input.candidate.material_id);
    if ((candidateMaterial.project_id !== null && candidateMaterial.project_id !== version.project_id) || candidateMaterial.sha256 !== input.candidate.sha256 || candidateMaterial.type_id !== "audio")
      throw new PlatformError("GRAPH_CONFLICT", "候选素材身份与版本记录不一致", "恢复与版本一致的真实音频素材。", 409);

    // The cover: one of the song's latest cover candidates, real image bytes.
    let cover: SongReleaseChoicePayload["cover"] = null;
    if (input.cover) {
      const covers = this.coverRun(songId) ?? invalid("这首歌还没有封面候选（covers 运行）", "先由 acp music-eval cover-candidates 生成封面候选。");
      const picked = covers.summary.candidates.find(item => sameRef(item, input.cover)) ?? invalid("所选封面不是这首歌最新一组封面候选之一", "刷新页面后从当前封面候选中选择。");
      const material = this.runtime.getMaterialV2(picked.material_id);
      if ((material.project_id !== null && material.project_id !== version.project_id) || material.sha256 !== picked.sha256 || material.type_id !== "image")
        throw new PlatformError("GRAPH_CONFLICT", "封面候选素材身份与登记不一致", "重新生成并登记封面候选。", 409);
      let bytes: Buffer;
      try { bytes = this.runtime.readMaterialV2Bytes(picked.material_id).bytes; } catch { throw new PlatformError("TASK_NOT_FOUND", "封面候选字节不可读取", "恢复素材对象后重试。", 404); }
      if (bytes.length !== material.size_bytes || sha(bytes) !== picked.sha256) throw new PlatformError("GRAPH_CONFLICT", "封面候选实际字节与 SHA 不一致", "重新生成并登记封面候选。", 409);
      cover = { material_id: picked.material_id, sha256: picked.sha256, candidate_id: picked.candidate_id, covers_run_key: covers.run.run_key,
        cover_provenance_sha256: covers.summary.provenance.cover_provenance_sha256 };
    }

    // The lyrics timeline: exactly the open lines of this version's pre-human alignment, whose master is the candidate's bytes.
    let lyrics_alignment: SongReleaseChoicePayload["lyrics_alignment"] = null;
    if (input.lyrics_alignment) {
      const align = this.alignmentRun(songId, versionId) ?? invalid("该版本没有试听前的歌词时间轴对齐（align 运行）", "先由 acp music-eval lyrics-align --finish-run 生成时间轴。");
      const s = align.summary;
      if (!sameRef(s.master, input.candidate)) invalid("时间轴对齐的母带不是当前候选的字节", "对当前候选母带重新对齐后再裁决。");
      if (s.evidence_sha256 !== input.lyrics_alignment.evidence_sha256) invalid("裁决绑定的不是该版本最新的时间轴证据", "刷新页面后按最新时间轴重新裁决。");
      if (!s.disputed.length) invalid("该版本时间轴已由两模型全部核验，没有需要你裁决的句子", "去掉 lyrics_alignment 只保存封面选择。");
      const wanted = new Map(s.disputed.map(line => [line.line_id, line]));
      const given = input.lyrics_alignment.decisions.map(item => item.line_id);
      const missing = [...wanted.keys()].filter(key => !given.includes(key)), extra = given.filter(key => !wanted.has(key));
      if (missing.length || extra.length) invalid(`裁决须恰好覆盖时间轴的 ${wanted.size} 句争议句${missing.length ? `；缺少 ${missing.join("、")}` : ""}${extra.length ? `；多出 ${extra.join("、")}` : ""}`, "对每一句争议句选择 正确 或 不正确。");
      lyrics_alignment = { run_key: align.run.run_key, evidence_sha256: s.evidence_sha256, attempt: s.attempt, master: { ...s.master },
        decisions: s.disputed.map(line => ({ line_id: line.line_id, line_index: line.line_index, decision: input.lyrics_alignment!.decisions.find(item => item.line_id === line.line_id)!.decision })) };
    }

    // No awaited work below: the material row and the choice row commit together.
    return this.runtime.getStore().transaction(() => {
      this.assertActive(version.project_id);
      const now = new Date().toISOString();
      const last = (this.db.prepare("SELECT MAX(created_at) AS at FROM song_release_choices WHERE version_id=?").get(versionId) as { at: string | null }).at;
      // created_at strictly increases per version so "latest" never depends on rowid ties.
      const created_at = last && last >= now ? new Date(Date.parse(last) + 1).toISOString() : now;
      const payload = SongReleaseChoicePayload.parse({
        choice_id: `songrchoice_${randomUUID()}`, song_id: songId, version_id: versionId, project_id: version.project_id,
        candidate: { material_id: input.candidate.material_id, sha256: input.candidate.sha256 }, audio_role, cover, lyrics_alignment,
        actor: { ...SONG_RELEASE_CHOICE_ACTOR }, created_at,
      });
      const body = Buffer.from(canonicalSongJson(payload), "utf8");
      const staged = this.runtime.stageMaterial({ project_id: version.project_id, type_id: "structured-data", mime_type: SONG_RELEASE_CHOICE_MIME,
        retention_class: "durable", bytes_base64: body.toString("base64"),
        metadata_json: { song_release_choice_id: payload.choice_id, song_id: songId, version_id: versionId } });
      const committed = this.runtime.commitStagedMaterial(staged);
      this.db.prepare(`INSERT INTO song_release_choices (choice_id,song_id,version_id,project_id,candidate_material_id,candidate_sha256,audio_role,
        cover_json,lyrics_alignment_json,lyrics_evidence_sha256,actor_json,material_id,material_sha256,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(payload.choice_id, songId, versionId, payload.project_id, payload.candidate.material_id, payload.candidate.sha256, payload.audio_role,
          payload.cover ? canonicalSongJson(payload.cover) : null, payload.lyrics_alignment ? canonicalSongJson(payload.lyrics_alignment) : null,
          payload.lyrics_alignment?.evidence_sha256 ?? null, canonicalSongJson(payload.actor), committed.material_id, committed.sha256, payload.created_at);
      return SongReleaseChoice.parse({ ...payload, material: { material_id: committed.material_id, sha256: committed.sha256 } });
    });
  }

  /** All choices of a version in creation order; each is re-verified against its immutable material. */
  list(songId: string, versionId: string): SongReleaseChoice[] {
    this.ready();
    new SongService(this.runtime).getVersion(songId, versionId);
    return (this.db.prepare("SELECT * FROM song_release_choices WHERE song_id=? AND version_id=? ORDER BY created_at, rowid")
      .all(songId, versionId) as Row[]).map(row => this.record(row));
  }

  /** Latest choice for (version, candidate bytes), or null; null too while the table is not migrated (display callers). */
  latest(versionId: string, candidate: SongMaterialIdentity): SongReleaseChoice | null {
    if (!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='song_release_choices'").get()) return null;
    const row = this.db.prepare(`SELECT * FROM song_release_choices WHERE version_id=? AND candidate_material_id=? AND candidate_sha256=?
      ORDER BY created_at DESC, rowid DESC LIMIT 1`).get(versionId, candidate.material_id, candidate.sha256) as Row | undefined;
    return row ? this.record(row) : null;
  }

  private record(row: Row): SongReleaseChoice {
    let payload: SongReleaseChoicePayload;
    try {
      payload = SongReleaseChoicePayload.parse({
        choice_id: row.choice_id, song_id: row.song_id, version_id: row.version_id, project_id: row.project_id,
        candidate: { material_id: row.candidate_material_id, sha256: row.candidate_sha256 }, audio_role: row.audio_role,
        cover: row.cover_json === null ? null : JSON.parse(row.cover_json), lyrics_alignment: row.lyrics_alignment_json === null ? null : JSON.parse(row.lyrics_alignment_json),
        actor: JSON.parse(row.actor_json), created_at: row.created_at,
      });
    } catch { return corrupt("发行选择表行已损坏"); }
    if ((payload.lyrics_alignment?.evidence_sha256 ?? null) !== row.lyrics_evidence_sha256) corrupt("发行选择表行的时间轴证据摘要与载荷不一致");
    const material = this.runtime.getMaterialV2(row.material_id);
    let bytes: Buffer;
    try { bytes = this.runtime.readMaterialV2Bytes(row.material_id).bytes; }
    catch { return corrupt("发行选择素材字节不可读取"); }
    if (material.sha256 !== row.material_sha256 || material.mime_type !== SONG_RELEASE_CHOICE_MIME || material.project_id !== row.project_id ||
      bytes.length !== material.size_bytes || sha(bytes) !== row.material_sha256 || bytes.toString("utf8") !== canonicalSongJson(payload))
      corrupt("发行选择素材与表行不一致");
    return SongReleaseChoice.parse({ ...payload, material: { material_id: row.material_id, sha256: row.material_sha256 } });
  }
}
