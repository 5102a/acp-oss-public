/**
 * The human-acceptance rule, written once (music gate spec W0 section 2 R2 and section 6 item 2).
 *
 * A commercial or native song is finalized kind 'human' and names the LATEST page acceptance of (version, candidate); that record must be an approve for this song, version, project and
 * audio role, written by the page's fixed actor (or a verified conversation authorization), with its table row and its immutable material body intact. Three callers share this module:
 *   - SongService.humanAcceptance applies it when a finalization is written and refuses with the first finding's `refusal` (the error codes and messages finalization has always used);
 *   - SongHumanAcceptanceService.record applies the row-integrity part to every acceptance it reads;
 *   - GET /songs/:song_id/finalization/human-acceptance-check returns every finding's `problem` to the release gate, which reads the Runtime's verdict instead of re-implementing the rule.
 * Nothing here throws for a bad record: a problem is a finding. Each finding carries two wordings of the same fact, the release-report wording (`problem`, Chinese, shown in release
 * reports) and the error a finalization is refused with (`refusal`).
 */
import { createHash } from "node:crypto";
import {
  PlatformError, SONG_CONVERSATION_ACCEPTANCE_IDENTITY, SONG_HUMAN_ACCEPTANCE_ACTOR, SONG_HUMAN_ACCEPTANCE_MIME, SongHumanAcceptancePayload,
  type SongHumanAcceptanceCheckLatest, type SongMaterialIdentity, type SongVersion,
} from "@acp/contract";
import type { RuntimeService } from "../store.ts";
import { verifyConversationStateRepair } from "./song-conversation-authorization.ts";
import { canonicalSongJson } from "./song-service.ts";

export type AcceptanceRow = { acceptance_id: string; song_id: string; version_id: string; project_id: string; candidate_material_id: string;
  candidate_sha256: string; audio_role: string; decision: string; notes: string | null; reasons_json: string | null; heard_json: string; actor_json: string;
  material_id: string; material_sha256: string; created_at: string };

/** One reason an acceptance, or the finalization citing it, is not valid. */
export interface AcceptanceFinding {
  /** Release-report wording (Chinese). */
  problem: string;
  /** What a finalization is refused with for this reason. */
  refusal: PlatformError;
}
export interface AcceptanceInspection {
  findings: AcceptanceFinding[];
  /** The record as the table row states it; null when the row did not fit the contract. */
  payload: SongHumanAcceptancePayload | null;
  actor: Record<string, unknown> | null;
  heard: Record<string, unknown> | null;
}

const FIX_RESTORE = "确认记录只追加不改写；从备份恢复原素材与表行。";
const FIX_RELISTEN = "请用户在歌曲流水线页面重新试听并认可当前候选；定稿只引用该候选最新的认可记录。";
const SCOPE_MESSAGE = "页面确认的歌曲、版本、项目、候选或音频角色与本次定稿不一致";
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const damaged = (message: string) => new PlatformError("GRAPH_CONFLICT", message, FIX_RESTORE, 409);
const conflict = (message: string) => new PlatformError("GRAPH_CONFLICT", message, FIX_RELISTEN, 409);
const platformError = (error: unknown, fallback: string): PlatformError =>
  error instanceof PlatformError ? error : damaged(`${fallback}：${error instanceof Error ? error.message : String(error)}`);
const reason = (error: unknown) => error instanceof Error ? error.message : String(error);

/**
 * Everything wrong with ONE stored acceptance, whatever finalization cites it: the row's columns, the actor, the immutable material body and, for a conversation acceptance, its
 * authorization. `versionOf` resolves the version a conversation authorization is checked against (only called for such a record). Findings come in the order a read refuses them:
 * row, material, conversation proof.
 */
