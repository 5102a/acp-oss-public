/**
 * Step 5 of the MV autopilot, the platform's own rework of a shot (docs/plans/production-autopilot-20261111.md section 8.1): `mv auto` stops at the agent with `rework_needed` when a shot's
 * versions did not pass (or when the user rejected the shot on the page), and with the autopilot's arguments that stop is the autopilot's own job: an OMP try writes a new prompt for the shot
 * (`shots.rework.Sxx.aN`), the Runtime wraps and checks it (`shots.rework_compile.Sxx.aN`), `acp mv rework` builds the shot's next attempt with it (`shots.rework_apply.Sxx.aN`), and when
 * every shot is done the automatic run is woken (`shots.resume.cN`). A pure function of the facts, like the rest of the planner.
 *
 * What the shot may still be reworked is never decided here: the ledgers say it (`shotNextAction`, read into the facts), so the cap of three successful versions per shot and per budget
 * (and the fresh three a user's rejection opens) stays with the MV ledger, and a shot that is out of tries is settled by `mv auto` itself.
 */
import type { Decision } from "../types.ts";
import type { MvReworkShotFact } from "./facts-types.ts";
import type { ReworkCompileResult } from "./rework-compile.ts";
import { REWORK_MAX_ATTEMPTS, reworkJobKey, reworkJobOf, resumeJobKey } from "./jobs.ts";
import { buildReworkPrompt } from "./rework-prompt.ts";
import { ensureJob, openDecision } from "./planner-cast.ts";
import { isOpenJob, isPassedJob, jobsOf, latestJob, mvAutoCommand, msSince, retryOrGiveUp, roundJobs, run, waiting, type MvFacts } from "./planner-util.ts";

/** How long the automatic run is given to take over after it was woken. */
const RESUME_GRACE_MS = 2 * 60_000;
const resultOf = <T>(job: { result: unknown } | null | undefined): T | null => (job?.result ?? null) as T | null;

/** The `--issues` text of `mv rework` (kept in the shot's ledger events): why it is reworked, what the user said, what the new prompt changes. */
export function reworkIssues(shot: MvReworkShotFact, changes: string | null): string {
  const parts = shot.user_reject ? [`用户不认可：${shot.user_reject.reasons.join("、") || "见备注"}${shot.user_reject.note ? `（${shot.user_reject.note}）` : ""}`] : [`自动返修：${shot.reasons.join("、") || "未通过"}`];
  if (changes) parts.push(`新提示词：${changes}`);
  return parts.join("；").replaceAll("\n", " ").slice(0, 480);
}

