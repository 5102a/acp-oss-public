import { MVPhase, type MvAspectView } from "@acp/contract";
import { SUBTITLE_FONTS } from "@acp/contract/subtitle-styles";
import {
  DRAMA_SOP_STAGES, DRAMA_WIZARD_STEPS, DramaEpisodeEdit, dramaWizardStepOfStage, dramaWizardTargetStage,
  type DramaSopArtifactRef, type DramaSopEvent, type DramaSopRun, type DramaSopStage, type DramaSopStageRecord, type DramaSopRevisePreview, type DramaSopWizardView,
  type DramaWizardDecision, type DramaWizardEdit, type DramaWizardOutput, type DramaWizardSegment, type DramaWizardStep, type DramaWizardStepDef, type DramaWizardStepId, type SopStageExecution,
  type SopWizardBlocker, type SopWizardIndexItem, type SopWizardJob, type SopWizardNextAction, type SopWizardOwner, type SopWizardSite, type SopWizardStepState,
} from "@acp/contract/sop";
import { sopInvalidationScope } from "./invalidation.ts";
import { buildStepMedia, segmentOfSlot } from "./wizard-media.ts";
import { decidedNextAction, isDecided, stepDecision, type WizardDecisionRecords } from "./wizard-decision.ts";

/**
 * The drama wizard's read models, computed from facts the service has already read (docs/product-spec.md section 11). Everything here is pure: no store, no
 * clock (the caller passes `now_ms`), no CAS (documents come through `WizardDocs`). The same builders serve the full per-run view, the cheap production index
 * and the rollback preview, so the three can never disagree about what a step is.
 */

/** "15 分钟无进展标可能停滞" (docs/product-spec.md 7.2). */
export const WIZARD_STALL_MS = 15 * 60_000;
/** One short Chinese name per backend stage, for CI rows (the page never shows stage codes). */
export const STAGE_JOB_LABELS: Record<DramaSopStage, string> = {
  B0: "立项基线", T1: "剧本", P1: "文字分镜", A1: "角色与场景", S1: "故事板", F1: "首帧", R1: "渲染方案", V1: "镜头视频", C1: "镜头衔接", E1: "完整成片", D1: "交付清单",
};
const stageIndex = (stage: DramaSopStage): number => DRAMA_SOP_STAGES.indexOf(stage);
const isStage = (value: unknown): value is DramaSopStage => typeof value === "string" && (DRAMA_SOP_STAGES as readonly string[]).includes(value);
const msOf = (at: string | null | undefined): number | null => { const ms = at ? Date.parse(at) : NaN; return Number.isFinite(ms) ? ms : null; };

// ---- facts the service reads ---------------------------------------------------------------------------------------------------------------------------
export type WizardEvent = Pick<DramaSopEvent, "kind" | "stage" | "created_at" | "revision" | "payload">;
export interface WizardExecutionFact {
  execution_id: string; stage: DramaSopStage; attempt: number; expected_revision: number; status: SopStageExecution["status"];
  created_at: string; updated_at: string; error: string | null;
  /** The control state revoked it (a rollback or stop wrote cancellation receipts). */
  revoked: boolean;
}
export interface WizardTaskFact {
  child_run_id: string; execution_id: string; stage: DramaSopStage; task_key: string; state: "prepared" | "running" | "submission_unknown" | "succeeded" | "failed" | "canceled";
  created_at: string; updated_at: string; error: string | null; site: "international" | "cn" | null; label: string; segment_id: string | null;
  /** RH coins the budget ledger booked for this task (actual); null until a receipt settles it. */
  coins: number | null;
}
/** Content rounds of one stage under the run's rework policy (no policy: absent). */
export interface WizardReworkFact { max_rounds: number; round_execution_ids: readonly string[] }
export interface WizardDocs { json(ref: DramaSopArtifactRef): unknown | null; text(ref: DramaSopArtifactRef): string | null }
export interface WizardViewInput {
  run: DramaSopRun; project_name: string | null; events: readonly WizardEvent[]; executions: readonly WizardExecutionFact[]; tasks: readonly WizardTaskFact[];
  rework: Partial<Record<DramaSopStage, WizardReworkFact>>; material_mimes: ReadonlyMap<string, string>; docs: WizardDocs;
  budget: { spent_coins: number | null; ceiling_coins: number | null; basis: string }; history_count: number; now_ms: number;
  /** The user's stored A1/E1 decisions (the checkpoint approval records); absent = none were read. */
  checkpoint_decisions?: WizardDecisionRecords;
  /** The recorded mime of any material (the media rows check it); absent = unknown, which never drops a row. */
  mime_of?: (materialId: string) => string | null;
}

// ---- the run's timeline, read from its events -----------------------------------------------------------------------------------------------------------
/**
 * An event's `stage` is the run's current stage AFTER the command committed (service.ts event()): `stage_advanced` carries the NEXT stage (the finished one is
 * `payload.from_stage`), and a rollback carries the target. A rollback forgets the start and finish of the target and every later stage.
 */
