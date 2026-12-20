import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  MUSIC_PIPELINE_FINALIZE_REASON, MUSIC_PIPELINE_FINALIZE_REVIEWER, MUSIC_PIPELINE_RUN_KEY_PREFIX, MUSIC_PIPELINE_STAGES, MUSIC_PAID_RENDER_STANDING_AUTHORIZATION_REASON,
  MusicCandidateSelectionSummary, MusicCoverCandidatesSummary, MusicLyricsAlignmentSummary, MusicMvCandidateSummary,
  MusicPipelineRun, MusicPipelineRunKey, MusicPipelineSongDetail, MusicPipelineSongListQuery, MusicPipelineSongSummary, musicPipelineNeedsUser, PlatformError, SONG_REJECT_REASON_LABELS, SongRejectReason,
  YUE2_LICENSE_PENDING_MESSAGE,
  UpsertMusicPipelineRunInput, type MaterialDescriptor, type MusicPipelineCoverCandidates, type MusicPipelineLyricsAlignmentReview, type MusicPipelineSelection, type MusicPaidConfirmation, type MusicPipelineCandidate,
  type MusicPipelineFinalizeReplaces, type MusicPipelineFinalizeRequest, type MusicPipelineLyricsAttentionLine, type MusicPipelineLyricsReport, type MusicPipelineModelListening, type MusicPipelineRelease,
  type MusicPipelineMV, type MusicPipelineNextStep, type MusicPipelinePlatformStatus, type MusicPipelineStage, type MusicPipelineStageId, type MusicPipelineStageState, type MusicPipelineVersionSummary, type Song,
  type GraphNode, type SelectSongVersionInput, type SongAssetReference, type SongCreativeFreeze, type SongHumanAcceptance, type SongMaterialIdentity, type SongMVConfirmation, type SongProductionView, type SongReleaseAuthorization, type SongVersion,
  verifyCreativeEvidence, pipelineStageJobs, type PipelineJobInput, type SongReleaseHistoryRecord,
} from "@acp/contract";
import type { RuntimeService } from "../store.ts";
import { job, jobId, partJob, releaseChecks, stageJob, withJobs } from "./music-pipeline-jobs.ts";
import { ffprobe } from "../media/ff.ts";
import { snapshotHash } from "../execution/json-snapshot.ts";
import { SongService, type SongSnapshot } from "./song-service.ts";
import { SongProductionService } from "./song-production-service.ts";
import { readSimpleMusicCandidateInput, simpleMusicCandidateRequest } from "./simple-candidate-input.ts";
import { SongCreativeFreezeService } from "./song-creative-freeze-service.ts";
import { SongHumanAcceptanceService } from "./song-human-acceptance-service.ts";
import { MusicPaidConfirmationService } from "./music-paid-confirmation-service.ts";
import { SongReleaseChoiceService } from "./song-release-choice-service.ts";
import { SongReleaseAuthorizationService, releaseAuthorizationBlocker, releasePackageOf, type ReleasePackage } from "./song-release-authorization-service.ts";
import { SongMVConfirmationService, mvProposalOf } from "../features/video/services/song-mv-confirmation-service.ts";
import { MvPipelineService } from '../features/video/services/mv-pipeline-service.ts';
import { songVersionAlignmentReview } from './song-version-comparison-service.ts';
import { MusicLicenseService } from './music-license-service.ts';
import { annotateStages, buildNextStep, buildReleaseCard, musicDistributionStage, platformStatuses, plannedPlatforms, readReleaseManifest, stageOwner } from './music-release-status.ts';
import { warmDerivedMasterLoudness } from './music-derived-master-proof.ts';
import { recordSongReleaseHistory, songReleaseHistory, type SongReleaseHistory } from './song-release-history.ts';
import { confirmMusicPlatform } from './music-platform-confirmation.ts';
import { runtimeConfigDir } from '../system/runtime-config-dir.ts';

type RunRow = { run_key: string; kind: string; project_id: string; song_id: string | null; version_id: string | null; state: string;
  summary_json: string; created_at: string; updated_at: string };
type Json = Record<string, unknown>;
type VersionView = { version: SongVersion; audio: SongAssetReference | null; master: SongAssetReference | null; kind: MusicPipelineVersionSummary["kind"] };
type CandidateView = { view: VersionView; audio_role: "audio" | "master"; ref: SongMaterialIdentity };
/** `unclear`: the flagged lines of a lyrics-intelligibility-v2/v3 report (needs_human), read from the sealed report; empty for every other report.
 *  `repeats`: the structural repeats a v3 report excluded from its error rate (display note only; empty for every other report). */
type LyricsEvent = { version_id: string; report_material: SongMaterialIdentity; verdict: string; audio: SongMaterialIdentity; created_at: string;
  /** Dual-model rule: the finally failing minor lines (`agreed`) and the disputed items (`disputed` = 未达成共识) with both models' heard text. */
  unclear: Array<{ line_id: string; expected: string; heard: string; consensus?: "agreed" | "disputed"; heard_by?: { gemini: string; qwen: string } }>; repeats: Array<{ line_ids: string[]; heard: string; syllables: number }>;
  /** A report with a `pronunciation` block (lyrics-pronunciation-match-v1): the decisive match ratio and its threshold, display only; null otherwise. */
  pronunciation: { match: number; min: number | null } | null };
/** Dual-model lyrics report lines the user decides on the page (needs_human): agreed minor lines and every disputed item; the whole-song item shows both syllable error rates. */
function dualAttention(report: any): LyricsEvent["unclear"] {
  const dual = isObject(report?.dual) ? report.dual as Json : null;
  if (!dual) return [];
  const rows = [...(Array.isArray(dual.failing_lines) ? dual.failing_lines : []).filter(line => isObject(line) && line.tier === "minor").map(line => ({ line, consensus: "agreed" as const })),
    ...(Array.isArray(dual.disputed_lines) ? dual.disputed_lines : []).filter(isObject).map(line => ({ line, consensus: "disputed" as const }))];
  return rows.slice(0, 500).map(({ line, consensus }) => {
    const heard = isObject(line.heard) ? line.heard as Json : {}, rates = isObject(line.rates) ? line.rates as Json : null, song = typeof line.line_id !== "string";
    const heard_by = song && rates ? { gemini: `整曲音节错误率 ${String(rates.gemini)}`, qwen: `整曲音节错误率 ${String(rates.qwen)}` } : { gemini: clip(String(heard.gemini ?? ""), 4000), qwen: clip(String(heard.qwen ?? ""), 4000) };
    return { line_id: song ? String(line.key ?? "song") : String(line.line_id), expected: song ? "（整曲）" : String(line.expected_text ?? ""), heard: `Gemini：${heard_by.gemini}；Qwen：${heard_by.qwen}`, consensus, heard_by };
  });
}
type Ledger = { state: "unconfigured" } | { state: "unreadable"; reason: string } | { state: "ok"; works: Array<{ song_id: string; slug: string; platforms: Record<string, string> }> };
type Facts = {
  // Shared only by the songs built in one list/board call; details and later calls read fresh configuration.
  releaseProfile: { profile?: { schema?: string; platforms?: Record<string, { enabled?: boolean }> } | null };
  graphs: Map<string, Json[]>;
  platforms?: MusicPipelinePlatformStatus[];
  freeze?: SongCreativeFreeze | null;
  history: SongReleaseHistory | null;
  song: Song; views: VersionView[]; runs: MusicPipelineRun[]; candidate: CandidateView | null; produce: MusicPipelineRun | null;
  /** The song's candidate_selection run (select:<song_id>), any state; display only unless it decides the candidate (facts). */
  selection: MusicPipelineRun | null;
  finish: MusicPipelineRun | null; release: MusicPipelineRun | null; confirmations: MusicPaidConfirmation[];
  acceptances: SongHumanAcceptance[]; latestAcceptance: SongHumanAcceptance | null; lyrics: LyricsEvent[];
  boundReport: LyricsEvent | null; fallbackReport: LyricsEvent | null; instrumental: boolean; ledger: Ledger;
  /** Every 「授权发行」 record of the song, oldest first ([] before migration 0046). */
  authorizations: SongReleaseAuthorization[];
  /** The song's mv:<song_id> proposal run (P5-A) and every 「确认 MV」 decision of the song, oldest first ([] before migration 0048). */
  mvRun: MusicPipelineRun | null; mvConfirmations: SongMVConfirmation[];
  /** The song's production view (rounds, handover, local pronunciation checks) once a creative freeze exists; null for songs without one (older songs keep the older gates). */
  production: SongProductionView | null;
};
/** The creative preflight of a music-workbench preparation (see workbenchPreflight): its exact report and registration time, or why it cannot be shown. */
type WorkbenchPreflight = { kind: "none" } | { kind: "skipped" } | { kind: "unavailable"; reason: string } | { kind: "passed"; report: SongMaterialIdentity; at: string }
  | { kind: "frozen"; freeze: SongCreativeFreeze };
/** One half of a merged stage (generation = paid confirmation + render; model_listening = listening + lyrics). */
type Part = { state: MusicPipelineStageState; detail: string; at: string | null | undefined; evidence?: Array<SongMaterialIdentity & { label: string }> };
/** Worst first: a merged stage takes the state of its worse part. */
const STATE_SEVERITY: readonly MusicPipelineStageState[] = ["blocked", "waiting_user", "running", "pending", "done", "skipped"];
/**
 * The time of a merged stage: done = when its last part finished; blocked / waiting_user / running = since the part(s) that cause that state
 * (a part that is done, pending or skipped does not move it); pending / skipped = none.
 */
const mergedAt = (parts: Part[], state: MusicPipelineStageState): string | null =>
  state === "pending" || state === "skipped" ? null : newest(...parts.filter(part => state === "done" ? part.state === "done" : part.state === state).map(part => part.at));
const joinText = (...parts: Array<string | null | undefined>) => [...new Set(parts.filter((part): part is string => !!part && !!part.trim()))].join("；");
const percent = (ratio: number) => `${Number((ratio * 100).toFixed(1))}%`;
/** "：读音匹配 93.3%（门槛 90%）" for a pronunciation report; "" for every other rule. */
const matchText = (report: LyricsEvent) => report.pronunciation
  ? `：读音匹配 ${percent(report.pronunciation.match)}${report.pronunciation.min !== null ? `（门槛 ${percent(report.pronunciation.min)}）` : ""}` : "";
/** Produce item states (packages/cli/src/music-produce.ts ItemState) in pipeline order. */
const PRODUCE_RENDER_IN_FLIGHT = new Set(["confirmed", "submitted", "reconcile_required", "failed", "rendered"]);
const PRODUCE_PAST_CONFIRMATION = new Set(["confirmed", "submitted", "reconcile_required", "failed", "rendered", "committed",
  "awaiting_model_listening", "listening_incomplete", "finish_incomplete", "awaiting_human_listening"]);
const LEDGER_FILE = "distribution-ledger.json";
const LEDGER_IN_PROGRESS = new Set(["submission_unknown", "submitted", "under_review", "approved"]);

const isObject = (value: unknown): value is Json => !!value && typeof value === "object" && !Array.isArray(value);
const sameRef = (a: SongMaterialIdentity | null | undefined, b: SongMaterialIdentity | null | undefined) =>
  !!a && !!b && a.material_id === b.material_id && a.sha256 === b.sha256;
const ref = (value: unknown): SongMaterialIdentity | null =>
  isObject(value) && typeof value.material_id === "string" && value.material_id && typeof value.sha256 === "string" && /^[a-f0-9]{64}$/.test(value.sha256)
    ? { material_id: value.material_id, sha256: value.sha256 } : null;
const clip = (value: string, max: number) => value.length > max ? value.slice(0, max - 1) + "…" : value;
const iso = (value: unknown): string | null => {
  if (typeof value !== "string") return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
};
const newest = (...values: Array<string | null | undefined>): string | null =>
  values.map(iso).filter((v): v is string => v !== null).sort().at(-1) ?? null;
const oldest = (...values: Array<string | null | undefined>): string | null =>
  values.map(iso).filter((v): v is string => v !== null).sort()[0] ?? null;
