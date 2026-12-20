import { DRAMA_SOP_STAGES, type DramaSopStage } from "@acp/contract";
import type { AutopilotJobRow, Decision, Facts } from "../types.ts";
import { DRAMA_JOB, DRAMA_SETUP_ATTEMPTS, isPassed, jobsOf, type DramaKindFacts } from "./model.ts";
import { DRAMA_RETRY_COOLDOWN_MS, finishedMs, intent, lastMessage, trailingFailures, waiting, type Spec } from "./planner-util.ts";
import { dramaRunHref } from "./planner-cast.ts";
import type { DramaStepContext } from "./planner-step-context.ts";

/**
 * The review step (plan section 9.3 step 7: C1, then E1 with the user's approval of the episode) and the delivery step (step 8: D1) of the drama planner, phase 3 line C.
 *
 *   C1 boundary contract (in process)  ->  E1 episode cut (ffmpeg, in process)  ->  the user looks at the cut on the run page and approves it (the SOP's human checkpoint; the production waits)
 *   ->  the advance after the approval (E1 accepted)  ->  D1 delivery manifest (in process)  ->  done (the production is completed).
 *
 * C1, E1 and D1 are deterministic: the same accepted parents give the same result, so a failure is the environment's or an upstream defect, never a reason to make another version. A failed row
 * is tried again a few times in a row, then held for the cooldown with the reason and `acp autopilot drive` (plan section 11). The user who does not want the cut rolls the run back on the page to
 * the step to redo (the rollback dialog, SOP decide rework); the planner of that step plans again because its stage is no longer accepted, and this step runs again on the new parents.
 * Pure, like the rest of the planner: the facts say what the run, the checkpoint and the jobs show, and one decision comes out.
 */
type ReviewPlannerFacts = Facts<DramaKindFacts>;

const indexOf = (stage: DramaSopStage): number => DRAMA_SOP_STAGES.indexOf(stage);
/** The run is past a stage: the stage was accepted and the run moved on (a stage accepted while the run still stands on it has to be advanced first). */
const isPast = (facts: ReviewPlannerFacts, stage: DramaSopStage): boolean => {
  const run = facts.kind_facts.run;
  return Boolean(run?.stages[stage]?.accepted && indexOf(run.current_stage) > indexOf(stage));
};

/** The rows of a job since its last passed row: what it has tried since it last worked (after a page rollback the job runs again and counts from 1). */
export function rowsSinceLastPass(rows: readonly AutopilotJobRow[]): AutopilotJobRow[] {
  let last = -1;
  rows.forEach((row, i) => { if (isPassed(row)) last = i; });
  return rows.slice(last + 1);
}

/**
 * A deterministic job: run it; failed a few times in a row, it is held until the cooldown has passed (the environment may be fixed by then), with the reason and the command that carries the
 * production on. The same rule as `retryJob` of the cast step, counted since the job last passed.
 */
function deterministicJob(facts: ReviewPlannerFacts, spec: Spec, rows: readonly AutopilotJobRow[]): Decision {
  const since = rowsSinceLastPass(rows), trailing = trailingFailures(since), last = since.at(-1);
  if (trailing >= DRAMA_SETUP_ATTEMPTS && facts.now_ms - finishedMs(last) < DRAMA_RETRY_COOLDOWN_MS) {
    const card = waiting("environment", `${spec.label}没有成功：${lastMessage(last)}。修好后点「继续」或运行 acp autopilot drive。`);
    return { kind: "blocked", waiting: { ...card, command: `acp autopilot drive ${facts.production.production_id}` }, reason: `${spec.key} failed ${trailing} times` };
  }
  return { kind: "run", intent: intent(spec, since.length + 1, Math.max(DRAMA_SETUP_ATTEMPTS, since.length + 1)) };
}

/** The card while the cut waits for the user's look. */
export function episodeGateLabel(seconds: number | null): string {
  const length = seconds ? `（${Math.round(seconds)} 秒）` : "";
  return `整集成片${length}已合成，请在页面上从头看一遍后批准；要改哪里，就在页面上退回到那一步，平台会接着自动重做。`;
}
/** The card after the user did not pass the cut: C1 and E1 would only make the same cut again, so the change is the user's rollback to the step to redo. */
export const EPISODE_REJECTED_LABEL = "你没有通过这一版成片。成片由前面各步原样合成，直接重做结果不变：请在页面上打开要改的那一步（例如「镜头视频」），点「退回到这一步修改」，平台会接着自动重做。";