export interface StageTimeline {
  started_at: Map<DramaSopStage, string>; finished_at: Map<DramaSopStage, string>;
  /** The revision of the last rollback that reset the stage (0 = never): older executions belong to a replaced attempt. */
  epoch_revision: Map<DramaSopStage, number>;
  /** Stages that were entered at least once, in any attempt (a rolled-back stage that was never reached must not read "需重做"). */
  ever_started: Set<DramaSopStage>; last_event_ms: number | null;
}
const ACTIVITY_KINDS = new Set(["stage_validated", "human_decision", "best_available_selected", "frozen_derivation_selected", "review_executed", "cross_review_executed"]);
export function stageTimeline(events: readonly WizardEvent[]): StageTimeline {
  const started = new Map<DramaSopStage, string>(), finished = new Map<DramaSopStage, string>(), activity = new Map<DramaSopStage, string>(), epoch = new Map<DramaSopStage, number>(), ever = new Set<DramaSopStage>();
  let last: number | null = null;
  for (const event of [...events].sort((a, b) => a.revision - b.revision)) {
    const ms = msOf(event.created_at); if (ms !== null) last = Math.max(last ?? ms, ms);
    if (event.kind === "stage_started") { ever.add(event.stage); if (!started.has(event.stage)) started.set(event.stage, event.created_at); finished.delete(event.stage); continue; }
    if (event.kind === "stage_advanced") { const from = event.payload.from_stage; if (isStage(from)) finished.set(from, event.created_at); continue; }
    const rolledBackTo = event.kind === "stages_invalidated" ? (isStage(event.payload.target_stage) ? event.payload.target_stage : null)
      : event.kind === "human_decision" && event.payload.action === "rework" ? event.stage : null;
    if (rolledBackTo) { for (const stage of DRAMA_SOP_STAGES.slice(stageIndex(rolledBackTo))) { started.delete(stage); finished.delete(stage); activity.delete(stage); epoch.set(stage, event.revision); } continue; }
    if (ACTIVITY_KINDS.has(event.kind)) activity.set(event.stage, event.created_at);
  }
  // An accepted stage the run has not advanced past yet finished at its last accepting command.
  for (const [stage, at] of activity) if (!finished.has(stage)) finished.set(stage, at);
  return { started_at: started, finished_at: finished, epoch_revision: epoch, ever_started: ever, last_event_ms: last };
}

// ---- step state ----------------------------------------------------------------------------------------------------------------------------------------
const failedValidation = (record: DramaSopStageRecord): boolean => record.validation !== null && (record.validation.status !== "passed" || record.validation.checks.some(check => check.passed === false));
export interface StepStateContext { ever_started: ReadonlySet<DramaSopStage>; last_progress_ms: number | null; now_ms: number }
/** The state one step shows on the step bar, from its stages (product-spec 11.4-11.5). */
export function dramaStepState(run: Pick<DramaSopRun, "stages" | "current_stage">, def: DramaWizardStepDef, context: StepStateContext): SopWizardStepState {
  const records = def.stages.map(stage => run.stages[stageIndex(stage)]!), currentIndex = stageIndex(run.current_stage);
  // The rollback marks every stage from the target to the end; only the ones that held work (up to the current stage, or entered before) read "需重做".
  if (records.some(record => record.status === "invalidated" && (stageIndex(record.stage) <= currentIndex || context.ever_started.has(record.stage)))) return "needs_redo";
  if (records.some(record => record.status === "canceled")) return "canceled";
  if (records.some(record => record.status === "awaiting_human")) return "waiting_user";
  if (records.some(record => record.status === "blocked" && (record.started || failedValidation(record)))) return "failed";
  if (records.every(record => record.status === "accepted")) return "done";
  if (records.some(record => record.status === "awaiting_outputs" || record.status === "accepted")) {
    return context.last_progress_ms !== null && context.now_ms - context.last_progress_ms >= WIZARD_STALL_MS ? "stalled" : "running";
  }
  return "not_started";
}
export const currentWizardStep = (run: Pick<DramaSopRun, "current_stage">): DramaWizardStepDef => dramaWizardStepOfStage(run.current_stage);

// ---- jobs ----------------------------------------------------------------------------------------------------------------------------------------------
const JOB_OWNER: Record<DramaSopStage, SopWizardOwner> = { B0: "user", T1: "agent", P1: "agent", A1: "agent", S1: "agent", F1: "system", R1: "system", V1: "agent", C1: "system", E1: "system", D1: "system" };
const LOCAL_STAGES = new Set<DramaSopStage>(["B0", "F1", "R1", "C1", "E1", "D1"]);
const TERMINAL_EXECUTION = new Set(["validated", "failed", "blocked"]);
const TASK_DETAIL: Record<WizardTaskFact["state"], string> = { prepared: "已准备，待提交", running: "云端运行中", submission_unknown: "提交结果未知：只对账，不重新提交", succeeded: "已完成", failed: "失败", canceled: "已取消" };
const EXECUTION_DETAIL: Record<SopStageExecution["status"], string> = { prepared: "已登记，待提交", submitted: "已提交，等待结果", submission_unknown: "提交结果未知：只对账，不重新提交", awaiting_validation: "结果已到，等待校验",
  validated: "已校验", failed: "失败", blocked: "已停止" };
const stale = (at: string, nowMs: number): boolean => { const ms = msOf(at); return ms !== null && nowMs - ms >= WIZARD_STALL_MS; };
function executionState(execution: WizardExecutionFact, nowMs: number): SopWizardJob["state"] {
  switch (execution.status) {
    case "prepared": return "pending";
    case "submitted": case "awaiting_validation": return stale(execution.updated_at, nowMs) ? "stalled" : "running";
    case "submission_unknown": return "unknown";
    case "validated": return "done";
    case "failed": return "failed";
    case "blocked": return execution.revoked ? "canceled" : "failed";
  }
}
function taskState(task: WizardTaskFact, nowMs: number): SopWizardJob["state"] {
  switch (task.state) {
    case "prepared": return "pending";
    case "running": return stale(task.updated_at, nowMs) ? "stalled" : "running";
    case "submission_unknown": return "unknown";
    case "succeeded": return "done";
    case "failed": return "failed";
    case "canceled": return "canceled";
  }
}
const finishedAt = (state: SopWizardJob["state"], at: string): string | null => ["done", "failed", "canceled"].includes(state) ? at : null;
const clip = (text: string, max: number): string => text.length <= max ? text : `${text.slice(0, max - 1)}…`;

