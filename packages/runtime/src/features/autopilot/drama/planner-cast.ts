import { DramaBibleDraft, type DramaAssetDraft, type DramaBrief } from "@acp/contract";
import { snapshotHash } from "../../../execution/json-snapshot.ts";
import type { AutopilotJobRow, Decision, Facts } from "../types.ts";
import { buildAssetWriterPrompt, ASSET_JOB_PURPOSE, ASSET_MAX_REPLY_CHARS } from "./asset-writer.ts";
import {
  DRAMA_ASSET_ATTEMPTS, DRAMA_JOB, DRAMA_SETUP_ATTEMPTS, DRAMA_STAGE_ATTEMPTS, isPassed, jobsOf, resultOf,
  type A1PlanResult, type AssetCheckResult, type BibleCheckResult, type DramaKindFacts, type RegisterResult,
} from "./model.ts";
import { DRAMA_RETRY_COOLDOWN_MS, finishedMs, intent, lastMessage, trailingFailures, waiting, type Spec } from "./planner-util.ts";
import type { A1Scope } from "./plans/a1-scope.ts";
import type { DramaStepContext } from "./planner-step-context.ts";

/**
 * The cast step of the drama planner (plan section 9.3 step 4, stage A1, phase 2): from the accepted P1 to the user's approval of the roles and scenes.
 *
 *   asset writer (OMP, up to 3 attempts, each checked)  ->  plan job (workflows, routes, the frozen cloud plan)  ->  A1 stage job (cloud images and voices, validated)
 *   ->  the user's approval on the page (the SOP's human checkpoint; the production waits)  ->  advance job (A1 accepted, the run moves on)  ->  null (the storyboard step plans next).
 *
 * A rejected approval, a failed stage and a page rollback each make another attempt of plan + stage with new seeds (three per round); the descriptions of the round stay. Pure, like the rest of the
 * planner: the facts say what the run, the checkpoint and the jobs show, and one decision comes out.
 */
type CastFacts = Facts<DramaKindFacts>;
export type CastContext = DramaStepContext;

/** The page that shows the run (the role and scene images and voices are looked at and approved there). */
export const dramaRunHref = (projectId: string, runId: string): string => `/productions?drama=${projectId}:${runId}`;

/** The Bible draft the production locked: the usable draft of the attempt the register job adopted, from the round that register job ran in. */
export function lockedBibleDraft(jobs: readonly AutopilotJobRow[]): DramaBibleDraft | null {
  const register = [...jobs].reverse().find(j => j.job_key === DRAMA_JOB.register && isPassed(j));
  const from = resultOf<RegisterResult>(register)?.from_attempt;
  const check = jobs.find(j => j.job_key === DRAMA_JOB.bibleCheck && j.round === register?.round && isPassed(j) && resultOf<BibleCheckResult>(j)?.bible_attempt === from);
  const parsed = DramaBibleDraft.safeParse(resultOf<BibleCheckResult>(check)?.draft);
  return parsed.success ? parsed.data : null;
}

type AssetChoice = { kind: "chosen"; draft: DramaAssetDraft } | { kind: "decision"; decision: Decision };
/**
 * The asset writer loop (the shape of the Bible loop): a reply that came back gets its check; usable and clean wins; of three attempts without a clean one the usable one with the fewest issues
 * continues. Only the writers and checks of the current scope count: the check wants a description of exactly the scenes and character states the accepted P1 uses, so after a page rollback
 * whose new P1 uses others the descriptions are written again, with three new attempts. (A writer row without `scope_sha` predates the field and counts as the current scope's.)
 */
