import { createHash, randomUUID } from "node:crypto";
import {
  LOCAL_PRONUNCIATION_MODEL, LyricsFidelityResult, PlatformError, R2T2TranscriptionOptions, R2T2TranscriptionResponse, type R2T2CpuBinding,
  type R2T2TranscriptionOptionsInput, type R2T2TranscriptionResult, type SongMaterialIdentity, type SongPronunciationCheck, type SongPronunciationWeakLine,
} from "@acp/contract";
import type { RuntimeService } from "../store.ts";
import { R2T2AsrService, r2t2NodeOutputs } from "../media/r2t2-asr-service.ts";
import { SongService } from "./song-service.ts";
import { LyricsFidelityService } from "./lyrics-fidelity-service.ts";
import { versionAudioJob } from "./frozen-song-audio-proof.ts";
import { PRONUNCIATION_CHECK_AUDIO, pronunciationCheckFromRow, readPronunciationCheck, type PronunciationCheckRow } from "./song-pronunciation-check-store.ts";

/** What the check needs of the local speech recognizer: the CPU-only R2T2 worker (R2T2AsrService with worker_gpu_layers 0) or a test double. */
export interface LocalTranscriber {
  transcribeBytes(input: { bytes: Buffer; mime_type: string }, options: R2T2TranscriptionOptionsInput, execution?: { run_id?: string; signal?: AbortSignal }): Promise<R2T2TranscriptionResult>;
  /** The operator-pinned worker and model digests; recorded in the ASR receipt when present (the CPU worker has them). */
  cpuBinding?(): Promise<R2T2CpuBinding>;
}
/** Scores a stored local transcription against the version's frozen lyrics; the default is the real pronunciation rule, tests may inject a double. */
export type PronunciationScorer = (songId: string, versionId: string, transcript: SongMaterialIdentity) => Promise<LyricsFidelityResult>;

type Row = PronunciationCheckRow;
const sha = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const key = (songId: string, versionId: string) => `${songId}\u0000${versionId}`;
/** One local ASR at a time in this process: the CPU worker is heavy, and the Runtime must keep answering. */
let localAsrTail: Promise<unknown> = Promise.resolve();
const enqueue = <T>(work: () => Promise<T>): Promise<T> => { const run = localAsrTail.then(work, work); localAsrTail = run.catch(() => undefined); return run; };
export { PRONUNCIATION_CHECK_AUDIO, pronunciationCheckFromRow, readPronunciationCheck };

/**
 * The free local pronunciation check (docs/product-spec.md section 1.5): the CPU R2T2 engine transcribes the version's audio (no model call, no money, below
 * normal priority), the transcript is persisted as a regular ASR record, and lyrics-pronunciation-match-v1 scores it against the frozen lyrics. The report is
 * stored where lyrics_fidelity_checked reports always go, so the finalize gate and the pipeline page read it unchanged.
 *
 * POST is idempotent per version: a finished check is returned as is; a running one (this process) is returned while it runs; an interrupted one (the Runtime
 * restarted: a `running` row nobody executes) and a failed one are started again - they cost nothing. The work runs in the background; GET reads the progress.
 * Restart-safe: `resumeInterrupted()` (called when the server is built) starts every orphaned `running` row again, so a running check never blocks a restart.
 */
