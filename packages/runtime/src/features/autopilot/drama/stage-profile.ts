import { SopExecutionProfile, type DramaSopRun, type DramaSopStage, type SopCloudPlan } from "@acp/contract";
import { snapshotHash, jsonSnapshot } from "../../../execution/json-snapshot.ts";
import type { GraphService } from "../../../graph-service.ts";
import type { GraphNodeExecutor } from "../../../graph-node-executor.ts";
import type { RuntimeService } from "../../../store.ts";
import type { DramaSopService } from "../../../sop/service.ts";
import { dramaNodeId } from "./graph-template.ts";

/**
 * The frozen execution profile of a drama stage, built in process (plan section 9.2). It is what `scripts/sop-stage-controller.ts` builds from `graph get`, `graph run-snapshot` and the
 * plan, and it passes the same admission as the operator route (`RuntimeConfigurationService.registerSopProfile`) minus the operator credential: the autopilot is the Runtime itself, and
 * a profile only freezes what the graph and the locked baseline already say. The generic graph names no cloud workflow, so T1 and P1 carry no `cloud_plan`; a cloud stage (A1) carries the
 * frozen cloud plan of its attempt, which is what names the workflows, the sites and the values of its tasks.
 */

/** The output port of a stage slot (the controller's `standardSopOutputPort`): a plain document port, except the per-segment slots of F1 and V1 and the episode of E1. */
export function stageOutputPort(stage: DramaSopStage, slot: string): string {
  if (stage === "F1" || stage === "V1") return stage === "V1" && slot === "segment_contract" ? "document" : slot;
  if (stage === "E1") {
    if (slot === "episode") return "episode";
    if (slot === "episode_contract") return "document";
    throw new Error(`undeclared ${stage} output slot ${slot}`);
  }
  const expected: Partial<Record<DramaSopStage, string>> = { T1: "script", P1: "segments", A1: "assets", S1: "storyboard", R1: "render_contract", C1: "boundary_contract", D1: "delivery_manifest" };
  if (expected[stage] !== slot) throw new Error(`undeclared ${stage} output slot ${slot}`);
  return "document";
}

export interface StageProfileDeps { runtime: Pick<RuntimeService, "getCurrentBaseline">; graph: Pick<GraphService, "getGraph">; nodeExecutor: Pick<GraphNodeExecutor, "snapshotRunInput">; sop: Pick<DramaSopService, "authorizeExecution" | "get"> }

/** Builds the profile for the run's current started stage, or throws with the reason (the same refusals as the operator route). */
export async function buildStageProfile(deps: StageProfileDeps, projectId: string, run: DramaSopRun, stage: DramaSopStage, cloudPlan?: SopCloudPlan): Promise<SopExecutionProfile> {
  const record = run.stages.find(s => s.stage === stage);
  if (!record || run.current_stage !== stage || !record.started) throw new Error(`SOP_STAGE_NOT_STARTED: ${stage}`);
  const graph = deps.graph.getGraph(projectId), nodeId = dramaNodeId(stage);
  const { canvas: _canvas, ...canonicalGraph } = graph as typeof graph & { canvas?: unknown };
  const node = graph.nodes.find(n => n.id === nodeId);
  if (!node) throw new Error(`DRAMA_STAGE_NODE_MISSING: ${nodeId}`);
  const slots = run.plan.stages.find(s => s.stage === stage)!.required_output_slots;
  const outputs = slots.map(slot => ({ slot, node_id: nodeId, port: stageOutputPort(stage, slot) }));
  for (const output of outputs) if (!node.ports.some(port => port.direction === "out" && port.name === output.port)) throw new Error(`DRAMA_STAGE_PORT_MISSING: ${nodeId}.${output.port}`);
  const snapshot = jsonSnapshot(deps.nodeExecutor.snapshotRunInput(projectId, nodeId));
  const profile = SopExecutionProfile.parse({ schema: "drama-sop-execution-profile-v1", profile_id: `autopilot-${stage}-${run.run_id}-a${record.attempt}-${snapshotHash({ snapshot, cloud_plan: cloudPlan ?? null }).slice(0, 16)}`,
    project_id: projectId, stage, baseline_sha256: run.plan.baseline_sha256, graph_revision: graph.revision, graph_sha256: snapshotHash(canonicalGraph),
    nodes: [{ node_id: nodeId, snapshot_sha256: snapshotHash(snapshot) }], outputs, ...(cloudPlan ? { cloud_plan: cloudPlan } : {}) });
  // The admission of registerSopProfile: the run is at exactly this revision and stage, and the profile matches the locked baseline and the plan's required slots.
  const admission = await deps.sop.authorizeExecution(projectId, run.run_id, run.revision, stage);
  const baseline = deps.runtime.getCurrentBaseline(projectId);
  if (!baseline.locked || snapshotHash(baseline) !== profile.baseline_sha256 || profile.baseline_sha256 !== admission.run.plan.baseline_sha256 || snapshotHash([...slots].sort()) !== snapshotHash(profile.outputs.map(o => o.slot).sort()))
    throw new Error("DRAMA_PROFILE_BASELINE_MISMATCH: profile does not match the current locked baseline and the required output slots");
  return profile;
}
