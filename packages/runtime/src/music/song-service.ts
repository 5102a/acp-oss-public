import { createHash, randomUUID } from "node:crypto";
import {
  CreateSongInput, CreateSongVersionInput, FinalizeSongVersionInput, PlatformError,
  SelectSongVersionInput, Song, SongEvent, SongFinalization, SongVersion, type SongAcceptance, type SongAssetReference,
  type SongFinalizationDerivation, type SongMaterialIdentity, SONG_MIN_DURATION_SECONDS, SONG_MAX_DURATION_SECONDS,
} from "@acp/contract";
import type { Store } from "../db.ts";
import type { RuntimeService } from "../store.ts";
import { assertMusicLyricsFinalization, assertMusicLyricsFinalizationAsync } from "./lyrics-fidelity-service.ts";
import { assertRestoredSongReady, importedHistory } from "./song-import-history.ts";
import { checkFinalizationHumanAcceptance } from "./song-human-acceptance-check.ts";
import { NATIVE_COMFY_CLOUD_IDS, NATIVE_COMFY_PROMPT_SHA256S } from './native-comfy-yue2-source-proof.ts';

/** Stable JSON for key-order independent idempotency and immutable content checks. */
export function canonicalSongJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalSongJson).join(",")}]`;
  if (value !== null && typeof value === "object") return `{${Object.entries(value).sort(([a], [b]) => a.localeCompare(b))
    .map(([key, item]) => `${JSON.stringify(key)}:${canonicalSongJson(item)}`).join(",")}}`;
  const result = JSON.stringify(value);
  if (result === undefined) throw new PlatformError("VALIDATION_FAILED", "歌曲快照包含无法序列化的值", "使用 JSON 数据。", 400);
  return result;
}
const digest = (value: unknown) => createHash("sha256").update(canonicalSongJson(value)).digest("hex");
type SongRow = { song_id: string; project_id: string; brief_json: string; selected_version_id: string | null;
  finalized_version_id: string | null; finalization_json: string | null; revision: number; created_at: string; updated_at: string };
type VersionRow = { version_id: string; song_id: string; project_id: string; version: number; parent_version_id: string | null;
  payload_json: string; content_sha256: string; created_at: string };
export type SongSnapshot = { song: Song; versions: SongVersion[] };
const verifiedVersions = new WeakMap<Store, Map<string, { row: string; value: SongVersion }>>();

/** Songs own references and snapshots only. Schema creation belongs to migration 0019. */
export class SongService {
  private readonly store: Store;
  constructor(private readonly runtime: RuntimeService) { this.store = runtime.getStore(); }

  private ready(): void {
    if (!this.store.hasTable('song_versions'))
      throw new PlatformError("ADAPTER_UNAVAILABLE", "歌曲版本持久层未迁移", "应用版本化迁移 0019 后使用歌曲 API。", 503);
  }
  private assertProject(projectId: string): void {
    const project = this.runtime.getProject(projectId);
    if (project.status !== "active") throw new PlatformError("TASK_NOT_RUNNABLE", "歌曲所属项目不是活动状态", "恢复项目后再修改歌曲。", 409);
  }
  private songRow(songId: string): SongRow {
    this.ready();
    const row = this.store.db.prepare("SELECT * FROM songs WHERE song_id=?").get(songId) as SongRow | undefined;
    if (!row) throw new PlatformError("TASK_NOT_FOUND", "歌曲不存在", "使用创建歌曲返回的 song_id。", 404);
    return row;
  }
  private song(row: SongRow): Song {
    return Song.parse({ song_id: row.song_id, project_id: row.project_id, brief: JSON.parse(row.brief_json),
      selected_version_id: row.selected_version_id, finalized_version_id: row.finalized_version_id,
      finalization: row.finalization_json ? JSON.parse(row.finalization_json) : null,
      revision: row.revision, created_at: row.created_at, updated_at: row.updated_at });
  }
  private version(row: VersionRow): SongVersion {
    let cache = verifiedVersions.get(this.store);
    if (!cache) { cache = new Map(); verifiedVersions.set(this.store, cache); }
    const raw = JSON.stringify(row), known = cache.get(row.version_id);
    if (known?.row === raw) return structuredClone(known.value);
    const payload = JSON.parse(row.payload_json) as Record<string, unknown>;
    if (digest(payload) !== row.content_sha256 || payload.parent_version_id !== row.parent_version_id)
      throw new PlatformError("GRAPH_CONFLICT", "歌曲版本快照内容已损坏", "从备份恢复版本；禁止原地改写。", 409);
    const value = SongVersion.parse({ ...payload, version_id: row.version_id, song_id: row.song_id, project_id: row.project_id,
      version: row.version, content_sha256: row.content_sha256, created_at: row.created_at });
    // Compare every stored column on each read; clones keep callers from mutating the verified snapshot.
    cache.set(row.version_id, { row: raw, value });
    if (cache.size > 128) cache.delete(cache.keys().next().value!);
    return structuredClone(value);
  }
  private event(songId: string, revision: number, kind: "created" | "version_created" | "selected" | "finalized", versionId: string | null,
    detail: Record<string, unknown>, at: string): string {
    const eventId = `songev_${randomUUID()}`;
    this.store.db.prepare("INSERT INTO song_events (event_id,song_id,revision,kind,version_id,detail_json,created_at) VALUES (?,?,?,?,?,?,?)")
      .run(eventId, songId, revision, kind, versionId, JSON.stringify(detail), at);
    return eventId;
  }

  /** The native Comfy YuE2 source proof binds the only Song of its Project. Once that project holds a native candidate (marker, pinned prompt or pinned
   * cloud workflow) or a native execution, a second Song would break the closure; ordinary multi-song projects are unaffected. Callers that write
   * other records before creating the Song may ask first. */
  assertMayAddSong(projectId: string): void {
    if (!this.store.db.prepare("SELECT 1 FROM songs WHERE project_id=? LIMIT 1").get(projectId)) return;
    const clouds = NATIVE_COMFY_CLOUD_IDS;
    const native = (value: unknown) => Boolean(value && typeof value === "object" && !Array.isArray(value)) && (() => {
      const params = value as Record<string, unknown>;
      return params.native_comfy_yue2_binding_id !== undefined || params.instrumental_yue2_binding_id !== undefined || NATIVE_COMFY_PROMPT_SHA256S.includes(params.expected_provider_prompt_sha256 as never)
        || clouds.includes(String(params.runninghub_workflow_id ?? ""));
    })();
    const pointer = this.store.getGraphPointer(projectId), revision = pointer ? this.store.getGraphRevision(projectId, pointer.current_revision) : undefined;
    const nodes = revision ? ((JSON.parse(revision.graph_json) as { nodes?: Array<{ params?: unknown; config?: unknown }> }).nodes ?? []) : [];
    const executed = this.store.db.prepare(`SELECT 1 FROM graph_provider_tasks p JOIN graph_node_runs r ON r.node_run_id=p.node_run_id WHERE r.project_id=?
      AND CASE WHEN json_valid(p.receipt_json) THEN json_extract(p.receipt_json,'$.provider_prompt_sha256') END IN (?,?) LIMIT 1`).get(projectId, ...NATIVE_COMFY_PROMPT_SHA256S);
    if (executed || nodes.some(node => native(node.params) || native(node.config)))
      throw new PlatformError("GRAPH_CONFLICT", "项目已有原生Comfy YuE2候选或执行，按来源证明只能保留这一首歌", "在新项目中创建其他歌曲；已有歌曲与任务保持不变。", 409);
  }

  get(songId: string): Song { return this.song(this.songRow(songId)); }
  list(projectId: string): Song[] {
    this.ready(); this.runtime.getProject(projectId);
    return (this.store.db.prepare("SELECT * FROM songs WHERE project_id=? ORDER BY rowid").all(projectId) as SongRow[]).map(row => this.song(row));
  }
  /** Read-only list snapshots; a corrupt song stays isolated and every version keeps the same integrity checks. */
  readSnapshots(songIds: readonly string[]): Map<string, SongSnapshot | Error> {
    const result = new Map<string, SongSnapshot | Error>();
    let songRows: SongRow[], versionRows: VersionRow[];
    try {
      this.ready();
      if (!songIds.length) return result;
      const ids = JSON.stringify(songIds);
      songRows = this.store.db.prepare('SELECT * FROM songs WHERE song_id IN (SELECT value FROM json_each(?))').all(ids) as SongRow[];
      versionRows = this.store.db.prepare('SELECT * FROM song_versions WHERE song_id IN (SELECT value FROM json_each(?)) ORDER BY song_id,version').all(ids) as VersionRow[];
    } catch (error) {
      for (const songId of songIds) result.set(songId, error instanceof Error ? error : new Error(String(error)));
      return result;
    }
    const songs = new Map(songRows.map(row => [row.song_id, row]));
    const versions = new Map<string, VersionRow[]>();
    for (const row of versionRows) {
      const rows = versions.get(row.song_id) ?? []; rows.push(row); versions.set(row.song_id, rows);
    }
    for (const songId of songIds) {
      try {
        const row = songs.get(songId);
        result.set(songId, { song: row ? this.song(row) : this.get(songId), versions: (versions.get(songId) ?? []).map(row => this.version(row)) });
      } catch (error) { result.set(songId, error instanceof Error ? error : new Error(String(error))); }
    }
    return result;
  }
  create(projectId: string, raw: unknown): Song {
    this.ready(); this.assertProject(projectId);
    const input = CreateSongInput.parse(raw), requestHash = digest(input);
    return this.store.transaction(() => {
      const old = this.store.db.prepare("SELECT * FROM songs WHERE project_id=? AND idempotency_key=?").get(projectId, input.idempotency_key) as (SongRow & { request_sha256: string }) | undefined;
      if (old) {
        if (old.request_sha256 !== requestHash) throw new PlatformError("GRAPH_CONFLICT", "歌曲幂等键已绑定其他请求", "同一请求使用原键，修改内容使用新键。", 409);
        return this.song(old);
      }
      this.assertMayAddSong(projectId);
      const at = new Date().toISOString(), songId = `song_${randomUUID()}`;
      this.store.db.prepare("INSERT INTO songs (song_id,project_id,idempotency_key,request_sha256,brief_json,revision,created_at,updated_at) VALUES (?,?,?,?,?,0,?,?)")
        .run(songId, projectId, input.idempotency_key, requestHash, JSON.stringify(input.brief), at, at);
      this.event(songId, 0, "created", null, {}, at);
      return this.get(songId);
    });
  }
  getVersion(songId: string, versionId: string): SongVersion {
    this.songRow(songId);
    const row = this.store.db.prepare("SELECT * FROM song_versions WHERE song_id=? AND version_id=?").get(songId, versionId) as VersionRow | undefined;
    if (!row) throw new PlatformError("TASK_NOT_FOUND", "歌曲版本不存在或不属于该歌曲", "使用该歌曲实际返回的 version_id。", 404);
    return this.version(row);
  }
  listVersions(songId: string): SongVersion[] {
    this.songRow(songId);
    return (this.store.db.prepare("SELECT * FROM song_versions WHERE song_id=? ORDER BY version").all(songId) as VersionRow[]).map(row => this.version(row));
  }

  private verifyReference(projectId: string, ref: SongMaterialIdentity, role?: SongAssetReference["role"]): void {
    const material = this.runtime.getMaterialV2(ref.material_id);
    if (material.project_id !== null && material.project_id !== projectId)
      throw new PlatformError("GRAPH_INVALID", "歌曲引用了其他项目素材", "将素材显式导入当前项目或使用全局素材。", 422);
    if (material.sha256 !== ref.sha256) throw new PlatformError("GRAPH_CONFLICT", "歌曲素材 SHA 与登记记录不匹配", "使用真实素材 ID 与内容 SHA。", 409);
    let bytes: Buffer;
    try { bytes = this.runtime.readMaterialV2Bytes(ref.material_id).bytes; }
    catch { throw new PlatformError("TASK_NOT_FOUND", "歌曲素材字节不可读取", "恢复素材对象后重试。", 404); }
    if (!bytes.length || bytes.length !== material.size_bytes || createHash("sha256").update(bytes).digest("hex") !== ref.sha256)
      throw new PlatformError("GRAPH_CONFLICT", "歌曲素材对象内容或长度不匹配", "恢复与登记 SHA 一致的真实素材字节。", 409);
    if (role && ["audio", "original_audio", "stem", "master", "voice_reference"].includes(role) &&
      (material.type_id !== "audio" || !material.mime_type.startsWith("audio/")))
      throw new PlatformError("GRAPH_INVALID", "音频角色必须引用真实音频类型素材", "绑定音频素材；MIDI 和计划不是音频。", 422);
    if (role === "cover" && material.type_id !== "image") throw new PlatformError("GRAPH_INVALID", "封面必须引用图片素材", "绑定图片素材。", 422);
    if (role === "midi" && !((material.mime_type === "audio/midi" || material.mime_type === "audio/x-midi" || material.mime_type === "application/x-midi") && bytes.subarray(0, 4).toString() === "MThd"))
      throw new PlatformError("GRAPH_INVALID", "MIDI 角色需要带 MThd 文件头的 MIDI 素材", "登记真实 MIDI 文件与 MIME。", 422);
    if (role && ["plan", "manifest", "qc_report", "license_evidence"].includes(role) && material.type_id !== "structured-data")
      throw new PlatformError("GRAPH_INVALID", "文档角色必须引用结构化素材", "登记对应文档素材。", 422);
  }
  validateVersionAssets(version: SongVersion): void {
    const seen = new Set<string>();
    const generic = (ref: SongMaterialIdentity) => {
      const key = `${ref.material_id}:${ref.sha256}`;
      if (!seen.has(key)) { this.verifyReference(version.project_id, ref); seen.add(key); }
    };
    for (const asset of version.assets) {
      this.verifyReference(version.project_id, asset, asset.role);
      for (const source of asset.source_refs) generic(source);
    }
    for (const ref of version.lyrics?.source_refs ?? []) generic(ref);
    for (const snapshot of version.license_snapshots) {
      for (const ref of [...snapshot.applies_to, ...snapshot.evidence_refs]) generic(ref);
    }
    const subject = version.usage.subject;
    if (subject.subject_id) {
      const query = subject.subject_version === undefined
        ? this.store.db.prepare("SELECT 1 FROM subjects WHERE subject_id=?").get(subject.subject_id)
        : this.store.db.prepare("SELECT 1 FROM subject_versions WHERE subject_id=? AND version=?").get(subject.subject_id, subject.subject_version);
      if (!query) throw new PlatformError("TASK_NOT_FOUND", "使用主体引用不存在", "绑定实际主体和固定版本。", 404);
    }
  }

  createVersion(songId: string, raw: unknown): SongVersion {
    const song = this.songRow(songId); this.assertProject(song.project_id);
    const input = CreateSongVersionInput.parse(raw), { idempotency_key: key, ...payload } = input;
    const requestHash = digest(input);
    const old = this.store.db.prepare("SELECT * FROM song_versions WHERE song_id=? AND idempotency_key=?").get(songId, key) as (VersionRow & { request_sha256: string }) | undefined;
    if (old) {
      if (old.request_sha256 !== requestHash) throw new PlatformError("GRAPH_CONFLICT", "歌曲版本幂等键已绑定其他内容", "变更创建新版本，禁止覆盖原版本。", 409);
      const version = this.version(old); this.validateVersionAssets(version); return version;
    }
    if(payload.assets.some(asset=>["audio","original_audio","master"].includes(asset.role)&&importedHistory(this.runtime,"materials_v2",asset.material_id))) throw new PlatformError("TASK_NOT_RUNNABLE","历史音频不能通过新版本身份跳过恢复门禁","再验原历史版本；新音乐执行需真实新产物，不复制旧回执为新推理。",409);
    if (payload.parent_version_id) this.getVersion(songId, payload.parent_version_id);
    const at = new Date().toISOString(), versionId = `songver_${randomUUID()}`, contentHash = digest(payload);
    // Real bytes are checked before holding SQLite's write lock.
    const proposed = SongVersion.parse({ ...payload, version_id: versionId, song_id: songId, project_id: song.project_id,
      version: 1, content_sha256: contentHash, created_at: at });
    this.validateVersionAssets(proposed);
    return this.store.transaction(() => {
      const duplicate = this.store.db.prepare("SELECT * FROM song_versions WHERE song_id=? AND idempotency_key=?").get(songId, key) as (VersionRow & { request_sha256: string }) | undefined;
      if (duplicate) {
        if (duplicate.request_sha256 !== requestHash) throw new PlatformError("GRAPH_CONFLICT", "歌曲版本幂等键冲突", "使用新键创建变更版本。", 409);
        return this.version(duplicate);
      }
      const number = (this.store.db.prepare("SELECT COALESCE(MAX(version),0)+1 AS next FROM song_versions WHERE song_id=?").get(songId) as { next: number }).next;
      this.store.db.prepare("INSERT INTO song_versions (version_id,song_id,project_id,version,parent_version_id,idempotency_key,request_sha256,content_sha256,payload_json,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)")
        .run(versionId, songId, song.project_id, number, payload.parent_version_id, key, requestHash, contentHash, JSON.stringify(payload), at);
      // Index evidence/source references; FK guards descriptor deletion and object GC retains registered bytes.
      const refs = [...payload.assets.map(asset => ({ ...asset })),
        ...payload.assets.flatMap(asset => asset.source_refs).map((ref, index) => ({ ...ref, role: "source", label: `source-${index}`, source: "original" })),
        ...(payload.lyrics?.source_refs ?? []).map((ref, index) => ({ ...ref, role: "lyrics_source", label: `lyrics-${index}`, source: "original" })),
        ...payload.license_snapshots.flatMap(snapshot => [...snapshot.applies_to, ...snapshot.evidence_refs]).map((ref, index) => ({ ...ref, role: "license_ref", label: `license-${index}`, source: "original" }))];
      const insert = this.store.db.prepare("INSERT INTO song_version_materials (version_id,material_id,sha256,role,label,source) VALUES (?,?,?,?,?,?)");
      for (const ref of refs) insert.run(versionId, ref.material_id, ref.sha256, ref.role, ref.label, ref.source);
      const eventId = this.event(songId, song.revision, "version_created", versionId, { content_sha256: contentHash, version: number }, at);
      if (this.store.hasTable("mv_matrix_batches")) {
        const primaryAudio = payload.assets.find(asset => asset.role === "master")
          ?? payload.assets.find(asset => asset.role === "audio")
          ?? payload.assets.find(asset => asset.role === "original_audio");
        if (primaryAudio) {
          const lyricsRef = payload.lyrics?.source_refs?.[0] ?? null;
          this.store.db.prepare(`
            INSERT OR IGNORE INTO mv_matrix_batches (
              batch_id, project_id, song_id, version_id, idempotency_key,
              trigger_source, trigger_event_id, source_audio_material_id, source_audio_sha256,
              lyrics_material_id, lyrics_sha256, fps, status, max_concurrency, metadata_json,
              created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, 'version_created', ?, ?, ?, ?, ?, 30, 'queued', 2, ?, ?, ?)
          `).run(
            `mvmat_${randomUUID()}`,
            song.project_id,
            songId,
            versionId,
            `version_created:${versionId}`,
            eventId,
            primaryAudio.material_id,
            primaryAudio.sha256,
            lyricsRef?.material_id ?? null,
            lyricsRef?.sha256 ?? null,
            JSON.stringify({ version: number, content_sha256: contentHash, created_in_version_tx: true }),
            at,
            at,
          );
        }
      }
      return this.getVersion(songId, versionId);
    });
  }
  /** Read-only: what select() checks before it writes — a restored import is ready, the project is active, and this Song's version still has its exact assets. */
  assertSelectableVersion(songId: string, versionId: string): SongVersion {
    const row = this.songRow(songId);
    assertRestoredSongReady(this.runtime, versionId);
    this.assertProject(row.project_id);
    const version = this.getVersion(songId, versionId); this.validateVersionAssets(version);
    return version;
  }
  select(songId: string, raw: unknown): Song {
    const input = SelectSongVersionInput.parse(raw);
    this.assertSelectableVersion(songId, input.version_id);
    return this.store.transaction(() => {
      const current = this.songRow(songId);
      if (current.selected_version_id === input.version_id) return this.song(current);
      if (current.revision !== input.expected_revision) throw new PlatformError("GRAPH_CONFLICT", "歌曲选版状态已变化", "读取最新歌曲 revision 后重试。", 409);
      const at = new Date().toISOString(), revision = current.revision + 1;
      this.store.db.prepare("UPDATE songs SET selected_version_id=?,finalized_version_id=NULL,finalization_json=NULL,revision=?,updated_at=? WHERE song_id=?")
        .run(input.version_id, revision, at, songId);
      this.event(songId, revision, "selected", input.version_id, { previous_version_id: current.selected_version_id, invalidated_finalization: current.finalized_version_id }, at);
      return this.get(songId);
    });
  }
  private nativeCandidate(version: SongVersion): boolean {
    return version.assets.some(asset => asset.label === 'native_comfy_source_evidence' || asset.role === 'audio' && (
      NATIVE_COMFY_CLOUD_IDS.includes(String(this.runtime.getMaterialV2(asset.material_id).metadata_json.runninghub_workflow_id))
      || Boolean(this.store.db.prepare(`SELECT 1 FROM material_lineages l JOIN graph_provider_tasks p ON p.node_run_id=l.produced_by WHERE l.material_id=?
        AND CASE WHEN json_valid(p.receipt_json) THEN json_extract(p.receipt_json,'$.provider_prompt_sha256') END IN (?,?) LIMIT 1`).get(asset.material_id, ...NATIVE_COMFY_PROMPT_SHA256S))));
  }
  /** R2 (spec W0): a commercial or native candidate finalization is kind 'human' and names the LATEST page acceptance of (version, candidate),
   * which must be an approve for this song/version/project/role. The Runtime writes `reviewer` from that record.
   * Other research finalizations keep the old behaviour; a supplied human_acceptance_id is still verified.
   * The rule about the acceptance record lives once, in checkFinalizationHumanAcceptance (song-human-acceptance-check.ts): this refuses with its first finding, and the
   * Runtime route GET /songs/:song_id/finalization/human-acceptance-check returns every finding to the Python release gate, which reads that verdict instead of re-implementing it. */
  private humanAcceptance(version: SongVersion, acceptance: SongAcceptance): { reviewer: string; acceptance_id: string | null } {
    const commercial = version.usage.purpose === "commercial", humanRequired = commercial || this.nativeCandidate(version);
    if (humanRequired && acceptance.kind !== "human") throw new PlatformError("AGENT_POLICY_VIOLATION",
      commercial ? "商用版本只能在歌曲流水线页面由用户本人认可后定稿：kind 必须为 human，agent 不能定稿商用版本" : "原生音乐候选只能由用户本人认可后定稿：kind 必须为 human，模型报告不能代替真人决定",
      "请用户在歌曲流水线页面试听并点击认可；定稿由用户在页面点“确认定稿”完成，agent 不能代点或自建确认；用 acp music-eval pipeline-status 查看是否已定稿。", 403);
    if (!acceptance.human_acceptance_id) {
      if (humanRequired) throw new PlatformError("GRAPH_CONFLICT", commercial ? "商用定稿缺少歌曲流水线页面的真人确认 human_acceptance_id" : "原生候选定稿缺少歌曲流水线页面的真人确认 human_acceptance_id",
        "请用户在歌曲流水线页面认可该候选后，引用返回的确认记录定稿。", 409);
      return { reviewer: acceptance.reviewer, acceptance_id: null };
    }
    if (acceptance.kind !== "human") throw new PlatformError("GRAPH_CONFLICT", "引用页面真人确认的定稿 kind 必须为 human", "请用户在歌曲流水线页面重新试听并认可当前候选；定稿只引用该候选最新的认可记录。", 409);
    const verdict = checkFinalizationHumanAcceptance(this.runtime, version, { human_acceptance_id: acceptance.human_acceptance_id, candidate: acceptance.candidate, audio_role: acceptance.audio_role });
    if (verdict.findings.length) throw verdict.findings[0]!.refusal;
    return { reviewer: verdict.reviewer!, acceptance_id: verdict.acceptance_id };
  }
  private finalizationAsset(version: SongVersion, input: FinalizeSongVersionInput): void {
    if (!version.assets.some(asset => asset.role === input.acceptance.audio_role && asset.material_id === input.acceptance.candidate.material_id && asset.sha256 === input.acceptance.candidate.sha256))
      throw new PlatformError("GRAPH_INVALID", "定稿确认未绑定该版本的实际音频", "确认版本内音频或母带的准确 ID 与 SHA。", 422);
    const render = this.store.db.prepare('SELECT freeze_sha256 FROM song_version_render_meta WHERE version_id=?').get(version.parent_version_id ?? version.version_id);
    if (render?.freeze_sha256) {
      const audio = version.assets.find(asset => asset.role === 'audio');
      const facts = audio ? this.runtime.getMaterialV2(audio.material_id).metadata_json.source_artifact as { sha256?: string; duration_seconds?: number } | undefined : undefined;
      if (facts?.sha256 !== audio?.sha256 || !Number.isFinite(facts?.duration_seconds) || facts!.duration_seconds! < SONG_MIN_DURATION_SECONDS || facts!.duration_seconds! > SONG_MAX_DURATION_SECONDS)
        throw new PlatformError('VALIDATION_FAILED', '原生音乐实际时长未满足2–5分钟，不能定稿', '保留原音及渲染次数，重新生成符合时长且自然收束的完整作品；不截断或补静音。', 422);
    }
  }
  /** R4: the sync entry applies the same R1–R3 rules; strict sources (commercial, master, async-only proofs) are refused with the "需异步" error. */
  finalize(songId: string, raw: unknown): Song {
    const input = FinalizeSongVersionInput.parse(raw), row = this.songRow(songId);
    assertRestoredSongReady(this.runtime, input.version_id);
    this.assertProject(row.project_id);
    const version = this.getVersion(songId, input.version_id); this.validateVersionAssets(version);
    this.finalizationAsset(version, input);
    const human = this.humanAcceptance(version, input.acceptance);
    // R1: a needs_human lyrics report is accepted only together with the verified page acceptance of the user (human_acceptance_id above).
    const evidence = assertMusicLyricsFinalization(this.runtime, version, input.acceptance.candidate, input.acceptance.lyrics_fidelity_report, input.acceptance.audio_role, { human_accepted: human.acceptance_id !== null });
    return this.writeFinalization(songId, input, { reviewer: human.reviewer, derivation: evidence.derived?.derivation },
      () => { if (human.acceptance_id) this.humanAcceptance(this.getVersion(songId, input.version_id), input.acceptance); });
  }
  async finalizeAsync(songId:string,raw:unknown):Promise<Song>{
    const input=FinalizeSongVersionInput.parse(raw),row=this.songRow(songId);
    assertRestoredSongReady(this.runtime,input.version_id);this.assertProject(row.project_id);
    const version=this.getVersion(songId,input.version_id);this.validateVersionAssets(version);
    // Native candidates take the async path (their full CPU/CAS proof); the deleted routes' versions are refused there (2026-11-07).
    const supplied=this.nativeCandidate(version);
    // Commercial and master candidates always take the async path (derived proof, ffmpeg, collectors); the legacy sync
    // fallback below runs the very same checks for everything else.
    const strict=version.usage.purpose==='commercial'||input.acceptance.audio_role==='master';
    if(!supplied&&!strict)return this.finalize(songId,input);
    this.finalizationAsset(version,input);
    const human=this.humanAcceptance(version,input.acceptance);
    const before=this.finalizationDependencies(version,input.acceptance),songHash=digest(row),versionHash=digest(version);
    const evidence=await assertMusicLyricsFinalizationAsync(this.runtime,version,input.acceptance.candidate,input.acceptance.lyrics_fidelity_report,input.acceptance.audio_role,{human_accepted:human.acceptance_id!==null});
    // The re-measured loudness is a function of M's bytes, whose actual SHA is re-hashed inside the closure below;
    // it is folded into both sides of the comparison so the recorded closure states what finalization measured.
    const measured=evidence.derived?{loudness:evidence.derived.loudness,listening_copy:evidence.derived.listening_copy.audio,runs:[evidence.derived.separate_stems.node_run_id,evidence.derived.mix_master.node_run_id,evidence.derived.listening_copy.node_run_id]}:null;
    const closure=digest({dependencies:before,measured});
    // No awaited work inside the transaction. Recheck mutable Song/selection,
    // immutable version, source CAS/receipts, all discovered observations, the
    // derivation chain and the full acceptance set after the CPU wait,
    // immediately before the shared finalization write.
    return this.writeFinalization(songId,input,{reviewer:human.reviewer,derivation:evidence.derived?.derivation},()=>{
      this.assertProject(row.project_id);assertRestoredSongReady(this.runtime,input.version_id);
      const current=this.getVersion(songId,input.version_id);this.validateVersionAssets(current);
      if(digest(this.songRow(songId))!==songHash||digest(current)!==versionHash||digest({dependencies:this.finalizationDependencies(current,input.acceptance),measured})!==closure)throw new PlatformError('GRAPH_CONFLICT','异步歌词重验期间歌曲、选版或证据闭包已变化','重新读取歌曲与真实证据后再定稿。',409);
      this.humanAcceptance(current,input.acceptance);
    });
  }
  /** R5 closure: version (and native parent) assets with lineage-reachable materials, every run that produced or consumed
   * them (outputs, jobs, provider receipts, graph revisions = params), observations/ASR/lyrics events of the version and
   * its parent, ASR of audio/master/listening copies, and the FULL acceptance set of (version, candidate).
   *
   * Evidence rows are not enough on their own: the MATERIALS they reference (descriptor, ACTUAL bytes' SHA, lineage) are part of
   * the closure too, so tampering with e.g. an observation's request/response/observation material between the async check and
   * the write transaction changes the digest (409). Material references are extracted from every column of the included rows
   * (JSON columns are parsed; any string equal to a `matv2_<uuid>` id counts). Fields known today, per table:
   *  - native_audio_reviews.receipt_json: audio, request_material, response_material, observation_material and every
   *    identity inside `source` (original_audio, observation_audio, reference_audio, reference_origin_material_id, parent_plan,
   *    source_audio, master, ...) - for the version and its derivation parent;
   *  - cloud_r2t2_observations: audio_material_id, receipt_json.audio / source.* / observation_material and
   *    parts[].source|transcript|raw_transcript|loader_status|provider_prompt_material;
   *  - asr_transcriptions: source_material_id, response_json.source_material_id and outputs.text_material_id|transcript_material_id|
   *    srt_material_id (ASR of every heard audio: native audio, master, listening copies);
   *  - song_events (lyrics_fidelity_checked).detail_json.report_material - the reports of the version AND its parent;
   *  - song_human_acceptances: candidate_material_id and material_id (the immutable acceptance body of EVERY acceptance in the set).
   * Their lineage ancestors and producing runs join the closure too. A referenced material whose descriptor is gone or whose
   * bytes are unreadable is recorded as such (a later change is still a 409); one whose bytes contradict its registered SHA fails now. */
  private finalizationDependencies(version:SongVersion,acceptance:Pick<SongAcceptance,'candidate'|'lyrics_fidelity_report'>):string{
    const db=this.store.db,refs=new Set(version.assets.map(a=>a.material_id)),runs=new Set<string>(),records:unknown[]=[];
    const parentRow=version.parent_version_id?db.prepare('SELECT * FROM song_versions WHERE version_id=?').get(version.parent_version_id) as VersionRow|undefined:undefined;
    const parent=parentRow&&parentRow.song_id===version.song_id?this.version(parentRow):null;
    records.push({parent:parentRow??null});
    if(parent)for(const asset of parent.assets)refs.add(asset.material_id);
    if(acceptance.lyrics_fidelity_report)refs.add(acceptance.lyrics_fidelity_report.material_id);
    // Runs that consumed a master (its listening copies, any later derivation) join the closure: a new one is a change.
    const masters=version.assets.filter(a=>a.role==='master').map(a=>a.material_id),consumers=new Set<string>();
    for(const master of masters)for(const row of db.prepare('SELECT node_run_id,inputs_json FROM graph_node_runs WHERE project_id=? AND inputs_json LIKE ? ORDER BY rowid').all(version.project_id,`%${master}%`)){consumers.add(String(row.node_run_id));runs.add(String(row.node_run_id));}
    const runType=(node:Record<string,unknown>)=>{const revision=db.prepare('SELECT graph_json FROM graph_revisions WHERE project_id=? AND revision=?').get(version.project_id,node.graph_revision as number);try{return String((JSON.parse(String(revision?.graph_json)).nodes as Array<{id:string;params:Record<string,unknown>}>).find(n=>n.id===node.node_id)?.params.type_id??'');}catch{return '';}};
    const visitedRefs=new Set<string>(),visitedRuns=new Set<string>(),runOutputs=new Map<string,string[]>();
    // Fixed point over the material/run graph reachable from the version, the parent and (below) the evidence rows.
    const settle=()=>{
      for(let changed=true;changed;){
        changed=false;
        for(const id of refs){
          if(visitedRefs.has(id))continue;visitedRefs.add(id);changed=true;
          const material=this.runtime.getMaterialV2(id),content=this.runtime.readMaterialV2Bytes(id),lineages=db.prepare('SELECT * FROM material_lineages WHERE material_id=? ORDER BY lineage_id').all(id);
          records.push({id,material,actual_sha256:createHash('sha256').update(content.bytes).digest('hex'),lineages});
          for(const lineage of lineages){if(typeof lineage.produced_by==='string')runs.add(lineage.produced_by);for(const parentRef of JSON.parse(String(lineage.derived_from)))if(typeof parentRef==='string')refs.add(parentRef);}
        }
        for(const run of runs){
          if(visitedRuns.has(run))continue;visitedRuns.add(run);changed=true;
          const node=db.prepare('SELECT * FROM graph_node_runs WHERE node_run_id=?').get(run),provider=db.prepare('SELECT * FROM graph_provider_tasks WHERE node_run_id=?').get(run);
          records.push({run,node:node??null,provider:provider??null,jobs:db.prepare('SELECT * FROM graph_jobs WHERE EXISTS(SELECT 1 FROM json_each(run_ids_json) WHERE value=?) ORDER BY job_id').all(run)});
          if(provider)records.push(db.prepare('SELECT * FROM workflow_document_revisions WHERE project_id=? AND workflow_id=? AND revision=?').get(version.project_id,provider.workflow_id!,provider.workflow_revision!)??null);
          if(node)records.push(db.prepare('SELECT * FROM graph_revisions WHERE project_id=? AND revision=?').get(version.project_id,node.graph_revision!)??null);
          // Post-production tool runs: every input and output (stems, reports, mixes, listening copy) joins the material closure.
          if(node&&!provider&&runType(node).startsWith('tool.audio.')){
            const ids=[node.inputs_json,node.outputs_json].flatMap(value=>{try{const parsed=JSON.parse(String(value));return parsed&&typeof parsed==='object'?Object.values(parsed).filter((id):id is string=>typeof id==='string'):[];}catch{return [];}});
            runOutputs.set(run,ids);for(const id of ids)refs.add(id);
          }
        }
      }
    };
    const has=(table:string)=>!!db.prepare("SELECT 1 FROM sqlite_master WHERE name=?").get(table);
    const versions=[version.version_id,...(parent?[parent.version_id]:[])];
    // Evidence rows: observations, ASR of every heard audio (native audio, the master and whatever consumed the master =
    // listening copies), lyrics events, and the FULL acceptance set of (version, candidate): a reject appended after the
    // check changes the closure.
    const collectEvidence=():unknown[]=>{
      const out:unknown[]=[];
      for(const versionId of versions)for(const table of ['native_audio_reviews','cloud_r2t2_observations'])if(has(table))out.push({table,version:versionId,rows:db.prepare(`SELECT * FROM ${table} WHERE song_id=? AND version_id=? ORDER BY rowid`).all(version.song_id,versionId)});
      const heard=new Set([...version.assets,...(parent?.assets??[])].filter(a=>a.role==='audio'||a.role==='master').map(a=>a.material_id));
      for(const run of consumers)for(const id of runOutputs.get(run)??[])heard.add(id);
      if(has('asr_transcriptions'))for(const id of heard)out.push(db.prepare('SELECT * FROM asr_transcriptions WHERE project_id=? AND source_material_id=? ORDER BY transcription_id').all(version.project_id,id));
      for(const versionId of versions)out.push(db.prepare("SELECT * FROM song_events WHERE song_id=? AND version_id=? AND kind='lyrics_fidelity_checked' ORDER BY event_id").all(version.song_id,versionId));
      if(has('song_human_acceptances'))out.push({acceptances:db.prepare('SELECT * FROM song_human_acceptances WHERE version_id=? AND candidate_material_id=? AND candidate_sha256=? ORDER BY created_at,rowid').all(version.version_id,acceptance.candidate.material_id,acceptance.candidate.sha256)});
      return out;
    };
    const MATERIAL_ID=/^matv2_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const materialIds=(value:unknown,into:Set<string>,depth=0):void=>{
      if(depth>16)return;
      if(typeof value==='string'){
        if(MATERIAL_ID.test(value))into.add(value);
        else if(value.length>2&&(value[0]==='{'||value[0]==='['))try{materialIds(JSON.parse(value),into,depth+1);}catch{/* plain text, not JSON */}
      }else if(Array.isArray(value))for(const item of value)materialIds(item,into,depth);
      else if(value&&typeof value==='object'&&!Buffer.isBuffer(value))for(const [key,item] of Object.entries(value)){materialIds(key,into,depth);materialIds(item,into,depth);}
    };
    const evidenceDone=new Set<string>();let evidence:unknown[]=[];
    for(let again=true;again;){
      again=false;
      settle();
      evidence=collectEvidence();
      const ids=new Set<string>();materialIds(evidence,ids);
      for(const id of ids){
        if(evidenceDone.has(id))continue;evidenceDone.add(id);again=true;
        let material:unknown=null,actual:string|null=null;
        try{material=this.runtime.getMaterialV2(id);}catch{/* descriptor gone: recorded as null, a later change is still detected */}
        if(material)try{actual=createHash('sha256').update(this.runtime.readMaterialV2Bytes(id).bytes).digest('hex');}catch{/* bytes unreadable: recorded as null */}
        if(material&&actual&&actual!==(material as {sha256:string}).sha256)
          throw new PlatformError('GRAPH_CONFLICT',`证据素材 ${id} 的实际字节与登记 SHA 不一致`,'该素材已被篡改或损坏；恢复真实证据后再定稿。',409);
        const lineages=db.prepare('SELECT * FROM material_lineages WHERE material_id=? ORDER BY lineage_id').all(id);
        records.push({evidence_material:id,material,actual_sha256:actual,lineages});
        for(const lineage of lineages){if(typeof lineage.produced_by==='string')runs.add(lineage.produced_by);for(const parentRef of JSON.parse(String(lineage.derived_from)))if(typeof parentRef==='string')refs.add(parentRef);}
      }
    }
    records.push(evidence);
    return digest(records);
  }
  /** R6: idempotency compares the client intent (incl. human_acceptance_id) and the recomputed server fields (reviewer,
   * derivation); the stored finalization always carries human_acceptance_id and the server-written derivation. */
  private writeFinalization(songId:string,input:FinalizeSongVersionInput,server:{reviewer:string;derivation?:SongFinalizationDerivation},assertUnchanged?:()=>void):Song {
    const intent=(value:Record<string,unknown>)=>({kind:value.kind,reason:value.reason,candidate:value.candidate,audio_role:value.audio_role,
      lyrics_fidelity_report:value.lyrics_fidelity_report??null,human_acceptance_id:value.human_acceptance_id??null});
    return this.store.transaction(() => {
      assertUnchanged?.();
      const current = this.songRow(songId);
      if (current.finalized_version_id === input.version_id && current.finalization_json) {
        const old = JSON.parse(current.finalization_json) as Record<string, unknown>;
        if (digest(intent(old)) === digest(intent(input.acceptance)) && old.reviewer === server.reviewer && digest(old.derivation ?? null) === digest(server.derivation ?? null)) return this.song(current);
        throw new PlatformError("GRAPH_CONFLICT", "该版本已有不同定稿确认", "保留原确认；需要修改时创建新版本。", 409);
      }
      if (current.revision !== input.expected_revision || (!input.select_if_needed && current.selected_version_id !== input.version_id))
        throw new PlatformError("GRAPH_CONFLICT", "必须确认当前选定版本及 revision", "重新读取选版并确认准确候选。", 409);
      const at = new Date().toISOString(), revision = current.revision + 1;
      const finalization = SongFinalization.parse({ ...input.acceptance, reviewer: server.reviewer, ...(server.derivation ? { derivation: server.derivation } : {}), version_id: input.version_id, accepted_at: at });
      this.store.db.prepare("UPDATE songs SET selected_version_id=?,finalized_version_id=?,finalization_json=?,revision=?,updated_at=? WHERE song_id=?")
        .run(input.version_id, input.version_id, JSON.stringify(finalization), revision, at, songId);
      if (current.selected_version_id !== input.version_id)
        this.event(songId, revision, "selected", input.version_id, { previous_version_id: current.selected_version_id, invalidated_finalization: current.finalized_version_id }, at);
      this.event(songId, revision, "finalized", input.version_id, finalization, at);
      return this.get(songId);
    });
  }
  events(songId: string): Array<ReturnType<typeof SongEvent.parse>> {
    this.songRow(songId);
    const rows = this.store.db.prepare("SELECT * FROM song_events WHERE song_id=? ORDER BY rowid").all(songId) as Array<{ event_id: string; song_id: string; revision: number; kind: string; version_id: string | null; detail_json: string; created_at: string }>;
    return rows.map(({ detail_json, ...row }) => SongEvent.parse({ ...row, detail: JSON.parse(detail_json) }));
  }
}
