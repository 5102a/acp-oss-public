import { DramaSopBaseline, DramaSopPlan, DramaSopPrepareRequest, ProductionBible, StructuredProductionBible, PlatformError, DRAMA_SOP_STAGES, DRAMA_SOP_REQUIRED_SLOTS,
  type DramaSopStage, type DramaSopPrepareResult, type MaterialDescriptor, type Project, type ProjectBaseline, type RegisterMaterialInput } from "@acp/contract";
import { snapshotHash } from "../execution/json-snapshot.ts";
import type { SopRuntimeArtifactReader } from "./source-reader.ts";
import { lockableSnapshotGap, type LockableSnapshotStore } from "../graph-service.ts";

export interface SopPreparationRuntime {
  getProject(id: string): Project;
  getCurrentBaseline(projectId: string): ProjectBaseline;
  registerMaterial(input: RegisterMaterialInput): MaterialDescriptor;
}

/** The part of a graph that decides the slots; a graph without nodes (a bare revision) has none. */
interface PrepareGraph { revision: number; nodes?: ReadonlyArray<{ kind?: string; params?: Record<string, unknown> }> }

/**
 * The output slots every stage must deliver, derived from the frozen graph. Stages F1 and V1 deliver one set of slots per segment (the first segment owns the plain slots, the others
 * carry their id, e.g. `video:S02`), and the segment ids are frozen in the P1 node's params (`segment_ids`, written by the autopilot's generic graph or a custom graph). The slots must be known when the plan is made: the execution bridge refuses a profile whose outputs differ from the plan (SOP_EXECUTION_PROFILE_PLAN_MISMATCH) and the cloud
 * producer makes `video:<id>` for every later segment. A graph without segment ids keeps the fixed slots of every stage.
 */
export function slotsForGraph(graph: PrepareGraph): Record<DramaSopStage, string[]> {
  const slots = Object.fromEntries(DRAMA_SOP_STAGES.map(stage => [stage, [...DRAMA_SOP_REQUIRED_SLOTS[stage]]])) as Record<DramaSopStage, string[]>;
  const producers = (graph.nodes ?? []).filter(node => node.kind === "tool" && node.params?.type_id === "tool.sop.stage_producer");
  const ids = producers.find(node => node.params?.stage === "P1")?.params?.segment_ids;
  if (!Array.isArray(ids)) return slots;
  const fail = (message: string): never => { throw new PlatformError("VALIDATION_FAILED", message, "冻结图里P1/F1/V1/E1的segment_ids必须一致、非空、互不相同。", 422); };
  if (!ids.length || ids.length > 100 || ids.some(id => typeof id !== "string" || !id.trim()) || new Set(ids).size !== ids.length) fail("P1节点的segment_ids无效");
  const frames = producers.find(node => node.params?.stage === "P1")?.params?.segment_frames;
  if (frames !== undefined && (!Array.isArray(frames) || frames.length !== ids.length)) fail("P1节点的segment_frames与segment_ids数量不一致");
  for (const node of producers) {
    const stage = String(node.params?.stage);
    if (["F1", "V1", "E1"].includes(stage) && node.params?.segment_ids !== undefined && JSON.stringify(node.params.segment_ids) !== JSON.stringify(ids)) fail(`${stage}节点的segment_ids与P1不一致`);
  }
  const segmentIds = ids as string[];
  slots.F1 = segmentIds.flatMap((id, i) => (i === 0 ? ["first_frame", "first_panel"] : [`first_frame:${id}`, `first_panel:${id}`]));
  slots.V1 = segmentIds.flatMap((id, i) => (i === 0 ? ["video", "segment_contract"] : [`video:${id}`, `segment_contract:${id}`]));
  return slots;
}

/** Build frozen templates from actual project facts. This performs no generation,
 * changes no baseline and never invents user approval or review outcomes. */
export class DramaSopPreparationService {
  constructor(private readonly runtime: SopPreparationRuntime, private readonly reader: SopRuntimeArtifactReader,
    private readonly graph: { getGraph(projectId: string): PrepareGraph },
    private readonly store: LockableSnapshotStore) {}
  prepare(raw: DramaSopPrepareRequest): DramaSopPrepareResult {
    const input = DramaSopPrepareRequest.parse(raw);
    const project = this.runtime.getProject(input.project_id), baseline = this.runtime.getCurrentBaseline(input.project_id);
    if (project.status !== "active" || !baseline.locked) throw new PlatformError("TASK_NOT_RUNNABLE", "SOP准备需要active项目和已锁定基线", "通过ACP项目/基线命令配置并锁定实际基线。", 409);
    const bibleMaterial = this.reader.read(input.project_id, input.bible);
    let bible: ProductionBible;
    try { bible = StructuredProductionBible.parse(JSON.parse(bibleMaterial.bytes.toString("utf8"))); }
    catch { throw new PlatformError("VALIDATION_FAILED", "Bible不是当前正式ProductionBible契约", "登记真实Bible JSON；不能提交通过标记。", 422); }
    const frozenGraph = this.graph.getGraph(input.project_id);
    const gap = bible.project_id !== input.project_id ? "Bible不属于该项目" : lockableSnapshotGap(this.store, bible.locked_snapshot_id, input.project_id, bible.locked_graph_revision);
    if (gap || frozenGraph.revision !== bible.locked_graph_revision) throw new PlatformError("GRAPH_CONFLICT", `Bible冻结图/快照与当前项目不一致${gap ? `：${gap}` : ""}`, "以该revision的全图编译快照（graph compile）更新Bible后准备SOP；配方局部校验不产生可锁定快照。", 409);
    const slots = slotsForGraph(frozenGraph);
    const freeze = (value: unknown, mime: string) => {
      const material = this.runtime.registerMaterial({ type_id: "structured-data", mime_type: mime, project_id: input.project_id, bytes_base64: Buffer.from(JSON.stringify(value)).toString("base64"), retention_class: "project", metadata_json: { artifact_revision: 1 } });
      return { material_id: material.material_id, revision: 1, sha256: material.sha256 };
    };
    const baselineRef = freeze(DramaSopBaseline.parse({ schema: "drama-sop-baseline-v1", project_id: input.project_id, project_baseline: baseline, production_bible: bible }), "application/vnd.acp.drama-sop-baseline+json");
    const plan = DramaSopPlan.parse({ schema: "drama-sop-plan-v1", project_id: input.project_id, baseline: baselineRef, baseline_id: baseline.baseline_id, baseline_sha256: snapshotHash(baseline), policy_version: "structured-visual-sop-v3-technical-only",
      stages: DRAMA_SOP_STAGES.map(stage => ({ stage, required_output_slots: slots[stage], required_reviewer_roles: [], required_approval_ids: [], allow_soft_semantic_exception: false, allow_user_arbitration: !["B0", "D1"].includes(stage) })) });
    return { project_id: input.project_id, baseline: baselineRef, plan: freeze(plan, "application/vnd.acp.drama-sop-plan+json") };
  }
}