/** The attempt counter a content round gives a job: its round under the policy, out of the rounds the policy allows; null without a policy. */
function jobAttempt(rework: WizardReworkFact | undefined, executionId: string): SopWizardJob["attempt"] {
  if (!rework) return null;
  const index = rework.round_execution_ids.indexOf(executionId);
  return index < 0 ? null : { n: Math.min(index + 1, rework.max_rounds), max: rework.max_rounds };
}
function stageJobs(input: WizardViewInput, timeline: StageTimeline, stage: DramaSopStage): SopWizardJob[] {
  const record = input.run.stages[stageIndex(stage)]!, epoch = timeline.epoch_revision.get(stage) ?? 0, rows: SopWizardJob[] = [];
  const executions = input.executions.filter(item => item.stage === stage && item.expected_revision >= epoch).sort((a, b) => a.created_at.localeCompare(b.created_at) || a.execution_id.localeCompare(b.execution_id));
  for (const execution of executions) {
    const own = input.tasks.filter(task => task.execution_id === execution.execution_id), state = executionState(execution, input.now_ms), sites = [...new Set(own.map(task => task.site))];
    const known = own.map(task => task.coins).filter((coins): coins is number => coins !== null);
    rows.push({ id: `exec:${execution.execution_id}`, label: `${STAGE_JOB_LABELS[stage]} · 执行`, owner: JOB_OWNER[stage], state,
      site: LOCAL_STAGES.has(stage) ? "local" : sites.length === 1 ? sites[0]! : null, attempt: jobAttempt(input.rework[stage], execution.execution_id),
      coins: known.length ? Math.round(known.reduce((sum, coins) => sum + coins, 0) * 100) / 100 : null, started_at: execution.created_at, finished_at: finishedAt(state, execution.updated_at),
      detail: clip(execution.error ?? EXECUTION_DETAIL[execution.status], 1000) });
    for (const task of own.sort((a, b) => a.created_at.localeCompare(b.created_at) || a.child_run_id.localeCompare(b.child_run_id))) {
      const taskStateValue = taskState(task, input.now_ms);
      rows.push({ id: `task:${task.child_run_id}`, label: clip(task.label, 200), owner: JOB_OWNER[stage], state: taskStateValue, site: task.site, attempt: jobAttempt(input.rework[stage], execution.execution_id),
        coins: task.coins, started_at: task.created_at, finished_at: finishedAt(taskStateValue, task.updated_at), detail: clip(task.error ?? TASK_DETAIL[task.state], 1000) });
    }
  }
  const validation = record.validation;
  if (validation) {
    const passed = validation.checks.filter(check => check.passed === true).length, failed = validation.checks.find(check => check.passed !== true);
    rows.push({ id: `check:${stage}`, label: `${STAGE_JOB_LABELS[stage]} · 程序检查`, owner: "system", state: validation.status === "passed" ? "done" : "failed", site: "local", attempt: null, coins: null,
      started_at: null, finished_at: null, detail: clip(`${passed}/${validation.checks.length} 项通过${failed ? `；${failed.reason || failed.check_id}` : ""}`, 1000) });
  }
  return rows;
}

// ---- documents the page shows a summary of -------------------------------------------------------------------------------------------------------------
const outputOf = (record: DramaSopStageRecord, slot: string): DramaSopArtifactRef | null => record.outputs.find(output => output.slot === slot)?.artifact ?? null;
const asObject = (value: unknown): Record<string, unknown> | null => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
/** P1's planned segments with their time on the episode's timeline (cumulative durations); empty when the document is absent or unreadable. */
export function parseSegments(document: unknown): DramaWizardSegment[] {
  const list = asObject(document)?.segments;
  if (!Array.isArray(list)) return [];
  const segments: DramaWizardSegment[] = []; let elapsed = 0;
  for (const raw of list.slice(0, 200)) {
    const item = asObject(raw), id = item?.id;
    if (typeof id !== "string" || !id) continue;
    const duration = typeof item!.duration_sec === "number" && Number.isFinite(item!.duration_sec) && item!.duration_sec > 0 ? item!.duration_sec : null;
    const action = typeof item!.action === "string" ? item!.action.trim() : "";
    segments.push({ segment_id: id.slice(0, 300), title: action ? clip(action, 24) : null, start_ms: duration === null ? null : Math.round(elapsed * 1000), end_ms: duration === null ? null : Math.round((elapsed + duration) * 1000) });
    if (duration !== null) elapsed += duration;
  }
  return segments;
}
const oneDecimal = (value: number): string => String(Math.round(value * 10) / 10);
function stepSummary(def: DramaWizardStepDef, input: WizardViewInput, segments: readonly DramaWizardSegment[]): string {
  const stage = (id: DramaSopStage) => input.run.stages[stageIndex(id)]!;
  switch (def.id) {
    case "brief": return "项目基线已锁定";
    case "script": { const ref = outputOf(stage("T1"), "script"), text = ref ? input.docs.text(ref) : null; return text ? `约 ${text.replace(/\s+/g, "").length} 字` : ""; }
    case "breakdown": {
      if (!segments.length) return "";
      const total = segments.reduce((sum, segment) => sum + (segment.end_ms !== null && segment.start_ms !== null ? segment.end_ms - segment.start_ms : 0), 0) / 1000;
      return total > 0 ? `${segments.length} 段 · ${oneDecimal(total)} 秒` : `${segments.length} 段`;
    }
    case "cast": {
      const ref = outputOf(stage("A1"), "assets"), bindings = asObject(ref ? input.docs.json(ref) : null)?.bindings;
      if (!Array.isArray(bindings)) return "";
      const count = (kind: string) => new Set(bindings.map(asObject).filter(item => item?.kind === kind).map(item => String(item!.logical_id))).size;
      const characters = count("character"), scenes = count("scene");
      return characters || scenes ? `${characters} 个角色 · ${scenes} 个场景` : "";
    }
    case "storyboard": {
      const ref = outputOf(stage("S1"), "storyboard"), boards = asObject(ref ? input.docs.json(ref) : null)?.storyboards;
      return Array.isArray(boards) && boards.length ? `${boards.length} 张故事板` : "";
    }
    case "shots": { const videos = stage("V1").outputs.filter(output => output.slot === "video" || output.slot.startsWith("video:")).length; return videos ? `${videos} 段视频` : ""; }
    case "review": return "成片已通过审片";
    case "delivery": return "已交付";
  }
}

