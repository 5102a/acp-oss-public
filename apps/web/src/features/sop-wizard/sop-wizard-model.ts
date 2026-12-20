/**
 * Pure helpers of the unified step-by-step SOP pages (docs/product-spec.md section 11): the screen model shared by the drama and the MV wizard (steps, header line,
 * footer, read-only banner), the index rows, the deep links, the rollback dialog and its decision body, and the new-production hand-over text. No React, no network:
 * the components call these and tests/web-sop-wizard-model.test.ts covers them. Every user-facing text is Chinese.
 */
import {
  DRAMA_WIZARD_STEPS, DramaSopDecideRequest, dramaWizardTargetStage,
  type DramaSopRevisePreview, type DramaSopWizardView, type DramaWizardStepId, type SopWizardBlocker, type SopWizardIndexItem, type SopWizardJob, type SopWizardNextAction,
  type SopWizardOwner, type SopWizardSite, type SopWizardStepState,
} from "@acp/contract/sop";
import type { PipelineJob } from "@acp/contract/pipeline";
import type { StepItem } from "../../design-system/index.ts";
import { HUMAN_ONLY_MESSAGE } from "../../human-only.ts";
import { RECORDED_DECISION_LABEL, userBlockerMessage, userLabel, type DecisionVerdict } from "./sop-wizard-copy.ts";

export type { SopWizardOwner, SopWizardSite, SopWizardStepState };

// ---- vocabulary -------------------------------------------------------------------------------------------------------------------------------
export const OWNER_LABELS: Record<SopWizardOwner, string> = { user: "你", agent: "Agent", system: "系统" };
export const SITE_LABELS: Record<SopWizardSite, string> = { international: "国际站", cn: "国内站", local: "本机" };
export const STEP_STATE_LABELS: Record<SopWizardStepState, string> = {
  not_started: "未开始", running: "进行中", waiting_user: "等你", stalled: "可能停滞", failed: "失败", done: "已完成", needs_redo: "需重做", canceled: "已取消",
};
export type StateTone = "decide" | "run" | "stall" | "done" | "fail" | "neutral";
export const STEP_STATE_TONES: Record<SopWizardStepState, StateTone> = {
  not_started: "neutral", running: "run", waiting_user: "decide", stalled: "stall", failed: "fail", done: "done", needs_redo: "neutral", canceled: "neutral",
};
/** The short line a step shows on the bar while the Runtime has no summary for it. */
const STATE_SUMMARIES: Record<SopWizardStepState, string> = {
  not_started: "未开始", running: "进行中", waiting_user: "等你确认", stalled: "可能停滞", failed: "失败", done: "已完成", needs_redo: "需重做", canceled: "已取消",
};
export const ownerLabel = (owner: SopWizardOwner): string => OWNER_LABELS[owner];

// ---- the shared screen model ------------------------------------------------------------------------------------------------------------------
export interface WizardStepView {
  id: string;
  /** 1-based position on the bar. */
  index: number;
  label: string;
  /** Who acts on the step now (see actingOwner). */
  owner: SopWizardOwner;
  /** A hard gate: only the user's own click lets the run go on (the bar shows a lock). */
  humanGate: boolean;
  state: SopWizardStepState;
  summary: string;
  /** 「本步第 n 次（最多 m 次）」; null where the step has no counter (nothing is invented). */
  attempt: { n: number; max: number } | null;
  blockers: SopWizardBlocker[];
  nextAction: SopWizardNextAction;
  /** The primary button text when the user decides here: 「确认角色与场景」. */
  decisionLabel: string | null;
  jobs: PipelineJob[];
  /** Where each job ran, by job id (国际站 / 国内站 / 本机); a missing id has no mark. */
  jobSites: Record<string, SopWizardSite | null>;
  /** The user's decision at a human gate as the Runtime recorded it (drama A1 / E1); null where the step has none. */
  decision?: StepDecisionView | null;
  /** Replaces the state word on the step chip (an MV run the user ended reads 已结束, not 已取消). */
  stateLabel?: string;
}
export interface StepDecisionView { status: "none" | "pending" | "approved" | "rejected" | "adjudication"; decidedAt: string | null }
export interface WizardRunView {
  kind: "drama" | "mv";
  title: string;
  subtitle: string;
  /** 「本集」 / 「本次」 in the coins line. */
  unit: string;
  steps: WizardStepView[];
  /** 0-based index of the step the run is on (steps after it cannot be opened). */
  liveIndex: number;
  spentCoins: number | null;
  ceilingCoins: number | null;
  /** An estimate of the whole run (marked 估算 on the page), when there is no ceiling to show. */
  estimateCoins: number | null;
  elapsedMs: number | null;
  rollbackTargets: string[];
  historyCount: number | null;
  /** A run that was stopped or ended: nothing can be decided any more. */
  ended: string | null;
}

