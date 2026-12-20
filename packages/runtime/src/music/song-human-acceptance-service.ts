import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import {
  CreateSongHumanAcceptanceInput, PlatformError, SONG_HUMAN_ACCEPTANCE_ACTOR, SONG_HUMAN_ACCEPTANCE_CHECK_SCHEMA, SONG_HUMAN_ACCEPTANCE_MIME,
  SongHumanAcceptance, SongHumanAcceptanceCheck, SongHumanAcceptancePayload, type MaterialDescriptor, type SongHumanAcceptanceCheckQuery, type SongMaterialIdentity, type SongVersion,
  SONG_CONVERSATION_ACCEPTANCE_IDENTITY, type SongHumanAcceptanceActor,
} from "@acp/contract";
import type { RuntimeService } from "../store.ts";
import { ffprobe } from "../media/ff.ts";
import { SongService, canonicalSongJson } from "./song-service.ts";
import { checkFinalizationHumanAcceptance, inspectAcceptanceRow } from "./song-human-acceptance-check.ts";
import { verifyConversationStateRepair } from './song-conversation-authorization.ts';

type Row = { acceptance_id: string; song_id: string; version_id: string; project_id: string; candidate_material_id: string;
  candidate_sha256: string; audio_role: string; decision: string; notes: string | null; reasons_json: string | null; heard_json: string; actor_json: string;
  material_id: string; material_sha256: string; created_at: string };

const DURATION_TOLERANCE_SEC = 1;
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const corrupt = (message: string): never => {
  throw new PlatformError("GRAPH_CONFLICT", message, "确认记录只追加不改写；从备份恢复原素材与表行。", 409);
};

/**
 * Append-only user acceptance records (music gate spec W0 §4). The Web page
 * button is the only intended caller; nothing here verifies identity. The actor
 * is always written server-side and the request body cannot supply it.
 */
export class SongHumanAcceptanceService {
  constructor(private readonly runtime: RuntimeService) {}

  private get db() { return this.runtime.getStore().db; }
  private ready(): void {
    if (!this.runtime.getStore().hasTable('song_human_acceptances'))
      throw new PlatformError("ADAPTER_UNAVAILABLE", "真人确认持久层未迁移", "应用版本化迁移 0042 后使用真人确认接口。", 503);
  }
  private assertActive(projectId: string): void {
    if (this.runtime.getProject(projectId).status !== "active")
      throw new PlatformError("TASK_NOT_RUNNABLE", "歌曲所属项目不是活动状态", "恢复项目后再记录确认。", 409);
  }

  /** Candidate duration: material metadata when recorded, else ffprobe of the verified CAS object. */
  private async candidateDuration(material: MaterialDescriptor): Promise<number> {
    const recorded = material.metadata_json.duration_seconds;
    if (typeof recorded === "number" && Number.isFinite(recorded) && recorded > 0) return recorded;
    let probed: number | null = null;
    try { probed = (await ffprobe(join(this.runtime.getMaterialStorageRoot(), material.storage_object_id))).duration_sec; }
    catch { probed = null; }
    if (probed === null || !Number.isFinite(probed) || probed <= 0)
      throw new PlatformError("ADAPTER_UNAVAILABLE", "无法测定候选音频时长", "确认 ffprobe 可用且候选为可解码音频后重试。", 503);
    return probed;
  }

  async create(songId: string, versionId: string, raw: unknown): Promise<SongHumanAcceptance> {
    return this.createWithActor(songId, versionId, raw, SONG_HUMAN_ACCEPTANCE_ACTOR);
  }

  async createFromConversation(songId: string, versionId: string, authorization: SongMaterialIdentity): Promise<SongHumanAcceptance> {
    const version = new SongService(this.runtime).getVersion(songId, versionId);
    const proof = verifyConversationStateRepair(this.runtime, version, authorization), candidate = proof.target.candidate;
    const latest = this.latest(versionId, candidate);
    if (latest?.actor.surface === 'codex_conversation' && latest.actor.authorization.sha256 === authorization.sha256 && latest.decision === 'approve') return latest;
    if (latest && latest.created_at >= proof.source.timestamp) return corrupt('已有晚于本次对话授权的确认，不能覆盖后续决定');
    const duration = await this.candidateDuration(this.runtime.getMaterialV2(candidate.material_id));
    return this.createWithActor(songId, versionId, { candidate, audio_role: 'master', decision: 'approve', notes: `用户在对话中明确授权修复历史状态（${proof.source.message_id}）；未声称网页点击或完整试听`, heard: { duration_sec: duration, windows: [], coverage_ratio: 0 } }, { kind: 'human', surface: 'codex_conversation', identity: SONG_CONVERSATION_ACCEPTANCE_IDENTITY, authorization });
  }

