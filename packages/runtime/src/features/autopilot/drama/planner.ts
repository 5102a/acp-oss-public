import type { DramaBrief } from "@acp/contract";
import type { Decision, Facts, StepPlanner } from "../types.ts";
import { DRAMA_RETRY_COOLDOWN_MS, finishedMs, intent, lastMessage, waiting, type Spec } from "./planner-util.ts";
import { castStep } from "./planner-cast.ts";
import { storyboardStep } from "./planner-storyboard.ts";
import { shotsStep } from "./planner-shots.ts";
import { deliveryStep, reviewStep } from "./planner-review.ts";
import { p1ShapeRejections, p1ShapeStep } from "./p1-shape.ts";
import { buildBibleWriterPrompt, BIBLE_JOB_PURPOSE, BIBLE_MAX_REPLY_CHARS } from "./bible-writer.ts";
import {
  DRAMA_BIBLE_ATTEMPTS, DRAMA_JOB, DRAMA_SETUP_ATTEMPTS, DRAMA_STAGE_ATTEMPTS, isOpenJob, isPassed, jobsOf, resultOf,
  type BaselineResult, type BibleCheckResult, type DramaKindFacts, type GraphResult, type GridResult, type PrepareResult, type ProjectResult, type RegisterResult, type RunResult,
} from "./model.ts";

/**
 * The planner of the drama kind (plan sections 3.4 and 9): a pure function of the job rows and the facts. One decision per tick; no clock but `facts.now_ms`, no I/O.
 *
 * Phase 1 walks: project, grid, Bible (OMP, up to 3 attempts, each checked), graph, Bible lock, baseline, prepare, run, B0, T1, P1; then it stops with `blocked` /
 * `environment` ("角色与场景的自动化下一期上线", section 9.4). A setup step that passed in any earlier round is never done again; the Bible attempts and the stage attempts are counted per round
 * (the user's "再来一轮" opens a new round). Decision 4: of three attempts that did not pass cleanly the closest usable one continues, with its issues on the job; with no usable one the
 * production waits for the user.
 */
export type DramaFacts = Facts<DramaKindFacts>;

export { DRAMA_RETRY_COOLDOWN_MS };

const dramaBrief = (facts: DramaFacts): DramaBrief => {
  if (facts.production.brief.kind !== "drama") throw new Error("DRAMA_PLANNER_GOT_A_NON_DRAMA_PRODUCTION");
  return facts.production.brief;
};

/**
 * A setup step that runs once and must pass. null = passed (in any round). Used up = blocked (an environment problem: the page says what failed and `acp autopilot drive` after the fix
 * goes on); after the cooldown one more attempt is allowed.
 */
function setupStep(facts: DramaFacts, spec: Spec): Decision | null {
  if (facts.jobs.some(j => j.job_key === spec.key && isPassed(j))) return null;
  const mine = jobsOf(facts.jobs, spec.key, facts.production.round);
  const max = spec.max ?? DRAMA_SETUP_ATTEMPTS;
  const last = mine.at(-1);
  if (mine.length >= max) {
    if (facts.now_ms - finishedMs(last) < DRAMA_RETRY_COOLDOWN_MS) return { kind: "blocked", waiting: waiting("environment", `${spec.label}没有成功：${lastMessage(last)}。修好后点「继续」或运行 acp autopilot drive。`), reason: `${spec.key} failed ${mine.length} times` };
    return { kind: "run", intent: intent(spec, mine.length + 1, mine.length + 1) };
  }
  return { kind: "run", intent: intent(spec, mine.length + 1, max) };
}

const passedResult = <T>(facts: DramaFacts, key: string): T | null => resultOf<T>([...facts.jobs].reverse().find(j => j.job_key === key && isPassed(j)));

// ---- the Bible loop ----------------------------------------------------------------------------------------------------------------------------------------

