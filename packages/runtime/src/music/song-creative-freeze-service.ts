import { createHash, randomUUID } from "node:crypto";
import { CreateSongCreativeFreezeInput, PlatformError, SongBrief, SongCreativeFreeze, verifyCreativeEvidence, creativeWriterProofIdentity, creativeWriterGeneration, MusicHostSongFinalResponse } from "@acp/contract";
import { PromptEnhancementService } from '../system/prompt-enhancement.ts';
import type { RuntimeService } from "../store.ts";
import { SongService, canonicalSongJson } from "./song-service.ts";
import { validateCreativeAdmission, validateCreativeAdmissionAsync } from "./creative-admission.ts";

type Row = { freeze_id: string; song_id: string; project_id: string; revision: number; idempotency_key: string; request_sha256: string; freeze_sha256: string;
  brief_json: string; lyrics: string; consensus_basis: string; unresolved_objections_json: string; creative_receipt_sha256: string; evidence_material_id?: string | null; evidence_sha256?: string | null; created_at: string };

const sha = (value: string) => createHash("sha256").update(value).digest("hex");
/** sha256 of the canonical JSON {brief, lyrics} (keys sorted, canonicalSongJson); the identity every render of the song must carry. */
export function creativeFreezeSha256(brief: SongBrief, lyrics: string): string {
  return sha(canonicalSongJson({ brief: SongBrief.parse(brief), lyrics }));
}
/** The parts of a render request that differ from a frozen brief + lyrics, named for the agent ("brief.style", "lyrics", ...). */
export function creativeFreezeDifferences(frozen: { brief: SongBrief; lyrics: string }, requested: { brief: SongBrief; lyrics: string }): string[] {
  const left = SongBrief.parse(frozen.brief) as Record<string, unknown>, right = SongBrief.parse(requested.brief) as Record<string, unknown>;
  const parts = [...new Set([...Object.keys(left), ...Object.keys(right)])].filter(key => canonicalSongJson(left[key] ?? null) !== canonicalSongJson(right[key] ?? null)).map(key => `brief.${key}`);
  if (frozen.lyrics !== requested.lyrics) parts.push("lyrics");
  return parts;
}

/** The creative freeze of a song (docs/product-spec.md section 1.3): the reviewed brief + lyrics the Runtime allows rendering. Append-only; the latest revision rules. */
export class SongCreativeFreezeService {
  constructor(private readonly runtime: RuntimeService) {}
  private get db() { return this.runtime.getStore().db; }
  private ready(): boolean {
    return this.runtime.getStore().hasTable('song_creative_freezes');
  }
  private record(row: Row): SongCreativeFreeze {
    const brief = SongBrief.parse(JSON.parse(row.brief_json));
    if (creativeFreezeSha256(brief, row.lyrics) !== row.freeze_sha256)
      throw new PlatformError("GRAPH_CONFLICT", "创作冻结记录已损坏（摘要与内容不符）", "冻结记录只追加不改写；从备份恢复。", 409);
    return SongCreativeFreeze.parse({ freeze_id: row.freeze_id, song_id: row.song_id, project_id: row.project_id, revision: row.revision, brief, lyrics: row.lyrics,
      freeze_sha256: row.freeze_sha256, consensus_basis: row.consensus_basis, unresolved_objections: JSON.parse(row.unresolved_objections_json),
      creative_receipt_sha256: row.creative_receipt_sha256,
      creative_evidence: row.evidence_material_id && row.evidence_sha256 ? { material_id: row.evidence_material_id, sha256: row.evidence_sha256 } : null, created_at: row.created_at });
  }

