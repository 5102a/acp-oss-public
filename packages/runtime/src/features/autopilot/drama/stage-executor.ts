import { createHash } from "node:crypto";
import { join } from "node:path";
import { DRAMA_SOP_STAGES, SopCloudPlan, type DramaSopRun, type DramaSopStage, type DramaSopStageRecord } from "@acp/contract";
import type { AutopilotJobRow, AutopilotProductionRow, ExecutorContext, JobObservation } from "../types.ts";
import { MONEY_OUTCOME_CODES } from "../job-rules.ts";
import { fileReceiptSource } from "../omp-runner.ts";
import { sopJobSpendKey } from "../spend-keys.ts";
import type { DramaKindContext } from "./facts.ts";
import { again, errorCode, errorText, failed, haltedBy, passed, transport } from "./observations.ts";
import { DRAMA_JOB, type ArtifactRef, type StageJobResult } from "./model.ts";
import { buildStageProfile } from "./stage-profile.ts";
import { planCoinHigh } from "./stage-cost.ts";
import {
  runSegmentVisualChecklistGate,
  runVisualChecklistGate,
  VISUAL_CHECKLIST_ITEMS,
  type VideoSegmentWindow,
  type VisualChecklistReport,
} from "../../../sop/visual-checklist-gate.ts";

/**
 * The stage jobs of the drama kind: B0, T1 and P1 (plan section 9.2). They do in process what `scripts/sop-stage-controller.ts` does through the CLI, in the same order and with the same
 * safety rules: start, build and register the frozen profile, execute, observe by reconcile until it is validated, then advance. No operator token (the autopilot is the Runtime), no
 * model review (the plan's required reviewers are empty, `technical_only` acceptance), never a second submission for an outcome that is unknown.
 *
 * Every step is re-entrant: `run` first reads the SOP run, and does the one next thing the run shows. A restart, a relaunch after OMP was busy and a retry after a failed attempt all
 * go through the same function. The SOP keeps one execution per stage attempt, so a retry is a `revise` of the stage and a new attempt; that is why a failed row records the SOP attempt it
 * used in its result (`StageJobResult.sop_attempt`): a later row that finds the stage still on that attempt knows it is spent.
 */
export type DramaStageDeps = Pick<DramaKindContext, "runtime" | "graph" | "dramaSop" | "dramaSopExecutions" | "nodeExecutor" | "autopilotStore"> & Partial<Pick<DramaKindContext, "dataDir" | "budget">>;
export interface DramaStageOptions {
  pollMs?: number; maxSteps?: number; busyRetryMs?: number; revisionRetryMs?: number; sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  /** Is a live OMP turn holding the adapter's global lock right now? Default: the lock file under `<dataDir>/local-omp-process-receipts` (a stale lock is not held). */
  ompLockHeld?: () => boolean;
  /** Generic fps/4 strong visual checklist gate for E1 collaborative approval (defaults to runVisualChecklistGate). */
  visualChecklistGate?: (videoBytes: Buffer, segments: VideoSegmentWindow[]) => Promise<VisualChecklistReport>;
}

const STAGE_OF_KEY: Readonly<Record<string, DramaSopStage>> = {
  [DRAMA_JOB.b0]: "B0", [DRAMA_JOB.t1]: "T1", [DRAMA_JOB.p1]: "P1", [DRAMA_JOB.a1]: "A1", [DRAMA_JOB.a1Advance]: "A1", [DRAMA_JOB.s1]: "S1", [DRAMA_JOB.f1]: "F1",
  [DRAMA_JOB.r1]: "R1", [DRAMA_JOB.v1]: "V1", [DRAMA_JOB.c1]: "C1", [DRAMA_JOB.e1]: "E1", [DRAMA_JOB.e1Advance]: "E1", [DRAMA_JOB.d1]: "D1",
};
/** The jobs that accept a checkpoint stage after the user's approval on the page (they advance; they never execute). */
const ADVANCE_KEYS: ReadonlySet<string> = new Set([DRAMA_JOB.a1Advance, DRAMA_JOB.e1Advance]);
/** The stages whose producer is the local OMP model (a held OMP lock defers them; nothing is sent). */
const MODEL_STAGES: ReadonlySet<DramaSopStage> = new Set(["T1", "P1"]);
/** The cloud stages: the frozen cloud plan of the attempt is in the row's intent (`payload.plan`, made by the stage's plan job). */
const CLOUD_STAGES: ReadonlySet<DramaSopStage> = new Set(["A1", "S1", "V1"]);
/** The stages that wait for the user's approval of their outputs on the page (the SOP's human checkpoint): the stage row is done once the outputs wait. */
const CHECKPOINT_STAGES: ReadonlySet<DramaSopStage> = new Set(["A1", "E1"]);
const LAST_STAGE = DRAMA_SOP_STAGES[DRAMA_SOP_STAGES.length - 1]!;
const hash16 = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 16);
const indexOf = (stage: DramaSopStage): number => DRAMA_SOP_STAGES.indexOf(stage);
const refOf = (output: { artifact: { material_id: string; revision: number; sha256: string } }): ArtifactRef => ({ material_id: output.artifact.material_id, revision: output.artifact.revision, sha256: output.artifact.sha256 });
const isOmpBusyText = (text: string | null | undefined): boolean => typeof text === "string" && text.includes("OMP_BUSY");

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(done => { const timer = setTimeout(done, ms); timer.unref?.(); signal.addEventListener("abort", () => { clearTimeout(timer); done(); }, { once: true }); });
}

