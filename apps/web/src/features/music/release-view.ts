/**
 * View model of the release side of a song (product spec 1.10, 1.11, 2.2, 2.5, 7.2): who acts and the stall mark, the per-platform status rows,
 * the 「授权发行」 summary card, the YuE2 license block, the lines the automatic lyrics timeline is unsure about, and the line the user pastes to the agent.
 * Pure functions over the Runtime's display state; nothing here decides or writes.
 */
import type {
  PipelineLowConfidenceLine, PipelineNextStep, PipelineOwner, PipelinePlatformState, PipelinePlatformStatus, PipelineProduction, PipelineReleaseCard, PipelineSongDetail,
  PipelineStage, PipelineYue2License, PipelineYue2LicenseCurrent,
} from "./music-pipeline-client.ts";
import { agentHandoff, formatMatchRate, OWNER_CHIP_TONE, OWNER_LABEL } from "./production-model.ts";
import { formatPipelineTime } from "./stage-model.ts";

/** A stage owned by the agent or the system with no progress for 15 minutes carries this mark (the Runtime decides; the page only shows it). */
export const STALL_LABEL = "可能停滞";
export const YUE2_PENDING_TEXT = "YuE2 许可待你在页面确认一次";

// ---------- who acts ----------
export const ownerLabel = (owner: PipelineOwner): string => OWNER_LABEL[owner];
export const ownerChipTone = (owner: PipelineOwner): "decide" | "run" | "neutral" => OWNER_CHIP_TONE[owner];

/** Timeline caption of one stage: 「Agent · 最近进展 10-26 09:30」, plus the stall mark when the Runtime set it. Done and skipped stages show the time only. */
export function stageOwnerCaption(stage: PipelineStage): { owner: string; progress: string | null; stalled: boolean } {
  const active = stage.state !== "done" && stage.state !== "skipped";
  return { owner: active ? ownerLabel(stage.owner) : "", progress: stage.last_progress_at ? `最近进展 ${formatPipelineTime(stage.last_progress_at)}` : null, stalled: stage.stalled === true && active };
}

/** The song's next step with its owner, or null for an older Runtime that sends none. */
export function nextStepView(detail: PipelineSongDetail): { step: PipelineNextStep; ownerText: string; tone: "decide" | "run" | "neutral"; since: string | null } | null {
  const step = detail.next_step;
  if (!step) return null;
  return { step, ownerText: ownerLabel(step.owner), tone: ownerChipTone(step.owner), since: step.since ? `自 ${formatPipelineTime(step.since)}` : null };
}

/**
 * The line the user pastes to the agent after their own decision (「继续发行：<歌名>」 after 确认定稿 and after 授权发行). The Runtime's next step is authoritative;
 * only an older Runtime without `next_step` falls back to the production hand-off (「继续做歌：<歌名>」). the common guidance stays available while another node is selected.
 */
export function continueNotice(detail: PipelineSongDetail, production: PipelineProduction | null | undefined): { text: string; line: string } | null {
  if (detail.next_step) {
    const line = detail.next_step.continue_line;
    if (!line) return null;
    return { text: "等 Agent 接手", line };
  }
  return agentHandoff(production, detail.title);
}

// ---------- per-platform status ----------
/** Mirror of the contract's MUSIC_PLATFORM_STATE_LABELS (a test keeps them equal; the page bundle stays free of zod). */
export const PLATFORM_STATE_LABEL: Readonly<Record<PipelinePlatformState, string>> = {
  not_started: "尚未开始", prepared: "准备好", ready_for_user: "等你点按钮", submission_unknown: "提交待对账", submitted: "已提交", under_review: "审核中",
  approved: "审核通过", published: "已上线", rejected: "审核未通过", withdrawn: "已撤回", not_listed: "列表里没有这首歌", readback_blocked: "读取受阻",
};
export type PlatformTone = "done" | "running" | "waiting" | "blocked" | "pending";
/** Status chip tone of a platform row: done / run / decide (waiting for your last click) / fail, and a neutral tag for the rest. */
export const platformChipTone = (tone: PlatformTone): "done" | "run" | "decide" | "fail" | "neutral" =>
  tone === "done" ? "done" : tone === "running" ? "run" : tone === "waiting" ? "decide" : tone === "blocked" ? "fail" : "neutral";