export class SongPronunciationCheckService {
  private readonly active = new Map<string, { abort: AbortController; done: Promise<void> }>();
  private transcriberInstance: LocalTranscriber | null;
  constructor(private readonly runtime: RuntimeService, private readonly options: { transcriber?: LocalTranscriber; score?: PronunciationScorer } = {}) {
    this.transcriberInstance = options.transcriber ?? null;
  }
  private get db() { return this.runtime.getStore().db; }
  private get transcriber(): LocalTranscriber {
    // The operator binding (python, plugin directory) is read when the first check runs, never at server start.
    return this.transcriberInstance ??= new R2T2AsrService({ worker_gpu_layers: 0 });
  }
  private ready(): void {
    if (!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='song_pronunciation_checks'").get())
      throw new PlatformError("ADAPTER_UNAVAILABLE", "发音检查持久层未迁移", "应用版本化迁移 0051 后使用发音检查接口。", 503);
  }
  private row(songId: string, versionId: string): Row | undefined {
    return this.db.prepare("SELECT * FROM song_pronunciation_checks WHERE song_id=? AND version_id=?").get(songId, versionId) as Row | undefined;
  }

  /** GET: the check of the version; 404 while none was started. */
  get(songId: string, versionId: string): SongPronunciationCheck {
    this.ready();
    new SongService(this.runtime).getVersion(songId, versionId);
    const row = this.row(songId, versionId);
    if (!row) throw new PlatformError("TASK_NOT_FOUND", "这个版本还没有发音检查", "POST 同一路径开始检查（免费，不调用模型）。", 404);
    return pronunciationCheckFromRow(row);
  }

  /** POST: start (or return) the check of a native render version. */
  start(songId: string, versionId: string): SongPronunciationCheck {
    this.ready();
    const version = new SongService(this.runtime).getVersion(songId, versionId);
    if (this.runtime.getProject(version.project_id).status !== "active") throw new PlatformError("TASK_NOT_RUNNABLE", "歌曲所属项目不是活动状态", "恢复项目后再检查。", 409);
    if (!version.lyrics && version.brief.kind !== "instrumental") throw new PlatformError("VALIDATION_FAILED", "没有歌词的演唱版本不能做发音检查", "只对带歌词的演唱版本或纯器乐版本做对应检查。", 422);
    const audios = version.assets.filter(asset => asset.role === "audio");
    if (audios.length !== 1 || version.assets.some(asset => asset.role === "master"))
      throw new PlatformError("VALIDATION_FAILED", "发音检查针对原生渲染版本（有唯一原音、不是母带版本）", "对渲染出的候选版本发起检查，不是母带版本。", 422);
    const old = this.row(songId, versionId), id = key(songId, versionId);
    if (old?.state === "done") return pronunciationCheckFromRow(old);
    if (old?.state === "running" && this.active.has(id)) return pronunciationCheckFromRow(old);
    const attempt = (old?.attempt ?? 0) + 1, at = new Date().toISOString();
    this.db.prepare(`INSERT INTO song_pronunciation_checks (song_id,version_id,project_id,state,attempt,audio_kind,started_at,kind) VALUES (?,?,?,'running',?,?,?,?)
      ON CONFLICT(song_id,version_id) DO UPDATE SET state='running',attempt=excluded.attempt,engine=NULL,audio_kind=excluded.audio_kind,match_rate=NULL,verdict=NULL,weak_lines_json='[]',
      report_material_id=NULL,report_sha256=NULL,started_at=excluded.started_at,finished_at=NULL,duration_ms=NULL,error_json=NULL,kind=excluded.kind`)
      .run(songId, versionId, version.project_id, attempt, PRONUNCIATION_CHECK_AUDIO, at, version.brief.kind === 'instrumental' ? 'instrumental' : 'pronunciation');
    this.launch(songId, versionId, attempt);
    return pronunciationCheckFromRow(this.row(songId, versionId)!);
  }

  /** Startup: every `running` row nobody executes (the process that started it is gone) is started again. Returns how many were started. */
  resumeInterrupted(): number {
    if (!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='song_pronunciation_checks'").get()) return 0;
    let started = 0;
    for (const row of this.db.prepare("SELECT * FROM song_pronunciation_checks WHERE state='running' ORDER BY started_at").all() as Row[]) {
      if (this.active.has(key(row.song_id, row.version_id))) continue;
      try { this.launch(row.song_id, row.version_id, row.attempt); started++; } catch (error) { console.error("[runtime] pronunciation check resume failed", { song_id: row.song_id, version_id: row.version_id, error: error instanceof Error ? error.message : String(error) }); }
    }
    return started;
  }
  /** Settles when every check started by this instance has finished (tests; also a clean shutdown). */
  async idle(): Promise<void> { while (this.active.size) await Promise.allSettled([...this.active.values()].map(item => item.done)); }
  /** Shutdown: the worker of a running check is stopped; its row stays `running` and the next start runs it again. */
  abortAll(): void { for (const item of this.active.values()) item.abort.abort(); }
  get running(): number { return this.active.size; }

  private launch(songId: string, versionId: string, attempt: number): void {
    const id = key(songId, versionId), abort = new AbortController();
    const done = enqueue(() => this.execute(songId, versionId, attempt, abort.signal)).catch(error => this.settleFailure(songId, versionId, attempt, abort.signal, error)).finally(() => { this.active.delete(id); });
    this.active.set(id, { abort, done });
  }
  private settleFailure(songId: string, versionId: string, attempt: number, signal: AbortSignal, error: unknown): void {
    // A stopped Runtime leaves the row `running`: the next start executes it again (the check is free).
    if (signal.aborted) return;
    const envelope = error instanceof PlatformError ? { code: error.code, message: error.message, fix: error.fix }
      : { code: "INTERNAL_ERROR", message: `本机发音检查失败：${error instanceof Error ? error.message.slice(0, 300) : String(error).slice(0, 300)}`, fix: "重新 POST 发音检查（免费）；持续失败时查看 Runtime 日志里的 R2T2 worker。" };
    try {
      this.db.prepare("UPDATE song_pronunciation_checks SET state='failed',error_json=?,finished_at=? WHERE song_id=? AND version_id=? AND attempt=? AND state='running'")
        .run(JSON.stringify(envelope), new Date().toISOString(), songId, versionId, attempt);
    } catch (writeError) { console.error("[runtime] pronunciation check failure not recorded", writeError); }
  }

  private async execute(songId: string, versionId: string, attempt: number, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    const started = Date.now(), songs = new SongService(this.runtime), version = songs.getVersion(songId, versionId);
    const asset = version.assets.find(item => item.role === "audio")!, material = this.runtime.getMaterialV2(asset.material_id), content = this.runtime.readMaterialV2Bytes(asset.material_id);
    if (material.sha256 !== asset.sha256 || sha(content.bytes) !== asset.sha256) throw new PlatformError("GRAPH_CONFLICT", "版本音频字节与登记 SHA 不一致", "恢复与登记一致的原音频后重新检查。", 409);
    const transcript = await this.transcribe(version.project_id, { material_id: asset.material_id, sha256: asset.sha256 }, content, versionId, attempt, signal);
    signal.throwIfAborted();
    if (version.brief.kind === 'instrumental') {
      const observed = JSON.parse(this.runtime.readMaterialV2Bytes(transcript.material_id).bytes.toString('utf8')) as { text?: unknown; segments?: Array<{ text?: unknown }> };
      if (typeof observed.text !== 'string') throw new PlatformError('GRAPH_CONFLICT', '器乐语音检查缺少实际转写文本', '保留转写回执，修复后重试，不将缺失当作无人声。', 409);
      const heard = observed.text.trim(), verdict = heard ? 'inconclusive' : 'pass';
      const report = { schema: 'acp-instrumental-voice-check-v1', source: { material_id: asset.material_id, sha256: asset.sha256 }, transcript, verdict,
        heard_text: heard, scope: 'local_asr_words_only', humming_and_vocal_timbre: 'requires_listening', absence_of_vocals_verified: false };
      const saved = this.runtime.registerMaterial({ project_id: version.project_id, type_id: 'structured-data', mime_type: 'application/json', retention_class: 'project',
        bytes_base64: Buffer.from(JSON.stringify(report)).toString('base64'), metadata_json: { source: 'instrumental_voice_check', source_material_id: asset.material_id } });
      this.db.prepare(`UPDATE song_pronunciation_checks SET state='done',engine=?,match_rate=NULL,verdict=?,weak_lines_json=?,report_material_id=?,report_sha256=?,finished_at=?,duration_ms=?,error_json=NULL
        WHERE song_id=? AND version_id=? AND attempt=? AND state='running'`).run(LOCAL_PRONUNCIATION_MODEL, verdict, JSON.stringify(heard ? [{ line_id: null, text: '疑似语音，需试听核对', heard: heard.slice(0, 2000), match_rate: null }] : []),
        saved.material_id, saved.sha256, new Date().toISOString(), Date.now() - started, songId, versionId, attempt);
      return;
    }
    const score = this.options.score ?? (async (song: string, version_: string, ref: SongMaterialIdentity) => {
      const located = versionAudioJob(this.runtime, songs.getVersion(song, version_));
      return new LyricsFidelityService(this.runtime).createAsync(song, version_, { job_id: located.jobId, evidence_refs: [], pronunciation: { local: ref } });
    });
    const result = await score(songId, versionId, transcript);
    signal.throwIfAborted();
    const pronunciation = result.report.pronunciation, weak: SongPronunciationWeakLine[] = (pronunciation?.weak_lines ?? []).map(line => ({
      line_id: line.line_id, text: line.expected_text.slice(0, 2000), heard: line.heard_text.slice(0, 2000), match_rate: line.match }));
    const verdict = result.report.verdict;
    if (verdict !== "pass" && verdict !== "failed" && verdict !== "inconclusive") throw new PlatformError("INTERNAL_ERROR", `发音检查得到意外的判定 ${verdict}`, "这是规则实现错误；保留证据并修复代码。", 500);
    this.db.prepare(`UPDATE song_pronunciation_checks SET state='done',engine=?,match_rate=?,verdict=?,weak_lines_json=?,report_material_id=?,report_sha256=?,finished_at=?,duration_ms=?,error_json=NULL
      WHERE song_id=? AND version_id=? AND attempt=? AND state='running'`)
      .run(LOCAL_PRONUNCIATION_MODEL, pronunciation?.decisive_match ?? null, verdict, JSON.stringify(weak.slice(0, 200)), result.report_material.material_id, result.report_material.sha256,
        new Date().toISOString(), Date.now() - started, songId, versionId, attempt);
  }

  /** The local CPU transcription of the version's audio, stored exactly like POST /projects/:id/asr/transcribe does (ledger row, transcript material, lineage), so the
   *  rule can re-verify the receipt later. */
  private async transcribe(projectId: string, source: SongMaterialIdentity, content: { bytes: Buffer; mime: string }, versionId: string, attempt: number, signal: AbortSignal): Promise<SongMaterialIdentity> {
    const store = this.runtime.getStore(), options = { ...R2T2TranscriptionOptions.parse({}), generate_srt: false };
    const binding = this.transcriber.cpuBinding ? await this.transcriber.cpuBinding() : undefined;
    const execution = binding ? { mode: "cpu" as const, binding_sha256: sha(JSON.stringify(binding)) } : undefined;
    const requestHash = sha(JSON.stringify([source.material_id, source.sha256, options, ...(execution ? [execution] : [])]));
    const transcriptionId = `asr_${randomUUID()}`;
    store.db.prepare("INSERT INTO asr_transcriptions (transcription_id,project_id,request_id,request_hash,source_material_id,options_json,status,created_at) VALUES (?,?,?,?,?,?,'running',?)")
      .run(transcriptionId, projectId, `pronunciation-check:${versionId}:${attempt}:${randomUUID()}`, requestHash, source.material_id, JSON.stringify(options), new Date().toISOString());
    try {
      const result = await this.transcriber.transcribeBytes({ bytes: content.bytes, mime_type: content.mime }, options, { run_id: transcriptionId, signal });
      signal.throwIfAborted();
      if (result.source_sha256 !== source.sha256) throw new PlatformError("GRAPH_CONFLICT", "转写结果不是原音频", "保留失败证据并核对源 SHA。", 409);
      if (binding && sha(JSON.stringify(await this.transcriber.cpuBinding!())) !== execution!.binding_sha256) throw new PlatformError("GRAPH_CONFLICT", "本机转写执行文件或模型 pins 在运行期间变化", "核对 Runtime 绑定后重新检查。", 409);
      const staged = Object.entries(r2t2NodeOutputs(result)).map(([port, item]) => ({ port, material: this.runtime.stageMaterial({ type_id: port === "srt" ? "subtitle" : "structured-data", mime_type: item.mime,
        bytes_base64: item.bytes.toString("base64"), project_id: projectId, retention_class: "project", metadata_json: { ...item.metadata, transcription_id: transcriptionId, source_material_id: source.material_id, asr_options: options } }) }));
      return store.transaction(() => {
        signal.throwIfAborted();
        const outputs: { text_material_id: string | null; transcript_material_id: string; srt_material_id: string | null } = { text_material_id: null, transcript_material_id: "", srt_material_id: null };
        for (const { port, material } of staged) {
          const saved = this.runtime.commitStagedMaterial(material);
          outputs[port === "text" ? "text_material_id" : port === "srt" ? "srt_material_id" : "transcript_material_id"] = saved.material_id;
          store.insertLineage({ lineage_id: `lin_${randomUUID()}`, material_id: saved.material_id, derived_from: JSON.stringify([source.material_id]), produced_by: transcriptionId, input_bindings: JSON.stringify({ media: source.material_id }) });
        }
        const response = R2T2TranscriptionResponse.parse({ transcription_id: transcriptionId, project_id: projectId, source_material_id: source.material_id, result, outputs,
          ...(execution ? { execution, execution_binding: binding } : {}) });
        store.db.prepare("UPDATE asr_transcriptions SET status='succeeded',response_json=?,finished_at=? WHERE transcription_id=? AND status='running'")
          .run(JSON.stringify(response), new Date().toISOString(), transcriptionId);
        const transcript = this.runtime.getMaterialV2(outputs.transcript_material_id);
        return { material_id: transcript.material_id, sha256: transcript.sha256 };
      });
    } catch (error) {
      store.db.prepare("UPDATE asr_transcriptions SET status='failed',error_json=?,finished_at=? WHERE transcription_id=? AND status='running'")
        .run(JSON.stringify(error instanceof PlatformError ? error.toEnvelope() : { message: String(error) }), new Date().toISOString(), transcriptionId);
      throw error;
    }
  }
}
