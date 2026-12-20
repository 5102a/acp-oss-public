import {
  CreateMusicSongInput, CreateProjectInput, ImportSelectSongVersionInput, LYRICS_PRONUNCIATION_MIN_MATCH, MusicSongCreated, PlatformError, SONG_ROUND_RENDER_CAP, SONG_MIN_DURATION_SECONDS, SONG_MAX_DURATION_SECONDS, SimpleMusicCandidateRequest,
  SongMaterialIdentity, SongProductionView, SongRejectReason, type SongCreativeFreeze, type Song, type SongProductionVersion, type SongVersion,
} from "@acp/contract";

type SimpleRequest = ReturnType<typeof SimpleMusicCandidateRequest.parse>;
import type { RuntimeService } from "../store.ts";
import { SongService, type SongSnapshot } from "./song-service.ts";
import { SongCreativeFreezeService } from "./song-creative-freeze-service.ts";
import { readPronunciationCheck } from "./song-pronunciation-check-store.ts";
import { estimateCoins, receiptFacts } from "../execution/runninghub-rates.ts";
import { repricedNote } from "../execution/coin-history.ts";
import { NATIVE_COMFY_CLOUD_IDS } from './native-comfy-yue2-source-proof.ts';
import { readSimpleMusicCandidateInput, simpleMusicCandidateRequest } from './simple-candidate-input.ts';
import type { GraphNode } from '@acp/contract';
import { instrumentalMaxDuration } from './instrumental-graph.ts';
import { RequestSongRegenerationInput } from '@acp/contract';
import { createHash } from 'node:crypto';
import { loadConversationRegenerationSource } from './song-conversation-authorization.ts';
import { assertRuntimeAcceptingNewWork } from '../runtime-maintenance.ts';

/** Ordinary native candidate nodes are named `music_simple_<hash>` (MusicWorkspaceService.prepareSimple); their jobs are the renders of the song. One Song per Project on this route. */
export const SIMPLE_RENDER_NODE_PREFIX = "music_simple_";
/** A version registered by `completeSimple` for a job carries this idempotency key (`simple:<node_id>:<job_id>`). */
export const simpleVersionKey = (nodeId: string, jobId: string) => `simple:${nodeId}:${jobId}`;
/** The idempotency-key namespace of `acp music release-import` (songs and versions it creates); the import-select route accepts only these. */
export const RELEASE_IMPORT_KEY_PREFIX = "release-import-";
/** `POST /music/songs` stores its idempotency key under this prefix on the Song. */
const MUSIC_SONG_KEY_PREFIX = "music-song:";
const IN_FLIGHT = ["queued", "running", "reconciling"];
const percent = (ratio: number) => `${Number((ratio * 100).toFixed(1))}%`;

type RenderMeta = { version_id: string; node_id: string; job_id: string; seed: number | null; region: "cn" | "international" | null; site_reason: string | null; freeze_sha256?: string | null; created_at: string };
type RejectRow = { acceptance_id: string; version_id: string; notes: string | null; reasons_json: string | null; created_at: string };

/**
 * Song production (docs/product-spec.md section 1.3-1.9, 5.1): rounds, the hard render cap, the handover and the next step, all derived from the song's
 * freezes, native render records, jobs, local pronunciation checks and the user's acceptances. The Runtime owns the counts and the refusals; the agent reads the view.
 */
export class SongProductionService {
  private readonly freezes: SongCreativeFreezeService;
  constructor(readonly runtime: RuntimeService) { this.freezes = new SongCreativeFreezeService(runtime); }
  private get db() { return this.runtime.getStore().db; }
  private has(table: string): boolean { return this.runtime.getStore().hasTable(table); }

