/**
 * Pure display model of the song production view (docs/product-spec.md section 1.6 / 1.9 / 5.2 / 7.2): wording, the 确认定稿 gate, the hand-over
 * notice and the song-list badge. No React, no requests. The Runtime owns every count and decision; this only words them.
 *
 * The two numbers below are the contract's (song-production.ts SONG_ROUND_RENDER_CAP, lyrics-fidelity.ts LYRICS_PRONUNCIATION_MIN_MATCH), named for the page.
 */
import { LYRICS_PRONUNCIATION_MIN_MATCH } from "@acp/contract/music/lyrics-fidelity";
import { SONG_ROUND_RENDER_CAP } from "@acp/contract/music/song-production";
import type {
  PipelineProduction,
  PipelineProductionCheck,
  PipelineProductionVersion,
  PipelineRejectReason,
  PipelineSong,
} from "./music-pipeline-client.ts";

export const ROUND_RENDER_CAP = SONG_ROUND_RENDER_CAP;
export const PRONUNCIATION_BAR = LYRICS_PRONUNCIATION_MIN_MATCH;
/** The five reasons of a 不认可, in the order the chips show them. */
export const REJECT_REASONS: ReadonlyArray<{ id: PipelineRejectReason; label: string }> = [
  { id: "feel", label: "感觉" }, { id: "rhythm", label: "节奏" }, { id: "melody", label: "旋律" }, { id: "pronunciation", label: "歌词发音" }, { id: "other", label: "其他" },
];
export const REJECT_FORM_HINT = "不认可会开启新一轮（最多 3 次渲染），只有你能开";
export const REJECT_REASON_REQUIRED = "请至少选一个不认可的原因";

/** Selecting / unselecting one chip; the result keeps the canonical order and never holds a duplicate. */
export function toggleRejectReason(selected: readonly PipelineRejectReason[], reason: PipelineRejectReason): PipelineRejectReason[] {
  const next = new Set(selected);
  if (next.has(reason)) next.delete(reason); else next.add(reason);
  return REJECT_REASONS.map((item) => item.id).filter((id) => next.has(id));
}

/** Null when the reasons may be sent; the Chinese message otherwise (a 不认可 needs at least one reason, the sentence stays optional). */
export function rejectReasonsError(selected: readonly PipelineRejectReason[]): string | null {
  return selected.length > 0 ? null : REJECT_REASON_REQUIRED;
}

export const rejectReasonLabels = (reasons: readonly PipelineRejectReason[]): string => reasons.map((id) => REJECT_REASONS.find((item) => item.id === id)?.label ?? id).join("、");

// ---------------------------------------------------------------------------
// Wording
// ---------------------------------------------------------------------------
/** "87.5%"; never rounds up (0.8999 reads 89.9%, so a version under the bar never looks like it reached 90%). */
export function formatMatchRate(rate: number | null | undefined): string {
  if (rate === null || rate === undefined || !Number.isFinite(rate)) return "—";
  return `${Math.floor(rate * 1000 + 1e-6) / 10}%`;
}

/** Coins as a short number; "—" when the Runtime does not know. */
export function formatCoins(coins: number | null | undefined): string {
  return coins === null || coins === undefined || !Number.isFinite(coins) ? "—" : String(Math.round(coins * 100) / 100);
}

/** "本轮已用 2/3 · 累计 240 币" (unknown coins: "累计 — 币"). */
export function usageText(view: PipelineProduction): string {
  return `本轮已用 ${view.renders_in_round}/${view.render_cap} · 累计 ${formatCoins(view.coins_total)} 币`;
}

export const PRODUCTION_STATE_WORDS: Readonly<Record<PipelineProduction["state"], string>> = {
  needs_freeze: "等写词评审冻结歌词",
  ready_to_render: "可以渲染下一版",
  rendering: "渲染中",
  checking: "发音检查中",
  needs_rework: "需要重新渲染",
  post_production: "后期处理中（母带 / MP3）",
  failed: "制作失败：没有满足2–5分钟的版本",
  awaiting_user: "等你试听并决定",
  finalized: "已定稿",
};
export const OWNER_LABEL: Readonly<Record<PipelineProduction["next"]["owner"], string>> = { user: "你", agent: "Agent", system: "系统" };
/** Status chip tone of who acts next: you = 等你 (decide), the Agent = 进行中 (run), the system = a neutral tag. */
export const OWNER_CHIP_TONE: Readonly<Record<PipelineProduction["next"]["owner"], "decide" | "run" | "neutral">> = { user: "decide", agent: "run", system: "neutral" };

