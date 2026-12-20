/**
 * The pure parts of the autopilot pages (docs/plans/production-autopilot-20261111.md section 12): the words and tones of a production's states, the sentence under the estimate, the
 * card a waiting production shows (who has to act and with which button), and where its run page is. Nothing here reads or writes anything.
 */
import type {
  AutopilotCaps, AutopilotEstimate, AutopilotEstimateItem, AutopilotProductionState, AutopilotProductionSummary, AutopilotProductionView, AutopilotStepState, AutopilotWaitingKind,
} from "@acp/contract/autopilot";
import { productionHref, type StateTone, type StepBarModel } from "../sop-wizard-model.ts";

export const AUTOPILOT_STATE_LABELS: Record<AutopilotProductionState, string> = {
  draft: "待确认开工", queued: "排队中", running: "进行中", waiting_user: "等你", waiting_agent: "等 Agent", blocked: "受阻", paused: "已暂停",
  delivered: "交付包已就绪", completed: "已完成", failed: "已结束",
};
export const AUTOPILOT_STATE_TONES: Record<AutopilotProductionState, StateTone> = {
  draft: "decide", queued: "run", running: "run", waiting_user: "decide", waiting_agent: "stall", blocked: "fail", paused: "neutral", delivered: "done", completed: "done", failed: "fail",
};
export const AUTOPILOT_STEP_LABELS: Record<AutopilotStepState, string> = {
  not_started: "未开始", running: "进行中", waiting_user: "等你", waiting_agent: "等 Agent", blocked: "受阻", done: "完成", skipped: "跳过",
};

/** The same step bar before the MV / drama run exists; selecting a step only reads its jobs. */
export function autopilotStepBar(view: Pick<AutopilotProductionView, "steps">, requested?: string | null): StepBarModel {
  const { steps } = view;
  const active = steps.findIndex(step => ["running", "waiting_user", "waiting_agent", "blocked"].includes(step.state));
  const pending = steps.findIndex(step => step.state === "not_started");
  const liveIndex = active >= 0 ? active : pending >= 0 ? pending : steps.length - 1;
  const live = steps[liveIndex]!;
  const picked = steps.findIndex(step => step.id === requested);
  const current = steps[picked >= 0 && picked <= liveIndex ? picked : liveIndex]!.id;
  return {
    items: steps.map((step, index) => ({ value: step.id, label: step.label, summary: AUTOPILOT_STEP_LABELS[step.state],
      lock: step.state === "waiting_user", disabled: index > liveIndex, title: index > liveIndex ? `先完成「${live.label}」` : undefined })),
    done: steps.filter(step => step.state === "done" || step.state === "skipped").map(step => step.id),
    current, live: current === live.id ? undefined : live.id,
  };
}
export const autopilotIsFinal = (state: AutopilotProductionState): boolean => state === "completed" || state === "failed";
/** The page polls a production until it is over; a paused one is read again when the user resumes it. */
export const autopilotPollMs = (state: AutopilotProductionState): number | null => (autopilotIsFinal(state) ? null : 3_000);

/** The early page of a production whose run is not built yet (sop-wizard-model.ts ProductionLink `production`). */
export const apHref = (productionId: string): string => productionHref({ kind: "production", productionId });

/**
 * Where the production's run page is, once the run exists: a drama run as soon as the production names it; an MV once its storyboard step has begun (before that the MV is still being
 * cast and planned, which the early page shows). Null while only the early page can show it.
 */
