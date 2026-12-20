import type { AutopilotJobRow, Decision, Facts } from "../types.ts";
import { DRAMA_JOB, DRAMA_SETUP_ATTEMPTS, DRAMA_STAGE_ATTEMPTS, isPassed, jobsOf, resultOf, type DramaKindFacts } from "./model.ts";
import { DRAMA_RETRY_COOLDOWN_MS, finishedMs, intent, lastMessage, trailingFailures, waiting, type Spec } from "./planner-util.ts";
import type { DramaStepContext } from "./planner-step-context.ts";
import { dramaRunHref } from "./planner-cast.ts";
import { v1UnsupportedText } from "./plans/v1.ts";
import type { V1PlanResult } from "./shots-jobs.ts";

/**
 * The shots step of the drama planner (plan section 9.3 step 6, stages R1 and V1, phase 3 line B): from the accepted first frames (F1) to the accepted shot videos.
 *
 *   R1 stage job (the deterministic render contract, in process)  ->  V1 plan job (the graph of every segment, the qualified site, the frozen cloud plan)  ->  V1 stage job (cloud H3 videos,
 *   validated)  ->  null (the review step plans next).
 *
 * V1 runs all segments in one SOP attempt and keeps no segment of an attempt that did not pass: the SOP keeps the videos of an earlier attempt only from an execution that passed its checks
 * (`retained_videos`), and with technical-only acceptance such an execution is already accepted. So a failed attempt makes every segment again, with new seeds, and each segment is made at most
 * three times a round. Decision 4: a V1 that did not pass its checks cannot be accepted (C1 reads only an accepted V1), so after three failed attempts there is nothing to continue with and
 * the production waits for "再来一轮" or "结束". A budget that runs out holds the V1 row (the stage executor rolls the stage back and the driver shows the 加预算 card for the coins); the raise
 * lets the same row go again, which is not another attempt. Pure, like the rest of the planner.
 */
type ShotsStepFacts = Facts<DramaKindFacts>;

/** A stop that only someone outside the autopilot can lift (a missing graph, a platform defect): the card names the command that carries the production on afterwards. */
function blockedForOperator(facts: ShotsStepFacts, label: string, reason: string): Decision {
  return { kind: "blocked", waiting: { ...waiting("environment", label), command: `acp autopilot drive ${facts.production.production_id}` }, reason };
}

/** A runtime job that is done when it passed and otherwise retried a few times in a row, then held until the cooldown (a failure the environment may have fixed). The rule of the cast step's jobs. */
function retryJob(facts: ShotsStepFacts, spec: Spec, rows: readonly AutopilotJobRow[]): Decision {
  const trailing = trailingFailures(rows), last = rows.at(-1);
  if (trailing >= DRAMA_SETUP_ATTEMPTS && facts.now_ms - finishedMs(last) < DRAMA_RETRY_COOLDOWN_MS)
    return { kind: "blocked", waiting: waiting("environment", `${spec.label}没有成功：${lastMessage(last)}。修好后点「继续」或运行 acp autopilot drive。`), reason: `${spec.key} failed ${trailing} times` };
  return { kind: "run", intent: intent(spec, rows.length + 1, Math.max(DRAMA_SETUP_ATTEMPTS, trailing + 1)) };
}

/** The rows of a stage job since the last one that passed: a passed row whose stage is not accepted any more means the page rolled the stage back, and the rows after it are a new budget. */
const sinceLastPassed = (rows: readonly AutopilotJobRow[]): AutopilotJobRow[] => rows.slice(rows.map(isPassed).lastIndexOf(true) + 1);

