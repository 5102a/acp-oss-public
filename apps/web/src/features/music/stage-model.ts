import type { ChipTone, GrooveState } from "../../design-system/index.ts";
import { pipelineStageAwaitsUser } from "@acp/contract/pipeline";
import {
  normalizeStageState,
  type PaidConfirmation,
  type PipelineSong,
  type PipelineStage,
  type PipelineStageId,
  type PipelineStageState,
} from "./music-pipeline-client.ts";

/** Pipeline order and labels match the Runtime contract. */
export const PIPELINE_STAGES: ReadonlyArray<{ id: PipelineStageId; label: string }> = [
  { id: "creative_preflight", label: "创作预检" },
  { id: "generation", label: "歌曲生成" },
  { id: "mastering", label: "母带合成" },
  { id: "model_listening", label: "模型听审" },
  { id: "user_final", label: "用户试听定稿" },
  { id: "release_package", label: "发行打包" },
  { id: "release_authorized", label: "授权发行" },
  { id: "music_distribution", label: "音乐发行" },
  { id: "mv_confirm", label: "MV 确认" },
];

export const STAGE_STATE_LABEL: Record<PipelineStageState, string> = {
  done: "已完成",
  running: "进行中",
  waiting_user: "等你操作",
  blocked: "受阻",
  pending: "未开始",
  skipped: "已跳过",
};

export const STAGE_STATE_ORDER: readonly PipelineStageState[] = ["done", "running", "waiting_user", "blocked", "pending", "skipped"];

/**
 * Groove segment of one stage (ds-groove: done ivory, run teal with a glowing head, stall purple dashed, pending dotted). The groove has no orange or red
 * segment, so 「等你操作」 sits at the groove's head (run) and 「受阻」 shows as stalled; the words stay exact in each segment's accessible name. Unknown states are pending.
 */
export function stageGrooveState(state: unknown): GrooveState {
  switch (normalizeStageState(state)) {
    case "done": return "done";
    case "running": case "waiting_user": return "run";
    case "blocked": return "stall";
    default: return "pending";
  }
}

/** The status chip of one stage state: five fixed states (等你 / 进行中 / 可能停滞 / 已完成 / 失败) plus a neutral tag for 未开始 and 已跳过. */
export function stageChipTone(state: unknown): ChipTone {
  switch (normalizeStageState(state)) {
    case "done": return "done";
    case "running": return "run";
    case "waiting_user": return "decide";
    case "blocked": return "fail";
    default: return "neutral";
  }
}

/** Missing stages are pending; unknown ids from older payloads are ignored. */
export function orderedStages(stages: readonly PipelineStage[]): PipelineStage[] {
  const byId = new Map(stages.map((stage) => [stage.id, stage]));
  return PIPELINE_STAGES.map(({ id, label }) => {
    const stage = byId.get(id);
    return stage
      ? { ...stage, label: stage.label || label, state: normalizeStageState(stage.state) }
      : { id, label, state: "pending" as const, detail: "", updated_at: null, owner: "system" as const, last_progress_at: null, stalled: false };
  });
}

export function stageTooltip(stage: PipelineStage): string {
  const state = STAGE_STATE_LABEL[normalizeStageState(stage.state)];
  return `${stage.label}：${state}${stage.detail ? ` · ${stage.detail}` : ""}`;
}

export function stageOf(song: PipelineSong, id: PipelineStageId): PipelineStage | undefined {
  return song.stages.find((stage) => stage.id === id);
}

/** The stage that best describes where the song is now. */
export function currentStage(song: PipelineSong): PipelineStage {
  const ordered = orderedStages(song.stages);
  return ordered.find((stage) => stage.state === "waiting_user")
    ?? ordered.find((stage) => stage.state === "blocked")
    ?? ordered.find((stage) => stage.state === "running")
    ?? [...ordered].reverse().find((stage) => stage.state === "done")
    ?? ordered[0]!;
}

export type SongFilter = "all" | "needs_user" | "in_progress" | "done";
export const SONG_FILTERS: ReadonlyArray<{ id: SongFilter; label: string }> = [
  { id: "all", label: "全部" },
  { id: "needs_user", label: "需要我操作" },
  { id: "in_progress", label: "进行中" },
  { id: "done", label: "已完成" },
];

/** Completed = finalized by the user (用户试听定稿 done). Release packaging/authorization come later and do not reopen the song. */
export function songIsCompleted(song: PipelineSong): boolean {
  return stageOf(song, "user_final")?.state === "done";
}

export function matchesSongFilter(song: PipelineSong, filter: SongFilter): boolean {
  switch (filter) {
    case "needs_user": return song.needs_user;
    case "done": return !song.needs_user && songIsCompleted(song);
    case "in_progress": return !song.needs_user && !songIsCompleted(song);
    default: return true;
  }
}

/** The user can act on that stage now: it waits for the user, or (blocked by the agent's part) still offers the user's own page button. */
function awaitsUser(song: PipelineSong, id: PipelineStageId): boolean {
  const stage = stageOf(song, id);
  return song.needs_user && stage !== undefined && pipelineStageAwaitsUser(stage);
}

