/**
 * User-initiated write flows for the song pipeline page. Each function runs
 * only from a button the user clicks; nothing here is called automatically.
 */
import {
  musicPipelineErrorMessage,
  type CreateAcceptanceBody,
  type CreateMVConfirmationBody,
  type CreateReleaseAuthorizationBody,
  type CreateReleaseChoiceBody,
  type PaidConfirmationDecision,
  type PipelineAcceptance,
  type PipelineAcceptanceDecision,
  type PipelineFinalizeRequest,
  type PipelineHeard,
  type PipelineMV,
  type PipelineMVConfirmation,
  type PipelineRejectReason,
  type PipelineReleaseAuthorization,
  type PipelineReleaseChoice,
  type PipelineSelectRequest,
  type PipelineSongDetail,
} from "./music-pipeline-client.ts";
import { REJECT_REASONS, rejectReasonsError } from "./production-model.ts";

export interface PipelineWriteClient {
  createHumanAcceptance(songId: string, versionId: string, body: CreateAcceptanceBody): Promise<PipelineAcceptance>;
  listHumanAcceptances(songId: string, versionId: string): Promise<PipelineAcceptance[]>;
  select(songId: string, body: PipelineSelectRequest): Promise<unknown>;
  finalize(songId: string, body: PipelineFinalizeRequest): Promise<unknown>;
  decidePaidConfirmation(confirmationId: string, decision: PaidConfirmationDecision): Promise<unknown>;
  /** The cover picked on the card, saved by 确认定稿 before its approval. */
  createReleaseChoice(songId: string, versionId: string, body: CreateReleaseChoiceBody): Promise<PipelineReleaseChoice>;
}

/** Soft confirm. `labels` lets a prompt name its own buttons; omitted = the listening-coverage wording. */
export type ConfirmFn = (message: string, labels?: { cancel: string; ok: string }) => Promise<boolean> | boolean;

/** Lyrics rule v2/v3: the lines (with timecodes) the user must judge by listening; empty unless the bound lyrics report is `needs_human`. */
export function lyricsAttentionLines(detail: PipelineSongDetail): PipelineSongDetail["lyrics_attention"] {
  return detail.lyrics_report?.verdict === "needs_human" && detail.lyrics_report.bound_to_candidate ? detail.lyrics_attention : [];
}

/** Text of the 确认定稿 button's confirm/hint when lyric lines need the user's judgement; null when there are none. */
export function lyricsApprovalNotice(detail: PipelineSongDetail): string | null {
  const lines = lyricsAttentionLines(detail);
  return lines.length ? `确认定稿即表示你已亲自听过这 ${lines.length} 行歌词，并接受它们按你听到的内容通过歌词核验` : null;
}

function versionNumber(detail: PipelineSongDetail, versionId: string): number | null {
  return detail.versions.find((version) => version.version_id === versionId)?.version ?? null;
}

const vLabel = (value: number | null) => value === null ? "此版本" : `v${value}`;

/** The previous finalization that a successful 确认定稿 replaces; null when the click replaces nothing. */
export function replacedFinalization(detail: PipelineSongDetail): { version_id: string; version: number | null } | null {
  const replaces = detail.finalize_replaces, candidate = detail.candidate;
  if (!detail.select_request || !replaces?.finalized_version_id || !candidate || replaces.finalized_version_id === candidate.version_id) return null;
  return { version_id: replaces.finalized_version_id, version: replaces.finalized_version };
}

export function replaceFinalizationMessage(candidateVersion: number | null, replacedVersion: number | null): string {
  return `确认定稿后将改为定稿 ${vLabel(candidateVersion)}，并替换当前定稿 ${vLabel(replacedVersion)}（已发行记录不受影响）。确定吗？`;
}

