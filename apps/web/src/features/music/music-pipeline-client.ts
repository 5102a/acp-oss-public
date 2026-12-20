/**
 * HTTP client for the 「歌曲流水线」 page (docs/music-pipeline-page-spec-20261017.md §2).
 *
 * Types are the Runtime contract types (packages/contract music-pipeline.ts and
 * song-human-acceptance.ts). The Runtime already validates responses against
 * those schemas; the normalizers below only fill defaults so one malformed row
 * degrades instead of crashing the page.
 *
 * The write methods (decision / human acceptance / select / finalize / cover choice / release authorization / MV confirmation) are called only
 * from buttons the user clicks on the page. Agents must not call them.
 */

import type {
  ConfirmMusicPlatformInput,
  CreateSongHumanAcceptanceRequest,
  CreateSongReleaseAuthorizationRequest,
  CreateSongReleaseChoiceRequest,
  MusicPaidConfirmation,
  MusicPaidConfirmationItem,
  MusicPaidConfirmationState,
  MusicPipelineCandidate,
  MusicPipelineFinalizeRequest,
  MusicPipelineLyricsReport,
  MusicPipelineModelListening,
  MusicPipelineRelease,
  MusicPipelineSongDetail,
  MusicPipelineSongSummary,
  MusicPipelineStage,
  MusicPipelineStageId,
  MusicPipelineStageState,
  MusicPipelineVersionSummary,
  SongHumanAcceptance,
  SongHumanAcceptanceHeard,
  SongProductionVersion,
  SongProductionView,
  SongPronunciationCheck,
  SongReleaseAuthorization,
  SongReleaseChoice,
  SongRejectReason,
  Yue2LicenseCurrent,
} from "@acp/contract/music";
import { LYRICS_PRONUNCIATION_MIN_MATCH } from "@acp/contract/music/lyrics-fidelity";
import type { CreateSongMVConfirmationRequest, SongMVConfirmation } from "@acp/contract";
import { HUMAN_ONLY_MESSAGE } from "../../human-only.ts";

// The page types ARE the Runtime contract types (type-only import: no zod in the bundle).
export const PIPELINE_STAGE_IDS: readonly MusicPipelineStageId[] = [
  "creative_preflight", "generation", "mastering", "model_listening", "user_final", "release_package", "release_authorized", "music_distribution", "mv_confirm",
];
export type PipelineStageId = MusicPipelineStageId;
export const PIPELINE_STAGE_STATES: readonly MusicPipelineStageState[] = ["done", "running", "waiting_user", "blocked", "pending", "skipped"];
export type PipelineStageState = MusicPipelineStageState;
export type PipelineStage = MusicPipelineStage;
export type PipelineSong = MusicPipelineSongSummary;
export type PipelineAudioRole = MusicPipelineCandidate["audio_role"];
export interface PipelineMaterialRef { material_id: string; sha256: string }
export type PipelineCandidate = MusicPipelineCandidate;
export type PipelineLyricsReport = MusicPipelineLyricsReport;
export type PipelineModelListening = MusicPipelineModelListening;
export type PipelineAttentionLine = MusicPipelineModelListening["attention"][number];
/** Lyrics rule v2/v3: one line of a `needs_human` lyrics report that the user decides by listening. */
export type PipelineLyricsAttentionLine = MusicPipelineSongDetail["lyrics_attention"][number];
export type PipelineHeard = SongHumanAcceptanceHeard;
export type PipelineListenWindow = PipelineHeard["windows"][number];
export type PipelineAcceptance = SongHumanAcceptance;
export type PipelineAcceptanceDecision = SongHumanAcceptance["decision"];
export type PipelineFinalization = NonNullable<MusicPipelineSongDetail["finalization"]>;
/** Ready-made `/finalize` body from the Runtime; the page adds `acceptance.human_acceptance_id`. */
export type PipelineFinalizeRequest = Omit<MusicPipelineFinalizeRequest, "acceptance"> & {
  acceptance: MusicPipelineFinalizeRequest["acceptance"] & { human_acceptance_id?: string };
  select_if_needed?: boolean;
};
/** Ready-made `/select` body from the Runtime (present only when the candidate version is not the selected one). */
export type PipelineSelectRequest = NonNullable<MusicPipelineSongDetail["select_request"]>;
/** What that select displaces: the previously selected version and the finalization `select` clears. */
export type PipelineFinalizeReplaces = NonNullable<MusicPipelineSongDetail["finalize_replaces"]>;
export type PipelineReleaseCheck = MusicPipelineRelease;
export type PipelineVersionSummary = MusicPipelineVersionSummary;
export type PipelineSongDetail = Omit<MusicPipelineSongDetail, "finalize_request"> & { finalize_request: PipelineFinalizeRequest | null };
export type PaidConfirmationItem = MusicPaidConfirmationItem;
export type PaidConfirmationState = MusicPaidConfirmationState;
export type PaidConfirmationDecision = "approve" | "decline";
export type PaidConfirmation = MusicPaidConfirmation;
export type CreateAcceptanceBody = CreateSongHumanAcceptanceRequest;
/** One listening session (spec §7): the selection basis, the cover candidates, the automatic timeline's open lines (display only), and the saved cover choice. */
export type PipelineSelection = NonNullable<MusicPipelineSongDetail["selection"]>;
export type PipelineCoverCandidates = NonNullable<MusicPipelineSongDetail["cover_candidates"]>;
export type PipelineCoverCandidate = PipelineCoverCandidates["candidates"][number];
export type PipelineLyricsAlignmentReview = NonNullable<MusicPipelineSongDetail["lyrics_alignment_review"]>;
export type PipelineAlignmentLine = PipelineLyricsAlignmentReview["disputed"][number];
export type PipelineReleaseChoice = SongReleaseChoice;
export type CreateReleaseChoiceBody = CreateSongReleaseChoiceRequest;
/** 「授权发行」 of one release package (finalized version + release slug + manifest bytes); written only from the page button. */
export type PipelineReleaseAuthorization = SongReleaseAuthorization;
export type PipelineReleaseAuthorizeRequest = NonNullable<MusicPipelineSongDetail["release_authorize_request"]>;
export type CreateReleaseAuthorizationBody = CreateSongReleaseAuthorizationRequest;
/** 「确认 MV」 / 「不认可」 (P5-A): the MV proposal, the user's decisions and the ready-made request; written only from the page buttons (no actor in the body). */
export type PipelineMV = NonNullable<MusicPipelineSongDetail["mv"]>;
export type PipelineMVConfirmRequest = NonNullable<PipelineMV["confirm_request"]>;
export type PipelineMVConfirmation = SongMVConfirmation;
export type CreateMVConfirmationBody = CreateSongMVConfirmationRequest;
/** Song production (spec §1.6/§1.9): the rounds, the 3-render cap, the local pronunciation checks and who acts next. Read-only. */
export type PipelineProduction = SongProductionView;
export type PipelineProductionVersion = SongProductionVersion;
export type PipelineProductionCheck = SongPronunciationCheck;
export type PipelineProductionWeakLine = SongPronunciationCheck["weak_lines"][number];
export type PipelineRejectReason = SongRejectReason;