export function inspectAcceptanceRow(runtime: RuntimeService, row: AcceptanceRow, versionOf: () => SongVersion): AcceptanceInspection {
  const findings: AcceptanceFinding[] = [];
  const add = (problem: string, refusal: PlatformError) => { findings.push({ problem, refusal }); };
  const tableRow = () => damaged("真人确认表行已损坏");
  const mismatch = () => damaged("真人确认素材与表行不一致");

  // ---- the row's own columns ----
  let actor: unknown, heard: unknown, reasons: unknown;
  try { actor = JSON.parse(row.actor_json); heard = JSON.parse(row.heard_json); reasons = row.reasons_json ? JSON.parse(row.reasons_json) : undefined; }
  catch { add("确认记录的actor/heard/reasons不是有效JSON", tableRow()); return { findings, payload: null, actor: null, heard: null }; }
  if (!isRecord(actor) || !isRecord(heard)) { add("确认记录的actor/heard不是对象", tableRow()); return { findings, payload: null, actor: null, heard: null }; }
  let authorization: SongMaterialIdentity | null = null, actorFlagged = false;
  if (actor.surface === "codex_conversation") {
    const proof = actor.authorization;
    if (Object.keys(actor).sort().join(",") !== "authorization,identity,kind,surface" || actor.kind !== "human" || actor.identity !== SONG_CONVERSATION_ACCEPTANCE_IDENTITY
      || !isRecord(proof) || Object.keys(proof).sort().join(",") !== "material_id,sha256" || typeof proof.material_id !== "string" || typeof proof.sha256 !== "string") {
      add("对话授权不可核验：确认记录的actor字段不符", tableRow()); actorFlagged = true;
    } else authorization = { material_id: proof.material_id, sha256: proof.sha256 };
  } else if (canonicalSongJson(actor) !== canonicalSongJson(SONG_HUMAN_ACCEPTANCE_ACTOR)) {
    add("确认记录的actor不是歌曲流水线页面的固定真人身份", tableRow()); actorFlagged = true;
  }
  const parsed = SongHumanAcceptancePayload.safeParse({
    acceptance_id: row.acceptance_id, song_id: row.song_id, version_id: row.version_id, project_id: row.project_id,
    candidate: { material_id: row.candidate_material_id, sha256: row.candidate_sha256 }, audio_role: row.audio_role,
    decision: row.decision, notes: row.notes, ...(row.reasons_json ? { reasons } : {}), heard, actor, created_at: row.created_at,
  });
  const payload = parsed.success ? parsed.data : null;
  if (!parsed.success) {
    const others = parsed.error.issues.filter(issue => issue.path[0] !== "actor");
    if (others.length) add(`确认记录表行不符合契约：${others.map(issue => `${issue.path.join(".")}: ${issue.message}`).join("; ")}`, tableRow());
    else if (!actorFlagged) add("确认记录的actor不符合契约", tableRow());
  }

  // ---- the immutable material body ----
  let material: ReturnType<RuntimeService["getMaterialV2"]> | null = null;
  try { material = runtime.getMaterialV2(row.material_id); }
  catch (error) { add(`确认素材不可核验：素材记录不可读取：${row.material_id}`, platformError(error, "真人确认素材不可读取")); }
  if (material) {
    let bytes: Buffer | null = null;
    try { bytes = runtime.readMaterialV2Bytes(row.material_id).bytes; }
    catch { add(`确认素材不可核验：素材真实字节缺失：${row.material_id}`, damaged("真人确认素材字节不可读取")); }
    let sound = bytes !== null;
    if (material.sha256 !== row.material_sha256 || material.project_id !== row.project_id) { add(`确认素材不可核验：素材身份、摘要或项目归属不一致：${row.material_id}`, mismatch()); sound = false; }
    if (material.mime_type !== SONG_HUMAN_ACCEPTANCE_MIME) { add(`确认素材不可核验：素材MIME不是${SONG_HUMAN_ACCEPTANCE_MIME}`, mismatch()); sound = false; }
    if (bytes && (bytes.length !== material.size_bytes || sha(bytes) !== row.material_sha256)) { add(`确认素材不可核验：素材真实字节摘要不符：${row.material_id}`, mismatch()); sound = false; }
    if (sound && bytes) {
      let body: unknown;
      try { body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
      catch (error) { add(`确认素材不可核验：载荷不是有效JSON（${reason(error)}）`, mismatch()); body = undefined; }
      if (body !== undefined) {
        const expected: Record<string, unknown> = { acceptance_id: row.acceptance_id, song_id: row.song_id, version_id: row.version_id, project_id: row.project_id,
          candidate: { material_id: row.candidate_material_id, sha256: row.candidate_sha256 }, audio_role: row.audio_role, decision: row.decision, notes: row.notes,
          heard, actor, created_at: row.created_at, ...(row.reasons_json ? { reasons } : {}) };
        const keys = (value: Record<string, unknown>) => Object.keys(value).sort().join(",");
        if (!isRecord(body) || keys(body) !== keys(expected)) add("确认素材载荷字段集合与表行不一致", mismatch());
        else {
          const changed = Object.keys(expected).filter(key => canonicalSongJson(body[key]) !== canonicalSongJson(expected[key])).sort();
          if (changed.length) add(`确认素材载荷与表行不一致：${changed.join("、")}`, mismatch());
          else if (payload && bytes.toString("utf8") !== canonicalSongJson(payload)) add("确认素材载荷不是规范JSON序列化（与表行重新序列化的字节不一致）", mismatch());
        }
      }
    }
  }

  // ---- a conversation acceptance is only as good as the authorization it names ----
  if (authorization) {
    let proof: ReturnType<typeof verifyConversationStateRepair> | null = null;
    try { proof = verifyConversationStateRepair(runtime, versionOf(), authorization); }
    catch (error) { add(`对话授权不可核验：${reason(error)}`, platformError(error, "对话授权不可核验")); }
    if (proof && (proof.target.candidate.material_id !== row.candidate_material_id || proof.target.candidate.sha256 !== row.candidate_sha256 || proof.target.audio_role !== row.audio_role
      || row.decision !== "approve" || heard.coverage_ratio !== 0 || !Array.isArray(heard.windows) || heard.windows.length))
      add("对话授权不可核验：授权来源、当前版本、母带或零试听事实不符", damaged("对话授权不能变成其他候选、否决或虚构试听记录"));
  }
  return { findings, payload, actor, heard };
}

/** What a finalization claims about its acceptance: the cited record, and the candidate and role it finalizes. */
export interface FinalizationAcceptanceSubject { human_acceptance_id: string; candidate: SongMaterialIdentity; audio_role: string }
export interface FinalizationAcceptanceCheck {
  ok: boolean;
  findings: AcceptanceFinding[];
  /** Release-report wording of every finding, in order. */
  problems: string[];
  /** The cited acceptance (the finalization's own claim). */
  acceptance_id: string | null;
  /** actor.identity of the acceptance; only when ok. */
  reviewer: string | null;
  /** The latest acceptance of the candidate as stored, valid or not. */
  latest: SongHumanAcceptanceCheckLatest | null;
}

/**
 * Is `subject` backed by the LATEST acceptance of (version, candidate)? That record must be the cited one, an approve, in the finalized role, of this song, version and project, and
 * every integrity check of inspectAcceptanceRow must pass. Never throws for a bad record; collects every problem.
 */
export function checkFinalizationHumanAcceptance(runtime: RuntimeService, version: SongVersion, subject: FinalizationAcceptanceSubject): FinalizationAcceptanceCheck {
  const db = runtime.getStore().db;
  const result = (findings: AcceptanceFinding[], latest: SongHumanAcceptanceCheckLatest | null, reviewer: string | null): FinalizationAcceptanceCheck => ({
    ok: findings.length === 0, findings, problems: findings.map(finding => finding.problem), acceptance_id: subject.human_acceptance_id, reviewer: findings.length === 0 ? reviewer : null, latest });
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='song_human_acceptances'").get())
    return result([{ problem: "Runtime库没有song_human_acceptances表（迁移0042之前的旧库），无法核对页面真人确认",
      refusal: new PlatformError("ADAPTER_UNAVAILABLE", "真人确认持久层未迁移", "应用版本化迁移 0042 后使用真人确认接口。", 503) }], null, null);
  // Latest over every record of (version, material, sha) whatever its role; the role must then equal the finalized one, which is stricter than filtering by role.
  const row = db.prepare(`SELECT * FROM song_human_acceptances WHERE version_id=? AND candidate_material_id=? AND candidate_sha256=?
    ORDER BY created_at DESC, rowid DESC LIMIT 1`).get(version.version_id, subject.candidate.material_id, subject.candidate.sha256) as AcceptanceRow | undefined;
  if (!row) return result([{ problem: "该版本候选没有任何页面真人确认记录", refusal: conflict("该候选没有歌曲流水线页面的真人确认记录") }], null, null);
  const inspection = inspectAcceptanceRow(runtime, row, () => version);
  const findings = [...inspection.findings];
  const add = (problem: string, message: string) => { findings.push({ problem, refusal: conflict(message) }); };
  if (row.acceptance_id !== subject.human_acceptance_id)
    add(`定稿引用的human_acceptance_id不是该候选最新的一条确认（最新为${row.acceptance_id}）`, `定稿引用的确认不是该候选最新的一条（最新为 ${row.acceptance_id}）`);
  if (row.decision !== "approve") add(`该候选最新的页面确认是${row.decision}，不是approve`, "该候选最新的页面确认是否决，不能定稿");
  if (row.audio_role !== subject.audio_role) add(`该候选最新的页面确认角色是${row.audio_role}，与定稿audio_role不一致`, SCOPE_MESSAGE);
  if (row.song_id !== version.song_id || row.version_id !== version.version_id || row.project_id !== version.project_id) add("确认记录的歌曲/版本/项目与定稿不一致", SCOPE_MESSAGE);
  const coverage = inspection.heard?.coverage_ratio, surface = inspection.actor?.surface, identity = inspection.actor?.identity;
  const latest: SongHumanAcceptanceCheckLatest = { acceptance_id: row.acceptance_id, decision: row.decision, audio_role: row.audio_role, created_at: row.created_at,
    coverage_ratio: typeof coverage === "number" && Number.isFinite(coverage) ? coverage : null, decision_source: typeof surface === "string" ? surface : null };
  return result(findings, latest, typeof identity === "string" ? identity : null);
}