/** Steps after the live one cannot be opened; the live one and every earlier one can. */
export const stepSelectable = (run: Pick<WizardRunView, "liveIndex">, index: number): boolean => index >= 0 && index <= run.liveIndex;
/** The verdict of a decision the Runtime recorded on the current version (the Agent has not moved on yet), else null. */
export function recordedVerdict(step: Pick<WizardStepView, "decision">): DecisionVerdict | null {
  const status = step.decision?.status;
  return status === "approved" || status === "rejected" ? status : null;
}
/**
 * Who acts now: the user while the step waits for them; the Agent once the user's decision is recorded; for a step that needs redoing the actor of its next action (the
 * rollback reason is the user's own, the redo is the Agent's); the step's own owner otherwise, except that a user step that is only being produced is the Agent's work.
 */
export function actingOwner(step: Pick<WizardStepView, "owner" | "state"> & Partial<Pick<WizardStepView, "nextAction" | "decision">>): SopWizardOwner {
  if (step.state === "waiting_user") return "user";
  if (recordedVerdict({ decision: step.decision })) return "agent";
  if ((step.state === "needs_redo" || step.state === "not_started") && step.nextAction && step.nextAction.actor !== "none") return step.nextAction.actor;
  if (step.owner === "user" && ["running", "stalled", "failed"].includes(step.state)) return "agent";
  return step.owner;
}
/** The run with one step replaced (the page overlays what the checkpoint itself says on top of the Runtime's view). */
export const withStep = (run: WizardRunView, index: number, step: WizardStepView): WizardRunView => ({ ...run, steps: run.steps.map((item, at) => at === index ? step : item) });
/** A step that waits for a user ruling which is not the checkpoint form (a review dispute, a cannot-judge): the page points at the existing ruling screen. */
export function isAdjudication(step: Pick<WizardStepView, "state" | "decision" | "humanGate">): boolean {
  if (step.state !== "waiting_user") return false;
  // A step without a checkpoint form that waits for the user can only be waiting for a ruling; a gate step says so through its decision.
  return step.decision?.status === "adjudication" || !step.humanGate;
}
/** The step as it reads once the user's decision at its gate is recorded: the Agent's turn, nothing left for the user (also applied from the checkpoint's own state). */
export function withRecordedDecision(step: WizardStepView, verdict: DecisionVerdict, decidedAt: string | null = null): WizardStepView {
  if (step.state === "done" || step.state === "canceled") return step;
  return { ...step, state: "running", blockers: [], decision: { status: verdict, decidedAt: step.decision?.decidedAt ?? decidedAt },
    nextAction: { actor: "agent", label: RECORDED_DECISION_LABEL, command: step.nextAction.command } };
}

// ---- step bar ---------------------------------------------------------------------------------------------------------------------------------
export function barSummary(step: Pick<WizardStepView, "state" | "summary">): string {
  return step.summary.trim() || STATE_SUMMARIES[step.state];
}
export interface StepBarModel { items: StepItem[]; done: string[]; current: string; live: string | undefined }
export function stepBarModel(run: WizardRunView, viewedIndex: number): StepBarModel {
  const liveStep = run.steps[run.liveIndex];
  const items: StepItem[] = run.steps.map((step, index) => {
    const selectable = stepSelectable(run, index);
    return { value: step.id, label: step.label, summary: barSummary(step), redo: step.state === "needs_redo", lock: step.humanGate,
      ...(selectable ? {} : { disabled: true, title: liveStep ? `先完成「${liveStep.label}」` : "先完成前面的步骤" }) };
  });
  const viewing = run.steps[viewedIndex];
  return {
    items, current: (viewing ?? run.steps[run.liveIndex])!.id,
    done: run.steps.filter(step => step.state === "done").map(step => step.id),
    live: viewedIndex !== run.liveIndex && liveStep ? liveStep.id : undefined,
  };
}
/** The step the page opens on: the one asked for in the link when it is open to the user, else the live one. */
export function viewedIndexOf(run: Pick<WizardRunView, "steps" | "liveIndex">, requested: string | null | undefined): number {
  const found = requested ? run.steps.findIndex(step => step.id === requested) : -1;
  return found >= 0 && found <= run.liveIndex ? found : run.liveIndex;
}