function shotDecision(facts: MvFacts, shot: MvReworkShotFact): Decision {
  const k = facts.kind_facts, p = facts.production, jobs = roundJobs(facts), root = p.run_root ?? "";
  const writeKey = reworkJobKey("write", shot.shot_id, shot.attempt), compileKey = reworkJobKey("compile", shot.shot_id, shot.attempt), applyKey = reworkJobKey("apply", shot.shot_id, shot.attempt);
  const applying = latestJob(jobs, applyKey);
  if (applying && isOpenJob(applying)) return openDecision(applying, facts);
  const compiled = jobsOf(jobs, compileKey).find(job => isPassedJob(job) && resultOf<ReworkCompileResult>(job)?.ok);
  if (compiled) {
    if (applying && isPassedJob(applying))
      return { kind: "blocked", reason: "MV_REWORK_NOT_RECORDED", waiting: waiting("environment", `镜头 ${shot.shot_id} 的返修命令报告成功，但镜头的账本里没有新的尝试；会自动再看一次`, { href: k.href, command: `acp mv status --run-root ${JSON.stringify(root)}` }) };
    const made = resultOf<ReworkCompileResult>(compiled)!;
    return ensureJob(facts, { step: "shots", job_key: applyKey, label: `镜头 ${shot.shot_id} 返修：建新的一次尝试（mv rework）`, capability: "cli", owner: "system", max_attempts: 2,
      payload: { command: ["mv", "rework", "--run-root", root, "--shot", shot.shot_id, "--prompt-file", made.prompt_file ?? "", "--issues", reworkIssues(shot, made.changes)], rejection_is_attempt: true } }, `镜头 ${shot.shot_id} 的返修命令没成功`)
      ?? { kind: "blocked", reason: "MV_REWORK_NOT_RECORDED", waiting: waiting("environment", "返修命令的结果读不到", { href: k.href }) };
  }
  const writes = jobsOf(jobs, writeKey), compiles = jobsOf(jobs, compileKey);
  const compileOf = (write: { job_id: string }) => compiles.find(job => job.intent.write_job_id === write.job_id);
  for (const write of writes) {
    if (isOpenJob(write)) return openDecision(write, facts);
    if (!isPassedJob(write)) continue;
    const compile = compileOf(write);
    if (!compile)
      return run({ step: "shots", job_key: compileKey, label: `镜头 ${shot.shot_id} 检查新提示词`, max_attempts: 1,
        payload: { write_job_id: write.job_id, shot_id: shot.shot_id, attempt: shot.attempt, reply: (write.result as { reply_text?: string } | null)?.reply_text ?? "", performance: shot.performance, lyrics: shot.lyrics, sing: shot.sing, has_person: shot.has_person, length_frames: shot.length_frames } });
    if (isOpenJob(compile)) return openDecision(compile, facts);
  }
  const last = writes.length ? resultOf<ReworkCompileResult>(compileOf(writes.at(-1)!)) : null;
  if (writes.length >= REWORK_MAX_ATTEMPTS)
    return { kind: "wait_user", waiting: waiting("retry_round", `镜头 ${shot.shot_id} 的新提示词 ${REWORK_MAX_ATTEMPTS} 次都没有通过检查${last?.findings.length ? `：${last.findings.slice(0, 2).join("；")}` : ""}。点「再来一轮」，或结束这次制作`, { href: k.href }) };
  if (facts.caps && facts.spend.model_calls >= facts.caps.model_calls)
    return { kind: "wait_user", waiting: waiting("raise_budget", `模型调用已用满开工时确认的 ${facts.caps.model_calls} 次。在页面上加次数后继续`, { href: k.href, cap: "model_calls" }) };
  if (!k.skill.text || !p.project_id)
    return { kind: "blocked", reason: "MV_REWORK_INPUT_MISSING", waiting: waiting("environment", k.skill.error ?? "导演 Skill 或 MV 项目不可用，无法请导演为镜头写新提示词", { href: k.href }) };
  const attempt = writes.length + 1;
  const prompt = buildReworkPrompt({ skill_text: k.skill.text, shot, attempt, previous: last && !last.ok ? { findings: last.findings } : null });
  return run({ step: "shots", job_key: writeKey, label: `镜头 ${shot.shot_id} 写新提示词（第 ${attempt} 次）`, capability: "omp", max_attempts: REWORK_MAX_ATTEMPTS,
    payload: { project_id: p.project_id, prompt, role: "Director", title: `镜头 ${shot.shot_id} 返修提示词 ${attempt}`, schema: "mv-rework-draft-v1", attempt, shot_id: shot.shot_id, rework_attempt: shot.attempt } });
}

/** Every shot is reworked: wake the automatic run (it stopped at the agent), once per cycle. */
function resumeDecision(facts: MvFacts, cycle: number, stoppedAt: string): Decision | null {
  const stopped = Date.parse(stoppedAt);
  const reworked = facts.jobs.some(job => reworkJobOf(job.job_key)?.kind === "apply" && isPassedJob(job) && Date.parse(job.finished_at ?? "") >= stopped);
  if (!reworked) return null;
  const key = resumeJobKey(cycle), last = latestJob(roundJobs(facts), key), k = facts.kind_facts;
  if (last && isOpenJob(last)) return { kind: "wait_job", detail: "正在叫醒自动运行" };
  if (last && isPassedJob(last)) {
    if (msSince(last.finished_at, facts.now_ms) < RESUME_GRACE_MS) return { kind: "wait_job", detail: "已叫醒自动运行，等它接手返修后的镜头", until_ms: facts.now_ms + 10_000 };
    return { kind: "wait_agent", waiting: waiting("agent", "返修后的镜头已就绪，系统叫醒了自动运行，但它没有接手。请 Agent 用下面的命令继续", { command: mvAutoCommand(facts), href: k.href }) };
  }
  const intent = { step: "shots", job_key: key, label: "镜头返修完成，叫醒自动运行继续", capability: "runtime" as const, owner: "system" as const, max_attempts: 3, payload: { song_id: facts.production.song_id, aspect: facts.production.aspect } };
  return last ? retryOrGiveUp(facts, key, 3, { ...intent }, "叫醒自动运行没成功") : { kind: "run", intent };
}

/**
 * What to do at the automatic run's agent stop when shots need a rework; null when the stop is not about a rework (the caller then asks the agent as before). The first shot that needs
 * one is handled completely (prompt, check, `mv rework`) before the next, so a model call is never made for a shot that cannot be reworked yet.
 */
export function planRework(facts: MvFacts): Decision | null {
  const rework = facts.kind_facts.rework, marker = facts.kind_facts.marker;
  if (!rework || !marker || marker.state !== "agent") return null;
  const first = rework.shots[0];
  return first ? shotDecision(facts, first) : resumeDecision(facts, rework.cycle, marker.updated_at);
}