// ---- blockers and the next move ------------------------------------------------------------------------------------------------------------------------
function stepBlockers(input: WizardViewInput, def: DramaWizardStepDef, timeline: StageTimeline, decision: DramaWizardDecision | null): SopWizardBlocker[] {
  const blockers: SopWizardBlocker[] = [], currentIndex = stageIndex(input.run.current_stage);
  for (const stage of def.stages) {
    const record = input.run.stages[stageIndex(stage)]!;
    if (record.status === "invalidated" && (stageIndex(stage) <= currentIndex || timeline.ever_started.has(stage))) blockers.push({ code: "needs_redo", message: clip(record.reason || "上游已退回，本步需要重做", 500) });
    else if (record.status === "canceled") blockers.push({ code: "canceled", message: "制作已取消" });
    else if (record.status === "awaiting_human") {
      // The user already decided this bundle: nothing is left for the user to do here (the next action says the agent is up). The checkpoint's own wait never shows the
      // state machine's internal code (`SOP_CHECKPOINT_REQUIRED:A1:blocked`); a ruling the page has no form for (a review dispute) is told apart by its code.
      if (isDecided(decision)) continue;
      const checkpointForm = (stage === "A1" || stage === "E1") && decision?.status !== "adjudication";
      blockers.push(checkpointForm ? { code: "awaiting_checkpoint", message: "等你逐项确认这一版" } : { code: "awaiting_user", message: clip(record.reason || "等你对这一版做出裁决", 500) });
    }
    else if (record.status === "blocked") {
      const failed = record.validation?.checks.filter(check => check.passed === false) ?? [];
      if (failed.length) for (const check of failed.slice(0, 8)) blockers.push({ code: clip(check.check_id, 80), message: clip(check.reason || check.check_id, 500) });
      else blockers.push({ code: "stage_blocked", message: clip(record.reason || "本步被阻塞", 500) });
    }
    const epoch = timeline.epoch_revision.get(stage) ?? 0;
    const latest = input.executions.filter(item => item.stage === stage && item.expected_revision >= epoch).sort((a, b) => a.created_at.localeCompare(b.created_at)).at(-1);
    if (record.status === "awaiting_outputs" || record.status === "blocked") {
      if (latest?.status === "submission_unknown" || input.tasks.some(task => task.execution_id === latest?.execution_id && task.state === "submission_unknown")) blockers.push({ code: "outcome_unknown", message: "有任务结果未知：只对账，不重新提交" });
      else if (latest?.status === "failed") blockers.push({ code: "execution_failed", message: clip(latest.error ?? "执行失败", 500) });
    }
  }
  return blockers.slice(0, 20);
}
const NO_ACTION: SopWizardNextAction = { actor: "none", label: "", command: null };
function nextAction(input: WizardViewInput, def: DramaWizardStepDef, timeline: StageTimeline, decision: DramaWizardDecision | null): SopWizardNextAction {
  const { run } = input;
  if (!def.stages.includes(run.current_stage)) return NO_ACTION;
  if (run.status === "completed") return { actor: "none", label: "已交付", command: null };
  if (run.status === "canceled") return { actor: "none", label: "制作已取消", command: null };
  const stage = run.current_stage, record = run.stages[stageIndex(stage)]!, ids = `${run.project_id} ${run.run_id}`, body = `请求体 expected_revision=${run.revision}，idempotency_key 自拟`;
  const epoch = timeline.epoch_revision.get(stage) ?? 0;
  const active = input.executions.filter(item => item.stage === stage && item.expected_revision >= epoch && !TERMINAL_EXECUTION.has(item.status)).sort((a, b) => a.created_at.localeCompare(b.created_at)).at(-1);
  switch (record.status) {
    case "awaiting_human":
      // The user's decision on this exact bundle is on record: the move is the agent's (docs/product-spec.md 7.2), with the command the page copies.
      if (isDecided(decision)) return decidedNextAction(run, decision);
      // A ruling the page has no form for (a review dispute, at any stage) is the user's too, named as what it is; the checkpoint form is the A1/E1 default.
      if ((stage === "A1" || stage === "E1") && decision?.status !== "adjudication") return { actor: "user", label: stage === "A1" ? "确认角色与场景" : "审片", command: null };
      return { actor: "user", label: "对这一版做最终裁决", command: null };
    case "blocked": return { actor: "agent", label: "按阻塞原因修复；先只读复核准入", command: `acp sop check-entry ${ids}` };
    case "accepted": return { actor: "agent", label: stage === "D1" ? `完成交付（${body}）` : `推进到下一阶段（${body}）`, command: `acp sop advance ${ids} --input-file <request.json>` };
    case "awaiting_outputs":
      if (active?.status === "submission_unknown") return { actor: "agent", label: "结果未知：先只读观察，不要重新提交", command: `acp sop execution-observe ${run.project_id} ${active.execution_id}` };
      if (active) return { actor: "system", label: "执行中，等待结果（可只读观察）", command: `acp sop execution-observe ${run.project_id} ${active.execution_id}` };
      return stage === "B0" ? { actor: "agent", label: `登记基线并校验（${body}）`, command: `acp sop validate ${ids} --input-file <request.json>` }
        : { actor: "agent", label: `执行本阶段（付费前按付费闸门确认；${body}）`, command: `acp sop execute ${ids} --input-file <request.json>` };
    default: return { actor: "agent", label: `开始本阶段（${body}）`, command: `acp sop start ${ids} --input-file <request.json>` };
  }
}