export function runHrefOf(view: Pick<AutopilotProductionView, "kind" | "refs" | "steps"> & Partial<Pick<AutopilotProductionView, "brief">>): string | null {
  if (view.brief?.kind === "mv" && view.brief.flow_version === "script_first") return null;
  if (view.kind === "drama") return view.refs.project_id && view.refs.sop_run_id ? productionHref({ kind: "drama", projectId: view.refs.project_id, runId: view.refs.sop_run_id }) : null;
  const storyboard = view.steps.find(step => step.id === "storyboard");
  const castReview = view.steps.some(step => step.id === "cast" && step.jobs.some(job => job.id === "cast.confirm"));
  if (!view.refs.song_id || !view.refs.aspect || !storyboard || storyboard.state === "not_started" && !castReview) return null;
  return productionHref({ kind: "mv", songId: view.refs.song_id, aspect: view.refs.aspect });
}
/** The production that drives the run a page shows (the newest one that has not ended wins; an ended one is shown only when it is the only one). */
export function productionOfRun(list: readonly AutopilotProductionSummary[], link: { kind: "drama"; projectId: string; runId: string } | { kind: "mv"; songId: string; aspect: "9:16" | "16:9" }): string | null {
  const mine = list.filter(item => link.kind === "drama" ? item.kind === "drama" && item.refs.project_id === link.projectId && item.refs.sop_run_id === link.runId
    : item.kind === "mv" && item.refs.song_id === link.songId && item.refs.aspect === link.aspect);
  const open = mine.filter(item => !autopilotIsFinal(item.state));
  const pool = open.length ? open : mine;
  return [...pool].sort((a, b) => b.updated_at.localeCompare(a.updated_at))[0]?.production_id ?? null;
}

export function elapsedText(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return "不到 1 分钟";
  if (minutes < 60) return `${minutes} 分钟`;
  const hours = Math.floor(minutes / 60), rest = minutes % 60;
  return rest ? `${hours} 小时 ${rest} 分钟` : `${hours} 小时`;
}

const coinsText = (low: number | null, high: number | null): string | null => {
  if (low === null && high === null) return null;
  const round = (value: number): string => String(Math.round(value * 100) / 100);
  return low !== null && high !== null && low !== high ? `约 ${round(low)}–${round(high)} 币` : `约 ${round(high ?? low!)} 币`;
};

/** 「开工后最多会花：模型调用 ≤40 次；关键帧 ≤12 张，约 a–b 币。确认分镜时还会单独给出视频生成的报价。估算，不是报价。」 */
export function estimateLine(estimate: AutopilotEstimate): string {
  const parts: string[] = [`模型调用 ≤${estimate.caps.model_calls} 次`];
  const keyframes = estimate.items.find(item => item.id === "keyframes");
  if (estimate.caps.keyframes > 0) { const coins = keyframes ? coinsText(keyframes.coins_low, keyframes.coins_high) : null; parts.push(`${keyframes?.label.startsWith("人物、场景与分镜图") ? "人物、场景与分镜图" : "关键帧"} ≤${estimate.caps.keyframes} 张${coins ? `，${coins}` : ""}`); }
  if (estimate.caps.rh_coin_ceiling !== null) parts.push(`本集云端预算上限 ${estimate.caps.rh_coin_ceiling} 币（超过会停下来等你加预算）`);
  const video = estimate.items.some(item => item.id === "video") ? "确认分镜时还会单独给出视频生成的报价。" : "";
  return `开工后最多会花：${parts.join("；")}。${video}${referenceLine(estimate)}${estimate.disclaimer}`;
}

/** Said of an item that is only a reference: it caps nothing and the button does not confirm it. */
export const REFERENCE_WHERE = "仅供参考，不在这次确认里";
/** An item that is a reference (the drama's receipt-based cost of one episode): no count of its own, confirmed nowhere. */
export const isReferenceItem = (item: Pick<AutopilotEstimateItem, "confirmed_at" | "count">): boolean => item.confirmed_at === "later" && item.count === 0;
/** 「参考：一集 60 秒按历史回执的云端费用约 a–b 币（仅供参考，不在这次确认里）。」, and a word when the budget the user entered is below it (the shots would stop for a raise). */
function referenceLine(estimate: AutopilotEstimate): string {
  const item = estimate.items.find(isReferenceItem), coins = item ? coinsText(item.coins_low, item.coins_high) : null;
  if (!item || !coins) return "";
  const ceiling = estimate.caps.rh_coin_ceiling, low = item.coins_low;
  const short = ceiling !== null && low !== null && ceiling < low ? "预算低于这个参考，做到镜头视频前多半会停下来等你加预算。" : "";
  return `${item.label}${coins}（${REFERENCE_WHERE}）。${short}`;
}