/** Release side of the song detail (product spec 1.11, 2.2, 2.5, 7.2): who acts next, per-platform status, the 「授权发行」 summary card, the YuE2 license block. Display state only. */
export type PipelineOwner = MusicPipelineStage["owner"];
export type PipelineNextStep = NonNullable<MusicPipelineSongDetail["next_step"]>;
export type PipelinePlatformStatus = MusicPipelineSongDetail["platforms"][number];
export type PipelinePlatformState = PipelinePlatformStatus["state"];
export type ConfirmPlatformBody = ConfirmMusicPlatformInput;
export type PipelineReleaseCard = NonNullable<MusicPipelineSongDetail["release_card"]>;
export type PipelineYue2License = NonNullable<MusicPipelineSongDetail["yue2_license"]>;
/** The newest submitted YuE2 license with its text (GET /music/licenses/yue2) and whether the user confirmed it. */
export type PipelineYue2LicenseCurrent = Yue2LicenseCurrent;
export type PipelineLowConfidenceLine = PipelineLyricsAlignmentReview["low_confidence"][number];

/** The Runtime refuses the user-only decisions (HUMAN_ONLY) when the page did not carry the web-only credential: the dev server adds it from a file. */
export { HUMAN_ONLY_MESSAGE };

/** Error surfaced to the page; `message` is already user-facing Chinese where possible. */
export class MusicPipelineApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
    readonly fix?: string,
    readonly details?: Array<{ field?: string; message?: string }>,
  ) {
    super(message);
    this.name = "MusicPipelineApiError";
  }
}

const CJK = /[㐀-鿿]/;

function envelopeError(status: number, value: unknown): MusicPipelineApiError {
  const env = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  const code = typeof env.code === "string" ? env.code : undefined;
  const rawMessage = typeof env.message === "string" ? env.message : typeof value === "string" ? value : "";
  const fix = typeof env.fix === "string" ? env.fix : undefined;
  const details = Array.isArray(env.details) ? env.details as Array<{ field?: string; message?: string }> : undefined;
  let message: string;
  if (code === "HUMAN_ONLY") {
    message = HUMAN_ONLY_MESSAGE;
  } else if (rawMessage && CJK.test(rawMessage)) {
    message = rawMessage + (fix && CJK.test(fix) ? `。建议：${fix}` : "");
  } else if (code === "VALIDATION_FAILED") {
    const fields = (details ?? []).map((item) => item.field).filter(Boolean).join("、");
    message = `请求内容不符合接口要求${fields ? `（${fields}）` : ""}`;
  } else if (status === 404) {
    message = "Runtime 上没有找到这个接口或记录（404），流水线服务可能尚未更新";
  } else if (status === 409) {
    message = `状态已变化，操作未执行（409）${rawMessage ? `：${rawMessage}` : ""}`;
  } else if (status >= 500) {
    // 面向用户的说法在前，HTTP 状态码收进括号供排查。
    // 直接展示 "Runtime 处理失败（HTTP 500）" 对用户没有意义——
    // 他既不知道 Runtime 是什么，也不知道该做什么。
    message = `后台服务暂时不可用，请稍后重试；若持续出现，检查服务是否在运行（HTTP ${status}）${rawMessage ? `：${rawMessage}` : ""}`;
  } else {
    message = `请求没有成功，请稍后重试（HTTP ${status}）${rawMessage ? `：${rawMessage}` : ""}`;
  }
  return new MusicPipelineApiError(message, status, code, fix, details);
}

export function musicPipelineErrorMessage(error: unknown): string {
  if (error instanceof MusicPipelineApiError) return error.message;
  if (error instanceof Error && error.message) return error.message;
  return String(error);
}

/** True when the Runtime refused a user-only decision because the page carried no web-only credential (also when a flow wrapped the message). */
export function isHumanOnlyError(error: unknown): boolean {
  return (error instanceof MusicPipelineApiError && error.code === "HUMAN_ONLY") || (error instanceof Error && error.message.includes(HUMAN_ONLY_MESSAGE));
}

/** Text of a failed user action: "<what failed>：<why>", except a missing page credential, which is shown on its own instead of a raw error. */
export function decisionErrorText(failed: string, error: unknown): string {
  return isHumanOnlyError(error) ? HUMAN_ONLY_MESSAGE : `${failed}：${musicPipelineErrorMessage(error)}`;
}

// ---------------------------------------------------------------------------
// Defensive normalization (Runtime responses are contract-validated; this is only a safety net)
// ---------------------------------------------------------------------------
import { PipelineJob, pipelineJobCounts } from "@acp/contract/pipeline/ci";
import { pipelineStageAwaitsUser } from "@acp/contract/pipeline";