export const regionLabel = (region: PipelineProductionVersion["region"]): string => region === "international" ? "国际站" : region === "cn" ? "国内站" : "站点未记录";
/** "国际站（国际站优先）" / "国内站（国际站超时，改用国内站）" / "国内站" when the Runtime gave no reason. */
export function siteText(version: PipelineProductionVersion): string {
  return version.site_reason ? `${regionLabel(version.region)}（${version.site_reason}）` : regionLabel(version.region);
}

const VERDICT_WORDS = { pass: "达标", failed: `未达标（需 ≥${Math.round(PRONUNCIATION_BAR * 100)}%）`, inconclusive: "没听清，无法判定" } as const;
/** One line about a version's local pronunciation check. */
export function checkText(check: PipelineProductionCheck | null): string {
  if (check?.kind === 'instrumental') {
    if (check.state === 'running') return '器乐语音检查中…';
    if (check.state === 'failed') return `器乐语音检查失败：${check.error?.message ?? '请重试'}`;
    return check.verdict === 'pass' ? '未识别到歌词；哼唱与人声音色仍需试听核对' : '识别到疑似语音，需试听核对';
  }
  if (!check) return "发音检查：还没开始";
  if (check.state === "running") return "发音检查中…";
  if (check.state === "failed") return `发音检查没有完成${check.error?.message ? `：${check.error.message}` : ""}`;
  const verdict = check.verdict ? VERDICT_WORDS[check.verdict] : "";
  return `发音匹配 ${formatMatchRate(check.match_rate)}${verdict ? ` · ${verdict}` : ""}`;
}

// ---------------------------------------------------------------------------
// Versions and the hand-over
// ---------------------------------------------------------------------------
/** The versions of the current round, oldest first. */
export function roundVersions(view: PipelineProduction): PipelineProductionVersion[] {
  return view.versions.filter((version) => version.round === view.round).sort((a, b) => a.created_at.localeCompare(b.created_at));
}

/** The production entry of a version id; a mastered version maps to the render it was derived from. */
export function productionVersionFor(view: PipelineProduction, versionId: string | null | undefined): PipelineProductionVersion | null {
  if (!versionId) return null;
  return view.versions.find((version) => version.version_id === versionId) ?? view.versions.find((version) => version.master_version_id === versionId) ?? null;
}

export interface FinalizeGate {
  allowed: boolean;
  /** Why 确认定稿 is off; null when allowed. */
  reason: string | null;
  /** Local pronunciation match of the listened version, when the Runtime measured it. */
  matchRate: number | null;
  /** "达标版" / "最优版：3 次都未到 90%" when the listened version is the one handed to the user. */
  badge: string | null;
}

export const HANDOVER_BADGE = { pass: "达标版", best_of: "最优版：3 次都未到 90%" } as const;

/**
 * 确认定稿 is on only for the version handed to the user (a version at or above the bar, or the best of 3 after the cap). Without a production view,
 * for a song with no round yet (made before rounds existed) or one already finalized, the flow is the one the page always had.
 */
export function finalizeGate(view: PipelineProduction | null | undefined, candidateVersionId: string | null | undefined): FinalizeGate {
  if (!view) return { allowed: true, reason: null, matchRate: null, badge: null };
  const own = productionVersionFor(view, candidateVersionId);
  const matchRate = own?.check?.match_rate ?? null;
  const handedOver = view.handover && own && view.handover.version_id === own.version_id ? view.handover : null;
  const badge = handedOver ? view.freeze?.brief.kind === 'instrumental' ? '器乐试听版' : HANDOVER_BADGE[handedOver.kind] : null;
  if (view.round < 1 || view.finalized_version_id) return { allowed: true, reason: null, matchRate, badge };
  if (handedOver && view.state === "post_production") return { allowed: false, reason: "后期还在做（母带和 MP3），做完再试听定稿", matchRate, badge };
  if (handedOver) return { allowed: true, reason: null, matchRate, badge };
  const reason = view.handover
    ? "交给你的是本轮的另一个版本，这一版暂不能定稿"
    : `还没有交给你的版本，暂不能定稿：${view.freeze?.brief.kind === 'instrumental' ? view.next.action : PRODUCTION_STATE_WORDS[view.state]}`;
  return { allowed: false, reason, matchRate, badge };
}

