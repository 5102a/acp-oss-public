import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { DramaSopRun, DramaSopStage } from "@acp/contract";
import { sopStageWorkflowResources } from "@acp/adapter-comfyui";
import { CAPABILITY_SITES, findCapabilityBinding, sopStageInlineBindingId } from "../../../execution/capability-inline-graphs.ts";
import { isSopStageTemplate, type SopInlineEntry, type SopStageNodeInput } from "../../../sop/sop-stage-inline.ts";
import { InlineCapabilityService } from "../../../workflows/inline-capability-service.ts";
import { WorkflowService, type WorkflowDetail } from "../../../workflows/workflow-service.ts";
import type { AutopilotJobRow, AutopilotProductionRow, ExecutorContext, JobObservation } from "../types.ts";
import type { DramaA1Services } from "./a1-jobs.ts";
import { acceptedBytes, type DramaKindContext } from "./facts.ts";
import { DRAMA_JOB } from "./model.ts";
import { errorCode, errorText, failed, needsOperator, passed, passedWithIssues, transport } from "./observations.ts";
import { P1_SHAPE_JOB, type P1ShapeResult } from "./p1-shape.ts";
import { S1_STAGE, buildS1CloudPlan, pickS1Site, s1RouteStates, type S1PlanResult, type S1Source } from "./plans/s1.ts";

/**
 * The runtime jobs of the storyboard step other than the SOP stage jobs (S1 and F1 run in stage-executor.ts), phase 3 line A:
 *  - `storyboard.s1_plan`: the frozen cloud plan of one S1 attempt (the shape of a1-jobs.ts). It registers the three-reference template in the project's library (once, re-entrant), reads where its
 *    graph stands on the two RunningHub sites (read only) and builds the plan with `buildS1CloudPlan`, which checks the accepted P1, A1 and template against each other first. A site is used only
 *    when the Runtime reports the graph qualified there; with none the job stops the production with the command to continue (the qualification run is a paid run the user must authorize).
 *  - `breakdown.p1_shape`: a P1 the two-hander check refused is sent back to P1 (the SOP's own rollback), which makes it one failed P1 attempt (p1-shape.ts).
 */
export type DramaStoryboardDeps = Pick<DramaKindContext, "runtime" | "dramaSop" | "dataDir">;

const TEMPLATE_NAME = "漫剧 S1 三参考故事板（Qwen Image 2.1）";
const KEYS: ReadonlySet<string> = new Set([DRAMA_JOB.s1Plan, P1_SHAPE_JOB]);
const hash16 = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 16);
const codeOf = (error: unknown): string => {
  const own = errorCode(error);
  return own !== "DRAMA_STEP_FAILED" ? own : /^([A-Z][A-Z0-9_]{3,60}):/.exec(error instanceof Error ? error.message : "")?.[1] ?? "S1_PLAN_FAILED";
};
type Intent = { project_id?: unknown; run_id?: unknown };

export class DramaStoryboardJobs {
  private built: DramaA1Services | null;
  /** `services` replaces the Runtime's own workflow library and capability service (the same pair the A1 plan job takes; tests give fakes that never reach a site). */
  constructor(private readonly deps: DramaStoryboardDeps, services?: DramaA1Services) { this.built = services ?? null; }
  static handles(jobKey: string): boolean { return KEYS.has(jobKey); }

  private services(): DramaA1Services {
    if (!this.built) this.built = { workflows: new WorkflowService(this.deps.runtime.getStore()), capabilities: new InlineCapabilityService(this.deps.runtime) };
    return this.built;
  }

  async run(job: AutopilotJobRow, production: AutopilotProductionRow, context: ExecutorContext): Promise<JobObservation> {
    try { return job.job_key === P1_SHAPE_JOB ? await this.rejectP1(job, context) : await this.plan(job, production, context); }
    catch (error) {
      if (errorCode(error) === "GRAPH_CONFLICT") return transport("SOP_REVISION_MOVED", `SOP 运行在这一步期间被改动：${errorText(error)}`, context.now_ms, 5_000);
      return failed(codeOf(error), errorText(error), "按提示修正后，规划器会再试；仍不行就在页面选「再来一轮」或「结束」。");
    }
  }

  private runOf(payload: Intent): DramaSopRun {
    if (typeof payload.project_id !== "string" || typeof payload.run_id !== "string" || !this.deps.dramaSop) throw Object.assign(new Error("作业缺少项目、运行 id 或 SOP 服务"), { code: "DRAMA_STORYBOARD_INTENT_INVALID" });
    return this.deps.dramaSop.get(payload.project_id, payload.run_id);
  }

  /** An accepted output of the run with its reference, the bytes checked against it; null when the stage has none. */
  private source(run: DramaSopRun, stage: DramaSopStage, slot: string): S1Source | null {
    const ref = run.stages.find(s => s.stage === stage && s.status === "accepted")?.outputs.find(o => o.slot === slot)?.artifact, bytes = acceptedBytes(this.deps, run, stage, slot);
    return ref && bytes ? { bytes, ref } : null;
  }