export function platformTone(state: PipelinePlatformState): PlatformTone {
  switch (state) {
    case "published": case "approved": return "done";
    case "prepared": case "submitted": case "under_review": return "running";
    case "ready_for_user": return "waiting";
    case "rejected": case "readback_blocked": case "submission_unknown": return "blocked";
    default: return "pending";
  }
}
export interface PlatformRow {
  platform: string; name: string; label: string; tone: PlatformTone; time: string | null; waitingForUser: boolean;
  /** 「等你操作：到 <where> 点「<button>」」 while the platform waits for the final click. */
  action: string | null; note: string | null; workId: string | null; sourceUrl: string | null;
}
export function platformRows(platforms: readonly PipelinePlatformStatus[]): PlatformRow[] {
  return platforms.map((item) => ({
    platform: item.platform, name: item.name, label: item.label || PLATFORM_STATE_LABEL[item.state], tone: platformTone(item.state),
    time: item.updated_at ? formatPipelineTime(item.updated_at) : null, waitingForUser: item.needs_user,
    action: item.needs_user && item.user_action ? `等你操作：到 ${item.user_action.where} 点「${item.user_action.button}」` : item.needs_user ? "等你操作：到平台页面点最后的提交按钮" : null,
    note: item.note, workId: item.platform_work_id, sourceUrl: item.source_url,
  }));
}

/** Recovery is scoped to the selected node; an unknown external outcome is reconciled before any new submission. */
export function nodeRecovery(detail: PipelineSongDetail, stageId: string | null): { title: string; instruction: string } | null {
  const stage = detail.stages.find(item => item.id === stageId);
  if (!stage || ["done", "skipped"].includes(stage.state)) return null;
  const platforms = stage.id === "music_distribution" ? detail.platforms.filter(item => item.state !== "published") : [];
  const scope = platforms.length ? `；平台：${platforms.map(item => `${item.name}（${item.label}）`).join("、")}` : "";
  const instruction = `恢复《${detail.title}》的「${stage.label}」节点（song_id=${detail.song_id}）${scope}。先读取当前节点的原任务、回执和已有产物，完成的部分直接复用；只重试已确认失败的分项，不重跑整条流水线，不重置定稿或授权。`
    + (stage.id === "music_distribution"
      ? "使用当前已登录 Chrome 和 ChatGPT 浏览器插件，先核对原作品或草稿；已提交、审核中或已发行的回填真实平台状态并消除旧交接待办。未提交的打开原草稿继续；关闭浏览器或查不到结果不等于未提交，不能据此重新上传。签署和短信仍交给我操作。"
      : "外部结果未知时先对账原任务，不重新提交生成；确需重新生成时保留原有预算和确认门禁。需要人工决定的重新打开原待审内容，不代写确认。")
    + (stage.id === "mv_confirm" ? "按原画幅和原运行恢复，只重试失败分镜或片段。" : "");
  return { title: `恢复「${stage.label}」`, instruction };
}