/** Text shown next to the 确认定稿 button when the click will first select the candidate version; null when it only finalizes. */
export function selectNotice(detail: PipelineSongDetail): { text: string; replaces: boolean } | null {
  const candidate = detail.candidate, replaces = detail.finalize_replaces;
  if (!detail.select_request || !replaces || !candidate) return null;
  const next = vLabel(versionNumber(detail, candidate.version_id));
  const replaced = replacedFinalization(detail);
  if (replaced) return { text: `确认定稿后将改为定稿 ${next}，并替换当前定稿 ${vLabel(replaced.version)}（已发行记录不受影响）`, replaces: true };
  const selected = replaces.selected_version_id && replaces.selected_version_id !== candidate.version_id ? `（当前选定 ${vLabel(replaces.selected_version)}）` : "";
  return { text: `确认定稿后将选定并定稿 ${next}${selected}`, replaces: false };
}

/** The request body of one decision. A reject carries its reasons (canonical order, no duplicates; at least one is checked by the caller); an approve never does. */
export function acceptanceBody(detail: PipelineSongDetail, decision: PipelineAcceptanceDecision, heard: PipelineHeard, notes?: string, reasons?: readonly PipelineRejectReason[]): CreateAcceptanceBody {
  const candidate = detail.candidate;
  if (!candidate) throw new Error("当前没有可试听的候选音频");
  const trimmed = notes?.trim();
  const ordered = decision === "reject" ? REJECT_REASONS.map((item) => item.id).filter((id) => reasons?.includes(id)) : [];
  return {
    candidate: { material_id: candidate.material_id, sha256: candidate.sha256 },
    audio_role: candidate.audio_role,
    decision,
    ...(trimmed ? { notes: trimmed } : {}),
    ...(ordered.length ? { reasons: ordered } : {}),
    heard,
  };
}

/** `finalize_request` with the verified latest approval ID filled in; the input is not mutated. */
export function finalizeBody(request: PipelineFinalizeRequest, acceptanceId: string): PipelineFinalizeRequest {
  return { ...request, acceptance: { ...request.acceptance, human_acceptance_id: acceptanceId } };
}

// ---------------------------------------------------------------------------
// The cover of this listening session: picked on the card, saved by the 确认定稿 click (no separate save button any more).
// ---------------------------------------------------------------------------

/** The saved choice of exactly these candidate bytes (null for another candidate). */
function savedChoiceOfCandidate(detail: PipelineSongDetail): PipelineReleaseChoice | null {
  const saved = detail.release_choice, candidate = detail.candidate;
  return saved && candidate && saved.song_id === detail.song_id && saved.version_id === candidate.version_id && saved.audio_role === candidate.audio_role
    && saved.candidate.material_id === candidate.material_id && saved.candidate.sha256 === candidate.sha256 ? saved : null;
}

/** The cover the card starts from: the saved choice's cover for these exact bytes, while it is still one of the current candidates. */
export function initialCoverChoice(detail: PipelineSongDetail): string | null {
  const cover = savedChoiceOfCandidate(detail)?.cover;
  return cover && detail.cover_candidates?.candidates.some((item) => item.material_id === cover.material_id && item.sha256 === cover.sha256) ? cover.candidate_id : null;
}

/** True when 确认定稿 needs a cover first: the song has cover candidates to choose from. */
export function coverRequired(detail: PipelineSongDetail): boolean {
  return Boolean(detail.candidate) && Boolean(detail.cover_candidates?.candidates.length);
}

/**
 * The material the record sleeve shows. `pickedCandidateId` is a cover CANDIDATE id ("a", "b", ...), never a material id: it is resolved through
 * the song's current cover candidates. A pick that no longer resolves falls back to the cover of the release card (already a real material id),
 * and when neither resolves the sleeve has no cover (null), so the page draws the neutral record label instead of requesting an image that cannot exist.
 */
