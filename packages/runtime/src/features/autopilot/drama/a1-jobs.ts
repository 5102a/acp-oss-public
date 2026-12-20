import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DramaAssetDraft, SopSegmentsDocument, type DramaSopRun } from "@acp/contract";
import { sopStageWorkflowResources, type SopStageId } from "@acp/adapter-comfyui";
import { CAPABILITY_SITES, findCapabilityBinding, sopStageInlineBindingId } from "../../../execution/capability-inline-graphs.ts";
import { isSopStageTemplate, type SopInlineEntry, type SopStageNodeInput } from "../../../sop/sop-stage-inline.ts";
import { InlineCapabilityService } from "../../../workflows/inline-capability-service.ts";
import { WorkflowService, type WorkflowDetail } from "../../../workflows/workflow-service.ts";
import type { AutopilotJobRow, AutopilotProductionRow, ExecutorContext, JobObservation } from "../types.ts";
import { checkAssetReply } from "./asset-writer.ts";
import { acceptedBytes, type DramaKindContext } from "./facts.ts";
import { errorCode, errorText, failed, needsOperator, passed, passedWithIssues, transport } from "./observations.ts";
import { DRAMA_JOB, isPassed, type A1PlanResult, type AssetCheckResult } from "./model.ts";
import { A1_IMAGE_FALLBACK_STAGE, A1_IMAGE_STAGE, A1_VOICE_STAGE, a1RouteStates, buildA1CloudPlan, pickA1Site, type A1ImageStage, type A1Route } from "./plans/a1.ts";
import type { A1Scope } from "./plans/a1-scope.ts";

/**
 * The two runtime jobs that prepare the A1 stage (plan section 9.3 step 4): the check of the asset writer's reply (`cast.assets_check`) and the plan job (`cast.a1_plan`) that turns the checked
 * descriptions and the accepted Bible and P1 into the frozen cloud plan of one A1 attempt. The plan job registers the two stage templates in the project's library (the same way an agent
 * would with `acp workflows create`, once and re-entrant), reads where the two stage graphs stand on the RunningHub sites (read only) and builds the plan with `buildA1CloudPlan`. A site is
 * only used when the Runtime reports the graph qualified there (one real successful run, `docs/portable-workflows-inline-capabilities.md`); when no site is, the job stops the production with
 * the reason, because only an operator can fix that (the qualification run is a paid run the user must authorize), and `acp autopilot drive` plans it again after the fix.
 */
export interface DramaA1Services {
  workflows: Pick<WorkflowService, "listWorkflows" | "getWorkflow" | "createWorkflow">;
  capabilities: Pick<InlineCapabilityService, "status">;
}
export type DramaA1Deps = Pick<DramaKindContext, "runtime" | "dramaSop" | "autopilotStore" | "dataDir">;

const TEMPLATE_NAMES: Record<A1ImageStage | typeof A1_VOICE_STAGE, string> = {
  "sop-a1-krea2-t2i": "漫剧 A1 资产文生图（Krea 2 Turbo）",
  "sop-a1-t2i": "漫剧 A1 资产文生图（Qwen Image 2.1）",
  "sop-a1-voice": "漫剧 A1 音色样本",
};
const codeOf = (error: unknown): string => {
  const own = errorCode(error);
  return own !== "DRAMA_STEP_FAILED" ? own : /^([A-Z][A-Z0-9_]{3,60}):/.exec(error instanceof Error ? error.message : "")?.[1] ?? "A1_PLAN_FAILED";
};

export class DramaA1Jobs {
  private built: DramaA1Services | null;
  constructor(private readonly deps: DramaA1Deps, services?: DramaA1Services) { this.built = services ?? null; }

  static handles(jobKey: string): boolean { return jobKey === DRAMA_JOB.assetsCheck || jobKey === DRAMA_JOB.a1Plan; }

  /** The Runtime's own services, built on first use: the library of the store and the capability service with the default RunningHub clients (the same ones the node executor submits with). */
  private services(): DramaA1Services {
    if (!this.built) this.built = { workflows: new WorkflowService(this.deps.runtime.getStore()), capabilities: new InlineCapabilityService(this.deps.runtime) };
    return this.built;
  }