type Dict = Record<string, unknown>;
const isDict = (value: unknown): value is Dict => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const str = (value: unknown): string | null => typeof value === "string" && value.trim() ? value : null;
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
/** Lyrics rule v3 structural repeats are a display note: malformed entries are dropped and an empty list is omitted. */
function lyricsReport(raw: Dict): PipelineLyricsReport {
  const { structural_repeats: repeats, ...rest } = raw;
  const kept = list(repeats).filter(isDict).map((repeat) => ({ line_ids: list(repeat.line_ids).filter((item): item is string => typeof item === "string" && item.length > 0),
    heard: typeof repeat.heard === "string" ? repeat.heard : "", syllables: typeof repeat.syllables === "number" && Number.isFinite(repeat.syllables) ? repeat.syllables : 0 })).filter((repeat) => repeat.line_ids.length > 0);
  return { ...(rest as unknown as PipelineLyricsReport), ...(kept.length ? { structural_repeats: kept } : {}) };
}

export function normalizeStageState(value: unknown): PipelineStageState {
  return (PIPELINE_STAGE_STATES as readonly string[]).includes(value as string) ? value as PipelineStageState : "pending";
}

function normalizeStage(value: unknown): PipelineStage | null {
  if (!isDict(value) || !str(value.id)) return null;
  const evidence = list(value.evidence).filter(isDict).filter((item) => str(item.material_id));
  const jobs = list(value.jobs).flatMap(job => { const parsed = PipelineJob.safeParse(job); return parsed.success ? [parsed.data] : []; });
  return {
    id: String(value.id) as PipelineStageId,
    label: str(value.label) ?? String(value.id),
    state: normalizeStageState(value.state),
    detail: typeof value.detail === "string" ? value.detail : "",
    updated_at: str(value.updated_at),
    // Who acts (你 / Agent / 系统), the last sign of progress and the stall mark; an older Runtime sends none of them.
    owner: oneOf(OWNERS, value.owner) ?? "system",
    last_progress_at: str(value.last_progress_at),
    stalled: value.stalled === true,
    jobs, counts: pipelineJobCounts(jobs),
    ...(evidence.length ? { evidence: evidence as unknown as NonNullable<PipelineStage["evidence"]> } : {}),
  };
}

export function normalizePipelineSong(value: unknown): PipelineSong | null {
  if (!isDict(value) || !str(value.song_id)) return null;
  const stages = list(value.stages).map(normalizeStage).filter((stage): stage is PipelineStage => stage !== null);
  return {
    song_id: String(value.song_id),
    project_id: String(value.project_id ?? ""),
    title: str(value.title) ?? "未命名歌曲",
    stages,
    needs_user: value.needs_user === true || stages.some(pipelineStageAwaitsUser),
    updated_at: str(value.updated_at) ?? "",
  };
}

export type PipelineDualConsensus = NonNullable<MusicPipelineModelListening["dual_consensus"]>;
export type PipelineDualItem = PipelineDualConsensus["final_issues"][number];
/** Dual-model listening (reviewer-primary + reviewer-secondary): a malformed block degrades to "not shown", never to a wrong agreement. */
function dualConsensus(value: unknown): PipelineDualConsensus | null {
  if (!isDict(value) || !isDict(value.counts)) return null;
  const count = (key: string) => typeof (value.counts as Record<string, unknown>)[key] === "number" ? Number((value.counts as Record<string, unknown>)[key]) : 0;
  const items = (raw: unknown) => list(raw).filter(isDict).filter((item) => str(item.key) && str(item.status)).map((item) => ({
    ...(item as unknown as PipelineDualItem), windows: list(item.windows).filter((w): w is [number, number] => Array.isArray(w) && w.length === 2 && w.every((x) => typeof x === "number" && Number.isFinite(x))),
  }));
  return { state: str(value.state) ?? "unknown", verdict: str(value.verdict), counts: { common: count("common"), consensus: count("consensus"), withdrawn: count("withdrawn"), disputed: count("disputed") },
    final_issues: items(value.final_issues), disputed: items(value.disputed), withdrawn: items(value.withdrawn) };
}

const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
/** Selection basis: malformed alternates are dropped; without a basis string the block is not shown. */
function selectionBlock(value: unknown): PipelineSelection | null {
  if (!isDict(value) || typeof value.basis !== "string") return null;
  return { ...(value as unknown as PipelineSelection), final: value.final === true, chosen_key: str(value.chosen_key), chosen_version_id: str(value.chosen_version_id),
    alternates: list(value.alternates).filter(isDict).filter((item) => str(item.key)).map((item) => ({
      key: String(item.key), master_version_id: str(item.master_version_id), state: str(item.state) ?? "unknown",
      notes: list(item.notes).filter((note): note is string => typeof note === "string") })) };
}
/** Cover candidates: only entries with a material identity; none left = no grid. */
function coverBlock(value: unknown): PipelineCoverCandidates | null {
  if (!isDict(value)) return null;
  const candidates = list(value.candidates).filter(isDict).filter((item) => str(item.material_id) && str(item.sha256) && str(item.candidate_id))
    .map((item) => ({ ...(item as unknown as PipelineCoverCandidate), prompt: typeof item.prompt === "string" ? item.prompt : "" }));
  return candidates.length ? { ...(value as unknown as PipelineCoverCandidates), candidates } : null;
}
/** The automatic timeline's open lines (display only): a line without its time window is dropped. */
function alignmentBlock(value: unknown): PipelineLyricsAlignmentReview | null {
  if (!isDict(value) || !str(value.evidence_sha256) || !isDict(value.master)) return null;
  const disputed = list(value.disputed).filter(isDict).filter((line) => str(line.line_id) && finite(line.start) && finite(line.end)).map((line) => ({
    ...(line as unknown as PipelineAlignmentLine), text: typeof line.text === "string" ? line.text : "", reason: typeof line.reason === "string" ? line.reason : "",
    heard: { gemini: isDict(line.heard) && typeof line.heard.gemini === "string" ? line.heard.gemini : "", qwen: isDict(line.heard) && typeof line.heard.qwen === "string" ? line.heard.qwen : "" },
  }));
  // The ASR draft (auto_aligned_unreviewed) is released as is; the lines the aligner is unsure about are listed so the user can listen from their start.
  const state = value.state === "verified" ? "verified" : value.state === "auto_aligned_unreviewed" ? "auto_aligned_unreviewed" : "needs_review";
  const low_confidence = state !== "auto_aligned_unreviewed" ? [] : list(value.low_confidence).filter(isDict).filter((line) => str(line.line_id) && finite(line.start) && finite(line.end)).map((line) => ({
    line_id: String(line.line_id), line_index: finite(line.line_index) ? Math.max(0, Math.floor(line.line_index)) : 0, text: typeof line.text === "string" ? line.text : "",
    start: Number(line.start), end: Number(line.end), confidence: unit(line.confidence) ?? 0,
  }));
  return { ...(value as unknown as PipelineLyricsAlignmentReview), state, disputed: state === "auto_aligned_unreviewed" ? [] : disputed, low_confidence,
    ...(unit(value.confidence_low_below) !== null ? { confidence_low_below: unit(value.confidence_low_below)! } : {}) };
}