// ---- header line ------------------------------------------------------------------------------------------------------------------------------
export function formatElapsed(ms: number | null): string | null {
  if (ms === null || !Number.isFinite(ms) || ms < 0) return null;
  const minutes = Math.floor(ms / 60000);
  if (minutes < 1) return "不到 1 分钟";
  if (minutes < 60) return `${minutes} 分钟`;
  const hours = Math.floor(minutes / 60), rest = minutes % 60;
  return rest ? `${hours} 小时 ${String(rest).padStart(2, "0")} 分` : `${hours} 小时`;
}
const coinText = (value: number): string => String(Number(value.toFixed(2)));
export interface HeaderLine { coins: string; coinsIsEstimate: boolean; elapsed: string | null; attempt: string | null }
export function attemptText(step: Pick<WizardStepView, "attempt" | "label">, readOnly = false): string | null {
  if (!step.attempt) return null;
  const counter = `第 ${step.attempt.n} 次（最多 ${step.attempt.max} 次）`;
  return readOnly ? `${step.label}当时是${counter}` : `本步${counter}`;
}
/** 「本集已用 46 / 600 币」, or 「本次已用 0 币 · 预计 120 币（估算）」 when there is no ceiling; unknown numbers are said to be unknown, never shown as 0. */
export function headerLine(run: Pick<WizardRunView, "unit" | "spentCoins" | "ceilingCoins" | "estimateCoins" | "elapsedMs">, step: Pick<WizardStepView, "attempt" | "label"> | null, readOnly = false): HeaderLine {
  let coins: string, coinsIsEstimate = false;
  if (run.spentCoins === null) coins = `${run.unit}已用币数暂时读不到`;
  else if (run.ceilingCoins !== null) coins = `${run.unit}已用 ${coinText(run.spentCoins)} / ${coinText(run.ceilingCoins)} 币`;
  else coins = `${run.unit}已用 ${coinText(run.spentCoins)} 币`;
  if (run.ceilingCoins === null && run.estimateCoins !== null) { coins += ` · 预计 ${coinText(run.estimateCoins)} 币（估算，不是报价）`; coinsIsEstimate = true; }
  const elapsed = formatElapsed(run.elapsedMs);
  return { coins, coinsIsEstimate, elapsed: elapsed ? `已进行 ${elapsed}` : null, attempt: step ? attemptText(step, readOnly) : null };
}

// ---- footer -----------------------------------------------------------------------------------------------------------------------------------
export type FooterPrimaryKind = "decision" | "goto" | "wait" | "return_live" | "none";
export interface FooterModel {
  previous: { index: number; label: string } | null;
  /** A read-only look at a finished step: nothing can change. */
  readOnly: boolean;
  /** The middle line: 「还差：…」, 「等 Agent：…」 or the read-only note. */
  middle: string;
  primary: { kind: FooterPrimaryKind; label: string; disabled: boolean; humanOnly: boolean };
  /** Read-only only: 「查看下一步：…」 (not shown when the next step is the live one, the primary then goes there). */
  viewNext: { index: number; label: string } | null;
  /** The Agent command to copy while the step waits for the Agent. */
  command: string | null;
}
export function blockerLine(blockers: readonly Pick<SopWizardBlocker, "message">[]): string {
  const lines = [...new Set(blockers.map(item => userBlockerMessage(item.message).replace(/[。；;]+$/u, "")).filter(Boolean))];
  return lines.length ? `还差：${lines.join("；")}` : "";
}
/**
 * `pageDecision: false` = the page has no button for this step's decision in this phase (立项: the Agent builds and locks the baseline from the user's words); the
 * step then reads as waiting for the Agent, never as a button that does nothing.
 */