  private async createWithActor(songId: string, versionId: string, raw: unknown, actor: SongHumanAcceptanceActor): Promise<SongHumanAcceptance> {
    this.ready();
    const parsed = CreateSongHumanAcceptanceInput.safeParse(raw);
    if (!parsed.success) throw new PlatformError("VALIDATION_FAILED",
      parsed.error.issues.map(issue => `${issue.path.join(".")}: ${issue.message}`).join("; "),
      "请求体只允许 candidate、audio_role、decision、notes、reasons、heard；不认可必须带至少一个原因。", 400);
    const input = parsed.data;
    const version = new SongService(this.runtime).getVersion(songId, versionId);
    this.assertActive(version.project_id);
    const { candidate, audio_role } = input;
    if (!version.assets.some(asset => asset.role === audio_role && asset.material_id === candidate.material_id && asset.sha256 === candidate.sha256))
      throw new PlatformError("GRAPH_INVALID", "确认候选不是该版本中对应角色的音频", "使用该版本内 audio 或 master 资产的准确 ID 与 SHA。", 422);
    const material = this.runtime.getMaterialV2(candidate.material_id);
    if ((material.project_id !== null && material.project_id !== version.project_id) || material.sha256 !== candidate.sha256 ||
      material.type_id !== "audio" || !material.mime_type.startsWith("audio/"))
      throw new PlatformError("GRAPH_CONFLICT", "确认候选素材身份与版本记录不一致", "恢复与版本一致的真实音频素材。", 409);
    let bytes: Buffer;
    try { bytes = this.runtime.readMaterialV2Bytes(candidate.material_id).bytes; }
    catch { throw new PlatformError("TASK_NOT_FOUND", "确认候选音频字节不可读取", "恢复素材对象后重试。", 404); }
    if (bytes.length !== material.size_bytes || sha(bytes) !== candidate.sha256)
      throw new PlatformError("GRAPH_CONFLICT", "确认候选音频实际字节与 SHA 不一致", "恢复与登记 SHA 一致的真实音频字节。", 409);
    const duration = await this.candidateDuration(material);
    if (Math.abs(input.heard.duration_sec - duration) > DURATION_TOLERANCE_SEC)
      throw new PlatformError("VALIDATION_FAILED", `收听时长 ${input.heard.duration_sec}s 与候选音频时长 ${duration}s 不一致`, "由页面播放器记录实际候选音频的时长。", 422);

    // No awaited work below: the material row and the acceptance row commit together.
    return this.runtime.getStore().transaction(() => {
      this.assertActive(version.project_id);
      const now = new Date().toISOString();
      const last = (this.db.prepare("SELECT MAX(created_at) AS at FROM song_human_acceptances WHERE version_id=?").get(versionId) as { at: string | null }).at;
      // created_at strictly increases per version so "latest" never depends on rowid ties.
      const created_at = last && last >= now ? new Date(Date.parse(last) + 1).toISOString() : now;
      const payload = SongHumanAcceptancePayload.parse({
        acceptance_id: `songhacc_${randomUUID()}`, song_id: songId, version_id: versionId, project_id: version.project_id,
        candidate: { material_id: candidate.material_id, sha256: candidate.sha256 }, audio_role, decision: input.decision,
        notes: input.notes ? input.notes : null, ...(input.reasons?.length ? { reasons: input.reasons } : {}), heard: input.heard, actor, created_at,
      });
      const body = Buffer.from(canonicalSongJson(payload), "utf8");
      // CAS bytes may be orphaned if the transaction rolls back; the row never exists without its material.
      const staged = this.runtime.stageMaterial({ project_id: version.project_id, type_id: "structured-data", mime_type: SONG_HUMAN_ACCEPTANCE_MIME,
        retention_class: "durable", bytes_base64: body.toString("base64"),
        metadata_json: { song_human_acceptance_id: payload.acceptance_id, song_id: songId, version_id: versionId, decision: payload.decision } });
      const committed = this.runtime.commitStagedMaterial(staged);
      this.db.prepare(`INSERT INTO song_human_acceptances (acceptance_id,song_id,version_id,project_id,candidate_material_id,candidate_sha256,
        audio_role,decision,notes,reasons_json,heard_json,actor_json,material_id,material_sha256,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(payload.acceptance_id, songId, versionId, payload.project_id, payload.candidate.material_id, payload.candidate.sha256,
          payload.audio_role, payload.decision, payload.notes, payload.reasons ? JSON.stringify(payload.reasons) : null, canonicalSongJson(payload.heard), canonicalSongJson(payload.actor),
          committed.material_id, committed.sha256, payload.created_at);
      return SongHumanAcceptance.parse({ ...payload, material: { material_id: committed.material_id, sha256: committed.sha256 } });
    });
  }

  /** All acceptances of a version in creation order; each is re-verified against its immutable material. */
  // Only the current pipeline read supplies a version already validated by SongService.
  list(songId: string, versionId: string, verifiedVersion?: SongVersion): SongHumanAcceptance[] {
    this.ready();
    if (verifiedVersion?.song_id !== songId || verifiedVersion.version_id !== versionId) new SongService(this.runtime).getVersion(songId, versionId);
    return (this.db.prepare("SELECT * FROM song_human_acceptances WHERE song_id=? AND version_id=? ORDER BY created_at, rowid")
      .all(songId, versionId) as Row[]).map(row => this.record(row));
  }

  /** Latest acceptance for (version, candidate) across roles, or null. Phase 2 requires it to be an approve. */
  latest(versionId: string, candidate: SongMaterialIdentity): SongHumanAcceptance | null {
    this.ready();
    const row = this.db.prepare(`SELECT * FROM song_human_acceptances WHERE version_id=? AND candidate_material_id=? AND candidate_sha256=?
      ORDER BY created_at DESC, rowid DESC LIMIT 1`).get(versionId, candidate.material_id, candidate.sha256) as Row | undefined;
    return row ? this.record(row) : null;
  }

  /** The verdict on a song's CURRENT finalization (GET /songs/:song_id/finalization/human-acceptance-check): does a valid user acceptance back it? The rule itself is
   * checkFinalizationHumanAcceptance, the same one SongService.humanAcceptance applies when a finalization is written; this only reads the finalization and states
   * the verdict, with every problem in release-report wording. `query` names what the asker believes the finalization is; a difference is a problem. Read-only. */
  checkFinalization(songId: string, query: SongHumanAcceptanceCheckQuery): SongHumanAcceptanceCheck {
    const songs = new SongService(this.runtime), song = songs.get(songId), finalization = song.finalization;
    const verdict = (problems: string[], extra: Partial<SongHumanAcceptanceCheck> = {}): SongHumanAcceptanceCheck => SongHumanAcceptanceCheck.parse({
      schema: SONG_HUMAN_ACCEPTANCE_CHECK_SCHEMA, ok: problems.length === 0, problems, song_id: songId,
      version_id: finalization?.version_id ?? null, candidate: finalization ? { material_id: finalization.candidate.material_id, sha256: finalization.candidate.sha256 } : null,
      audio_role: finalization?.audio_role ?? null, acceptance_id: finalization?.human_acceptance_id ?? null, reviewer: null, latest: null, ...extra });
    if (!finalization || !song.finalized_version_id) return verdict(["歌曲尚未定稿；须用户在歌曲流水线页面认可并以kind=human定稿"]);
    const problems: string[] = [];
    if (song.finalized_version_id !== finalization.version_id) problems.push("定稿记录的version_id与定稿版本不一致");
    if (query.version_id !== undefined && query.version_id !== finalization.version_id)
      problems.push(`定稿版本不是所问版本（定稿为${finalization.version_id}，所问${query.version_id}）`);
    if (query.material_id !== undefined && (query.material_id !== finalization.candidate.material_id || query.sha256 !== finalization.candidate.sha256))
      problems.push("定稿候选与所问候选（素材ID/SHA）不一致");
    if (query.audio_role !== undefined && query.audio_role !== finalization.audio_role)
      problems.push(`定稿audio_role是${finalization.audio_role}，与所问角色${query.audio_role}不一致`);
    if (finalization.kind !== "human" || !finalization.human_acceptance_id) return verdict([...problems, "定稿不是kind=human或缺少human_acceptance_id；Agent定稿不能发行"]);
    let version: SongVersion;
    try { version = songs.getVersion(songId, finalization.version_id); }
    catch (error) { return verdict([...problems, `定稿版本不可读取：${error instanceof Error ? error.message : String(error)}`]); }
    const check = checkFinalizationHumanAcceptance(this.runtime, version, { human_acceptance_id: finalization.human_acceptance_id, candidate: finalization.candidate, audio_role: finalization.audio_role });
    return verdict([...problems, ...check.problems], { reviewer: check.ok && !problems.length ? check.reviewer : null, latest: check.latest });
  }

  private record(row: Row): SongHumanAcceptance {
    const inspected = inspectAcceptanceRow(this.runtime, row, () => new SongService(this.runtime).getVersion(row.song_id, row.version_id));
    if (inspected.findings.length || !inspected.payload) throw inspected.findings[0]?.refusal ?? new PlatformError("GRAPH_CONFLICT", "真人确认表行已损坏", "确认记录只追加不改写；从备份恢复原素材与表行。", 409);
    return SongHumanAcceptance.parse({ ...inspected.payload, material: { material_id: row.material_id, sha256: row.material_sha256 } });
  }
}