/** The review step: null once E1 is accepted and the run is past it (the delivery step plans next), otherwise the one next decision. */
export function reviewStep(facts: ReviewPlannerFacts, ctx: DramaStepContext): Decision | null {
  const run = facts.kind_facts.run;
  if (isPast(facts, "E1")) return null;
  if (!run) return { kind: "blocked", waiting: waiting("environment", "读不到这部漫剧的制作运行，没法合成成片。修好后点「继续」或运行 acp autopilot drive。"), reason: "SOP run unreadable" };
  const round = facts.production.round, base = { project_id: ctx.project_id, run_id: ctx.run_id };
  if (!isPast(facts, "C1")) return deterministicJob(facts, { step: "review", key: DRAMA_JOB.c1, label: "核对镜头接缝（C1）", capability: "runtime", payload: base }, jobsOf(facts.jobs, DRAMA_JOB.c1, round));

  const e1 = run.stages.E1, hasCut = (e1?.outputs ?? 0) > 0, decision = facts.kind_facts.e1_checkpoint?.status ?? null;
  const collaborativeAutoApprove = ctx.brief.auto_approve_gates === true;
  const advance: Spec = { step: "review", key: DRAMA_JOB.e1Advance, label: "成片已批准，推进到交付", capability: "runtime", payload: base };
  // Accepted but the run still stands on E1 (the advance did not get through): the advance moves it on.
  if (e1?.accepted) return deterministicJob(facts, advance, jobsOf(facts.jobs, DRAMA_JOB.e1Advance, round));
  // The user approved exactly this cut: the stage is accepted by an advance, and the run moves on to the delivery.
  if (hasCut && decision === "approved") return deterministicJob(facts, advance, jobsOf(facts.jobs, DRAMA_JOB.e1Advance, round));
  // The cut is made and passed its checks; under collaborative gate mode, auto-approve and advance; otherwise wait for the user.
  if (hasCut && e1?.status === "awaiting_human") {
    if (decision === "rejected") return { kind: "wait_user", waiting: waiting("human_gate", EPISODE_REJECTED_LABEL, { href: `${dramaRunHref(ctx.project_id, ctx.run_id)}&step=shots` }) };
    if (collaborativeAutoApprove) {
      const advRows = rowsSinceLastPass(jobsOf(facts.jobs, DRAMA_JOB.e1Advance, round));
      const lastAdv = advRows.at(-1);
      const v1Attempt = run.stages.V1?.attempt ?? 1;
      if (lastAdv?.state === "failed" && lastAdv.outcome?.code === "SOP_E1_VISUAL_CHECKLIST_FAILED" && v1Attempt >= 3) {
        return { kind: "wait_user", waiting: waiting("human_gate", `强视觉 Checklist 门禁拦截，已阻断自动放行：${lastAdv.outcome.message}。请退回「镜头视频」重做不合格片段。`, { href: `${dramaRunHref(ctx.project_id, ctx.run_id)}&step=shots` }) };
      }
      return deterministicJob(facts, { ...advance, label: "人机协作门禁自动审验并批准成片，推进到交付", payload: { ...base, collaborative_approve: true } }, jobsOf(facts.jobs, DRAMA_JOB.e1Advance, round));
    }
    return { kind: "wait_user", waiting: waiting("human_gate", episodeGateLabel(facts.kind_facts.review?.episode?.duration_sec ?? null), { href: `${dramaRunHref(ctx.project_id, ctx.run_id)}&step=review` }) };
  }
  return deterministicJob(facts, { step: "review", key: DRAMA_JOB.e1, label: "合成整集成片（E1）", capability: "runtime", payload: base }, jobsOf(facts.jobs, DRAMA_JOB.e1, round));
}

/** The delivery step, the last one: D1 accepted is done (the driver completes the production; a drama has no platform drafts, so not `delivered`), otherwise the D1 job. */
export function deliveryStep(facts: ReviewPlannerFacts, ctx: DramaStepContext): Decision {
  const run = facts.kind_facts.run;
  // Done once the advance after D1 completed the run; D1 accepted while the run is still open runs the D1 job again, which only completes it.
  if (run?.stages.D1?.accepted && run.status === "completed") return { kind: "done" };
  if (!run) return { kind: "blocked", waiting: waiting("environment", "读不到这部漫剧的制作运行，没法交付。修好后点「继续」或运行 acp autopilot drive。"), reason: "SOP run unreadable" };
  return deterministicJob(facts, { step: "delivery", key: DRAMA_JOB.d1, label: "生成交付清单（D1）", capability: "runtime", payload: { project_id: ctx.project_id, run_id: ctx.run_id } },
    jobsOf(facts.jobs, DRAMA_JOB.d1, facts.production.round));
}