export function sleeveCoverMaterialId(detail: PipelineSongDetail | null | undefined, pickedCandidateId: string | null): string | null {
  if (!detail) return null;
  const picked = pickedCandidateId ? detail.cover_candidates?.candidates.find((item) => item.candidate_id === pickedCandidateId)?.material_id : null;
  return picked || detail.release_card?.cover.material_id || null;
}

/**
 * The cover-only release-choice body 确认定稿 posts, or null when nothing needs saving (no cover candidates, or the saved choice of these
 * bytes already has exactly this cover). Throws in Chinese when a cover is needed and missing, or the pick is no longer a candidate.
 * Timeline decisions are never sent: the timeline is the automatic alignment (user 2026-10-19).
 */
export function coverChoiceBody(detail: PipelineSongDetail, coverId: string | null): CreateReleaseChoiceBody | null {
  const candidate = detail.candidate;
  if (!candidate) throw new Error("当前没有可试听的候选音频");
  if (!coverRequired(detail)) {
    if (coverId) throw new Error("这首歌已没有封面候选，请刷新后再试");
    return null;
  }
  if (!coverId) throw new Error("请先在上方选一张封面，再确认定稿");
  const cover = detail.cover_candidates!.candidates.find((item) => item.candidate_id === coverId);
  if (!cover) throw new Error("所选封面已不在当前封面候选中，请刷新后重选");
  const saved = savedChoiceOfCandidate(detail)?.cover;
  if (saved && saved.material_id === cover.material_id && saved.sha256 === cover.sha256) return null;
  return { candidate: { material_id: candidate.material_id, sha256: candidate.sha256 }, cover: { material_id: cover.material_id, sha256: cover.sha256 } };
}

export type FinalizeOutcome =
  | { status: "cancelled" }
  | { status: "approved_only"; acceptance: PipelineAcceptance; reason: string; cover: PipelineReleaseChoice | null }
  | { status: "finalized"; acceptance: PipelineAcceptance; song: unknown; cover: PipelineReleaseChoice | null }
  | { status: "finalize_failed"; acceptance: PipelineAcceptance; error: string; cover: PipelineReleaseChoice | null };

/**
 * 确认定稿 (one button, user 2026-10-19). Before anything is written: the cover is validated, then confirmation when replacing another version's finalization or accepting flagged lyric lines
 * (lyrics rule v2/v3 `needs_human`) as heard. Cancelling any of them writes nothing. Then, in order: (a) POST the cover choice (cover only,
 * skipped when already saved); (b) read back the latest acceptance, reusing an approve of these exact bytes on a retry, else record this click;
 * (c) POST /finalize with the acceptance ID and atomic selection. No separate select clears an older finalization before validation succeeds.
 * Without a `finalize_request` only the approval is recorded; a failure leaves that approval available for a retry.
 */
export async function confirmFinalize(
  client: PipelineWriteClient,
  detail: PipelineSongDetail,
  heard: PipelineHeard,
  options: { confirm: ConfirmFn; cover?: string | null; notes?: string },
): Promise<FinalizeOutcome> {
  const body = acceptanceBody(detail, "approve", heard, options.notes);
  const coverBody = coverChoiceBody(detail, options.cover ?? null);
  const replaced = replacedFinalization(detail);
  if (replaced && !(await options.confirm(
    replaceFinalizationMessage(versionNumber(detail, detail.candidate!.version_id), replaced.version), { cancel: "取消", ok: "确定" },
  ))) {
    return { status: "cancelled" };
  }
  const lyricsNotice = lyricsApprovalNotice(detail);
  if (lyricsNotice && !(await options.confirm(`${lyricsNotice}。确定定稿吗？`, { cancel: "再听一遍", ok: "我已听过，确认定稿" }))) {
    return { status: "cancelled" };
  }
  let cover: PipelineReleaseChoice | null = null;
  if (coverBody) {
    try {
      cover = await client.createReleaseChoice(detail.song_id, detail.candidate!.version_id, coverBody);
    } catch (error) {
      throw new Error(`封面选择没有保存成功（未记录认可，也未定稿）：${musicPipelineErrorMessage(error)}`);
    }
  }
  const candidate = detail.candidate!;
  const latest = (await client.listHumanAcceptances(detail.song_id, candidate.version_id))
    .filter(item => item.song_id === detail.song_id && item.version_id === candidate.version_id
      && item.candidate?.material_id === candidate.material_id && item.candidate.sha256 === candidate.sha256).at(-1);
  const acceptance = latest?.decision === "approve" && latest.audio_role === candidate.audio_role
    ? latest : await client.createHumanAcceptance(detail.song_id, candidate.version_id, body);
  const request = detail.finalize_request;
  if (!request) {
    return { status: "approved_only", acceptance, reason: detail.finalize_request_reason ?? "流水线尚未给出定稿所需的材料", cover };
  }
  try {
    const song = await client.finalize(detail.song_id, {
      ...finalizeBody(request, acceptance.acceptance_id),
      ...(detail.select_request ? { expected_revision: detail.select_request.expected_revision, select_if_needed: true } : {}),
    });
    return { status: "finalized", acceptance, song, cover };
  } catch (error) {
    return { status: "finalize_failed", acceptance, error: musicPipelineErrorMessage(error), cover };
  }
}