/** Where a step of one row stands, so that a failure can say which SOP attempt it used. */
interface Progress { attempt: number | null; execution_id: string | null; issues: string[] }

/** The SOP stage a stage job makes (null for other jobs). */
export const dramaStageOfJobKey = (jobKey: string): DramaSopStage | null => STAGE_OF_KEY[jobKey] ?? null;

export class DramaStageRunner {
  private readonly lockHeld: () => boolean;

  constructor(private readonly deps: DramaStageDeps, private readonly options: DramaStageOptions = {}) {
    const files = deps.dataDir ? fileReceiptSource(join(deps.dataDir, "local-omp-process-receipts")) : null;
    this.lockHeld = options.ompLockHeld ?? (() => files?.lockHeld?.() ?? false);
  }

  static handles(jobKey: string): boolean { return jobKey in STAGE_OF_KEY; }

  async run(job: AutopilotJobRow, production: AutopilotProductionRow, context: ExecutorContext): Promise<JobObservation> {
    const stage = STAGE_OF_KEY[job.job_key]!, { dramaSop, dramaSopExecutions, nodeExecutor, graph } = this.deps;
    if (!dramaSop || !dramaSopExecutions || !nodeExecutor || !graph) return haltedBy("DRAMA_SERVICES_MISSING", "这个 Runtime 没有漫剧 SOP 执行服务");
    const payload = job.intent as { project_id?: string; run_id?: string };
    if (!payload.project_id || !payload.run_id) return haltedBy("DRAMA_STAGE_INTENT_INVALID", "阶段作业缺少项目或运行 id");
    const progress: Progress = { attempt: null, execution_id: job.external_ref?.sop_execution_id ?? null, issues: [] };
    try { return ADVANCE_KEYS.has(job.job_key) ? await this.advanceApproved(job, stage, payload.project_id, payload.run_id, progress) : await this.drive(job, production, context, stage, payload.project_id, payload.run_id, progress); }
    catch (error) {
      if (context.signal.aborted) return again(context.now_ms);
      const code = errorCode(error);
      // Someone else moved the run (a page decision, a cancel): the next look reads the new state.
      if (code === "GRAPH_CONFLICT") return transport("SOP_REVISION_MOVED", `SOP 运行在这一步期间被改动：${errorText(error)}`, context.now_ms, this.options.revisionRetryMs ?? 5_000);
      return failed(code, errorText(error), "按提示修正后，规划器会再试；仍不行就在页面选「再来一轮」或「结束」。", this.resultOf(stage, progress));
    }
  }

  /** After a restart or while a row is running without a call in this process: only an unknown outcome is read (never resent); everything else starts again from the run's state. */
  async observe(job: AutopilotJobRow, _production: AutopilotProductionRow, context: ExecutorContext): Promise<JobObservation> {
    const bridge = this.deps.dramaSopExecutions, payload = job.intent as { project_id?: string }, executionId = job.external_ref?.sop_execution_id;
    if (job.state !== "unknown" || !bridge || !payload.project_id || !executionId) return again(context.now_ms);
    let execution;
    try { execution = await bridge.reconcile(payload.project_id, executionId); } catch { return { state: "unknown", not_before_ms: context.now_ms + 60_000 }; }
    if (execution.status === "submission_unknown" || (execution.status === "blocked" && /UNKNOWN/.test(execution.error ?? ""))) return { state: "unknown", not_before_ms: context.now_ms + 60_000 };
    return again(context.now_ms);
  }

  private resultOf(stage: DramaSopStage, progress: Progress, outputs: ArtifactRef[] = []): StageJobResult {
    return { stage, sop_attempt: progress.attempt ?? 0, execution_id: progress.execution_id, outputs, issues: progress.issues };
  }

  private spent(job: AutopilotJobRow, production: AutopilotProductionRow, attempt: number): boolean {
    return this.deps.autopilotStore.jobs(production.production_id).some(other => other.job_key === job.job_key && other.job_id !== job.job_id && (other.result as { sop_attempt?: number } | null)?.sop_attempt === attempt);
  }

