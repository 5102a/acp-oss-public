import { pipelineStageStateFromJobs, type PipelineJob, type PipelineJobInput } from "@acp/contract";
import {
  autopilotJobStateToPipeline, type AutopilotCaps, type AutopilotProductionSummary, type AutopilotProductionView, type AutopilotRefs, type AutopilotStepState, type AutopilotStepView, type AutopilotWaiting,
} from "@acp/contract/autopilot";
import { computeEstimate, defaultCaps } from "./estimate.ts";
import { fitWaiting } from "./waiting-limits.ts";
import type { AutopilotGrantRow, AutopilotJobRow, AutopilotProductionRow, AutopilotSpendCounts, AutopilotStore, StepDefinition } from "./types.ts";

/**
 * The page's and the CLI's view of a production (docs/plans/production-autopilot-20261111.md sections 5 and 12): the same eight steps as the step-by-step pages, each with its jobs as CI rows
 * (PipelineJob). A job row is one attempt; the state of a step is read from the newest attempt of each job and from the kind's own run rows, so a later attempt that passed
 * supersedes an earlier one that failed.
 */
const MV_STEPS: readonly StepDefinition[] = [
  { id: "song", label: "选歌与类型" }, { id: "window", label: "选段" }, { id: "cast", label: "人物与场景" }, { id: "storyboard", label: "分镜" },
  { id: "shots", label: "镜头视频" }, { id: "samples", label: "确认样片" }, { id: "review", label: "成片审片" }, { id: "delivery", label: "交付" },
];
const DRAMA_STEPS: readonly StepDefinition[] = [
  { id: "brief", label: "立项" }, { id: "script", label: "剧本" }, { id: "breakdown", label: "分镜" }, { id: "cast", label: "角色与场景" },
  { id: "storyboard", label: "故事板" }, { id: "shots", label: "镜头视频" }, { id: "review", label: "成片审片" }, { id: "delivery", label: "交付" },
];
/** The steps a production shows when its kind module is not installed (the page still gets its eight). */
export const defaultSteps = (kind: "mv" | "drama"): readonly StepDefinition[] => (kind === "mv" ? MV_STEPS : DRAMA_STEPS);

const cut = (text: string, max: number): string => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);
const rowId = (job: AutopilotJobRow): string => cut(`${job.job_key}:r${job.round}a${job.attempt}`.toLowerCase().replace(/[^a-z0-9_.:-]/g, "_").replace(/^[^a-z0-9]+/, "x"), 119);

function detailOf(job: AutopilotJobRow): string {
  const outcome = job.outcome;
  switch (job.state) {
    case "queued": return outcome ? cut(`${outcome.message}`, 900) : "等待开始";
    case "running": return job.not_before_ms !== null ? `正在续跑，下次 ${new Date(job.not_before_ms).toTimeString().slice(0, 5)}` : "正在执行";
    case "waiting_user": return cut(String(((job.result as { result?: { next?: { detail?: unknown } } } | null)?.result?.next?.detail) ?? "等你在页面上确认"), 900);
    case "unknown": return "结果未知，正在只读对账，不会重提";
    case "passed": return "完成";
    case "passed_with_issues": return cut(`完成，但有 ${outcome?.issues.length ?? 0} 个技术问题，取了最接近的一版：${(outcome?.issues ?? []).join("；")}`, 900);
    case "failed": return cut(outcome ? `${outcome.message}${outcome.fix ? `（${outcome.fix}）` : ""}` : "作业失败", 900);
    case "skipped": return cut(outcome?.message ?? "已跳过", 900);
    case "canceled": return cut(outcome?.message ?? "已取消", 900);
  }
}

/** One attempt as a CI row. */
export function jobToPipelineJob(job: AutopilotJobRow, productionId: string): PipelineJob {
  const pipelineState = autopilotJobStateToPipeline(job.state);
  const owner = pipelineState === "waiting_user" ? "user" : job.owner;
  const recoverable = job.state === "unknown" || Boolean(job.outcome?.recoverable);
  const input: PipelineJobInput = {
    id: rowId(job), label: cut(job.label, 60), state: pipelineState, detail: detailOf(job), owner, started_at: job.created_at, finished_at: job.finished_at,
    attempt: { n: Math.min(job.attempt, job.max_attempts), max: job.max_attempts }, retryable: Boolean(job.outcome?.retryable), recoverable,
    action: recoverable && pipelineState !== "passed" ? { kind: "resume", label: "续跑", command: `acp autopilot drive ${productionId}` } : null,
  };
  return input as PipelineJob;
}

function stepStateOf(jobs: readonly PipelineJob[], owners: readonly string[]): AutopilotStepState {
  const derived = pipelineStageStateFromJobs(jobs);
  if (!derived) return "not_started";
  if (derived === "pending" || derived === "running") return owners.includes("agent") ? "waiting_agent" : "running";
  return derived;
}