type BibleDecision = { kind: "chosen"; attempt: number; issues: string[] } | { kind: "decision"; decision: Decision };
function bibleLoop(facts: DramaFacts, brief: DramaBrief, projectId: string): BibleDecision {
  const round = facts.production.round;
  const bibles = jobsOf(facts.jobs, DRAMA_JOB.bible, round), checks = jobsOf(facts.jobs, DRAMA_JOB.bibleCheck, round);
  const run = (decision: Decision): BibleDecision => ({ kind: "decision", decision });
  const checkOf = (attempt: number) => checks.find(c => (c.intent as { bible_attempt?: number }).bible_attempt === attempt);
  const usable = checks.filter(isPassed).map(c => ({ attempt: resultOf<BibleCheckResult>(c)!.bible_attempt, issues: resultOf<BibleCheckResult>(c)!.issues ?? [] }));
  const clean = usable.find(u => u.issues.length === 0);
  if (clean) return { kind: "chosen", attempt: clean.attempt, issues: [] };
  // A reply that came back but is not checked yet gets its check first.
  const unchecked = bibles.find(b => isPassed(b) && !checkOf(b.attempt));
  if (unchecked) return run({ kind: "run", intent: { step: "brief", job_key: DRAMA_JOB.bibleCheck, label: "检查设定草稿", capability: "runtime", owner: "system", max_attempts: 1, payload: { bible_attempt: unchecked.attempt } } });
  if (bibles.length < DRAMA_BIBLE_ATTEMPTS) {
    const previous = [...(resultOf<BibleCheckResult>(checks.at(-1))?.errors ?? []), ...(resultOf<BibleCheckResult>(checks.at(-1))?.issues ?? [])];
    const failedReply = bibles.at(-1) && !isPassed(bibles.at(-1)!) ? [`上一次没有拿到回复：${lastMessage(bibles.at(-1))}`] : [];
    const n = bibles.length + 1;
    const prompt = buildBibleWriterPrompt({ brief, styles: facts.kind_facts.styles, previous_findings: previous.length ? previous : failedReply });
    return run({ kind: "run", intent: { step: "brief", job_key: DRAMA_JOB.bible, label: `起草人物与场景设定（第 ${n}/${DRAMA_BIBLE_ATTEMPTS} 次）`, capability: "omp", owner: "system", max_attempts: DRAMA_BIBLE_ATTEMPTS,
      payload: { purpose: BIBLE_JOB_PURPOSE, project_id: projectId, prompt, role: "Scriptwriter", title: `漫剧设定 ${brief.title}`, max_reply_chars: BIBLE_MAX_REPLY_CHARS } } });
  }
  // All attempts used. Decision 4: the usable draft with the fewest issues continues; none usable: nothing to continue with.
  const best = [...usable].sort((a, b) => a.issues.length - b.issues.length || a.attempt - b.attempt)[0];
  if (best) return { kind: "chosen", attempt: best.attempt, issues: best.issues };
  return run({ kind: "wait_user", waiting: waiting("retry_round", "三次都没有得到可用的人物与场景设定。点「再来一轮」重新起草，或「结束」。") });
}

// ---- stages ------------------------------------------------------------------------------------------------------------------------------------------------

function stageStep(facts: DramaFacts, stage: "T1" | "P1", spec: Spec, rejected: ReadonlyMap<string, string> = new Map()): Decision | null {
  const state = facts.kind_facts.run?.stages[stage];
  if (state?.accepted) return null;
  const mine = jobsOf(facts.jobs, spec.key, facts.production.round);
  // A passed job whose stage is not accepted any more means the page rolled the stage back (plan section 3.4, rule 6): a new budget of attempts.
  // A passed row the P1 shape check sent back (`rejected`) is a failed attempt, not a rollback by the page.
  // Counted from the last such pass: every rollback gets three attempts, and three failures after it end at the card.
  const lastPass = mine.map(j => isPassed(j) && !rejected.has(j.job_id)).lastIndexOf(true), counted = mine.length - (lastPass + 1), budget = DRAMA_STAGE_ATTEMPTS;
  if (counted >= budget) {
    const last = mine.at(-1);
    return { kind: "wait_user", waiting: waiting("retry_round", `${stage === "T1" ? "剧本" : "分镜"}三次都没有通过检查：${rejected.get(last?.job_id ?? "") ?? lastMessage(last)}。点「再来一轮」或「结束」。`) };
  }
  // The stage is one model call: with none left of the start confirmation's budget the card is the user's raise, shown before a row is made that the admission would only refuse.
  if (facts.caps && facts.spend.model_calls >= facts.caps.model_calls)
    return { kind: "wait_user", waiting: waiting("raise_budget", `模型调用已用满开工时确认的 ${facts.caps.model_calls} 次。在页面上加次数后继续`, { cap: "model_calls" }) };
  return { kind: "run", intent: intent({ ...spec, max: budget }, counted + 1, budget) };
}