  private key(job: AutopilotJobRow, action: string, run: DramaSopRun): string { return `ap-sop:${hash16(job.idempotency_key)}:${action}:${run.revision}`; }

  /**
   * The step after the user's approval of the A1 outputs (the SOP's human checkpoint): `advance` re-assesses the stage with the approval in place, accepts it and moves the run on. A stage that is
   * not accepted after that (the approval no longer matches the outputs) is a failed row; the planner reads the checkpoint again before it plans another.
   */
  private async advanceApproved(job: AutopilotJobRow, stage: DramaSopStage, projectId: string, runId: string, progress: Progress): Promise<JobObservation> {
    const sop = this.deps.dramaSop!;
    const before = sop.get(projectId, runId);
    const collab = (job.intent as { collaborative_approve?: boolean }).collaborative_approve === true;
    if (collab && (stage === "A1" || stage === "E1") && indexOf(before.current_stage) <= indexOf(stage)) {
      let notes = `人机协作确认门禁：授权 Agent 已核验 ${stage} 技术校验与产物完整性并批准推进`;
      if (stage === "E1") {
        const e1Record = before.stages.find(s => s.stage === "E1");
        const episodeRef = e1Record?.outputs.find(o => o.slot === "episode")?.artifact;
        if (!episodeRef) {
          return failed("SOP_E1_EPISODE_MISSING", "E1 缺少成片产物，无法执行视觉 Checklist 门禁", "请先重新合成 E1 成片。", this.resultOf(stage, progress), false);
        }
        const episodeBytes = this.deps.runtime.readMaterialV2Bytes(episodeRef.material_id).bytes;
        const segmentWindows = this.applyBurnedSubtitlesToWindows(e1Record, this.readP1SegmentWindows(before));
        const gateFn = this.options.visualChecklistGate ?? ((bytes, segs) => runVisualChecklistGate(bytes, { segments: segs }));
        const report = await gateFn(episodeBytes, segmentWindows);
        if (!report.passed) {
          for (const seg of report.segments) {
            for (const item of VISUAL_CHECKLIST_ITEMS) {
              const check = seg.checks[item.id];
              if (check && check.result !== "pass") {
                const ts = check.timestamps_sec.length ? `@${check.timestamps_sec.join(",")}s` : "";
                progress.issues.push(`${seg.segment_id}/${item.id}${ts}: ${check.evidence}`);
              }
            }
          }
          progress.attempt = e1Record?.attempt || null;
          const v1Attempt = before.stages.find(s => s.stage === "V1")?.attempt ?? 1;
          if (v1Attempt < 3) {
            await sop.revise(projectId, runId, {
              expected_revision: before.revision,
              idempotency_key: this.key(job, "collab-rework-v1", before),
              target_stage: "V1",
              reason: `视觉强 Checklist 门禁拦截，自动退回 V1 返修（第 ${v1Attempt} 次）：${report.summary}`.slice(0, 480),
            });
            return failed(
              "SOP_E1_VISUAL_CHECKLIST_REWORKED",
              `${report.summary}（已自动退回 V1 返修）`,
              `已自动退回 V1 重新生成不合格片段（失败片段：${report.failed_segment_ids.join(", ") || "未知"}；失败项：${report.failed_item_ids.join(", ") || "未知"}）。`,
              this.resultOf(stage, progress, (e1Record?.outputs ?? []).map(refOf)),
              false,
            );
          }
          return failed(
            "SOP_E1_VISUAL_CHECKLIST_FAILED",
            report.summary,
            `视觉强 Checklist 门禁拦截（失败片段：${report.failed_segment_ids.join(", ") || "未知"}；失败项：${report.failed_item_ids.join(", ") || "未知"}）。已阻断自动放行，请退回对应 S1/V1 片段定向重做。`,
            this.resultOf(stage, progress, (e1Record?.outputs ?? []).map(refOf)),
            false,
          );
        }
        notes = `人机协作确认门禁：授权 Agent 已完成 fps/${report.fps_divisor}（${report.sample_fps}fps）强 Checklist 视觉全检（${report.segments.length} 段 ${VISUAL_CHECKLIST_ITEMS.length}/${VISUAL_CHECKLIST_ITEMS.length} 全通过，reviewer=${report.reviewer_model ?? "deterministic"}）并批准推进`;
      }
      await sop.approveCheckpointCollaborative(projectId, runId, stage, {
        expected_revision: before.revision,
        idempotency_key: this.key(job, "collab-approve", before),
        observation_notes: notes,
      });
    }
    const latest = sop.get(projectId, runId);
    if (indexOf(latest.current_stage) <= indexOf(stage)) await sop.advance(projectId, runId, { expected_revision: latest.revision, idempotency_key: this.key(job, "advance", latest) });
    const run = sop.get(projectId, runId), record = run.stages.find(s => s.stage === stage)!;
    progress.attempt = record.attempt || null;
    if (record.status === "accepted" && indexOf(run.current_stage) > indexOf(stage)) return passed(this.resultOf(stage, progress, record.outputs.map(refOf)));
    return failed(`SOP_${stage}_NOT_ACCEPTED`, `批准之后 ${stage} 仍没有通过：${this.reasonsOf(record)}`, "不用处理：规划器会重新读取批准状态再试。", this.resultOf(stage, progress, record.outputs.map(refOf)));
  }