  requestRegeneration(songId: string, raw: unknown): SongProductionView {
    const input = RequestSongRegenerationInput.parse(raw), request = JSON.stringify({ song_id: songId, ...input });
    const eventId = 'songev_regenerate_' + createHash('sha256').update(input.thread_id + '\0' + input.message_id).digest('hex');
    return this.runtime.getStore().transaction(() => {
      const prior = this.db.prepare("SELECT detail_json FROM song_events WHERE event_id=? AND kind='regeneration_requested'").get(eventId);
      if (prior) {
        if (JSON.parse(String(prior.detail_json)).request !== request) throw new PlatformError('IDEMPOTENCY_CONFLICT', '同一用户指令已绑定其他歌曲或版本', '读取原歌曲生产状态，不重复开启轮次。', 409);
        return this.view(songId);
      }
      const song = new SongService(this.runtime).get(songId), view = this.view(songId);
      this.runtime.assertProjectWritable(song.project_id); assertRuntimeAcceptingNewWork(this.runtime.getStore(), '对话重生成');
      const latest = view.versions.filter(version => version.round === view.round).at(-1);
      if (song.revision !== input.expected_revision || !['awaiting_user', 'failed'].includes(view.state) || view.renders_in_flight || !latest || ![latest.version_id, latest.master_version_id].includes(input.version_id))
        throw new PlatformError('GRAPH_CONFLICT', '歌曲状态或目标版本已变化，不能开启重生成轮次', '读取 songs get 和 music-workspace production，核对当前待试听版本。', 409);
      const version = new SongService(this.runtime).getVersion(songId, input.version_id);
      const source = loadConversationRegenerationSource(input.thread_id, input.message_id);
      const named = source.user_words.match(/(?:重新生成|再(?:优化)?生成|再?优化(?:生成)?一版|重做一版)(?:一版|一次|一首)?\s*《([^》]+)》/);
      if (named && named[1] !== song.brief.title) throw new PlatformError('GRAPH_CONFLICT', '用户指令指定的是另一首歌', '使用该歌曲的真实重生成指令。', 409);
      if (Date.parse(source.timestamp) < Date.parse(version.created_at) || Date.parse(source.timestamp) > Date.now()) throw new PlatformError('GRAPH_CONFLICT', '重生成指令早于目标版本或时间无效', '使用用户对当前版本发出的真实指令，不复用旧消息。', 409);
      const at = new Date(Math.max(Date.now(), Date.parse(version.created_at) + 1)).toISOString();
      this.db.prepare('UPDATE songs SET revision=revision+1,updated_at=? WHERE song_id=?').run(at, songId);
      this.db.prepare('INSERT INTO song_events VALUES(?,?,?,?,?,?,?)').run(eventId, songId, song.revision + 1, 'regeneration_requested', input.version_id, JSON.stringify({ request, source, web_click_claimed: false }), at);
      return this.view(songId);
    });
  }

  // ---- song creation / import selection ------------------------------------------------------------------------------------------------------------
  /**
   * POST /music/songs: the Project and the Song with its brief in one call, without rendering (idempotent by key: the same key + brief returns the same ids with
   * created=false; the same key with another brief is 409). The native route keeps one Song per Project.
   */
  createSong(raw: unknown): MusicSongCreated {
    const input = CreateMusicSongInput.parse(raw), key = MUSIC_SONG_KEY_PREFIX + input.idempotency_key, songs = new SongService(this.runtime);
    return this.runtime.getStore().transaction(() => {
      const old = this.db.prepare("SELECT project_id FROM songs WHERE idempotency_key=? ORDER BY rowid LIMIT 1").get(key) as { project_id: string } | undefined;
      if (old) {
        if (input.project_id && input.project_id !== old.project_id) throw new PlatformError('IDEMPOTENCY_CONFLICT', '同一个歌曲请求键绑定其他创作项目', '沿原创作项目和歌曲恢复，不复制回执到新项目。', 409);
        const song = songs.create(old.project_id, { idempotency_key: key, brief: input.brief });
        return MusicSongCreated.parse({ project_id: song.project_id, song_id: song.song_id, created: false, revision: song.revision });
      }
      const project = input.project_id ? this.runtime.getProject(input.project_id) : this.runtime.createProject(CreateProjectInput.parse({ name: input.project_name ?? input.brief.title }));
      this.runtime.assertProjectWritable(project.project_id);
      if (songs.list(project.project_id).length) throw new PlatformError('GRAPH_CONFLICT', '创作项目已有关联歌曲', '沿原 song_id 冻结，不在同项目新建第二首原生歌曲。', 409);
      const song = songs.create(project.project_id, { idempotency_key: key, brief: input.brief });
      return MusicSongCreated.parse({ project_id: song.project_id, song_id: song.song_id, created: true, revision: song.revision });
    });
  }

  /**
   * POST /songs/:song_id/versions/:version_id/import-select: the one selection that needs no user click (spec 1.13). It is the automatic step of
   * `acp music release-import`, so the server verifies what that import creates: the Song and the Version carry the import's idempotency-key namespace, and the
   * Song has no selected version yet (or this very version is already selected - a replay). Everything else about selecting stays the user's decision.
   */
  importSelect(songId: string, versionId: string, raw: unknown): Song {
    const input = ImportSelectSongVersionInput.parse(raw), songs = new SongService(this.runtime), song = songs.get(songId), version = songs.getVersion(songId, versionId);
    const songKey = (this.db.prepare("SELECT idempotency_key FROM songs WHERE song_id=?").get(songId) as { idempotency_key: string }).idempotency_key;
    const versionKey = (this.db.prepare("SELECT idempotency_key FROM song_versions WHERE version_id=?").get(version.version_id) as { idempotency_key: string }).idempotency_key;
    if (!songKey.startsWith(RELEASE_IMPORT_KEY_PREFIX) || !versionKey.startsWith(RELEASE_IMPORT_KEY_PREFIX))
      throw new PlatformError("HUMAN_ONLY", "这个选版不是发行导入的自动步骤，只有用户能在页面上选版", "请用户在歌曲页面点按钮；只有 acp music release-import 创建的歌曲和版本才能自动选版。", 403);
    if (song.selected_version_id === version.version_id) return song;
    if (song.selected_version_id !== null)
      throw new PlatformError("HUMAN_ONLY", "这首歌已经选过版，换版是用户在页面上的决定", "请用户在歌曲页面点按钮；Agent 不能代点。", 403);
    return songs.select(songId, { version_id: version.version_id, expected_revision: input.expected_revision });
  }