const latestRun = (runs: MusicPipelineRun[]) => runs.reduce<MusicPipelineRun | null>((a, b) => !a || b.updated_at >= a.updated_at ? b : a, null);
const num = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? value : null;
/** m:ss (floored, like the drawer's formatClock) for the lyrics-attention timecodes shown in the stage detail. */
const clock = (seconds: number | null) => { if (seconds === null) return "?"; const total = Math.max(0, Math.floor(seconds)); return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`; };
const span = (line: { start: number | null; end: number | null }) => line.start === null ? "时间未知" : `${clock(line.start)}–${clock(line.end ?? line.start)}`;
/** Human-readable line for a warning, gap or finding pushed by the CLI. */
function text(value: unknown, max = 2000): string {
  if (typeof value === "string") return clip(value, max);
  if (isObject(value)) {
    const message = [value.message, value.detail, value.reason].find(item => typeof item === "string") as string | undefined;
    const code = [value.code, value.id, value.kind].find(item => typeof item === "string") as string | undefined;
    if (message) return clip(code ? `${code}：${message}` : message, max);
  }
  return clip(JSON.stringify(value) ?? String(value), max);
}
const texts = (value: unknown, max = 200) => Array.isArray(value) ? value.slice(0, max).map(item => text(item)) : [];
/** Dual-model listening (finish summary `dual_consensus`, display only): per item which models agreed, the final issues and the 未达成共识 list. */
const DUAL_TIERS = new Set(["ok", "minor", "major", "cannot_judge", "not_applicable"]), DUAL_STATUSES = new Set(["common", "consensus", "withdrawn", "disputed"]);
const dualTier = (value: unknown) => typeof value === "string" && DUAL_TIERS.has(value) ? value as "ok" : "cannot_judge" as const;
const dualItems = (value: unknown) => (Array.isArray(value) ? value : []).filter(isObject).filter(item => typeof item.key === "string" && item.key && DUAL_STATUSES.has(String(item.status))).slice(0, 200).map(item => ({
  key: clip(String(item.key), 200), label: clip(typeof item.label === "string" ? item.label : "", 400), status: String(item.status) as "common",
  final_tier: typeof item.final_tier === "string" && ["ok", "minor", "major", "not_applicable"].includes(item.final_tier) ? item.final_tier as "ok" : null,
  gemini: dualTier(item.gemini), qwen: dualTier(item.qwen), gemini_recheck: item.gemini_recheck == null ? null : dualTier(item.gemini_recheck), qwen_recheck: item.qwen_recheck == null ? null : dualTier(item.qwen_recheck),
  windows: (Array.isArray(item.windows) ? item.windows : []).filter((w: unknown): w is [number, number] => Array.isArray(w) && w.length === 2 && w.every(x => typeof x === "number" && Number.isFinite(x))).slice(0, 32).map(w => [w[0], w[1]] as [number, number]),
}));
function dualConsensus(value: Json) {
  const counts = isObject(value.counts) ? value.counts : {}, count = (key: string) => Number.isSafeInteger(counts[key]) && (counts[key] as number) >= 0 ? counts[key] as number : 0;
  return { state: clip(typeof value.state === "string" && value.state ? value.state : "unknown", 80), verdict: typeof value.verdict === "string" ? clip(value.verdict, 80) : null,
    counts: { common: count("common"), consensus: count("consensus"), withdrawn: count("withdrawn"), disputed: count("disputed") },
    final_issues: dualItems(value.final_issues), disputed: dualItems(value.disputed), withdrawn: dualItems(value.withdrawn) };
}
const unique = <T>(items: T[], key: (item: T) => string) => [...new Map(items.map(item => [key(item), item])).values()];
const label = (id: MusicPipelineStageId) => MUSIC_PIPELINE_STAGES.find(stage => stage.id === id)!.label;
/**
 * `updatedAt` is when the stage reached the state it shows: the evidence of its own completion (done) or the moment it entered
 * running / waiting_user / blocked. A stage that has not started (pending) has no time, whatever older run or version it still looks at.
 */
const stage = (id: MusicPipelineStageId, state: MusicPipelineStageState, detail: string, updatedAt: string | null | undefined,
  evidence: Array<SongMaterialIdentity & { label: string }> = []): MusicPipelineStage => {
  const at = state === "pending" ? null : iso(updatedAt);
  // owner / last progress / stall are settled in annotateStages once every stage is known; these are the per-stage defaults.
  return { id, label: label(id), state, detail: clip(detail, 4000), updated_at: at, owner: stageOwner(id, state), last_progress_at: at, stalled: false,
    ...(evidence.length ? { evidence: unique(evidence, item => `${item.material_id}:${item.sha256}:${item.label}`).slice(0, 16) } : {}) };
};
/**
 * A finish blocking gap `{code, detail, next}` belongs to the part that can fix it, decided by the code prefix:
 * mp3_/mix_/master_/postproduction_/graph_/chain_/stems_ -> mastering, lyrics_* -> the lyrics half of model_listening, listening/review/rejection
 * codes -> the listening half of model_listening. An unknown code stays on listening (the W4 behaviour before gaps were routed).
 */
type GapPart = "mastering" | "lyrics" | "listening";
const GAP_STAGE_RULES: Array<[RegExp, GapPart]> = [
  [/^(mp3|mix|master|postproduction|graph|chain|stems?)(_|$)/, "mastering"],
  [/^lyrics(_|$)/, "lyrics"],
  [/^(listening|listen|review|prescreen|rejection|rejected|model_listening)(_|$)/, "listening"],
];
type FinishGap = { code: string | null; line: string };
function gapPart(code: string | null): GapPart {
  return GAP_STAGE_RULES.find(([pattern]) => code !== null && pattern.test(code))?.[1] ?? "listening";
}
/** The finish summary's blocking gaps with their routing; `line` is "code：detail（下一步：next）" for the stage detail. */
function finishGaps(finish: MusicPipelineRun | null): Array<FinishGap & { part: GapPart }> {
  if (!finish || !Array.isArray(finish.summary.blocking_gaps)) return [];
  return finish.summary.blocking_gaps.slice(0, 200).map(item => {
    const code = isObject(item) && typeof item.code === "string" && item.code ? item.code : null;
    const next = isObject(item) && typeof item.next === "string" && item.next.trim() ? item.next.trim() : null;
    return { code, part: gapPart(code), line: `${text(item)}${next ? `（下一步：${clip(next, 300)}）` : ""}` };
  });
}
const runText = (run: MusicPipelineRun) => typeof run.summary.reason === "string" && run.summary.reason ? `：${clip(run.summary.reason, 600)}` : "";

/**
 * One song as the work board reads it (docs/product-spec.md 7.1, 7.2): the same stages, next step and platform statuses the song pages show, without their heavy detail.
 * `handoff`: the user's latest decision (定稿 / 不认可 / 授权发行) is recorded and nothing the agent did came after it.
 */
export interface MusicBoardSong {
  song_id: string; project_id: string; title: string; updated_at: string;
  stages: MusicPipelineStage[]; needs_user: boolean; next_step: MusicPipelineNextStep | null; platforms: MusicPipelinePlatformStatus[];
  handoff: boolean; has_run_records: boolean; finalized: boolean; authorized_at: string | null; release_slug: string | null;
  production: SongProductionView | null; pronunciation_match: number | null; cover_material_id: string | null;
}

/**
 * Song pipeline page aggregation (spec §2.3) plus the CLI-only run snapshot write (§2.1).
 * Everything here is display state: gates keep reading songs, versions, acceptances and
 * lyrics reports directly. The distribution ledger is read only, never written.
 */
export class MusicPipelineService {
  /** `now`: the clock of the stall mark (tests inject it); default Date.now. */
  constructor(private readonly runtime: RuntimeService, private readonly options: { releasesDir?: string | null; now?: () => number } = {}) {}
  private nowMs(): number { return this.options.now?.() ?? Date.now(); }
  private releasesDir(): string | null { const dir = this.options.releasesDir !== undefined ? this.options.releasesDir : process.env.ACP_RELEASES_DIR; return dir || null; }

  private get db() { return this.runtime.getStore().db; }
  private ready(): void {
    if (!this.runtime.getStore().hasTable('music_pipeline_runs'))
      throw new PlatformError("ADAPTER_UNAVAILABLE", "歌曲流水线持久层未迁移", "应用版本化迁移 0043 后使用歌曲流水线接口。", 503);
  }
  private bad(message: string, fix: string): never { throw new PlatformError("VALIDATION_FAILED", message, fix, 400); }
  private runRecord(row: RunRow): MusicPipelineRun {
    try {
      const { summary_json, ...rest } = row;
      return MusicPipelineRun.parse({ ...rest, summary: JSON.parse(summary_json) });
    } catch { throw new PlatformError("GRAPH_CONFLICT", "流水线状态快照已损坏", "由 CLI 重新推送该 run_key 的状态。", 409); }
  }

  /** POST /songs/:song_id/release-history: a release made outside ACP, recorded from the platform's readback (product spec 2.5); display only. */
  recordReleaseHistory(songId: string, input: unknown): SongReleaseHistoryRecord {
    return recordSongReleaseHistory(this.db, this.releasesDir(), songId, input, new Date(this.nowMs()).toISOString());
  }

  async confirmPlatform(songId: string, input: unknown): Promise<MusicPipelineSongDetail> {
    this.ready();
    const facts = this.facts(songId, this.ledger(), new Map());
    if (this.runtime.getProject(facts.song.project_id).status !== 'active')
      throw new PlatformError('TASK_NOT_RUNNABLE', '项目不是活动状态', '恢复项目后再确认。', 409);
    confirmMusicPlatform(this.releasesDir(), { song_id: songId, finalization: facts.song.finalization,
      release: this.release(facts.release), platforms: this.releasePlatforms(facts, this.authorizationView(facts)) }, input, new Date(this.nowMs()).toISOString());
    return this.getSong(songId);
  }

  // ---------------- §2.1 PUT /music/pipeline/runs/:run_key ----------------
  upsertRun(runKey: string, raw: unknown): MusicPipelineRun {
    this.ready();
    if (!MusicPipelineRunKey.safeParse(runKey).success)
      this.bad("run_key 格式无效", "run_key 形如 produce:<batch_id>:<item_key>、finish:<song_id>:<version_id>、release:<slug>、select:<song_id>、covers:<song_id>、align:<song_id>:<version_id>、mv:<song_id>，长度不超过 100。");
    const parsed = UpsertMusicPipelineRunInput.safeParse(raw);
    if (!parsed.success) this.bad(parsed.error.issues.map(issue => `${issue.path.join(".")}: ${issue.message}`).join("; "),
      "请求体只允许 kind、project_id、song_id、version_id、state、summary。");
    const input = parsed.data!, prefix = MUSIC_PIPELINE_RUN_KEY_PREFIX[input.kind], rest = runKey.slice(prefix.length);
    if (!runKey.startsWith(prefix)) this.bad(`run_key 前缀与 kind=${input.kind} 不符`, `kind=${input.kind} 的 run_key 以 ${prefix} 开头。`);
    if (input.kind === "produce_item" && !/^[^:]+:.+$/.test(rest)) this.bad("produce run_key 必须是 produce:<batch_id>:<item_key>", "batch_id 不含冒号。");
    if (input.kind === "finish" && (!input.song_id || !input.version_id || runKey !== `finish:${input.song_id}:${input.version_id}`))
      this.bad("finish run_key 必须等于 finish:<song_id>:<version_id>，且请求体给出相同的 song_id 与 version_id", "按实际歌曲与版本推送。");
    if (input.version_id && !input.song_id) this.bad("给出 version_id 时必须同时给出 song_id", "补充 song_id。");
    this.checkRunSummary(runKey, input);
    const project = this.runtime.getProject(input.project_id);
    if (project.status !== "active") throw new PlatformError("TASK_NOT_RUNNABLE", "项目不是活动状态", "恢复项目后再推送状态。", 409);
    if (input.song_id) {
      const song = this.db.prepare("SELECT project_id FROM songs WHERE song_id=?").get(input.song_id) as { project_id: string } | undefined;
      if (!song) throw new PlatformError("TASK_NOT_FOUND", "歌曲不存在", "使用实际 song_id。", 404);
      if (song.project_id !== input.project_id) throw new PlatformError("GRAPH_INVALID", "歌曲不属于该项目", "project_id 必须是歌曲所属项目。", 422);
      if (input.version_id && !this.db.prepare("SELECT 1 FROM song_versions WHERE song_id=? AND version_id=?").get(input.song_id, input.version_id))
        throw new PlatformError("TASK_NOT_FOUND", "歌曲版本不存在或不属于该歌曲", "使用该歌曲实际的 version_id。", 404);
      this.checkRunMaterials(input);
    }
    if (input.kind === 'mv_candidate') this.checkMVProposalEvidence(input);
    const summaryJson = JSON.stringify(input.summary), songId = input.song_id ?? null, versionId = input.version_id ?? null;
    return this.runtime.getStore().transaction(() => {
      const existing = this.db.prepare("SELECT * FROM music_pipeline_runs WHERE run_key=?").get(runKey) as RunRow | undefined;
      const now = new Date().toISOString();
      if (existing) {
        if (existing.kind !== input.kind || existing.project_id !== input.project_id)
          throw new PlatformError("GRAPH_CONFLICT", "run_key 已属于其他 kind 或项目", "同一 run_key 只能覆盖同一项目、同一种状态快照。", 409);
        if (existing.song_id !== null && existing.song_id !== songId)
          throw new PlatformError("GRAPH_CONFLICT", "run_key 已绑定其他歌曲", "同一 run_key 不能改绑歌曲。", 409);
        const unchanged = existing.state === input.state && existing.version_id === versionId && existing.song_id === songId &&
          snapshotHash(JSON.parse(existing.summary_json)) === snapshotHash(input.summary);
        if (!unchanged) this.db.prepare("UPDATE music_pipeline_runs SET song_id=?,version_id=?,state=?,summary_json=?,updated_at=? WHERE run_key=?")
          .run(songId, versionId, input.state, summaryJson, now, runKey);
      } else {
        this.db.prepare(`INSERT INTO music_pipeline_runs (run_key,kind,project_id,song_id,version_id,state,summary_json,created_at,updated_at)
          VALUES (?,?,?,?,?,?,?,?,?)`).run(runKey, input.kind, input.project_id, songId, versionId, input.state, summaryJson, now, now);
      }
      return this.runRecord(this.db.prepare("SELECT * FROM music_pipeline_runs WHERE run_key=?").get(runKey) as RunRow);
    });
  }

  /** Shape rules of the three one-listening-session kinds (spec §7): key = song/version, strict summary, state bound to the summary. Older kinds keep their free summary. */
  private checkRunSummary(runKey: string, input: UpsertMusicPipelineRunInput): void {
    const issues = (error: { issues: Array<{ path: PropertyKey[]; message: string }> }) => error.issues.map(issue => `summary.${issue.path.map(String).join(".")}: ${issue.message}`).join("; ");
    if (input.kind === "candidate_selection") {
      if (!input.song_id || runKey !== `select:${input.song_id}`) this.bad("select run_key 必须等于 select:<song_id>，且请求体给出相同的 song_id", "按实际歌曲推送。");
      const parsed = MusicCandidateSelectionSummary.safeParse(input.summary);
      if (!parsed.success) this.bad(issues(parsed.error!), "summary 须为 music-candidate-selection-v1（selectCandidates 的结果加 batch_id）。");
      const s = parsed.data!;
      if (s.song_id !== input.song_id) this.bad("summary.song_id 与请求体 song_id 不一致", "按实际歌曲推送。");
      if (input.state !== (s.final ? "selected" : "pending")) this.bad("candidate_selection 的 state 须为 selected（final）或 pending（未 final）", "state 与 summary.final 保持一致。");
      if ((input.version_id ?? null) !== s.chosen_master_version_id) this.bad("version_id 必须等于 summary.chosen_master_version_id（未选出时不给 version_id）", "按选中的母带版本推送。");
    } else if (input.kind === "cover_candidates") {
      if (!input.song_id || runKey !== `covers:${input.song_id}` || input.version_id) this.bad("covers run_key 必须等于 covers:<song_id>，请求体给出相同的 song_id 且不给 version_id", "封面候选属于歌曲，不属于某个版本。");
      if (input.state !== "ready") this.bad("cover_candidates 的 state 须为 ready", "登记完成后再推送。");
      const parsed = MusicCoverCandidatesSummary.safeParse(input.summary);
      if (!parsed.success) this.bad(issues(parsed.error!), "summary 须为 music-cover-candidates-v1。");
    } else if (input.kind === "lyrics_alignment") {
      if (!input.song_id || !input.version_id || runKey !== `align:${input.song_id}:${input.version_id}`)
        this.bad("align run_key 必须等于 align:<song_id>:<version_id>，且请求体给出相同的 song_id 与 version_id", "按实际歌曲与母带版本推送。");
      const parsed = MusicLyricsAlignmentSummary.safeParse(input.summary);
      if (!parsed.success) this.bad(issues(parsed.error!), "summary 须为 music-lyrics-alignment-prehuman-v1。");
      const s = parsed.data!;
      if (s.master_version_id !== input.version_id) this.bad("summary.master_version_id 必须等于 version_id", "按实际母带版本推送。");
      if (input.state !== s.state) this.bad("lyrics_alignment 的 state 必须等于 summary.state", "state 与 summary.state 保持一致。");
    } else if (input.kind === "mv_candidate") {
      if (!input.song_id || !input.version_id || runKey !== `mv:${input.song_id}`)
        this.bad("mv run_key 必须等于 mv:<song_id>，且请求体给出相同的 song_id 与提议所针对的定稿版本 version_id", "按实际歌曲与当前定稿版本推送。");
      const parsed = MusicMvCandidateSummary.safeParse(input.summary);
      if (!parsed.success) this.bad(issues(parsed.error!), "summary 须为 music-mv-candidate-v1。");
    }
  }
  private checkMVProposalEvidence(input: UpsertMusicPipelineRunInput): void {
      const event = this.db.prepare("SELECT payload_json FROM events WHERE task_handle=? AND type='mv.proposal.verified' ORDER BY seq DESC LIMIT 1").get(`mv-proposal:${input.song_id}`);
      const proof = event ? JSON.parse(String(event.payload_json)) : null;
      if (!proof || proof.pipeline_sha256 !== snapshotHash(input)) this.bad('新MV提议必须由Runtime实际QC与原judge证据推导；旧摘要只读', '使用 POST /songs/:song_id/mv-proposals；不得PUT自签qc_summary或review_summary。');
      const evidence = proof.response?.evidence;
      if (!evidence || this.runtime.getMaterialV2(evidence.material_id).sha256 !== evidence.sha256 || createHash('sha256').update(this.runtime.readMaterialV2Bytes(evidence.material_id).bytes).digest('hex') !== evidence.sha256)
        this.bad('Runtime原提议证据缺失或SHA变化', '保留原运行，核对原证据。');
      const song = new SongService(this.runtime).get(input.song_id!);
      if (song.selected_version_id !== input.version_id || song.finalized_version_id !== input.version_id || song.finalization?.kind !== 'human') this.bad('提议证据不属于当前选中且真人定稿的版本', '对当前版本重新准备实际证据。');
  }
  /** The materials a cover / alignment / MV run names must be real: project image or video materials, and the version's own master. */
  private checkRunMaterials(input: UpsertMusicPipelineRunInput): void {
    if (input.kind === "cover_candidates") {
      for (const item of MusicCoverCandidatesSummary.parse(input.summary).candidates) {
        let material: MaterialDescriptor;
        try { material = this.runtime.getMaterialV2(item.material_id); } catch { throw new PlatformError("TASK_NOT_FOUND", `封面候选素材不存在：${item.material_id}`, "先登记封面图片素材。", 404); }
        if (material.sha256 !== item.sha256 || material.type_id !== "image" || material.mime_type !== "image/jpeg" || (material.project_id !== null && material.project_id !== input.project_id))
          throw new PlatformError("GRAPH_INVALID", `封面候选 ${item.candidate_id} 不是本项目的 JPEG 图片素材或摘要不符`, "按 acp music-eval cover-candidates 登记的素材推送。", 422);
      }
    } else if (input.kind === "lyrics_alignment") {
      const s = MusicLyricsAlignmentSummary.parse(input.summary), version = new SongService(this.runtime).getVersion(input.song_id!, input.version_id!);
      if (!version.assets.some(asset => asset.role === "master" && sameRef(asset, s.master)))
        throw new PlatformError("GRAPH_INVALID", "summary.master 不是该版本的 master 资产", "对齐的母带须是该母带版本登记的 master。", 422);
      const lyrics = new Map(version.lyrics?.sections.flatMap(section => section.lines.map(line => [line.line_id, line.text] as const)) ?? []);
      for (const line of [...(s.timeline ?? []), ...s.disputed, ...s.low_confidence]) {
        const suffix = `#${line.line_index}`, original = lyrics.get(line.line_id) ?? (line.line_id.endsWith(suffix) ? lyrics.get(line.line_id.slice(0, -suffix.length)) : undefined);
        if (original !== line.text) this.bad('时间轴行不属于该版本歌词', '使用该母带冻结歌词的行身份与原文。');
        if (line.end <= line.start) this.bad('歌词时间窗结束必须晚于开始', '按实际对齐的有效时间窗推送。');
      }
    } else if (input.kind === "mv_candidate") {
      const s = MusicMvCandidateSummary.parse(input.summary);
      const named: Array<[string, string, string, "video" | "image"]> = [["MV", s.mv_material_id, s.mv_sha256, "video"],
        ...(s.cover_material_id && s.cover_sha256 ? [["封面", s.cover_material_id, s.cover_sha256, "image"] as [string, string, string, "image"]] : [])];
      for (const [what, materialId, sha, type] of named) {
        let material: MaterialDescriptor;
        try { material = this.runtime.getMaterialV2(materialId); } catch { throw new PlatformError("TASK_NOT_FOUND", `${what}素材不存在：${materialId}`, "先把 MV 与封面登记为歌曲项目的素材。", 404); }
        if (material.sha256 !== sha || material.type_id !== type || !material.mime_type.startsWith(`${type}/`) || material.project_id !== input.project_id)
          throw new PlatformError("GRAPH_INVALID", `${what}不是歌曲项目的${type === "video" ? "视频" : "图片"}素材或摘要不符`, "按 acp mv propose 登记在歌曲项目里的素材推送。", 422);
      }
    }
  }

  // ---------------- §2.3 GET /music/pipeline/songs ----------------
  /** All songs of active projects, or of one project; needs_user first, then updated_at descending. */
  listSongs(rawQuery: unknown = {}): MusicPipelineSongSummary[] {
    this.ready();
    const parsed = MusicPipelineSongListQuery.safeParse(rawQuery);
    if (!parsed.success) this.bad(parsed.error.issues.map(issue => `${issue.path.join(".")}: ${issue.message}`).join("; "), "查询参数只允许 project_id。");
    const projectId = parsed.data!.project_id;
    if (projectId) this.runtime.getProject(projectId);
    const rows = (projectId
      ? this.db.prepare("SELECT song_id,project_id,brief_json,updated_at FROM songs WHERE project_id=? ORDER BY rowid").all(projectId)
      : this.db.prepare("SELECT s.song_id,s.project_id,s.brief_json,s.updated_at FROM songs s JOIN projects p ON p.project_id=s.project_id WHERE p.status='active' ORDER BY s.rowid").all()
    ) as Array<{ song_id: string; project_id: string; brief_json: string; updated_at: string }>;
    const ledger = this.ledger(), confirmations = new Map<string, MusicPaidConfirmation[]>(), graphs = new Map<string, Json[]>();
    const snapshots = new SongService(this.runtime).readSnapshots(rows.map(row => row.song_id));
    const releaseProfile: Facts["releaseProfile"] = {};
    const summaries = rows.map(row => {
      try {
        const snapshot = snapshots.get(row.song_id)!;
        if (snapshot instanceof Error) throw snapshot;
        const facts = this.facts(row.song_id, ledger, confirmations, false, graphs, snapshot, releaseProfile);
        return this.summary(facts);
      } catch (error) {
        // One unreadable song never hides the rest of the list; its detail endpoint reports the error.
        let title = row.song_id;
        try { title = String(JSON.parse(row.brief_json).title || row.song_id); } catch { /* keep id */ }
        const message = error instanceof Error ? error.message : String(error);
        return MusicPipelineSongSummary.parse({ song_id: row.song_id, project_id: row.project_id, title: clip(title, 400), needs_user: false,
          updated_at: iso(row.updated_at) ?? new Date(0).toISOString(),
          stages: MUSIC_PIPELINE_STAGES.map((item, index) => stage(item.id, index === 0 ? "blocked" : "pending", index === 0 ? `歌曲数据无法读取：${message}` : "", null)) });
      }
    });
    return summaries.sort((a, b) => Number(b.needs_user) - Number(a.needs_user) || b.updated_at.localeCompare(a.updated_at) || a.song_id.localeCompare(b.song_id));
  }

  // ---------------- the work board ----------------
  /**
   * Every song of an active project for the work board, read from the same facts and derivations as the song pages (stages, owner, stall mark, next step, platform statuses) but
   * without the heavy detail: no ffprobe, no lyrics report text or hashing per song (a verified report is remembered), no release card, no listening session.
   * A song whose data cannot be read is reported in `failed` and left out; it never hides the others.
   */
  boardSongs(): { songs: MusicBoardSong[]; failed: Array<{ song_id: string; message: string }> } {
    this.ready();
    const rows = this.db.prepare("SELECT s.song_id,s.project_id FROM songs s JOIN projects p ON p.project_id=s.project_id WHERE p.status='active' ORDER BY s.rowid").all() as Array<{ song_id: string; project_id: string }>;
    const ledger = this.ledger(), confirmations = new Map<string, MusicPaidConfirmation[]>(), graphs = new Map<string, Json[]>(), songs: MusicBoardSong[] = [], failed: Array<{ song_id: string; message: string }> = [];
    const snapshots = new SongService(this.runtime).readSnapshots(rows.map(row => row.song_id));
    const releaseProfile: Facts["releaseProfile"] = {};
    for (const row of rows) {
      try {
        const snapshot = snapshots.get(row.song_id)!;
        if (snapshot instanceof Error) throw snapshot;
        songs.push(this.boardSong(this.facts(row.song_id, ledger, confirmations, true, graphs, snapshot, releaseProfile)));
      }
      catch (error) { failed.push({ song_id: row.song_id, message: error instanceof Error ? error.message : String(error) }); }
    }
    return { songs, failed };
  }
  private boardSong(f: Facts): MusicBoardSong {
    const summary = this.summary(f), stages = summary.stages, auth = this.authorizationView(f), side = this.releaseSide(f, stages, auth, true);
    const song = f.song, human = song.finalization?.kind === "human" && song.finalized_version_id !== null;
    const finalStage = stages.find(item => item.id === "user_final")!;
    // The user's last recorded decision still in force, and the newest thing the agent did: a decision with nothing after it is waiting for the agent.
    const rejected = f.latestAcceptance?.decision === "reject" && finalStage.state === "blocked" ? f.latestAcceptance.created_at : null;
    const decidedAt = newest(finalStage.state === "done" && human ? song.finalization!.accepted_at : null, rejected, auth.current?.created_at);
    const touched = newest(...f.views.map(view => view.version.created_at), ...f.runs.map(run => run.updated_at), f.production?.freeze?.created_at, ...side.platforms.map(platform => platform.updated_at));
    const handoff = decidedAt !== null && (touched === null || decidedAt > touched) && side.next_step?.owner === "agent" && !stages.some(item => item.id !== "mv_confirm" && item.state === "waiting_user");
    const handed = f.production?.handover ?? null, rendered = f.production?.versions.find(version => version.version_id === handed?.version_id) ?? null;
    return { song_id: song.song_id, project_id: song.project_id, title: summary.title, updated_at: summary.updated_at, stages, needs_user: summary.needs_user,
      next_step: side.next_step, platforms: side.platforms, handoff, has_run_records: f.runs.length > 0, finalized: finalStage.state === "done", authorized_at: auth.current?.created_at ?? null,
      release_slug: auth.pkg?.release_slug ?? null, production: f.production, cover_material_id: this.boardCover(f),
      pronunciation_match: handed?.match_rate ?? rendered?.check?.match_rate ?? f.boundReport?.pronunciation?.match ?? null };
  }
  /** The cover the user chose for the finalized version, else the first cover candidate; null when the song has none. */
  private boardCover(f: Facts): string | null {
    try {
      const choices = new SongReleaseChoiceService(this.runtime), candidate = f.candidate;
      const chosen = candidate ? choices.latest(candidate.view.version.version_id, candidate.ref)?.cover?.material_id ?? null : null;
      return chosen ?? choices.coverRun(f.song.song_id)?.summary.candidates[0]?.material_id ?? null;
    } catch { return null; }
  }

  // ---------------- §2.3 GET /music/pipeline/songs/:song_id ----------------
  async getSong(songId: string, includeLyricsTimeline = false): Promise<MusicPipelineSongDetail> {
    this.ready();
    const facts = this.facts(songId, this.ledger(), new Map());
    const summary = this.summary(facts), { candidate } = facts;
    let candidateView: MusicPipelineCandidate | null = null;
    if (candidate) {
      const material = this.runtime.getMaterialV2(candidate.ref.material_id);
      candidateView = { version_id: candidate.view.version.version_id, audio_role: candidate.audio_role, ...candidate.ref,
        duration_sec: await this.duration(material), mime_type: material.mime_type };
    }
    const finalize = this.finalizeRequest(facts), authorization = this.authorizationView(facts);
    if (!facts.history && finalize.request && candidate?.audio_role === 'master') warmDerivedMasterLoudness(this.runtime, facts.song.project_id, candidate.ref);
    const releaseSide = this.releaseSide(facts, summary.stages, authorization);
    return MusicPipelineSongDetail.parse({
      ...summary,
      versions: facts.views.map(view => ({ version_id: view.version.version_id, version: view.version.version, parent_version_id: view.version.parent_version_id,
        kind: view.kind, audio: view.audio ? { material_id: view.audio.material_id, sha256: view.audio.sha256 } : null,
        master: view.master ? { material_id: view.master.material_id, sha256: view.master.sha256 } : null,
        has_lyrics: view.version.lyrics !== null, created_at: view.version.created_at })),
      candidate: candidateView,
      lyrics_report: this.lyricsReport(facts),
      lyrics_attention: this.lyricsAttention(facts),
      model_listening: this.modelListening(facts.finish),
      acceptances: facts.acceptances,
      latest_rejection: this.latestRejection(songId),
      finalization: facts.song.finalization,
      finalize_request: facts.history ? null : finalize.request, finalize_request_reason: facts.history ? '历史发行流程已结束，原确认记录保留' : finalize.reason,
      select_request: facts.history ? null : finalize.select?.request ?? null, finalize_replaces: facts.history ? null : finalize.select?.replaces ?? null,
      release: this.release(facts.release),
      ...this.listeningSession(facts, includeLyricsTimeline),
      release_authorization: authorization.current, release_authorize_request: facts.history && !this.additionalRelease(facts, authorization) ? null : authorization.request,
      mv: this.mvView(facts),
      ...releaseSide,
    });
  }

  /** The stages with owner, last progress and the stall mark (product spec 7.2). A running stage also counts the newest push of the CLI run that works on it. */
  private annotated(f: Facts): MusicPipelineStage[] {
    const auth = this.authorizationView(f), stages = this.stages(f);
    const additional = this.additionalRelease(f, auth);
    stages.splice(stages.length - 1, 0, musicDistributionStage(this.releasePlatforms(f, auth), !!auth.current || !!f.history && !additional, auth.current?.created_at ?? null));
    // These two display bundles stay inside this song's annotation; all original stage checks still run.
    const historicalJobs = new Map<boolean, ReturnType<typeof pipelineStageJobs>>();
    const historyDetail = f.history ? `历史${f.history.status === 'published' ? '已发布' : '已提交平台'}，此阶段已结束；原执行、确认与发布记录保留` : '';
    const current = stages.map(item => {
      if (!f.history || item.id === 'music_distribution' || item.id === 'mv_confirm' && item.state !== 'pending'
        || additional && ['release_package', 'release_authorized'].includes(item.id)) return item;
      const completed = ['user_final', 'release_package', 'release_authorized'].includes(item.id);
      let built = historicalJobs.get(completed);
      if (!built) {
        built = pipelineStageJobs([job('history', '历史发行归档', completed ? 'passed' : 'skipped', historyDetail, 'system', { at: f.history.observed_at })]);
        historicalJobs.set(completed, built);
      }
      return withJobs({ ...item, detail: historyDetail, updated_at: f.history.observed_at }, built.jobs, built);
    });
    return annotateStages(current, this.nowMs(), { generation: f.produce?.updated_at, mastering: f.finish?.updated_at, model_listening: f.finish?.updated_at, release_package: f.release?.updated_at });
  }

  /**
   * Release-side display state of the detail (product spec 1.11, 2.2, 2.5, 7.2): per-platform status from the release records, the 「授权发行」 summary
   * card from the manifest the authorization binds to, the YuE2 license block and the next step with its continue line.
   */
  private releasePlatforms(f: Facts, auth: ReturnType<MusicPipelineService["authorizationView"]>): MusicPipelinePlatformStatus[] {
    if (f.platforms) return f.platforms;
    const dir = this.releasesDir(), pkg = auth.pkg, summary = f.release?.summary ?? {};
    const slug = pkg?.release_slug ?? (f.ledger.state === "ok" ? f.ledger.works.find(work => work.song_id === f.song.song_id && work.slug)?.slug ?? null : null);
    const manifest = dir && slug ? readReleaseManifest(dir, slug) : null;
    const planned = plannedPlatforms(manifest, summary.platforms);
    let platforms = dir && slug ? platformStatuses(join(dir, slug), planned, this.nowMs()) : [];
    if (f.history) {
      // The checkpoint copied these same records when it was made: a record at least as new as its copy is read again with the current rules.
      const merged = new Map(f.history.platforms.map(platform => [platform.platform, platform]));
      for (const platform of platforms) if (!merged.has(platform.platform) || platform.updated_at && platform.updated_at >= (merged.get(platform.platform)?.updated_at ?? '')) merged.set(platform.platform, platform);
      platforms = [...merged.values()];
    }
    // Paused portals keep their immutable ledger records but do not block this release's active workflow.
    if (f.releaseProfile.profile === undefined) {
      const file = this.db.prepare('PRAGMA database_list').all().find(row => row.name === 'main')?.file;
      f.releaseProfile.profile = null;
      if (typeof file === 'string' && file) {
        try { f.releaseProfile.profile = JSON.parse(readFileSync(join(runtimeConfigDir(file), 'release-profile.json'), 'utf8')); }
        catch { /* Missing or unreadable profile: retain every observed platform. */ }
      }
    }
    const profile = f.releaseProfile.profile;
    if (profile?.schema === 'acp-release-profile-v1') {
      const keys: Record<string, string> = { douyin: 'qishui', tencent: 'tme', netease: 'netease', bilibili: 'bilibili' };
      platforms = platforms.filter(platform => profile.platforms?.[keys[platform.platform]!]?.enabled !== false);
    }
    return f.platforms = platforms;
  }
  private additionalRelease(f: Facts, auth: ReturnType<MusicPipelineService["authorizationView"]>): boolean {
    return !!f.history && auth.pkg?.release_ready === true && f.release?.version_id === f.history.version_id
      && Date.parse(f.release.updated_at) > Date.parse(f.history.observed_at)
      && this.releasePlatforms(f, auth).some(platform => ['not_started', 'prepared', 'ready_for_user'].includes(platform.state));
  }
  private releaseSide(f: Facts, stages: MusicPipelineStage[], auth: ReturnType<MusicPipelineService["authorizationView"]>, light = false): Pick<MusicPipelineSongDetail, "platforms" | "release_card" | "next_step" | "yue2_license"> {
    const dir = this.releasesDir(), pkg = auth.pkg, summary = f.release?.summary ?? {};
    const platforms = this.releasePlatforms(f, auth);
    let release_card: MusicPipelineSongDetail["release_card"] = null;
    // The work board needs the platforms and the next step only: the card re-hashes the release manifest, so it stays with the song pages.
    if (!light && dir && pkg?.release_slug && pkg.manifest_sha256 && f.release) {
      const planned = plannedPlatforms(dir && pkg?.release_slug ? readReleaseManifest(dir, pkg.release_slug) : null, summary.platforms);
      const renderId = this.renderIdOf(f), check = f.production && renderId ? f.production.versions.find(version => version.version_id === renderId)?.check ?? null : null;
      const rate = typeof check?.match_rate === "number" ? check.match_rate : f.boundReport?.pronunciation?.match ?? null;
      const projectId = f.song.project_id;
      release_card = buildReleaseCard({ releasesDir: dir, slug: pkg.release_slug, manifestSha256: pkg.manifest_sha256, platformCodes: planned,
        preflight: { release_ready: pkg.release_ready, checked_at: typeof summary.checked_at === "string" ? iso(summary.checked_at) : null, findings: Array.isArray(summary.findings) ? summary.findings : [],
          platforms: summary.platforms, updated_at: f.release.updated_at },
        pronunciation: { match_rate: rate, source: typeof check?.match_rate === "number" ? "local_check" : f.boundReport?.pronunciation ? "lyrics_report" : null },
        coverMaterial: sha256 => (this.db.prepare("SELECT material_id FROM materials_v2 WHERE sha256=? AND type_id='image' AND (project_id=? OR project_id IS NULL) ORDER BY rowid LIMIT 1")
          .get(sha256, projectId) as { material_id: string } | undefined)?.material_id ?? null });
    }
    let yue2_license: MusicPipelineSongDetail["yue2_license"] = null;
    try { yue2_license = new MusicLicenseService(this.runtime).songBlock(f.candidate?.view.version.version_id ?? null); } catch { yue2_license = null; }
    let next_step = buildNextStep({ title: f.song.brief.title, nowMs: this.nowMs(), stages, platforms,
      production: f.production && !f.song.finalized_version_id ? { owner: f.production.next.owner, action: f.production.next.action, command: f.production.next.command } : null,
      yue2Pending: yue2_license?.applies === true && yue2_license.state !== "confirmed",
      authorization: { current_at: auth.current?.created_at ?? null, waiting: !!auth.request, blocker: auth.blocker } });
    if (f.history && !this.additionalRelease(f, auth)) {
      const waiting = platforms.find(platform => platform.needs_user), mv = stages.find(stage => stage.id === 'mv_confirm' && stage.state === 'waiting_user');
      next_step = waiting || mv ? { owner: 'user', action: waiting ? `在${waiting.name}页面${waiting.user_action!.button}` : mv!.detail,
        command: null, continue_line: null, stalled: false, since: waiting?.updated_at ?? mv?.updated_at ?? null } : null;
    }
    return { platforms, release_card, next_step, yue2_license };
  }

  /** The user's latest 「不认可」 of any version of the song with its reasons (records older than reject reasons show none), or null. */
  private latestRejection(songId: string): { acceptance_id: string; version_id: string; at: string; reasons: SongRejectReason[]; note: string | null } | null {
    const row = this.db.prepare("SELECT acceptance_id,version_id,notes,reasons_json,created_at FROM song_human_acceptances WHERE song_id=? AND decision='reject' ORDER BY created_at DESC, rowid DESC LIMIT 1")
      .get(songId) as { acceptance_id: string; version_id: string; notes: string | null; reasons_json: string | null; created_at: string } | undefined;
    if (!row) return null;
    let reasons: SongRejectReason[] = [];
    try { reasons = row.reasons_json ? SongRejectReason.array().parse(JSON.parse(row.reasons_json)) : []; } catch { reasons = []; }
    return { acceptance_id: row.acceptance_id, version_id: row.version_id, at: row.created_at, reasons, note: row.notes };
  }

  /**
   * One listening session (spec §7, display only): the selection basis with the other candidates, the song's cover candidates, the disputed
   * timeline lines of the alignment run whose master is the candidate's exact bytes, and the latest user release choice for those bytes.
   * Every field is null for songs without these runs; an unparseable run is shown as absent, never as a wrong value.
   */
  private listeningSession(f: Facts, includeLyricsTimeline = false): { selection: MusicPipelineSelection | null; cover_candidates: MusicPipelineCoverCandidates | null;
    lyrics_alignment_review: MusicPipelineLyricsAlignmentReview | null; release_choice: ReturnType<SongReleaseChoiceService["latest"]> } {
    const choices = new SongReleaseChoiceService(this.runtime);
    let selection: MusicPipelineSelection | null = null;
    const parsed = f.selection ? MusicCandidateSelectionSummary.safeParse(f.selection.summary) : null;
    if (f.selection && parsed?.success) {
      const s = parsed.data;
      selection = { run_key: f.selection.run_key, final: s.final, chosen_key: s.chosen_key, chosen_version_id: s.chosen_master_version_id, basis: s.basis,
        alternates: s.candidates.filter(item => item.key !== s.chosen_key).map(item => ({ key: item.key, master_version_id: item.master_version_id, state: item.state, notes: item.notes })),
        updated_at: f.selection.updated_at };
    }
    const covers = choices.coverRun(f.song.song_id);
    const cover_candidates: MusicPipelineCoverCandidates | null = covers ? { run_key: covers.run.run_key,
      candidates: covers.summary.candidates.map(item => ({ ...item, image_url: `/materials/${encodeURIComponent(item.material_id)}/download` })),
      provenance: covers.summary.provenance, updated_at: covers.run.updated_at } : null;
    const candidate = f.candidate;
    const align = candidate ? songVersionAlignmentReview(this.runtime, candidate.view.version) : null;
    const lyrics_alignment_review: MusicPipelineLyricsAlignmentReview | null = align && sameRef(align.master, candidate!.ref) ? align : null;
    if (lyrics_alignment_review && !includeLyricsTimeline) delete lyrics_alignment_review.timeline;
    const release_choice = candidate ? choices.latest(candidate.view.version.version_id, candidate.ref) : null;
    return { selection, cover_candidates, lyrics_alignment_review, release_choice };
  }

  /** Material metadata duration, else ffprobe of the CAS object, else null (display only). */
  private async duration(material: MaterialDescriptor): Promise<number | null> {
    const recorded = material.metadata_json.duration_seconds;
    if (typeof recorded === "number" && Number.isFinite(recorded) && recorded > 0) return recorded;
    try {
      const probed = (await ffprobe(join(this.runtime.getMaterialStorageRoot(), material.storage_object_id))).duration_sec;
      return typeof probed === "number" && Number.isFinite(probed) && probed > 0 ? probed : null;
    } catch { return null; }
  }

  // ---------------- facts ----------------
  private facts(songId: string, ledger: Ledger, confirmationCache: Map<string, MusicPaidConfirmation[]>, light = false, graphs = new Map<string, Json[]>(), snapshot?: SongSnapshot, releaseProfile: Facts["releaseProfile"] = {}): Facts {
    const songs = new SongService(this.runtime), song = snapshot?.song ?? songs.get(songId), versions = snapshot?.versions ?? songs.listVersions(songId);
    const only = (version: SongVersion, role: "audio" | "master") => {
      const assets = version.assets.filter(asset => asset.role === role);
      return assets.length === 1 ? assets[0]! : null;
    };
    const views: VersionView[] = versions.map(version => ({ version, audio: only(version, "audio"), master: only(version, "master"), kind: "other" }));
    for (const view of views) if (view.audio && !view.version.assets.some(asset => asset.role === "master")) view.kind = "native";
    const viewById = new Map(views.map(view => [view.version.version_id, view]));
    // Versions are scoped to this song, so a found parent is always a version of the same song.
    for (const view of views) {
      const parent = view.version.parent_version_id ? viewById.get(view.version.parent_version_id) : undefined;
      if (view.master && parent?.kind === "native") view.kind = "derived_master";
    }

    let production: SongProductionView | null = null, freeze: SongCreativeFreeze | null | undefined;
    try {
      freeze = new SongCreativeFreezeService(this.runtime).latest(songId);
      production = freeze ? new SongProductionService(this.runtime).view(songId, snapshot, freeze) : null;
    } catch { production = null; }
    const runs = (this.db.prepare("SELECT * FROM music_pipeline_runs WHERE song_id=? ORDER BY updated_at, rowid").all(songId) as RunRow[]).map(row => this.runRecord(row));
    const finishRuns = runs.filter(run => run.kind === "finish");
    const finishFor = (versionId: string) => latestRun(finishRuns.filter(run => run.version_id === versionId || run.summary.master_version_id === versionId));

    // Candidate: a finalization with no newer version stays current; otherwise the newest
    // qualifying version — a derived master with a finish run for it (role master) or a
    // native version (role audio). A newer native render therefore replaces an older master.
    let candidate: CandidateView | null = null;
    const finalizedView = song.finalization && song.finalized_version_id ? viewById.get(song.finalized_version_id) : undefined;
    // Multi-seed round (spec §7): a `selected` candidate_selection whose version is a derived master with a finish run is the candidate,
    // unless a finalization newer than that selection exists (then the rules below apply unchanged).
    const selection = latestRun(runs.filter(run => run.kind === "candidate_selection"));
    const selectedView = selection?.state === "selected" && selection.version_id ? viewById.get(selection.version_id) : undefined;
    const selectionApplies = !!selectedView && selectedView.kind === "derived_master" && !!selectedView.master && !!finishFor(selectedView.version.version_id) &&
      !(song.finalization && song.finalization.accepted_at > selection!.updated_at);
    if (selectionApplies)
      candidate = { view: selectedView!, audio_role: "master", ref: { material_id: selectedView!.master!.material_id, sha256: selectedView!.master!.sha256 } };
    else if (finalizedView && song.finalization && !views.some(view => view.version.version > finalizedView.version.version))
      candidate = { view: finalizedView, audio_role: song.finalization.audio_role, ref: { ...song.finalization.candidate } };
    else {
      const qualifying = views.filter(view => view.kind === "native" || (view.kind === "derived_master" && finishFor(view.version.version_id)));
      // A song in production: the version handed to the user (a passing one, or the best of 3) is the candidate, not simply the newest render.
      const handed = production?.handover?.version_id;
      const handedViews = handed ? qualifying.filter(view => view.version.version_id === handed || view.version.parent_version_id === handed) : [];
      const pick = handedViews.at(-1) ?? qualifying.at(-1) ?? [...views].reverse().find(view => view.master || view.audio);
      if (pick) {
        const role = pick.kind === "native" ? "audio" : pick.master ? "master" : "audio", asset = role === "master" ? pick.master! : pick.audio!;
        candidate = { view: pick, audio_role: role, ref: { material_id: asset.material_id, sha256: asset.sha256 } };
      }
    }

    const produce = latestRun(runs.filter(run => run.kind === "produce_item"));
    const finish = candidate ? finishFor(candidate.view.version.version_id) : null;
    const release = latestRun(runs.filter(run => run.kind === "release_preflight"));

    // Paid confirmations of this song: an item naming the song, or the (batch, item) of one of its produce runs.
    const pairs = new Set(runs.filter(run => run.kind === "produce_item").map(run => {
      const rest = run.run_key.slice(MUSIC_PIPELINE_RUN_KEY_PREFIX.produce_item.length), split = rest.indexOf(":");
      return `${rest.slice(0, split)}\0${rest.slice(split + 1)}`;
    }));
    if (!confirmationCache.has(song.project_id)) confirmationCache.set(song.project_id, new MusicPaidConfirmationService(this.runtime).list({ project_id: song.project_id }));
    const confirmations = confirmationCache.get(song.project_id)!.filter(item =>
      item.items.some(entry => entry.song_id === songId || pairs.has(`${item.batch_id}\0${entry.item_key}`)));

    const acceptances = candidate ? new SongHumanAcceptanceService(this.runtime).list(songId, candidate.view.version.version_id, candidate.view.version) : [];
    const mine = acceptances.filter(item => sameRef(item.candidate, candidate?.ref));
    const latestAcceptance = mine.at(-1) ?? null;

    const lyrics = this.lyricsEvents(songId, song.project_id, light);
    const candidateVersion = candidate?.view.version;
    const boundReport = candidateVersion ? lyrics.filter(event => event.version_id === candidateVersion.version_id && sameRef(event.audio, candidate!.ref)).at(-1) ?? null : null;
    const fallbackReport = !boundReport && candidateVersion
      ? lyrics.filter(event => event.version_id === candidateVersion.version_id || event.version_id === candidateVersion.parent_version_id).at(-1) ?? null : null;
    const instrumental = candidateVersion ? candidateVersion.lyrics === null || candidateVersion.brief.kind === "instrumental" : song.brief.kind === "instrumental";
    const authorizations = new SongReleaseAuthorizationService(this.runtime).listForSong(songId);
    const mvRun = latestRun(runs.filter(run => run.kind === "mv_candidate")), mvConfirmations = new SongMVConfirmationService(this.runtime).listForSong(songId);
    return { releaseProfile, song, views, runs, candidate, produce, selection, finish, release, confirmations, acceptances, latestAcceptance, lyrics, boundReport, fallbackReport, instrumental, ledger, authorizations, mvRun, mvConfirmations, production, graphs, freeze,
      history: songReleaseHistory(this.db, songId) };
  }

  /** lyrics_fidelity_checked events whose report material is readable and intact; unreadable reports are skipped (display only). */
  /**
   * `light` (the work board): a report whose bytes were already read and verified by this service is not read and hashed again. Reports are content addressed, so the verdict of
   * (material, sha256, project, version) cannot change; only a report that was readable is remembered. The song pages always read the bytes.
   */
  private readonly verifiedReports = new Map<string, LyricsEvent>();
  private lyricsEvents(songId: string, projectId: string, light = false): LyricsEvent[] {
    const rows = this.db.prepare("SELECT version_id,detail_json,created_at FROM song_events WHERE song_id=? AND kind='lyrics_fidelity_checked' ORDER BY rowid")
      .all(songId) as Array<{ version_id: string | null; detail_json: string; created_at: string }>;
    const events: LyricsEvent[] = [];
    for (const row of rows) {
      try {
        const detail = JSON.parse(row.detail_json), material = ref(detail.report_material);
        if (!material || !row.version_id) continue;
        const cacheKey = [projectId, row.version_id, material.material_id, material.sha256].join("|"), known = light ? this.verifiedReports.get(cacheKey) : undefined;
        if (known) { events.push({ ...known, created_at: row.created_at }); continue; }
        const descriptor = this.runtime.getMaterialV2(material.material_id), bytes = this.runtime.readMaterialV2Bytes(material.material_id).bytes;
        if ((descriptor.project_id !== null && descriptor.project_id !== projectId) || descriptor.sha256 !== material.sha256 ||
          createHash("sha256").update(bytes).digest("hex") !== material.sha256) continue;
        const report = JSON.parse(bytes.toString("utf8")), audio = ref(report.audio);
        if (!audio || report.version_id !== row.version_id || typeof report.verdict !== "string") continue;
        // Read by shape, never by rule_version: an unknown rule (e.g. lyrics-pronunciation-match-v1) is shown by its verdict and never fails the page.
        const flagged: unknown[] = Array.isArray(report.intelligibility?.unclear_lines) ? report.intelligibility.unclear_lines : [];
        const repeated: unknown[] = Array.isArray(report.intelligibility?.structural_repeats) ? report.intelligibility.structural_repeats : [];
        const pronunciation = isObject(report.pronunciation) ? report.pronunciation : null, match = num(pronunciation?.decisive_match), min = num(pronunciation?.min_match);
        events.push({ version_id: row.version_id, report_material: material, verdict: report.verdict, audio, created_at: row.created_at,
          pronunciation: match !== null && match >= 0 && match <= 1 ? { match, min: min !== null && min > 0 && min <= 1 ? min : null } : null,
          unclear: isObject(report.dual) ? dualAttention(report) : flagged.filter(isObject).slice(0, 500).map(line => ({ line_id: String(line.line_id ?? ""), expected: String(line.expected_text ?? ""), heard: String(line.observed_text ?? "") })),
          repeats: repeated.filter(isObject).slice(0, 64).map(repeat => ({ line_ids: (Array.isArray(repeat.lines) ? repeat.lines : []).filter(isObject).slice(0, 64).map(line => clip(String(line.line_id ?? ""), 160)).filter(Boolean),
            heard: clip(String(repeat.heard_text ?? ""), 4000), syllables: Number.isSafeInteger(repeat.syllable_count) && Number(repeat.syllable_count) > 0 ? Number(repeat.syllable_count) : 0 })).filter(repeat => repeat.line_ids.length > 0) });
        if (light) { this.verifiedReports.set(cacheKey, events.at(-1)!); if (this.verifiedReports.size > 4000) this.verifiedReports.delete(this.verifiedReports.keys().next().value!); }
      } catch { /* unreadable report: not shown */ }
    }
    return events;
  }

  /** Read-only distribution ledger; unset or unreadable means the released stage is skipped. */
  private ledger(): Ledger {
    const dir = this.options.releasesDir !== undefined ? this.options.releasesDir : process.env.ACP_RELEASES_DIR;
    if (!dir) return { state: "unconfigured" };
    try {
      const value = JSON.parse(readFileSync(join(dir, LEDGER_FILE), "utf8"));
      if (!isObject(value) || value.schema !== "music-distribution-ledger-v1" || !Array.isArray(value.works)) return { state: "unreadable", reason: "台账格式不是 music-distribution-ledger-v1" };
      return { state: "ok", works: value.works.filter(isObject).filter(work => typeof work.song_id === "string").map(work => ({
        song_id: work.song_id as string, slug: typeof work.slug === "string" ? work.slug : "",
        platforms: Object.fromEntries(Object.entries(isObject(work.platforms) ? work.platforms : {})
          .map(([platform, entry]) => [platform, isObject(entry) && typeof entry.status === "string" ? entry.status : "not_observed"])),
      })) };
    } catch (error) { return { state: "unreadable", reason: error instanceof Error ? clip(error.message, 300) : "无法读取" }; }
  }

  // ---------------- stage derivation ----------------
  private summary(facts: Facts): MusicPipelineSongSummary {
    const stages = this.annotated(facts);
    const updated = newest(facts.song.updated_at, ...facts.views.map(view => view.version.created_at), ...facts.runs.map(run => run.updated_at),
      ...stages.map(stage => stage.updated_at),
      ...facts.confirmations.flatMap(item => [item.created_at, item.decided_at, item.consumed_at, item.withdrawn_at]), ...facts.acceptances.map(item => item.created_at),
      ...facts.lyrics.map(item => item.created_at), ...facts.authorizations.map(item => item.created_at), ...facts.mvConfirmations.map(item => item.created_at)) ?? new Date(0).toISOString();
    return MusicPipelineSongSummary.parse({ song_id: facts.song.song_id, project_id: facts.song.project_id, title: clip(facts.song.brief.title, 400),
      stages, needs_user: musicPipelineNeedsUser(stages), updated_at: updated });
  }

  /**
   * 「授权发行」 of the song's current release package: the package of the latest release precheck, why it cannot be authorized (null = it can), the
   * authorization that matches it (same finalized version, slug and manifest bytes) and the ready-made POST body while it is not authorized yet.
   */
  private authorizationView(f: Facts): { pkg: ReleasePackage | null; blocker: string | null; current: SongReleaseAuthorization | null;
    request: MusicPipelineSongDetail["release_authorize_request"] } {
    const pkg = releasePackageOf(f.release), blocker = releaseAuthorizationBlocker(f.song, pkg);
    if (blocker || !pkg) return { pkg, blocker, current: null, request: null };
    const current = f.authorizations.filter(item => item.version_id === f.song.finalized_version_id && item.release_slug === pkg.release_slug && item.manifest_sha256 === pkg.manifest_sha256).at(-1) ?? null;
    return { pkg, blocker, current, request: current ? null : { version_id: f.song.finalized_version_id!, release_slug: pkg.release_slug!, manifest_sha256: pkg.manifest_sha256! } };
  }

  /** Display only: what the read-only distribution ledger says about this song ("" when it is unconfigured, unreadable or silent). */
  private ledgerText(f: Facts): string {
    if (f.ledger.state !== "ok") return "";
    const statuses = f.ledger.works.filter(work => work.song_id === f.song.song_id).flatMap(work => Object.entries(work.platforms));
    const names = (wanted: (status: string) => boolean) => statuses.filter(([, status]) => wanted(status)).map(([platform]) => platform);
    const published = names(status => status === "published"), progress = names(status => LEDGER_IN_PROGRESS.has(status)), rejected = names(status => status === "rejected");
    return [published.length ? `台账：已发布 ${published.join("、")}` : "", progress.length ? `台账：发行进行中 ${progress.join("、")}` : "",
      rejected.length ? `台账：平台审核未通过 ${rejected.join("、")}` : ""].filter(Boolean).join("；");
  }

  private stages(f: Facts): MusicPipelineStage[] {
    const { song, candidate, produce, finish, release } = f, cv = candidate?.view;
    const nativeOfCandidate = cv ? (cv.kind === "derived_master" ? f.views.find(view => view.version.version_id === cv.version.parent_version_id) ?? null : cv) : null;
    const hasVersions = f.views.length > 0;
    const candidateEvidence = candidate ? [{ ...candidate.ref, label: candidate.audio_role === "master" ? "候选母带" : "候选音频" }] : [];
    const bestOf = this.bestOfHandover(f);

    // 1. creative_preflight — produce_item snapshot (summary.preflight ref or preflight_passed marks a pass).
    //    done = when the preflight report was registered (the item's last push moves with every later render / listening / hand-off state).
    let creative: MusicPipelineStage, creativeFreeze: SongCreativeFreeze | null = null;
    if (produce) {
      const preflight = ref(produce.summary.preflight), passed = produce.summary.preflight_passed === true || !!preflight;
      creative = produce.state === "blocked" && !passed
        ? stage("creative_preflight", "blocked", `创作预检未通过${runText(produce)}`, produce.updated_at)
        : stage("creative_preflight", "done", "创作预检通过", this.preflightPassedAt(f, produce), preflight ? [{ ...preflight, label: "创作预检报告" }] : []);
    } else {
      // No batch item: a music-workbench preparation of this candidate (or of the not yet rendered song) carries its own report.
      const workbench = this.workbenchPreflight(song, nativeOfCandidate, hasVersions, f.graphs);
      // Before any render, a song whose latest freeze carries review evidence has passed the writer/reviewer consensus.
      const pending = workbench.kind === "none" && !hasVersions ? (f.freeze === undefined ? new SongCreativeFreezeService(this.runtime).latest(song.song_id) : f.freeze) : null;
      const frozen = workbench.kind === "frozen" ? workbench.freeze : pending && this.reviewedFreeze(song, pending.freeze_sha256);
      creativeFreeze = frozen || null;
      creative = frozen ? stage("creative_preflight", "done", `写词评审通过（创作冻结第 ${frozen.revision} 版${frozen.consensus_basis === "best_of" ? "，三轮取最优" : ""}）`,
          frozen.created_at, [{ ...frozen.creative_evidence!, label: "写词评审与冻结证据" }])
        : workbench.kind === "passed" ? stage("creative_preflight", "done", "创作预检通过（工作台准备）", workbench.at, [{ ...workbench.report, label: "创作预检报告" }])
        : workbench.kind === "skipped" ? stage("creative_preflight", "skipped", "普通候选未做创作审稿，可试听", null)
        : workbench.kind === "unavailable" ? stage("creative_preflight", "blocked", `工作台创作预检记录不可用：${workbench.reason}；不能确认是否通过`, null)
        : hasVersions ? stage("creative_preflight", "skipped", "未经批量制作流程，无创作预检记录", null) : stage("creative_preflight", "pending", "等待创作预检", null);
    }

    // 2. generation — the paid confirmation and the RunningHub cloud render as one stage.
    //    Legacy pending cards are continued by the CLI under standing automation,
    //    never presented as a new page decision. Historical human decisions stay intact.
    const pending = f.confirmations.find(item => item.state === "pending");
    const decided = f.confirmations.find(item => item.state !== "pending" && item.state !== "superseded");
    let paid: Part;
    if (pending) {
      const coins = pending.estimate.total_coins === null ? "暂无历史估算" : `预计合计 ${pending.estimate.total_coins} 金币`;
      paid = { state: "pending", detail: `默认自动渲染，无需付费确认；执行或续跑流水线后提交（${pending.items.length} 首，${coins}）`, at: pending.created_at };
    } else if (decided?.state === "declined") paid = { state: "blocked", detail: "你选择了暂不提交", at: decided.decided_at };
    else if (decided?.state === "approved") paid = { state: "done", detail: "你已确认付费渲染，等待提交", at: decided.decided_at };
    else if (decided?.state === "consumed") paid = { state: "done", detail: "你已确认付费渲染，已提交", at: decided.consumed_at };
    else if (decided?.state === "withdrawn") paid = { state: "done", detail: decided.withdraw_reason === MUSIC_PAID_RENDER_STANDING_AUTHORIZATION_REASON
      ? "已记录常设自动化授权（未经页面按钮）" : "已按你的长期授权以对话确认码确认（未经页面按钮）", at: decided.withdrawn_at };
    else if (produce && PRODUCE_PAST_CONFIRMATION.has(produce.state)) paid = { state: "done", detail: isObject(produce.summary.paid_render_policy) && produce.summary.paid_render_policy.mode === "automatic"
      ? "已记录常设自动化授权（未经页面按钮）" : "已确认（对话确认令牌）", at: produce.updated_at };
    else if (produce) paid = { state: "pending", detail: "默认自动渲染，等待执行或续跑流水线", at: produce.updated_at };
    else paid = hasVersions ? { state: "skipped", detail: "", at: null } : { state: "pending", detail: "创作预检通过后默认自动渲染", at: null };
    //    Render part: an in-flight produce item newer than the candidate's native render wins (graph job > plan stage > item state).
    const inFlight = !!produce && (PRODUCE_RENDER_IN_FLIGHT.has(produce.state) || produce.state === "awaiting_confirmation" || produce.state === "blocked") &&
      (!nativeOfCandidate || produce.updated_at > nativeOfCandidate.version.created_at);
    const render: Part = produce && inFlight ? this.renderFromProduce(produce)
      : nativeOfCandidate ? { state: "done", detail: `已生成${nativeOfCandidate.kind === "native" ? "原音" : ""}版本 v${nativeOfCandidate.version.version}`, at: nativeOfCandidate.version.created_at,
        evidence: nativeOfCandidate.audio ? [{ material_id: nativeOfCandidate.audio.material_id, sha256: nativeOfCandidate.audio.sha256, label: "原音" }] : [] }
        : { state: "pending", detail: "等待云端渲染", at: null };
    // A decline blocks unless a render newer than it exists (a version registered after the decision, or an in-flight item past pending).
    const renderedAfterDecline = paid.state === "blocked" && (inFlight ? render.state !== "pending" : !!nativeOfCandidate && (!paid.at || nativeOfCandidate.version.created_at >= paid.at));
    let generation: MusicPipelineStage;
    if (paid.state === "waiting_user") generation = stage("generation", "waiting_user", paid.detail, paid.at);
    else if (paid.state === "blocked" && !renderedAfterDecline) generation = stage("generation", "blocked", paid.detail, paid.at);
    else if (render.state !== "pending") generation = stage("generation", render.state, joinText(render.detail, paid.state === "done" ? paid.detail : ""), render.at, render.evidence);
    else generation = stage("generation", "pending", paid.state === "skipped" ? render.detail : joinText(paid.detail, render.detail), render.at ?? paid.at);

    // 3. mastering — derived master version is done; else the finish snapshot of the candidate.
    let mastering: MusicPipelineStage;
    const gaps = finishGaps(finish), gapsFor = (part: GapPart) => gaps.filter(gap => gap.part === part);
    const masterGaps = gapsFor("mastering");
    if (masterGaps.length) {
      const registered = cv?.kind === "derived_master" ? `母带版本 v${cv.version.version} 已登记，但` : "";
      mastering = stage("mastering", "blocked", `${registered}后期被阻断：${masterGaps.slice(0, 3).map(gap => gap.line).join("；")}`, finish!.updated_at,
        cv?.kind === "derived_master" && cv.master ? [{ material_id: cv.master.material_id, sha256: cv.master.sha256, label: "母带" }] : []);
    } else if (cv?.kind === "derived_master") {
      const measurement = isObject(finish?.summary.master_measurement) ? finish!.summary.master_measurement as Json : null;
      const loud = measurement && num(measurement.integrated_lufs) !== null ? `，${num(measurement.integrated_lufs)} LUFS / 真峰 ${num(measurement.true_peak_dbtp)} dBTP` : "";
      mastering = stage("mastering", "done", `母带版本 v${cv.version.version}${loud}`, cv.version.created_at, cv.master ? [{ material_id: cv.master.material_id, sha256: cv.master.sha256, label: "母带" }] : []);
    } else if (cv && cv.kind !== "native") mastering = stage("mastering", "skipped", "候选版本不经过派生母带流程", cv.version.created_at);
    else if (finish) mastering = finish.state === "finish_incomplete" && !finish.summary.master_version_id
      ? stage("mastering", "blocked", `后期未完成${runText(finish)}`, finish.updated_at)
      : stage("mastering", "running", `后期处理中（${finish.state}）`, finish.updated_at);
    else mastering = stage("mastering", "pending", cv ? "等待母带合成" : "等待渲染完成", null);

    // 4. model_listening — the dual-model listening of the finish snapshot plus the post-generation lyrics check (sung pronunciation vs the lyrics,
    //    read from the bound report's verdict whatever its rule_version). The worse part decides the state; "返修 n/2" counts the extra renders.
    const lyricsSummary = isObject(finish?.summary.lyrics) ? finish!.summary.lyrics as Json : null;
    const optionalModels = finish?.summary.model_review_required === false;
    const lyricsEvidence = (report: LyricsEvent, label = "歌词核验报告") => [{ ...report.report_material, label }];
    let lyrics: Part;
    const renderId = this.renderIdOf(f), produced = f.production && renderId ? f.production.versions.find(version => version.version_id === renderId) ?? null : null;
    if (f.instrumental && cv) lyrics = { state: "skipped", detail: "纯器乐，无需歌词读音核验", at: cv.version.created_at };
    else if (produced && f.production) {
      // A song in production: the free local pronunciation check of the render decides (the model reports below stay optional).
      const check = produced.check, handed = f.production.handover?.version_id === produced.version_id, evidence = check?.report ? [{ ...check.report, label: "本机发音检查报告" }] : [];
      const rate = check?.match_rate !== null && check?.match_rate !== undefined ? percent(check.match_rate) : "—";
      if (!check) lyrics = { state: "pending", detail: "等待本机发音检查（免费）", at: null };
      else if (check.state === "running") lyrics = { state: "running", detail: "本机发音检查进行中", at: check.started_at };
      else if (check.state === "failed") lyrics = { state: "blocked", detail: `本机发音检查没有完成：${clip(check.error?.message ?? "", 300)}`, at: check.finished_at ?? check.started_at };
      else if (check.verdict === "pass") lyrics = { state: "done", detail: `本机发音检查通过：匹配 ${rate}（门槛 90%）`, at: check.finished_at, evidence };
      else if (check.verdict === "failed" && handed) lyrics = { state: "done", detail: `本机发音检查匹配 ${rate}，未到 90%；3 次渲染里这是最好的一版，交你试听决定`, at: check.finished_at, evidence };
      else lyrics = { state: "blocked", detail: check.verdict === "failed" ? `本机发音检查未通过：匹配 ${rate}（门槛 90%）；等 Agent 返修重渲染` : "本机发音检查无定论（没有听出可用的歌词）", at: check.finished_at, evidence };
    }
    else if (f.boundReport) {
      const report = f.boundReport, evidence = lyricsEvidence(report);
      if (report.verdict === "needs_human") {
        // Older rules (v2/v3/dual): lines the models could not settle; the USER decides by listening (确认定稿 => accepted, 不认可 => revision).
        const lines = this.lyricsAttention(f), total = lines.length, disputedCount = lines.filter(line => line.consensus === "disputed").length;
        const shown = lines.slice(0, 6).map(line => `「${clip(line.expected, 40)}」${line.consensus === "disputed" ? "（未达成共识）" : ""}${span(line)}`).join("；") + (total > 6 ? `；等共 ${total} 行` : "") + (disputedCount ? `；其中 ${disputedCount} 项 Gemini 与 Qwen 未达成共识，由你试听决定` : "");
        const accepted = f.latestAcceptance?.decision === "approve" || (!!candidate && song.finalized_version_id === cv!.version.version_id && sameRef(song.finalization?.candidate, candidate.ref));
        lyrics = f.latestAcceptance?.decision === "reject"
          ? { state: "blocked", detail: `歌词有 ${total} 行需你判断；你已不认可该候选${shown ? `：${shown}` : ""}`, at: f.latestAcceptance.created_at, evidence }
          : accepted ? { state: "done", detail: `歌词有 ${total} 行需人工判断，已由你试听认可${shown ? `：${shown}` : ""}`, at: f.latestAcceptance?.created_at ?? report.created_at, evidence }
            : { state: "waiting_user", detail: `歌词有 ${total} 行需你判断${shown ? `：${shown}` : ""}`, at: report.created_at, evidence };
      } else if (report.verdict === "pending_recheck") lyrics = { state: "running", detail: "歌词双模型初审有分歧项，Gemini与Qwen正在分段盲听复核（尚无最终结论）", at: report.created_at, evidence };
      else if (report.verdict === "pass") lyrics = { state: "done", detail: `歌词读音核验通过${matchText(report)}（报告音频为当前候选）`, at: report.created_at, evidence };
      else lyrics = { state: "blocked", detail: report.verdict === "failed" ? `歌词读音核验未通过${matchText(report)}` : `歌词核验无定论（${report.verdict}）${matchText(report)}`, at: report.created_at, evidence };
    } else if (optionalModels) lyrics = { state: "skipped", detail: "可选歌词模型检查未执行；歌词与实际时码交由你确认", at: finish!.updated_at };
    else if (gapsFor("lyrics").length)
      lyrics = { state: "blocked", detail: `歌词核验被阻断：${gapsFor("lyrics").slice(0, 3).map(gap => gap.line).join("；")}`, at: finish!.updated_at };
    else if (lyricsSummary?.state === "unavailable")
      lyrics = { state: "blocked", detail: `歌词核验暂不可用${typeof lyricsSummary.reason === "string" ? `：${clip(lyricsSummary.reason, 600)}` : ""}`, at: finish!.updated_at };
    else if (lyricsSummary?.state === "observation_pending")
      lyrics = { state: "running", detail: `母带原音识别进行中${typeof lyricsSummary.reason === "string" ? `：${clip(lyricsSummary.reason, 600)}` : ""}`, at: finish!.updated_at };
    else if (typeof lyricsSummary?.state === "string" && lyricsSummary.state.startsWith("observation_"))
      lyrics = { state: "blocked", detail: `母带原音识别未得到可用观察（${lyricsSummary.state}）${typeof lyricsSummary.note === "string" ? `；${clip(lyricsSummary.note, 400)}` : ""}${typeof lyricsSummary.reason === "string" ? `：${clip(lyricsSummary.reason, 600)}` : ""}`, at: finish!.updated_at };
    else if (f.fallbackReport) lyrics = { state: "pending", detail: `已有歌词报告（${f.fallbackReport.verdict}），但报告音频不是当前候选，需对候选重新核验`,
      at: f.fallbackReport.created_at, evidence: lyricsEvidence(f.fallbackReport, "非候选歌词报告") };
    else lyrics = { state: "pending", detail: cv ? "等待歌词读音核验" : "等待候选音频", at: null };

    let model: Part;
    const listening = this.modelListening(finish);
    if (optionalModels && (!listening || listening.verdict === null)) model = { state: "skipped", detail: "可选模型检查未执行；不代表审核通过", at: finish!.updated_at };
    else if (!finish || !listening) model = { state: "pending", detail: "等待模型听审", at: null };
    else if (gapsFor("listening").length) model = { state: "blocked", detail: `阻断项：${gapsFor("listening").slice(0, 5).map(gap => gap.line).join("；")}`, at: finish.updated_at };
    else if (finish.state === "awaiting_model_listening") model = { state: "pending", detail: "尚未配置模型听审", at: finish.updated_at };
    else if (finish.state === "listening_incomplete" && finish.summary.model_review_required === undefined)
      // A run from before model review became opt-in (product spec 1.8) did it by default; nobody asked for it, so its unfinished review holds nothing.
      model = { state: "skipped", detail: `旧流程默认做的模型听审没有完成${typeof finish.summary.review_state === "string" ? `（${finish.summary.review_state}）` : ""}；现在模型审查只在你要求时做，不影响定稿`, at: finish.updated_at };
    else if (finish.state === "listening_incomplete")
      model = { state: "blocked", detail: `听审未完成${typeof finish.summary.review_state === "string" ? `（${finish.summary.review_state}）` : ""}${runText(finish)}`, at: finish.updated_at };
    else if (listening.verdict !== null || finish.state === "awaiting_human_listening" || Array.isArray(finish.summary.tracks)) {
      const low = listening.low_dimensions.map(item => `${item.track_id}: ${item.dimensions.join("、")}`).join("；");
      const dual = listening.dual_consensus, dualText = dual ? `；两模型最终问题 ${dual.final_issues.length} 项${dual.counts.disputed ? `、未达成共识 ${dual.counts.disputed} 项（交你试听判断）` : ""}` : "";
      model = { state: "done", detail: `整曲判定 ${listening.verdict ?? "—"}${low ? `；低分维度 ${low}` : ""}${listening.attention.length ? `；需留意 ${listening.attention.length} 句` : ""}${dualText}`, at: finish.updated_at };
    } else if (finish.state === "finish_incomplete") model = { state: "blocked", detail: `模型听审未完成${runText(finish)}`, at: finish.updated_at };
    else if (finish.state === "finish_blocked") model = { state: "pending", detail: "前序阶段被阻断，模型听审尚未进行", at: finish.updated_at };
    else model = { state: "running", detail: `模型听审进行中（${finish.state}）`, at: finish.updated_at };

    // Revision rounds: every successful cloud render registers exactly one native version (a job commits once), so renders = native versions.
    const revisions = Math.max(0, (f.production?.renders_in_round ?? f.views.filter(view => view.kind === "native").length) - 1);
    const revisionText = `返修 ${revisions}/2${revisions > 2 ? "（已超过 2 次上限）" : ""}`;
    const parts = [model, lyrics].filter(part => part.state !== "skipped");
    const listenState = parts.length ? parts.map(part => part.state).sort((a, b) => STATE_SEVERITY.indexOf(a) - STATE_SEVERITY.indexOf(b))[0]! : "skipped";
    const modelListening = stage("model_listening", listenState, joinText(revisionText, model.detail, lyrics.detail), mergedAt(parts, listenState), [...(lyrics.evidence ?? [])]);

    // 5. user_final — the user listens, then 「确认定稿」 (cover + approve + select + finalize in one click) or 「不认可」 (revision).
    let userFinal: MusicPipelineStage;
    const finalizedCandidate = !!candidate && song.finalized_version_id === cv!.version.version_id && sameRef(song.finalization?.candidate, candidate.ref);
    const latest = f.latestAcceptance, record = latest ? [{ ...latest.material, label: "真人确认记录" }] : [];
    const plan = this.finalizeRequest(f), next = cv?.version.version;
    const oldFinal = song.finalization && song.finalized_version_id && !finalizedCandidate ? f.views.find(view => view.version.version_id === song.finalized_version_id) ?? null : null;
    const oldLabel = oldFinal ? `v${oldFinal.version.version}` : song.finalization && !finalizedCandidate ? "v?" : null;
    const replaced = plan.select?.replaces.finalized_version ?? null;
    const selectText = plan.request && plan.select ? `确认定稿后将选定并定稿 v${next}${replaced !== null ? `，并替换当前定稿 v${replaced}` : ""}` : "";
    const heardText = latest?.actor.surface === 'codex_conversation' ? '用户对话授权，未记录页面试听' : latest ? `已听 ${Math.round(latest.heard.coverage_ratio * 100)}%` : "";
    if (finalizedCandidate) userFinal = stage("user_final", "done", `已定稿（${song.finalization!.kind === "human" ? "真人确认" : "agent 确认"}${latest?.decision === "approve" ? `，${heardText}` : ""}）`,
      song.finalization!.accepted_at, [...candidateEvidence, ...(latest?.decision === "approve" ? record : [])]);
    else if (latest?.decision === "reject") userFinal = stage("user_final", "blocked", `你不认可${latest.reasons?.length ? `（${latest.reasons.map(reason => SONG_REJECT_REASON_LABELS[reason]).join("、")}）` : ""}${latest.notes ? `：${clip(latest.notes, 600)}` : latest.reasons?.length ? "" : "（未填写备注）"}；等待返修`, latest.created_at, record);
    else if (latest?.decision === "approve") userFinal = plan.request
      ? stage("user_final", "waiting_user", joinText(`你已认可（${heardText}），但还没有定稿：请再点「确认定稿」`, selectText), latest.created_at, record)
      : stage("user_final", "blocked", `你已认可（${heardText}），但暂不能定稿：${plan.reason}`, latest.created_at, record);
    else if (candidate && f.production?.handover && f.production.handover.version_id === this.renderIdOf(f) && f.production.state !== "post_production")
      userFinal = stage("user_final", "waiting_user", joinText(`候选已就绪（${f.production.handover.reason}），请试听后「确认定稿」或「不认可」`, plan.request ? selectText : `暂不能定稿：${plan.reason}`), cv!.version.created_at, candidateEvidence);
    else if (candidate && finish?.state === "awaiting_human_listening")
      userFinal = stage("user_final", "waiting_user", joinText("候选已就绪，请试听后「确认定稿」或「不认可」", plan.request ? selectText : `暂不能定稿：${plan.reason}`), finish.updated_at, candidateEvidence);
    else if (candidate && finish?.state === "listening_incomplete" && model.state === "skipped")
      userFinal = stage("user_final", "waiting_user", joinText("候选已就绪（旧流程默认的模型听审没有完成，现在不再要求），请试听后「确认定稿」或「不认可」", plan.request ? selectText : `暂不能定稿：${plan.reason}`), finish.updated_at, candidateEvidence);
    else if (candidate && bestOf && finish?.state === "finish_blocked")
      userFinal = stage("user_final", "waiting_user", joinText(`${bestOf.versions > 1 ? `${bestOf.versions} 版都` : "这一版"}没有通过模型听审或读音核验（${bestOf.reason === "render_cap" ? "付费渲染次数已用满" : "自动返修已用满 2 次"}），${bestOf.versions > 1 ? "这是其中最好的一版" : "仍交给你决定"}：请试听后「确认定稿」或「不认可」`,
        plan.request ? selectText : `暂不能定稿：${plan.reason}`), f.selection!.updated_at, candidateEvidence);
    else if (oldLabel) userFinal = stage("user_final", "pending", joinText(`已定稿 ${oldLabel}；当前候选尚未定稿`, selectText), song.finalization!.accepted_at);
    else userFinal = stage("user_final", "pending", candidate ? joinText(optionalModels ? "等待候选完成母带合成与技术检查" : "等待候选完成母带合成与模型听审", plan.request ? "已具备定稿条件" : "") : "等待候选音频", null);

    // 6. release_package — the newest release_preflight snapshot (release package + precheck) of this song's finalized version.
    let releasePackage: MusicPipelineStage;
    let user: ReturnType<MusicPipelineService["userReleaseItems"]> | null = null;
    const releaseView = this.release(release);
    const staleVersion = !!release?.version_id && !!song.finalized_version_id && release.version_id !== song.finalized_version_id;
    if (!release || !releaseView) releasePackage = stage("release_package", "pending", song.finalization ? "等待发行打包与预检" : "定稿后进行发行打包与预检", null);
    else if (staleVersion) releasePackage = stage("release_package", "pending", "发行预检针对的不是当前定稿版本；需对当前定稿重新打包并预检", release.updated_at);
    else if (releaseView.release_ready === true) releasePackage = stage("release_package", "done", `发行包已打包，预检通过${releaseView.release_slug ? `（${releaseView.release_slug}）` : ""}`, release.updated_at);
    else if (releaseView.release_ready === false) {
      user = this.userReleaseItems(f, releaseView);
      if (user.agent.length || !user.todo.length && !user.done.length)
        releasePackage = stage("release_package", "blocked", `发行预检未通过（${releaseView.findings.length} 项）：${releaseView.findings.slice(0, 3).map(item => item.message).join("；")}`, release.updated_at);
      else if (user.todo.length) releasePackage = stage("release_package", "waiting_user", `发行预检还差你在页面做 ${user.todo.length} 件事：${user.todo.join("；")}`, release.updated_at);
      else releasePackage = stage("release_package", "blocked", `你已在页面完成（${user.done.join("、")}）；等 Agent 重新打包并预检`, release.updated_at);
    }
    else releasePackage = stage("release_package", "running", `发行预检进行中（${release.state}）`, release.updated_at);

    // 7. release_authorized — the user's 「授权发行」 of exactly that package (finalized version + slug + manifest bytes); the ledger is display only.
    let authorized: MusicPipelineStage;
    const auth = this.authorizationView(f), ledger = this.ledgerText(f);
    if (auth.current) authorized = stage("release_authorized", "done", joinText(`你已授权发行（${auth.current.release_slug}）`, ledger), auth.current.created_at);
    else if (auth.request) {
      const earlier = f.authorizations.some(item => item.version_id === song.finalized_version_id);
      authorized = stage("release_authorized", "waiting_user", joinText(earlier ? "发行包在你上次授权后重新打包并预检通过，请确认后重新「授权发行」" : "发行预检已通过，请确认发行包后点「授权发行」", ledger), release?.updated_at);
    } else if (releasePackage.state === "done" && auth.blocker) authorized = stage("release_authorized", "blocked", joinText(`暂不能授权发行：${auth.blocker}`, ledger), release?.updated_at);
    else authorized = stage("release_authorized", "pending", joinText("发行预检通过后由你授权发行", ledger), null);

    // CI view (docs/design-system/pipeline-ci.md): what each stage ran or will run, passes included.
    const prepare = `acp music-eval release-prepare --song ${song.song_id}`;
    const renders = f.production?.renders_in_round ?? f.views.filter(view => view.kind === "native").length;
    const authPart: Part = paid.state === "blocked" && renderedAfterDecline ? { state: "skipped", detail: "你曾选择暂不提交；之后已有新的渲染", at: paid.at }
      : paid.state === "pending" ? { ...paid, state: "done" } : paid.state === "skipped" ? { ...paid, detail: "已有渲染版本，未经过渲染授权步骤" } : paid;
    const release_jobs = this.releasePackageJobs(f, releasePackage, releaseView, staleVersion, user, prepare);
    const modelJobs = ["gemini", "qwen"].map(side => job(side, `${side === "gemini" ? "Gemini" : "Qwen"} 听审`,
      model.state === "skipped" || model.state === "done" ? "skipped" : "queued", model.state === "skipped" ? model.detail
        : model.state === "done" ? "旧记录未保存单模型结果，不能单独核验；请查看模型听审汇总结论" : "等待该模型的独立听审回执", "system"));
    if (model.state !== "skipped") modelJobs.push(partJob("model_summary", "模型听审汇总结论", model, "system"));
    const pronunciation = produced?.check;
    const lyricsJob = partJob("lyrics", produced ? "读音匹配 ≥90%" : "歌词读音核验（原报告）", lyrics, "system", revisions <= 2 ? { attempt: { n: revisions, max: 2 } } : {});
    if (pronunciation?.verdict === "failed") lyricsJob.state = "failed";
    const asrJobs = produced ? [job("asr", "本机语音识别", pronunciation?.state === "done" ? "passed" : pronunciation?.state === "failed" ? "failed" : pronunciation?.state === "running" ? "running" : "queued",
      pronunciation?.state === "done" ? "本机识别及发音报告已完成；匹配率另项核验" : pronunciation?.error?.message ?? "等待本机识别结果", "system",
      { started_at: pronunciation?.started_at ?? null, finished_at: pronunciation?.finished_at ?? null, evidence: pronunciation?.report ? [{ ...pronunciation.report, label: "本机发音报告" }] : [] })] : [];
    return [
      withJobs(creative, this.creativeJobs(f, creative, creativeFreeze)),
      withJobs(generation, this.generationJobs(f, generation, authPart, render, inFlight ? null : nativeOfCandidate, renders)),
      withJobs(mastering, this.masteringJobs(f, mastering, masterGaps)),
      withJobs(modelListening, [...asrJobs, lyricsJob, ...modelJobs]),
      withJobs(userFinal, [job("candidate", "交付试听版", candidate ? "passed" : "queued", candidate ? `候选 v${cv!.version.version}` : "等待候选音频", "system",
          { at: cv?.version.created_at, evidence: candidateEvidence }),
        stageJob("decision", "你试听并确认定稿", userFinal, userFinal.state === "done" && song.finalization?.kind === "agent" ? "agent" : "user",
          userFinal.state === "waiting_user" && plan.request ? { action: { kind: "user_button", label: "确认定稿" } } : {})]),
      withJobs(releasePackage, release_jobs),
      withJobs(authorized, [job("preflight", "发行包预检通过", auth.current || releasePackage.state === "done" ? "passed" : "queued",
          auth.current || releasePackage.state === "done" ? "发行包预检已通过" : "等发行打包与预检通过", "system", { at: release?.updated_at }),
        stageJob("authorize", "你授权发行", authorized, authorized.state === "blocked" ? "agent" : "user",
          authorized.state === "waiting_user" ? { action: { kind: "user_button", label: "授权发行" } } : {})]),
      this.mvStage(f),
    ];
  }

  private materialJson(projectId: string, material: SongMaterialIdentity): unknown {
    const descriptor = this.runtime.getMaterialV2(material.material_id), bytes = this.runtime.readMaterialV2Bytes(material.material_id).bytes;
    if (descriptor.project_id !== projectId || descriptor.sha256 !== material.sha256 || createHash("sha256").update(bytes).digest("hex") !== material.sha256)
      throw new Error("原证据的项目或 SHA 不符");
    return JSON.parse(bytes.toString("utf8"));
  }

  private creativeJobs(f: Facts, current: MusicPipelineStage, freeze: SongCreativeFreeze | null): PipelineJobInput[] {
    const steps = [["writer", "OMP 主创定稿"], ["review_a", "评审 A 独立评审"], ["review_b", "评审 B 独立评审"], ["cross_review", "两位评审交叉复核"], ["consensus", "评审结论"], ["freeze", "创作冻结登记"]] as const;
    if (!freeze?.creative_evidence) return [stageJob("preflight", "创作预检汇总", current, "agent"), ...steps.map(([id, label]) => job(id, label,
      current.state === "done" || current.state === "skipped" ? "skipped" : "queued", current.state === "done" || current.state === "skipped"
        ? "旧记录未保存该步骤的原始回执，不能单独核验" : "等待主创、评审和冻结的原始回执", "agent"))];
    try {
      const proof = verifyCreativeEvidence(this.materialJson(f.song.project_id, freeze.creative_evidence), value => createHash("sha256").update(value).digest("hex"));
      return steps.map(([id, label]) => job(id, label, "passed", id === "consensus" && proof.consensus.consensus_basis === "best_of"
        ? `三轮取最高合并分，保留 ${freeze.unresolved_objections.length} 项原异议；不代表所有评审同意`
        : id === "freeze" ? `创作冻结第 ${freeze.revision} 版已登记` : "已与冻结证据中的原始回执核对", "agent",
      { at: freeze.created_at, evidence: [{ ...freeze.creative_evidence!, label: "主创、评审及冻结原始证据" }] }));
    } catch {
      return [job("creative_evidence", "创作原始证据", "failed", "创作冻结原始证据缺失、被修改或不完整，不能确认评审结果", "agent")];
    }
  }

  private recordedJob(projectId: string, id: string, label: string, jobId: unknown, settled: boolean): PipelineJobInput {
    if (typeof jobId !== "string" || !jobId) return job(id, label, settled ? "skipped" : "queued", settled
      ? "旧记录没有该步骤的原任务回执，不能单独核验" : "等待原任务回执", "system");
    const row = this.db.prepare("SELECT project_id,status,finished_at,error_json FROM graph_jobs WHERE job_id=?")
      .get(jobId) as { project_id: string; status: string; finished_at: string | null; error_json: string | null } | undefined;
    if (!row) return job(id, label, settled ? "skipped" : "failed", "原任务回执缺失，不能单独核验", "agent");
    if (row.project_id !== projectId) return job(id, label, "failed", "原任务不属于本歌曲项目", "agent");
    let error: Json = {};
    try { const parsed = JSON.parse(row.error_json ?? "{}"); if (isObject(parsed)) error = parsed; } catch { /* status remains authoritative */ }
    const states: Record<string, PipelineJobInput["state"]> = { queued: "queued", running: "running", reconciling: "running", succeeded: "passed", failed: "failed", canceled: "blocked" };
    const state = states[row.status] ?? "blocked";
    return job(id, label, state, typeof error.message === "string" ? error.message : `${label}：${row.status}`, state === "failed" || state === "blocked" ? "agent" : "system", {
      finished_at: row.finished_at, recoverable: row.status === "reconciling",
      ...(state === "failed" || state === "blocked" || row.status === "reconciling" ? { action: { kind: "agent_command", label: "核对原任务", command: `acp graph job-get ${jobId}` } } : {}),
      ...(typeof error.message === "string" ? { log: clip(joinText(error.message, typeof error.fix === "string" ? error.fix : null), 4000) } : {}),
    });
  }

  /**
   * The produce item's task when it is an earlier attempt that the candidate's native version replaced: it failed or was canceled before that version was
   * registered (the version came from another task, e.g. an archived native-Comfy job). null when it is, or may be, the version's own render.
   */
  private replacedRender(projectId: string, jobId: unknown, native: VersionView): { job_id: string; failed: boolean; message: string; finished_at: string | null } | null {
    if (typeof jobId !== "string" || !jobId) return null;
    const row = this.db.prepare("SELECT project_id,status,updated_at,finished_at,error_json FROM graph_jobs WHERE job_id=?")
      .get(jobId) as { project_id: string; status: string; updated_at: string; finished_at: string | null; error_json: string | null } | undefined;
    if (!row || row.project_id !== projectId || (row.status !== "failed" && row.status !== "canceled")) return null;
    const ended = Date.parse(row.finished_at ?? row.updated_at), registered = Date.parse(native.version.created_at);
    if (!Number.isFinite(ended) || !Number.isFinite(registered) || ended >= registered) return null;
    let message = row.status;
    try { const parsed = JSON.parse(row.error_json ?? "{}"); if (isObject(parsed) && typeof parsed.message === "string" && parsed.message.trim()) message = parsed.message; } catch { /* the status says enough */ }
    return { job_id: jobId, failed: row.status === "failed", message: clip(message, 300), finished_at: row.finished_at };
  }

  private generationJobs(f: Facts, current: MusicPipelineStage, authorization: Part, render: Part, native: VersionView | null, renders: number): PipelineJobInput[] {
    const hasMeta = this.runtime.getStore().hasTable('song_version_render_meta');
    const meta = native && hasMeta ? this.db.prepare("SELECT job_id FROM song_version_render_meta WHERE version_id=? AND song_id=?").get(native.version.version_id, f.song.song_id) as { job_id: string } | undefined : undefined;
    // Without a render record of the version, the produce item's task stands for its render, unless the version was registered after that task had failed.
    const replaced = native && !meta ? this.replacedRender(f.song.project_id, f.produce?.summary.job_id, native) : null;
    const jobId = meta?.job_id ?? (replaced ? undefined : f.produce?.summary.job_id);
    const cloud = replaced ? job("render", "云端生成", "skipped", `原音版本 v${native!.version.version} 不是本项目记录的渲染任务生成的，没有它的原任务回执；它的来源见原生来源证明`, "system")
      : this.recordedJob(f.song.project_id, "render", "云端生成", jobId, render.state === "done");
    if (renders >= 1 && renders <= 3) cloud.attempt = { n: renders, max: 3 };
    const recorded = typeof jobId === "string" && this.db.prepare("SELECT 1 FROM graph_jobs WHERE job_id=? AND project_id=?").get(jobId, f.song.project_id);
    const gate = recorded && this.runtime.getStore().hasTable('paid_submissions')
      ? this.db.prepare("SELECT mode,decision,deny_reason,created_at FROM paid_submissions WHERE project_id=? AND node_run_id IN (SELECT value FROM json_each((SELECT run_ids_json FROM graph_jobs WHERE job_id=?))) ORDER BY rowid DESC LIMIT 1")
        .get(f.song.project_id, jobId) as { mode: string; decision: string; deny_reason: string | null; created_at: string } | undefined : undefined;
    const source = native?.version.assets.find(asset => asset.label === "native_comfy_source_evidence");
    return [partJob("authorization", "常设渲染授权", authorization, "system"),
      gate ? job("paid_gate", "付费门禁", gate.decision === "allowed" ? "passed" : gate.mode === "audit" ? "skipped" : "failed", gate.decision === "allowed" ? "原提交账本记录门禁放行" : gate.mode === "audit" ? `历史审计提示（未阻止执行）：${gate.deny_reason}` : `原门禁未通过：${gate.deny_reason}`, "system", { at: gate.created_at })
        : job("paid_gate", "付费门禁", recorded || native ? "skipped" : "queued", recorded || native ? "原任务没有可核验的付费门禁记录" : "等待提交前门禁", "system"),
      job("submission", "提交云端任务", recorded ? "passed" : render.state === "done" ? "skipped" : "queued", recorded
        ? `原任务 ${jobId}` : replaced ? "这一版没有本项目的提交记录；更早那次提交见「更早的渲染尝试」" : render.state === "done" ? "旧记录没有原任务身份，未验证提交" : "等待提交", "system"), cloud,
      ...(replaced ? [job("earlier_render", "更早的渲染尝试", "skipped", `任务 ${replaced.job_id} ${replaced.failed ? "失败" : "已取消"}（${replaced.message}）；之后登记的原音版本 v${native!.version.version} 取代了它，原记录保留，不重新提交`,
        "system", { at: replaced.finished_at, action: { kind: "agent_command", label: "查看原任务", command: `acp graph job-get ${replaced.job_id}` } })] : []),
      native?.audio ? job("register_audio", "下载并登记原音", "passed", `原音版本 v${native.version.version} 已登记`, "system", { at: native.version.created_at, evidence: [{ ...native.audio, label: "已登记原音" }] })
        : job("register_audio", "下载并登记原音", "queued", "等待原音版本登记", "system"),
      source && this.registeredAt(source) ? job("source_proof", "原生来源证明", "passed", "原生来源证明已登记，未重新运行生成或原音解码", "system", { at: this.registeredAt(source), evidence: [{ ...source, label: "原生来源证明" }] })
        : job("source_proof", "原生来源证明", native ? "skipped" : "queued", native ? "旧版本没有原生来源证明，不能单独核验" : "等待来源证明登记", "system"),
      ...(cloud.state === "skipped" || typeof jobId !== "string" ? [stageJob("render_summary", "渲染记录汇总", current, "system")] : []),
    ];
  }

  private masteringJobs(f: Facts, current: MusicPipelineStage, gaps: FinishGap[]): PipelineJobInput[] {
    const summary = f.finish?.summary, post = isObject(summary?.postproduction) ? summary.postproduction : {}, cv = f.candidate?.view;
    const settled = current.state === "done" || current.state === "skipped" || cv?.kind === "derived_master";
    const out = [this.recordedJob(f.song.project_id, "stems", "分轨", post.stems_job_id, settled),
      post.mix_job_id ? this.recordedJob(f.song.project_id, "master", "混音与母带", post.mix_job_id, settled) : stageJob("master", "混音与母带", current, "system"),
      this.recordedJob(f.song.project_id, "listening_copy", "试听副本", post.listening_copy_job_id, settled)];
    const report = cv?.version.assets.find(asset => asset.role === "qc_report" && asset.label === "mix_master_report");
    let measurement: Json | null = null;
    if (report) try { const value = this.materialJson(f.song.project_id, report); if (isObject(value) && isObject(value.master_measurement)) measurement = value.master_measurement; } catch { /* explicit failure below */ }
    for (const [id, label, value, pass, unit] of [
      ["loudness", "响度 −16 LUFS ±1", num(measurement?.integrated_lufs), (n: number) => Math.abs(n + 16) <= 1, "LUFS"],
      ["true_peak", "真峰 ≤ −1 dBTP", num(measurement?.true_peak_dbtp), (n: number) => n <= -1, "dBTP"],
    ] as const) out.push(job(id, label, value !== null ? pass(value) ? "passed" : "failed" : report ? "failed" : settled ? "skipped" : "queued",
      value !== null ? `原始测量报告：${value} ${unit}` : report ? "原始测量报告不可读取或缺少该测量值" : settled ? "旧记录没有原始测量报告，不能核验阈值" : "等待测量报告", "system",
      report ? { evidence: [{ ...report, label: "原始混音母带报告" }] } : {}));
    const mp3 = cv?.version.assets.find(asset => asset.role === "result" && asset.label === "mp3_320k");
    out.push(mp3 && this.registeredAt(mp3) ? job("mp3", "MP3 导出", "passed", "MP3 已登记为当前母带的版本资产", "system", { evidence: [{ ...mp3, label: "MP3" }] })
      : job("mp3", "MP3 导出", settled ? "skipped" : "queued", settled ? "旧版本没有登记 MP3 资产，不能核验导出" : "等待 MP3 导出并登记", "system"));
    out.push(...gaps.map((gap, index) => job(jobId("gap", gap.code, index), "后期阻断项", "failed", gap.line, "agent", { at: f.finish?.updated_at })));
    return out;
  }

  /**
   * Release-package jobs: the package itself, then one job per preflight check (passes included) from the pushed checklist, or per finding code for
   * older snapshots. A failed check the user settles on the page is waiting_user (or queued once done, until the agent re-runs the preflight).
   */
  private releasePackageJobs(f: Facts, stage: MusicPipelineStage, view: MusicPipelineRelease | null, stale: boolean,
    user: ReturnType<MusicPipelineService["userReleaseItems"]> | null, prepare: string): PipelineJobInput[] {
    const release = f.release;
    if (!release || !view || stale || view.release_ready === null) return [stageJob("preflight", "发行打包与预检", stage, stage.state === "running" ? "system" : "agent",
      stage.state === "pending" && f.song.finalization ? { action: { kind: "agent_command", label: "打包并预检", command: prepare } } : {})];
    const at = release.updated_at;
    const out: PipelineJobInput[] = [job("package", "打包发行包", "passed", view.release_slug ? `发行目录 ${view.release_slug}` : "发行包已打包", "agent", { at })];
    const carried = new Set<string>();
    const kindOf = (matches: (finding: MusicPipelineRelease["findings"][number]) => boolean) => {
      const hits = (user?.items ?? []).filter(item => matches(item.finding));
      if (!hits.length || hits.some(item => item.kind === "agent")) return { kind: "agent" as const, hits };
      return { kind: hits.some(item => item.kind === "todo") ? "todo" as const : "done" as const, hits };
    };
    const failed = (id: string, label: string, detail: string, matches: (finding: MusicPipelineRelease["findings"][number]) => boolean): PipelineJobInput => {
      const { kind, hits } = kindOf(matches);
      if (kind === "todo") {
        const todo = hits.find(item => item.kind === "todo")!;
        if (todo.key) carried.add(todo.key);
        return job(id, label, "waiting_user", todo.text, "user", { at, action: { kind: "user_button", label: todo.button } });
      }
      if (kind === "done") return job(id, label, "queued", `你已在页面完成（${[...new Set(hits.map(item => item.text))].join("、")}），等 Agent 重新打包并预检`, "agent", { at });
      return job(id, label, "failed", detail, "agent", { at, retryable: true, action: { kind: "agent_command", label: "补齐后重新打包并预检", command: prepare } });
    };
    const checks = releaseChecks(release.summary.checks);
    if (checks) for (const check of checks)
      out.push(check.state === "failed" ? failed(`check.${check.id}`.slice(0, 120), check.label, check.detail, finding => finding.code !== null && check.codes.includes(finding.code))
        : job(`check.${check.id}`.slice(0, 120), check.label, check.state, check.detail, "system", { at }));
    else {
      const codes = [...new Set(view.findings.map(item => item.code ?? ""))];
      codes.forEach((code, index) => {
        const items = view.findings.filter(item => (item.code ?? "") === code);
        out.push(failed(jobId("finding", code || "unknown", index), code ? `预检：${code}` : "预检", items.map(item => item.message).join("；"), finding => (finding.code ?? "") === code));
      });
      if (!codes.length && view.release_ready) out.push(job("checks", "发行预检", "passed", "预检通过", "system", { at }));
    }
    // Not released although no check failed (an older or partial snapshot): say so rather than show an all-green list.
    if (view.release_ready === false && !out.some(item => item.state === "failed" || item.state === "waiting_user" || item.state === "queued"))
      out.push(job("checks", "发行预检", "failed", view.findings.length ? view.findings.slice(0, 3).map(item => item.message).join("；") : "预检没有放行，也没有列出具体问题",
        "agent", { at, action: { kind: "agent_command", label: "重新打包并预检", command: prepare } }));
    if (user && !user.agent.length && !user.todo.length && user.done.length)
      out.push(job("rerun", "重新打包并预检", "blocked", `你已在页面完成（${user.done.join("、")}）；等 Agent 重新打包并预检`, "agent",
        { at, action: { kind: "agent_command", label: "重新打包并预检", command: prepare } }));
    return out;
  }

  /**
   * Storyboard flows use their current per-aspect stages; the rules below keep legacy proposals readable.
   * The user's decision on the MV the pipeline proposed (mv:<song_id>) for the finalized version, matched by the proposal's MV bytes (sha256):
   * no proposal = pending; a proposal nobody decided on yet = waiting_user; the newest decision on these bytes approve = done, reject = blocked
   * (with the note). A proposal the user cannot decide on yet (song not human-finalized) is pending; a stale or unreadable one is blocked.
   * It never gates the song's completion or its release: MV is stored apart from the release package.
   */
  private mvStage(f: Facts): MusicPipelineStage {
    const { song, mvRun: run } = f;
    if (song.finalization?.kind === 'human' && song.finalized_version_id &&
      this.runtime.getStore().hasTable('mv_storyboards') &&
      this.db.prepare('SELECT 1 FROM mv_storyboards WHERE song_id=? AND version_id=? LIMIT 1').get(song.song_id, song.finalized_version_id)) {
      const aspects = new MvPipelineService(this.runtime, { automatic: true }).stagesForSong(song);
      const current = aspects.map(aspect => ({ aspect, stage: aspect.stages.find(item => !['done', 'skipped'].includes(item.state)) ?? aspect.stages.at(-1)! }));
      const jobs = current.map(({ aspect, stage: item }) => partJob(`aspect.${aspect.tag}`, `${aspect.aspect} · ${item.label}`,
        { state: item.state, detail: item.detail, at: item.updated_at }, item.owner,
        item.state === 'waiting_user' ? { action: { kind: 'user_button', label: '查看待审内容', where: item.key } } : {}));
      return { ...withJobs(stage('mv_confirm', 'pending', '按当前画幅的 MV 进度继续', newest(...current.map(item => item.stage.updated_at))), jobs),
        stalled: current.some(item => item.stage.stalled) };
    }
    const proposed = (state: "passed" | "failed" | "queued", detail: string) => job("proposal", "流水线提议 MV", state, detail, "agent", { at: run?.updated_at });
    const decision = (out: MusicPipelineStage) => stageJob("confirm", "你确认 MV", out, "user", out.state === "waiting_user" ? { action: { kind: "user_button", label: "确认 MV" } } : {});
    const waiting = (detail: string) => job("confirm", "你确认 MV", "queued", detail, "user");
    if (!run) return withJobs(stage("mv_confirm", "pending", "流水线提议 MV 后由你确认", null), [proposed("queued", "还没有 MV 提议"), waiting("提议后由你确认")]);
    const proposal = mvProposalOf(run);
    if (!proposal) return withJobs(stage("mv_confirm", "blocked", "MV 提议快照无法读取：由流水线重新提议", run.updated_at), [proposed("failed", "MV 提议快照无法读取"), waiting("重新提议后由你确认")]);
    const evidence = [{ material_id: proposal.mv_material_id, sha256: proposal.mv_sha256, label: "MV" },
      ...(proposal.cover_material_id && proposal.cover_sha256 ? [{ material_id: proposal.cover_material_id, sha256: proposal.cover_sha256, label: "MV 封面" }] : [])];
    const finalized = !!song.finalization && song.finalization.kind === "human" && song.finalized_version_id === song.finalization.version_id;
    if (!finalized) return withJobs(stage("mv_confirm", "pending", `MV 已提议，${SongMVConfirmationService.blocker(song, run) ?? "等待定稿"}`, run.updated_at, evidence),
      [proposed("passed", "MV 已提议"), waiting(SongMVConfirmationService.blocker(song, run) ?? "等待定稿")]);
    if (run.version_id !== song.finalized_version_id)
      return withJobs(stage("mv_confirm", "blocked", "MV 提议针对的不是当前定稿版本：对当前定稿重新生成并提议 MV", run.updated_at, evidence),
        [proposed("failed", "MV 提议针对的不是当前定稿版本"), waiting("对当前定稿重新提议后由你确认")]);
    const mine = f.mvConfirmations.filter(item => item.version_id === song.finalized_version_id && item.mv_sha256 === proposal.mv_sha256), latest = mine.at(-1) ?? null;
    const record = latest ? [{ material_id: latest.mv_material_id, sha256: latest.mv_sha256, label: "已确认的 MV" }] : [];
    const kind = `${proposal.aspect} · ${proposal.scope === "full" ? "整曲" : "节选"}${proposal.best_of ? " · 未全部通过审查，已取最佳版本" : ""}`;
    const decided = (out: MusicPipelineStage) => withJobs(out, [proposed("passed", `MV 已提议（${kind}）`), decision(out)]);
    if (latest?.decision === "approve") return decided(stage("mv_confirm", "done", `你已确认 MV（${kind}）`, latest.created_at, record));
    if (latest?.decision === "reject") return decided(stage("mv_confirm", "blocked", `你不认可这版 MV：${clip(latest.note ?? "（未填写备注）", 600)}；等待返修`, latest.created_at, evidence));
    return decided(stage("mv_confirm", "waiting_user", `MV 已就绪（${kind}），请观看后「确认 MV」或「不认可」`, run.updated_at, evidence));
  }

  /** The MV block of the song detail: the proposal, the decisions on the finalized version and the ready-made 「确认 MV」 body (null once decided or when blocked). */
  private mvView(f: Facts): MusicPipelineMV | null {
    const run = f.mvRun, proposal = mvProposalOf(run);
    if (!run || !proposal) return null;
    const versionId = f.song.finalized_version_id, onVersion = f.mvConfirmations.filter(item => item.version_id === versionId);
    const latest = onVersion.filter(item => item.mv_sha256 === proposal.mv_sha256).at(-1) ?? null;
    const blocker = SongMVConfirmationService.blocker(f.song, run)
      ?? (latest ? (latest.decision === "approve" ? "你已确认过这个 MV" : "你已不认可这个 MV：等待流水线重新提议") : null);
    return { run_key: run.run_key, state: run.state, version_id: run.version_id, mv_material_id: proposal.mv_material_id, mv_sha256: proposal.mv_sha256,
      cover_material_id: proposal.cover_material_id ?? null, cover_sha256: proposal.cover_sha256 ?? null, aspect: proposal.aspect, scope: proposal.scope,
      window: proposal.window ?? null, proposal_digest: proposal.proposal_digest, qc_summary: proposal.qc_summary, review_summary: proposal.review_summary,
      best_of: proposal.best_of, updated_at: run.updated_at, latest, confirmations: onVersion,
      confirm_request: blocker ? null : { version_id: versionId!, mv_material_id: proposal.mv_material_id, mv_sha256: proposal.mv_sha256, proposal_digest: proposal.proposal_digest },
      confirm_blocker: blocker };
  }

  /**
   * When the creative preflight passed: the registration time of its report material (`summary.preflight`). The same report bytes (sha256) registered
   * again by a later batch of the song (a re-submission after a failed render, the next round) do not move it, so the earliest registration wins; a
   * changed dossier has a different report and counts from its own registration. A report that cannot be read falls back to the first push of its
   * produce item. Never the item's last push.
   */
  private preflightPassedAt(f: Facts, produce: MusicPipelineRun): string | null {
    const own = ref(produce.summary.preflight);
    return oldest(...f.runs.filter(run => run.kind === "produce_item" && (run.run_key === produce.run_key || (!!own && ref(run.summary.preflight)?.sha256 === own.sha256)))
      .map(run => this.registeredAt(ref(run.summary.preflight)) ?? run.created_at));
  }
  /**
   * The creative preflight of a music-workbench preparation, read only from what that preparation and the candidate's own render recorded:
   * the candidate's native audio names the node run that produced it; that run's frozen graph node names this song; the plan the preparation
   * created (idempotency key = node id, so another plan reusing the node is never taken for it) names the report; the report's actual bytes,
   * project, pass and dossier must agree with that plan and node. Before any render, the song's prepared nodes in the current graph stand in.
   * Registered ordinary candidates are `skipped`; `none` = no workbench trace; any break in the chain is `unavailable`, never a pass.
   */
  private workbenchPreflight(song: Song, native: VersionView | null, hasVersions: boolean, graphs: Map<string, Json[]>): WorkbenchPreflight {
    const none: WorkbenchPreflight = { kind: "none" }, unavailable = (reason: string): WorkbenchPreflight => ({ kind: "unavailable", reason });
    try {
      const store = this.runtime.getStore(), projectId = song.project_id;
      const nodesAt = (revision: number): Json[] => {
        const key = `${projectId}:${revision}`, known = graphs.get(key);
        if (known) return known;
        const row = store.getGraphRevision(projectId, revision);
        const nodes = row ? (JSON.parse(row.graph_json) as { nodes?: unknown }).nodes : null;
        const parsed = Array.isArray(nodes) ? nodes.filter(isObject) : [];
        graphs.set(key, parsed);
        return parsed;
      };
      const plans = (nodeId: string) => this.db.prepare("SELECT recipe_id,definition_json FROM production_plans WHERE project_id=? AND idempotency_key=?")
        .all(projectId, nodeId) as Array<{ recipe_id: string; definition_json: string }>;
      const params = (node: Json | undefined) => isObject(node?.params) ? node!.params as Json : {};
      const marked = (node: Json | undefined) => typeof params(node).workbench_music_request_sha256 === "string" || params(node).workbench_song_id !== undefined;
      if (!hasVersions) {
        const pointer = store.getGraphPointer(projectId), prepared = pointer ? nodesAt(pointer.current_revision).filter(node => params(node).workbench_song_id === song.song_id) : [];
        if (!prepared.length) return none;
        const results = prepared.map(node => this.preparedPreflight(song, node, plans(String(node.id))));
        const first = results[0]!;
        if (results.every(item => item.kind === "skipped")) return first;
        if (results.every(item => item.kind === "passed" && first.kind === "passed" && sameRef(item.report, first.report))) return first;
        return results.length === 1 ? first : unavailable("这首歌有多次工作台准备、尚无版本，无法确定对应哪一次的预检");
      }
      const audio = native?.audio;
      if (!audio) return none;
      const material = this.runtime.getMaterialV2(audio.material_id), meta = material.metadata_json;
      const nodeId = meta.node_id, runId = meta.node_run_id, revision = meta.graph_revision;
      if (typeof nodeId !== "string" || typeof runId !== "string" || typeof revision !== "number" || !Number.isSafeInteger(revision)) return none;
      const node = nodesAt(revision).find(item => item.id === nodeId), planRows = plans(nodeId);
      if (!marked(node) && !planRows.length) return none;
      if (material.project_id !== projectId || material.sha256 !== audio.sha256) return unavailable("候选原音的素材记录与版本不一致");
      const run = this.db.prepare("SELECT project_id,node_id,graph_revision,status,outputs_json FROM graph_node_runs WHERE node_run_id=?").get(runId) as
        { project_id: string; node_id: string; graph_revision: number; status: string; outputs_json: string } | undefined;
      let outputs: unknown = null;
      try { outputs = run ? JSON.parse(run.outputs_json) : null; } catch { /* checked below */ }
      if (!run || run.project_id !== projectId || run.node_id !== nodeId || Number(run.graph_revision) !== revision || run.status !== "succeeded"
        || !isObject(outputs) || !Object.values(outputs).includes(audio.material_id)) return unavailable("候选原音不是所记生成节点这次运行的产物");
      if (!node) return unavailable("冻结图中找不到生成候选的节点");
      return this.preparedPreflight(song, node, planRows);
    } catch { return unavailable("读取工作台准备记录时出错"); }
  }
  /** The song's freeze with this sha whose review evidence is still the very bytes recorded; null otherwise (an unfrozen candidate stays `skipped`). */
  private reviewedFreeze(song: Song, freezeSha: string | undefined): SongCreativeFreeze | null {
    const freeze = freezeSha ? new SongCreativeFreezeService(this.runtime).list(song.song_id).find(item => item.freeze_sha256 === freezeSha) : undefined;
    return freeze?.creative_evidence && this.registeredAt(freeze.creative_evidence) ? freeze : null;
  }
  /** Verify ordinary request facts or the full preparation's unique plan/report against the node and actual bytes. */
  private preparedPreflight(song: Song, node: Json, planRows: Array<{ recipe_id: string; definition_json: string }>): WorkbenchPreflight {
    const unavailable = (reason: string): WorkbenchPreflight => ({ kind: "unavailable", reason });
    const params = isObject(node.params) ? node.params as Json : {};
    if (params.workbench_music_candidate_input !== undefined) {
      const source = params.workbench_song_id === song.song_id ? readSimpleMusicCandidateInput(this.runtime, song.project_id, node as GraphNode) : null;
      if (!source) return unavailable("普通候选请求不属于这首歌");
      // A candidate rendered from a creative freeze passed the writer/reviewer consensus; the Runtime admitted it only for that freeze's brief and lyrics.
      const frozen = this.reviewedFreeze(song, simpleMusicCandidateRequest(node as GraphNode, { music_candidate_input: source })?.input.freeze_sha256);
      return frozen ? { kind: "frozen", freeze: frozen } : { kind: "skipped" };
    }
    if (params.workbench_song_id !== song.song_id || typeof params.workbench_music_request_sha256 !== "string") return unavailable("生成节点没有属于这首歌的工作台准备标记");
    if (planRows.length !== 1 || planRows[0]!.recipe_id !== "music-produce-new-v2") return unavailable("找不到这次准备建立的唯一制作计划");
    const definition = JSON.parse(planRows[0]!.definition_json) as Json;
    const stages = Array.isArray(definition.stages) ? definition.stages.filter(isObject) : [], refs = Array.isArray(definition.source_refs) ? definition.source_refs.filter(isObject) : [];
    const role = (name: string) => refs.filter(item => item.role === name).map(ref);
    const [report] = role("creative_preflight"), [dossier] = role("creative_dossier");
    if (!stages.some(item => item.kind === "node" && item.node_id === node.id) || role("creative_preflight").length !== 1 || role("creative_dossier").length !== 1 || !report || !dossier)
      return unavailable("制作计划没有唯一的预检报告和创作档案");
    if (params.creative_dossier_material_id !== dossier.material_id) return unavailable("制作计划的创作档案与生成节点不一致");
    const descriptor = this.runtime.getMaterialV2(report.material_id);
    if (descriptor.project_id !== song.project_id) return unavailable("预检报告不属于这首歌的项目");
    const bytes = this.runtime.readMaterialV2Bytes(report.material_id).bytes;
    if (descriptor.sha256 !== report.sha256 || createHash("sha256").update(bytes).digest("hex") !== report.sha256) return unavailable("预检报告的字节或SHA与计划记录不一致");
    let parsed: unknown = null;
    try { parsed = JSON.parse(bytes.toString("utf8")); } catch { /* checked below */ }
    // The shape music-workspace prepare stores: the shared validator's passed admission plus the dossier it read (creative-admission finish()).
    if (!isObject(parsed) || parsed.schema !== "music-creative-admission-v1" || parsed.passed !== true || !Array.isArray(parsed.errors) || parsed.errors.length !== 0)
      return unavailable("预检报告不是通过的创作预检");
    if (parsed.dossier_material_id !== dossier.material_id || parsed.dossier_sha256 !== dossier.sha256) return unavailable("预检报告与计划的创作档案不一致");
    const at = iso(descriptor.created_at);
    return at ? { kind: "passed", report, at } : unavailable("预检报告的登记时间无法读取");
  }
  /** Registration time of a material, only when it is the very bytes named; null when it is unknown or differs. */
  private registeredAt(material: SongMaterialIdentity | null): string | null {
    if (!material) return null;
    try {
      const descriptor = this.runtime.getMaterialV2(material.material_id);
      return descriptor.sha256 === material.sha256 ? iso(descriptor.created_at) : null;
    } catch { return null; }
  }

  private renderFromProduce(produce: MusicPipelineRun): Part {
    const planId = typeof produce.summary.plan_id === "string" ? produce.summary.plan_id : null;
    let jobId = typeof produce.summary.job_id === "string" ? produce.summary.job_id : null;
    let plan: { status: string; updated_at: string; job_id: string | null } | undefined;
    if (planId) {
      try {
        const rows = this.db.prepare("SELECT stage_id,status,updated_at,job_id,definition_json FROM production_plan_stages WHERE plan_id=? ORDER BY rowid").all(planId) as
          Array<{ stage_id: string; status: string; updated_at: string; job_id: string | null; definition_json: string }>;
        plan = rows.find(row => row.stage_id === "render") ?? rows.find(row => { try { return JSON.parse(row.definition_json).kind === "node"; } catch { return false; } });
      } catch { plan = undefined; }
      jobId ??= plan?.job_id ?? null;
    }
    if (jobId) {
      let job: { status: string; updated_at: string } | undefined;
      try { job = this.db.prepare("SELECT status,updated_at FROM graph_jobs WHERE job_id=?").get(jobId) as typeof job; } catch { job = undefined; }
      if (job) {
        const states: Record<string, [MusicPipelineStageState, string]> = {
          queued: ["running", "渲染任务排队中"], running: ["running", "云端渲染中"], reconciling: ["running", "渲染结果对账中"],
          succeeded: ["done", "云端渲染完成，等待登记版本"], failed: ["blocked", "云端渲染失败"], canceled: ["blocked", "渲染任务已取消"],
        };
        const [state, detail] = states[job.status] ?? ["running", `渲染任务状态 ${job.status}`];
        return { state, detail: `${detail}${state === "blocked" ? runText(produce) : ""}`, at: job.updated_at };
      }
    }
    if (plan) {
      const states: Record<string, [MusicPipelineStageState, string]> = {
        pending: ["pending", "等待提交渲染"], waiting_review: ["pending", "等待来源审核后提交渲染"], submitting: ["running", "正在提交渲染"],
        running: ["running", "云端渲染中"], succeeded: ["done", "云端渲染完成，等待登记版本"], failed: ["blocked", "云端渲染失败"], canceled: ["blocked", "渲染阶段已取消"],
      };
      const [state, detail] = states[plan.status] ?? ["running", `渲染阶段状态 ${plan.status}`];
      return { state, detail: `${detail}${state === "blocked" ? runText(produce) : ""}`, at: plan.updated_at };
    }
    const states: Record<string, [MusicPipelineStageState, string]> = {
      blocked: ["pending", "等待创作预检"], awaiting_confirmation: ["pending", "等待执行或续跑流水线以自动提交渲染"], confirmed: ["pending", "已授权，排队提交渲染"],
      submitted: ["running", "云端渲染中"], reconcile_required: ["blocked", "渲染状态需要对账"], failed: ["blocked", "渲染失败"], rendered: ["done", "云端渲染完成，等待登记版本"],
    };
    const [state, detail] = states[produce.state] ?? ["running", produce.state];
    return { state, detail: `${detail}${state === "blocked" ? runText(produce) : ""}`, at: produce.updated_at };
  }

  private modelListening(finish: MusicPipelineRun | null): MusicPipelineModelListening | null {
    if (!finish) return null;
    const s = finish.summary, prescreen = isObject(s.prescreen) ? s.prescreen : {};
    return {
      run_key: finish.run_key, state: finish.state, verdict: typeof s.verdict === "string" ? clip(s.verdict, 200) : null,
      low_dimensions: (Array.isArray(s.tracks) ? s.tracks : []).filter(isObject).filter(track => Array.isArray(track.low) && track.low.length)
        .slice(0, 16).map(track => ({ track_id: clip(String(track.track_id ?? "track"), 160) || "track", dimensions: (track.low as unknown[]).slice(0, 64).map(item => clip(String(item), 200)) })),
      attention: (Array.isArray(prescreen.attention) ? prescreen.attention : []).filter(isObject).slice(0, 500).map(line => ({
        line: num(line.line), start: num(line.start), end: num(line.end), text: clip(typeof line.text === "string" ? line.text : "", 4000),
        cues: (Array.isArray(line.cues) ? line.cues : []).slice(0, 32).map(cue => text(cue, 400)) })),
      warnings: [...texts(s.warnings), ...texts(s.mix_warnings)].slice(0, 200),
      blocking_gaps: texts(s.blocking_gaps),
      ...(isObject(s.dual_consensus) ? { dual_consensus: dualConsensus(s.dual_consensus) } : {}),
      updated_at: finish.updated_at,
    };
  }

  private release(run: MusicPipelineRun | null): MusicPipelineRelease | null {
    if (!run) return null;
    const s = run.summary, pkg = releasePackageOf(run);
    return { run_key: run.run_key, state: run.state, release_ready: typeof s.release_ready === "boolean" ? s.release_ready : null,
      findings: (Array.isArray(s.findings) ? s.findings : []).slice(0, 500).map(item => isObject(item)
        ? { code: typeof item.code === "string" ? clip(item.code, 200) : null, message: text(item, 4000), layer: typeof item.layer === "string" ? clip(item.layer, 200) : null }
        : { code: null, message: text(item, 4000), layer: null }),
      updated_at: run.updated_at, release_slug: pkg?.release_slug ?? null, manifest_sha256: pkg?.manifest_sha256 ?? null, version_id: run.version_id };
  }

  /**
   * The lines the user must judge while the candidate's bound lyrics report is `needs_human`. Text from the sealed report
   * (`expected_text`/`observed_text`); timecodes from the finish summary's `lyrics_attention` entries with the same `line_id`
   * (prescreen alignment, display only); null when unknown. Empty for any other verdict.
   */
  private lyricsAttention(f: Facts): MusicPipelineLyricsAttentionLine[] {
    const report = f.boundReport;
    if (!report || report.verdict !== "needs_human") return [];
    const summary = (Array.isArray(f.finish?.summary.lyrics_attention) ? f.finish!.summary.lyrics_attention : []).filter(isObject).slice(0, 500);
    const timing = new Map(summary.filter(item => typeof item.line_id === "string").map(item => [item.line_id as string, item]));
    const source = report.unclear.length ? report.unclear.map(line => ({ ...line, at: timing.get(line.line_id) }))
      : summary.map(item => ({ line_id: String(item.line_id ?? ""), expected: String(item.expected ?? ""), heard: String(item.heard ?? ""), at: item }));
    return source.filter(line => line.line_id).map(line => ({ line_id: clip(line.line_id, 160), expected: clip(line.expected, 4000), heard: clip(line.heard, 4000),
      start: num(line.at?.start), end: num(line.at?.end), ...("consensus" in line && line.consensus ? { consensus: line.consensus } : {}), ...("heard_by" in line && line.heard_by ? { heard_by: line.heard_by } : {}) }));
  }

  private lyricsReport(f: Facts): MusicPipelineLyricsReport | null {
    const report = f.boundReport ?? f.fallbackReport;
    if (!report) return null;
    return { ...report.report_material, verdict: report.verdict, version_id: report.version_id, audio: report.audio,
      bound_to_candidate: report === f.boundReport, created_at: iso(report.created_at) ?? new Date(0).toISOString(), ...(report.repeats.length ? { structural_repeats: report.repeats } : {}) };
  }

  /**
   * Ready-made /finalize body when the candidate can be finalized; otherwise null and the reason.
   *
   * /finalize only accepts the song's selected version, and `acp music-eval finish` registers a NEW derived master version
   * without selecting it (SongService.select would clear any existing finalization). So when the candidate is not the selected
   * version the selection belongs to the user's 确认定稿 click: `select` carries the POST /songs/:id/select body (current
   * revision) and what it displaces, and the finalize body expects the revision AFTER that select (one bump).
   */
  /** music-eval auto handed the best of several versions to the user (none passed model listening): the selected version is the candidate. */
  private bestOfHandover(f: Facts) {
    const cv = f.candidate?.view;
    const handedOver = cv && f.selection?.state === "selected" && f.selection.version_id === cv.version.version_id ? MusicCandidateSelectionSummary.safeParse(f.selection.summary) : null;
    return handedOver?.success ? handedOver.data.best_of ?? null : null;
  }
  /** The native render a candidate stands for: the candidate itself, or the render a derived master was made from. */
  private renderIdOf(f: Facts): string | null {
    const cv = f.candidate?.view;
    return cv ? (cv.kind === "derived_master" ? cv.version.parent_version_id : cv.version.version_id) : null;
  }
  /**
   * The release precheck findings only the user can clear on the page: the YuE2 license confirmation.
   * `todo` still open now, `done` cleared since the precheck ran (the agent re-runs it), `agent` every other finding.
   */
  private userReleaseItems(f: Facts, view: MusicPipelineRelease): { todo: string[]; done: string[]; agent: MusicPipelineRelease["findings"];
    items: Array<{ finding: MusicPipelineRelease["findings"][number]; key: string | null; kind: "todo" | "done" | "agent"; text: string; button: string }> } {
    const todo: string[] = [], done: string[] = [], agent: MusicPipelineRelease["findings"] = [];
    const items: Array<{ finding: MusicPipelineRelease["findings"][number]; key: string | null; kind: "todo" | "done" | "agent"; text: string; button: string }> = [];
    const kinds = new Map<string, { kind: "todo" | "done" | "agent"; text: string; button: string }>();
    const note = (finding: MusicPipelineRelease["findings"][number], key: string | null, kind: "todo" | "done" | "agent", text: string, button = "") => {
      const value = key && kinds.get(key) || { kind, text, button };
      if (key) kinds.set(key, value);
      items.push({ finding, key, ...value });
    };
    let license: { state: string } | null = null;
    try { license = new MusicLicenseService(this.runtime).songBlock(f.candidate?.view.version.version_id ?? null); } catch { license = null; }
    const seen = new Set<string>();
    for (const item of view.findings) {
      if (item.message.includes(YUE2_LICENSE_PENDING_MESSAGE)) {
        if (seen.has("license")) { note(item, "license", "agent", ""); continue; } seen.add("license");
        if (license?.state === "confirmed") { done.push("确认 YuE2 许可"); note(item, "license", "done", "确认 YuE2 许可"); }
        else { todo.push("确认 YuE2 官方许可条款（只需一次）"); note(item, "license", "todo", "确认 YuE2 官方许可条款（只需一次）", "确认 YuE2 许可"); }
      } else { agent.push(item); note(item, null, "agent", item.message); }
    }
    return { todo, done, agent, items };
  }

  private finalizeRequest(f: Facts): { request: MusicPipelineFinalizeRequest | null; reason: string | null;
    select: { request: SelectSongVersionInput; replaces: MusicPipelineFinalizeReplaces } | null } {
    const no = (reason: string) => ({ request: null, reason, select: null });
    const { song, candidate } = f;
    if (!candidate) return no("还没有候选音频");
    const version = candidate.view.version;
    if (song.finalized_version_id === version.version_id && sameRef(song.finalization?.candidate, candidate.ref)) return no("当前候选已定稿");
    if (this.runtime.getProject(song.project_id).status !== "active") return no("歌曲所属项目不是活动状态");
    // needs_human (lyrics rule v2) is finalizable too: the page's approve acceptance IS the user's decision on the flagged lines.
    // A song in production does not cite a report: its local pronunciation check is no model report, and the user's page acceptance is the decision.
    const passing = !f.production && (f.boundReport?.verdict === "pass" || f.boundReport?.verdict === "needs_human") ? f.boundReport : null;
    if (f.production) {
      // Product rule: only the version handed to the user (a passing one, or the best of 3 even below 90%) can be finalized.
      const handed = f.production.handover;
      if (!handed) return no(`还可以自动返修，等 Agent 重渲染或挑最优后再定稿（${f.production.next.action}）`);
      if (handed.version_id !== this.renderIdOf(f)) return no("本轮交给用户的是另一个版本，请先试听交给你的那一版");
      // The user listens to and finalizes the mastered version: until post-production registered it, the raw render is not the one to decide on.
      if (f.production.state === "post_production") return no("后期还在做（母带和 MP3），做完再试听定稿");
    }
    // Product rule (songs without a creative freeze): a candidate whose pronunciation check failed (match below 90%) cannot be finalized,
    // except the best-of pick handed over once the attempt cap is used up.
    else if (!f.instrumental && f.boundReport?.verdict === "failed" && !this.bestOfHandover(f))
      return no(`读音核验未通过${matchText(f.boundReport)}，不能定稿；等待自动返修`);
    // Model reports remain visible observations; absence does not invent a failed or passed human decision.
    const needsSelect = song.selected_version_id !== version.version_id;
    const numberOf = (versionId: string | null) => versionId ? f.views.find(view => view.version.version_id === versionId)?.version.version ?? null : null;
    const replaced = (versionId: string | null) => { const number = numberOf(versionId); return number === null ? { id: null, number: null } : { id: versionId, number }; };
    const selected = replaced(song.selected_version_id), finalized = replaced(song.finalized_version_id);
    return { reason: null,
      select: needsSelect ? {
        request: { version_id: version.version_id, expected_revision: song.revision },
        replaces: { selected_version_id: selected.id, selected_version: selected.number, finalized_version_id: finalized.id, finalized_version: finalized.number },
      } : null,
      request: {
        version_id: version.version_id, expected_revision: song.revision + (needsSelect ? 1 : 0),
        acceptance: { kind: "human", reviewer: MUSIC_PIPELINE_FINALIZE_REVIEWER, reason: MUSIC_PIPELINE_FINALIZE_REASON,
          candidate: { ...candidate.ref }, audio_role: candidate.audio_role,
          ...(passing ? { lyrics_fidelity_report: { ...passing.report_material } } : {}) },
      } };
  }
}