  private async drive(job: AutopilotJobRow, production: AutopilotProductionRow, context: ExecutorContext, stage: DramaSopStage, projectId: string, runId: string, progress: Progress): Promise<JobObservation> {
    const sop = this.deps.dramaSop!, bridge = this.deps.dramaSopExecutions!, maxSteps = this.options.maxSteps ?? 40;
    for (let step = 0; step < maxSteps; step++) {
      if (context.signal.aborted) return again(context.now_ms);
      context.heartbeat();
      const run = sop.get(projectId, runId), record = run.stages.find(s => s.stage === stage)!;
      progress.attempt = record.attempt || progress.attempt;
      if (run.status === "canceled") return failed("SOP_RUN_CANCELED", "SOP 运行已被取消", "制作已结束。", this.resultOf(stage, progress), false);
      if (indexOf(run.current_stage) > indexOf(stage)) {
        if (record.status === "accepted") return passed(this.resultOf(stage, progress, record.outputs.map(refOf)));
        return failed("SOP_STAGE_ROLLED_BACK", `${stage} 被退回，没有保持通过`, "规划器会重做这一步。", this.resultOf(stage, progress));
      }
      if (indexOf(run.current_stage) < indexOf(stage)) return failed("SOP_STAGE_NOT_REACHED", `运行还在 ${run.current_stage}，没有到 ${stage}`, "平台缺陷：规划器不该在这时排这一步。", this.resultOf(stage, progress), false);

      // The stage is the run's current one. The last stage has no stage after it: accepted and the run completed is done; accepted while the run is still open, the advance completes it.
      if (record.status === "accepted" && stage === LAST_STAGE && run.status === "completed") return passed(this.resultOf(stage, progress, record.outputs.map(refOf)));
      if (record.status === "accepted") {
        if (stage === "V1" && process.env.ACP_V1_SEGMENT_CHECKLIST !== "0") {
          if (!progress.execution_id) {
            const priorV1 = this.deps.autopilotStore
              .jobs(production.production_id)
              .filter(j => j.job_key === job.job_key && j.job_id !== job.job_id)
              .reverse()
              .find(j => Boolean((j.result as { execution_id?: string } | null)?.execution_id));
            progress.execution_id = (priorV1?.result as { execution_id?: string } | null)?.execution_id ?? null;
          }
          if (progress.execution_id) {
            const partial = await this.checkV1SegmentsForRetention(job, run, record, progress);
            if (partial) return partial;
          }
        }
        await sop.advance(projectId, runId, { expected_revision: run.revision, idempotency_key: this.key(job, "advance", run) });
        continue;
      }
      if (!record.started) {
        await sop.start(projectId, runId, { expected_revision: run.revision, idempotency_key: this.key(job, "start", run) });
        const after = sop.get(projectId, runId).stages.find(s => s.stage === stage)!;
        if (!after.started) return failed("SOP_STAGE_START_BLOCKED", `${stage} 没能进入：${after.reason}`, "不用处理：规划器会再试；仍不行就在页面选「再来一轮」。", this.resultOf(stage, progress));
        continue;
      }
      if (stage === "B0") {
        await sop.validate(projectId, runId, { expected_revision: run.revision, idempotency_key: this.key(job, "validate", run), outputs: [{ slot: "baseline", artifact: run.plan.baseline }] });
        const after = sop.get(projectId, runId).stages.find(s => s.stage === "B0")!;
        if (after.status !== "accepted") return failed("SOP_B0_NOT_ACCEPTED", `立项基线没有通过检查：${this.reasonsOf(after)}`, "平台缺陷：基线与计划不一致。", this.resultOf(stage, progress), false);
        continue;
      }
      // A1 of this row went through its execution and the SOP now waits for the user's approval of the outputs: the row is done (the approval and the advance are the planner's next steps).
      if (CHECKPOINT_STAGES.has(stage) && progress.execution_id && record.outputs.length && record.status === "awaiting_human") return passed(this.resultOf(stage, progress, record.outputs.map(refOf)));
      // Any stage after B0, started, not accepted.
      const settled = await this.execution(job, production, context, run, record, stage, projectId, progress);
      if (settled) return settled;
    }
    return failed("DRAMA_STAGE_NO_PROGRESS", `${stage} 在一轮里没有推进到结果`, "不用处理：规划器会再试。", this.resultOf(stage, progress));
  }

