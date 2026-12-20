import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { SopSegmentsDocument, type DramaSopArtifactRef, type DramaSopRun, type SopCloudPlan } from "@acp/contract";
import { sopStageManifest, sopStageWorkflowResources } from "@acp/adapter-comfyui";
import { CAPABILITY_SITES, findCapabilityBinding, sopStageInlineBindingId, type CapabilitySite } from "../../../execution/capability-inline-graphs.ts";
import { isSopStageTemplate, type SopInlineEntry, type SopStageNodeInput } from "../../../sop/sop-stage-inline.ts";
import { InlineCapabilityService } from "../../../workflows/inline-capability-service.ts";
import { WorkflowService, type WorkflowDetail } from "../../../workflows/workflow-service.ts";
import type { AutopilotJobRow, AutopilotProductionRow, ExecutorContext, JobObservation } from "../types.ts";
import { acceptedBytes, type DramaKindContext } from "./facts.ts";
import { DRAMA_JOB, type ArtifactRef } from "./model.ts";
import { errorCode, errorText, failed, needsOperator, passed, transport } from "./observations.ts";
import { buildV1CloudPlan, pickV1Site, v1RouteStates, v1SegmentShapes, v1UnsupportedText, V1_TEMPLATES, type V1Route, type V1TaskReport, type V1Template } from "./plans/v1.ts";
import { verifyV1ExecutionVideoOutputs } from "../../../sop/v1-retained-videos.ts";

/**
 * The runtime jobs of the shots step other than the SOP stage jobs (R1 and V1 run in stage-executor.ts): the V1 plan job (`shots.v1_plan`), the shape of a1-jobs.ts. Phase 3 line B.
 *
 * The plan job reads what the run accepted (P1, F1 and R1), picks the V1 graph of every segment by its shape, registers the graphs' stage templates in the project's library (once,
 * re-entrant), reads where those graphs stand on the two RunningHub sites (read only) and freezes the cloud plan of one V1 attempt. A site is used only when every graph the plan needs is
 * qualified there (one real successful run, `docs/portable-workflows-inline-capabilities.md`); international first. When no site is, or a segment has no graph at all, the job stops the
 * production with the reason and the command to continue: only an operator can fix either (a qualification run is a paid run the user must authorize; a missing graph is platform work).
 */
export interface DramaShotsServices {
  workflows: Pick<WorkflowService, "listWorkflows" | "getWorkflow" | "createWorkflow">;
  capabilities: Pick<InlineCapabilityService, "status">;
}
export type DramaShotsDeps = Pick<DramaKindContext, "runtime" | "dramaSop" | "dataDir"> & Partial<Pick<DramaKindContext, "autopilotStore">>;

/** What `shots.v1_plan` leaves behind: the frozen plan of one V1 attempt, the site, the seeds, and the R1 render contract it was built from. `shots.v1` carries the plan in its own intent. */
export interface V1PlanResult { plan: SopCloudPlan; tasks: V1TaskReport[]; seed_base: string; site: CapabilitySite; render_contract: ArtifactRef }

const KEYS: ReadonlySet<string> = new Set([DRAMA_JOB.v1Plan]);
const codeOf = (error: unknown): string => {
  const own = errorCode(error);
  return own !== "DRAMA_STEP_FAILED" ? own : /^([A-Z][A-Z0-9_]{3,60})(?::|$)/.exec(error instanceof Error ? error.message : "")?.[1] ?? "V1_PLAN_FAILED";
};

export class DramaShotsJobs {
  private built: DramaShotsServices | null;
  constructor(private readonly deps: DramaShotsDeps, services?: DramaShotsServices) { this.built = services ?? null; }
  static handles(jobKey: string): boolean { return KEYS.has(jobKey); }

  /** The Runtime's own services, built on first use: the library of the store and the capability service with the default RunningHub clients (the ones the node executor submits with). */
  private services(): DramaShotsServices {
    if (!this.built) this.built = { workflows: new WorkflowService(this.deps.runtime.getStore()), capabilities: new InlineCapabilityService(this.deps.runtime) };
    return this.built;
  }

