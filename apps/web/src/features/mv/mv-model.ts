/**
 * Pure helpers of the full-MV page (docs/product-spec.md section 3, 6, 7.2): stage order and labels, lip-sync share text, cost-estimate formatting, reject-form
 * validation and the exact bodies of the user's decisions. No React, no network: the components and mv-client.ts call these, tests/web-mv-model.test.ts covers them.
 *
 * Every user-facing text is Chinese. Values that come from the Runtime (stage detail, estimate notes, errors) are shown as they are.
 */
import {
  MV_CLIP_COUNT, MV_FPS, MV_REJECT_REASONS, MV_REJECT_REASON_LABELS, MV_STAGE_KEYS, MV_STAGE_LABELS, MV_STAGE_OWNERS, MV_STALL_MINUTES,
  type MVAspectRatio, type MvAspectTag, type MvAspectView, type MvClip, type MvClipSetView, type MvDraft, type MvDraftState, type MvEstimate, type MvLipSyncSummary,
  type MvPipelineView, type MvRejectReason, type MvSampleView, type MvStageKey, type MvStageView, type MvStoryboardShot, type MvStoryboardView,
} from "@acp/contract/video";
import { HUMAN_ONLY_MESSAGE } from "../../human-only.ts";

export { MV_REJECT_REASONS, MV_REJECT_REASON_LABELS, MV_STAGE_KEYS, MV_STAGE_LABELS, MV_STAGE_OWNERS, MV_STALL_MINUTES };
export type { MVAspectRatio, MvAspectTag, MvAspectView, MvClip, MvClipSetView, MvDraft, MvEstimate, MvPipelineView, MvRejectReason, MvSampleView, MvStageKey, MvStageView, MvStoryboardShot, MvStoryboardView };

/** The pipeline view is polled while the panel is mounted (the page also refreshes on its refreshKey). */
export const MV_POLL_MS = 15_000;

export function longestSubtitleFragment(shots: readonly Pick<MvStoryboardShot, 'lyrics'>[]): string {
  return shots.flatMap(shot => shot.lyrics.flatMap(line => line.split(/[，,。.!！?？;；:：、…\r\n]+/u)))
    .map(text => text.trim()).filter(text => text && /^[^{}\\]+$/u.test(text))
    .reduce((longest, text) => [...text].length > [...longest].length ? text : longest, '') || '字幕位置预览';
}

// ---- aspects ------------------------------------------------------------------------------------------------------------------------------------
export const MV_ASPECT_LABELS: Record<MVAspectRatio, string> = { "9:16": "9:16 抖音", "16:9": "16:9 B站" };
const ASPECT_ORDER: readonly MVAspectRatio[] = ["9:16", "16:9"];
export const aspectLabel = (aspect: MVAspectRatio): string => MV_ASPECT_LABELS[aspect];
/** The path tag of an aspect (`9x16` / `16x9`), the same one the Runtime routes and the release file names use. */
export const aspectTagOf = (aspect: MVAspectRatio): MvAspectTag => aspect === "9:16" ? "9x16" : "16x9";

/** Only the aspects that were started (an aspect is asked first, never defaulted): the page shows no switch for the others. */
export function presentAspects(view: Pick<MvPipelineView, "aspects"> | null | undefined): MvAspectView[] {
  const aspects = (view?.aspects ?? []).filter(aspect => aspect.started);
  return [...aspects].sort((a, b) => ASPECT_ORDER.indexOf(a.aspect) - ASPECT_ORDER.indexOf(b.aspect));
}
/** The aspect to show: the one already chosen while it is still present, else the first one that waits for the user, else the first one. */
export function chooseAspect(aspects: readonly Pick<MvAspectView, "aspect" | "stages">[], current: MVAspectRatio | null): MVAspectRatio | null {
  if (current && aspects.some(item => item.aspect === current)) return current;
  const waiting = aspects.find(item => item.stages.some(stage => stage.state === "waiting_user"));
  return (waiting ?? aspects[0])?.aspect ?? null;
}
export const NO_MV_TEXT = "还没有开始做 MV：让 Agent 先问画幅";