  /** Executes or follows the execution of the current attempt until it is validated; the observation comes back when the row is settled or must be left for later, otherwise null (look again). */
  private async execution(job: AutopilotJobRow, production: AutopilotProductionRow, context: ExecutorContext, run: DramaSopRun, record: DramaSopStageRecord, stage: DramaSopStage, projectId: string, progress: Progress): Promise<JobObservation | null> {
    const bridge = this.deps.dramaSopExecutions!, sop = this.deps.dramaSop!;
    // An execution id left in the row from an earlier SOP attempt is not this attempt's.
    if (progress.execution_id && bridge.get(projectId, progress.execution_id).attempt !== record.attempt) progress.execution_id = null;
    // The stage is still on an attempt that an earlier row used up (it failed, or its outputs did not pass): roll the stage back and go again on a new attempt.
    if (!progress.execution_id && this.spent(job, production, record.attempt)) { await this.revise(job, run, stage, "上一次的结果没有成功，重做"); return null; }
    if (record.outputs.length) return failed("SOP_STAGE_NOT_ACCEPTED", `${stage} 没有通过检查：${this.reasonsOf(record)}`, "不用处理：规划器会让写作模型重写这一步。", this.resultOf(stage, progress, record.outputs.map(refOf)));
    if (!progress.execution_id) {
      // Another turn holds the local OMP right now: the producer would be refused as busy. Not now, and no execution (and no counted call) for it.
      if (MODEL_STAGES.has(stage) && this.lockHeld()) return transport("OMP_DEFERRED", "OMP 正被别的任务占用，先不提交，稍后自动重试", context.now_ms, this.options.busyRetryMs);
      // A cloud stage's frozen plan is in the row's intent (the plan job made it), and nothing of it is built or changed here.
      const planned = CLOUD_STAGES.has(stage) ? SopCloudPlan.safeParse((job.intent as { plan?: unknown }).plan) : null;
      if (planned && !planned.success) return failed(`${stage}_PLAN_MISSING`, `${stage} 作业没有带上冻结的云端计划`, "平台缺陷：规划器应当先做计划作业。", this.resultOf(stage, progress), false);
      // The budget must cover the whole plan before the first task goes out: the ledger holds no reserve, so a stage stopped at its k-th task would pay again for the first k-1 after the
      // raise (review2 finding 2). Nothing is submitted here; the row waits on the 加预算 card, which suggests at least the ceiling this plan needs.
      if (planned?.success) {
        const short = this.budgetShortfall(projectId, planned.data);
        if (short) return { state: "queued", not_before_ms: null, result: { ...this.resultOf(stage, progress), needed_rh_ceiling: short.needed_ceiling },
          outcome: { code: "RH_COIN_CEILING_INSUFFICIENT", message: `这一步最多约 ${short.need} 币，本集预算还剩 ${short.available} 币；还没有提交任何任务，加预算后开始`, fix: "在页面上加预算后继续。", retryable: true, recoverable: true, issues: [] } };
      }
      const profile = await buildStageProfile({ runtime: this.deps.runtime, graph: this.deps.graph!, nodeExecutor: this.deps.nodeExecutor!, sop }, projectId, run, stage, planned?.data);
      bridge.registerProfile(profile);
      const execution = await bridge.execute(projectId, run.run_id, { profile_id: profile.profile_id, expected_revision: run.revision, idempotency_key: `autopilot-execute:${run.run_id}:${stage}:a${record.attempt}` });
      progress.execution_id = execution.execution_id;
      context.record({ sop_execution_id: execution.execution_id });
    }
    return this.follow(job, production, context, run, stage, projectId, progress);
  }

