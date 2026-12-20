/**
 * The executor of the MV kind's in-process (`runtime`) jobs (docs/plans/production-autopilot-20261111.md sections 3.1 and 8.1): the singer check, the director's compile, the closest-of-three
 * pick, the plan files and the key frames. Every job is deterministic from its intent row and cheap to run again, except the key frames, whose GraphJob is found again through the
 * external reference the row carries. A job-level failure is a returned observation, never a throw.
 */
import { isBlockingFinding, MvDirectorDraft, PlatformError, type MvStoryboardShotEdit } from "@acp/contract";
import { readFileSync } from 'node:fs';
import { mvShotCanonicalGraph } from '@acp/adapter-comfyui';
import { snapshotHash } from '../../../execution/json-snapshot.ts';
import type { LegacyMvBrief as MvBrief } from "@acp/contract/autopilot";
import type { AutopilotJobRow, AutopilotProductionRow, Executor, ExecutorContext, JobObservation } from "../types.ts";
import { compileDirectorReply, compileSummary, type PromptChecker } from "./director.ts";
import type { DirectorPickResult } from "./director-types.ts";
import { directorFactsOf, singerPortrait, type MvFactsPorts } from "./facts.ts";
import { writePlanFiles, type PlanWriteOutcome } from "./handoff.ts";
import { KeyframeExecutor, type KeyframePorts } from "./keyframes.ts";
import { MV_JOB, assetImageOf, baseKeyOf, isResumeJob, keyframeShotOf, reworkJobOf } from "./jobs.ts";
import { compileReworkReply, type ReworkCompileInput } from "./rework-compile.ts";
import { checkMvOutline, mvOutlineIssueLines } from "@acp/contract";
import { extractJsonObject } from "./director.ts";
import { DIRECTOR_REPLY_MAX_BYTES } from "./jobs.ts";
import { OUTLINE_CHECK, outlineContextOf, type OutlineCheckResult, type OutlinePickResult } from "./outline.ts";

export interface MvRuntimeExecutorPorts extends MvFactsPorts {
  keyframes: Omit<KeyframePorts, "runtime" | "portraitOf">;
  check?: PromptChecker;
  /** Wakes the automatic run of a song's aspect that stopped at the agent (AutomaticMvExecution.schedule with retry). Absent: the Runtime has no automatic MV run. */
  resume?: (songId: string, aspect: "9:16" | "16:9") => void;
}

const failed = (code: string, message: string, fix: string, retryable = true, result?: unknown): JobObservation =>
  ({ state: "failed", ...(result !== undefined ? { result } : {}), outcome: { code, message: message.slice(0, 900), fix: fix.slice(0, 480), retryable, recoverable: true, issues: [] } });

type CompilePayload = { reply?: string; attempt?: number; edits?: MvStoryboardShotEdit[]; base_draft?: unknown; target_shot_ids?: string[]; reply_schema?: string; outline_rebase?: string };
/**
 * What a compile job's intent adds to `compileDirectorReply`: a replan's base draft and target shots, the creative format of an outline rewrite, the user's edits, and which shots' H3 prompts
 * are checked (after an edited outline only the rewritten shots, none when every shot is kept; every shot otherwise).
 */
export function compileOptionsOf(payload: CompilePayload): Pick<Parameters<typeof compileDirectorReply>[0], "base_draft" | "target_shot_ids" | "reply_schema" | "edits" | "check_shot_ids"> {
  const base = payload.base_draft ? MvDirectorDraft.parse(payload.base_draft) : undefined;
  return {
    ...(base ? { base_draft: base, target_shot_ids: payload.target_shot_ids, ...(payload.reply_schema === "mv-director-creative-v1" ? { reply_schema: payload.reply_schema } : {}) } : {}),
    ...(base && typeof payload.outline_rebase === "string" ? { check_shot_ids: payload.target_shot_ids ?? [] } : {}),
    ...(Array.isArray(payload.edits) ? { edits: payload.edits } : {}),
  };
}

/** What a plan write shows: passed, and a kept shot of an outline replan whose video cannot be kept (its first frame or a reference changed) is named on the row; a failed write is retried. */
export function planWriteObservation(out: PlanWriteOutcome): JobObservation {
  if (!out.ok) return failed(out.code, out.message, "下一次尝试会重新编译；仍不行就点「再来一轮」。");
  const remade = out.result.not_preserved ?? [];
  return { state: "passed", result: out.result, ...(remade.length ? { outcome: { code: "MV_KEPT_SHOT_VIDEO_REMADE", message: `镜头 ${remade.join("、")} 沿用了创作稿，但首帧或参考图变了，确认分镜后会重新生成它们的视频`, fix: "",
    retryable: false, recoverable: true, issues: remade.map(id => `镜头 ${id} 的首帧或参考图变了，旧视频不能沿用`) } } : {}) };
}