const WHERE: Record<string, string> = { start: "开工时确认", storyboard: "确认分镜时给报价", later: "之后单独确认" };
export interface EstimateRow { id: string; label: string; count: string; coins: string; where: string; basis: string }
export function estimateRows(estimate: AutopilotEstimate): EstimateRow[] {
  const unit = { model_call: "次", image: "张", coin: "币" } as const;
  return estimate.items.map(item => ({ id: item.id, label: item.label, count: item.confirmed_at === "start" ? `≤${item.count} ${unit[item.unit]}` : "—", coins: coinsText(item.coins_low, item.coins_high) ?? "—",
    where: isReferenceItem(item) ? REFERENCE_WHERE : WHERE[item.confirmed_at] ?? item.confirmed_at, basis: item.basis }));
}

/** The step a 「再来一轮」 is about: the step of the newest job row (the same rule the driver uses to remember it). */
export function retryStepOf(view: Pick<AutopilotProductionView, "steps">): string | null {
  let best: { at: string; step: string } | null = null;
  for (const step of view.steps) for (const job of step.jobs) if (job.started_at && (!best || job.started_at >= best.at)) best = { at: job.started_at, step: step.id };
  return best?.step ?? null;
}

export type CardAction =
  | { kind: "confirm_start" }
  | { kind: "raise"; caps: AutopilotCaps }
  | { kind: "retry_round"; step: string }
  | { kind: "link"; href: string; label: string }
  | { kind: "none" };
export interface WaitingCard {
  waitingKind: AutopilotWaitingKind;
  tone: "decide" | "agent" | "reconcile" | "environment";
  title: string;
  body: string;
  /** What the buttons do, one line under the body (the totals 加预算 would set; what 再来一轮 and 结束 mean). */
  detail: string | null;
  /** The card offers 结束 next to its other button: the production cannot go on without the user, and ending it is one of the two choices. */
  canEnd: boolean;
  /** Needs the user's own credential (the lock and 「只供你本人」). */
  humanOnly: boolean;
  action: CardAction;
  /** What the Agent can run, folded under 「给 Agent 的命令」. */
  command: string | null;
  estimate: AutopilotEstimate | null;
}

/** What 加预算 would change, one phrase per limit that goes up: the totals now in force (the spend line's caps) against the totals the click sends. */
export function raiseChanges(view: Pick<AutopilotProductionView, "spend"> & Partial<Pick<AutopilotProductionView, "brief">>, caps: AutopilotCaps): string[] {
  const out: string[] = [], now = view.spend, ceiling = now.rh_coins?.ceiling ?? null;
  if (caps.model_calls !== now.model_calls.cap) out.push(`模型调用上限 ${now.model_calls.cap} → ${caps.model_calls} 次`);
  if (caps.keyframes !== now.keyframes.cap) out.push(`${view.brief?.kind === "mv" && view.brief.flow_version === "script_first" ? "人物、场景与分镜图" : "关键帧"}上限 ${now.keyframes.cap} → ${caps.keyframes} 张`);
  if (caps.rh_coin_ceiling !== null && caps.rh_coin_ceiling !== ceiling) out.push(`云端预算上限 ${ceiling === null ? "无" : ceiling} → ${caps.rh_coin_ceiling} 币`);
  return out;
}