  // ---- recording -------------------------------------------------------------------------------------------------------------------------------
  /** Written when a native candidate version is registered: the actual site, the reason given for it and the seed. Idempotent (append-only table). */
  recordRender(version: SongVersion, node: { node_id: string; job_id: string; seed: number | null; site_reason: string | null; freeze_sha256: string | null }): void {
    if (!this.has("song_version_render_meta")) return;
    this.db.prepare("INSERT OR IGNORE INTO song_version_render_meta (version_id,song_id,node_id,job_id,seed,region,site_reason,freeze_sha256,created_at) VALUES (?,?,?,?,?,?,?,?,?)")
      .run(version.version_id, version.song_id, node.node_id, node.job_id, node.seed, this.regionOfJob(node.job_id), node.site_reason, node.freeze_sha256, new Date().toISOString());
  }
  private receipts(jobId: string): Array<Record<string, any>> {
    if (!this.has("graph_jobs") || !this.has("graph_provider_tasks")) return [];
    const job = this.db.prepare("SELECT run_ids_json FROM graph_jobs WHERE job_id=?").get(jobId) as { run_ids_json: string } | undefined;
    if (!job) return [];
    let runs: unknown; try { runs = JSON.parse(job.run_ids_json); } catch { return []; }
    if (Array.isArray(runs) && runs.length === 1) {
      const provider = this.db.prepare('SELECT receipt_json FROM graph_provider_tasks WHERE node_run_id=?').get(String(runs[0]));
      const receipt = provider ? JSON.parse(String(provider.receipt_json)) : null;
      if (receipt?.inline_graph_ref?.kind === 'music_instrumental') {
        const run = this.db.prepare('SELECT inputs_json FROM graph_node_runs WHERE node_run_id=?').get(String(runs[0]))!;
        const transfer = this.db.prepare('SELECT r.inputs_json FROM graph_node_runs r JOIN material_lineages l ON l.produced_by=r.node_run_id WHERE l.material_id=?').get(JSON.parse(String(run.inputs_json)).abc)!;
        const plan = this.db.prepare('SELECT produced_by FROM material_lineages WHERE material_id=?').get(JSON.parse(String(transfer.inputs_json)).abc)!;
        runs.push(plan.produced_by);
      } else return receipt && typeof receipt === "object" ? [receipt] : [];
    }
    return (Array.isArray(runs) ? runs : []).flatMap(run => {
      const row = this.db.prepare("SELECT receipt_json FROM graph_provider_tasks WHERE node_run_id=?").get(String(run)) as { receipt_json: string } | undefined;
      try { const receipt = row ? JSON.parse(row.receipt_json) : null; return receipt && typeof receipt === "object" ? [receipt] : []; } catch { return []; }
    });
  }
  private regionOfJob(jobId: string, receipts = this.receipts(jobId)): "cn" | "international" | null {
    for (const receipt of receipts) { const region = receipt.runninghub_site?.region; if (region === "cn" || region === "international") return region; }
    return null;
  }
  /** RunningHub coins the render consumed, from its saved provider receipt (`output_files[].consumeCoins`, all files equal); null when unknown. */
  private coinsOfJob(jobId: string, receipts = this.receipts(jobId)): number | null {
    const amounts: number[] = [];
    for (const receipt of receipts) {
      const files = Array.isArray(receipt.output_files) ? receipt.output_files : [];
      const part: number[] = [];
      for (const file of files) {
        const value = file?.consumeCoins, amount = (typeof value === "number" || (typeof value === "string" && value.trim())) ? Number(value) : NaN;
        if (!Number.isFinite(amount) || amount < 0) return null;
        part.push(amount);
      }
      if (!part.length || part.some(amount => amount !== part[0])) return null;
      amounts.push(part[0]!);
    }
    return amounts.length ? amounts.reduce((sum, amount) => sum + amount, 0) : null;
  }