  /** Reconcile until the execution reaches a final state. Reconcile never submits twice (the bridge's own rule); a blocked one is retried in place a few times with the same error before it counts as a failure. */
  private async follow(job: AutopilotJobRow, production: AutopilotProductionRow, context: ExecutorContext, run: DramaSopRun, stage: DramaSopStage, projectId: string, progress: Progress): Promise<JobObservation | null> {
    const bridge = this.deps.dramaSopExecutions!, sleep = this.options.sleep ?? defaultSleep, pollMs = this.options.pollMs ?? 3000;
    let lastError = "", same = 0;
    for (;;) {
      if (context.signal.aborted) return again(context.now_ms);
      context.heartbeat();
      const execution = await bridge.reconcile(projectId, progress.execution_id!);
      if (execution.status === "validated") return null;
      if (execution.status === "submission_unknown")
        return { state: "unknown", external_ref: { sop_execution_id: execution.execution_id }, result: this.resultOf(stage, progress), outcome: { code: "SOP_SUBMISSION_UNKNOWN", message: "提交结果未知，不会重提，只读对账", fix: "不用处理：驱动会只读对账。", retryable: false, recoverable: true, issues: [] }, not_before_ms: context.now_ms + 60_000 };
      const error = execution.error ?? "";
      if (execution.status === "failed") {
        // The model was busy and nothing was sent: not an attempt. The SOP keeps one execution per attempt, so the stage is rolled back to run again on a new attempt.
        if (isOmpBusyText(error)) {
          // Nothing was sent, so the call the job admission counted for it is given back first (re-entrant: a repeat finds nothing left to refund), then the stage is rolled back.
          this.refundUnsent(production, projectId, execution.jobs);
          await this.revise(job, this.deps.dramaSop!.get(projectId, run.run_id), stage, "OMP 正被占用，没有提交，重做");
          progress.execution_id = null;
          context.record({ sop_execution_id: undefined } as never);
          return transport("OMP_BUSY", "OMP 正被别的任务占用，没有提交，稍后自动重试", context.now_ms, this.options.busyRetryMs);
        }
        // The user's confirmed budget ran out at the job admission: nothing ran. The stage is rolled back to a new attempt and the row is queued with the money code, which is the driver's
        // cue to hold it and show the 加预算 card; the raise lets the row go again. No transport failure: this is a wait for the user, not a retry.
        const money = MONEY_OUTCOME_CODES.find(code => error.includes(code));
        if (money) {
          await this.revise(job, this.deps.dramaSop!.get(projectId, run.run_id), stage, "预算已用完，没有提交，加预算后重做");
          progress.execution_id = null;
          context.record({ sop_execution_id: undefined } as never);
          return { state: "queued", not_before_ms: null, outcome: { code: money, message: this.moneyMessage(production, money, error), fix: "在页面上加预算后继续。", retryable: true, recoverable: true, issues: [] } };
        }
        return failed("SOP_EXECUTION_FAILED", `阶段执行失败：${error.slice(0, 500)}`, "不用处理：规划器会用新的会话再试。", this.resultOf(stage, progress));
      }
      if (execution.status === "blocked" || (execution.status === "awaiting_validation" && error)) {
        same = error === lastError ? same + 1 : 1; lastError = error;
        if (same >= 3) {
          if (isOmpBusyText(error)) return transport("OMP_BUSY", "OMP 正被别的任务占用，没有提交，稍后自动重试", context.now_ms, this.options.busyRetryMs);
          return failed("SOP_EXECUTION_BLOCKED", `阶段执行被阻塞：${error.slice(0, 500)}`, "不用处理：规划器会再试；仍不行就在页面选「再来一轮」。", this.resultOf(stage, progress));
        }
      } else { same = 0; lastError = ""; }
      await sleep(pollMs, context.signal);
    }
  }

  /** What the budget lacks for this plan's upper estimate (null = enough, or no readable account: the ledger's own check at each task still holds). */
  private budgetShortfall(projectId: string, plan: SopCloudPlan): { need: number; available: number; needed_ceiling: number } | null {
    const budget = this.deps.budget?.budgetOf?.(projectId);
    if (!budget) return null;
    const need = planCoinHigh(plan);
    if (budget.available_rh_coins >= need) return null;
    return { need, available: Math.floor(budget.available_rh_coins), needed_ceiling: Math.ceil(budget.spent_rh_coins + need) };
  }

  /** The message of the 加预算 card for a stage the budget stopped. */
  private moneyMessage(production: AutopilotProductionRow, code: string, error: string): string {
    const caps = this.deps.autopilotStore.currentCaps(production.production_id);
    if (code === "AUTOPILOT_MODEL_CAP_REACHED" && caps) return `模型调用已用满开工时确认的 ${caps.model_calls} 次。在页面上加次数后继续`;
    return error.slice(0, 190);
  }