  /** The latest freeze of the song, or null (also before migration 0051). */
  latest(songId: string): SongCreativeFreeze | null {
    if (!this.ready()) return null;
    const row = this.db.prepare("SELECT * FROM song_creative_freezes WHERE song_id=? ORDER BY revision DESC LIMIT 1").get(songId) as Row | undefined;
    return row ? this.record(row) : null;
  }
  /** The first freeze (round 1 starts at its time), or null. */
  first(songId: string): SongCreativeFreeze | null {
    if (!this.ready()) return null;
    const row = this.db.prepare("SELECT * FROM song_creative_freezes WHERE song_id=? ORDER BY revision ASC LIMIT 1").get(songId) as Row | undefined;
    return row ? this.record(row) : null;
  }
  list(songId: string): SongCreativeFreeze[] {
    if (!this.ready()) return [];
    return (this.db.prepare("SELECT * FROM song_creative_freezes WHERE song_id=? ORDER BY revision").all(songId) as Row[]).map(row => this.record(row));
  }
  /** GET /songs/:song_id/creative-freeze: the latest freeze; 404 while none exists. */
  require(songId: string): SongCreativeFreeze {
    new SongService(this.runtime).get(songId);
    const freeze = this.latest(songId);
    if (!freeze) throw new PlatformError("TASK_NOT_FOUND", "这首歌还没有创作冻结", "完成写词评审后 acp music-create freeze。", 404);
    return freeze;
  }