/** The review step's edit, expanded from the E1 contract's `edit` (drama-episode-edit.ts); null on other steps, before E1 produced, or for an episode joined without it. */
function stepEdit(def: DramaWizardStepDef, input: WizardViewInput): DramaWizardEdit | null {
  if (def.id !== "review") return null;
  const ref = outputOf(input.run.stages[stageIndex("E1")]!, "episode_contract"), parsed = DramaEpisodeEdit.safeParse(asObject(ref ? input.docs.json(ref) : null)?.edit);
  if (!parsed.success) return null;
  const edit = parsed.data, ms = (frames: number): number => Math.round((frames * 1000) / edit.fps), fades = edit.transitions.filter(item => item.kind === "fade_black");
  const font = SUBTITLE_FONTS.find(item => item.id === edit.subtitles.font_id)?.name.split(" · ")[0] ?? edit.subtitles.font_id;
  return {
    scene_fades: fades.length, hard_cuts: edit.transitions.length - fades.length, scene_fade_ms: fades.length ? ms(Math.max(...fades.map(item => item.fade_frames))) : null,
    open_fade_ms: ms(edit.open_fade_frames), close_fade_ms: ms(edit.close_fade_frames),
    subtitles: { state: edit.subtitles.state, reason: edit.subtitles.reason, cues: edit.subtitles.cues.length, font: clip(font, 100) },
    audio: { cut_fade_ms: edit.audio.cut_fade_ms, close_fade_ms: edit.audio.close_fade_ms, normalized: edit.audio.loudness.normalized, target_lufs: edit.audio.loudness.target_lufs,
      measured_input_lufs: edit.audio.loudness.measured_input_lufs, reason: edit.audio.loudness.reason },
  };
}

// ---- the whole view ------------------------------------------------------------------------------------------------------------------------------------
/** The attempt of a step: its content stage's round under the rework policy. No policy, no real maximum: null (the plan has no limit to show). */
function stepAttempt(input: WizardViewInput, def: DramaWizardStepDef): DramaWizardStep["attempt"] {
  const rework = input.rework[def.attempt_stage];
  if (!rework) return null;
  const record = input.run.stages[stageIndex(def.attempt_stage)]!, rounds = rework.round_execution_ids;
  // The current attempt already holds a round when an execution of it was claimed one; otherwise the next round is the one that counts.
  const current = record.started && input.executions.some(item => item.stage === def.attempt_stage && item.attempt === record.attempt && rounds.includes(item.execution_id));
  return { n: Math.max(1, Math.min(current ? rounds.length : rounds.length + 1, rework.max_rounds)), max: rework.max_rounds };
}

export function buildDramaWizardView(input: WizardViewInput): DramaSopWizardView {
  const { run } = input, timeline = stageTimeline(input.events);
  const progressTimes = [timeline.last_event_ms, ...input.executions.map(item => msOf(item.updated_at)), ...input.tasks.map(item => msOf(item.updated_at))].filter((ms): ms is number => ms !== null);
  const context: StepStateContext = { ever_started: timeline.ever_started, last_progress_ms: progressTimes.length ? Math.max(...progressTimes) : msOf(run.updated_at), now_ms: input.now_ms };
  const p1 = outputOf(run.stages[stageIndex("P1")]!, "segments"), segmentDoc = p1 ? input.docs.json(p1) : null, segments = parseSegments(segmentDoc);
  const states = new Map(DRAMA_WIZARD_STEPS.map(def => [def.id, dramaStepState(run, def, context)] as const));
  const mimeOf = (materialId: string): string | null => input.mime_of?.(materialId) ?? input.material_mimes.get(materialId) ?? null;
  const steps: DramaWizardStep[] = DRAMA_WIZARD_STEPS.map(def => {
    // A decision the user already made on the current bundle hands the step to the agent: running, the agent's, with nothing left to ask the user.
    const decision = stepDecision(run, def, input.checkpoint_decisions ?? {}), decided = isDecided(decision);
    const state = decided ? "running" as const : states.get(def.id)!, records = def.stages.map(stage => run.stages[stageIndex(stage)]!);
    const starts = def.stages.map(stage => timeline.started_at.get(stage)).filter((at): at is string => Boolean(at)).sort(), ends = def.stages.map(stage => timeline.finished_at.get(stage)).filter((at): at is string => Boolean(at)).sort();
    const outputs: DramaWizardOutput[] = records.flatMap(record => record.outputs.map(output => ({ stage: record.stage, slot: output.slot, material_id: output.artifact.material_id, sha256: output.artifact.sha256,
      mime: input.material_mimes.get(output.artifact.material_id) ?? null, segment_id: segmentOfSlot(output.slot, segments) })));
    return { id: def.id, label: def.label, owner: decided ? "agent" : def.owner, human_gate: def.human_gate, state, stages: records.map(record => ({ stage: record.stage, status: record.status, attempt: record.attempt })),
      attempt: stepAttempt(input, def), started_at: starts[0] ?? null, finished_at: state === "done" ? ends.at(-1) ?? null : null,
      summary: state === "done" ? clip(stepSummary(def, input, segments), 120) : "", blockers: stepBlockers(input, def, timeline, decision), next_action: nextAction(input, def, timeline, decision),
      jobs: def.stages.flatMap(stage => stageJobs(input, timeline, stage)).slice(0, 400), outputs: outputs.slice(0, 400),
      media: buildStepMedia({ run, segments, docs: input.docs, mime_of: mimeOf }, def), decision, edit: stepEdit(def, input) };
  });
  // A rollback may target a finished step (the backend refuses it for a finished or canceled run, like every other command).
  const live = !["canceled", "completed"].includes(run.status), currentDef = currentWizardStep(run);
  const rollbackTargets = live ? DRAMA_WIZARD_STEPS.filter(def => states.get(def.id) === "done" && stageIndex(dramaWizardTargetStage(def.id)) <= stageIndex(run.current_stage)).map(def => def.id) : [];
  const endMs = ["completed", "canceled"].includes(run.status) ? msOf(run.updated_at) : input.now_ms;
  return { schema: "drama-sop-wizard-view-v1", project_id: run.project_id, project_name: input.project_name === null ? null : clip(input.project_name, 300), run_id: run.run_id, revision: run.revision, run_status: run.status, current_step: currentDef.id,
    created_at: run.created_at, updated_at: run.updated_at, elapsed_ms: Math.max(0, Math.round((endMs ?? input.now_ms) - (msOf(run.created_at) ?? input.now_ms))), budget: { ...input.budget, basis: clip(input.budget.basis, 300) }, steps,
    segments, rollback_targets: rollbackTargets, history_count: input.history_count };
}

