/** Small pure helpers of the MV planner: reading the job rows of a round, and building the cards the production waits on. */
import type { AutopilotWaiting } from "@acp/contract/autopilot";
import type { AutopilotJobRow, Decision, Facts, JobIntent } from "../types.ts";
import type { MvKindFacts } from "./facts-types.ts";
import { countedAttempts } from "../job-rules.ts";
import { fitWaiting } from "../waiting-limits.ts";

export type MvFacts = Facts<MvKindFacts>;

/** Jobs of the production's current round, oldest first. */
export const roundJobs = (facts: MvFacts): AutopilotJobRow[] => facts.jobs.filter(job => job.round === facts.production.round);
export const jobsOf = (jobs: readonly AutopilotJobRow[], jobKey: string): AutopilotJobRow[] => jobs.filter(job => job.job_key === jobKey);
export const isOpenJob = (job: AutopilotJobRow): boolean => job.state === "queued" || job.state === "running" || job.state === "unknown";
export const isPassedJob = (job: AutopilotJobRow): boolean => job.state === "passed" || job.state === "passed_with_issues";
/** A job that stands at a human gate counts as done for the flow (the planner waits on the gate itself). */
export const isDoneForFlow = (job: AutopilotJobRow): boolean => isPassedJob(job) || job.state === "waiting_user";
export const latestJob = (jobs: readonly AutopilotJobRow[], jobKey: string): AutopilotJobRow | null => jobsOf(jobs, jobKey).at(-1) ?? null;

/** A failed CLI job is tried again after this long (the driver may also have backed off by itself). */
export const FAILED_JOB_COOLDOWN_MS = 2 * 60_000;
export const msSince = (at: string | null, nowMs: number): number => at ? Math.max(0, nowMs - Date.parse(at)) : Number.POSITIVE_INFINITY;

/** A card, fitted to the contract's limits (a long reason from a failed job would otherwise make the production's view a 500). */
export const waiting = (kind: AutopilotWaiting["kind"], label: string, extra: Partial<Pick<AutopilotWaiting, "href" | "command" | "cap">> = {}): AutopilotWaiting =>
  fitWaiting({ kind, label, href: extra.href ?? null, command: extra.command ?? null, estimate: null, ...(extra.cap ? { cap: extra.cap } : {}) });

export const run = (intent: Omit<JobIntent, "capability" | "owner"> & Partial<Pick<JobIntent, "capability" | "owner">>): Decision =>
  ({ kind: "run", intent: { capability: "runtime", owner: "system", ...intent } });

/**
 * The next attempt of a job that may fail: a new attempt while the round still has some left, else the production waits for the user's 「再来一轮」 with the reason.
 * `rerunnable` is false while the last attempt is too fresh (the cool-down), which asks the driver to look again later.
 */
export function retryOrGiveUp(facts: MvFacts, jobKey: string, maxAttempts: number, intent: JobIntent, giveUpLabel: string): Decision {
  const attempts = countedAttempts(facts.jobs, jobKey, facts.production.round), last = jobsOf(roundJobs(facts), jobKey).at(-1);
  if (attempts >= maxAttempts) return giveUp(facts, giveUpLabel, last);
  if (last && facts.now_ms - Date.parse(last.finished_at ?? last.updated_at) < FAILED_JOB_COOLDOWN_MS)
    return { kind: "wait_job", detail: `「${last.label}」没成功，稍后自动再试一次`, until_ms: Date.parse(last.finished_at ?? last.updated_at) + FAILED_JOB_COOLDOWN_MS };
  return { kind: "run", intent };
}

/** The production waits for the user's 「再来一轮」, with the reason the last attempt gave. */
export function giveUp(facts: MvFacts, giveUpLabel: string, last: AutopilotJobRow | undefined): Decision {
  const why = last?.outcome?.message ?? "没有成功";
  return { kind: "wait_user", waiting: waiting("retry_round", `${giveUpLabel}：${why}。点「再来一轮」重新开始这一步，或结束这次制作`, { href: facts.kind_facts.href }) };
}

/** `acp mv auto …` for this production's run (the continuation an agent runs when the production waits for it). */
export function mvAutoCommand(facts: MvFacts): string {
  const p = facts.production;
  return `acp mv auto --song ${p.song_id} --aspect ${p.aspect}${p.run_root ? ` --run-root ${JSON.stringify(p.run_root)}` : ""}`;
}