export const planDrama: StepPlanner<DramaKindFacts> = facts => {
  if (!facts.root_grant) return { kind: "wait_user", waiting: waiting("confirm_start", "确认费用并开工") };
  if (facts.kind_facts.project_gone) return { kind: "fail", end_reason: "source_gone", reason: "漫剧项目已被删除或归档" };
  // The run is canceled by the user (the stop on the page); the SOP write routes are closed to everyone but the driver (AUTOPILOT_OWNS_RUN), and ending the production cancels the run only after the
  // production itself ended. A platform defect is a failed job (`fatal` comes from the driver then), never a canceled run.
  if (facts.kind_facts.run?.status === "canceled") return { kind: "fail", end_reason: "user_stopped", reason: "SOP 运行已被取消", user_words: "你在页面上停止了这部漫剧的制作。" };
  const brief = dramaBrief(facts);
  const open = facts.jobs.find(isOpenJob);
  if (open) {
    if (open.state === "unknown") return { kind: "blocked", waiting: { ...waiting("reconcile", "结果未知，正在只读对账，不会重提"), command: `acp autopilot get ${facts.production.production_id}` }, reason: `${open.job_key} unknown` };
    if (open.state === "waiting_user") return { kind: "wait_user", waiting: waiting("human_gate", open.label) };
    return { kind: "wait_job", detail: open.label, ...(open.not_before_ms ? { until_ms: open.not_before_ms } : {}) };
  }

  const project = setupStep(facts, { step: "brief", key: DRAMA_JOB.project, label: "创建项目并登记梗概", capability: "runtime", payload: { title: brief.title, idea: brief.idea } });
  if (project) return project;
  const projectResult = passedResult<ProjectResult>(facts, DRAMA_JOB.project)!;
  const grid = setupStep(facts, { step: "brief", key: DRAMA_JOB.grid, label: "划分分段网格", capability: "runtime", payload: { episode_seconds: brief.episode_seconds } });
  if (grid) return grid;
  const gridResult = passedResult<GridResult>(facts, DRAMA_JOB.grid)!;

  const needsBible = !facts.jobs.some(j => j.job_key === DRAMA_JOB.register && isPassed(j));
  let chosen: { attempt: number; issues: string[] } | null = null;
  if (needsBible) {
    const loop = bibleLoop(facts, brief, projectResult.project_id);
    if (loop.kind === "decision") return loop.decision;
    chosen = loop;
  }
  const graph = setupStep(facts, { step: "brief", key: DRAMA_JOB.graph, label: "搭建创作图并编译", capability: "runtime",
    payload: { project_id: projectResult.project_id, episode_seconds: brief.episode_seconds, grid: { segment_ids: gridResult.segment_ids, segment_frames: gridResult.segment_frames }, seed: projectResult.seed } });
  if (graph) return graph;
  const graphResult = passedResult<GraphResult>(facts, DRAMA_JOB.graph)!;
  const register = setupStep(facts, { step: "brief", key: DRAMA_JOB.register, label: "锁定人物与场景设定", capability: "runtime",
    payload: { project_id: projectResult.project_id, from_attempt: chosen?.attempt ?? 0, issues: chosen?.issues ?? [], graph: graphResult } });
  if (register) return register;
  const registerResult = passedResult<RegisterResult>(facts, DRAMA_JOB.register)!;
  const baseline = setupStep(facts, { step: "brief", key: DRAMA_JOB.baseline, label: "建立并锁定项目基线", capability: "runtime", payload: { project_id: projectResult.project_id } });
  if (baseline) return baseline;
  void passedResult<BaselineResult>(facts, DRAMA_JOB.baseline);
  const prepare = setupStep(facts, { step: "brief", key: DRAMA_JOB.prepare, label: "准备分阶段计划", capability: "runtime", payload: { project_id: projectResult.project_id, bible: registerResult.bible } });
  if (prepare) return prepare;
  const prepareResult = passedResult<PrepareResult>(facts, DRAMA_JOB.prepare)!;
  const runStep = setupStep(facts, { step: "brief", key: DRAMA_JOB.run, label: "建立制作运行", capability: "runtime", payload: { project_id: projectResult.project_id, plan: prepareResult.plan } });
  if (runStep) return runStep;
  const run = passedResult<RunResult>(facts, DRAMA_JOB.run)!;

  const stagePayload = { project_id: projectResult.project_id, run_id: run.run_id };
  if (!facts.kind_facts.run?.stages.B0?.accepted) {
    const b0 = setupStep(facts, { step: "brief", key: DRAMA_JOB.b0, label: "确认立项基线（B0）", capability: "runtime", payload: stagePayload });
    if (b0) return b0;
  }
  const t1 = stageStep(facts, "T1", { step: "script", key: DRAMA_JOB.t1, label: "写剧本（T1）", capability: "runtime", payload: stagePayload, showAttempt: true });
  if (t1) return t1;
  const p1 = stageStep(facts, "P1", { step: "breakdown", key: DRAMA_JOB.p1, label: "写文字分镜（P1）", capability: "runtime", payload: stagePayload, showAttempt: true },
    p1ShapeRejections(facts.jobs, facts.production.round));
  if (p1) return p1;
  // The steps after the setup, in order: each is null once its stages are accepted, and the first that is not decides (plan section 9.3 steps 4 to 8).
  const ctx = { project_id: projectResult.project_id, run_id: run.run_id, brief };
  // The accepted P1 must fit the two-hander shape of v1 before the roles and scenes are made (section 9.3 step 3): one that does not is sent back as a failed P1 attempt.
  const shape = p1ShapeStep(facts, ctx);
  if (shape) return shape;
  return castStep(facts, ctx) ?? storyboardStep(facts, ctx) ?? shotsStep(facts, ctx) ?? reviewStep(facts, ctx) ?? deliveryStep(facts, ctx);
};