  async run(job: AutopilotJobRow, production: AutopilotProductionRow, context: ExecutorContext): Promise<JobObservation> {
    try { return job.job_key === DRAMA_JOB.assetsCheck ? this.assetsCheck(job, production) : await this.plan(job, production, context); }
    catch (error) { return failed(codeOf(error), errorText(error), "按提示修正后，规划器会再试；仍不行就在页面选「再来一轮」或「结束」。"); }
  }

  private runOf(payload: { project_id?: unknown; run_id?: unknown }): DramaSopRun {
    if (typeof payload.project_id !== "string" || typeof payload.run_id !== "string" || !this.deps.dramaSop) throw Object.assign(new Error("作业缺少项目、运行 id 或 SOP 服务"), { code: "DRAMA_A1_INTENT_INVALID" });
    return this.deps.dramaSop.get(payload.project_id, payload.run_id);
  }

  /** The reply of one asset writer attempt, checked against what P1 uses and the producer's identity check. */
  private assetsCheck(job: AutopilotJobRow, production: AutopilotProductionRow): JobObservation {
    const payload = job.intent as { project_id?: string; run_id?: string; asset_attempt?: number; scope?: A1Scope; display_names?: string[] };
    const run = this.runOf(payload), attempt = Number(payload.asset_attempt), baseline = acceptedBytes(this.deps, run, "B0", "baseline");
    if (!baseline || !payload.scope) return failed("A1_PARENT_MISSING", "读不到定稿的基线，没法检查角色与场景描述", "平台缺陷：B0 应当已经通过。", undefined, false);
    const writer = this.deps.autopilotStore.jobs(production.production_id).find(j => j.job_key === DRAMA_JOB.assets && j.round === job.round && j.attempt === attempt && isPassed(j));
    const check = checkAssetReply((writer?.result as { reply_text?: unknown } | null)?.reply_text, { scope: payload.scope, baselineBytes: baseline, displayNames: payload.display_names ?? [] });
    const result: AssetCheckResult = { asset_attempt: attempt, usable: check.usable, issues: check.issues, errors: check.errors, draft: check.draft };
    if (!check.usable) return failed("ASSET_DRAFT_REJECTED", check.errors.join("；") || "角色与场景描述不可用", "不用处理：规划器会让写作模型按这些问题重写。", result);
    return check.issues.length ? passedWithIssues(result, "ASSET_DRAFT_ISSUES", `角色与场景描述可用，但有 ${check.issues.length} 处小问题`, check.issues) : passed(result);
  }

  /** The entries of one stage graph on both sites, in the shape the plan builder uses. A site that cannot be read is an answer too (`blocked`), but a failure to ask is not. */
  private async entries(stage: SopStageId): Promise<SopInlineEntry[]> {
    const list: SopInlineEntry[] = [];
    for (const site of CAPABILITY_SITES) {
      const def = findCapabilityBinding({ kind: "sop_stage", binding_id: sopStageInlineBindingId(stage, site) });
      if (!def) throw new Error(`A1_BINDING_UNKNOWN: ${stage} 在 ${site} 站没有登记的内联绑定`);
      const entry = await this.services().capabilities.status(def);
      list.push({ binding_id: entry.binding_id, site: entry.site as SopInlineEntry["site"], state: entry.state, ready: entry.ready, reason: entry.reason, carrier_workflow_id: entry.carrier_workflow_id,
        expected_provider_prompt_sha256: entry.expected_provider_prompt_sha256, canonical_graph_sha256: entry.canonical_graph_sha256, compile_plan_sha256: entry.compile_plan_sha256,
        qualification: entry.qualification ? { external_task_id: entry.qualification.external_task_id } : null });
    }
    return list;
  }