export function createMvRuntimeExecutor(ports: MvRuntimeExecutorPorts): Executor {
  const enhanceMotion = (job: AutopilotJobRow, production: AutopilotProductionRow, shotId: string, body: string, context: unknown) => {
    if (!production.project_id) throw new PlatformError('VALIDATION_FAILED', 'MV 提示词增强缺少制作项目', '恢复原制作项目。', 422);
    return ports.runtime.enhanceModelPrompt(production.project_id, `mv-motion:${job.job_id}:${shotId}`, body, {
      point: 'mv.motion_prompt', binding_id: 'h3-mv-shot', model: 'MiniMax H3 Ref2VA', identity: snapshotHash(mvShotCanonicalGraph()), context, max_length: 1500,
      rules: readFileSync(new URL('../../../../../../.agents/skills/prompt-enhancement/references/h3-motion.md', import.meta.url), 'utf8')
        + '\n当前点位只输出 motion_prompt 的英文动作正文，至少20字；平台随后按固定六字段包装，不输出字段名、JSON参数、镜头表或歌词台词。保持原镜头事件、人物、空间、光线、动作入出点和摄影意图，以情境触发可见的自然表演，不用机械循环或板直只动嘴。不要增加镜内剪辑、叠化、场景或时段改变，不改相机字段及已给歌词。',
      validate: async prompt => { if (prompt.length < 20) throw new PlatformError('VALIDATION_FAILED', '增强后的动作正文过短', '核对本次增强回执。', 422); },
    });
  };
  const keyframes = new KeyframeExecutor({ ...ports.keyframes, runtime: ports.runtime, preparationOf: id => ports.preparation?.(id) ?? null, portraitOf: subjectId => singerPortrait(ports.runtime, subjectId) });

  async function singer(job: AutopilotJobRow, production: AutopilotProductionRow): Promise<JobObservation> {
    const brief = production.brief as MvBrief, payload = job.intent as { subject_id?: string | null };
    if (brief.singer.mode === "scene_only") return { state: "skipped" };
    if (brief.singer.mode === "auto") return { state: "passed", result: { mode: "auto", subject_id: null } };
    const portrait = payload.subject_id ? singerPortrait(ports.runtime, payload.subject_id) : null;
    return portrait ? { state: "passed", result: { mode: "fixed", subject_id: payload.subject_id, portrait } }
      : failed("MV_SINGER_NOT_READY", "指定的歌手形象或人物卡不完整", "去歌手库补好形象和人物卡后会自动继续。");
  }

  async function compile(job: AutopilotJobRow, production: AutopilotProductionRow): Promise<JobObservation> {
    const payload = job.intent as CompilePayload, built = await directorFactsOf(ports, production);
    if (!built.facts) return failed("MV_DIRECTOR_FACTS_MISSING", built.error ?? "导演事实读不到", "检查运行目录里的 source-lock、选段和歌词文件。");
    const result = await compileDirectorReply({ reply: payload.reply ?? "", attempt: payload.attempt ?? job.attempt, facts: built.facts,
      enhance: shot => enhanceMotion(job, production, shot.id, shot.motion_prompt, { shot_id: shot.id, camera: shot.camera, start_state: shot.start_state, end_state: shot.end_state,
        kind: shot.kind, lyric: shot.lyric, goal: shot.goal, person_asset_id: shot.person_asset_id, supporting_person_asset_ids: shot.supporting_person_asset_ids, scene_asset_id: shot.scene_asset_id }),
      ...compileOptionsOf(payload), ...(ports.check ? { check: ports.check } : {}) });
    if (result.choice) {
      const advice = result.findings.filter(item => !isBlockingFinding(item)).map(item => item.message);
      return { state: "passed", result, ...(advice.length ? { outcome: { code: "MV_DIRECTOR_ADVICE", message: "草稿通过，另有几条建议", fix: "", retryable: false, recoverable: true, issues: advice.slice(0, 20).map(text => text.slice(0, 400)) } } : {}) };
    }
    const issues = result.findings.filter(isBlockingFinding).slice(0, 20).map(item => `${item.shot_id ? `${item.shot_id}：` : ""}${item.message}`.slice(0, 400));
    return { state: "failed", result, outcome: { code: "MV_DIRECTOR_DRAFT_REJECTED", message: compileSummary(result), fix: "下一次导演尝试会带上这些问题重出。", retryable: false, recoverable: true, issues } };
  }

  function pick(job: AutopilotJobRow): JobObservation {
    const payload = job.intent as unknown as DirectorPickResult;
    if (!payload.choice) return failed("MV_DIRECTOR_NO_USABLE_TRY", "导演 3 次都没有给出能用的分镜方案（草稿解析不了，或有无法自动修正的问题）", "点「再来一轮」让导演重新开始，或结束这次制作。", false, payload);
    const issues = payload.issues.slice(0, 20).map(text => text.slice(0, 400));
    return { state: issues.length ? "passed_with_issues" : "passed", result: payload,
      ...(issues.length ? { outcome: { code: "MV_DIRECTOR_CLOSEST_TAKEN", message: `导演 3 次都没有完全通过技术检查，取了最接近的第 ${payload.chosen_attempt} 次，剩下的问题已逐条列出`, fix: "在分镜页确认前可以查看；不满意可退回重排。", retryable: false, recoverable: true, issues } } : {}) };
  }

  async function planWrite(job: AutopilotJobRow, production: AutopilotProductionRow): Promise<JobObservation> {
    const payload = job.intent as { draft?: unknown; repair?: boolean; refs?: Record<string, { material_id: string; sha256: string }>; preserve?: Parameters<typeof writePlanFiles>[0]["preserve"]; prompt_enhancements?: Record<string, string> };
    const built = await directorFactsOf(ports, production);
    if (!built.facts || !production.run_root || !payload.draft || !payload.refs) return failed("MV_PLAN_WRITE_INPUT", built.error ?? "写方案文件缺少草稿、首帧或运行目录", "平台缺陷：规划器给出的作业不合法。", false);
    return planWriteObservation(writePlanFiles({ run_root: production.run_root, draft: payload.draft as never, repair: payload.repair === true, facts: built.facts, refs: payload.refs, preserve: payload.preserve, prompt_enhancements: payload.prompt_enhancements }));
  }

  /**
   * The check of one structured outline write (plan section 5.2): parse, normalize and check against the run's facts, frozen as the job's result. Passed with no blocking finding (advice
   * listed); failed with the findings the next write is given.
   */
  async function outlineCheck(job: AutopilotJobRow, production: AutopilotProductionRow): Promise<JobObservation> {
    const payload = job.intent as { write_job_id?: string; attempt?: number; reply?: string; source_digest?: string };
    if (typeof payload.write_job_id !== "string" || typeof payload.attempt !== "number" || typeof payload.reply !== "string" || typeof payload.source_digest !== "string")
      return failed("MV_OUTLINE_CHECK_INPUT", "大纲检查作业缺少写作业、回答或来源摘要", "平台缺陷：规划器给出的作业不合法。", false);
    const built = await directorFactsOf(ports, production);
    if (!built.facts) return failed("MV_DIRECTOR_FACTS_MISSING", built.error ?? "选段事实读不到", "检查运行目录里的 source-lock、选段和歌词文件。");
    const brief = production.brief as { lip_sync_ratio?: number };
    const json = Buffer.byteLength(payload.reply, "utf8") > DIRECTOR_REPLY_MAX_BYTES ? { error: "回答太大，已拒收" } : extractJsonObject(payload.reply);
    const checked = "error" in json
      ? { structure: null, outline: null, findings: [{ code: "structure_missing", severity: "blocking" as const, segment_id: null, message: `${json.error}。请重新生成大纲` }], blocking: 1 }
      : checkMvOutline(json.value, outlineContextOf(built.facts, brief));
    const result: OutlineCheckResult = { schema: "mv-outline-check-v1", write_job_id: payload.write_job_id, attempt: payload.attempt, parsed: checked.structure !== null,
      outline: checked.outline, findings: checked.findings, blocking: checked.blocking, source_digest: payload.source_digest };
    const issues = mvOutlineIssueLines(checked.findings);
    if (checked.blocking === 0 && checked.outline)
      return { state: "passed", result, ...(issues.length ? { outcome: { code: "MV_OUTLINE_ADVICE", message: "大纲通过检查，另有几条建议", fix: "", retryable: false, recoverable: true, issues } } : {}) };
    return { state: "failed", result, outcome: { code: "MV_OUTLINE_REJECTED", message: `大纲有 ${checked.blocking} 个问题：${issues.slice(0, 3).join("；")}`.slice(0, 900), fix: "下一次写大纲会带上这些问题重写。", retryable: false, recoverable: true, issues } };
  }

  /** The closest of the round's checked writes after the floor (computed by the planner): shown with its issues for the user to fix on the page. */
  function outlinePick(job: AutopilotJobRow): JobObservation {
    const payload = job.intent as unknown as OutlinePickResult;
    if (!payload.outline) return failed("MV_OUTLINE_NO_USABLE_TRY", "大纲三次都没有给出可用的段落表", "点「再来一轮」重新写大纲，或结束这次制作。", false, payload);
    const issues = payload.issues.slice(0, 20).map(text => text.slice(0, 400));
    return { state: payload.blocking > 0 ? "passed_with_issues" : "passed", result: payload,
      ...(issues.length ? { outcome: { code: "MV_OUTLINE_CLOSEST_TAKEN", message: `大纲三次都没有完全通过检查，取了最接近的第 ${payload.chosen_attempt} 次，剩下的问题已逐条列出`, fix: "在页面上逐段修改，改到没有阻断问题后确认；也可以重新生成大纲。", retryable: false, recoverable: true, issues } } : {}) };
  }

  /** The checked prompt file of a rework try, or the reasons the try is unusable (the next try gets them). */
  async function reworkCompile(job: AutopilotJobRow, production: AutopilotProductionRow): Promise<JobObservation> {
    const payload = job.intent as unknown as Partial<ReworkCompileInput>;
    if (!production.run_root || typeof payload.reply !== "string" || !payload.shot_id || typeof payload.attempt !== "number" || !Array.isArray(payload.lyrics) || typeof payload.length_frames !== "number")
      return failed("MV_REWORK_COMPILE_INPUT", "返修提示词的编译作业缺少回答、镜头或运行目录", "平台缺陷：规划器给出的作业不合法。", false);
    // Reworks use the same full-prompt enhancement as manual overrides in mv rework, once actual references are registered.
    const result = await compileReworkReply(payload as ReworkCompileInput, production.run_root, ports.check);
    return result.ok ? { state: "passed", result }
      : { state: "failed", result, outcome: { code: "MV_REWORK_PROMPT_REJECTED", message: `镜头 ${result.shot_id} 的新提示词不能用：${result.findings.slice(0, 2).join("；")}`.slice(0, 900), fix: "下一次尝试会带上这些问题重写。", retryable: false, recoverable: true, issues: result.findings } };
  }

  /** Wakes the automatic run: it stopped at the agent for the reworks that are applied now. A run that is not in a state to go on ignores it (the planner then asks the agent). */
  function resume(job: AutopilotJobRow, production: AutopilotProductionRow): JobObservation {
    const payload = job.intent as { song_id?: string | null; aspect?: "9:16" | "16:9" | null };
    const songId = payload.song_id ?? production.song_id, aspect = payload.aspect ?? production.aspect;
    if (!ports.resume) return failed("MV_NO_AUTOMATIC_RUN", "这个 Runtime 没有 MV 自动运行，不能叫醒它", "使用完整装配的 Runtime，或请 Agent 用 acp mv auto 继续。", false);
    if (!songId || !aspect) return failed("MV_RESUME_INPUT", "叫醒自动运行缺少歌曲或画幅", "平台缺陷：规划器给出的作业不合法。", false);
    ports.resume(songId, aspect);
    return { state: "passed", result: { schema: "mv-resume-v1", song_id: songId, aspect } };
  }

  return {
    capability: "runtime",
    async start(job, production, context: ExecutorContext) {
      try {
        if (keyframeShotOf(job.job_key) || assetImageOf(job.job_key)) return await keyframes.start(job, production, context);
        if (reworkJobOf(job.job_key)?.kind === "compile") return await reworkCompile(job, production);
        if (isResumeJob(job.job_key)) return resume(job, production);
        if (OUTLINE_CHECK.test(job.job_key)) return await outlineCheck(job, production);
        if (/^script\.outline_pick\.f\d+$/u.test(job.job_key)) return outlinePick(job);
        switch (baseKeyOf(job.job_key)) {
          case MV_JOB.singer: return await singer(job, production);
          case MV_JOB.compile: return await compile(job, production);
          case MV_JOB.pick: return pick(job);
          case MV_JOB.planWrite: return await planWrite(job, production);
          default: return failed("MV_UNKNOWN_RUNTIME_JOB", `没有这个作业的执行体：${job.job_key}`, "平台缺陷。", false);
        }
      } catch (error) { return error instanceof PlatformError ? failed(error.code, error.message, error.fix)
        : failed("MV_RUNTIME_JOB_ERROR", error instanceof Error ? error.message : String(error), "稍后会自动再试；仍不行请看事件记录。"); }
    },
    async observe(job, production, context) {
      if (keyframeShotOf(job.job_key) || assetImageOf(job.job_key)) return keyframes.observe(job, production, context);
      // An in-process job that was running when the process ended: it is cheap and deterministic, so it simply starts again.
      return { state: "queued", not_before_ms: context.now_ms };
    },
  };
}