// ---------- the 「授权发行」 summary card ----------
const MODE_WORDS: Readonly<Record<string, string>> = { non_exclusive: "非独家", exclusive: "独家" };
export interface ReleaseCardTermLine { platform: string; name: string; text: string }
export function cardTermLines(card: PipelineReleaseCard): ReleaseCardTermLine[] {
  return card.terms.map((term) => {
    const parts = [term.mode_label ?? (term.mode ? MODE_WORDS[term.mode] ?? term.mode : "授权方式未写"), term.term ? `期限 ${term.term}` : "期限未写",
      term.territories.length ? `地域 ${term.territories.join("、")}` : "地域未写"];
    if (term.rights.length) parts.push(`权利 ${term.rights.join("、")}`);
    return { platform: term.platform, name: term.name, text: parts.join(" · ") };
  });
}
/** Names of the platforms the package will be submitted to (codes the card has no name for are shown as they are). */
export function cardPlatformNames(card: PipelineReleaseCard): string[] {
  const names = new Map<string, string>([...card.terms.map((term) => [term.platform, term.name] as const), ...card.preflight.platforms.map((item) => [item.platform, item.name] as const)]);
  return card.platforms_to_submit.map((code) => names.get(code) ?? code);
}
export function cardPronunciationText(card: PipelineReleaseCard): { text: string; ok: boolean | null } {
  const rate = card.pronunciation.match_rate;
  if (rate === null) return { text: "发音匹配率还没有结果", ok: null };
  return { text: `发音匹配 ${formatMatchRate(rate)}（线 ${formatMatchRate(card.pronunciation.min)}）`, ok: rate >= card.pronunciation.min };
}
const PREFLIGHT_STATE_WORDS = { ready: "已齐", missing: "还缺", in_progress: "进行中", unknown: "未核对" } as const;
export function cardPreflightLines(card: PipelineReleaseCard): Array<{ platform: string; name: string; state: keyof typeof PREFLIGHT_STATE_WORDS; text: string }> {
  return card.preflight.platforms.map((item) => ({
    platform: item.platform, name: item.name, state: item.state,
    text: `${PREFLIGHT_STATE_WORDS[item.state]}${item.missing.length ? `：${item.missing.join("；")}` : ""}${item.in_progress.length ? `（进行中：${item.in_progress.join("；")}）` : ""}`,
  }));
}
export function cardPreflightSummary(card: PipelineReleaseCard): string {
  const { release_ready: ready, finding_count: count } = card.preflight;
  return ready === true ? "发行预检通过" : ready === false ? `发行预检未通过，缺 ${count} 项` : "发行预检结果未定";
}
/** Long-term profile summary: real names, territories and rights the package was checked against. Nothing is invented for a missing value. */
export function cardProfileLines(card: PipelineReleaseCard): Array<{ label: string; value: string }> {
  const { profile } = card;
  return [
    { label: "艺人名", value: profile.artist_name ?? "未写" },
    { label: "词作者真名", value: profile.lyricist_real_name ?? "未写" },
    { label: "曲作者真名", value: profile.composer_real_name ?? "未写" },
    { label: "地域", value: profile.territories.length ? profile.territories.join("、") : "未写" },
    { label: "权利", value: profile.rights.length ? profile.rights.join("、") : "未写" },
  ];
}

// ---------- lyrics timeline: lines the automatic aligner is unsure about ----------
export const LOW_CONFIDENCE_TITLE = "把握不高的句子，可以顺便听一下";
/** Lines of the ASR draft alignment below the confidence threshold, in song order. Empty for any other alignment state (no per-line ruling is ever asked). */
export function lowConfidenceLines(detail: PipelineSongDetail): PipelineLowConfidenceLine[] {
  const review = detail.lyrics_alignment_review;
  return review?.state === "auto_aligned_unreviewed" ? [...review.low_confidence].sort((a, b) => a.line_index - b.line_index) : [];
}
export const confidenceText = (confidence: number): string => `把握 ${Math.round(confidence * 100)}%`;

// ---------- YuE2 license ----------
export interface Yue2LicenseView {
  applies: boolean; confirmed: boolean;
  /** The text the user must read before confirming: only a license the Runtime still holds as the current one is offered. */
  offered: PipelineYue2LicenseCurrent["license"];
  statusText: string; canConfirm: boolean; stale: boolean;
}
/** `summary` = the song detail block; `current` = GET /music/licenses/yue2 (text, url, version). The 确认 button needs the exact license both agree on. */
export function yue2LicenseView(summary: PipelineYue2License | null, current: PipelineYue2LicenseCurrent | null): Yue2LicenseView {
  if (!summary || !summary.applies) return { applies: false, confirmed: false, offered: null, statusText: "", canConfirm: false, stale: false };
  const offered = current?.license ?? null;
  const confirmed = summary.state === "confirmed";
  const stale = Boolean(offered && summary.text_sha256 && offered.text_sha256 !== summary.text_sha256);
  if (confirmed) return { applies: true, confirmed: true, offered, statusText: `YuE2 许可已由你确认${summary.version ? `（${summary.version}）` : ""}${summary.confirmed_at ? `，${formatPipelineTime(summary.confirmed_at)}` : ""}`, canConfirm: false, stale };
  if (summary.state === "missing" || !offered) return { applies: true, confirmed: false, offered: null, statusText: summary.message ?? "Agent 还没有提交 YuE2 官方许可条款", canConfirm: false, stale: false };
  return { applies: true, confirmed: false, offered, statusText: stale ? "许可条款刚更新，请刷新页面后再确认" : summary.message ?? YUE2_PENDING_TEXT, canConfirm: offered.state === "pending_confirmation" && !stale, stale };
}