  /** The render's cost for an estimate: at today's RunningHub rates when its run time is known (docs/product-spec.md 5.4), else what it was charged; null when unknown. */
  private estimateOfJob(jobId: string, receipts = this.receipts(jobId), coins = this.coinsOfJob(jobId, receipts)): { coins: number; repriced: boolean } | null {
    if (coins === null) return null;
    const estimates = receipts.map(receipt => receiptFacts(receipt)).map(facts => facts ? estimateCoins(facts) : null);
    return estimates.length && estimates.every(value => value !== null) ? { coins: estimates.reduce((sum, value) => sum + value!.coins, 0), repriced: estimates.some(value => value!.repriced) } : null;
  }

  // ---- the view --------------------------------------------------------------------------------------------------------------------------------
  list(projectId?: string): SongProductionView[] {
    const rows = (projectId
      ? this.db.prepare("SELECT song_id FROM songs WHERE project_id=? ORDER BY rowid").all(projectId)
      : this.db.prepare("SELECT s.song_id FROM songs s JOIN projects p ON p.project_id=s.project_id WHERE p.status='active' ORDER BY s.rowid").all()) as Array<{ song_id: string }>;
    if (projectId) this.runtime.getProject(projectId);
    const views: SongProductionView[] = [];
    for (const row of rows) {
      try { views.push(this.view(row.song_id)); } catch (error) { console.error("[runtime] song production view skipped", { song_id: row.song_id, error: error instanceof Error ? error.message : String(error) }); }
    }
    return views;
  }

  /** The production view of a song that has a creative freeze; null for older songs without one (they keep the older gates). */
  viewIfFrozen(songId: string, snapshot?: SongSnapshot): SongProductionView | null {
    const freeze = this.freezes.latest(songId);
    return freeze ? this.view(songId, snapshot, freeze) : null;
  }

  /** The native render records of the song's versions: the saved metadata row, else what the registration key `simple:<node>:<job>` already says (a crash between the version and its metadata). */
  private renderRecords(songId: string): Map<string, RenderMeta> {
    const meta = new Map<string, RenderMeta>();
    if (this.has("song_version_render_meta"))
      for (const row of this.db.prepare("SELECT version_id,node_id,job_id,seed,region,site_reason,freeze_sha256,created_at FROM song_version_render_meta WHERE song_id=?").all(songId) as RenderMeta[]) meta.set(row.version_id, row);
    for (const row of this.db.prepare("SELECT version_id,idempotency_key,created_at FROM song_versions WHERE song_id=? AND idempotency_key LIKE 'simple:%'").all(songId) as Array<{ version_id: string; idempotency_key: string; created_at: string }>) {
      if (meta.has(row.version_id)) continue;
      const [, node, job] = row.idempotency_key.split(":");
      if (node?.startsWith(SIMPLE_RENDER_NODE_PREFIX) && job) meta.set(row.version_id, { version_id: row.version_id, node_id: node, job_id: job, seed: null, region: null, site_reason: null, created_at: row.created_at });
    }
    return meta;
  }