// ---- stages -------------------------------------------------------------------------------------------------------------------------------------
export function orderedStages(aspect: Pick<MvAspectView, "stages">): MvStageView[] {
  const rank = (key: MvStageKey) => MV_STAGE_KEYS.indexOf(key);
  return [...aspect.stages].sort((a, b) => rank(a.key) - rank(b.key));
}
export const OWNER_LABELS: Record<MvStageView["owner"], string> = { user: "你", agent: "Agent", system: "系统" };
export const ownerLabel = (owner: MvStageView["owner"]): string => OWNER_LABELS[owner];
export const STAGE_STATE_LABELS: Record<MvStageView["state"], string> = { pending: "未开始", running: "进行中", waiting_user: "等你决定", done: "已完成", blocked: "被卡住", skipped: "已跳过" };
/** The state chip text: an agent stage whose user decision is in but not picked up reads 「等 Agent 接手」. */
export function stageStateLabel(stage: Pick<MvStageView, "state" | "waiting_agent">): string {
  return stage.state === "running" && stage.waiting_agent ? "等 Agent 接手" : STAGE_STATE_LABELS[stage.state];
}
export function stageLabel(stage: Pick<MvStageView, "key" | "label">): string { return stage.label || MV_STAGE_LABELS[stage.key]; }
/** `n/total` of a stage that reports progress (sample / final shots, drafts), else null. */
export function progressText(stage: Pick<MvStageView, "progress">): string | null { return stage.progress ? `${stage.progress.done}/${stage.progress.total}` : null; }
export function progressPercent(stage: Pick<MvStageView, "progress">): number | null {
  return stage.progress && stage.progress.total > 0 ? Math.max(0, Math.min(100, Math.round(stage.progress.done / stage.progress.total * 100))) : null;
}
export interface StageNote { tone: "warn" | "info"; text: string }
/** The marks beside a stage: the visible stall mark (no progress for 15 minutes while an agent stage runs) and 「等 Agent 接手」. */
export function stageNotes(stage: Pick<MvStageView, "stalled" | "waiting_agent">): StageNote[] {
  const notes: StageNote[] = [];
  if (stage.stalled) notes.push({ tone: "warn", text: `可能停滞：超过 ${MV_STALL_MINUTES} 分钟没有进展` });
  if (stage.waiting_agent) notes.push({ tone: "info", text: "等 Agent 接手：你的决定已记录，Agent 还没有继续" });
  return notes;
}
/** The four stages where the user decides; the matching card sits under the stage while it waits. */
export const DECISION_STAGE_KEYS = ["storyboard_confirm", "sample_confirm", "mv_confirm", "clips_select"] as const satisfies readonly MvStageKey[];
export type DecisionStageKey = typeof DECISION_STAGE_KEYS[number];
export function decisionCardKey(stage: Pick<MvStageView, "key" | "state">): DecisionStageKey | null {
  return stage.state === "waiting_user" && (DECISION_STAGE_KEYS as readonly string[]).includes(stage.key) ? stage.key as DecisionStageKey : null;
}
/** The platform draft list is read-only and shows as soon as the draft stage has anything to show. */
export function showsDrafts(aspect: Pick<MvAspectView, "drafts">, stage: Pick<MvStageView, "key" | "state">): boolean {
  return stage.key === "platform_drafts" && (aspect.drafts.length > 0 || stage.state !== "pending");
}
/** Shown under the drafts: never a publish button, the user publishes on the platform. */
export const DRAFTS_NOTE = "已存草稿，等你在平台点发布";
/** The aspect's agent hand-over line the user pastes into the agent (shown when the Runtime provides one). */
export const resumeCommand = (aspect: Pick<MvAspectView, "resume_command">): string | null => aspect.resume_command?.trim() || null;