/** The shots step: null once V1 is accepted (the review step plans next), otherwise the one next decision. */
export function shotsStep(facts: ShotsStepFacts, ctx: DramaStepContext): Decision | null {
  const run = facts.kind_facts.run;
  const round = facts.production.round, base = { project_id: ctx.project_id, run_id: ctx.run_id };
  const mineAll = jobsOf(facts.jobs, DRAMA_JOB.v1, round), lastV1 = mineAll.at(-1);
  // V1 is already technically accepted but still parked on current_stage === "V1" after a failed shots.v1 row
  // (e.g. V1 C1–C8 gate hit a transient gateway error before advancing or revising). Re-run a shots.v1 row reusing
  // the last plan so stage-executor finishes the checklist gate and advances to C1 without re-submitting cloud tasks.
  if (run?.stages.V1?.accepted && run.current_stage === "V1" && lastV1 && !isPassed(lastV1)) {
    const lastIntent = (lastV1.intent ?? {}) as { plan?: unknown; plan_job_id?: string };
    return {
      kind: "run",
      intent: intent(
        {
          step: "shots",
          key: DRAMA_JOB.v1,
          label: "完成镜头视频门禁与推进（V1）",
          capability: "runtime",
          payload: { ...base, ...(lastIntent.plan ? { plan: lastIntent.plan } : {}), ...(lastIntent.plan_job_id ? { plan_job_id: lastIntent.plan_job_id } : {}) },
          showAttempt: true,
        },
        mineAll.length + 1,
        Math.max(DRAMA_STAGE_ATTEMPTS, mineAll.length + 1),
      ),
    };
  }
  if (run?.stages.V1?.accepted) return null;
  const shots = facts.kind_facts.shots;
  if (!shots) return blockedForOperator(facts, "读不到已通过的文字分镜，没法准备镜头视频。修好后点「继续」或运行 acp autopilot drive。", "accepted P1 unreadable for the shots step");
  // Known before anything runs: a segment whose shape no V1 graph takes, and an R1 whose frozen render config the R1 producer would refuse.
  const unsupported = v1UnsupportedText(shots.segments);
  if (unsupported) return blockedForOperator(facts, `${unsupported}。要先补视频模板或改分镜，处理后运行 acp autopilot drive。`, "V1_SEGMENT_SHAPE_UNSUPPORTED");
  if (shots.render_config_matches === false)
    return blockedForOperator(facts, "渲染合同（R1）冻结的画面规格与已通过的分镜（P1）不一致，R1 会被拒绝。这是平台缺陷，修好后运行 acp autopilot drive。", "SOP_RENDER_CONFIG_DIFFERS_FROM_ACCEPTED_P1");

  if (!run?.stages.R1?.accepted)
    return retryJob(facts, { step: "shots", key: DRAMA_JOB.r1, label: "生成渲染合同（R1）", capability: "runtime", payload: base }, sinceLastPassed(jobsOf(facts.jobs, DRAMA_JOB.r1, round)));

  const mine = jobsOf(facts.jobs, DRAMA_JOB.v1, round), attempts = sinceLastPassed(mine), last = mine.at(-1);
  const partialRework = attempts.some(row => row.outcome?.code === "SOP_V1_VISUAL_CHECKLIST_PARTIAL_REWORK");
  const maxAttempts = partialRework ? Math.max(DRAMA_STAGE_ATTEMPTS, 5) : DRAMA_STAGE_ATTEMPTS;
  if (attempts.length >= maxAttempts) {
    const why = shots.failed_segments.length ? `${shots.failed_segments.slice(0, 6).join("、")} 段没有通过技术检查` : lastMessage(last);
    const countText = maxAttempts === 3 ? "三次" : `${maxAttempts} 次`;
    return { kind: "wait_user", waiting: waiting("retry_round", `镜头视频${countText}都没有通过：${why}。点「再来一轮」重新生成，或「结束」。`, { href: dramaRunHref(ctx.project_id, ctx.run_id) }) };
  }
  // One plan per attempt: a plan no V1 row has used yet, built from the render contract R1 holds now, is the next attempt's.
  const plans = jobsOf(facts.jobs, DRAMA_JOB.v1Plan, round);
  const used = (p: AutopilotJobRow) => mine.some(row => (row.intent as { plan_job_id?: string }).plan_job_id === p.job_id);
  const current = (p: AutopilotJobRow) => Boolean(shots.render_contract) && resultOf<V1PlanResult>(p)?.render_contract?.sha256 === shots.render_contract!.sha256;
  const unused = [...plans].reverse().find(p => isPassed(p) && !used(p) && current(p));
  if (!unused) {
    // The failures that count are the ones since the last plan a V1 row used; every attempt of the round gets its own seeds.
    const lastUsed = plans.map(used).lastIndexOf(true), seedBase = `${facts.production.production_id}:r${round}:v${mine.length + 1}`;
    return retryJob(facts, { step: "shots", key: DRAMA_JOB.v1Plan, label: "准备镜头视频的云端计划", capability: "runtime", payload: { ...base, seed_base: seedBase } }, plans.slice(lastUsed + 1));
  }
  const plan = resultOf<V1PlanResult>(unused)!.plan;
  return { kind: "run", intent: intent({ step: "shots", key: DRAMA_JOB.v1, label: "生成镜头视频（V1）", capability: "runtime", payload: { ...base, plan, plan_job_id: unused.job_id }, showAttempt: true },
    attempts.length + 1, DRAMA_STAGE_ATTEMPTS) };
}