export interface FooterOverrides {
  blockers?: readonly Pick<SopWizardBlocker, "message">[];
  decisionLabel?: string;
  pageDecision?: boolean;
  /** The step waits for a user ruling that is not a page button of this screen (a review dispute): the footer says so and the body links to where it is made. */
  adjudication?: boolean;
  /** The real decision buttons live in the step's own cards (the MV confirmations): the footer is a pointer to them, never a decision button of its own. */
  bodyDecision?: boolean;
}
export function footerModel(run: WizardRunView, viewedIndex: number, overrides: FooterOverrides = {}): FooterModel {
  const step = run.steps[viewedIndex]!, next = run.steps[viewedIndex + 1] ?? null, live = run.steps[run.liveIndex]!;
  const previous = viewedIndex > 0 ? { index: viewedIndex - 1, label: run.steps[viewedIndex - 1]!.label } : null;
  if (viewedIndex < run.liveIndex) {
    const nextIsLive = viewedIndex + 1 === run.liveIndex;
    return { previous, readOnly: true, middle: "只读查看中：没有改变任何东西", viewNext: next && !nextIsLive ? { index: viewedIndex + 1, label: next.label } : null,
      primary: { kind: "return_live", label: `回到当前步骤：${live.label}`, disabled: false, humanOnly: false }, command: null };
  }
  const blockers = overrides.blockers ?? step.blockers;
  const nextLabel = next ? `下一步：${next.label}` : "";
  const base = { previous, readOnly: false, viewNext: null };
  if (run.ended) return { ...base, middle: run.ended, primary: { kind: "none", label: "", disabled: true, humanOnly: false }, command: null };
  if (step.state === "done") return { ...base, middle: next ? "这一步已完成" : "全部完成", primary: { kind: "none", label: "", disabled: true, humanOnly: false }, command: null };
  const action = step.nextAction, label = userLabel(action.label);
  const wait = (middle: string): FooterModel => ({ ...base, middle, command: action.command, primary: { kind: "wait", label: nextLabel || "等待完成", disabled: true, humanOnly: false } });
  // The user's decision on this version is recorded: nothing is left to fill in, the Agent's turn.
  if (recordedVerdict(step)) return wait(RECORDED_DECISION_LABEL);
  // Invalidated by a rollback: the reason is the user's own words, the redo is whoever the next action names (never a decision button).
  if (step.state === "needs_redo") {
    const reason = step.blockers.find(item => item.code === "needs_redo")?.message.trim(), actor = actingOwner(step);
    const who = actor === "user" ? "等你" : actor === "system" ? "等系统" : "等 Agent";
    return wait([reason ? `退回原因：${userBlockerMessage(reason).replace(/[。；;]+$/u, "")}` : "", label ? `${who}：${label}` : `${who}重做`].filter(Boolean).join(" · "));
  }
  const waitingUser = step.state === "waiting_user";
  if (waitingUser && overrides.adjudication) return wait(`等你裁决：${label || "在页面上做决定"}`);
  if (waitingUser && overrides.bodyDecision) {
    return { ...base, middle: `这一步的决定在上面的卡片里：${overrides.decisionLabel ?? step.decisionLabel ?? "确认"}`, command: null, primary: { kind: "goto", label: "去上面确认", disabled: false, humanOnly: false } };
  }
  if (waitingUser && overrides.pageDecision !== false) {
    const decisionLabel = overrides.decisionLabel ?? step.decisionLabel ?? "确认";
    return { ...base, middle: blockerLine(blockers), command: null,
      primary: { kind: "decision", label: next ? `${decisionLabel}，${nextLabel}` : decisionLabel, disabled: blockers.length > 0, humanOnly: true } };
  }
  const waiting = waitingUser && action.actor !== "agent" && action.actor !== "system" ? `等 Agent：${label && action.actor !== "user" ? label : "按你的话建立并锁定这一步"}`
    : action.actor === "agent" ? `等 Agent：${label}` : action.actor === "system" ? `等系统：${label}` : action.actor === "user" ? `等你：${label || "在页面上做决定"}` : label ? `等待：${label}` : "";
  return wait((waitingUser ? waiting : blockerLine(blockers) || waiting) || (step.state === "failed" ? "这一步失败了，等 Agent 处理" : step.state === "stalled" ? "可能停滞，等 Agent 接手" : ""));
}
/** The banner of a read-only look. */
export function readOnlyBanner(run: WizardRunView, viewedIndex: number): { text: string; backLabel: string } | null {
  if (viewedIndex >= run.liveIndex) return null;
  const viewed = run.steps[viewedIndex]!, live = run.steps[run.liveIndex]!;
  return { text: `你在只读查看「${viewed.label}」，不会改变任何东西 · 当前进度在第 ${live.index} 步「${live.label}」`, backLabel: "回到当前步骤" };
}
/** The note under the step title when the step is the user's turn but the page cannot do it (the Agent does it), or the page does. */
export function ownerCaption(step: Pick<WizardStepView, "owner" | "state"> & Partial<Pick<WizardStepView, "nextAction" | "decision">>): string {
  return `负责人：${ownerLabel(actingOwner(step))}`;
}

// ---- jobs -------------------------------------------------------------------------------------------------------------------------------------
const JOB_STATES: Record<SopWizardJob["state"], PipelineJob["state"]> = { pending: "queued", running: "running", stalled: "running", done: "passed", failed: "failed", unknown: "blocked", canceled: "canceled" };
/** One CI-style row from the Runtime's job (the run site travels beside it, in `sites`). Unknown outcomes are said so and stay reconcile-only. */
export function jobToPipeline(job: SopWizardJob): PipelineJob {
  const parts: string[] = [];
  if (job.state === "stalled") parts.push("可能停滞：长时间没有新进展，只对账、不重新提交");
  if (job.state === "unknown") parts.push("结果未知：只对账，不重新提交");
  if (job.detail.trim()) parts.push(job.detail.trim());
  if (job.coins !== null && job.coins > 0) parts.push(`${coinText(job.coins)} 币`);
  const state = JOB_STATES[job.state];
  let detail = parts.join(" · ").slice(0, 1000);
  if (!detail && (state === "failed" || state === "skipped")) detail = state === "failed" ? "失败，没有给出原因" : "已跳过";
  return { id: job.id, label: job.label.slice(0, 60), state, detail, owner: job.owner, started_at: job.started_at, finished_at: job.finished_at,
    attempt: job.attempt ? { n: job.attempt.n, max: job.attempt.max } : null, retryable: false, recoverable: job.state === "unknown", action: null, evidence: [] };
}
export function jobSites(jobs: readonly SopWizardJob[]): Record<string, SopWizardSite | null> {
  return Object.fromEntries(jobs.map(job => [job.id, job.site]));
}