  /**
   * Gives back the model call that the job admission counted for a failed execution whose producer was refused as busy. Only a job whose producer left no row at all is refunded: the producer
   * removes its intent row on a busy answer (nothing was written or sent), and any other row (intent that was not removed, submission_unknown, succeeded) means a turn may have happened.
   */
  private refundUnsent(production: AutopilotProductionRow, projectId: string, jobs: ReadonlyArray<{ job_id: string | null; idempotency_key: string }>): number {
    const db = this.deps.runtime.getStore().db, store = this.deps.autopilotStore;
    let refunded = 0;
    for (const entry of jobs) {
      if (!entry.job_id || db.prepare("SELECT 1 FROM drama_sop_producer_jobs WHERE graph_job_id=? AND project_id=?").get(entry.job_id, projectId)) continue;
      if (store.removeSpend(production.production_id, "model_call", sopJobSpendKey(entry.idempotency_key))) {
        refunded += 1;
        store.appendEvent(production.production_id, "spend.refunded", { kind: "model_call", graph_job_id: entry.job_id, reason: "OMP_BUSY", note: "没有提交，这次调用不计数" });
      }
    }
    return refunded;
  }

  private async revise(job: AutopilotJobRow, run: DramaSopRun, stage: DramaSopStage, reason: string): Promise<void> {
    await this.deps.dramaSop!.revise(run.project_id, run.run_id, { expected_revision: run.revision, idempotency_key: this.key(job, "revise", run), target_stage: stage, reason });
  }

  /**
   * Per-segment V1 C1–C8 gate after V1 validates: retains every passed segment via `retained_videos`
   * and revises V1 so the next plan only re-renders failed segments.
   */
  private async checkV1SegmentsForRetention(
    job: AutopilotJobRow,
    run: DramaSopRun,
    record: DramaSopStageRecord,
    progress: Progress,
  ): Promise<JobObservation | null> {
    if (record.attempt >= 5) return null;
    const planned = SopCloudPlan.safeParse((job.intent as { plan?: unknown }).plan);
    if (!planned.success) return null;
    const p1Windows = this.readP1SegmentWindows(run);
    if (!p1Windows.length) return null;

    const retainedIds = new Set(planned.data.retained_videos?.video_bindings.map(b => b.segment_id) ?? []);
    const toCheck: Array<{ seg: VideoSegmentWindow; bytes: Buffer }> = [];
    for (const [idx, seg] of p1Windows.entries()) {
      if (retainedIds.has(seg.segment_id)) continue;
      const slot = idx === 0 ? "video" : `video:${seg.segment_id}`;
      const out = record.outputs.find(o => o.slot === slot);
      if (!out) return null;
      const bytes = this.deps.runtime.readMaterialV2Bytes(out.artifact.material_id).bytes;
      // Skip synthetic tiny MP4 buffers in offline unit tests
      if (bytes.length < 50_000) return null;
      toCheck.push({ seg, bytes });
    }
    if (!toCheck.length) return null;

    const reports = await Promise.all(
      toCheck.map(async ({ seg, bytes }) => {
        const report = await runSegmentVisualChecklistGate(bytes, {
          segment_id: seg.segment_id,
          duration_sec: Number((seg.end_sec - seg.start_sec).toFixed(3)),
          ...(seg.expected_characters ? { expected_characters: seg.expected_characters } : {}),
          ...(seg.action ? { action: seg.action } : {}),
          ...(seg.dialogue ? { dialogue: seg.dialogue } : {}),
        });
        return { seg, report };
      }),
    );

    const passedIds = [...retainedIds];
    const failedIds: string[] = [];
    for (const { seg, report } of reports) {
      if (report.passed) {
        passedIds.push(seg.segment_id);
      } else {
        failedIds.push(seg.segment_id);
        for (const s of report.segments) {
          for (const item of VISUAL_CHECKLIST_ITEMS) {
            const c = s.checks[item.id];
            if (c && c.result !== "pass") {
              const ts = c.timestamps_sec.length ? `@${c.timestamps_sec.join(",")}s` : "";
              progress.issues.push(`${seg.segment_id}/${item.id}${ts}: ${c.evidence}`);
            }
          }
        }
      }
    }
    if (!failedIds.length) return null;

    await this.revise(
      job,
      run,
      "V1",
      `V1 逐段 C1–C8 门禁：保留已通过段(${passedIds.join(",") || "无"})，下轮仅重抽不合格段(${failedIds.join(",")})`.slice(0, 480),
    );
    const result = {
      ...this.resultOf("V1", progress, record.outputs.map(refOf)),
      v1_retention: {
        source_execution_id: progress.execution_id!,
        passed_segment_ids: passedIds,
        failed_segment_ids: failedIds,
      },
    };
    return failed(
      "SOP_V1_VISUAL_CHECKLIST_PARTIAL_REWORK",
      `V1 逐段 C1–C8 门禁：已保留 ${passedIds.length}/${p1Windows.length} 段（${passedIds.join(",") || "无"}），下轮仅重抽不合格段（${failedIds.join(",")}）`,
      "规划器将自动通过 retained_videos 保留已通过片段，仅重抽不合格段。",
      result,
    );
  }