  view(songId: string, snapshot?: SongSnapshot, knownFreeze?: SongCreativeFreeze): SongProductionView {
    const songs = new SongService(this.runtime), song = snapshot?.song ?? songs.get(songId), all = snapshot?.versions ?? songs.listVersions(songId);
    const freeze = knownFreeze ?? this.freezes.latest(songId), firstFreeze = this.freezes.first(songId);
    const meta = this.renderRecords(songId);
    // Renders belong to the production only from the first freeze on (versions rendered before the freeze existed are history, not rounds).
    const renders = all.filter(version => meta.has(version.version_id) && firstFreeze !== null && version.created_at >= firstFreeze.created_at);
    const rootOf = (versionId: string): SongVersion | null => {
      let current: SongVersion | undefined = all.find(version => version.version_id === versionId);
      for (let hops = 0; current && hops < 8; hops++) {
        if (renders.includes(current)) return current;
        current = current.parent_version_id ? all.find(version => version.version_id === current!.parent_version_id) : undefined;
      }
      return null;
    };

    // Rounds: round 1 starts at the first freeze; a user reject of a version of the current round opens the next one.
    const openings: Array<{ round: number; by: 'user_reject' | 'user_request'; at: string; reasons: SongRejectReason[]; note: string | null }> = [];
    let current = 1;
    const roundAt = (createdAt: string) => 1 + openings.filter(opening => opening.at <= createdAt).length;
    if (this.has("song_human_acceptances")) {
      const rejects = (this.db.prepare("SELECT acceptance_id,version_id,notes,reasons_json,created_at FROM song_human_acceptances WHERE song_id=? AND decision='reject' ORDER BY created_at, rowid").all(songId) as RejectRow[]).map(row => ({ ...row, by: 'user_reject' as const }));
      const requests = this.db.prepare("SELECT event_id,version_id,detail_json,created_at FROM song_events WHERE song_id=? AND kind='regeneration_requested' ORDER BY created_at,rowid").all(songId).map(row => ({ acceptance_id: String(row.event_id), version_id: String(row.version_id), notes: JSON.parse(String(row.detail_json)).source.user_words as string, reasons_json: '["other"]', created_at: String(row.created_at), by: 'user_request' as const }));
      for (const reject of [...rejects, ...requests].sort((a, b) => a.created_at.localeCompare(b.created_at))) {
        const root = rootOf(reject.version_id);
        if (!root || roundAt(root.created_at) !== current) continue;
        let reasons: SongRejectReason[] = [];
        try { reasons = reject.reasons_json ? SongRejectReason.array().parse(JSON.parse(reject.reasons_json)) : []; } catch { reasons = []; }
        current += 1;
        openings.push({ round: current, by: reject.by, at: reject.created_at, reasons, note: reject.notes });
      }
    }
    const round = freeze ? current : 0;
    const roundOf = (version: SongVersion) => roundAt(version.created_at);

    // Jobs of this song's renders: in flight = queued / running (or finished without a registered version yet), counted from the first freeze on.
    const registered = new Set((this.db.prepare("SELECT idempotency_key FROM song_versions WHERE song_id=? AND idempotency_key LIKE 'simple:%'").all(songId) as Array<{ idempotency_key: string }>).map(row => row.idempotency_key));
    let inFlight = 0;
    if (this.has("graph_jobs") && firstFreeze) {
      for (const job of this.db.prepare("SELECT job_id,node_id,status,created_at FROM graph_jobs WHERE project_id=? AND substr(node_id,1,13)=?").all(song.project_id, SIMPLE_RENDER_NODE_PREFIX) as Array<{ job_id: string; node_id: string; status: string; created_at: string }>) {
        if (job.created_at < firstFreeze.created_at) continue;
        if (IN_FLIGHT.includes(job.status) || (job.status === "succeeded" && !registered.has(simpleVersionKey(job.node_id, job.job_id)))) inFlight++;
      }
    }

    const receiptsByJob = new Map<string, ReturnType<SongProductionService["receipts"]>>();
    const versions: SongProductionVersion[] = renders.map(version => {
      const record = meta.get(version.version_id)!, children = all.filter(child => child.parent_version_id === version.version_id && child.assets.some(asset => asset.role === "master"));
      const master = children.at(-1) ?? null;
      const audio = version.assets.find(asset => asset.role === 'audio');
      const facts = audio ? this.runtime.getMaterialV2(audio.material_id).metadata_json.source_artifact as { sha256?: string; duration_seconds?: number } | undefined : undefined;
      const duration = facts?.sha256 === audio?.sha256 && Number.isFinite(facts?.duration_seconds) && facts!.duration_seconds! > 0 ? facts!.duration_seconds! : null;
      // Legacy records have no frozen native source identity; do not reinterpret their old acceptance.
      const durationAccepted = record.freeze_sha256 ? duration !== null && duration >= SONG_MIN_DURATION_SECONDS && duration <= SONG_MAX_DURATION_SECONDS : null;
      const receipts = this.receipts(record.job_id);
      receiptsByJob.set(record.job_id, receipts);
      return { version_id: version.version_id, round: roundOf(version), created_at: version.created_at, seed: record.seed, region: record.region ?? this.regionOfJob(record.job_id, receipts),
        duration_sec: duration, duration_accepted: durationAccepted,
        site_reason: record.site_reason, coins: this.coinsOfJob(record.job_id, receipts), check: readPronunciationCheck(this.runtime, songId, version.version_id),
        master_version_id: master?.version_id ?? null, mp3: master ? this.mp3Of(master) : null };
    });
    const inRound = versions.filter(version => version.round === current);
    const eligible = inRound.filter(version => version.duration_accepted !== false);
    const known = (list: SongProductionVersion[]) => list.map(version => version.coins).filter((coins): coins is number => coins !== null);
    const sum = (list: number[]) => list.length ? Number(list.reduce((a, b) => a + b, 0).toFixed(6)) : null;

    // Handover: the first passing version of the round; else, after 3 renders whose checks are all done, the best match (a tie: the latest).
    const instrumental = song.brief.kind === 'instrumental';
    const suspectedWords = (version: SongProductionVersion) => version.check!.weak_lines.reduce((sum, line) => sum + (line.heard?.length ?? 0), 0);
    let handover: SongProductionView["handover"] = null;
    const passing = eligible.find(version => version.check?.state === "done" && version.check.verdict === "pass");
    if (passing) handover = { version_id: passing.version_id, kind: "pass", match_rate: passing.check!.match_rate, reason: instrumental ? '器乐曲谱保留检查通过，本机未识别到歌词；哼唱与人声音色仍须试听核对'
      : `第 ${inRound.indexOf(passing) + 1} 次渲染的发音匹配率 ${passing.check!.match_rate === null ? "" : percent(passing.check!.match_rate)}，达到 ${percent(LYRICS_PRONUNCIATION_MIN_MATCH)}` };
    else if (inRound.length >= SONG_ROUND_RENDER_CAP && eligible.length && eligible.every(version => version.check?.state === "done")) {
      let best = eligible[0]!;
      for (const version of eligible) if (instrumental ? suspectedWords(version) <= suspectedWords(best) : (version.check!.match_rate ?? -1) >= (best.check!.match_rate ?? -1)) best = version;
      handover = { version_id: best.version_id, kind: "best_of", match_rate: best.check!.match_rate, reason: instrumental ? `${SONG_ROUND_RENDER_CAP} 次渲染均识别到疑似语音，交识别文本最少的一版试听核对；不代表已确认无人声`
        : `${SONG_ROUND_RENDER_CAP} 次渲染都未到 ${percent(LYRICS_PRONUNCIATION_MIN_MATCH)}，挑匹配率最高的一版` };
      if (eligible.length !== inRound.length) handover.reason = `本轮${inRound.length}次渲染结束，排除${inRound.length - eligible.length}个时长不合规版本；从${eligible.length}个时长合规版本中${instrumental ? '挑疑似文字最少的一版，哼唱仍需试听' : '挑发音匹配率最高的一版'}交试听`;
    }

    const command = `acp music-workspace auto ${song.project_id} --song ${song.song_id}`;
    const handedVersion = handover ? versions.find(version => version.version_id === handover!.version_id)! : null;
    let state: SongProductionView["state"], next: SongProductionView["next"];
    // Finalized means the user's own 确认定稿: an older agent finalization (historical pipeline) is not one, so such a song still waits for the user.
    const finalizedVersionId = song.finalization?.kind === "human" && song.finalized_version_id ? song.finalized_version_id : null;
    if (finalizedVersionId) { state = "finalized"; next = { owner: "system", action: "已定稿", command: null }; }
    else if (!freeze) { state = "needs_freeze"; next = { owner: "agent", action: "完成写词评审后 acp music-create freeze", command: null }; }
    else if (inFlight > 0) { state = "rendering"; next = { owner: "agent", action: "渲染进行中，等它完成并登记版本", command }; }
    else if (handover) {
      if (!handedVersion!.master_version_id) { state = "post_production"; next = { owner: "agent", action: "给交付的版本做母带和 MP3，然后交用户试听", command }; }
      else { state = "awaiting_user"; next = { owner: "user", action: "在歌曲页面试听后点确认定稿或不认可", command: null }; }
    }
    else if (inRound.length >= SONG_ROUND_RENDER_CAP && !eligible.length) {
      state = 'failed'; next = { owner: 'agent', command: null, action: `本轮${SONG_ROUND_RENDER_CAP}次渲染均未满足实际时长2–5分钟，制作失败；保留原音和费用记录，诊断生成链路后再处理，不交付超时版本或继续付费` };
    }
    else if (eligible.some(version => version.check?.state !== "done")) {
      state = "checking";
      const unstarted = eligible.find(version => version.check === null);
      next = { owner: "agent", command, action: instrumental ? '器乐语音检查中（免费）；仅检测识别出的文字，人声音色仍由试听核对' : inRound.some(version => version.check?.state === "failed") ? "本机发音检查没有完成，重新发起检查（免费）"
        : unstarted ? `发起本机发音检查（免费）：POST /songs/${song.song_id}/versions/${unstarted.version_id}/pronunciation-check` : "等本机发音检查完成" };
    }
    else if (inRound.length === 0) { state = "ready_to_render"; next = { owner: "agent", action: round > 1 ? (openings.at(-1)?.by === "user_request" ? "用户在对话中要求重生成，按要求修改后开始新一轮渲染" : "用户不认可，按原因修改后开始新一轮渲染") : "冻结的歌词和风格可以渲染", command }; }
    else { state = "needs_rework"; next = { owner: "agent", action: inRound.some(version => version.duration_accepted === false) ? `实际时长未满足2–5分钟，重新生成完整作品（本轮已 ${inRound.length}/${SONG_ROUND_RENDER_CAP} 次）；不截断原音` : instrumental ? `识别到疑似语音，用同一冻结器乐方案重新渲染（本轮已 ${inRound.length}/${SONG_ROUND_RENDER_CAP} 次）`
      : `发音匹配未到 ${percent(LYRICS_PRONUNCIATION_MIN_MATCH)}，用同一冻结歌词重新渲染（本轮已 ${inRound.length}/${SONG_ROUND_RENDER_CAP} 次）`, command }; }

    const opened = current === 1 ? (freeze ? { by: "initial" as const, at: firstFreeze?.created_at ?? null, reasons: [] as SongRejectReason[], note: null } : null)
      : { by: openings.at(-1)!.by, at: openings.at(-1)!.at, reasons: openings.at(-1)!.reasons, note: openings.at(-1)!.note };
    return SongProductionView.parse({ schema: "acp-song-production-v1", song_id: song.song_id, project_id: song.project_id, title: song.brief.title, freeze, round, round_opened: round === 0 ? null : opened,
      render_cap: SONG_ROUND_RENDER_CAP, renders_in_round: inRound.length, renders_in_flight: inFlight, coins_in_round: sum(known(inRound)), coins_total: sum(known(versions)),
      versions, handover, finalized_version_id: finalizedVersionId, state, next,
      estimate: state === "ready_to_render" || state === "needs_rework" ? this.renderEstimate(versions.map(version => { const job = meta.get(version.version_id)!.job_id; return this.estimateOfJob(job, receiptsByJob.get(job), version.coins); }).filter((item): item is { coins: number; repriced: boolean } => item !== null), receiptsByJob) : null });
  }