  async run(job: AutopilotJobRow, production: AutopilotProductionRow, context: ExecutorContext): Promise<JobObservation> {
    try { return await this.plan(job, production, context); }
    catch (error) { return failed(codeOf(error), errorText(error), "按提示修正后，规划器会再试；仍不行就在页面选「再来一轮」或「结束」。"); }
  }

  private runOf(payload: { project_id?: unknown; run_id?: unknown }): DramaSopRun {
    if (typeof payload.project_id !== "string" || typeof payload.run_id !== "string" || !this.deps.dramaSop) throw Object.assign(new Error("作业缺少项目、运行 id 或 SOP 服务"), { code: "DRAMA_V1_INTENT_INVALID" });
    return this.deps.dramaSop.get(payload.project_id, payload.run_id);
  }

  /** The entries of one stage graph on both sites, in the shape the plan builder uses. A site that cannot be read is an answer too (`blocked`), but a failure to ask is not. */
  private async entries(stage: V1Template): Promise<SopInlineEntry[]> {
    const list: SopInlineEntry[] = [];
    for (const site of CAPABILITY_SITES) {
      const def = findCapabilityBinding({ kind: "sop_stage", binding_id: sopStageInlineBindingId(stage, site) });
      if (!def) throw new Error(`V1_BINDING_UNKNOWN: ${stage} 在 ${site} 站没有登记的内联绑定`);
      const entry = await this.services().capabilities.status(def);
      list.push({ binding_id: entry.binding_id, site: entry.site as SopInlineEntry["site"], state: entry.state, ready: entry.ready, reason: entry.reason, carrier_workflow_id: entry.carrier_workflow_id,
        expected_provider_prompt_sha256: entry.expected_provider_prompt_sha256, canonical_graph_sha256: entry.canonical_graph_sha256, compile_plan_sha256: entry.compile_plan_sha256,
        qualification: entry.qualification ? { external_task_id: entry.qualification.external_task_id } : null });
    }
    return list;
  }

  /** The project's library registration of a stage template: the one already there, or a new one made from the repo resources (re-entrant; never a second one). */
  private template(projectId: string, stage: V1Template): WorkflowDetail {
    const { workflows } = this.services();
    for (const item of workflows.listWorkflows(projectId).workflows) {
      const detail = workflows.getWorkflow(projectId, item.workflow_id);
      if (isSopStageTemplate(stage, detail)) return detail;
    }
    const resources = sopStageWorkflowResources(stage);
    const created = workflows.createWorkflow(projectId, { name: sopStageManifest(stage).title, doc: resources.doc, io_schema: resources.io_schema as never });
    return workflows.getWorkflow(projectId, created.workflow_id, created.revision);
  }

  /** One R1 media reference is a material of this project with these bytes and a media type of this kind (read only). */
  private verifier(projectId: string): (ref: DramaSopArtifactRef, kind: "image" | "audio") => void {
    return (ref, kind) => {
      const descriptor = this.deps.runtime.getMaterialV2(ref.material_id);
      if (descriptor.project_id !== projectId || descriptor.sha256 !== ref.sha256 || !descriptor.mime_type.startsWith(`${kind}/`)) throw new Error(`V1_PLAN_REFERENCE_NOT_ACTUAL_MEDIA: ${ref.material_id}`);
    };
  }