export function relativeTime(iso: string | null | undefined, now: number = Date.now()): string {
  if (!iso) return "暂无进展";
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return "暂无进展";
  const seconds = Math.max(0, Math.floor((now - at) / 1000));
  if (seconds < 60) return "刚刚";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  return `${Math.floor(hours / 24)} 天前`;
}
export function formatClock(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

// ---- storyboard ---------------------------------------------------------------------------------------------------------------------------------
export const PERFORMANCE_LABELS: Record<MvStoryboardShot["performance"], string> = { sing: "演唱", act: "表演", speak: "说话" };
export const PICTURE_LABELS: Record<MvStoryboardShot["picture"], string> = { scene: "场景", studio: "棚拍", insert_shot: "插入镜头" };
const clip = (text: string, max: number): string => text.length > max ? `${text.slice(0, max - 1)}…` : text;
/** One line for the shot: its goal text (first line), else its lyrics. */
export function shotDescription(shot: Pick<MvStoryboardShot, "goal_text" | "lyrics">): string {
  const goal = shot.goal_text.split(/\r?\n/).map(line => line.trim()).find(Boolean) ?? "";
  if (goal) return clip(goal, 60);
  const lyric = shot.lyrics.map(line => line.trim()).find(Boolean);
  return lyric ? clip(`歌词：${lyric}`, 60) : "（没有描述）";
}
export const shotSeconds = (shot: Pick<MvStoryboardShot, "deliver_frames">): number => shot.deliver_frames / MV_FPS;
export function formatSeconds(seconds: number): string { return `${Number(seconds.toFixed(1))} 秒`; }
export interface ShotRowView { id: string; performance: string; performanceKey: MvStoryboardShot["performance"]; picture: string; lipSync: boolean; description: string; duration: string; keyframe?: MvStoryboardShot["keyframe"] }
export function shotRows(shots: readonly MvStoryboardShot[]): ShotRowView[] {
  return shots.map(shot => ({ id: shot.id, performance: PERFORMANCE_LABELS[shot.performance], performanceKey: shot.performance, picture: PICTURE_LABELS[shot.picture], lipSync: shot.lip_sync,
    description: shotDescription(shot), duration: formatSeconds(shotSeconds(shot)), ...(shot.keyframe ? { keyframe: shot.keyframe } : {}) }));
}
export const percentText = (share: number): string => `${Math.round(share * 100)}%`;
export type LipSyncStatus = "ok" | "none";
/** Lip-sync is decided per shot (docs/product-spec.md 3.3): there is no share rule; "none" only marks a storyboard without any lip-sync shot. */
export function lipSyncStatus(lip: Pick<MvLipSyncSummary, "shots" | "lip_sync_shots" | "share">): LipSyncStatus {
  return lip.shots === 0 || lip.lip_sync_shots === 0 ? "none" : "ok";
}
/** 「对口型 3/9 镜（逐镜设定）」. */
export function lipSyncText(lip: Pick<MvLipSyncSummary, "shots" | "lip_sync_shots" | "share">): string {
  if (lip.shots === 0) return "分镜里还没有镜头";
  return `对口型 ${lip.lip_sync_shots}/${lip.shots} 镜（逐镜设定）`;
}
/** The Runtime's warnings and the per-shot lip-sync warnings, as they are (no share-based hint any more). */
export function lipSyncNotes(lip: Pick<MvLipSyncSummary, "shots" | "lip_sync_shots" | "share" | "warnings"> & { shot_warnings?: ReadonlyArray<{ message: string }> }): string[] {
  return [...lip.warnings, ...(lip.shot_warnings ?? []).map(warning => warning.message)];
}

// ---- cost estimate (always an ESTIMATE) -----------------------------------------------------------------------------------------------------------
export const ESTIMATE_MARK = "估算";
export function formatCoins(value: number | null | undefined): string {
  return value === null || value === undefined ? "暂无估算" : `约 ${Number(value.toFixed(2))} 币`;
}
export interface EstimateRowView { shotId: string; versionsCap: number; perAttempt: string; sampleMax: string; final: string }
export function estimateRows(estimate: Pick<MvEstimate, "shots">): EstimateRowView[] {
  return estimate.shots.map(row => ({ shotId: row.shot_id, versionsCap: row.versions_cap, perAttempt: formatCoins(row.coins_per_attempt), sampleMax: formatCoins(row.sample_max_coins), final: formatCoins(row.final_coins) }));
}
/** The estimate needs an explicit acknowledgement when it has no number to show (no spending history yet). */
export const estimateUnavailable = (estimate: Pick<MvEstimate, "unavailable_reason" | "total">): boolean => estimate.unavailable_reason !== null || estimate.total.expected_coins === null;
export interface EstimateSummaryView { stages: Array<{ label: string; text: string }>; totalExpected: string; totalMax: string; basis: string; unavailable: boolean }
export function estimateSummary(estimate: MvEstimate): EstimateSummaryView {
  const history = estimate.history;
  const basis = history.samples > 0
    ? `估算依据：同一工作区最近 ${history.samples} 次成功任务的实际金币${history.median_coins !== null ? `（中位 ${Number(history.median_coins.toFixed(2))} 币/次）` : ""}；不是报价`
    : (estimate.unavailable_reason ?? history.note ?? "没有可参考的历史花费");
  return {
    stages: [
      { label: `样片（每镜最多 ${estimate.versions_cap} 个版本）`, text: `预计 ${formatCoins(estimate.sample_stage.expected_coins)}，最多 ${formatCoins(estimate.sample_stage.max_coins)}（最多 ${estimate.sample_stage.max_attempts} 次尝试）` },
      { label: "样片确认后的成片（样片直接定为成片，不再重新生成）", text: `${formatCoins(estimate.final_stage.expected_coins)}（${estimate.final_stage.shots} 个镜头${Number(estimate.final_stage.pixel_ratio.toFixed(2)) === 1 ? "，样片已是约 1MP 的成片画质" : `，像素约为样片的 ${Number(estimate.final_stage.pixel_ratio.toFixed(2))} 倍`}）` },
    ],
    totalExpected: formatCoins(estimate.total.expected_coins), totalMax: formatCoins(estimate.total.max_coins), basis, unavailable: estimateUnavailable(estimate),
  };
}

// ---- confirm gates --------------------------------------------------------------------------------------------------------------------------------
export interface ConfirmGate { allowed: boolean; reason: string | null; needsAck: boolean; ackText: string | null }
const blocked = (reason: string): ConfirmGate => ({ allowed: false, reason, needsAck: false, ackText: null });
/** 「确认分镜」 needs the newest storyboard with a plan and an estimate; an estimate without any number needs the user's explicit 「花费以实际为准」 tick. */
export function storyboardConfirmGate(storyboard: MvStoryboardView | null | undefined): ConfirmGate {
  if (!storyboard) return blocked("还没有分镜方案：等 Agent 提交分镜和费用估算");
  if (storyboard.confirmation) return blocked("你已确认过这份分镜");
  if (storyboard.execution_backend !== "avs_local" && !storyboard.cast_confirmation && !storyboard.preparation) return blocked("请先在「人物与场景」查看并确认本次制作的人物与场景");
  if (!storyboard.current) return blocked("这份分镜已不是最新一版：刷新页面，确认最新的分镜");
  if (!storyboard.shots.length) return blocked("分镜里没有镜头：等 Agent 重新提交分镜");
  if (!storyboard.estimate) return blocked("还没有费用估算：等 Agent 重新提交分镜");
  if (estimateUnavailable(storyboard.estimate)) return { allowed: true, reason: null, needsAck: true, ackText: "费用暂时无法估算，我知道花费以实际为准" };
  return { allowed: true, reason: null, needsAck: false, ackText: null };
}
export function sampleDecisionGate(sample: MvSampleView | null | undefined, rejectOnly = false): ConfirmGate {
  if (!sample) return blocked("还没有样片：等 Agent 登记样片");
  if (sample.confirmation && !(rejectOnly && sample.confirmation.decision === "approve")) return blocked(sample.confirmation.decision === "approve" ? "你已确认过这版样片" : "你已不认可这版样片：等 Agent 返修后重新出样片");
  if (!sample.current) return blocked("这版样片已不是最新一版：刷新页面，观看最新的样片");
  return { allowed: true, reason: null, needsAck: false, ackText: null };
}

// ---- reject form (sample MV and final MV) ---------------------------------------------------------------------------------------------------------
export const REJECT_EXPLANATION = "被点名的镜头各重新获得 3 个版本的额度，其余镜头保留已选的版本；返修后会重新出片，再请你确认。";
export interface RejectFormState { shots: string[]; reasons: MvRejectReason[]; note: string }
export const emptyRejectForm = (): RejectFormState => ({ shots: [], reasons: [], note: "" });
export function toggle<T>(list: readonly T[], item: T): T[] { return list.includes(item) ? list.filter(entry => entry !== item) : [...list, item]; }
export const NOTE_MAX = 2000;
/** What still blocks the reject button (empty = can submit). */
export function rejectProblems(form: RejectFormState, knownShots: readonly string[]): string[] {
  const problems: string[] = [];
  const shots = form.shots.filter(id => knownShots.includes(id));
  if (!shots.length) problems.push("不认可要点名镜头：勾选哪些镜头不满意");
  if (!form.reasons.length && !form.note.trim()) problems.push("不认可要勾选原因，或写一句话");
  if (form.note.trim().length > NOTE_MAX) problems.push(`补充说明最多 ${NOTE_MAX} 字`);
  return problems;
}
export interface RejectDetailBody { rejected_shots: string[]; reasons?: MvRejectReason[]; note?: string }
/** Shots in the storyboard's order, reasons in the contract's order, the note trimmed; keys the contract does not need are left out. */
export function rejectDetail(form: RejectFormState, knownShots: readonly string[]): RejectDetailBody {
  const note = form.note.trim();
  const reasons = MV_REJECT_REASONS.filter(reason => form.reasons.includes(reason));
  return { rejected_shots: knownShots.filter(id => form.shots.includes(id)), ...(reasons.length ? { reasons } : {}), ...(note ? { note } : {}) };
}

// ---- decision bodies ------------------------------------------------------------------------------------------------------------------------------
export function storyboardConfirmBody(storyboard: Pick<MvStoryboardView, "plan_digest" | "estimate_digest">): { plan_digest: string; estimate_digest: string } {
  return { plan_digest: storyboard.plan_digest, estimate_digest: storyboard.estimate_digest };
}
export type SampleDecisionBody = { decision: "approve"; sample_digest: string } | ({ decision: "reject"; sample_digest: string } & RejectDetailBody);
export function sampleDecisionBody(decision: "approve" | "reject", sample: Pick<MvSampleView, "sample_digest">, form?: RejectFormState, knownShots: readonly string[] = []): SampleDecisionBody {
  return decision === "approve" ? { decision, sample_digest: sample.sample_digest } : { decision, sample_digest: sample.sample_digest, ...rejectDetail(form ?? emptyRejectForm(), knownShots) };
}
/**
 * The finished MV the user decides on, for ONE aspect. The Runtime keeps a proposal per aspect (MvAspectView.proposal), so the 9:16 and the 16:9 MV can wait for the user
 * side by side; the card of an aspect never reads another aspect's proposal.
 */
export interface MvProposalRef {
  aspect: MVAspectRatio; mv_material_id: string; mv_sha256: string; proposal_digest: string; version_id: string | null; best_of: boolean;
  qc_verdict: string | null; qc_notes: string[]; review_verdict: string | null; review_notes: string[];
  confirm_request: { version_id: string; mv_material_id: string; mv_sha256: string; proposal_digest: string } | null; confirm_blocker: string | null;
}
const NO_VERSION_TEXT = "缺少定稿版本：先在歌曲页面确认定稿";
/** The proposal of an aspect from its own pipeline view; `versionId` is the song's current finalized version (the confirmation posts to it). Null when the aspect has none. */
export function proposalOfAspect(view: Pick<MvAspectView, "aspect" | "proposal" | "version_id">, versionId: string | null): MvProposalRef | null {
  const proposal = view.proposal;
  if (!proposal) return null;
  const version = versionId ?? proposal.version_id ?? view.version_id;
  return {
    aspect: view.aspect, mv_material_id: proposal.mv_material_id, mv_sha256: proposal.mv_sha256, proposal_digest: proposal.proposal_digest, version_id: proposal.version_id, best_of: proposal.best_of,
    qc_verdict: proposal.qc_summary?.verdict ?? null, qc_notes: proposal.qc_summary?.notes ?? [], review_verdict: proposal.review_summary?.verdict ?? null, review_notes: proposal.review_summary?.notes ?? [],
    confirm_request: version ? { version_id: version, mv_material_id: proposal.mv_material_id, mv_sha256: proposal.mv_sha256, proposal_digest: proposal.proposal_digest } : null,
    confirm_blocker: version ? null : NO_VERSION_TEXT,
  };
}
/** Why the final MV of this aspect cannot be decided on the page right now (null = it can). */
export function mvConfirmBlocker(proposal: MvProposalRef | null, aspect: MVAspectRatio, versionId: string | null): string | null {
  if (!proposal) return `${aspectLabel(aspect)} 还没有 MV 提议：等 Agent 提议成片`;
  if (proposal.aspect !== aspect) return `这份 MV 提议是 ${aspectLabel(proposal.aspect)} 的，不能在 ${aspectLabel(aspect)} 上决定`;
  if (versionId && proposal.version_id && proposal.version_id !== versionId) return "MV 提议针对的不是当前定稿版本：让 Agent 对当前定稿重新提议 MV";
  if (!proposal.confirm_request) return proposal.confirm_blocker ?? NO_VERSION_TEXT;
  return null;
}
export interface MvConfirmBody {
  decision: "approve" | "reject"; mv_material_id: string; mv_sha256: string; proposal_digest: string; rejected_shots?: string[]; reasons?: MvRejectReason[]; note?: string;
}
/** The exact body of POST /songs/:song_id/versions/:version_id/mv-confirmations (no actor, nothing the Runtime owns). */
export function mvConfirmBody(decision: "approve" | "reject", proposal: Pick<MvProposalRef, "mv_material_id" | "mv_sha256" | "proposal_digest">, form?: RejectFormState, knownShots: readonly string[] = []): MvConfirmBody {
  const base = { decision, mv_material_id: proposal.mv_material_id, mv_sha256: proposal.mv_sha256, proposal_digest: proposal.proposal_digest };
  return decision === "approve" ? base : { ...base, ...rejectDetail(form ?? emptyRejectForm(), knownShots) };
}
/** The version the confirmation posts to: the Runtime's ready-made request first, else the version the panel was given. */
export const confirmVersionId = (proposal: Pick<MvProposalRef, "confirm_request"> | null, versionId: string | null): string | null => proposal?.confirm_request?.version_id ?? versionId;

// ---- clips ----------------------------------------------------------------------------------------------------------------------------------------
export interface ClipRowView { id: string; label: string; range: string; duration: string; lines: string[]; materialId: string; coverMaterialId: string | null }
export function clipRows(set: Pick<MvClipSetView, "clips">): ClipRowView[] {
  return set.clips.map(item => ({ id: item.clip_id, label: item.label, range: `${formatClock(item.start_sec)}–${formatClock(item.end_sec)}`, duration: `${Math.round(item.duration_sec)} 秒`,
    lines: item.lines.filter(line => line.trim()), materialId: item.material_id, coverMaterialId: item.cover_material_id }));
}
export function clipSelectionProblem(selected: readonly string[], set: Pick<MvClipSetView, "clips" | "selection">): string | null {
  if (set.selection) return "你已经勾选过这一组短视频";
  const known = new Set(set.clips.map(item => item.clip_id));
  if (selected.some(id => !known.has(id))) return "勾选里有不在这一组里的短视频：刷新页面后重选";
  if (selected.length > MV_CLIP_COUNT.max) return `最多勾选 ${MV_CLIP_COUNT.max} 条`;
  return null;
}
/** Ticked clips in the order the clips were cut. */
export function clipSelectionBody(set: Pick<MvClipSetView, "clip_set_id" | "clips">, selected: readonly string[]): { clip_set_id: string; selected: string[] } {
  return { clip_set_id: set.clip_set_id, selected: set.clips.map(item => item.clip_id).filter(id => selected.includes(id)) };
}
export const clipSelectionLabel = (count: number): string => count > 0 ? `勾选短视频（${count} 条）` : "不发短视频";

// ---- drafts (read only) ---------------------------------------------------------------------------------------------------------------------------
export const DRAFT_STATE_LABELS: Record<MvDraftState, string> = { draft_saved: "已存草稿", published: "已发布", not_logged_in: "平台没登录", blocked: "被平台拦住", failed: "没存成", skipped: "已跳过" };
export const DRAFT_PLATFORM_LABELS: Record<MvDraft["platform"], string> = { douyin: "抖音", bilibili: "B 站" };
export interface DraftRowView {
  key: string; item: string; itemLabel: string; platform: string; state: MvDraftState; stateLabel: string; saved: boolean; draftId: string | null; draftUrl: string | null;
  screenshotMaterialId: string | null; reason: string; savedAt: string;
}
/** The newest record per item (the full MV first, then clips), with clip labels where the set is known. */
export function draftRows(drafts: readonly MvDraft[], clipLabels: Readonly<Record<string, string>> = {}): DraftRowView[] {
  const newest = new Map<string, MvDraft>();
  for (const draft of drafts) {
    const previous = newest.get(draft.item);
    if (!previous || draft.created_at >= previous.created_at) newest.set(draft.item, draft);
  }
  return [...newest.values()].sort((a, b) => (a.item === "mv" ? -1 : b.item === "mv" ? 1 : a.item.localeCompare(b.item))).map(draft => {
    const clipId = draft.item.startsWith("clip:") ? draft.item.slice(5) : null;
    return { key: draft.draft_record_id, item: draft.item, itemLabel: clipId === null ? "完整 MV" : `短视频 ${clipLabels[clipId] ?? clipId}`, platform: DRAFT_PLATFORM_LABELS[draft.platform],
      state: draft.state, stateLabel: DRAFT_STATE_LABELS[draft.state], saved: ["draft_saved", "published"].includes(draft.state), draftId: draft.platform_draft_id, draftUrl: safeHttpUrl(draft.draft_url),
      screenshotMaterialId: draft.screenshot_material_id, reason: draft.reason, savedAt: draft.created_at };
  });
}
/** A draft link is shown only when it is an http(s) URL. */
export function safeHttpUrl(value: string | null | undefined): string | null {
  if (!value) return null;
  try { const url = new URL(value); return url.protocol === "https:" || url.protocol === "http:" ? url.toString() : null; } catch { return null; }
}

// ---- errors (Chinese, message + fix) --------------------------------------------------------------------------------------------------------------
const CJK = /[㐀-鿿]/;
/** What the SDK throws (PlatformError) or the browser throws, read without importing either. */
interface ErrorLike { code?: unknown; message?: unknown; fix?: unknown; httpStatus?: unknown; name?: unknown }
/** The text of a failed request. HUMAN_ONLY (no web credential) gets its own fixed text; a Runtime error shows its message and its fix. */
export function mvErrorText(error: unknown): string {
  const info: ErrorLike = typeof error === "object" && error !== null ? error as ErrorLike : { message: String(error) };
  const code = typeof info.code === "string" ? info.code : "", message = typeof info.message === "string" ? info.message : "", fix = typeof info.fix === "string" ? info.fix : "";
  const status = typeof info.httpStatus === "number" ? info.httpStatus : 0;
  if (code === "HUMAN_ONLY" || message.includes(HUMAN_ONLY_MESSAGE)) return HUMAN_ONLY_MESSAGE;
  if (message && CJK.test(message)) return message + (fix && CJK.test(fix) ? `。建议：${fix}` : "");
  if (code === "VALIDATION_FAILED") return `请求内容不符合接口要求${fix && CJK.test(fix) ? `。建议：${fix}` : ""}`;
  if (message.includes("Runtime response violates the contract")) return "Runtime 返回的内容和这个页面的版本对不上：刷新页面，或把网页服务和 Runtime 更新到同一版本";
  if (status === 404) return "Runtime 上没有找到这条记录或接口（404）：Runtime 可能还没更新，或 Agent 还没完成上一步";
  if (status === 409) return `状态已变化，操作没有执行（409）：刷新页面后再看一眼最新的内容${message ? `（${message}）` : ""}`;
  if (status >= 500 && status !== 0) return `后台服务暂时不可用，请稍后重试；若持续出现，检查服务是否在运行（HTTP ${status}）${message ? `：${message}` : ""}`;
  if (info.name === "TypeError" || /failed to fetch|networkerror|load failed/i.test(message)) return "无法连接后台服务：请确认本机服务已启动后再试";
  if (message) return `请求没有成功，请稍后重试：${message}`;
  return status > 0 ? `请求没有成功，请稍后重试（HTTP ${status}）` : "请求没有成功，请稍后重试";
}
export const isHumanOnlyText = (text: string): boolean => text === HUMAN_ONLY_MESSAGE;
/** A failed user action: 「<what failed>：<why>」, except a missing page credential, which stands alone. */
export function failureText(failed: string, error: unknown): string {
  const why = mvErrorText(error);
  return why === HUMAN_ONLY_MESSAGE ? why : `${failed}：${why}`;
}