export function normalizePipelineSongDetail(value: unknown): PipelineSongDetail {
  const song = normalizePipelineSong(value);
  if (!song || !isDict(value)) throw new MusicPipelineApiError("Runtime 返回的歌曲详情格式不正确", 0);
  const request = isDict(value.finalize_request) && isDict(value.finalize_request.acceptance) ? value.finalize_request as unknown as PipelineFinalizeRequest : null;
  const listening = isDict(value.model_listening) ? value.model_listening as unknown as PipelineModelListening : null;
  // select_request only makes sense together with a finalize_request (select serves finalize); a malformed one degrades to "no select".
  const selectRaw = isDict(value.select_request) && str(value.select_request.version_id) && typeof value.select_request.expected_revision === "number" ? value.select_request : null;
  const select = request && selectRaw ? { version_id: String(selectRaw.version_id), expected_revision: Number(selectRaw.expected_revision) } : null;
  const replacesRaw = isDict(value.finalize_replaces) ? value.finalize_replaces : {};
  const replaces: PipelineFinalizeReplaces | null = select ? {
    selected_version_id: str(replacesRaw.selected_version_id),
    selected_version: typeof replacesRaw.selected_version === "number" ? replacesRaw.selected_version : null,
    finalized_version_id: str(replacesRaw.finalized_version_id),
    finalized_version: typeof replacesRaw.finalized_version === "number" ? replacesRaw.finalized_version : null,
  } : null;
  return {
    ...song,
    versions: list(value.versions).filter(isDict).filter((v) => str(v.version_id)) as unknown as PipelineVersionSummary[],
    candidate: isDict(value.candidate) && str(value.candidate.material_id) && str(value.candidate.sha256) && str(value.candidate.version_id)
      ? value.candidate as unknown as PipelineCandidate : null,
    lyrics_report: isDict(value.lyrics_report) ? lyricsReport(value.lyrics_report) : null,
    lyrics_attention: list(value.lyrics_attention).filter(isDict).filter((line) => str(line.line_id)).map((line) => ({
      line_id: String(line.line_id), expected: typeof line.expected === "string" ? line.expected : "", heard: typeof line.heard === "string" ? line.heard : "",
      start: typeof line.start === "number" && Number.isFinite(line.start) ? line.start : null, end: typeof line.end === "number" && Number.isFinite(line.end) ? line.end : null,
      // Dual-model lyrics: whether both models agreed on the line (`agreed`) or not (`disputed` = 未达成共识), and what each heard.
      ...(line.consensus === "agreed" || line.consensus === "disputed" ? { consensus: line.consensus } : {}),
      ...(isDict(line.heard_by) ? { heard_by: { gemini: typeof line.heard_by.gemini === "string" ? line.heard_by.gemini : "", qwen: typeof line.heard_by.qwen === "string" ? line.heard_by.qwen : "" } } : {}),
    })),
    model_listening: listening && {
      ...listening,
      low_dimensions: list(listening.low_dimensions) as PipelineModelListening["low_dimensions"],
      attention: list(listening.attention) as PipelineModelListening["attention"],
      warnings: list(listening.warnings) as string[],
      blocking_gaps: list(listening.blocking_gaps) as string[],
      dual_consensus: dualConsensus(listening.dual_consensus),
    },
    acceptances: (list(value.acceptances).filter(isDict).filter((a) => str(a.acceptance_id)) as unknown as PipelineAcceptance[])
      .sort((a, b) => String(a.created_at).localeCompare(String(b.created_at))),
    latest_rejection: rejectionBlock(value.latest_rejection),
    finalization: isDict(value.finalization) ? value.finalization as unknown as PipelineFinalization : null,
    finalize_request: request,
    finalize_request_reason: request ? null : str(value.finalize_request_reason) ?? "Runtime 暂未给出定稿所需的材料",
    select_request: select,
    finalize_replaces: replaces,
    release: isDict(value.release) ? { ...(value.release as unknown as PipelineReleaseCheck), findings: list(value.release.findings) as PipelineReleaseCheck["findings"],
      release_slug: str(value.release.release_slug), manifest_sha256: SHA256.test(String(value.release.manifest_sha256 ?? "")) ? String(value.release.manifest_sha256) : null,
      version_id: str(value.release.version_id) } : null,
    selection: selectionBlock(value.selection),
    cover_candidates: coverBlock(value.cover_candidates),
    lyrics_alignment_review: alignmentBlock(value.lyrics_alignment_review),
    release_choice: isDict(value.release_choice) && str(value.release_choice.choice_id) ? value.release_choice as unknown as PipelineReleaseChoice : null,
    release_authorization: isDict(value.release_authorization) && str(value.release_authorization.authorization_id) && str(value.release_authorization.release_slug)
      ? value.release_authorization as unknown as PipelineReleaseAuthorization : null,
    release_authorize_request: authorizeRequest(value.release_authorize_request),
    mv: mvBlock(value.mv),
    platforms: platformList(value.platforms),
    release_card: releaseCardBlock(value.release_card),
    next_step: nextStepBlock(value.next_step),
    yue2_license: yue2Block(value.yue2_license),
  };
}