  /**
   * What the next render is expected to cost (an estimate, never a quote): the median of this song's earlier renders, else of the Runtime's recent renders (international first, as
   * the next render goes there first). No saved receipt with a readable amount means no number.
   */
  private renderEstimate(ownSamples: Array<{ coins: number; repriced: boolean }>, receiptsByJob: ReadonlyMap<string, ReturnType<SongProductionService["receipts"]>>): NonNullable<SongProductionView["estimate"]> {
    const median = (values: number[]) => { const sorted = [...values].sort((a, b) => a - b), mid = sorted.length >> 1; return Number((sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2).toFixed(2)); };
    const own = ownSamples.map(sample => sample.coins), note = (list: Array<{ repriced: boolean }>) => repricedNote(list.filter(sample => sample.repriced).length);
    if (own.length) return { per_render_coins: median(own), basis: `这首歌前 ${own.length} 次渲染的实际金币中位数${note(ownSamples)}；不是报价` };
    if (this.has("song_version_render_meta")) {
      const rows = this.db.prepare("SELECT job_id,region FROM song_version_render_meta ORDER BY rowid DESC LIMIT 30").all() as Array<{ job_id: string; region: string | null }>;
      const recent = rows.map(row => ({ region: row.region, sample: this.estimateOfJob(row.job_id, receiptsByJob.get(row.job_id)) }))
        .filter((row): row is { region: string | null; sample: { coins: number; repriced: boolean } } => row.sample !== null)
        .map(row => ({ region: row.region, coins: row.sample.coins, repriced: row.sample.repriced }));
      const international = recent.filter(row => row.region === "international"), used = international.length ? international : recent;
      if (used.length) return { per_render_coins: median(used.map(row => row.coins)), basis: `最近 ${used.length} 次歌曲渲染（${international.length ? "国际站" : "各站"}）的实际金币中位数${note(used)}；不是报价` };
    }
    return { per_render_coins: null, basis: "暂无历史估算，花费以实际为准" };
  }