// ---- drama: the wizard view -> the screen model -----------------------------------------------------------------------------------------------
/** The button of the user's decision in a drama step, by step. */
export const DRAMA_DECISION_LABELS: Partial<Record<DramaWizardStepId, string>> = { brief: "锁定基线", cast: "确认角色与场景", review: "通过，生成交付" };
const DRAMA_STEP_LEADS: Record<DramaWizardStepId, string> = {
  brief: "立项是你和 Agent 约定的基线：题材、集数与时长、画幅、画风、预算上限。锁定后，后面每一步都按它来做。",
  script: "Agent 按基线写大纲和分场剧本；通过检查后进入分镜。",
  breakdown: "Agent 把剧本拆成文字分镜表：段落 → 镜头，每段写明场景、角色、对白和时长。",
  cast: "Agent 按剧本出角色、场景和音色；这是硬卡点：全部看过、确认通过后，故事板和视频才按定稿生成。",
  storyboard: "Agent 按分镜表为每一段出一张故事板，并导出每段的首帧；全部出齐后进入镜头视频。",
  shots: "Agent 按故事板和角色定稿为每个镜头生成视频；每步最多 3 次，失败只对账、不重复提交。",
  review: "整集已拼好。从头看一遍，按清单逐项给分；满意就「通过」，不满意点「不认可」，选原因并退回到某一步。",
  delivery: "文件清单与校验由系统完成；平台草稿和正式发布由你在平台上操作。",
};
export const dramaStepLead = (id: DramaWizardStepId): string => DRAMA_STEP_LEADS[id];

export function dramaWizardRun(view: DramaSopWizardView): WizardRunView {
  const defs = new Map(DRAMA_WIZARD_STEPS.map(def => [def.id, def]));
  const steps: WizardStepView[] = view.steps.map((step, index) => {
    const mapped: WizardStepView = {
      id: step.id, index: index + 1, label: defs.get(step.id)?.label ?? step.label, owner: step.owner, humanGate: step.human_gate, state: step.state, summary: step.summary,
      attempt: step.attempt, blockers: step.blockers, nextAction: step.next_action, decisionLabel: DRAMA_DECISION_LABELS[step.id] ?? null,
      jobs: step.jobs.map(jobToPipeline), jobSites: jobSites(step.jobs),
      decision: step.decision ? { status: step.decision.status, decidedAt: step.decision.decided_at } : null,
    };
    // A recorded decision reads the same however far the Runtime's own state/next_action went: the Agent's turn, nothing left to fill in.
    const verdict = recordedVerdict(mapped);
    return verdict && (mapped.state === "waiting_user" || mapped.state === "running") ? withRecordedDecision(mapped, verdict) : mapped;
  });
  const liveIndex = Math.max(0, steps.findIndex(step => step.id === view.current_step));
  const ended = view.run_status === "canceled" ? "这个制作已停止" : view.run_status === "completed" ? "这个制作已完成" : null;
  const segmentCount = view.segments.length;
  const seconds = view.segments.every(segment => segment.start_ms !== null && segment.end_ms !== null) && segmentCount
    ? Math.round(view.segments.reduce((sum, segment) => sum + (segment.end_ms! - segment.start_ms!), 0) / 100) / 10 : null;
  return {
    kind: "drama", title: view.project_name?.trim() || view.project_id, unit: "本集",
    subtitle: [segmentCount ? `${segmentCount} 段` : "", seconds ? `${seconds} 秒` : ""].filter(Boolean).join(" · "),
    steps, liveIndex, spentCoins: view.budget.spent_coins, ceilingCoins: view.budget.ceiling_coins, estimateCoins: null, elapsedMs: view.elapsed_ms,
    rollbackTargets: view.rollback_targets, historyCount: view.history_count, ended,
  };
}