/**
 * 不认可 (spec 1.9): record a reject with at least one reason (感觉 / 节奏 / 旋律 / 歌词发音 / 其他) and an optional sentence; the Runtime opens the next
 * round from it. Without a reason nothing is sent. Saves no cover, never finalizes.
 */
export async function rejectCandidate(
  client: Pick<PipelineWriteClient, "createHumanAcceptance">,
  detail: PipelineSongDetail,
  heard: PipelineHeard,
  reasons: readonly PipelineRejectReason[],
  notes?: string,
): Promise<PipelineAcceptance> {
  const missing = rejectReasonsError(reasons);
  if (missing) throw new Error(missing);
  const body = acceptanceBody(detail, "reject", heard, notes, reasons);
  return client.createHumanAcceptance(detail.song_id, detail.candidate!.version_id, body);
}

/** 确认提交 / 暂不提交 on a paid render confirmation. */
export function decidePaidConfirmation(client: Pick<PipelineWriteClient, "decidePaidConfirmation">, confirmationId: string, decision: PaidConfirmationDecision): Promise<unknown> {
  return client.decidePaidConfirmation(confirmationId, decision);
}

export function finalizeOutcomeMessage(outcome: FinalizeOutcome): { text: string; tone: "ok" | "warn" | "danger" } | null {
  const cover = outcome.status !== "cancelled" && outcome.cover?.cover ? `（已保存封面 ${outcome.cover.cover.candidate_id.toUpperCase()}）` : "";
  switch (outcome.status) {
    case "finalized": return { text: `已定稿${cover}`, tone: "ok" };
    case "approved_only": return { text: `已记录你的认可${cover}，暂不能定稿：${outcome.reason}`, tone: "warn" };
    case "finalize_failed": return { text: `已认可，待定稿${cover}：${outcome.error}；刷新后重试会复用本次认可，原定稿不会提前清空`, tone: "danger" };
    default: return null;
  }
}

// ---------------------------------------------------------------------------
// Display of the listening session: the automatic timeline's open lines and the saved choice (historical choices may carry timeline decisions).
// ---------------------------------------------------------------------------

/** The lines the two models left open on the candidate's timeline (display only: they are released as the automatic alignment, no ruling). */
export function alignmentLines(detail: PipelineSongDetail): NonNullable<PipelineSongDetail["lyrics_alignment_review"]>["disputed"] {
  return detail.lyrics_alignment_review?.state === "needs_review" ? detail.lyrics_alignment_review.disputed : [];
}