// ---- rollback preview ----------------------------------------------------------------------------------------------------------------------------------
export interface CoinEstimateInput { low: number; high: number; unpriced_tasks: number; priced_tasks: number }
/** One cloud task the redo would run again: what to look up in the coin history. */
export interface RedoTaskRef { workflow_id: string; site: "international" | "cn"; inline_binding_id: string | null }
const percentile90 = (values: number[]): number => { const sorted = [...values].sort((a, b) => a - b); return sorted[Math.max(0, Math.ceil(sorted.length * 0.9) - 1)]!; };
const median = (values: number[]): number => { const sorted = [...values].sort((a, b) => a - b), mid = sorted.length >> 1; return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2; };
const roundCoins = (value: number): number => Math.round(value * 100) / 100;
/** Sum over the tasks of the median (low) and the 90th percentile (high) of what the same workflow cost on the same site; tasks without history are counted apart. */
export function estimateRedoCoins(tasks: readonly RedoTaskRef[], samplesOf: (task: RedoTaskRef) => readonly number[]): CoinEstimateInput | null {
  let low = 0, high = 0, priced = 0, unpriced = 0;
  for (const task of tasks) {
    const samples = samplesOf(task).filter(value => Number.isFinite(value) && value >= 0);
    if (!samples.length) { unpriced++; continue; }
    low += median(samples); high += percentile90(samples); priced++;
  }
  return priced ? { low: roundCoins(low), high: roundCoins(Math.max(high, low)), unpriced_tasks: unpriced, priced_tasks: priced } : null;
}
export interface RevisePreviewInput {
  run: DramaSopRun; target: DramaSopStage;
  active_executions: readonly { execution_id: string; stage: DramaSopStage; status: string; outcome_unknown: boolean }[];
  estimate: CoinEstimateInput | null;
}
const stepIdsOf = (stages: readonly DramaSopStage[]): DramaWizardStepId[] => DRAMA_WIZARD_STEPS.filter(def => def.stages.some(stage => stages.includes(stage))).map(def => def.id);
/** What a rollback to `target` would do, by the same rule the rollback itself applies (invalidation.ts). Throws the rollback's own refusals. */
export function buildRevisePreview(input: RevisePreviewInput): DramaSopRevisePreview {
  const { run, target } = input, scope = sopInvalidationScope(run, target), targetStep = dramaWizardStepOfStage(target);
  const redoSteps = stepIdsOf(scope.redo), keptSteps = DRAMA_WIZARD_STEPS.filter(def => def.stages.every(stage => scope.kept.includes(stage))).map(def => def.id);
  const gates = (["A1", "E1"] as const).filter(stage => scope.redo.includes(stage) && run.stages[stageIndex(stage)]!.status === "accepted").map(stage => dramaWizardStepOfStage(stage).id);
  const warnings: string[] = [], unknown = input.active_executions.filter(item => item.outcome_unknown).length;
  if (input.active_executions.length) warnings.push(`有 ${input.active_executions.length} 个进行中的任务会被请求取消；已提交到云端的任务取消是否生效要对账确认。`);
  if (unknown) warnings.push(`其中 ${unknown} 个任务的提交结果未知：只对账、不重新提交，退回后仍要核对它们有没有产生费用。`);
  if (targetStep.stages[0] !== target) warnings.push(`目标在「${targetStep.label}」中间：只重做该步骤从「${STAGE_JOB_LABELS[target]}」起的后半部分，前半部分保留。`);
  if (scope.redo.some(stage => ["S1", "F1", "R1", "V1"].includes(stage))) warnings.push("本期退回按阶段整体重做，不能只重做个别段落；被作废的旧版本留在版本记录里，不删除。");
  if (gates.length) warnings.push(`${gates.map(id => `「${DRAMA_WIZARD_STEPS.find(def => def.id === id)!.label}」`).join("、")}的确认会作废，重做后需要你再确认。`);
  let estimate: DramaSopRevisePreview["estimated_coins"] = null;
  if (input.estimate) {
    estimate = { low: input.estimate.low, high: input.estimate.high, basis: "estimate",
      note: `估算，不是报价：按同一工作流在同一站点的历史实际花费推算${input.estimate.unpriced_tasks ? `；另有 ${input.estimate.unpriced_tasks} 个任务没有历史价格，未计入` : ""}。` };
    if (input.estimate.unpriced_tasks) warnings.push(`重做预计花费只统计了有历史价格的 ${input.estimate.priced_tasks} 个任务，还有 ${input.estimate.unpriced_tasks} 个任务没有历史价格。`);
  }
  return { schema: "drama-sop-revise-preview-v1", project_id: run.project_id, run_id: run.run_id, revision: run.revision, target_stage: target, target_step: targetStep.id,
    redo_steps: redoSteps, kept_steps: keptSteps, gates_to_reapprove: gates, active_executions_to_cancel: input.active_executions.slice().map(item => ({ ...item, status: item.status.slice(0, 40) })),
    estimated_coins: estimate, warnings: warnings.slice(0, 20).map(text => clip(text, 500)), read_only: true };
}

