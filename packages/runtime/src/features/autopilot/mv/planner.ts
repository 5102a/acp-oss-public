/**
 * The MV planner (docs/plans/production-autopilot-20261111.md section 8.1): `planMv(facts)` is a pure function that answers "what next" for one tick. It never reads a file or calls a service;
 * everything it knows is in the facts. Before the storyboard is confirmed it runs the window and cast steps (planner-cast.ts); after the user's 确认分镜 the run belongs to
 * AutomaticMvExecution and the planner only mirrors its marker (steps 5 to 8). It never decides for the user: every human gate is a wait_user card.
 * Two things in the confirmed half are the platform's own jobs: a user's page edits on the pushed storyboard are replanned by the cast pipeline in the next job-key generation
 * (planner-cast.ts, `.p<n>`), and a stop of the automatic run at the agent because shots need a rework is answered by the OMP prompt, compile and `mv rework` jobs of rework.ts.
 */
import type { Decision, StepPlanner } from "../types.ts";
import type { MvBrief } from "@acp/contract/autopilot";
import type { MvKindFacts } from "./facts-types.ts";
import { MV_JOB } from "./jobs.ts";
import { ensureJob, keyframeWorkGroup, planCast, replanContextOf, assetReplanContextOf } from "./planner-cast.ts";
import { assetImageOf } from "./jobs.ts";
import { giveUp, retryOrGiveUp } from "./planner-util.ts";
import { planRework } from "./rework.ts";
import { msSince, waiting, type MvFacts } from "./planner-util.ts";
import { isOpenJob, run } from "./planner-util.ts";
import { openDecision } from "./planner-cast.ts";
import { latestAttempt } from "../job-rules.ts";
import { MV_OUTLINE_SCHEMA, mvOutlineFeasibility } from "@acp/contract";
import { OUTLINE_WRITE, attemptOf, isMarkedWrite, outlineCheckKey, outlineContextOf, outlineDraft, outlinePickKey, outlineSourceDigest, pickOutline, type OutlineCheckResult } from "./outline.ts";
import { buildOutlinePrompt } from "./outline-prompt.ts";

/** The confirmed run is expected to have a marker within this long; later than that the production asks the agent to continue it. */
export const MARKER_GRACE_MS = 2 * 60_000;
const WATCH_MS = 30_000;

function downstream(facts: MvFacts): Decision {
  const k = facts.kind_facts, marker = k.marker, board = k.storyboard!;
  if (k.stages.length && k.stages.every(stage => stage.state === "done" || stage.state === "skipped")) return { kind: "done" };
  const gate = k.stages.find(stage => stage.state === "waiting_user");
  if (gate && k.stages.slice(0, k.stages.indexOf(gate)).every(stage => stage.state === "done" || stage.state === "skipped"))
    return { kind: "wait_user", waiting: waiting("human_gate", gate.detail, { href: k.href }) };
  if (marker?.state === "delivered") return { kind: "delivered", detail: "交付包已就绪：成片、封面和字幕可以在页面下载。存平台草稿需要能操作浏览器的 Agent" };
  if (!marker) {
    if (msSince(board.confirmed_at, facts.now_ms) > MARKER_GRACE_MS)
      return { kind: "wait_agent", waiting: waiting("agent", "你已确认分镜，但系统还没有接手生成。请 Agent 用下面的命令继续", { command: `acp mv auto --song ${facts.production.song_id} --aspect ${facts.production.aspect} --run-root ${JSON.stringify(facts.production.run_root ?? "")}`, href: k.href }) };
    return { kind: "wait_job", detail: "你已确认分镜，系统正在接手生成", until_ms: facts.now_ms + 10_000 };
  }
  switch (marker.state) {
    case "queued": case "running": case "done":
      return { kind: "wait_job", detail: marker.message, until_ms: facts.now_ms + WATCH_MS };
    case "waiting_user":
      return { kind: "wait_user", waiting: waiting("human_gate", gate?.detail ?? marker.message, { href: k.href }) };
    case "agent":
      // The stop at the agent is the platform's own job when shots need a rework (rework.ts); any other reason for the stop is still the agent's.
      return planRework(facts) ?? { kind: "wait_agent", waiting: waiting("agent", marker.message, { command: `acp mv auto --song ${facts.production.song_id} --aspect ${facts.production.aspect} --run-root ${JSON.stringify(facts.production.run_root ?? "")}`, href: k.href }) };
    default:
      return { kind: "blocked", reason: "MV_RUN_BLOCKED", waiting: waiting("environment", marker.message, { href: k.href }) };
  }
}