// ---------------------------------------------------------------------------
// Release side of the detail. Each block degrades to "not shown" (never to a wrong value) when the Runtime is older or sends something incomplete.
// ---------------------------------------------------------------------------
const OWNERS = ["user", "agent", "system"] as const;
const PLATFORM_STATES: readonly PipelinePlatformState[] = ["not_started", "prepared", "ready_for_user", "submission_unknown", "submitted", "under_review", "approved", "published", "rejected", "withdrawn", "not_listed", "readback_blocked"];
const strings = (value: unknown): string[] => list(value).filter((item): item is string => typeof item === "string" && item.length > 0);

function nextStepBlock(value: unknown): PipelineNextStep | null {
  const owner = isDict(value) ? oneOf(OWNERS, value.owner) : null;
  if (!isDict(value) || !owner || !str(value.action)) return null;
  return { owner, action: String(value.action), command: str(value.command), continue_line: owner === "user" ? null : str(value.continue_line), stalled: value.stalled === true, since: str(value.since) };
}

function platformList(value: unknown): PipelinePlatformStatus[] {
  return list(value).filter(isDict).filter((item) => str(item.platform) && str(item.name)).map((item) => {
    const state = oneOf(PLATFORM_STATES, item.state) ?? "not_started";
    const action = isDict(item.user_action) && str(item.user_action.button) && str(item.user_action.where) ? { button: String(item.user_action.button), where: String(item.user_action.where) } : null;
    const needsUser = state === "ready_for_user";
    return {
      platform: String(item.platform), name: String(item.name), state, label: str(item.label) ?? state, updated_at: str(item.updated_at),
      needs_user: needsUser, user_action: needsUser ? action : null, note: str(item.note), platform_work_id: str(item.platform_work_id), source_url: str(item.source_url),
    };
  });
}

function releaseCardBlock(value: unknown): PipelineReleaseCard | null {
  if (!isDict(value) || !str(value.release_slug) || !SHA256.test(String(value.manifest_sha256 ?? ""))) return null;
  const cover = isDict(value.cover) ? value.cover : {}, pronunciation = isDict(value.pronunciation) ? value.pronunciation : {};
  const preflight = isDict(value.preflight) ? value.preflight : {}, profile = isDict(value.profile) ? value.profile : {};
  return {
    release_slug: String(value.release_slug), manifest_sha256: String(value.manifest_sha256), manifest_matches: value.manifest_matches === true, blocker: str(value.blocker),
    title: str(value.title), artist: str(value.artist),
    cover: { sha256: SHA256.test(String(cover.sha256 ?? "")) ? String(cover.sha256) : null, material_id: str(cover.material_id), image_url: str(cover.image_url) },
    platforms_to_submit: strings(value.platforms_to_submit),
    terms: list(value.terms).filter(isDict).filter((term) => str(term.platform)).map((term) => ({
      platform: String(term.platform), name: str(term.name) ?? String(term.platform), mode: str(term.mode), mode_label: str(term.mode_label), term: str(term.term),
      territories: strings(term.territories), rights: strings(term.rights), delivery_platforms: strings(term.delivery_platforms),
    })),
    pronunciation: { match_rate: unit(pronunciation.match_rate), min: unit(pronunciation.min) ?? LYRICS_PRONUNCIATION_MIN_MATCH, source: oneOf(["local_check", "lyrics_report"] as const, pronunciation.source) },
    preflight: {
      release_ready: typeof preflight.release_ready === "boolean" ? preflight.release_ready : null, checked_at: str(preflight.checked_at),
      finding_count: finite(preflight.finding_count) && preflight.finding_count >= 0 ? Math.floor(preflight.finding_count) : 0,
      platforms: list(preflight.platforms).filter(isDict).filter((item) => str(item.platform)).map((item) => ({
        platform: String(item.platform), name: str(item.name) ?? String(item.platform), state: oneOf(["ready", "missing", "in_progress", "unknown"] as const, item.state) ?? "unknown",
        missing: strings(item.missing), in_progress: strings(item.in_progress),
      })),
    },
    profile: { artist_name: str(profile.artist_name), lyricist_real_name: str(profile.lyricist_real_name), composer_real_name: str(profile.composer_real_name),
      territories: strings(profile.territories), rights: strings(profile.rights) },
  };
}

function yue2Block(value: unknown): PipelineYue2License | null {
  const state = isDict(value) ? oneOf(["not_applicable", "missing", "pending_confirmation", "confirmed"] as const, value.state) : null;
  if (!isDict(value) || !state) return null;
  return {
    applies: value.applies === true, state, license_id: str(value.license_id), version: str(value.version), url: str(value.url),
    text_sha256: SHA256.test(String(value.text_sha256 ?? "")) ? String(value.text_sha256) : null, text_chars: nonNegative(value.text_chars),
    submitted_at: str(value.submitted_at), confirmed_at: str(value.confirmed_at), message: str(value.message),
  };
}

/** The license read (GET /music/licenses/yue2): a license without its text or identity is not offered for confirmation. */
export function normalizeYue2LicenseCurrent(value: unknown): PipelineYue2LicenseCurrent | null {
  const state = isDict(value) ? oneOf(["missing", "pending_confirmation", "confirmed"] as const, value.state) : null;
  if (!isDict(value) || !state) return null;
  const license = isDict(value.license) && str(value.license.license_id) && str(value.license.text) && str(value.license.url) && str(value.license.version) && SHA256.test(String(value.license.text_sha256 ?? ""))
    ? value.license as unknown as NonNullable<PipelineYue2LicenseCurrent["license"]> : null;
  return { state: license ? state : "missing", license, history: list(value.history) as PipelineYue2LicenseCurrent["history"], message: str(value.message) };
}