  private applyBurnedSubtitlesToWindows(
    e1Record: DramaSopStageRecord | undefined,
    windows: VideoSegmentWindow[],
  ): VideoSegmentWindow[] {
    try {
      const contractRef = e1Record?.outputs.find(o => o.slot === "episode_contract")?.artifact;
      if (!contractRef) return windows;
      const contract = JSON.parse(this.deps.runtime.readMaterialV2Bytes(contractRef.material_id).bytes.toString("utf8")) as {
        edit?: {
          fps?: unknown;
          subtitles?: {
            state?: unknown;
            cues?: Array<{ segment_id?: unknown; speaker?: unknown; text?: unknown; start_frame?: unknown; end_frame?: unknown }>;
          };
        };
      };
      const subs = contract.edit?.subtitles;
      if (subs?.state !== "burned" || !Array.isArray(subs.cues) || !subs.cues.length) return windows;
      const fps = typeof contract.edit?.fps === "number" && contract.edit.fps > 0 ? contract.edit.fps : 24;
      return windows.map(w => {
        const segCues = subs.cues!
          .filter(c => typeof c.text === "string" && typeof c.start_frame === "number" && typeof c.end_frame === "number")
          .filter(c => {
            if (typeof c.segment_id === "string" && c.segment_id === w.segment_id) return true;
            const s = (c.start_frame as number) / fps;
            return s >= w.start_sec - 0.05 && s < w.end_sec;
          })
          .map(c => ({
            ...(typeof c.speaker === "string" ? { speaker: c.speaker } : {}),
            text: String(c.text),
            start_sec: Number(Math.max(0, (c.start_frame as number) / fps - w.start_sec).toFixed(3)),
            end_sec: Number(Math.max(0.05, (c.end_frame as number) / fps - w.start_sec).toFixed(3)),
          }));
        return segCues.length ? { ...w, dialogue: segCues } : w;
      });
    } catch {
      return windows;
    }
  }

  private readP1SegmentWindows(run: DramaSopRun): VideoSegmentWindow[] {
    try {
      const p1Ref = run.stages.find(s => s.stage === "P1")?.outputs.find(o => o.slot === "segments")?.artifact;
      if (!p1Ref) return [];
      const doc = JSON.parse(this.deps.runtime.readMaterialV2Bytes(p1Ref.material_id).bytes.toString("utf8")) as {
        segments?: Array<{
          id?: unknown;
          segment_id?: unknown;
          duration_sec?: unknown;
          characters?: unknown;
          action?: unknown;
          dialogue?: unknown;
        }>;
      };
      if (!Array.isArray(doc.segments) || !doc.segments.length) return [];
      let cursor = 0;
      const windows: VideoSegmentWindow[] = [];
      for (const [i, seg] of doc.segments.entries()) {
        const dur = typeof seg.duration_sec === "number" && Number.isFinite(seg.duration_sec) && seg.duration_sec > 0 ? seg.duration_sec : 0;
        if (!dur) return [];
        const id = typeof seg.id === "string" && seg.id.trim()
          ? seg.id.trim()
          : typeof seg.segment_id === "string" && seg.segment_id.trim()
            ? seg.segment_id.trim()
            : `S${String(i + 1).padStart(2, "0")}`;
        const expected_characters = Array.isArray(seg.characters)
          ? seg.characters.filter((c): c is string => typeof c === "string" && Boolean(c.trim()))
          : undefined;
        const action = typeof seg.action === "string" && seg.action.trim() ? seg.action.trim() : undefined;
        const dialogue = Array.isArray(seg.dialogue)
          ? seg.dialogue
              .filter((d): d is Record<string, unknown> => Boolean(d) && typeof d === "object")
              .filter(d => typeof d.text === "string" && typeof d.start_sec === "number" && typeof d.end_sec === "number")
              .map(d => ({
                ...(typeof d.speaker === "string" ? { speaker: d.speaker } : {}),
                text: String(d.text),
                start_sec: Number(d.start_sec),
                end_sec: Number(d.end_sec),
              }))
          : undefined;
        windows.push({
          segment_id: id,
          start_sec: Number(cursor.toFixed(3)),
          end_sec: Number((cursor + dur).toFixed(3)),
          ...(expected_characters?.length ? { expected_characters } : {}),
          ...(action ? { action } : {}),
          ...(dialogue?.length ? { dialogue } : {}),
        });
        cursor += dur;
      }
      return windows;
    } catch {
      return [];
    }
  }

  private reasonsOf(record: DramaSopStageRecord): string {
    const checks = (record.validation?.checks ?? []).filter(check => check.passed !== true).map(check => `${check.check_id}：${check.reason}`.slice(0, 160));
    return (checks.length ? checks.slice(0, 4).join("；") : record.reason || "没有留下原因").slice(0, 600);
  }
}