/** Songs whose 「用户试听定稿」 stage is waiting for the user. */
export function songsWaitingForListening(songs: readonly PipelineSong[]): PipelineSong[] {
  return songs.filter((song) => awaitsUser(song, "user_final"));
}

/**
 * Songs whose 「发行打包」 stage waits on page steps only the user can do (confirm the YuE2 license, listen to the whole song and re-confirm),
 * also while the agent fixes another finding of the same precheck.
 */
export function songsWaitingForReleaseSteps(songs: readonly PipelineSong[]): PipelineSong[] {
  return songs.filter((song) => awaitsUser(song, "release_package"));
}

/** Songs whose 「授权发行」 stage is waiting for the user (the release precheck passed; the package is not authorized yet). */
export function songsWaitingForAuthorization(songs: readonly PipelineSong[]): PipelineSong[] {
  return songs.filter((song) => awaitsUser(song, "release_authorized"));
}

/** Songs whose 「MV 确认」 stage is waiting for the user (an MV was proposed for the finalized version and nobody decided on it yet). */
export function songsWaitingForMV(songs: readonly PipelineSong[]): PipelineSong[] {
  return songs.filter((song) => awaitsUser(song, "mv_confirm"));
}

/**
 * Paid render cards no longer require page decisions. Keep this export for older
 * consumers; no state is an actionable user card under standing automation.
 */
export function actionableConfirmations(confirmations: readonly PaidConfirmation[]): PaidConfirmation[] {
  return [];
}

/** Historical pending cards remain visible as read-only queue information until CLI resume retires them. */
export function pendingRenderAuthorizations(confirmations: readonly PaidConfirmation[]): PaidConfirmation[] {
  return confirmations.filter(item => item.state === "pending");
}

export interface PaidConfirmationRow { key: string; title: string; mode: string; attempt: number; coins: number | null }

/** Contract: `estimate.per_item_coins` is one number (the CLI's recent-history average per item) or null. */
export function paidConfirmationRows(confirmation: PaidConfirmation): PaidConfirmationRow[] {
  const per = confirmation.estimate.per_item_coins;
  return confirmation.items.map((item) => ({
    key: item.item_key, title: item.title, mode: PAID_MODE_LABEL[item.mode] ?? item.mode, attempt: item.attempt, coins: typeof per === "number" ? per : null,
  }));
}

const PAID_MODE_LABEL: Record<string, string> = { new: "新作", revise: "返修" };

export function paidConfirmationTotal(confirmation: PaidConfirmation): number | null {
  const { total_coins } = confirmation.estimate;
  if (typeof total_coins === "number") return total_coins;
  const per = confirmation.estimate.per_item_coins;
  return typeof per === "number" ? per * confirmation.items.length : null;
}

export function formatCoins(value: number | null): string {
  if (value === null) return "—";
  return Number.isInteger(value) ? String(value) : value.toFixed(2);
}

export function formatPipelineTime(value: string | null | undefined): string {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false });
}

const VERDICT_LABEL: Record<string, string> = {
  pass: "通过", passed: "通过", accept: "通过", accepted: "通过", approve: "通过", approved: "通过", ok: "通过",
  fail: "否决", failed: "否决", reject: "否决", rejected: "否决", veto: "否决",
  revise: "需返修", needs_revision: "需返修", revision: "需返修",
  inconclusive: "待复核", unknown: "待复核", needs_review: "待复核", needs_human: "待你判断", pending_recheck: "双模型复核中",
};

export function verdictLabel(verdict: string | null | undefined): string {
  if (!verdict) return "暂无";
  return VERDICT_LABEL[verdict.toLowerCase()] ?? verdict;
}

export function verdictTone(verdict: string | null | undefined): "ok" | "bad" | "warn" | "none" {
  if (!verdict) return "none";
  const label = VERDICT_LABEL[verdict.toLowerCase()];
  return label === "通过" ? "ok" : label === "否决" ? "bad" : "warn";
}

export function lyricsVerdictLabel(verdict: string | null | undefined): string {
  switch (verdict) {
    case "pass": return "歌词核验通过";
    case "failed": return "歌词存在差异";
    case "inconclusive": return "歌词待复核";
    case "needs_human": return "歌词有行需你判断";
    case "pending_recheck": return "歌词双模型复核中";
    case null: case undefined: case "": return "尚未核验";
    default: return verdict;
  }
}

/** Display text for findings / gaps / warnings / low dimensions, which may be strings or small objects. */
export function noteText(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (value && typeof value === "object") {
    const item = value as Record<string, unknown>;
    const name = item.dimension ?? item.name ?? item.label ?? item.id ?? item.key;
    const message = item.message ?? item.detail ?? item.reason ?? item.note ?? item.text;
    const score = typeof item.score === "number" ? item.score : null;
    const parts = [
      typeof name === "string" ? name : null,
      score !== null ? `${score}${typeof item.max === "number" ? `/${item.max}` : ""}` : null,
    ].filter(Boolean).join(" ");
    if (typeof message === "string" && message) return parts ? `${parts}：${message}` : message;
    if (parts) return parts;
    if (typeof item.code === "string") return item.code;
    try { return JSON.stringify(value); } catch { return String(value); }
  }
  return String(value);
}