// ---- rollback ---------------------------------------------------------------------------------------------------------------------------------
export const ROLLBACK_REASONS = [
  { id: "plot", label: "剧情", defaultTarget: "script" },
  { id: "character", label: "角色", defaultTarget: "cast" },
  { id: "picture", label: "画面", defaultTarget: "storyboard" },
  { id: "lip_sync", label: "口型", defaultTarget: "shots" },
  { id: "rhythm", label: "节奏", defaultTarget: "shots" },
  { id: "other", label: "其他", defaultTarget: null },
] as const satisfies ReadonlyArray<{ id: string; label: string; defaultTarget: DramaWizardStepId | null }>;
export type RollbackReasonId = typeof ROLLBACK_REASONS[number]["id"];
const stepLabelOf = (id: string): string => DRAMA_WIZARD_STEPS.find(step => step.id === id)?.label ?? id;
/** The step a finished review points at for the reasons the user ticked (the earliest of the defaults), when it is one the user may roll back to. */
export function defaultRollbackTarget(reasons: readonly RollbackReasonId[], targets: readonly string[]): DramaWizardStepId | null {
  const order = DRAMA_WIZARD_STEPS.map(step => step.id as string);
  const picks = ROLLBACK_REASONS.filter(reason => reasons.includes(reason.id)).flatMap(reason => reason.defaultTarget ? [reason.defaultTarget as string] : [])
    .filter(id => targets.includes(id)).sort((a, b) => order.indexOf(a) - order.indexOf(b));
  return (picks[0] as DramaWizardStepId | undefined) ?? null;
}
export const rollbackPreviewRequest = (step: DramaWizardStepId): { target_stage: ReturnType<typeof dramaWizardTargetStage> } => ({ target_stage: dramaWizardTargetStage(step) });
export interface RollbackDialogModel {
  title: string;
  lead: string;
  /** The strip of all 8 steps: what happens to each. */
  strip: Array<{ id: string; label: string; index: number; fate: "keep" | "target" | "redo" | "unaffected"; word: string }>;
  redo: string[];
  keep: string[];
  auto: string[];
  cancel: string[];
  cancelCount: number;
  unknownCount: number;
  estimate: { text: string; note: string } | null;
  noEstimateText: string;
  warnings: string[];
}
export function rollbackDialogModel(preview: DramaSopRevisePreview, remainingCoins: number | null = null): RollbackDialogModel {
  const targetIndex = DRAMA_WIZARD_STEPS.findIndex(step => step.id === preview.target_step);
  const strip: RollbackDialogModel["strip"] = DRAMA_WIZARD_STEPS.map((step, index) => {
    const fate = step.id === preview.target_step ? "target" : preview.redo_steps.includes(step.id) ? "redo" : preview.kept_steps.includes(step.id) ? "keep" : "unaffected";
    return { id: step.id, label: step.label, index: index + 1, fate, word: { target: "回到这里", redo: "需重做", keep: "保留", unaffected: "不受影响" }[fate] };
  });
  const redoLabels = preview.redo_steps.map(stepLabelOf), keepLabels = preview.kept_steps.map(stepLabelOf);
  const gates = preview.gates_to_reapprove.map(stepLabelOf);
  const unknown = preview.active_executions_to_cancel.filter(item => item.outcome_unknown), running = preview.active_executions_to_cancel.filter(item => !item.outcome_unknown);
  return {
    title: `退回到「${stepLabelOf(preview.target_step)}」修改`,
    lead: `本集会回到第 ${targetIndex + 1} 步，只重做受影响的部分。下面是这次退回的全部影响，你确认后才真正退回。`,
    strip,
    redo: redoLabels.length ? [`${redoLabels.join("、")} 需要重做`, "旧版本都留在「版本记录」里，不删除"] : ["没有需要重做的步骤"],
    keep: keepLabels.length ? [`${keepLabels.join("、")} 保留不动`, "所有旧版本都进「版本记录」，随时能对比、能还原"] : ["所有旧版本都进「版本记录」，随时能对比、能还原"],
    auto: gates.length ? [`${gates.join("、")} 要重新由你确认（只供你本人）`] : [],
    cancel: preview.active_executions_to_cancel.length === 0
      ? ["现在没有后台任务在跑，不用取消任何东西", "也没有结果未知、需要对账的任务，不会重新提交"]
      : [...(running.length ? [`要取消 ${running.length} 个进行中的任务`] : []), ...(unknown.length ? [`有 ${unknown.length} 个任务结果未知：只对账，不重新提交`] : [])],
    cancelCount: running.length, unknownCount: unknown.length,
    estimate: preview.estimated_coins ? {
      text: preview.estimated_coins.low === preview.estimated_coins.high ? `约 ${coinText(preview.estimated_coins.low)} 币` : `${coinText(preview.estimated_coins.low)}–${coinText(preview.estimated_coins.high)} 币`,
      note: `${preview.estimated_coins.note}${remainingCoins !== null ? `（本集剩余 ${coinText(remainingCoins)} 币）` : ""}`,
    } : null,
    noEstimateText: "暂时没有价格记录可估：花费以实际为准（不是报价）",
    warnings: preview.warnings,
  };
}
export const REWORK_CONFLICT_TEXT = "内容已变化，请刷新后再试";
/** The reason line the Runtime records: 「原因：画面、节奏。<说明>」; at least one of reasons and text is required. */
export function reworkReason(reasons: readonly RollbackReasonId[], text: string): string {
  const labels = ROLLBACK_REASONS.filter(reason => reasons.includes(reason.id)).map(reason => reason.label);
  const note = text.trim();
  return [labels.length ? `原因：${labels.join("、")}` : "", note].filter(Boolean).join("。");
}
export function reworkProblem(reasons: readonly RollbackReasonId[], text: string): string | null {
  return reworkReason(reasons, text) ? (text.trim().length > 4000 ? "说明最多 4000 字" : null) : "选一个退回原因，或写一句说明";
}
/** The exact body of the human-only decide (action rework) for a previewed rollback: bound to the revision the preview was computed on. */
export function reworkDecision(preview: Pick<DramaSopRevisePreview, "revision" | "target_stage">, reasons: readonly RollbackReasonId[], text: string, key: string): DramaSopDecideRequest {
  const reason = reworkReason(reasons, text);
  if (!reason) throw new Error("选一个退回原因，或写一句说明");
  return DramaSopDecideRequest.parse({ expected_revision: preview.revision, idempotency_key: key, action: "rework", reason: reason.slice(0, 5000), target_stage: preview.target_stage });
}
export const reworkKey = (): string => `page-sop-${crypto.randomUUID()}`;
export function isConflict(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return false;
  const info = error as { httpStatus?: unknown; status?: unknown };
  return info.httpStatus === 409 || info.status === 409;
}
export const isHumanOnlyError = (error: unknown): boolean => typeof error === "object" && error !== null && ((error as { code?: unknown }).code === "HUMAN_ONLY" || String((error as { message?: unknown }).message ?? "").includes(HUMAN_ONLY_MESSAGE));