// ---- production index ----------------------------------------------------------------------------------------------------------------------------------
const RUN_STATUS_TEXT: Record<DramaSopRun["status"], string> = { ready: "待推进", awaiting_outputs: "进行中", blocked: "被阻塞", awaiting_human: "等你决定", completed: "已交付", canceled: "已取消" };
/** One row of the production list: the step the run is on and its state, from the same step rule as the full view but with no event, CAS or budget reads. */
export function dramaIndexItem(run: DramaSopRun, projectName: string | null, nowMs: number, decisions: WizardDecisionRecords = {}): SopWizardIndexItem {
  const def = currentWizardStep(run), context: StepStateContext = { ever_started: new Set(), last_progress_ms: msOf(run.updated_at), now_ms: nowMs };
  // Same rule as the page: a decision the user already made on the current bundle is the agent's turn, never "等你" again.
  const decided = isDecided(stepDecision(run, def, decisions)), state = decided ? "running" as const : dramaStepState(run, def, context);
  return { kind: "drama", key: `drama:${run.project_id}:${run.run_id}`, title: clip(projectName ?? run.project_id, 300),
    subtitle: clip(`漫剧/短剧 · ${decided ? "你已决定，等 Agent 接手" : RUN_STATUS_TEXT[run.status]} · ${run.created_at.slice(0, 10)} 创建`, 300),
    step_label: def.label, step_index: DRAMA_WIZARD_STEPS.indexOf(def) + 1, state, owner: decided ? "agent" : def.owner, updated_at: run.updated_at, ref: { kind: "drama", project_id: run.project_id, run_id: run.run_id } };
}

/** The MV wizard's eight user steps; only 3-8 have Runtime stages (steps 1-2 happen in the CLI before a storyboard is pushed). */
export const MV_WIZARD_STEP_LABELS = ["选歌与类型", "选段", "人物与场景", "分镜", "镜头视频", "确认样片", "成片审片", "交付"] as const;
const MV_STAGE_STEP: Record<string, number> = { storyboard_confirm: 4, sample_generation: 5, sample_confirm: 6, final_generation: 7, mv_confirm: 7, clips_select: 8, platform_drafts: 8 };
export interface MvIndexPosition { step_index: number; step_label: string; state: SopWizardStepState; owner: SopWizardOwner }
/** Run phases in order (reconcile_required and blocked are not progress, so they are past nothing). The page reads the same order (mv-wizard-model.ts PHASE_ORDER). */
const MV_PHASE_ORDER: readonly string[] = MVPhase.options.filter(phase => phase !== "reconcile_required" && phase !== "blocked");
const mvPhaseAtLeast = (phase: string | null, at: string): boolean => phase !== null && MV_PHASE_ORDER.indexOf(phase) >= MV_PHASE_ORDER.indexOf(at);
/** Who the page names for each of the three steps before a storyboard (mv-wizard-model.ts NOMINAL_OWNERS). */
const MV_EARLY_OWNERS: readonly SopWizardOwner[] = ["user", "agent", "user"];
/**
 * Where an MV aspect stands in the eight steps, by the rule the page uses (mv-wizard-model.ts buildMvWizardModel: the first step that is not done is the current one).
 * Without a storyboard the first three steps read from the run: 选歌与类型 is done once the aspect has started, 选段 once its phase is past the window selection, 人物与场景
 * once the plan is frozen; the first of them that is not done is the current step (running, the agent's, once the aspect has started; an ended run reads canceled there).
 * With a storyboard those three are done and the stages decide: the first stage that is neither done nor skipped is the current one, a stage waiting for the user is
 * waiting_user at the user's step, every stage done is 交付 done, and an ended run reads canceled at the last step it finished. A legacy MV (a proposal without a
 * storyboard, its stages before 7 skipped, its phase already past the plan) therefore reads 成片审片 with the user waiting, not a step that never happened.
 */