// ---------------------------------------------------------------------------
// Song production view (GET /songs/:id/production). The Runtime validates it against the contract; this keeps a malformed part from crashing the page.
// ---------------------------------------------------------------------------
const PRODUCTION_STATES: readonly PipelineProduction["state"][] = ["needs_freeze", "ready_to_render", "rendering", "checking", "needs_rework", "post_production", "awaiting_user", "finalized", "failed"];
const REJECT_REASON_IDS: readonly PipelineRejectReason[] = ["feel", "rhythm", "melody", "pronunciation", "other"];
const unit = (value: unknown): number | null => finite(value) && value >= 0 && value <= 1 ? value : null;
const nonNegative = (value: unknown): number | null => finite(value) && value >= 0 ? value : null;
const oneOf = <T extends string>(allowed: readonly T[], value: unknown): T | null => typeof value === "string" && (allowed as readonly string[]).includes(value) ? value as T : null;

function productionCheck(value: unknown): PipelineProductionCheck | null {
  const state = isDict(value) ? oneOf(["running", "done", "failed"] as const, value.state) : null;
  if (!isDict(value) || !state) return null;
  return {
    ...(value as unknown as PipelineProductionCheck), state,
    engine: str(value.engine), audio: oneOf(["vocals", "mix"] as const, value.audio),
    match_rate: unit(value.match_rate), verdict: oneOf(["pass", "failed", "inconclusive"] as const, value.verdict),
    weak_lines: list(value.weak_lines).filter(isDict).filter((line) => typeof line.text === "string").map((line) => ({
      line_id: str(line.line_id), text: String(line.text), heard: typeof line.heard === "string" ? line.heard : null, match_rate: unit(line.match_rate),
    })),
    error: isDict(value.error) ? { code: String(value.error.code ?? ""), message: String(value.error.message ?? ""), fix: String(value.error.fix ?? "") } : null,
  };
}

function productionVersion(value: unknown): PipelineProductionVersion | null {
  if (!isDict(value) || !str(value.version_id) || !finite(value.round) || value.round < 1) return null;
  return {
    ...(value as unknown as PipelineProductionVersion), round: Math.floor(value.round),
    seed: finite(value.seed) ? value.seed : null, region: oneOf(["cn", "international"] as const, value.region), site_reason: str(value.site_reason),
    coins: nonNegative(value.coins), check: productionCheck(value.check), master_version_id: str(value.master_version_id),
    mp3: isDict(value.mp3) ? value.mp3 as unknown as PipelineProductionVersion["mp3"] : null,
  };
}

/** Null for anything that is not a complete `acp-song-production-v1` view (the page then shows no production block rather than a wrong one). */
export function normalizeProduction(value: unknown): PipelineProduction | null {
  if (!isDict(value) || value.schema !== "acp-song-production-v1" || !str(value.song_id)) return null;
  const state = oneOf(PRODUCTION_STATES, value.state), next = isDict(value.next) ? value.next : null, owner = next ? oneOf(["agent", "user", "system"] as const, next.owner) : null;
  if (!state || !next || !owner) return null;
  const opened = isDict(value.round_opened) ? value.round_opened : null, handover = isDict(value.handover) ? value.handover : null;
  const handoverKind = handover ? oneOf(["pass", "best_of"] as const, handover.kind) : null;
  return {
    ...(value as unknown as PipelineProduction),
    song_id: String(value.song_id), project_id: String(value.project_id ?? ""), title: typeof value.title === "string" ? value.title : "",
    round: finite(value.round) && value.round >= 0 ? Math.floor(value.round) : 0,
    round_opened: opened && oneOf(["initial", "user_reject", "user_request"] as const, opened.by) ? {
      by: oneOf(["initial", "user_reject", "user_request"] as const, opened.by)!, at: str(opened.at),
      reasons: list(opened.reasons).filter((reason): reason is PipelineRejectReason => oneOf(REJECT_REASON_IDS, reason) !== null), note: str(opened.note),
    } : null,
    render_cap: 3,
    renders_in_round: nonNegative(value.renders_in_round) ?? 0, renders_in_flight: nonNegative(value.renders_in_flight) ?? 0,
    coins_in_round: nonNegative(value.coins_in_round), coins_total: nonNegative(value.coins_total),
    estimate: isDict(value.estimate) ? { per_render_coins: nonNegative(value.estimate.per_render_coins), basis: str(value.estimate.basis) ?? "" } : null,
    versions: list(value.versions).map(productionVersion).filter((version): version is PipelineProductionVersion => version !== null),
    handover: handover && str(handover.version_id) && handoverKind ? { version_id: String(handover.version_id), kind: handoverKind, match_rate: unit(handover.match_rate), reason: typeof handover.reason === "string" ? handover.reason : "" } : null,
    finalized_version_id: str(value.finalized_version_id), state,
    next: { owner, action: typeof next.action === "string" ? next.action : "", command: str(next.command) },
  };
}

/** The user's latest 不认可 of the song (reasons + sentence); an older Runtime sends none. */
function rejectionBlock(value: unknown): PipelineSongDetail["latest_rejection"] {
  if (!isDict(value) || !str(value.acceptance_id) || !str(value.version_id) || !str(value.at)) return null;
  return {
    acceptance_id: String(value.acceptance_id), version_id: String(value.version_id), at: String(value.at), note: str(value.note),
    reasons: list(value.reasons).filter((reason): reason is PipelineRejectReason => oneOf(REJECT_REASON_IDS, reason) !== null),
  };
}