// ---- deep links -------------------------------------------------------------------------------------------------------------------------------
/**
 * `?drama=<project>:<run>` and `?mv=<song>:<9x16|16x9>`, optionally `&step=<step id>`. Ids are free text (up to 300 characters), so each part is passed through
 * encodeURIComponent first; that always escapes `:` as %3A, so the single raw `:` between the two parts cannot appear inside an id and the first `:` splits them.
 */
export const LINK_SEPARATOR = ":";
/** `production`: an autopilot production whose run is not built yet (the index entry's `ref.kind: "production"`); its early page belongs to the web implementer of the autopilot. */
export type ProductionLink = { kind: "drama"; projectId: string; runId: string } | { kind: "mv"; songId: string; aspect: "9:16" | "16:9" } | { kind: "production"; productionId: string };
export const aspectTag = (aspect: "9:16" | "16:9"): "9x16" | "16x9" => aspect === "9:16" ? "9x16" : "16x9";
const aspectOfTag = (tag: string): "9:16" | "16:9" | null => tag === "9x16" ? "9:16" : tag === "16x9" ? "16:9" : null;
export function productionSearch(link: ProductionLink, step?: string | null): string {
  const params = new URLSearchParams();
  if (link.kind === "drama") params.set("drama", `${encodeURIComponent(link.projectId)}${LINK_SEPARATOR}${encodeURIComponent(link.runId)}`);
  else if (link.kind === "production") params.set("production", link.productionId);
  else params.set("mv", `${encodeURIComponent(link.songId)}${LINK_SEPARATOR}${aspectTag(link.aspect)}`);
  if (step) params.set("step", step);
  return `?${params}`;
}
export const productionHref = (link: ProductionLink, step?: string | null): string => `/productions${productionSearch(link, step)}`;
function splitPair(value: string): [string, string] | null {
  const at = value.indexOf(LINK_SEPARATOR);
  if (at <= 0 || at === value.length - 1) return null;
  try { return [decodeURIComponent(value.slice(0, at)), decodeURIComponent(value.slice(at + 1))]; } catch { return null; }
}
export function parseProductionSearch(search: string): { link: ProductionLink | null; step: string | null } {
  const params = new URLSearchParams(search), step = params.get("step");
  const drama = params.get("drama"), mv = params.get("mv"), production = params.get("production");
  if (production) return { link: { kind: "production", productionId: production }, step };
  if (drama) { const pair = splitPair(drama); if (pair) return { link: { kind: "drama", projectId: pair[0], runId: pair[1] }, step }; }
  if (mv) { const pair = splitPair(mv), aspect = pair ? aspectOfTag(pair[1]) : null; if (pair && aspect) return { link: { kind: "mv", songId: pair[0], aspect }, step }; }
  return { link: null, step: null };
}
export function linkOfIndexItem(item: Pick<SopWizardIndexItem, "ref">): ProductionLink {
  const ref = item.ref;
  if (ref.kind === "drama") return { kind: "drama", projectId: ref.project_id, runId: ref.run_id };
  if (ref.kind === "production") return { kind: "production", productionId: ref.production_id };
  return { kind: "mv", songId: ref.song_id, aspect: ref.aspect };
}