function assetLoop(facts: CastFacts, ctx: CastContext, bible: DramaBibleDraft, scope: A1Scope): AssetChoice {
  const round = facts.production.round, scopeSha = snapshotHash(scope);
  const allChecks = jobsOf(facts.jobs, DRAMA_JOB.assetsCheck, round), ofScope = (c: AutopilotJobRow) => { const s = (c.intent as { scope?: unknown }).scope; return s === undefined || snapshotHash(s) === scopeSha; };
  const writers = jobsOf(facts.jobs, DRAMA_JOB.assets, round).filter(w => {
    const sha = (w.intent as { scope_sha?: string }).scope_sha;
    if (sha !== undefined) return sha === scopeSha;
    // A writer from before the field: its check (when there is one) says which scope it wrote for.
    const check = allChecks.find(c => (c.intent as { asset_attempt?: number }).asset_attempt === w.attempt);
    return !check || ofScope(check);
  });
  const checks = allChecks.filter(ofScope);
  const run = (decision: Decision): AssetChoice => ({ kind: "decision", decision });
  const checkOf = (attempt: number) => checks.find(c => (c.intent as { asset_attempt?: number }).asset_attempt === attempt);
  const usable = checks.filter(isPassed).map(c => ({ result: resultOf<AssetCheckResult>(c)! })).filter(u => u.result.draft);
  const clean = usable.find(u => u.result.issues.length === 0);
  if (clean) return { kind: "chosen", draft: clean.result.draft! };
  const unchecked = writers.find(w => isPassed(w) && !checkOf(w.attempt));
  if (unchecked) return run({ kind: "run", intent: intent({ step: "cast", key: DRAMA_JOB.assetsCheck, label: "检查角色与场景描述", capability: "runtime",
    payload: { project_id: ctx.project_id, run_id: ctx.run_id, asset_attempt: unchecked.attempt, scope, display_names: bible.characters.map(c => c.name) } }, 1, 1) });
  if (writers.length < DRAMA_ASSET_ATTEMPTS) {
    const lastCheck = resultOf<AssetCheckResult>(checks.at(-1)), previous = [...(lastCheck?.errors ?? []), ...(lastCheck?.issues ?? [])];
    const failedReply = writers.at(-1) && !isPassed(writers.at(-1)!) ? [`上一次没有拿到回复：${lastMessage(writers.at(-1))}`] : [];
    const n = writers.length + 1;
    const prompt = buildAssetWriterPrompt({ brief: ctx.brief, draft: bible, scope, previous_findings: previous.length ? previous : failedReply });
    return run({ kind: "run", intent: { step: "cast", job_key: DRAMA_JOB.assets, label: `描述角色与场景的画面（第 ${n}/${DRAMA_ASSET_ATTEMPTS} 次）`, capability: "omp", owner: "system", max_attempts: DRAMA_ASSET_ATTEMPTS,
      payload: { purpose: ASSET_JOB_PURPOSE, scope_sha: scopeSha, project_id: ctx.project_id, prompt, role: "Scriptwriter", title: `漫剧角色与场景描述 ${ctx.brief.title}`, max_reply_chars: ASSET_MAX_REPLY_CHARS } } });
  }
  const best = [...usable].sort((a, b) => a.result.issues.length - b.result.issues.length || a.result.asset_attempt - b.result.asset_attempt)[0];
  if (best) return { kind: "chosen", draft: best.result.draft! };
  return run({ kind: "wait_user", waiting: waiting("retry_round", "三次都没有得到可用的角色与场景描述。点「再来一轮」重新描述，或「结束」。") });
}

/** A runtime job that is done when it passed and otherwise retried a few times in a row, then held until the cooldown (a failure the environment may have fixed). */
function retryJob(facts: CastFacts, spec: Spec, rows: readonly AutopilotJobRow[]): Decision {
  const trailing = trailingFailures(rows), last = rows.at(-1);
  if (trailing >= DRAMA_SETUP_ATTEMPTS && facts.now_ms - finishedMs(last) < DRAMA_RETRY_COOLDOWN_MS)
    return { kind: "blocked", waiting: waiting("environment", `${spec.label}没有成功：${lastMessage(last)}。修好后点「继续」或运行 acp autopilot drive。`), reason: `${spec.key} failed ${trailing} times` };
  return { kind: "run", intent: intent(spec, rows.length + 1, Math.max(DRAMA_SETUP_ATTEMPTS, trailing + 1)) };
}