/** "等 Agent 接手" and the line the user pastes to the agent; null while the agent already works on it or when the user has to act. */
export function agentHandoff(view: PipelineProduction | null | undefined, fallbackTitle: string): { text: string; line: string } | null {
  if (!view || view.next.owner !== "agent") return null;
  const decided = view.state === "finalized" || (["user_reject", "user_request"].includes(view.round_opened?.by ?? "") && view.renders_in_round === 0 && view.renders_in_flight === 0);
  if (!decided) return null;
  return { text: "等 Agent 接手", line: `继续做歌：${view.title.trim() || fallbackTitle}` };
}

// ---------------------------------------------------------------------------
// Song list badge (spec 5.2: "已用 n/上限")
// ---------------------------------------------------------------------------
export interface SongRowBadge { text: string; tone: "done" | "running" | "waiting"; title: string }

/** "2/3 · 匹配 87.5%" for a song in production; null once finalized or before the first round. */
export function songRowBadge(view: PipelineProduction | null | undefined): SongRowBadge | null {
  if (!view || view.round < 1 || view.state === "finalized" || view.finalized_version_id) return null;
  if (view.freeze?.brief.kind === 'instrumental') return { text: `${view.renders_in_round}/${view.render_cap} · 纯音乐`, tone: view.handover ? 'waiting' : 'running', title: '纯音乐不使用发音匹配率；器乐表现与哼唱风险待试听核对' };
  const rates = roundVersions(view).map((version) => version.check?.match_rate).filter((rate): rate is number => typeof rate === "number");
  const rate = view.handover?.match_rate ?? (rates.length ? Math.max(...rates) : null);
  return {
    text: `${view.renders_in_round}/${view.render_cap} · 匹配 ${formatMatchRate(rate)}`,
    tone: view.handover ? (view.handover.kind === "pass" ? "done" : "waiting") : "running",
    title: `第 ${view.round} 轮已用 ${view.renders_in_round} 次渲染（上限 ${view.render_cap}）；匹配率取本轮最高的一版`,
  };
}

export const songIsFinalized = (song: PipelineSong): boolean => song.stages.some((stage) => stage.id === "user_final" && stage.state === "done");

// ---------------------------------------------------------------------------
// Bounded fetching of the list badges (one GET per song, never more than MAX_ROW_FETCH rows per pass)
// ---------------------------------------------------------------------------
export const MAX_ROW_FETCH = 24;
export const ROW_FETCH_PARALLEL = 4;
const ROW_REFETCH_ACTIVE_MS = 15_000;
const ROW_LOADING_TIMEOUT_MS = 30_000;
export interface ProductionCacheEntry { updated_at: string; fetched_at: number; view: PipelineProduction | null; loading: boolean }

const ACTIVE_STATES: ReadonlySet<PipelineProduction["state"]> = new Set(["rendering", "checking", "post_production"]);

/**
 * Which listed songs need a production fetch now: never fetched; the song changed (its `updated_at` moved); a render / check is still under way and the
 * last read is older than 15 s. Finalized songs and songs whose fetch is still running are skipped. At most `max` ids, in list order.
 */
export function planRowFetches(songs: readonly PipelineSong[], cache: ReadonlyMap<string, ProductionCacheEntry>, now: number, max = MAX_ROW_FETCH): string[] {
  const ids: string[] = [];
  for (const song of songs) {
    if (ids.length >= max) break;
    if (songIsFinalized(song)) continue;
    const entry = cache.get(song.song_id);
    const stale = !entry
      || (entry.loading ? now - entry.fetched_at > ROW_LOADING_TIMEOUT_MS
        : entry.updated_at !== song.updated_at || (entry.view !== null && ACTIVE_STATES.has(entry.view.state) && now - entry.fetched_at >= ROW_REFETCH_ACTIVE_MS));
    if (stale) ids.push(song.song_id);
  }
  return ids;
}