const reviewBlock = (value: unknown): PipelineMV["qc_summary"] => ({
  verdict: isDict(value) ? str(value.verdict) ?? "unknown" : "unknown",
  notes: isDict(value) ? list(value.notes).filter((note): note is string => typeof note === "string" && note.length > 0) : [],
});
/** The MV block: only a complete proposal (video identity, digest, aspect) is shown; a malformed block degrades to "no MV", never to a wrong button. */
function mvBlock(value: unknown): PipelineMV | null {
  if (!isDict(value) || !str(value.mv_material_id) || !SHA256.test(String(value.mv_sha256 ?? "")) || !SHA256.test(String(value.proposal_digest ?? ""))) return null;
  if (value.aspect !== "9:16" && value.aspect !== "16:9") return null;
  const request = isDict(value.confirm_request) && str(value.confirm_request.version_id) && str(value.confirm_request.mv_material_id)
    && SHA256.test(String(value.confirm_request.mv_sha256 ?? "")) && SHA256.test(String(value.confirm_request.proposal_digest ?? ""))
    ? { version_id: String(value.confirm_request.version_id), mv_material_id: String(value.confirm_request.mv_material_id),
      mv_sha256: String(value.confirm_request.mv_sha256), proposal_digest: String(value.confirm_request.proposal_digest) } : null;
  const records = list(value.confirmations).filter(isDict).filter((item) => str(item.confirmation_id)) as unknown as PipelineMVConfirmation[];
  return {
    ...(value as unknown as PipelineMV),
    cover_material_id: str(value.cover_material_id), cover_sha256: SHA256.test(String(value.cover_sha256 ?? "")) ? String(value.cover_sha256) : null,
    window: isDict(value.window) && finite(value.window.start_sec) && finite(value.window.end_sec) ? { start_sec: value.window.start_sec, end_sec: value.window.end_sec } : null,
    qc_summary: reviewBlock(value.qc_summary), review_summary: reviewBlock(value.review_summary), best_of: value.best_of === true,
    latest: isDict(value.latest) && str(value.latest.confirmation_id) ? value.latest as unknown as PipelineMVConfirmation : null,
    confirmations: records,
    confirm_request: request,
    confirm_blocker: request ? null : str(value.confirm_blocker) ?? "Runtime 暂未给出确认 MV 所需的材料",
  };
}

const SHA256 = /^[0-9a-f]{64}$/;
/** The ready-made 「授权发行」 body: only a complete one (version, slug, manifest SHA) offers the button. */
function authorizeRequest(value: unknown): PipelineReleaseAuthorizeRequest | null {
  if (!isDict(value) || !str(value.version_id) || !str(value.release_slug) || !SHA256.test(String(value.manifest_sha256 ?? ""))) return null;
  return { version_id: String(value.version_id), release_slug: String(value.release_slug), manifest_sha256: String(value.manifest_sha256) };
}

export function normalizePaidConfirmation(value: unknown): PaidConfirmation | null {
  if (!isDict(value) || !str(value.confirmation_id)) return null;
  const estimate = isDict(value.estimate) ? value.estimate : {};
  const coins = (v: unknown): number | null => typeof v === "number" && Number.isFinite(v) ? v : null;
  return {
    confirmation_id: String(value.confirmation_id),
    project_id: String(value.project_id ?? ""),
    batch_id: String(value.batch_id ?? ""),
    items: list(value.items).filter(isDict).map((item) => ({
      ...(item as unknown as PaidConfirmationItem),
      title: str(item.title) ?? str(item.item_key) ?? "未命名歌曲",
    })),
    estimate: { per_item_coins: coins(estimate.per_item_coins), total_coins: coins(estimate.total_coins), basis: str(estimate.basis) ?? "" },
    request_digest: String(value.request_digest ?? ""),
    state: (str(value.state) ?? "pending") as PaidConfirmationState,
    created_at: String(value.created_at ?? ""),
    decided_at: str(value.decided_at),
    consumed_at: str(value.consumed_at),
    withdrawn_at: str(value.withdrawn_at),
    withdraw_reason: str(value.withdraw_reason),
    decided_by: isDict(value.decided_by) ? value.decided_by as unknown as PaidConfirmation["decided_by"] : null,
  };
}

function unwrapList(value: unknown, key: string): unknown[] {
  if (Array.isArray(value)) return value;
  return isDict(value) ? list(value[key]) : [];
}

export class MusicPipelineClient {
  private readonly base: string;
  constructor(base = "/api", private readonly transport: typeof fetch = (...args) => fetch(...args)) {
    this.base = base.replace(/\/$/, "");
  }

  private async request(path: string, body?: unknown, headers?: HeadersInit): Promise<unknown> {
    let response: Response;
    try {
      response = await this.transport(`${this.base}${path}`, body === undefined ? { method: "GET", ...(headers ? { headers } : {}) } : {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      });
    } catch {
      throw new MusicPipelineApiError("无法连接 Runtime，请确认本机服务已启动后再试", 0);
    }
    const text = await response.text();
    let value: unknown = null;
    if (text) {
      try { value = JSON.parse(text); } catch { value = text; }
    }
    if (!response.ok) throw envelopeError(response.status, value);
    return value;
  }

  async listSongs(projectId?: string): Promise<PipelineSong[]> {
    const query = projectId ? `?project_id=${encodeURIComponent(projectId)}` : "";
    return unwrapList(await this.request(`/music/pipeline/songs${query}`), "songs")
      .map(normalizePipelineSong).filter((song): song is PipelineSong => song !== null);
  }

  async getSong(songId: string): Promise<PipelineSongDetail> {
    return normalizePipelineSongDetail(await this.request(`/music/pipeline/songs/${encodeURIComponent(songId)}`, undefined, { 'x-acp-lyrics-timeline': 'v1' }));
  }

  /**
   * Read-only: the song's production view (round, renders used, pronunciation checks, handover, who acts next). Null when the Runtime has no such
   * route yet (404) or answers something that is not a production view; any other failure throws.
   */
  async getProduction(songId: string): Promise<PipelineProduction | null> {
    try {
      return normalizeProduction(await this.request(`/songs/${encodeURIComponent(songId)}/production`));
    } catch (error) {
      if (error instanceof MusicPipelineApiError && error.status === 404) return null;
      throw error;
    }
  }