  private mp3Of(master: SongVersion): SongMaterialIdentity | null {
    for (const asset of master.assets) {
      try { if (this.runtime.getMaterialV2(asset.material_id).mime_type === "audio/mpeg") return { material_id: asset.material_id, sha256: asset.sha256 }; } catch { /* unreadable descriptor: no mp3 shown */ }
    }
    return null;
  }

  // ---- the refusals ------------------------------------------------------------------------------------------------------------------------------
  /**
   * A new render of the song is refused with 409 SONG_ROUND_HANDED_OVER when the round already has a version handed to the user (a passing one, or the best of 3),
   * and with 409 SONG_ROUND_RENDER_CAP when successes + renders in flight reached the cap. Independent of the paid gate's audit/enforce mode.
   */
  assertRenderAllowed(songId: string): void {
    const view = this.view(songId);
    if (view.handover || view.finalized_version_id) {
      const finalized = view.finalized_version_id !== null;
      throw new PlatformError("SONG_ROUND_HANDED_OVER", finalized ? "这首歌已经定稿，不再渲染" : `本轮已有交给用户的版本（${view.handover!.reason}），不再渲染`,
        finalized ? "不需要再渲染；用户在歌曲页面不认可后才会开始新一轮。" : "等用户在歌曲页面试听后的决定（确认定稿或不认可）；只有用户不认可才开新一轮，Agent 不能自己开。", 409);
    }
    if (view.renders_in_round + view.renders_in_flight >= SONG_ROUND_RENDER_CAP)
      throw new PlatformError("SONG_ROUND_RENDER_CAP", `本轮已有 ${view.renders_in_round} 次成功渲染、${view.renders_in_flight} 次在渲染，达到上限 ${SONG_ROUND_RENDER_CAP}，不再渲染`,
        "等本轮的渲染和发音检查结束，平台会挑出交给用户的版本；之后等用户在歌曲页面的决定，不要再提交渲染。", 409);
  }

