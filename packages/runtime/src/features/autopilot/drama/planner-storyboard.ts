import type { AutopilotJobRow, Decision, Facts } from "../types.ts";
import { DRAMA_JOB, DRAMA_SETUP_ATTEMPTS, DRAMA_STAGE_ATTEMPTS, isPassed, jobsOf, resultOf, type DramaKindFacts } from "./model.ts";
import { DRAMA_RETRY_COOLDOWN_MS, finishedMs, intent, lastMessage, trailingFailures, waiting, type Spec } from "./planner-util.ts";
import type { DramaStepContext } from "./planner-step-context.ts";
import type { S1PlanResult } from "./plans/s1.ts";

/**
 * The storyboard step of the drama planner (plan section 9.3 step 5, stages S1 and F1, phase 3 line A): from the approved roles and scenes to one first frame per segment.
 *
 *   plan job (site, template, the frozen cloud plan of one attempt, checked against P1 and A1)  ->  S1 stage job (one storyboard still per segment in the cloud, validated, accepted)
 *   ->  F1 stage job (the first frame and first panel of every segment, in process)  ->  null (the shots step plans next).
 *
 * S1: three attempts per round, each with a plan of its own (new seeds); the first accepted one is used. An S1 attempt that was not accepted cannot feed F1 (the SOP accepts a stage or it does not,
 * and a not accepted S1 has nothing the next stage may read), so decision 4's "closest one goes on" has nothing to pick here: three failures ask the user for another round. A page rollback
 * (the user did not accept the cut and the page revised the run back to the storyboard or the shots) leaves this round's passed S1/F1 rows behind stages that are no longer accepted: the attempts
 * are counted from the last passed row, so the redo gets three new ones (the purpose of planner-cast.ts's rollback budget for A1). A held row (budget) is not an attempt: the driver shows the 加预算 card for the coins and the same row goes again after the raise.
 * F1 makes nothing new (it exports the accepted frames): a failure is the platform's, so it is retried a few times and then stops for the fix, like the other runtime jobs.
 * Pure, like the rest of the planner.
 */
type StoryboardFacts = Facts<DramaKindFacts>;

/** Rows after the last passed one: what counts against the budget once a passed row's stage was rolled back by the page. */
const sinceLastPass = (rows: readonly AutopilotJobRow[]): AutopilotJobRow[] => rows.slice(rows.map(isPassed).lastIndexOf(true) + 1);

/** A runtime job that is done when it passed and otherwise retried a few times in a row, then held until the cooldown (a failure the environment may have fixed). The shape of the cast step's. */
function retryJob(facts: StoryboardFacts, spec: Spec, rows: readonly AutopilotJobRow[]): Decision {
  const trailing = trailingFailures(rows), last = rows.at(-1);
  if (trailing >= DRAMA_SETUP_ATTEMPTS && facts.now_ms - finishedMs(last) < DRAMA_RETRY_COOLDOWN_MS)
    return { kind: "blocked", waiting: waiting("environment", `${spec.label}没有成功：${lastMessage(last)}。修好后点「继续」或运行 acp autopilot drive。`), reason: `${spec.key} failed ${trailing} times` };
  return { kind: "run", intent: intent(spec, rows.length + 1, Math.max(DRAMA_SETUP_ATTEMPTS, trailing + 1)) };
}

function s1Step(facts: StoryboardFacts, ctx: DramaStepContext): Decision {
  const round = facts.production.round, base = { project_id: ctx.project_id, run_id: ctx.run_id };
  const mine = jobsOf(facts.jobs, DRAMA_JOB.s1, round), since = sinceLastPass(mine);
  if (since.length >= DRAMA_STAGE_ATTEMPTS)
    return { kind: "wait_user", waiting: waiting("retry_round", `故事板三次都没有通过：${lastMessage(mine.at(-1))}。点「再来一轮」用新的随机数重画，或「结束」。`) };
  // One plan per attempt: a plan that no S1 row has used yet is the next attempt's.
  const plans = jobsOf(facts.jobs, DRAMA_JOB.s1Plan, round);
  const used = (p: AutopilotJobRow) => mine.some(row => (row.intent as { plan_job_id?: string }).plan_job_id === p.job_id);
  const unused = [...plans].reverse().find(p => isPassed(p) && !used(p));
  if (!unused) {
    // The failures that count are the ones since the last plan an S1 row used. Every attempt gets its own seed base: a new attempt never draws the same pictures again.
    const lastUsed = plans.map(used).lastIndexOf(true), seedBase = `${facts.production.production_id}:r${round}:s1a${mine.length + 1}`;
    return retryJob(facts, { step: "storyboard", key: DRAMA_JOB.s1Plan, label: "准备故事板的云端计划", capability: "runtime", payload: { ...base, seed_base: seedBase } }, plans.slice(lastUsed + 1));
  }
  const planned = resultOf<S1PlanResult>(unused)!;
  return { kind: "run", intent: intent({ step: "storyboard", key: DRAMA_JOB.s1, label: `生成故事板（S1，${planned.tasks.length} 段）`, capability: "runtime",
    payload: { ...base, plan: planned.plan, plan_job_id: unused.job_id }, showAttempt: true }, since.length + 1, DRAMA_STAGE_ATTEMPTS) };
}

/** The storyboard step: null once F1 is accepted (the shots step plans next), otherwise the one next decision. */
export function storyboardStep(facts: StoryboardFacts, ctx: DramaStepContext): Decision | null {
  const stages = facts.kind_facts.run?.stages;
  if (stages?.F1?.accepted) return null;
  if (!stages?.S1?.accepted) return s1Step(facts, ctx);
  const segments = facts.kind_facts.storyboard?.segments;
  const rows = sinceLastPass(jobsOf(facts.jobs, DRAMA_JOB.f1, facts.production.round));
  return retryJob(facts, { step: "storyboard", key: DRAMA_JOB.f1, label: segments ? `导出各段首帧（F1，${segments} 段）` : "导出各段首帧（F1）", capability: "runtime",
    payload: { project_id: ctx.project_id, run_id: ctx.run_id } }, rows);
}