  /** The project's library registration of a stage template: the one that is already there, or a new one made from the repo resources (re-entrant; never a second one). */
  private template(projectId: string, stage: A1ImageStage | typeof A1_VOICE_STAGE): WorkflowDetail {
    const { workflows } = this.services();
    for (const item of workflows.listWorkflows(projectId).workflows) {
      const detail = workflows.getWorkflow(projectId, item.workflow_id);
      if (isSopStageTemplate(stage, detail)) return detail;
    }
    const resources = sopStageWorkflowResources(stage);
    const created = workflows.createWorkflow(projectId, { name: TEMPLATE_NAMES[stage], doc: resources.doc, io_schema: resources.io_schema as never });
    return workflows.getWorkflow(projectId, created.workflow_id, created.revision);
  }

  private async plan(job: AutopilotJobRow, production: AutopilotProductionRow, context: ExecutorContext): Promise<JobObservation> {
    const payload = job.intent as { project_id?: string; run_id?: string; assets?: unknown; seed_base?: string };
    const run = this.runOf(payload), assets = DramaAssetDraft.safeParse(payload.assets);
    const baseline = acceptedBytes(this.deps, run, "B0", "baseline"), segments = acceptedBytes(this.deps, run, "P1", "segments");
    if (!baseline || !segments || !assets.success || !payload.seed_base) return failed("A1_PARENT_MISSING", "读不到定稿的基线、分镜或角色与场景描述，没法建 A1 计划", "平台缺陷：这些应当已经通过。", undefined, false);
    let image: SopInlineEntry[], voice: SopInlineEntry[];
    let imageStage: A1ImageStage = A1_IMAGE_STAGE;
    // Not being able to ask a site is not an answer about its graphs: the job did not reach anything, so it is tried again later and is not an attempt.
    try { image = await this.entries(A1_IMAGE_STAGE); voice = await this.entries(A1_VOICE_STAGE); }
    catch (error) { return transport("A1_ROUTE_UNREADABLE", `读不到 RunningHub 站点上这两张图的状态：${errorText(error)}`, context.now_ms, 5 * 60_000); }
    let pickedImage = pickA1Site(image);
    if (!pickedImage) {
      try {
        const fallback = await this.entries(A1_IMAGE_FALLBACK_STAGE);
        const pickedFallback = pickA1Site(fallback);
        if (pickedFallback) {
          pickedImage = pickedFallback;
          imageStage = A1_IMAGE_FALLBACK_STAGE;
        }
      } catch {
        // Fallback lookup failure keeps the original primary-stage diagnostic.
      }
    }
    const pickedVoice = pickA1Site(voice);
    if (!pickedImage || !pickedVoice) {
      const missing = [!pickedImage ? `Krea 2 文生图（${a1RouteStates(image)}）` : "", !pickedVoice ? `音色样本（${a1RouteStates(voice)}）` : ""].filter(Boolean).join("、");
      return needsOperator("A1_ROUTE_NOT_QUALIFIED", `角色与场景要用的云端图还没有通过资格验证运行：${missing}。资格验证是一次付费运行，要用户同意后做，见 acp workflows inline-capabilities --kind sop_stage`, production.production_id);
    }
    // The SOP budget ledger reads its policy from the `sop` folder of the data directory; a Runtime that never ran a SOP cloud stage may not have it yet, and the first paid task must not fail on that.
    mkdirSync(join(this.deps.dataDir, "sop"), { recursive: true });
    const route = (stage: A1ImageStage | typeof A1_VOICE_STAGE, picked: NonNullable<typeof pickedImage>): A1Route =>
      ({ site: picked.site, entry: picked.entry, workflow: this.template(String(payload.project_id), stage) as unknown as SopStageNodeInput["workflow"], stage });
    const built = buildA1CloudPlan({ baselineBytes: baseline, planning: SopSegmentsDocument.parse(JSON.parse(segments.toString("utf8"))), assets: assets.data,
      image: route(imageStage, pickedImage), voice: route(A1_VOICE_STAGE, pickedVoice), seedBase: payload.seed_base });
    const result: A1PlanResult = { plan: built.plan, tasks: built.tasks, seed_base: payload.seed_base, image_site: pickedImage.site, voice_site: pickedVoice.site };
    return passed(result);
  }
}