/** The cast step: null once A1 is accepted (the storyboard step plans next), otherwise the one next decision. */
export function castStep(facts: CastFacts, ctx: CastContext): Decision | null {
  const a1 = facts.kind_facts.run?.stages.A1;
  if (a1?.accepted) return null;
  const scope = facts.kind_facts.a1_scope, bible = lockedBibleDraft(facts.jobs);
  if (!scope) return { kind: "blocked", waiting: waiting("environment", "读不到已通过的文字分镜，没法确定要出哪些角色和场景图。修好后点「继续」或运行 acp autopilot drive。"), reason: "accepted P1 unreadable" };
  if (!bible) return { kind: "blocked", waiting: waiting("environment", "找不到定稿的人物与场景设定草稿，没法描述角色和场景。修好后点「继续」或运行 acp autopilot drive。"), reason: "locked Bible draft not found" };

  const round = facts.production.round, mine = jobsOf(facts.jobs, DRAMA_JOB.a1, round), last = mine.at(-1);
  const hasOutputs = (a1?.outputs ?? 0) > 0, decision = facts.kind_facts.a1_checkpoint?.status ?? null;
  const base = { project_id: ctx.project_id, run_id: ctx.run_id };

  // The user (or collaborative agent gate) approved these outputs: advance the stage.
  const collaborativeAutoApprove = ctx.brief.auto_approve_gates === true;
  if (hasOutputs && decision === "approved") return retryJob(facts, { step: "cast", key: DRAMA_JOB.a1Advance, label: "角色与场景已批准，推进到下一阶段", capability: "runtime", payload: base }, jobsOf(facts.jobs, DRAMA_JOB.a1Advance, round));
  if (hasOutputs && last && isPassed(last) && decision !== "rejected") {
    if (collaborativeAutoApprove) return retryJob(facts, { step: "cast", key: DRAMA_JOB.a1Advance, label: "人机协作门禁自动审验并批准角色与场景，推进到下一阶段", capability: "runtime", payload: { ...base, collaborative_approve: true } }, jobsOf(facts.jobs, DRAMA_JOB.a1Advance, round));
    return { kind: "wait_user", waiting: waiting("human_gate", "角色与场景已生成，请在页面上逐个看图、听音色后批准；不认可会用新的随机数重新生成。", { href: dramaRunHref(ctx.project_id, ctx.run_id) }) };
  }

  // Another attempt: the stage failed, the user rejected the outputs, the page rolled the stage back, or this round has none yet. Three attempts per round; a rollback by the page (a passed row
  // whose outputs are gone) opens three new ones. The first A1 row after the rollback carries `after_rollback`, so the count starts there for every later look too (a failure after the rollback
  // must not end it at once). A rejection is not a rollback: the user's 不认可 counts as one of the three, otherwise every rejection would pay for a new set without limit.
  const rollback = Boolean(last && isPassed(last) && !hasOutputs);
  const freshFrom = rollback ? mine.length : mine.map(row => (row.intent as { after_rollback?: boolean }).after_rollback === true).lastIndexOf(true);
  const counted = freshFrom >= 0 ? mine.length - freshFrom : mine.length, budget = DRAMA_STAGE_ATTEMPTS;
  if (counted >= budget)
    return { kind: "wait_user", waiting: waiting("retry_round", `角色与场景三次都没有通过：${decision === "rejected" ? "你都没有批准" : lastMessage(last)}。点「再来一轮」或「结束」。`) };

  const choice = assetLoop(facts, ctx, bible, scope);
  if (choice.kind === "decision") return choice.decision;

  // One plan per attempt: a plan that no A1 row has used yet is the next attempt's.
  const plans = jobsOf(facts.jobs, DRAMA_JOB.a1Plan, round);
  const used = (p: AutopilotJobRow) => mine.some(row => (row.intent as { plan_job_id?: string }).plan_job_id === p.job_id);
  // ...and was built from the descriptions chosen now (a plan from the descriptions of an earlier scope would miss the new scenes or states).
  const current = (p: AutopilotJobRow) => { const a = (p.intent as { assets?: unknown }).assets; return a === undefined || snapshotHash(a) === snapshotHash(choice.draft); };
  const unused = [...plans].reverse().find(p => isPassed(p) && !used(p) && current(p));
  if (!unused) {
    // The failures that count are the ones since the last plan an A1 row used.
    const lastUsed = plans.map(used).lastIndexOf(true), seedBase = `${facts.production.production_id}:r${round}:a${mine.length + 1}`;
    return retryJob(facts, { step: "cast", key: DRAMA_JOB.a1Plan, label: "准备角色与场景的云端计划", capability: "runtime", payload: { ...base, assets: choice.draft, seed_base: seedBase } }, plans.slice(lastUsed + 1));
  }
  const plan = resultOf<A1PlanResult>(unused)!.plan;
  return { kind: "run", intent: intent({ step: "cast", key: DRAMA_JOB.a1, label: "生成角色与场景（A1）", capability: "runtime", payload: { ...base, plan, plan_job_id: unused.job_id, ...(rollback ? { after_rollback: true } : {}) }, max: budget, showAttempt: true }, counted + 1, budget) };
}