/** What the production waits for, as one card. A production that waits for nobody has none. */
export function waitingCardOf(view: AutopilotProductionView): WaitingCard | null {
  const waiting = view.waiting;
  if (!waiting) return null;
  const base = { waitingKind: waiting.kind, command: waiting.command, estimate: waiting.estimate, detail: null as string | null, canEnd: false };
  switch (waiting.kind) {
    case "confirm_start":
      return { ...base, tone: "decide", title: "确认费用并开工", body: waiting.estimate ? estimateLine(waiting.estimate) : waiting.label, humanOnly: true, action: { kind: "confirm_start" } };
    case "raise_budget": {
      const changes = waiting.estimate ? raiseChanges(view, waiting.estimate.caps) : [];
      return { ...base, tone: "decide", title: "预算用完了，等你加预算", body: waiting.label, humanOnly: true, action: waiting.estimate ? { kind: "raise", caps: waiting.estimate.caps } : { kind: "none" },
        detail: changes.length ? `点「加预算」会改成：${changes.join("；")}。` : null };
    }
    case "retry_round": {
      const step = retryStepOf(view), label = step ? view.steps.find(item => item.id === step)?.label ?? null : null;
      return { ...base, tone: "decide", title: label ? `「${label}」这一步这一轮没有做成，等你决定` : "这一步这一轮没有做成，等你决定", body: waiting.label, humanOnly: true, canEnd: true, action: step ? { kind: "retry_round", step } : { kind: "none" },
        detail: "再来一轮：这一步重新做一轮（每轮最多 3 次尝试，不超过已确认的额度）。结束：不再往下做，已经生成的东西还在，已花的费用不退。" };
    }
    case "singer_image":
      return { ...base, tone: "decide", title: "等你确认歌手形象", body: waiting.label, humanOnly: false, action: waiting.href ? { kind: "link", href: waiting.href, label: "去歌手库" } : { kind: "none" } };
    case "human_gate":
      return { ...base, tone: "decide", title: "等你确认", body: waiting.label, humanOnly: false, action: waiting.href ? { kind: "link", href: waiting.href, label: "去确认" } : { kind: "none" } };
    case "agent":
      return { ...base, tone: "agent", title: "等 Agent 继续", body: waiting.label, humanOnly: false, action: { kind: "none" } };
    case "reconcile":
      return { ...base, tone: "reconcile", title: "结果未知，正在只读对账", body: waiting.label, humanOnly: false, action: { kind: "none" } };
    case "environment":
      return { ...base, tone: "environment", title: waiting.cap ? "已到系统上限，加不了预算了" : "需要处理环境问题", body: waiting.label, humanOnly: false, canEnd: Boolean(waiting.cap), action: { kind: "none" } };
  }
}

/** What a finished drama shows instead of a waiting card: the delivery is done, and where the cut and the manifest are. */
export interface DoneCard { title: string; body: string; href: string; label: string }
export function doneCardOf(view: Pick<AutopilotProductionView, "kind" | "state" | "refs">): DoneCard | null {
  if (view.kind !== "drama" || view.state !== "completed" || !view.refs.project_id || !view.refs.sop_run_id) return null;
  return { title: "交付完成", body: "整集成片和交付清单都在「交付」这一步，可以打开或下载。平台草稿和正式发布由你在平台上操作，页面不替你提交。",
    href: productionHref({ kind: "drama", projectId: view.refs.project_id, runId: view.refs.sop_run_id }, "delivery"), label: "查看交付" };
}

/** The line under the title of the panel: state, round, time. */
export function panelSummary(view: AutopilotProductionView): string {
  const parts = [AUTOPILOT_STATE_LABELS[view.state]];
  if (view.round > 1) parts.push(`第 ${view.round} 轮`);
  if (view.state !== "draft") parts.push(`已用时 ${elapsedText(view.elapsed_ms)}`);
  return parts.join(" · ");
}
export function spendLine(view: Pick<AutopilotProductionView, "spend"> & Partial<Pick<AutopilotProductionView, "brief">>): string {
  const parts = [`模型调用 ${view.spend.model_calls.used} / ${view.spend.model_calls.cap}`];
  if (view.spend.keyframes.cap > 0) parts.push(`${view.brief?.kind === "mv" && view.brief.flow_version === "script_first" ? "人物、场景与分镜图" : "关键帧"} ${view.spend.keyframes.used} / ${view.spend.keyframes.cap}`);
  if (view.spend.rh_coins) parts.push(`云端 ${Math.round(view.spend.rh_coins.used * 100) / 100} / ${view.spend.rh_coins.ceiling} 币`);
  return parts.join(" · ");
}
/** The command a user can hand to an Agent to look at the production: the only copy command the page keeps for an autopilot production. */
export const autopilotCommand = (productionId: string): string => `acp autopilot get ${productionId}`;