export const planMv: StepPlanner<MvKindFacts> = (facts) => {
  const k = facts.kind_facts, p = facts.production, brief = p.brief as MvBrief;
  if (!k.song.found || !k.song.finalized_version_id) return { kind: "fail", end_reason: "source_gone", reason: "这首歌已经不存在或不再是定稿，这个制作无法继续。请新建一个制作" };
  if (k.run.version_id && k.run.version_id !== k.song.finalized_version_id)
    return { kind: "fail", end_reason: "source_gone", reason: "这首歌换了定稿版本，原来的选段和分镜已作废，这个制作无法继续。请新建一个制作" };
  if (k.run.closed) return { kind: "fail", end_reason: "user_ended", reason: "这次 MV 运行已被结束（mv close）" };
  const preparation = brief.flow_version === "script_first" ? k.preparation : null;
  if (brief.flow_version === "script_first") {
    if (!preparation) return { kind: "blocked", reason: "MV_PREPARATION_MISSING", waiting: waiting("environment", "本次制作的准备记录不存在，不能继续", { href: k.href }) };
    if (preparation.song_id !== p.song_id || preparation.version_id !== k.song.finalized_version_id) return { kind: "fail", end_reason: "source_gone", reason: "歌曲或定稿版本已变化，请新建制作" };
    if (!preparation.scope) return { kind: "wait_user", waiting: waiting("human_gate", "请先选择推荐片段或整首歌", { href: k.href }) };
  }
  if (k.storyboard?.confirmed && !preparation) return downstream(facts);

  if (!k.run.window_ready) {
    const root = p.run_root ?? "";
    const windowed = ensureJob(facts, { step: "window", job_key: MV_JOB.window, label: "选定 MV 片段", capability: "cli", owner: "system", max_attempts: 3,
      payload: { command: ["mv", "auto", "--run-root", root, "--song", p.song_id ?? "", "--aspect", p.aspect ?? "", "--scope", brief.flow_version === "script_first" ? preparation!.scope! : brief.length === "full" ? "full" : "excerpt", ...(brief.flow_version === "script_first" ? [] : ["--type", brief.type, ...(brief.singer.mode === "scene_only" ? ["--scene-only"] : [])])] } },
      "选定片段没成功");
    if (windowed) return windowed;
    return { kind: "blocked", reason: "MV_WINDOW_NOT_READY", waiting: waiting("environment", "选段命令已结束，但运行目录里还没有选定的窗口", { href: k.href }) };
  }
  if (preparation) {
    if (!k.director || !preparation.scope_digest || k.director.window.scope !== preparation.scope) return { kind: "blocked", reason: "MV_OUTLINE_SOURCE_MISSING", waiting: waiting("environment", "选段事实不可用或与所选范围不一致", { href: k.href }) };
    const source = outlineSourceDigest(k.director, preparation.scope_digest);
    if (preparation.confirmed) {
      if (brief.flow_version === "script_first" && brief.preflight_policy && !preparation.outline_review) return { kind: "wait_user", waiting: waiting("human_gate", "大纲缺少前置验收证据，请重新检查并确认", { href: k.href }) };
      if (preparation.source_digest !== source) return { kind: "blocked", reason: "MV_OUTLINE_SOURCE_CHANGED", waiting: waiting("environment", "歌曲或选段已变化，已确认的大纲不再适用", { href: k.href }) };
      for (const asset of preparation.assets ?? []) {
        if (!asset.generation) continue;
        const key = `cast.asset.${asset.asset_id}.g${asset.generation}`, rows = facts.jobs.filter(job => job.job_key === key), last = rows.at(-1);
        if (last && (last.state === "passed" || last.state === "passed_with_issues")) continue;
        if (last && isOpenJob(last)) return openDecision(last, facts);
        const attempts = facts.jobs.filter(job => job.round === p.round && assetImageOf(job.job_key) === asset.asset_id && ["passed", "passed_with_issues", "failed"].includes(job.state)).length;
        if (attempts >= 3) return { kind: "wait_user", waiting: waiting("retry_round", `「${asset.description}」本轮已尝试三次，请再来一轮或结束制作`, { href: k.href }) };
        if (facts.caps && facts.spend.keyframes >= facts.caps.keyframes) return { kind: "wait_user", waiting: waiting("raise_budget", "人物、场景与分镜图已用满开工时确认的张数，请加预算", { href: k.href, cap: "keyframes" }) };
        const intent = { step: "cast", job_key: key, label: `生成${asset.kind === "person" ? "人物" : "场景"}：${asset.description}`.slice(0, 60), capability: "runtime" as const, owner: "system" as const, max_attempts: 3,
          payload: { shot_id: asset.asset_id, description: asset.description, route: "t2i", prompt: `${asset.kind === "person" ? "18–25岁成年人形象参考图，自然年轻、漂亮耐看、主流审美，单人连续标准照" : "无人场景参考图"}：${asset.description}。清晰展示主体与环境，不要文字、字幕、水印。原曲资料：${JSON.stringify(k.director.song)}。演唱人物必须与原曲演唱设定匹配，叙事角色可以不同；不根据音高猜测性别。`, aspect: p.aspect, work_group: keyframeWorkGroup(facts.jobs.filter(job => job.round === p.round)) } };
        return last ? retryOrGiveUp(facts, key, 3, intent, "资产图片生成没成功") : run(intent);
      }
      if (!preparation.assets_confirmed) return { kind: "wait_user", waiting: waiting("human_gate", "请选择或生成人物与场景图片并确认") };
      if (brief.flow_version === "script_first" && brief.preflight_policy && !preparation.assets_review) return { kind: "wait_user", waiting: waiting("human_gate", "人物与场景缺少实际图像验收证据，请重新检查并确认", { href: k.href }) };
      const current = k.storyboard?.preparation;
      if (k.storyboard && current && current.outline_version_id === preparation.outline_version_id && current.assets_digest === preparation.assets_digest) {
        if (k.storyboard.edits_pending) {
          const replan = replanContextOf(facts);
          return replan ? planCast(facts, replan) : { kind: "blocked", reason: "MV_REPLAN_DRAFT_MISSING", waiting: waiting("environment", "当前分镜缺少重排草稿", { href: k.href }) };
        }
        return k.storyboard.confirmed ? downstream(facts) : { kind: "wait_user", waiting: waiting("human_gate", "请查看分镜图并确认视频生成费用", { href: k.href }) };
      }
      return planCast(facts, assetReplanContextOf(facts));
    }
    const floor = preparation.outline_floor_round === p.round ? preparation.outline_floor_attempt ?? 0 : 0;
    const draft = outlineDraft(facts.jobs, p.round, floor);
    if (draft && draft.source_digest === source) return { kind: "wait_user", waiting: waiting("human_gate", draft.blocking ? `大纲三次都没有完全通过检查，已取最接近的一版：还有 ${draft.blocking} 个问题，请在页面上修改后确认` : "请查看、修改并确认大纲剧本", { href: k.href }) };
    const roundRows = facts.jobs.filter(job => job.round === p.round), writes = roundRows.filter(job => OUTLINE_WRITE.test(job.job_key));
    const open = writes.find(isOpenJob);
    if (open) return openDecision(open, facts);
    // Every passed structured write after the floor is checked (deterministic and free) before anything else is decided. A check that ended without its result (the run's facts could not
    // be read) runs again after the cool-down, at most three times, and then waits for 「再来一轮」: it never turns into another write.
    for (const write of writes) {
      const attempt = attemptOf(write, OUTLINE_WRITE);
      if (!isMarkedWrite(write) || write.state !== "passed" || attempt <= floor) continue;
      const key = outlineCheckKey(attempt), check = latestAttempt(roundRows, key, p.round);
      if (check && isOpenJob(check)) return openDecision(check, facts);
      if ((check?.result as OutlineCheckResult | null | undefined)?.schema === "mv-outline-check-v1") continue;
      const intent = { step: "script", job_key: key, label: `检查大纲（第 ${attempt} 次）`, capability: "runtime" as const, owner: "system" as const, max_attempts: 3,
        payload: { write_job_id: write.job_id, attempt, reply: (write.result as { reply_text?: string } | null)?.reply_text ?? "", source_digest: write.intent.source_digest } };
      // A check that ended without its result runs again after the cool-down, three times at most; a failure that says another run would not help (a platform defect) stops at once.
      const giveUpLabel = `大纲检查（第 ${attempt} 次）没有完成`;
      if (check?.state === "failed" && check.outcome?.retryable === false) return giveUp(facts, giveUpLabel, check);
      return check ? retryOrGiveUp(facts, key, 3, intent, giveUpLabel) : run(intent);
    }
    const after = writes.filter(job => attemptOf(job, OUTLINE_WRITE) > floor);
    if (writes.length >= 3) {
      // Three writes a round (the ones before a 「重新生成大纲」 count): the closest checked write after the floor is shown with its issues; without one, the round is over.
      const pick = roundRows.find(job => job.job_key === outlinePickKey(floor));
      if (pick && isOpenJob(pick)) return openDecision(pick, facts);
      const picked = !pick && after.length ? pickOutline(facts.jobs, p.round, floor) : null;
      if (picked?.outline) return run({ step: "script", job_key: outlinePickKey(floor), label: "选出最接近的一版大纲", max_attempts: 1, payload: { ...picked } });
      return { kind: "wait_user", waiting: waiting("retry_round", "大纲三次都没有生成合格内容，请再来一轮或结束制作", { href: k.href }) };
    }
    if (facts.caps && facts.spend.model_calls >= facts.caps.model_calls) return { kind: "wait_user", waiting: waiting("raise_budget", "模型调用已用满，请在页面加预算", { href: k.href, cap: "model_calls" }) };
    if (!p.project_id) return { kind: "blocked", reason: "MV_OUTLINE_PROJECT_MISSING", waiting: waiting("environment", "选段没有生成 MV 项目，无法写大纲", { href: k.href }) };
    const ratio = brief.flow_version === "script_first" ? brief.lip_sync_ratio : undefined;
    const infeasible = mvOutlineFeasibility(outlineContextOf(k.director, { ...(ratio !== undefined ? { lip_sync_ratio: ratio } : {}) }));
    if (infeasible) return { kind: "blocked", reason: infeasible.code, waiting: waiting("environment", infeasible.message, { href: k.href }) };
    // The next write improves on the last one after the floor (never on one from before 「重新生成大纲」).
    const last = after.at(-1), lastCheck = last ? latestAttempt(roundRows, outlineCheckKey(attemptOf(last, OUTLINE_WRITE)), p.round) : undefined;
    const checked = lastCheck?.result as OutlineCheckResult | null | undefined;
    const previous = checked?.schema === "mv-outline-check-v1" ? { outline: checked.outline?.structure ?? null, findings: checked.findings } : null;
    const attempt = writes.length + 1;
    // The chorus hint counts each line over the whole song (the run's SRT), not only the window: it goes beside the facts, so the outline's source digest stays the same.
    const prompt = buildOutlinePrompt({ facts: k.director, notes: brief.notes, ...(ratio !== undefined ? { lip_sync_ratio: ratio } : {}), attempt, previous, ...(k.song_line_counts ? { song_line_counts: k.song_line_counts } : {}) });
    return run({ step: "script", job_key: `script.outline.${attempt}`, label: `写大纲剧本（第 ${attempt} 次）`, capability: "omp", owner: "agent", max_attempts: 1,
      payload: { project_id: p.project_id, prompt, role: "Director", title: "MV 大纲剧本", source_digest: source, outline_schema: MV_OUTLINE_SCHEMA } });
  }
  if (k.storyboard) {
    if (k.storyboard.cast_confirmed === false) return { kind: "wait_user", waiting: waiting("human_gate", "请先查看并确认本次制作的人物与场景，确认后才能进入分镜", { href: `${k.href}&step=cast` }) };
    if (k.storyboard.edits_pending) {
      // The user changed shots on the pushed storyboard: the platform replans it (the same pipeline as the first pass, in the next generation). Without the draft behind the page, the agent is asked.
      const replan = replanContextOf(facts);
      if (replan) return planCast(facts, replan);
      return { kind: "wait_agent", waiting: waiting("agent", "你在页面上改了分镜，等 Agent 按修改重排后再确认", { command: `acp mv auto --song ${p.song_id} --aspect ${p.aspect} --run-root ${JSON.stringify(p.run_root ?? "")}`, href: k.href }) };
    }
    const stage = k.stages.find(item => item.key === "storyboard_confirm");
    return { kind: "wait_user", waiting: waiting("human_gate", stage?.detail ?? "请确认分镜和视频生成的预计费用", { href: k.href }) };
  }
  return planCast(facts);
};