/** One-line Chinese summary of a saved choice, e.g. 「封面 B」 (historical records: 「封面 B；时间轴 3 句正确、1 句不正确」). */
export function releaseChoiceSummary(choice: PipelineReleaseChoice): string {
  const parts: string[] = [];
  if (choice.cover) parts.push(`封面 ${choice.cover.candidate_id.toUpperCase()}`);
  if (choice.lyrics_alignment) {
    const wrong = choice.lyrics_alignment.decisions.filter((item) => item.decision === "incorrect").length, right = choice.lyrics_alignment.decisions.length - wrong;
    parts.push(`时间轴 ${right} 句正确${wrong ? `、${wrong} 句不正确` : ""}`);
  }
  return parts.join("；");
}

// ---------------------------------------------------------------------------
// 授权发行 (user 2026-10-19): after the release precheck passed, the user authorizes exactly that package for the platforms.
// ---------------------------------------------------------------------------
export interface ReleaseAuthorizationClient {
  createReleaseAuthorization(songId: string, versionId: string, body: CreateReleaseAuthorizationBody): Promise<PipelineReleaseAuthorization>;
}

/** The soft confirm of 「授权发行」: names the package and its manifest bytes. Null when there is nothing to authorize. */
export function releaseAuthorizationMessage(detail: PipelineSongDetail): string | null {
  const request = detail.release_authorize_request;
  if (!request) return null;
  const version = versionNumber(detail, request.version_id);
  return `授权后，定稿 ${vLabel(version)} 的发行包 ${request.release_slug}（清单 SHA ${request.manifest_sha256.slice(0, 12)}…）可以提交到各发行平台；之后发行包有任何改动，都要重新预检并重新授权。确定授权发行吗？`;
}

export type AuthorizeOutcome = { status: "cancelled" } | { status: "authorized"; authorization: PipelineReleaseAuthorization };

/** 授权发行: one confirm, then one POST of the package identity the Runtime offered (`release_authorize_request`). Nothing else is written. */
export async function authorizeRelease(client: ReleaseAuthorizationClient, detail: PipelineSongDetail, options: { confirm: ConfirmFn }): Promise<AuthorizeOutcome> {
  const request = detail.release_authorize_request, message = releaseAuthorizationMessage(detail);
  if (!request || !message) throw new Error(detail.release_authorization ? "这个发行包已经授权过了" : "发行预检通过后才能授权发行");
  if (!(await options.confirm(message, { cancel: "取消", ok: "授权发行" }))) return { status: "cancelled" };
  const authorization = await client.createReleaseAuthorization(detail.song_id, request.version_id,
    { release_slug: request.release_slug, manifest_sha256: request.manifest_sha256 });
  return { status: "authorized", authorization };
}

// ---------------------------------------------------------------------------
// 确认 MV / 不认可 (P5-A): the user's decision on the MV the pipeline proposed for the finalized version. Buttons only; the body is the MV bytes and the
// proposal digest the page showed (+ the note of a rejection) and never an actor: the Runtime writes it.
// ---------------------------------------------------------------------------
export interface MVConfirmationClient {
  createMVConfirmation(songId: string, versionId: string, body: CreateMVConfirmationBody): Promise<PipelineMVConfirmation>;
}

const MV_SCOPE_LABEL = { excerpt: "节选", full: "整曲" } as const;
/** "9:16 · 节选 0:30–1:00" for the cards, the confirm and the drawer. */
export function mvDescription(mv: PipelineMV): string {
  const clock = (seconds: number) => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;
  const window = mv.window ? ` ${clock(mv.window.start_sec)}–${clock(mv.window.end_sec)}` : "";
  return `${mv.aspect} · ${MV_SCOPE_LABEL[mv.scope]}${window}`;
}

export function mvConfirmMessage(mv: PipelineMV): string {
  return `确认后，这版 MV（${mvDescription(mv)}）会作为这首歌的 MV 出现在曲库${mv.best_of ? "；它没有全部通过审查，是几版里最好的一版" : ""}。确定吗？`;
}