  /**
   * Prepare time: a render request of a song must carry the latest creative freeze and the round must have room. The song may not exist yet
   * (`songId` null: a first render of a new project), which is "not frozen" by definition.
   */
  assertPrepareAllowed(songId: string | null, request: { brief: SimpleRequest["input"]["brief"]; lyrics: string; freeze_sha256?: string | undefined }): void {
    this.freezes.assertRenderAllowed(songId, request);
    this.assertRenderAllowed(songId!);
  }

  /**
   * Submit time (GraphJobService.submit, a NEW job only): the cap and the freeze are checked again at the moment a paid job would be created, for the native
   * simple-candidate node `music_simple_*`. A node prepared against an older freeze is refused as CREATIVE_MISMATCH. Other nodes are not affected.
   */
  assertSubmitAllowed(projectId: string, nodeId: string): void {
    if (!nodeId.startsWith(SIMPLE_RENDER_NODE_PREFIX) && !nodeId.startsWith('music_plan_')) { this.assertNotBypassingProduction(projectId, nodeId); return; }
    const request = this.simpleRequestOfNode(projectId, nodeId);
    if (!request) throw new PlatformError('CREATIVE_NOT_FROZEN', '原生歌曲渲染节点没有可核验的冻结候选输入', '使用已完成创作冻结的 music-workspace run/auto；不能去掉候选身份或另建未计数节点。', 409);
    if (request.input.brief.kind === 'instrumental' && instrumentalMaxDuration(request.native_template!) !== SONG_MAX_DURATION_SECONDS)
      throw new PlatformError('GRAPH_CONFLICT', '旧器乐节点允许超过5分钟，不能新建付费任务', '用当前冻结重新准备最长300秒的候选；已有Job仍按原身份恢复和只读对账。', 409);
    this.freezes.assertRenderAllowed(request.song_id, request.input);
    this.assertRenderAllowed(request.song_id);
  }
  /**
   * Other native YuE2 nodes would render outside the counted round and verified candidate. New prepares all use the simple candidate path.
   * This check runs only for new jobs. Existing jobs keep their original idempotent replay and recovery path.
   */
  private assertNotBypassingProduction(projectId: string, nodeId: string): void {
    const params = this.nodeParams(projectId, nodeId);
    if (!params || params.native_comfy_yue2_binding_id === undefined && params.instrumental_yue2_binding_id === undefined
      && !['music_plan', 'music_instrumental'].includes(String((params.runninghub_inline_graph_ref as { kind?: string } | undefined)?.kind)) && !NATIVE_COMFY_CLOUD_IDS.includes(String(params.runninghub_workflow_id))) return;
    throw new PlatformError("CREATIVE_NOT_FROZEN", `原生歌曲节点缺少已核验的本轮候选，不能核对创作冻结和每轮 ${SONG_ROUND_RENDER_CAP} 次上限`,
      "完成创作冻结后用 acp music-workspace auto <project_id> --song <song_id>，或通过 prepare/run 建立冻结候选；原任务沿原 Job ID 恢复。", 409);
  }
  private nodeParams(projectId: string, nodeId: string): Record<string, unknown> | null {
    const store = this.runtime.getStore(), pointer = store.getGraphPointer(projectId), revision = pointer ? store.getGraphRevision(projectId, pointer.current_revision) : undefined;
    if (!revision) return null;
    const node = ((JSON.parse(revision.graph_json) as { nodes?: Array<{ id?: string; params?: Record<string, unknown> }> }).nodes ?? []).find(item => item.id === nodeId);
    return node?.params ?? null;
  }
  private simpleRequestOfNode(projectId: string, nodeId: string): SimpleRequest | null {
    const store = this.runtime.getStore(), pointer = store.getGraphPointer(projectId), revision = pointer ? store.getGraphRevision(projectId, pointer.current_revision) : undefined;
    if (!revision) return null;
    const node = ((JSON.parse(revision.graph_json) as { nodes?: Array<{ id?: string; params?: Record<string, unknown> }> }).nodes ?? []).find(item => item.id === nodeId);
    const params = node?.params;
    // Only the native Comfy YuE2 simple candidates are production renders; older shapes keep their own gates.
    if (!params || params.native_comfy_yue2_binding_id === undefined && params.instrumental_yue2_binding_id === undefined || params.workbench_music_candidate_input === undefined) return null;
    const source = readSimpleMusicCandidateInput(this.runtime, projectId, node as GraphNode);
    return source ? simpleMusicCandidateRequest(node as GraphNode, { music_candidate_input: source }) : null;
  }
}