  private async plan(job: AutopilotJobRow, production: AutopilotProductionRow, context: ExecutorContext): Promise<JobObservation> {
    const payload = job.intent as { project_id?: string; run_id?: string; seed_base?: string };
    const run = this.runOf(payload), segments = acceptedBytes(this.deps, run, "P1", "segments"), render = acceptedBytes(this.deps, run, "R1", "render_contract");
    const renderRef = run.stages.find(s => s.stage === "R1")?.outputs.find(o => o.slot === "render_contract")?.artifact;
    if (run.current_stage !== "V1" || !segments || !render || !renderRef || !payload.seed_base)
      return failed("V1_PARENT_MISSING", "读不到已通过的分镜和渲染合同，或运行不在 V1，没法建镜头视频计划", "平台缺陷：R1 应当已经通过，运行应当在 V1。", undefined, false);
    const planning = SopSegmentsDocument.parse(JSON.parse(segments.toString("utf8"))), shapes = v1SegmentShapes(planning);
    const unsupported = v1UnsupportedText(shapes);
    if (unsupported) return needsOperator("V1_SEGMENT_SHAPE_UNSUPPORTED", `${unsupported}。要先补一张视频模板或改分镜`, production.production_id);
    const needed = V1_TEMPLATES.filter(t => shapes.some(s => s.template === t));
    const entries: Partial<Record<V1Template, SopInlineEntry[]>> = {};
    // Not being able to ask a site is not an answer about its graphs: the job did not reach anything, so it is tried again later and is not an attempt.
    try { for (const template of needed) entries[template] = await this.entries(template); }
    catch (error) { return transport("V1_ROUTE_UNREADABLE", `读不到 RunningHub 站点上视频模板的状态：${errorText(error)}`, context.now_ms, 5 * 60_000); }
    const picked = pickV1Site(needed, entries);
    if (!picked)
      return needsOperator("V1_ROUTE_NOT_QUALIFIED", `镜头视频要用的云端模板还没有在同一个站点都通过资格验证运行：${v1RouteStates(needed, entries)}。资格验证是一次付费运行，要用户同意后做，见 acp workflows inline-capabilities --kind sop_stage`, production.production_id);
    // The SOP budget ledger reads its policy from the `sop` folder of the data directory; a Runtime that never ran a SOP cloud stage may not have it yet.
    mkdirSync(join(this.deps.dataDir, "sop"), { recursive: true });
    const routes: Partial<Record<V1Template, V1Route>> = {};
    for (const template of needed) routes[template] = { site: picked.site, entry: picked.entries[template]!, workflow: this.template(run.project_id, template) as unknown as SopStageNodeInput["workflow"] };
    let retainedVideos: SopCloudPlan["retained_videos"] | undefined;
    if (this.deps.autopilotStore) {
      const priorV1 = [...this.deps.autopilotStore.jobs(production.production_id)]
        .reverse()
        .find(row => row.round === production.round && row.job_key === DRAMA_JOB.v1 && row.state === "failed");
      const retention = (priorV1?.result as { v1_retention?: { source_execution_id?: string; passed_segment_ids?: string[] } } | null)?.v1_retention;
      const oldPlan = (priorV1?.intent as { plan?: SopCloudPlan } | null)?.plan;
      if (retention?.source_execution_id && Array.isArray(retention.passed_segment_ids) && retention.passed_segment_ids.length > 0 && oldPlan) {
        try {
          const allBindings = verifyV1ExecutionVideoOutputs({
            db: this.deps.runtime.getStore().db,
            cas: this.deps.runtime,
            run,
            plan: oldPlan,
            source_execution_id: retention.source_execution_id,
          });
          const passedSet = new Set(retention.passed_segment_ids);
          const video_bindings = allBindings.filter(b => passedSet.has(b.segment_id));
          if (video_bindings.length > 0 && video_bindings.length < planning.segments.length) {
            retainedVideos = { source_execution_id: retention.source_execution_id, video_bindings };
          }
        } catch {
          /* Fall back cleanly to regenerating all segments if prior execution cannot be retained */
        }
      }
    }
    const built = buildV1CloudPlan({
      run,
      planning,
      render: JSON.parse(render.toString("utf8")),
      routes,
      seedBase: payload.seed_base,
      ...(retainedVideos ? { retained_videos: retainedVideos } : {}),
      verifyMaterial: this.verifier(run.project_id),
    });
    const result: V1PlanResult = { plan: built.plan, tasks: built.tasks, seed_base: payload.seed_base, site: picked.site, render_contract: { material_id: renderRef.material_id, revision: renderRef.revision, sha256: renderRef.sha256 } };
    return passed(result);
  }
}