export interface ViewInput {
  production: AutopilotProductionRow;
  jobs: readonly AutopilotJobRow[];
  steps: readonly StepDefinition[];
  /** The rows the kind's own runs add (an MV's samples and final cut, a drama's stage jobs), by step id. */
  runJobs: Readonly<Record<string, readonly PipelineJob[]>>;
  rootGrant: AutopilotGrantRow | null;
  caps: AutopilotCaps | null;
  spend: AutopilotSpendCounts;
  now_ms: number;
  /** The RH coins the production's budget account has spent (the SOP ledger counts what RunningHub charged); omitted = the sum of the job rows' `coins_actual`. */
  rh_spent?: number | null;
}

/** The card the page shows: a draft asks for the start confirmation; the waiting states show what the driver stored; the other states show none. */
export function waitingOf(production: AutopilotProductionRow): AutopilotWaiting | null {
  if (production.state === "draft") return { kind: "confirm_start", label: "确认费用并开工", href: null, command: null, estimate: computeEstimate(production.brief) };
  if (!["waiting_user", "waiting_agent", "blocked"].includes(production.state)) return null;
  // Fitted again on the way out: a card stored before the planners fitted theirs must not make this view a 500.
  return production.state_detail.waiting ? fitWaiting(production.state_detail.waiting) : null;
}

export function refsOf(production: AutopilotProductionRow): AutopilotRefs {
  const refs: AutopilotRefs = {};
  if (production.project_id) refs.project_id = production.project_id;
  if (production.sop_run_id) refs.sop_run_id = production.sop_run_id;
  if (production.song_id) refs.song_id = production.song_id;
  if (production.aspect) refs.aspect = production.aspect;
  if (production.version_id) refs.version_id = production.version_id;
  if (production.run_root) refs.run_root = production.run_root;
  return refs;
}

export function buildView(input: ViewInput): AutopilotProductionView {
  const { production, jobs } = input, id = production.production_id;
  const caps = input.caps ?? input.rootGrant?.caps ?? defaultCaps(production.brief);
  const steps: AutopilotStepView[] = input.steps.map(step => {
    const own = jobs.filter(job => job.step === step.id);
    const rows = [...own.map(job => jobToPipelineJob(job, id)), ...(input.runJobs[step.id] ?? [])].slice(-80);
    const latest = new Map<string, AutopilotJobRow>();
    for (const job of own) { const found = latest.get(job.job_key); if (!found || job.round > found.round || (job.round === found.round && job.attempt >= found.attempt)) latest.set(job.job_key, job); }
    const settled = [...[...latest.values()].map(job => jobToPipelineJob(job, id)), ...(input.runJobs[step.id] ?? [])];
    const owners = [...latest.values()].filter(job => ["queued", "running"].includes(job.state)).map(job => job.owner);
    return { id: step.id, label: step.label, state: stepStateOf(settled, owners), jobs: rows };
  });
  const coinsUsed = input.rh_spent ?? jobs.reduce((sum, job) => sum + (job.coins_actual ?? 0), 0);
  const finished = production.finished_at ? Date.parse(production.finished_at) : input.now_ms;
  return {
    schema: "acp-autopilot-production-v1", production_id: id as AutopilotProductionView["production_id"], kind: production.kind, title: cut(production.title, 120), state: production.state,
    revision: production.revision, round: production.round, created_via: production.created_via, brief: production.brief,
    estimate: input.rootGrant?.estimate ?? computeEstimate(production.brief), steps, waiting: waitingOf(production),
    spend: { model_calls: { used: input.spend.model_calls, cap: caps.model_calls }, keyframes: { used: input.spend.keyframes, cap: caps.keyframes },
      rh_coins: caps.rh_coin_ceiling === null ? null : { used: coinsUsed, ceiling: caps.rh_coin_ceiling } },
    elapsed_ms: Math.max(0, finished - Date.parse(production.created_at)), refs: refsOf(production),
    end: production.end_reason ? { reason: production.end_reason, user_words: production.end_user_words ?? "" } : null, created_at: production.created_at, updated_at: production.updated_at,
  };
}

export function summaryOf(production: AutopilotProductionRow, store: AutopilotStore): AutopilotProductionSummary {
  const scriptFirst = production.brief.kind === "mv" && production.brief.flow_version === "script_first";
  const windowPassed = scriptFirst && store.passedWindowJob(production.production_id);
  const preparation = scriptFirst ? store.mvPreparation?.(production.production_id) : null;
  const waiting = scriptFirst && production.state === "draft" && !preparation?.scope ? { kind: "human_gate" as const, label: "选择 MV 范围" } : waitingOf(production);
  const step = production.state === "completed" || production.state === "delivered" ? 9 : preparation?.assets_confirmed ? 5 : preparation?.confirmed ? 4 : windowPassed ? 3 : 2;
  return { production_id: production.production_id as AutopilotProductionSummary["production_id"], kind: production.kind, title: cut(production.title, 120), state: production.state,
    revision: production.revision, round: production.round, created_via: production.created_via, waiting_kind: waiting?.kind ?? null, waiting_label: waiting ? cut(waiting.label, 200) : null,
    refs: refsOf(production), ...(scriptFirst ? { flow_version: "script_first" as const, step_index: step } : {}), created_at: production.created_at, updated_at: production.updated_at };
}