// ---- index rows -------------------------------------------------------------------------------------------------------------------------------
export interface IndexRowView {
  key: string; kind: "drama" | "mv"; kindLabel: string; title: string; subtitle: string; stepText: string; stepIndex: number; state: SopWizardStepState; stateLabel: string; tone: StateTone;
  ownerLabel: string; updatedAt: string | null; href: string; waitsForUser: boolean;
  /** The autopilot production that drives this entry (its state word is shown on the row; a production waiting for the user counts as 需要我). */
  autopilot: SopWizardIndexItem["autopilot"] | null;
  /** The last step is done: the production is finished. */
  finished: boolean;
}
export function indexRows(items: readonly SopWizardIndexItem[]): IndexRowView[] {
  return items.map(item => ({
    key: item.key, kind: item.kind, kindLabel: item.kind === "drama" ? "漫剧 / 短剧" : "MV", title: item.title, subtitle: item.subtitle,
    stepText: `第 ${item.step_index} 步 · ${item.step_label}`, stepIndex: item.step_index, state: item.state, stateLabel: item.kind === "mv" && item.state === "canceled" ? "已结束" : STEP_STATE_LABELS[item.state], tone: STEP_STATE_TONES[item.state],
    ownerLabel: ownerLabel(item.owner), updatedAt: item.updated_at, href: productionHref(linkOfIndexItem(item)), waitsForUser: item.state === "waiting_user" || item.autopilot?.state === "waiting_user" || item.autopilot?.state === "draft", autopilot: item.autopilot ?? null,
    finished: item.step_index === 8 && item.state === "done",
  })).sort((a, b) => Number(b.waitsForUser) - Number(a.waitsForUser));
}
export type IndexFilter = "all" | "needs_user" | "in_progress" | "finished";
export const INDEX_FILTERS: ReadonlyArray<{ id: IndexFilter; label: string }> = [
  { id: "all", label: "全部" }, { id: "needs_user", label: "需要我操作" }, { id: "in_progress", label: "进行中" }, { id: "finished", label: "已完成" },
];
export function matchesIndexFilter(row: Pick<IndexRowView, "waitsForUser" | "finished" | "state">, filter: IndexFilter): boolean {
  switch (filter) {
    case "needs_user": return row.waitsForUser;
    case "finished": return row.finished;
    case "in_progress": return !row.waitsForUser && !row.finished && row.state !== "canceled";
    default: return true;
  }
}

// ---- new production (the choices of the 新建制作 dialog; new-production-model.ts builds the autopilot brief from them) ----------------------------
export const ASPECT_CHOICES = [{ value: "9:16", label: "9:16 竖屏", hint: "抖音、快手、小红书" }, { value: "16:9", label: "16:9 横屏", hint: "B 站、横屏平台" }] as const;
export type AspectChoice = typeof ASPECT_CHOICES[number]["value"];
/** One chosen style preset: its id (for the Runtime) and the name the user knows. */
export interface StyleChoice { id: string; name: string }
export const SITE_CHOICES = [
  { value: "auto", label: "云端优先", hint: "先国际站，再国内站" }, { value: "international", label: "国际站", hint: "只用 RunningHub 国际站" }, { value: "cn", label: "国内站", hint: "只用 RunningHub 国内站" },
] as const;
export type SiteChoice = typeof SITE_CHOICES[number]["value"];
export const MV_LENGTH_CHOICES = [{ value: "short", label: "推荐片段 MV", hint: "自动推荐约 30 秒，尽量保留完整歌词" }, { value: "full", label: "整首歌 MV", hint: "覆盖整首歌，花费和用时更多；达到额度上限会停下来等你加预算" }] as const;
export type MvLengthChoice = typeof MV_LENGTH_CHOICES[number]["value"];
export const EPISODE_SECONDS = [60, 90, 120, 180] as const;
export const EPISODE_COUNT_MAX = 99;
export const BUDGET_CEILING_MAX = 1_000_000;
export const IDEA_MAX = 200;
export function dramaIdeaProblem(idea: string): string | null {
  if (!idea.trim()) return "先写一句话题材";
  if (idea.trim().length > IDEA_MAX) return `题材最多 ${IDEA_MAX} 字`;
  return null;
}