  /** The entries of the three-reference graph on both sites. A site that cannot be read is an answer too (`blocked`); a failure to ask is not. */
  private async entries(): Promise<SopInlineEntry[]> {
    const list: SopInlineEntry[] = [];
    for (const site of CAPABILITY_SITES) {
      const def = findCapabilityBinding({ kind: "sop_stage", binding_id: sopStageInlineBindingId(S1_STAGE, site) });
      if (!def) throw new Error(`S1_BINDING_UNKNOWN: ${S1_STAGE} 在 ${site} 站没有登记的内联绑定`);
      const entry = await this.services().capabilities.status(def);
      list.push({ binding_id: entry.binding_id, site: entry.site as SopInlineEntry["site"], state: entry.state, ready: entry.ready, reason: entry.reason, carrier_workflow_id: entry.carrier_workflow_id,
        expected_provider_prompt_sha256: entry.expected_provider_prompt_sha256, canonical_graph_sha256: entry.canonical_graph_sha256, compile_plan_sha256: entry.compile_plan_sha256,
        qualification: entry.qualification ? { external_task_id: entry.qualification.external_task_id } : null });
    }
    return list;
  }

  /** The project's library registration of the template: the one already there, or a new one from the repo resources (re-entrant; never a second one). */
  private template(projectId: string): WorkflowDetail {
    const { workflows } = this.services();
    for (const item of workflows.listWorkflows(projectId).workflows) {
      const detail = workflows.getWorkflow(projectId, item.workflow_id);
      if (isSopStageTemplate(S1_STAGE, detail)) return detail;
    }
    const resources = sopStageWorkflowResources(S1_STAGE);
    const created = workflows.createWorkflow(projectId, { name: TEMPLATE_NAME, doc: resources.doc, io_schema: resources.io_schema as never });
    return workflows.getWorkflow(projectId, created.workflow_id, created.revision);
  }

  private async plan(job: AutopilotJobRow, production: AutopilotProductionRow, context: ExecutorContext): Promise<JobObservation> {
    const payload = job.intent as Intent & { seed_base?: string };
    const run = this.runOf(payload), projectId = String(payload.project_id);
    const baseline = this.source(run, "B0", "baseline"), planning = this.source(run, "P1", "segments"), assets = this.source(run, "A1", "assets");
    if (!baseline || !planning || !assets || !payload.seed_base) return failed("S1_PARENT_MISSING", "读不到已通过的基线、文字分镜或角色与场景，没法建故事板计划", "平台缺陷：这些应当已经通过。", undefined, false);
    let entries: SopInlineEntry[];
    // Not being able to ask a site is not an answer about its graph: nothing was reached, so the job is tried again later and is not an attempt.
    try { entries = await this.entries(); }
    catch (error) { return transport("S1_ROUTE_UNREADABLE", `读不到 RunningHub 站点上三参考故事板图的状态：${errorText(error)}`, context.now_ms, 5 * 60_000); }
    const picked = pickS1Site(entries);
    if (!picked) return needsOperator("S1_ROUTE_NOT_QUALIFIED", `故事板要用的云端图（三参考首帧）还没有通过资格验证运行：${s1RouteStates(entries)}。资格验证是一次付费运行，要用户同意后做，见 acp workflows inline-capabilities --kind sop_stage`, production.production_id);
    // The SOP budget ledger reads its policy from the `sop` folder of the data directory (as for A1): the first paid task must not fail on a folder that is not there yet.
    mkdirSync(join(this.deps.dataDir, "sop"), { recursive: true });
    const workflow = this.template(projectId) as unknown as SopStageNodeInput["workflow"];
    const built = buildS1CloudPlan({ projectId, baseline, planning, assets, route: { site: picked.site, entry: picked.entry, workflow }, seedBase: payload.seed_base });
    const result: S1PlanResult = { plan: built.plan, tasks: built.tasks, seed_base: payload.seed_base, site: picked.site };
    return passed(result);
  }

  /** Sends the run back to P1 for the P1 attempt the shape check refused; a row that runs again after its rollback went through finds P1 no longer on that attempt and only reports. */
  private async rejectP1(job: AutopilotJobRow, context: ExecutorContext): Promise<JobObservation> {
    const payload = job.intent as Intent & { p1_attempt?: number; p1_job_id?: string | null; problems?: string[] };
    const run = this.runOf(payload), sop = this.deps.dramaSop!, problems = payload.problems ?? [], attempt = Number(payload.p1_attempt);
    const result = (revised: boolean): P1ShapeResult => ({ p1_attempt: attempt, p1_job_id: payload.p1_job_id ?? null, problems, revised });
    const p1 = () => run.stages.find(s => s.stage === "P1")!, a1 = run.stages.find(s => s.stage === "A1");
    const reason = `文字分镜不符合双人戏形状：${problems.join("；")}`;
    if (p1().status === "accepted" && p1().attempt === attempt) {
      if (a1?.started || a1?.status === "accepted") return failed("P1_SHAPE_TOO_LATE", "角色与场景已经开始，不能再退回文字分镜", "不用处理：规划器不再退回。", result(false), false);
      context.heartbeat();
      await sop.revise(run.project_id, run.run_id, { expected_revision: run.revision, idempotency_key: `ap-p1-shape:${hash16(job.idempotency_key)}:${run.revision}`, target_stage: "P1", reason: reason.slice(0, 4000) });
    }
    const after = sop.get(run.project_id, run.run_id).stages.find(s => s.stage === "P1")!;
    if (after.status === "accepted" && after.attempt === attempt) return failed("P1_SHAPE_REVISE_FAILED", "文字分镜没能退回重写", "不用处理：规划器会再试。", result(false));
    // The normal end of the job: the row passed (the step's CI row must not stay red once the rewrite passes); the problems stay on it, and the P1 step counts the rewrite as a failed P1 attempt.
    return passedWithIssues(result(true), "P1_SHAPE_REJECTED", `${reason}。已退回重写，这算一次分镜尝试`, problems);
  }
}