export function mvIndexPosition(view: Pick<MvAspectView, "stages" | "storyboard" | "closure" | "started" | "phase">): MvIndexPosition {
  const at = (step: number, state: SopWizardStepState, owner: SopWizardOwner): MvIndexPosition => ({ step_index: step, step_label: MV_WIZARD_STEP_LABELS[step - 1]!, state, owner });
  if (view.storyboard && !view.storyboard.cast_confirmation && !view.storyboard.confirmation && !view.closure) return at(3, "waiting_user", "user");
  if (!view.storyboard) {
    const windowDone = mvPhaseAtLeast(view.phase, "window_selected"), castDone = mvPhaseAtLeast(view.phase, "plan_frozen"), early = [view.started, windowDone, castDone].findIndex(done => !done);
    if (early >= 0) {
      if (view.closure) return at(early + 1, "canceled", MV_EARLY_OWNERS[early]!);
      return early === 0 || !view.started ? at(early + 1, "not_started", MV_EARLY_OWNERS[early]!) : at(early + 1, "running", "agent");
    }
  }
  if (view.closure) {
    const done = view.stages.filter(stage => stage.state === "done").map(stage => MV_STAGE_STEP[stage.key] ?? 3);
    return at(done.length ? Math.max(...done) : 3, "canceled", "system");
  }
  const current = view.stages.find(stage => stage.state !== "done" && stage.state !== "skipped");
  if (!current) return at(8, "done", "system");
  const state: SopWizardStepState = current.state === "waiting_user" ? "waiting_user" : current.state === "blocked" ? "failed" : current.state === "running" ? (current.stalled ? "stalled" : "running") : "not_started";
  return at(MV_STAGE_STEP[current.key] ?? 4, state, current.state === "waiting_user" ? "user" : current.owner);
}
const MV_ASPECT_TEXT: Record<string, string> = { "9:16": "竖屏 9:16", "16:9": "横屏 16:9" };
export function mvIndexItem(song: { song_id: string; title: string }, view: Pick<MvAspectView, "aspect" | "stages" | "storyboard" | "closure" | "updated_at" | "started" | "phase">, typeLabel: string | null): SopWizardIndexItem {
  const position = mvIndexPosition(view), stamps = [view.updated_at, view.closure?.created_at, view.storyboard?.cast_confirmation?.created_at, ...view.stages.map(stage => stage.updated_at)].filter((value): value is string => Boolean(value)).sort();
  return { kind: "mv", key: `mv:${song.song_id}:${view.aspect}`, title: clip(song.title, 300), subtitle: clip(["MV", typeLabel, MV_ASPECT_TEXT[view.aspect] ?? view.aspect].filter(Boolean).join(" · "), 300),
    ...position, updated_at: stamps.at(-1) ?? null, ref: { kind: "mv", song_id: song.song_id, aspect: view.aspect } };
}

// ---- autopilot productions in the index (docs/plans/production-autopilot-20261111.md section 5) ----------------------------------------------------------
/** The slice of a production summary the list needs (features/autopilot/view.ts summaryOf gives it). */
export interface AutopilotIndexSummary {
  production_id: string; kind: "mv" | "drama"; title: string; state: "draft" | "queued" | "running" | "waiting_user" | "waiting_agent" | "blocked" | "paused" | "delivered" | "completed" | "failed";
  waiting_label: string | null; refs: { project_id?: string; sop_run_id?: string; song_id?: string; aspect?: "9:16" | "16:9" }; created_at: string; updated_at: string;
  flow_version?: "script_first"; step_index?: number;
}
const AUTOPILOT_STATE_TEXT: Record<AutopilotIndexSummary["state"], string> = { draft: "待确认开工", queued: "已排队，马上开始", running: "自动制作中", waiting_user: "等你决定", waiting_agent: "等 Agent 接手",
  blocked: "已停下，等处理", paused: "已暂停", delivered: "交付包已就绪", completed: "已完成", failed: "已结束" };
const AUTOPILOT_STEP_STATE: Record<AutopilotIndexSummary["state"], SopWizardStepState> = { draft: "waiting_user", queued: "running", running: "running", waiting_user: "waiting_user", waiting_agent: "running",
  blocked: "stalled", paused: "stalled", delivered: "done", completed: "done", failed: "failed" };
const AUTOPILOT_OWNER: Record<AutopilotIndexSummary["state"], SopWizardOwner> = { draft: "user", queued: "system", running: "system", waiting_user: "user", waiting_agent: "agent", blocked: "system", paused: "user", delivered: "system", completed: "system", failed: "system" };

/** The key of the underlying run a production drives, when its references name one (a drama run, an MV song and aspect); null before the run exists. */
export function autopilotRunKey(summary: Pick<AutopilotIndexSummary, "kind" | "refs">): string | null {
  const { refs } = summary;
  if (summary.kind === "drama") return refs.project_id && refs.sop_run_id ? `drama:${refs.project_id}:${refs.sop_run_id}` : null;
  return refs.song_id && refs.aspect ? `mv:${refs.song_id}:${refs.aspect}` : null;
}
export const autopilotSummaryOfIndex = (summary: AutopilotIndexSummary): NonNullable<SopWizardIndexItem["autopilot"]> =>
  ({ production_id: summary.production_id, state: summary.state, waiting_label: summary.waiting_label === null ? null : clip(summary.waiting_label, 200) });

/** A production whose underlying run is not built yet: its own list entry, on the first step, with the state the production is in. */
export function productionIndexItem(summary: AutopilotIndexSummary): SopWizardIndexItem {
  const done = summary.state === "completed" || summary.state === "delivered", step = summary.flow_version === "script_first" ? summary.step_index ?? 2 : done ? 8 : 1;
  const label = summary.flow_version === "script_first" ? ["选歌", "范围", "大纲剧本", ...MV_WIZARD_STEP_LABELS.slice(2)][step - 1]! : summary.kind === "mv" ? MV_WIZARD_STEP_LABELS[done ? 7 : 0] : DRAMA_WIZARD_STEPS[done ? 7 : 0]!.label;
  return { kind: summary.kind, key: `production:${summary.production_id}`, title: clip(summary.title, 300),
    subtitle: clip(`${summary.kind === "mv" ? "MV" : "漫剧/短剧"} · ${AUTOPILOT_STATE_TEXT[summary.state]} · ${summary.created_at.slice(0, 10)} 创建`, 300),
    step_label: label, step_index: step, state: AUTOPILOT_STEP_STATE[summary.state], owner: AUTOPILOT_OWNER[summary.state], updated_at: summary.updated_at,
    ref: { kind: "production", production_id: summary.production_id }, autopilot: autopilotSummaryOfIndex(summary) };
}