  /** Synchronous library callers keep their contract; the HTTP route uses createAsync so Python does not block the host. */
  create(songId: string, raw: unknown): SongCreativeFreeze {
    const prepared = this.prepare(songId, raw);
    if (prepared.old) return this.record(prepared.old);
    validateCreativeAdmission(prepared.validation!);
    return this.commit(prepared);
  }
  async createAsync(songId: string, raw: unknown): Promise<SongCreativeFreeze> {
    const prepared = this.prepare(songId, raw);
    if (prepared.old) return this.record(prepared.old);
    await validateCreativeAdmissionAsync(prepared.validation!);
    return this.commit(prepared);
  }
  private prepare(songId: string, raw: unknown) {
    if (!this.ready()) throw new PlatformError("ADAPTER_UNAVAILABLE", "创作冻结持久层未迁移", "应用版本化迁移后使用创作冻结接口。", 503);
    const song = new SongService(this.runtime).get(songId), input = CreateSongCreativeFreezeInput.parse(raw);
    const request = { brief: input.brief, lyrics: input.lyrics, consensus_basis: input.consensus_basis, unresolved_objections: input.unresolved_objections, creative_receipt_sha256: input.creative_receipt_sha256,
      ...(input.creative_evidence ? { creative_evidence_sha256: input.creative_evidence.sha256 } : {}) };
    const requestSha = sha(canonicalSongJson(request)), freezeSha = creativeFreezeSha256(input.brief, input.lyrics);
    const old = this.db.prepare("SELECT * FROM song_creative_freezes WHERE song_id=? AND idempotency_key=?").get(songId, input.idempotency_key) as Row | undefined;
    if (old && old.request_sha256 !== requestSha) throw new PlatformError("IDEMPOTENCY_CONFLICT", "冻结幂等键已用于不同的内容", "内容变化用新的 idempotency_key 冻结新的 revision。", 409);
    if (old) return { song, input, requestSha, freezeSha, old, validation: null };
    this.runtime.assertProjectWritable(song.project_id);
    const checked = this.checkedEvidence(song.project_id, input);
    return { song, input, requestSha, freezeSha, old: undefined,
      validation: { dossier: checked.dossier, style: input.brief.style, lyrics: input.lyrics, creative_consensus_evidence: checked.evidence.files } };
  }
  private checkedEvidence(projectId: string, input: CreateSongCreativeFreezeInput) {
    const identity = input.creative_evidence;
    if (!identity) throw new PlatformError("CREATIVE_NOT_FROZEN", "新创作冻结必须提交原始创作与评审证据", "完成两位评审并用最新版 acp music-create freeze 上传实际 dossier、OMP 和原回执。", 409);
    try {
      const material = this.runtime.getMaterialV2(identity.material_id), content = this.runtime.readMaterialV2Bytes(identity.material_id);
      if (material.project_id !== projectId || material.mime_type !== 'application/json' || material.sha256 !== identity.sha256
        || content.bytes.length > 16 * 1024 * 1024 || sha(content.bytes.toString('utf8')) !== identity.sha256) throw Error('evidence ownership or bytes changed');
      const checked = verifyCreativeEvidence(JSON.parse(content.bytes.toString('utf8')), sha);
      this.assertRecordedWriters(projectId, checked);
      if (sha(checked.evidence.freeze_receipt) !== input.creative_receipt_sha256 || checked.dossier.title !== input.brief.title
        || (checked.dossier.kind ?? 'sung') !== input.brief.kind
        || checked.dossier.generation_input.style !== input.brief.style || checked.dossier.generation_input.lyrics !== input.lyrics
        || canonicalSongJson(checked.receipt.song_brief) !== canonicalSongJson(input.brief)
        || (checked.consensus.consensus_basis ?? 'agreed') !== input.consensus_basis || canonicalSongJson(checked.objections) !== canonicalSongJson(input.unresolved_objections)) throw Error('freeze content differs from evidence');
      return checked;
    } catch (error) {
      throw new PlatformError('VALIDATION_FAILED', `创作原始证据未通过：${error instanceof Error ? error.message.slice(0, 1000) : 'invalid evidence'}`,
        '恢复本次真实 OMP 原输出、两位评审的原回执和被审阅的 style/lyrics；重新执行 acp music-create freeze，不手填 pass 或摘要。', 422);
    }
  }
  private assertRecordedWriters(projectId: string, checked: ReturnType<typeof verifyCreativeEvidence>): void {
    const files = new Map(checked.evidence.files.map(file => [file.path, file.content]));
    const readOwned = (identity: { material_id: string; sha256: string }) => {
      const material = this.runtime.getMaterialV2(identity.material_id), bytes = this.runtime.readMaterialV2Bytes(identity.material_id).bytes;
      if (material.project_id !== projectId || material.sha256 !== identity.sha256 || createHash('sha256').update(bytes).digest('hex') !== identity.sha256) throw Error('original writer CAS belongs to another project or changed');
      return JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''));
    };
    for (const { writer, record } of checked.writers) {
      if ('record' in writer) {
        const response = JSON.parse(files.get(writer.response.path)!.replace(/^\uFEFF/, ''));
        if (!record || record.declaration.project_id !== projectId
          || canonicalSongJson(readOwned(record.declaration_material)) !== canonicalSongJson(record.declaration)
          || canonicalSongJson(readOwned(record.response_material)) !== canonicalSongJson(response)) throw Error('host author differs from original project CAS');
        if (this.runtime.promptEnhancementRequired() && !record.prompt_enhancement) throw Error('host author lacks the required music prompt enhancement');
        if (record.prompt_enhancement) {
          const original = MusicHostSongFinalResponse.parse(readOwned(record.prompt_enhancement.original_response_material));
          const enhancement = new PromptEnhancementService(this.runtime).get(projectId, record.prompt_enhancement.enhancement_id);
          const result = enhancement.result;
          if (enhancement.state !== 'succeeded' || !result || result.point !== 'music.style' || result.model !== 'YuE2'
            || result.binding_id !== record.prompt_enhancement.binding_id || result.original_prompt !== original.style.trim()
            || canonicalSongJson(MusicHostSongFinalResponse.parse(response)) !== canonicalSongJson({ ...original, style: result.prompt }))
            throw Error('music enhancement differs from the original author or reviewed generation input');
        }
        continue;
      }
      const path = writer.run.path;
      const run = JSON.parse(files.get(path)!), request = run.request_material;
      if (run.project_id !== projectId || !request?.material_id || !request.sha256) throw Error('writer lacks Runtime project and request identity');
      const saved = this.db.prepare('SELECT run_material_id,run_sha256,events_sha256,model_proof_sha256,generation_sha256 FROM music_creative_omp_receipts WHERE request_material_id=? AND project_id=?')
        .get(request.material_id, projectId) as { run_material_id: string; run_sha256: string; events_sha256: string; model_proof_sha256: string | null; generation_sha256: string | null } | undefined;
      if (!saved) throw Error('writer request was not executed by this Runtime');
      const original = readOwned({ material_id: saved.run_material_id, sha256: saved.run_sha256 }), submitted = readOwned(request);
      const execution = ({ validation, recovered, finished_at, ...rest }: Record<string, unknown>) => rest;
      if (canonicalSongJson(execution(run)) !== canonicalSongJson(execution(original)) || submitted.project_id !== projectId || submitted.label !== run.label
        || submitted.prompt_sha256 !== run.prompt_sha256 || path !== `omp/${run.label}-run.json`
        || sha(files.get(`omp/${run.label}-events.jsonl`) ?? '') !== saved.events_sha256
        || sha(canonicalSongJson(creativeWriterProofIdentity(JSON.parse(files.get(`omp/${run.label}-model-proof.json`)!)))) !== saved.model_proof_sha256
        || sha(canonicalSongJson(creativeWriterGeneration(JSON.parse(files.get(`omp/${run.label}-response.json`)!)))) !== saved.generation_sha256) throw Error('writer differs from the original Runtime execution');
    }
  }
  private commit(prepared: ReturnType<SongCreativeFreezeService['prepare']>): SongCreativeFreeze {
    const { song, input, requestSha, freezeSha } = prepared;
    return this.runtime.getStore().transaction(() => {
      const old = this.db.prepare("SELECT * FROM song_creative_freezes WHERE song_id=? AND idempotency_key=?").get(song.song_id, input.idempotency_key) as Row | undefined;
      if (old) {
        if (old.request_sha256 !== requestSha) throw new PlatformError('IDEMPOTENCY_CONFLICT', '冻结准备期间同一请求键的内容改变', '读取原冻结，新的内容使用新键。', 409);
        return this.record(old);
      }
      this.runtime.assertProjectWritable(song.project_id);
      this.checkedEvidence(song.project_id, input);
      const next = (this.db.prepare("SELECT COALESCE(MAX(revision),0)+1 AS n FROM song_creative_freezes WHERE song_id=?").get(song.song_id) as { n: number }).n;
      const id = `freeze_${randomUUID()}`, at = new Date().toISOString();
      this.db.prepare(`INSERT INTO song_creative_freezes (freeze_id,song_id,project_id,revision,idempotency_key,request_sha256,freeze_sha256,brief_json,lyrics,consensus_basis,
        unresolved_objections_json,creative_receipt_sha256,evidence_material_id,evidence_sha256,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(id, song.song_id, song.project_id, next, input.idempotency_key, requestSha, freezeSha, JSON.stringify(input.brief), input.lyrics, input.consensus_basis,
          JSON.stringify(input.unresolved_objections), input.creative_receipt_sha256, input.creative_evidence!.material_id, input.creative_evidence!.sha256, at);
      return this.record(this.db.prepare("SELECT * FROM song_creative_freezes WHERE freeze_id=?").get(id) as Row);
    });
  }

  /**
   * A render of the song must carry the latest freeze: refused with 409 CREATIVE_NOT_FROZEN while the song has none (or does not exist yet), and with 409
   * CREATIVE_MISMATCH when the request names a freeze that is not the latest, or its brief + lyrics differ from the latest freeze (the differing parts are named).
   */
  assertRenderAllowed(songId: string | null, request: { brief: SongBrief; lyrics: string; freeze_sha256?: string | undefined }): SongCreativeFreeze {
    const freeze = songId ? this.latest(songId) : null;
    if (!freeze || !freeze.creative_evidence) throw new PlatformError("CREATIVE_NOT_FROZEN", "这首歌还没有冻结写词评审通过的歌词和风格，不能渲染", "先完成写词评审并 acp music-create freeze。", 409);
    this.checkedEvidence(freeze.project_id, { idempotency_key: 'render-evidence', brief: freeze.brief, lyrics: freeze.lyrics,
      consensus_basis: freeze.consensus_basis, unresolved_objections: freeze.unresolved_objections, creative_receipt_sha256: freeze.creative_receipt_sha256,
      creative_evidence: freeze.creative_evidence });
    if (request.freeze_sha256 !== undefined && request.freeze_sha256 !== freeze.freeze_sha256)
      throw new PlatformError("CREATIVE_MISMATCH", `渲染请求引用的冻结版本不是最新的（最新是第 ${freeze.revision} 版）`, "读取 acp music-create freeze 的最新回执，用其中的 freeze_sha256 与冻结的歌词、风格重新渲染。", 409);
    const differs = creativeFreezeDifferences(freeze, request);
    if (differs.length) throw new PlatformError("CREATIVE_MISMATCH", `渲染请求与冻结版本不一致：${differs.join("、")}`,
      "按冻结版本渲染（GET /songs/:song_id/creative-freeze）；要改歌词或风格，先走写词评审并重新 acp music-create freeze。", 409);
    return freeze;
  }
}