  /** Read-only: the newest YuE2 license the agent submitted (text, url, version) and whether the user confirmed it. Null when the Runtime has no such route (404). */
  async getYue2License(): Promise<PipelineYue2LicenseCurrent | null> {
    try {
      return normalizeYue2LicenseCurrent(await this.request("/music/licenses/yue2"));
    } catch (error) {
      if (error instanceof MusicPipelineApiError && error.status === 404) return null;
      throw error;
    }
  }

  /** User button only: 确认 the YuE2 license exactly as the page showed it (the body carries the text sha256 the page displayed, so a license replaced meanwhile is refused). */
  async confirmYue2License(licenseId: string, textSha256: string): Promise<unknown> {
    return this.request(`/music/licenses/yue2/${encodeURIComponent(licenseId)}/confirm`, { text_sha256: textSha256 });
  }

  /** Read-only: every decision on the song's MVs, oldest first. */
  async listMVConfirmations(songId: string): Promise<PipelineMVConfirmation[]> {
    return unwrapList(await this.request(`/songs/${encodeURIComponent(songId)}/mv-confirmations`), "confirmations")
      .filter(isDict).filter((item) => str(item.confirmation_id)) as unknown as PipelineMVConfirmation[];
  }

  async listPaidConfirmations(state: PaidConfirmationState = "pending"): Promise<PaidConfirmation[]> {
    return unwrapList(await this.request(`/music/paid-confirmations?state=${encodeURIComponent(state)}`), "confirmations")
      .map(normalizePaidConfirmation).filter((item): item is PaidConfirmation => item !== null);
  }

  /** User button only: 确认提交 / 暂不提交. */
  async decidePaidConfirmation(confirmationId: string, decision: PaidConfirmationDecision): Promise<unknown> {
    return this.request(`/music/paid-confirmations/${encodeURIComponent(confirmationId)}/decision`, { decision });
  }

  /** User button only: 确认定稿 (approve) / 不认可 (reject). */
  async createHumanAcceptance(songId: string, versionId: string, body: CreateAcceptanceBody): Promise<PipelineAcceptance> {
    const value = await this.request(`/songs/${encodeURIComponent(songId)}/versions/${encodeURIComponent(versionId)}/human-acceptances`, body);
    if (!isDict(value) || !str(value.acceptance_id)) throw new MusicPipelineApiError("Runtime 没有返回确认编号", 0);
    return value as unknown as PipelineAcceptance;
  }

  async listHumanAcceptances(songId: string, versionId: string): Promise<PipelineAcceptance[]> {
    const value = await this.request(`/songs/${encodeURIComponent(songId)}/versions/${encodeURIComponent(versionId)}/human-acceptances`);
    if (!isDict(value) || !Array.isArray(value.acceptances)) throw new MusicPipelineApiError("Runtime 没有返回确认记录，刷新后再试", 0);
    return value.acceptances as PipelineAcceptance[];
  }

  /** Explicit selection remains available to older callers; 确认定稿 uses atomic selection in /finalize instead. */
  async select(songId: string, body: PipelineSelectRequest): Promise<unknown> {
    return this.request(`/songs/${encodeURIComponent(songId)}/select`, body);
  }

  /** User button only: 定稿 (after an approve acceptance). */
  async finalize(songId: string, body: PipelineFinalizeRequest): Promise<unknown> {
    return this.request(`/songs/${encodeURIComponent(songId)}/finalize`, body);
  }

  /** User button only: the cover picked on the card, saved by the 确认定稿 click before its approval. Never finalizes. */
  async createReleaseChoice(songId: string, versionId: string, body: CreateReleaseChoiceBody): Promise<PipelineReleaseChoice> {
    const value = await this.request(`/songs/${encodeURIComponent(songId)}/versions/${encodeURIComponent(versionId)}/release-choices`, body);
    if (!isDict(value) || !str(value.choice_id)) throw new MusicPipelineApiError("Runtime 没有返回发行选择编号", 0);
    return value as unknown as PipelineReleaseChoice;
  }

  /**
   * User button only: 确认 MV (approve) / 不认可 (reject, note required). The body is exactly decision + the MV bytes + the proposal digest (+ note): it is
   * rebuilt from those fields here, so no actor (or any other key) can travel with it; the Runtime writes the actor itself.
   */
  async createMVConfirmation(songId: string, versionId: string, body: CreateMVConfirmationBody): Promise<PipelineMVConfirmation> {
    const note = body.note?.trim();
    const value = await this.request(`/songs/${encodeURIComponent(songId)}/versions/${encodeURIComponent(versionId)}/mv-confirmations`, {
      decision: body.decision, mv_material_id: body.mv_material_id, mv_sha256: body.mv_sha256, proposal_digest: body.proposal_digest, ...(note ? { note } : {}),
    });
    if (!isDict(value) || !str(value.confirmation_id)) throw new MusicPipelineApiError("Runtime 没有返回 MV 确认编号", 0);
    return value as unknown as PipelineMVConfirmation;
  }

  /** User button only: 授权发行 of the release package the precheck passed (the Runtime writes the actor; the body is only the package identity). */
  async createReleaseAuthorization(songId: string, versionId: string, body: CreateReleaseAuthorizationBody): Promise<PipelineReleaseAuthorization> {
    const value = await this.request(`/songs/${encodeURIComponent(songId)}/versions/${encodeURIComponent(versionId)}/release-authorizations`, body);
    if (!isDict(value) || !str(value.authorization_id)) throw new MusicPipelineApiError("Runtime 没有返回授权编号", 0);
    return value as unknown as PipelineReleaseAuthorization;
  }

  /** User button only: register an external platform action and recompute the pipeline. */
  async confirmPlatform(songId: string, body: ConfirmPlatformBody): Promise<PipelineSongDetail> {
    return normalizePipelineSongDetail(await this.request(`/songs/${encodeURIComponent(songId)}/platform-confirmations`, body));
  }
}
