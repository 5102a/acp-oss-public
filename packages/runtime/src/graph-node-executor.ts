import { assertCurrentMusicGeneration, rejectRetiredMusicGeneration } from './music/generation-retirement.ts';
import { evaluateQualityGate, type JudgeGateReport, type GateReview } from "./execution/quality-gate.ts";
import type { NodeOutputs } from "./execution/node-execution.ts";
import { recordExecutionProgress } from './execution/execution-progress.ts';
import { ProviderTaskReceipts } from "./execution/provider-task-receipts.ts";
import { RunningHubWorkflowRunner } from "./execution/workflow-runner-cloud.ts";
import { runtimeInlineGraphResolver } from "./execution/runninghub-inline-resolver.ts";
import { InlineCapabilityService } from "./workflows/inline-capability-service.ts";
import { defaultRunningHubClient, type RunningHubClientResolver } from "./execution/runninghub-sites.ts";
import { hasWorkflowInputValue } from "./execution/workflow-inputs.ts";
import { StylistCliRunner } from "./execution/stylist-cli-runner.ts";
import { NativeStylistRunner } from "./execution/native-stylist-runner.ts";
import { DirectComfyTasks, DIRECT_COMFY_PROVIDER } from "./execution/direct-comfy-tasks.ts";
import { GraphOutputCommitter } from "./execution/output-commit.ts";
import { GeneratedMediaExecutor } from "./execution/generated-media.ts";
import { AgentNodeExecutor, type JudgeAgentResolver } from "./execution/agent-nodes.ts";
import type { SopStageProducer } from "./sop/stage-producer.ts";
import type {P1TextRecoveryPreparer} from './sop/p1-text-recovery.ts';
import {snapshotHash} from './execution/json-snapshot.ts';
import {SopRuntimeArtifactReader} from './sop/source-reader.ts';
import {SopP1RecoverRequest} from '@acp/contract/sop';
import { SopCloudStageProducer,verifySopCloudTaskSource } from "./sop/cloud-stage-producer.ts";
import type { ArtifactReader } from "./sop/service.ts";
import { DeliveryNodeExecutor } from "./execution/delivery-node.ts";
import { expectedMaterialType, materialMimeMatches } from "./execution/node-execution.ts";
import { createHash, randomInt, randomUUID } from "node:crypto";
import { PlatformError, type GraphNode, type ProjectGraph } from "@acp/contract";
import { normalizeCanonicalGraphNode } from "@acp/sdk";
import { paidGateFor } from "./execution/paid-submission-gate.ts";
import { Store } from "./db.ts";
import { GraphService } from "./graph-service.ts";
import { RuntimeService } from "./store.ts";
import { WorkflowService } from "./workflows/workflow-service.ts";
import { WorkflowRunner } from "./workflow-runner.ts";
import { finishInlineOutputs, localComfyUrl } from "./execution/local-inline.ts";
import { readSimpleMusicCandidateInput } from './music/simple-candidate-input.ts';
import { assertHistoryNotExecuted } from "./music/song-import-history.ts";
import { renderTimeline, timelineClipMaterialIds } from "./media/timeline-renderer.ts";
import { SubjectService } from "./assets/subject-service.ts";
import { AgentService } from "./agent/agent-service.ts";
import type { DistributionManager } from "./distribution/distribution-manager.ts";
import { routeNodeExecution, prepareNodeExecution, validateRunnableRoute, isRestartRepeatableLocalNode } from "./execution/node-route.ts";
import { assertRuntimeAcceptingNewWork, setActiveRunChecker } from "./runtime-maintenance.ts";
import { requireMusicNodeCreative } from './music/creative-admission.ts';
import { planBundleDossierLineage } from './music/revision-dossier.ts';
import { nodeExecutionBackend } from "./execution/processing-placement.ts";
import { executeDeterministicTool, cancelDeterministicTool, type PortMaterial } from "./execution/deterministic-tools.ts";
import { executeSubjectProfile, resolveSubjectSnapshot, subjectReferenceIds } from "./assets/subject-profile.ts";
import { projectMaterialReferenceId } from "./execution/material-reference.ts";
import { createVideoStageSubmissionHook } from "./features/video/execution/video-stage-runtime-hook.ts";
import { verifySingingContinuityRecovery } from "./features/video/execution/singing-continuity.ts";

type NodeRunRow = {
  node_run_id: string;
  project_id: string;
  node_id: string;
  graph_revision: number;
  node_hash: string;
  status: string;
  inputs_json: string;
  outputs_json: string;
  error_json: string | null;
  created_at: string;
  finished_at: string | null;
};

/** What a node run still marked running at startup is failed with. GraphJobService reads it to tell a restart cut from a real failure. */
export const RUN_INTERRUPTED_BY_RESTART = { code: "ADAPTER_UNAVAILABLE", message: "Runtime 在节点执行期间中断", fix: "核对后端队列后重新运行节点。" } as const;

/** Coordinates graph snapshots, cancellation and atomic outputs; families own execution. */
export class GraphNodeExecutor {
  private readonly workflowRunner: WorkflowRunner;
  private readonly providerReceipts: ProviderTaskReceipts;
  private readonly cloudWorkflowRunner: RunningHubWorkflowRunner;
  private readonly stylistCli: StylistCliRunner;
  private readonly directComfy: DirectComfyTasks;
  private readonly outputCommitter: GraphOutputCommitter;
  private readonly mediaExecutor: GeneratedMediaExecutor;
  private readonly agentExecutor: AgentNodeExecutor;
  setJudgeAgentResolver(resolver:JudgeAgentResolver):void{this.agentExecutor.setJudgeAgentResolver(resolver);}
  private readonly deliveryExecutor: DeliveryNodeExecutor;
  private readonly activeRunIds = new Set<string>();
  private readonly preemptedRunIds = new Set<string>();
  private sopStageProducer?: SopStageProducer;
  private sopP1Recovery?:P1TextRecoveryPreparer;
  setSopP1Recovery(preparer:P1TextRecoveryPreparer):void{this.sopP1Recovery=preparer;}
  async recoverP1Text(projectId:string,raw:SopP1RecoverRequest):Promise<void>{
    const input=SopP1RecoverRequest.parse(raw);
    try{return await this.recoverP1TextOnce(projectId,input);}catch(error){
      const row=this.store.db.prepare("SELECT payload_json FROM graph_job_events WHERE job_id=? AND type='sop_text_recovery_committed'").get(input.graph_job_id);
      const receipt=row?JSON.parse(String(row.payload_json)):null;
      if(receipt?.project_id!==projectId||snapshotHash(receipt?.request)!==snapshotHash(input))throw error;
      return this.recoverP1TextOnce(projectId,input);
    }
  }
  private async recoverP1TextOnce(projectId:string,raw:SopP1RecoverRequest):Promise<void>{
    const input=SopP1RecoverRequest.parse(raw);
    if(!this.sopP1Recovery)throw new Error('P1_RECOVERY_NOT_CONFIGURED');
    const cached=this.store.db.prepare("SELECT payload_json FROM graph_job_events WHERE job_id=? AND type='sop_text_recovery_committed'").all(input.graph_job_id);
    if(cached.length){
      if(cached.length!==1)throw new Error('P1_RECOVERY_DUPLICATE_RECEIPT');
      const receipt=JSON.parse(String(cached[0]!.payload_json));
      if(receipt.project_id!==projectId||snapshotHash(receipt.request)!==snapshotHash(input))throw new Error('P1_RECOVERY_IDEMPOTENCY_CONFLICT');
      const job=this.store.db.prepare('SELECT status,outputs_json FROM graph_jobs WHERE job_id=? AND project_id=?').get(input.graph_job_id,projectId);
      if(job?.status!=='succeeded'||snapshotHash(JSON.parse(String(job.outputs_json)))!==snapshotHash(receipt.materials))throw new Error('P1_RECOVERY_REPLAY_CORRUPTED');
      const reader=new SopRuntimeArtifactReader(this.runtime,this.store);
      for(const id of Object.values(receipt.materials) as string[]){const material=this.runtime.getMaterialV2(id),actual=this.runtime.readMaterialV2Bytes(id);if(material.project_id!==projectId||material.sha256!==createHash('sha256').update(actual.bytes).digest('hex')||material.sha256!==receipt.normalized_sha256||!reader.read(projectId,{material_id:id,revision:Number(material.metadata_json.production_artifact_revision??material.metadata_json.artifact_revision??material.metadata_json.revision??1),sha256:material.sha256}).author_verified)throw new Error('P1_RECOVERY_REPLAY_CAS_OR_SOURCE_CHANGED');}
      return;
    }
    const job=this.store.db.prepare('SELECT * FROM graph_jobs WHERE job_id=?').get(input.graph_job_id);
    if(!job||job.project_id!==projectId||job.status!=='failed')throw new Error('P1_RECOVERY_JOB_NOT_FAILED');
    const ids=JSON.parse(String(job.run_ids_json));if(ids.length!==1)throw new Error('P1_RECOVERY_BATCH_UNSUPPORTED');const runId=String(ids[0]);
    const priorRun=this.store.db.prepare('SELECT * FROM graph_node_runs WHERE node_run_id=?').get(runId);
    const stored=this.graph.getGraph(projectId),graph={...stored,nodes:stored.nodes.map(normalizeCanonicalGraphNode)},node=graph.nodes.find(n=>n.id===job.node_id),snapshot=JSON.parse(String(job.snapshot_json));
    if(!node||!priorRun||priorRun.status!=='failed'||priorRun.project_id!==projectId||priorRun.node_id!==node.id||priorRun.graph_revision!==snapshot.graph_revision||priorRun.node_hash!==snapshot.node_hash||graph.revision!==snapshot.graph_revision||this.fingerprint(node)!==snapshot.node_hash||snapshotHash(JSON.parse(String(priorRun.inputs_json)))!==snapshotHash(snapshot.input_material_ids))throw new Error('P1_RECOVERY_NODE_SNAPSHOT_CHANGED');
    const inputs=this.collectInputs(graph,node),inputIds=Object.fromEntries(Object.entries(inputs).map(([port,m])=>[port,m.material_id]));
    if(snapshotHash(inputIds)!==snapshotHash(snapshot.input_material_ids))throw new Error('P1_RECOVERY_INPUTS_CHANGED');
    const prepared=await this.sopP1Recovery.prepare(projectId,node,runId,inputs,input);
    const executionRow=this.store.db.prepare('SELECT state_json FROM drama_sop_stage_executions WHERE execution_id=?').get(prepared.context.execution.execution_id);
    await prepared.fresh();
    this.outputCommitter.commit({project_id:projectId,node,run_id:runId,graph_revision:graph.revision,input_material_ids:inputIds},prepared.output,{
      before:()=>{
        prepared.freshSync();
        if(snapshotHash(this.store.db.prepare('SELECT * FROM graph_jobs WHERE job_id=?').get(input.graph_job_id))!==snapshotHash(job)||snapshotHash(this.store.db.prepare('SELECT * FROM graph_node_runs WHERE node_run_id=?').get(runId))!==snapshotHash(priorRun)||this.store.db.prepare('SELECT state_json FROM drama_sop_stage_executions WHERE execution_id=?').get(prepared.context.execution.execution_id)?.state_json!==executionRow?.state_json)throw new Error('P1_RECOVERY_CONCURRENT_CHANGE');
        if(this.store.db.prepare("UPDATE graph_node_runs SET status='running',error_json=NULL WHERE node_run_id=? AND status='failed'").run(runId).changes!==1)throw new Error('P1_RECOVERY_RUN_CAS_CONFLICT');
      },
      after:materials=>{
        const now=new Date().toISOString(),evidence={...prepared.evidence,project_id:projectId,materials,prior_errors:{graph_job:job.error_json,node_run:priorRun.error_json,execution:prepared.context.execution.error},at:now};
        const meta=prepared.output.document!.metadata!;
        this.store.db.prepare("INSERT INTO drama_sop_producer_receipts(node_run_id,graph_job_id,project_id,execution_id,stage,code_id,output_sha256_json,parents_json,parent_seals_json,materials_json,created_at,cloud_receipts_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)").run(runId,input.graph_job_id,projectId,prepared.context.execution.execution_id,'P1','acp:sop-stage-producer:v1',JSON.stringify({document:prepared.evidence.normalized_sha256}),JSON.stringify(meta.accepted_parent_refs),JSON.stringify(prepared.context.execution.parent_seals),JSON.stringify(materials),now,'[]');
        this.store.db.prepare("UPDATE graph_jobs SET status='succeeded',outputs_json=?,error_json=NULL,updated_at=?,finished_at=? WHERE job_id=? AND status='failed'").run(JSON.stringify(materials),now,now,input.graph_job_id);
        const seq=Number(this.store.db.prepare('SELECT COALESCE(MAX(seq),0)+1 AS n FROM graph_job_events WHERE job_id=?').get(input.graph_job_id)?.n);
        this.store.db.prepare('INSERT INTO graph_job_events(job_id,seq,type,payload_json,at) VALUES(?,?,?,?,?)').run(input.graph_job_id,seq,'sop_text_recovery_committed',JSON.stringify(evidence),now);
        const value={...prepared.context.execution,status:'submitted',error:null,updated_at:now};
        this.store.db.prepare('UPDATE drama_sop_stage_executions SET state_json=?,updated_at=? WHERE execution_id=?').run(JSON.stringify(value),now,value.execution_id);
      }
    });
  }
  private sopCloudGuard?: (runId: string) => void;
  private readonly runninghubClients: RunningHubClientResolver;
  setSopStageProducer(producer: SopStageProducer): void { this.sopStageProducer = producer; }
  createSopCloudStageProducer(artifacts: ArtifactReader, beforePaid: (projectId: string, childRunId: string) => void): SopCloudStageProducer {
    const cloud = new SopCloudStageProducer({ db: this.store.db, artifacts, cas: this.runtime, workflows: this.workflows,
      runner: this.cloudWorkflowRunner, receipts: this.providerReceipts, committer: this.outputCommitter, beforePaid,
      // A v2 plan's inline stage tasks ask where their binding stands on the site (read-only) before the first of them is submitted.
      inlineCapabilities: new InlineCapabilityService(this.runtime, this.runninghubClients) });
    this.sopCloudGuard = id => cloud.guardChildIfOwned(id);
    return cloud;
  }
  private async executeSopProducer(projectId: string, node: GraphNode, jobId: string | undefined, nodeRunId: string, inputs: Record<string, PortMaterial>) {
    if (!jobId || !this.sopStageProducer) throw new PlatformError("ADAPTER_UNAVAILABLE", "SOP producer必须由受管GraphJob执行", "通过SOP execution profile启动该阶段。", 503);
    return this.sopStageProducer.execute({ projectId, node, jobId, nodeRunId, inputs });
  }
  private readonly cancelPendingRunIds = new Set<string>();
  constructor(private readonly store: Store, private readonly graph: GraphService, private readonly runtime: RuntimeService, private readonly workflows: WorkflowService, private readonly subjects: SubjectService, private readonly agent?: AgentService, private readonly distribution?: DistributionManager, options: { runninghubClients?: RunningHubClientResolver } = {}) {
    this.providerReceipts = new ProviderTaskReceipts(store);
    this.runninghubClients = options.runninghubClients ?? defaultRunningHubClient;
    // /runtime/maintenance counts a loose `running` node run as a restart blocker only while this process is executing it.
    setActiveRunChecker(store, (runId) => this.activeRunIds.has(runId));
    this.directComfy = new DirectComfyTasks(this.providerReceipts, (runId) => this.assertNotPreempted(runId));
    const videoStageSubmission = createVideoStageSubmissionHook(runtime);
    // One resolver for both runners: a RunningHub inline node and a local inline node find the canonical graph of their binding the same way.
    const inlineGraphs = runtimeInlineGraphResolver(runtime);
    this.workflowRunner = new WorkflowRunner(workflows, localComfyUrl(), (signal) => this.runtime.ensureLocalGpuReady(signal), this.directComfy, videoStageSubmission, inlineGraphs);
    this.cloudWorkflowRunner = new RunningHubWorkflowRunner(workflows, this.providerReceipts, options.runninghubClients, (runId) => { this.assertNotPreempted(runId); this.sopCloudGuard?.(runId); }, videoStageSubmission, undefined, inlineGraphs);
    this.stylistCli = new StylistCliRunner(this.providerReceipts, (runId) => this.assertNotPreempted(runId));
    this.outputCommitter = new GraphOutputCommitter(store, runtime, (runId) => this.assertNotPreempted(runId));
    this.mediaExecutor = new GeneratedMediaExecutor(store, runtime, subjects, (runId) => this.assertNotPreempted(runId), this.directComfy, { workflows, run: this.cloudWorkflowRunner.run.bind(this.cloudWorkflowRunner), prompt: (region, cloudId) => (options.runninghubClients ?? defaultRunningHubClient)(region).getWorkflowPrompt(cloudId) });
    this.agentExecutor = new AgentNodeExecutor(runtime, subjects, agent, (projectId, node) => this.selectedRun(this.graph.getGraph(projectId), node) ?? this.latest(projectId, node.id), this.stylistCli,
      new NativeStylistRunner(this.providerReceipts, this.directComfy, (runId) => this.assertNotPreempted(runId)));
    this.deliveryExecutor = new DeliveryNodeExecutor(store, runtime, distribution);
  }

  /** Call once during Runtime startup, before accepting new graph runs. */
  reconcileInterruptedRuns(): { failed: number; skipped_active: number } {
    return this.store.transaction(() => {
      const rows = this.store.db.prepare("SELECT node_run_id FROM graph_node_runs WHERE status='running'").all() as Array<{ node_run_id: string }>;
      const errorJson = JSON.stringify(RUN_INTERRUPTED_BY_RESTART);
      const update = this.store.db.prepare("UPDATE graph_node_runs SET status='failed', error_json=?, finished_at=? WHERE node_run_id=? AND status='running'");
      let failed = 0;
      let skippedActive = 0;
      for (const row of rows) {
        if (this.activeRunIds.has(row.node_run_id)) { skippedActive += 1; continue; }
        failed += Number(update.run(errorJson, new Date().toISOString(), row.node_run_id).changes);
      }
      return { failed, skipped_active: skippedActive };
    });
  }

  /** Whether a run of this node that a restart cut off may be started over once: it only processes local files (local post-production tools, FFmpeg
   * assembly, CPU transcription), so repeating it costs nothing. A node that cannot be read or classified answers false and keeps the old reconcile. */
  isRestartRepeatable(projectId: string, nodeId: string): boolean {
    try {
      const node = this.graph.getGraph(projectId).nodes.map(normalizeCanonicalGraphNode).find((entry) => entry.id === nodeId);
      if (!node) return false;
      return isRestartRepeatableLocalNode(node) || (nodeExecutionBackend(node) === "comfyui" && this.workflowRunner.usesCpuAsr(projectId, node));
    } catch { return false; }
  }

  /** Whether this node creates its paid work only through a RunningHub create that opens a provider receipt first (workflow-runner-cloud). A run of such
   * a node that holds no receipt never reached the provider: its uploads are free and the create was not sent, so starting it over costs nothing.
   * Only workflow nodes qualify (the same test as run()'s dispatch to cloudWorkflowRunner): a RunningHub generation node orders through a WorkItem,
   * which opens no receipt before its create. */
  isRunningHubCloudNode(projectId: string, nodeId: string): boolean {
    try {
      const node = this.graph.getGraph(projectId).nodes.map(normalizeCanonicalGraphNode).find((entry) => entry.id === nodeId);
      if (!node) return false;
      return node.kind === "workflow" && nodeExecutionBackend(node) === "runninghub";
    } catch { return false; }
  }

  runningHubQueueRegion(projectId: string, nodeId: string): string | null {
    const node = this.graph.getGraph(projectId).nodes.map(normalizeCanonicalGraphNode).find(entry => entry.id === nodeId);
    return node && nodeExecutionBackend(node) === 'runninghub'
      ? String(node.params.runninghub_region ?? 'international') : null;
  }

  /** A paid result can be composing on a separate recovery callback. */
  isRunActive(runId: string): boolean {
    return this.activeRunIds.has(runId);
  }

  /** Finish a graph run only when its paid WorkItem and original graph/input snapshot still match. */
  async resumeRecoveredWorkItem(workitemId: string): Promise<boolean> {
    const workitem = this.runtime.getWorkItem(workitemId);
    if (workitem.status !== "succeeded" || !workitem.project_id || !workitem.idempotency_key.startsWith("graph_node_run_")) return false;
    const runId = workitem.idempotency_key.slice("graph_".length);
    assertHistoryNotExecuted(this.runtime,"graph_node_runs",runId);
    const row = this.store.db.prepare(`SELECT * FROM graph_node_runs WHERE node_run_id=?`).get(runId) as NodeRunRow | undefined;
    if (!row || row.status !== "failed" || row.project_id !== workitem.project_id || this.activeRunIds.has(runId)) return false;
    if (this.runtime.getProject(row.project_id).status !== "active") return false;
    const graph = this.graph.getGraph(row.project_id);
    if (graph.revision !== row.graph_revision) return false;
    const node = graph.nodes.map(normalizeCanonicalGraphNode).find((entry) => entry.id === row.node_id);
    if (!node || this.fingerprint(node) !== row.node_hash) return false;
    const latest = this.store.db.prepare(`SELECT node_run_id FROM graph_node_runs WHERE project_id=? AND node_id=? AND graph_revision=? AND node_hash=? ORDER BY rowid DESC LIMIT 1`)
      .get(row.project_id, row.node_id, row.graph_revision, row.node_hash) as { node_run_id: string } | undefined;
    if (latest?.node_run_id !== runId) return false;
    let inputs: Record<string, PortMaterial>;
    try { inputs = this.collectInputs({ ...graph, nodes: graph.nodes.map(normalizeCanonicalGraphNode) }, node); }
    catch { return false; }
    const inputIds = Object.fromEntries(Object.entries(inputs).map(([port, entry]) => [port, entry.material_id]));
    if (JSON.stringify(inputIds) !== row.inputs_json) return false;
    const resumed = await this.run(row.project_id, row.node_id);
    return resumed.node_run_id === runId && resumed.status === "succeeded";
  }

  /** Catch a crash that happened after WorkItem commit but before graph output commit. */
  async resumeCompletedGraphRuns(): Promise<{ resumed: number; deferred: number }> {
    const rows = this.store.db.prepare(`SELECT w.workitem_id FROM workitems w JOIN graph_node_runs g
      ON w.idempotency_key=('graph_' || g.node_run_id) JOIN projects p ON p.project_id=g.project_id AND p.status='active'
      WHERE w.status='succeeded' AND g.status='failed' ORDER BY g.rowid DESC LIMIT 100`)
      .all() as Array<{ workitem_id: string }>;
    let resumed = 0;
    let deferred = 0;
    for (const row of rows) {
      try { if (await this.resumeRecoveredWorkItem(row.workitem_id)) resumed++; else deferred++; }
      catch (error) {
        deferred++;
        console.error("[runtime] completed WorkItem graph resume deferred", { workitem_id: row.workitem_id, error_name: error instanceof Error ? error.name : typeof error });
      }
    }
    return { resumed, deferred };
  }

  /** Query/download an owned external task; never issue createTask during recovery. */
  async resumeRecoveredProviderRun(runId: string): Promise<boolean> {
    assertHistoryNotExecuted(this.runtime,"graph_node_runs",runId);
    const row = this.store.db.prepare("SELECT * FROM graph_node_runs WHERE node_run_id=?").get(runId) as NodeRunRow | undefined;
    if (!row || !["failed", "running"].includes(row.status) || this.activeRunIds.has(runId)) return false;
    if (this.runtime.getProject(row.project_id).status !== "active") throw new PlatformError("TASK_NOT_RUNNABLE", "原项目已停用，不能自动提交恢复产物", "从原任务回执查看结果。", 409);
    const stored = this.graph.getGraph(row.project_id);
    const graph = { ...stored, nodes: stored.nodes.map(normalizeCanonicalGraphNode) };
    const node = graph.nodes.find((entry) => entry.id === row.node_id);
    // The project revision rises with every graph patch of the project (another candidate, a bound selected version), so it is not compared here: the node's own
    // fingerprint, the latest-run check, the input ids and the input bytes below pin what this result belongs to. The output commit still compares the run's own
    // graph_revision (output-commit.ts).
    if (!node || this.fingerprint(node) !== row.node_hash) throw new PlatformError("GRAPH_CONFLICT", "云端任务的原节点快照已变化", "保留原任务回执，勿将旧结果覆盖当前节点。", 409);
    const latest = this.store.db.prepare("SELECT node_run_id FROM graph_node_runs WHERE project_id=? AND node_id=? ORDER BY rowid DESC LIMIT 1").get(row.project_id, row.node_id) as { node_run_id: string } | undefined;
    if (latest?.node_run_id !== runId) throw new PlatformError("GRAPH_CONFLICT", "当前节点已有更新运行，旧结果不再自动恢复", "查看旧任务回执后人工选择。", 409);
    const inputs = this.collectInputs(graph, node, false);
    const inputIds = Object.fromEntries(Object.entries(inputs).map(([port, item]) => [port, item.material_id]));
    if (JSON.stringify(inputIds) !== row.inputs_json) throw new PlatformError("GRAPH_CONFLICT", "云端任务的执行输入已变化", "保留旧任务回执后按需重新运行。", 409);
    {
      for (const [port, input] of Object.entries(inputs)) {
        const material = this.store.getMaterialV2(input.material_id) ?? this.store.getMaterial(input.material_id);
        if (!material || material.sha256 !== createHash("sha256").update(input.bytes).digest("hex")) {
          throw new PlatformError("GRAPH_CONFLICT", `原输入 ${port} 的实际字节与登记哈希不符`, "恢复原素材字节，不登记损坏输入的旧结果。", 409);
        }
      }
    }
    const nativeReceipt = this.providerReceipts.get(runId);
    if (nativeReceipt?.workflow_id === "stylist-assets-native") {
      const evidence = this.directComfy.context(runId).outputs.outfit_1?.metadata?.stylist_evidence as { project_id?: string; ref_image_material_id?: string | null; ref_image_sha256?: string | null } | undefined;
      if (!evidence || evidence.project_id !== row.project_id || evidence.ref_image_material_id !== (inputs.ref_image?.material_id ?? null) ||
        evidence.ref_image_sha256 !== (inputs.ref_image ? createHash("sha256").update(inputs.ref_image.bytes).digest("hex") : null)) {
        throw new PlatformError("GRAPH_CONFLICT", "原生造型冻结参考与当前恢复输入不一致", "只恢复原项目与原参考版本。", 409);
      }
    }
    recordExecutionProgress(this.store, `node:${runId}`, {stage:"preparing"});
    this.activeRunIds.add(runId);
    try {
      const receipt = this.providerReceipts.get(runId);
      if (receipt?.provider === DIRECT_COMFY_PROVIDER && this.directComfy.context(runId).family === "workflow") {
        verifySingingContinuityRecovery({ store: this.store, projectId: row.project_id, node, runId, inputs, receipt });
        // A local region edit is held to its frozen request before ComfyUI's history is read again (the RunningHub runner does the same in recover).
        if (this.directComfy.context(runId).inline) this.workflowRunner.checkRecoveredInline(row.project_id, node, inputs);
      }
      const outputs = receipt?.provider === "comfy-cli.stylist" || receipt?.workflow_id === "stylist-assets-native"
        ? await this.agentExecutor.recoverStylistAgent(runId)
        : receipt?.provider === DIRECT_COMFY_PROVIDER
          ? this.directComfy.context(runId).family === "workflow"
            ? await this.directComfy.recover(runId)
            : await this.mediaExecutor.recoverDirectRun(runId)
        // The deleted local T8 render route (2026-11-07) has no worker left to observe; its rows stay as history.
        : receipt?.provider === "t8.plan-only-local-render"
          ? rejectRetiredMusicGeneration()
          : await this.cloudWorkflowRunner.recover(row.project_id, node, runId, inputs);
      if (!outputs) return false;
      // A recovered local inline run gets the same output checks as one that waited for ComfyUI (a registered public video must decode to its frozen size; a region edit's
      // six outputs go through the original pixel and latent gates).
      if (receipt?.provider === DIRECT_COMFY_PROVIDER && this.directComfy.context(runId).inline) { finishInlineOutputs(outputs); this.workflowRunner.checkRecoveredInline(row.project_id, node, inputs, outputs); }
      this.assertNotPreempted(runId);
      const changed = this.store.db.prepare("UPDATE graph_node_runs SET status='running',error_json=NULL,finished_at=NULL WHERE node_run_id=? AND status IN ('failed','running')").run(runId).changes;
      if (!changed) throw new PlatformError("TASK_NOT_RUNNABLE", "原运行已取消，不能提交恢复产物", "查看当前任务状态。", 409);
      try { this.outputCommitter.commit({ project_id: row.project_id, node, run_id: runId, graph_revision: row.graph_revision, input_material_ids: inputIds }, outputs); }
      catch (error) {
        // The row went to 'running' above in autocommit; a failed commit must not leave it there (nothing executes it, and it would block a restart).
        const cause = error instanceof PlatformError ? error.toEnvelope() : { code: "INTERNAL_ERROR", message: error instanceof Error ? error.message : String(error), fix: "核对原任务回执后再次对账；不要重新生成。" };
        this.store.db.prepare("UPDATE graph_node_runs SET status='failed',error_json=?,finished_at=? WHERE node_run_id=? AND status='running'")
          .run(JSON.stringify({ ...cause, message: `恢复产物提交失败：${cause.message}` }), new Date().toISOString(), runId);
        throw error;
      }
      return true;
    } finally {
      this.activeRunIds.delete(runId);
      this.preemptedRunIds.delete(runId);
    }
  }

  private fingerprint(node: GraphNode): string {
    // Typed config projection can change param insertion order on the first
    // read. Hash the same canonical execution shape used by run(), so its real
    // output remains consumable by downstream nodes and preflight readers.
    node = normalizeCanonicalGraphNode(node);
    const params = { ...node.params };
    delete params.selected_result_material_id;
    let resolvedSubjectVersion: number | null = null;
    if (params.subject_id) {
      try { resolvedSubjectVersion = resolveSubjectSnapshot(node, this.subjects).version; } catch { resolvedSubjectVersion = null; }
    }
    return createHash("sha256").update(JSON.stringify({ ...node, params, resolved_subject_version: resolvedSubjectVersion })).digest("hex");
  }

  /** The synchronous /run route only: a paid RunningHub node needs a graph job (and so an authorization) once its domain is in enforce. */
  /** Admission of a synchronous run (POST .../run): a draining Runtime starts no new one (it has no job, so a restart would cut it), then the paid gate. */
  assertPaidSyncRunAllowed(projectId: string, nodeId: string): void {
    this.runtime.assertProjectWritable(projectId);
    assertRuntimeAcceptingNewWork(this.store, "同步节点运行");
    // A native song render is counted per round and held to the creative freeze only when it is a graph job; a synchronous run would skip both.
    const node = this.graph.getGraph(projectId).nodes.find(entry => entry.id === nodeId);
    if (node?.params?.native_comfy_yue2_binding_id != null || node?.params?.instrumental_yue2_binding_id != null)
      throw new PlatformError("GRAPH_CONFLICT", "原生 YuE2 歌曲渲染不能同步运行", "用 acp music-workspace auto / run 提交（图任务），每轮次数和创作冻结才会核对。", 409);
    if (node) this.validateMusicBackend(projectId, normalizeCanonicalGraphNode(node));
    paidGateFor(this.store)?.assertSyncRunAllowed(projectId, nodeId);
  }

  snapshotRunInput(projectId: string, nodeId: string): { graph_revision: number; node_hash: string; input_material_ids: Record<string, string>; foreground_local: boolean; expected_run_count: number;
    execution_placement: { policy: string; processing_class: string; backend: string } } {
    const stored = this.graph.getGraph(projectId);
    const graph = { ...stored, nodes: stored.nodes.map(normalizeCanonicalGraphNode) };
    const node = graph.nodes.find((entry) => entry.id === nodeId);
    if (!node) throw new PlatformError("GRAPH_NODE_NOT_FOUND", `节点 ${nodeId} 不存在`, "刷新画布后重试。", 404);
    this.validateMusicBackend(projectId, node);
    const inputs = this.collectInputs(graph, node);
    const plan = this.executionRoute(projectId, node);
    return { graph_revision: graph.revision, node_hash: this.fingerprint(node),
      input_material_ids: Object.fromEntries(Object.entries(inputs).map(([port, entry]) => [port, entry.material_id])),
      foreground_local: plan.foreground_local, expected_run_count: plan.expected_run_count,
      execution_placement: { policy: "local_required_cloud_first_v1", processing_class: plan.processing_class, backend: plan.execution_backend } };
  }

  private executionRoute(projectId: string, node: GraphNode) {
    const route = prepareNodeExecution(node);
    return route.execution_backend === 'comfyui' && this.workflowRunner.usesCpuAsr(projectId, node)
      ? { ...route, direct_gpu: false, foreground_local: false } : route;
  }

  private validateMusicBackend(projectId: string, node: GraphNode): void {
    assertCurrentMusicGeneration(node.params);
    if (node.kind !== "workflow" || !node.params.workflow_id) return;
    const workflow = this.workflows.getWorkflow(projectId, String(node.params.workflow_id), node.params.workflow_revision === undefined ? undefined : Number(node.params.workflow_revision));
    assertCurrentMusicGeneration(node.params, workflow.doc);
  }

  async cancelJobRuns(jobId: string): Promise<void> {
    const job = this.store.db.prepare("SELECT run_ids_json FROM graph_jobs WHERE job_id=?").get(jobId) as { run_ids_json: string } | undefined;
    if (!job) throw new PlatformError("TASK_NOT_FOUND", "图任务不存在", "使用提交接口返回的 job_id。", 404);
    const runIds = JSON.parse(job.run_ids_json) as string[];
    // Check the whole batch before any mutation: an unresolved provider task
    // cannot be truthfully marked canceled merely by hiding its graph result.
    for (const runId of runIds) {
      const workitem = this.store.getWorkItemByIdempotency(`graph_${runId}`);
      if (workitem && ["unknown", "reconciling"].includes(workitem.status)) {
        throw new PlatformError("RUNTIME_BUSY", "外部生成任务正在对账，尚不能确认取消", "等待后端状态确认后重试。", 409);
      }
      const receipt = this.providerReceipts.get(runId);
      if (receipt && ["submitting", "unknown"].includes(receipt.state) && !receipt.external_task_id) {
        throw new PlatformError("RUNTIME_BUSY", "外部提交结果未知，尚不能确认取消", "核对外部任务 ID 后重试。", 409);
      }
    }
    for (const runId of runIds) this.cancelPendingRunIds.add(runId);
    try {
      for (const runId of runIds) {
        cancelDeterministicTool(runId);
        const provider = this.providerReceipts.get(runId)?.provider;
        if (provider === "comfy-cli.stylist") await this.stylistCli.cancel(runId);
        else if (provider === DIRECT_COMFY_PROVIDER) await this.directComfy.cancel(runId);
        // The deleted local T8 render route has no worker left; the run is canceled here only, never through the cloud.
        else if (provider === "t8.plan-only-local-render") continue;
        else await this.cloudWorkflowRunner.cancel(runId);
      }
      for (const runId of runIds) {
        const row = this.store.db.prepare("SELECT status FROM graph_node_runs WHERE node_run_id=?").get(runId) as { status: string } | undefined;
        const receipt = this.providerReceipts.get(runId);
        if (row?.status !== "running" && !(receipt && row?.status === "failed")) continue;
        this.preemptedRunIds.add(runId);
        this.runtime.cancelDirectLocalGpuRun(runId);
        const workitem = this.store.getWorkItemByIdempotency(`graph_${runId}`);
        if (workitem && ["queued", "running", "inspecting"].includes(workitem.status)) {
          this.runtime.cancelWorkItem(workitem.workitem_id, "requested");
        }
        this.store.db.prepare("UPDATE graph_node_runs SET status='canceled', error_json=?, finished_at=? WHERE node_run_id=? AND status IN ('running','failed')")
          .run(JSON.stringify({ code: "TASK_NOT_RUNNABLE", message: "用户取消图任务" }), new Date().toISOString(), runId);
      }
    } finally {
      for (const runId of runIds) this.cancelPendingRunIds.delete(runId);
    }
  }

  private latest(projectId: string, nodeId: string): NodeRunRow | undefined {
    return this.store.db.prepare(`SELECT * FROM graph_node_runs WHERE project_id=? AND node_id=? AND status='succeeded' ORDER BY rowid DESC LIMIT 1`)
      .get(projectId, nodeId) as NodeRunRow | undefined;
  }

  private selectedRun(graph: ProjectGraph, node: GraphNode): NodeRunRow | undefined {
    const selected = node.kind === "stage_gate" ? "" : String(node.params.selected_result_material_id ?? "");
    if (!selected) {
      return this.store.db.prepare(`SELECT * FROM graph_node_runs WHERE project_id=? AND node_id=? AND status='succeeded' AND node_hash=? ORDER BY rowid DESC LIMIT 1`)
        .get(graph.project_id, node.id, this.fingerprint(node)) as NodeRunRow | undefined;
    }
    return this.store.db.prepare(`SELECT * FROM graph_node_runs WHERE project_id=? AND node_id=? AND status='succeeded' ORDER BY rowid DESC LIMIT 500`)
      .all(graph.project_id, node.id)
      .find((row) => Object.values(JSON.parse((row as NodeRunRow).outputs_json) as Record<string, string>).includes(selected)) as NodeRunRow | undefined;
  }

  listNodeRuns(projectId: string, nodeId: string): Array<{ node_run_id: string; created_at: string; outputs: Record<string, string>; selected: boolean }> {
    const graph = this.graph.getGraph(projectId);
    const node = graph.nodes.find((entry) => entry.id === nodeId);
    if (!node) throw new PlatformError("GRAPH_NODE_NOT_FOUND", `节点 ${nodeId} 不存在`, "刷新画布后重试。", 404);
    const selected = String(node.params.selected_result_material_id ?? "");
    const rows = this.store.db.prepare(`SELECT * FROM graph_node_runs WHERE project_id=? AND node_id=? AND status='succeeded' ORDER BY rowid DESC LIMIT 50`)
      .all(projectId, nodeId) as NodeRunRow[];
    const nodeHash = rows.length ? this.fingerprint(node) : undefined;
    const automatic = rows.find((candidate) => candidate.node_hash === nodeHash);
    return rows.map((row) => {
      const outputs = JSON.parse(row.outputs_json) as Record<string, string>;
      return { node_run_id: row.node_run_id, created_at: row.created_at, outputs, selected: selected ? Object.values(outputs).includes(selected) : row.node_run_id === automatic?.node_run_id };
    });
  }

  listProjectNodeRuns(projectId: string): Array<{
    node_run_id: string; node_id: string; node_title: string; status: string;
    created_at: string; finished_at: string | null; graph_revision: number;
    inputs: Record<string, string>; outputs: Record<string, string>; error: unknown; gate_decision: string | null;
  }> {
    const graph = this.graph.getGraph(projectId);
    const titles = new Map(graph.nodes.map((node) => [node.id, node.title]));
    const rows = this.store.db.prepare(`SELECT * FROM graph_node_runs WHERE project_id=? ORDER BY rowid DESC LIMIT 100`)
      .all(projectId) as NodeRunRow[];
    return rows.map((row) => ({
      node_run_id: row.node_run_id,
      node_id: row.node_id,
      node_title: titles.get(row.node_id) ?? row.node_id,
      status: row.status,
      created_at: row.created_at,
      finished_at: row.finished_at,
      graph_revision: row.graph_revision,
      inputs: JSON.parse(row.inputs_json) as Record<string, string>,
      outputs: JSON.parse(row.outputs_json) as Record<string, string>,
      error: row.error_json ? JSON.parse(row.error_json) as unknown : null,
      gate_decision: (() => { const recordId = (JSON.parse(row.outputs_json) as Record<string, string>).record; if (!recordId) return null; try { return String(this.runtime.getMaterialV2(recordId).metadata_json?.gate_decision ?? "") || null; } catch { return null; } })(),
    }));
  }

  previewWriterProposal(projectId: string, writerNodeId: string, target: "text" | "storyboard" | "timeline", candidateNodeId = `writer-proposal-${randomUUID()}`): {
    base_revision: number; preview_token: string; target: string; proposed_node: GraphNode;
    script_material_id: string; summary: string; shot_count: number;
  } {
    if (!["text", "storyboard", "timeline"].includes(target)) throw new PlatformError("VALIDATION_FAILED", "不支持的编剧提案目标", "选择文本、分镜或时间线草案。", 400);
    if (!/^writer-proposal-[0-9a-f-]{36}$/i.test(candidateNodeId)) throw new PlatformError("VALIDATION_FAILED", "提案节点 ID 不合法", "重新生成提案。", 400);
    const graph = this.graph.getGraph(projectId);
    const writer = graph.nodes.find((node) => node.id === writerNodeId);
    if (!writer || writer.kind !== "agent" || writer.params.type_id !== "agent.writer") throw new PlatformError("GRAPH_NODE_NOT_FOUND", "编剧节点不存在", "选择有效编剧节点。", 404);
    if (graph.nodes.some((node) => node.id === candidateNodeId)) throw new PlatformError("GRAPH_CONFLICT", "提案节点 ID 已存在", "重新生成提案。", 409);
    const materialId = this.outputMaterial(graph, writerNodeId, "script");
    const descriptor = this.runtime.getMaterialV2(materialId);
    const script = descriptor.metadata_json?.structured_script as { title?: string; outline?: string; shots?: Array<{ id: string; duration_seconds: number; scene: string; action: string; dialogue: string }> } | undefined;
    if (!script?.title || !Array.isArray(script.shots) || script.shots.length < 2) throw new PlatformError("GRAPH_INVALID", "剧本产物缺少有效分镜数据", "重新运行编剧节点。", 422);
    const markdown = this.runtime.readMaterialV2Bytes(materialId).bytes.toString("utf8");
    const sourceParams = { source_writer_node_id: writerNodeId, source_writer_run_id: descriptor.metadata_json?.node_run_id ?? null, source_script_material_id: materialId };
    let proposedNode: GraphNode;
    let summary: string;
    if (target === "timeline") {
      let at = 0;
      const clips = script.shots.map((shot) => {
        const clip = { id: `shot-${shot.id}`, text: `${shot.scene}｜${shot.action}${shot.dialogue ? `｜台词：${shot.dialogue}` : ""}`, at_seconds: at, duration_seconds: shot.duration_seconds };
        at += shot.duration_seconds;
        return clip;
      });
      proposedNode = { id: candidateNodeId, kind: "assembly", title: `${script.title} · 时间线草案`, params: { type_id: "creative.timeline", tracks: [{ id: "storyboard-subtitles", kind: "subtitle", clips }], draft_requires_video: true, ...sourceParams }, ports: [
        { name: "video", kind: "material.video", direction: "in", required: false },
        { name: "audio", kind: "material.audio", direction: "in", required: false },
        { name: "subtitle", kind: "material.subtitle", direction: "in", required: false },
        { name: "timeline", kind: "material.timeline", direction: "out", required: false },
        { name: "video", kind: "material.video", direction: "out", required: false },
      ] };
      summary = `新增可编辑时间线草案，${clips.length} 个分镜字幕片段、总时长 ${at} 秒；尚需真实视频素材才能渲染。`;
    } else {
      proposedNode = { id: candidateNodeId, kind: "material", title: target === "text" ? `${script.title} · 剧本文本` : `${script.title} · 分镜脚本`, material_id: materialId, params: { type_id: "material.text", mime: "text/markdown", text: markdown, text_format: "markdown", presentation: target, ...sourceParams }, ports: [{ name: "text", kind: "scalar.text", direction: "out", required: false }] };
      summary = `新增${target === "text" ? "文本" : "分镜"}节点，引用已生成剧本素材 ${materialId}，包含 ${script.shots.length} 个镜头。`;
    }
    const previewToken = createHash("sha256").update(JSON.stringify({ projectId, writerNodeId, target, candidateNodeId, revision: graph.revision, materialId, sha256: descriptor.sha256, proposedNode })).digest("hex");
    return { base_revision: graph.revision, preview_token: previewToken, target, proposed_node: proposedNode, script_material_id: materialId, summary, shot_count: script.shots.length };
  }

  applyWriterProposal(projectId: string, writerNodeId: string, input: { target: "text" | "storyboard" | "timeline"; candidate_node_id: string; base_revision: number; preview_token: string; confirmed: boolean }): { revision: number; node_id: string; script_material_id: string } {
    if (input.confirmed !== true) throw new PlatformError("VALIDATION_FAILED", "须先审阅并确认编剧提案", "在提案预览中点击确认应用。", 400);
    const preview = this.previewWriterProposal(projectId, writerNodeId, input.target, input.candidate_node_id);
    if (input.base_revision !== preview.base_revision || input.preview_token !== preview.preview_token) throw new PlatformError("GRAPH_CONFLICT", "编剧提案已过期", "重新打开提案，检查当前画布后再应用。", 409);
    const updated = this.graph.applyGraphPatch(projectId, { base_revision: preview.base_revision, note: `确认应用编剧${input.target}提案`, ops: [{ op: "add_node", node: preview.proposed_node }] });
    return { revision: updated.revision, node_id: preview.proposed_node.id, script_material_id: preview.script_material_id };
  }

  previewDirectorProposal(projectId: string, directorNodeId: string, proposedIds: { script: string; image: string; timeline: string } = { script: `director-script-${randomUUID()}`, image: `director-image-${randomUUID()}`, timeline: `director-timeline-${randomUUID()}` }): {
    base_revision: number; preview_token: string; proposed_nodes: GraphNode[]; plan_material_id: string; script_material_id: string; timeline_material_id: string; estimated_gpu_minutes: number; task_count: number; summary: string;
  } {
    if (Object.values(proposedIds).some((id) => !/^director-(script|image|timeline)-[0-9a-f-]{36}$/i.test(id)) || new Set(Object.values(proposedIds)).size !== 3) throw new PlatformError("VALIDATION_FAILED", "导演提案节点 ID 不合法", "重新生成提案。", 400);
    const graph = this.graph.getGraph(projectId);
    const director = graph.nodes.find((node) => node.id === directorNodeId);
    if (!director || director.kind !== "agent" || director.params.type_id !== "agent.director") throw new PlatformError("GRAPH_NODE_NOT_FOUND", "总控导演节点不存在", "选择有效导演节点。", 404);
    if (Object.values(proposedIds).some((id) => graph.nodes.some((node) => node.id === id))) throw new PlatformError("GRAPH_CONFLICT", "导演提案节点已存在", "重新预览提案。", 409);
    const planId = this.outputMaterial(graph, directorNodeId, "plan");
    const scriptId = this.outputMaterial(graph, directorNodeId, "script");
    const timelineId = this.outputMaterial(graph, directorNodeId, "timeline");
    const plan = JSON.parse(this.runtime.readMaterialV2Bytes(planId).bytes.toString("utf8")) as { visual_prompt: string; estimated_total_gpu_minutes: number; tasks: unknown[]; executed_subtasks: unknown[] };
    const timeline = JSON.parse(this.runtime.readMaterialV2Bytes(timelineId).bytes.toString("utf8")) as { title: string; tracks: unknown[]; duration_seconds: number };
    const script = this.runtime.readMaterialV2Bytes(scriptId).bytes.toString("utf8");
    if (!plan.visual_prompt || !Array.isArray(plan.tasks) || !plan.executed_subtasks?.length || !Array.isArray(timeline.tracks) || !script.trim()) throw new PlatformError("GRAPH_INVALID", "导演产物缺少有效提案数据", "重新运行导演节点。", 422);
    const source = { source_director_node_id: directorNodeId, source_plan_material_id: planId, source_script_material_id: scriptId, source_timeline_material_id: timelineId };
    const proposedNodes: GraphNode[] = [
      { id: proposedIds.script, kind: "material", title: `${timeline.title} · 导演剧本`, material_id: scriptId, params: { type_id: "material.text", mime: "text/markdown", text: script, text_format: "markdown", ...source }, ports: [{ name: "text", kind: "scalar.text", direction: "out", required: false }] },
      { id: proposedIds.image, kind: "material", title: `${timeline.title} · 首帧提案`, params: { type_id: "material.image", mode: "text_to_image", profile_ref: "krea.turbo", preferred_backend: "comfyui", prompt: plan.visual_prompt, width: 512, height: 512, ...source }, ports: [{ name: "image", kind: "material.image", direction: "out", required: false }] },
      { id: proposedIds.timeline, kind: "assembly", title: `${timeline.title} · 导演时间线草案`, params: { type_id: "creative.timeline", tracks: timeline.tracks, draft_requires_video: true, ...source }, ports: [{ name: "video", kind: "material.video", direction: "in", required: false }, { name: "audio", kind: "material.audio", direction: "in", required: false }, { name: "subtitle", kind: "material.subtitle", direction: "in", required: false }, { name: "timeline", kind: "material.timeline", direction: "out", required: false }, { name: "video", kind: "material.video", direction: "out", required: false }] },
    ];
    const previewToken = createHash("sha256").update(JSON.stringify({ projectId, directorNodeId, proposedIds, revision: graph.revision, planId, scriptId, timelineId, proposedNodes })).digest("hex");
    return { base_revision: graph.revision, preview_token: previewToken, proposed_nodes: proposedNodes, plan_material_id: planId, script_material_id: scriptId, timeline_material_id: timelineId, estimated_gpu_minutes: plan.estimated_total_gpu_minutes, task_count: plan.tasks.length, summary: `拟新增剧本文本、真实文生图首帧节点、可编辑时间线草案各 1 个；已有节点不修改。编剧子任务已完成；图片、视频、质检需在应用后执行。预计 GPU ${plan.estimated_total_gpu_minutes} 分钟，仅为估算。` };
  }

  applyDirectorProposal(projectId: string, directorNodeId: string, request: { proposed_node_ids: { script: string; image: string; timeline: string }; base_revision: number; preview_token: string; confirmed: boolean }): { revision: number; node_ids: string[]; script_material_id: string; plan_material_id: string } {
    if (request.confirmed !== true) throw new PlatformError("VALIDATION_FAILED", "须先审阅并确认导演提案", "在提案预览中确认应用。", 400);
    const preview = this.previewDirectorProposal(projectId, directorNodeId, request.proposed_node_ids);
    if (request.base_revision !== preview.base_revision || request.preview_token !== preview.preview_token) throw new PlatformError("GRAPH_CONFLICT", "导演提案已过期", "重新预览当前画布变更。", 409);
    const updated = this.graph.applyGraphPatch(projectId, { base_revision: preview.base_revision, note: "确认应用总控导演提案", ops: preview.proposed_nodes.map((node) => ({ op: "add_node", node })) });
    return { revision: updated.revision, node_ids: preview.proposed_nodes.map((node) => node.id), script_material_id: preview.script_material_id, plan_material_id: preview.plan_material_id };
  }

  getRun(nodeRunId: string): NodeRunRow {
    const row = this.store.db.prepare(`SELECT * FROM graph_node_runs WHERE node_run_id=?`).get(nodeRunId) as NodeRunRow | undefined;
    if (!row) throw new PlatformError("TASK_NOT_FOUND", `节点运行 ${nodeRunId} 不存在`, "使用真实返回的 node_run_id。", 404);
    return row;
  }

  private gateInputs(projectId: string, nodeId: string): { node: GraphNode; inputs: Record<string, PortMaterial>; report: JudgeGateReport } {
    const graph = this.graph.getGraph(projectId);
    const node = graph.nodes.find((entry) => entry.id === nodeId);
    if (!node || node.kind !== "stage_gate" || node.params.type_id !== "stage_gate.review") throw new PlatformError("GRAPH_NODE_NOT_FOUND", "质检门禁节点不存在", "选择有效的质检门禁节点。", 404);
    const inputs = this.collectInputs(graph, node);
    const candidate = inputs.candidate;
    const reportAsset = inputs.report;
    if (!candidate || !reportAsset) throw new PlatformError("PAUSE_MISSING_MATERIAL", "质检门禁缺少候选素材或 Judge 报告", "连接两个必填端口。", 422);
    if (!/^(image|video|audio)\//.test(candidate.mime_type)) throw new PlatformError("GRAPH_INVALID", "质检门禁只放行图片、视频或音频", "连接真实媒体素材。", 422);
    if (reportAsset.mime_type !== "application/vnd.acp.judge+json") throw new PlatformError("GRAPH_INVALID", "报告不是 Judge 的结构化产物", "连接 Judge 的 verdict 输出。", 422);
    const descriptor = this.runtime.getMaterialV2(reportAsset.material_id);
    const judgeRunId = String(descriptor.metadata_json?.node_run_id ?? "");
    const judgeRun = this.store.db.prepare(`SELECT * FROM graph_node_runs WHERE node_run_id=? AND project_id=? AND status='succeeded'`).get(judgeRunId, projectId) as NodeRunRow | undefined;
    const judgeOutputs = judgeRun ? JSON.parse(judgeRun.outputs_json) as Record<string, string> : {};
    const judgeInputs = judgeRun ? JSON.parse(judgeRun.inputs_json) as Record<string, string> : {};
    const judgeNode = graph.nodes.find((entry) => entry.id === judgeRun?.node_id);
    if (descriptor.project_id !== projectId || descriptor.metadata_json?.type_id !== "agent.judge" || descriptor.metadata_json?.output_port !== "verdict" || !judgeRun || judgeOutputs.verdict !== reportAsset.material_id || judgeInputs.candidate !== candidate.material_id || judgeNode?.kind !== "agent" || judgeNode.params.type_id !== "agent.judge") throw new PlatformError("GRAPH_INVALID", "报告缺少本项目 Judge 真实执行来源", "使用当前项目 Judge 节点的真实报告。", 422);
    let report: JudgeGateReport;
    try { report = JSON.parse(reportAsset.bytes.toString("utf8")) as JudgeGateReport; }
    catch { throw new PlatformError("GRAPH_INVALID", "Judge 报告 JSON 无法解析", "重新执行 Judge。", 422); }
    const actualHash = createHash("sha256").update(candidate.bytes).digest("hex");
    if (report.candidate_material_id !== candidate.material_id || report.candidate_sha256 !== actualHash) throw new PlatformError("GRAPH_INVALID", "报告与当前候选素材不匹配", "让 Judge 重新评估当前素材。", 422);
    if (!Number.isFinite(report.score) || report.score < 0 || report.score > 100 || !["pass", "review", "fail"].includes(report.verdict) || !report.summary) throw new PlatformError("GRAPH_INVALID", "Judge 报告缺少有效评分或结论", "重新执行 Judge。", 422);
    return { node, inputs, report };
  }

  resolveGate(projectId: string, nodeId: string, request: { report_material_id: string; candidate_material_id: string; decision: "approve" | "reject"; reason: string; confirmed: boolean }): { review_id: string; decision: string; report_material_id: string; candidate_material_id: string } {
    this.runtime.assertProjectWritable(projectId);
    if (request.confirmed !== true) throw new PlatformError("VALIDATION_FAILED", "须确认人工审核决定", "在门禁面板确认后重试。", 400);
    if (!["approve", "reject"].includes(request.decision) || !request.reason?.trim()) throw new PlatformError("VALIDATION_FAILED", "人工审核须写明决定和理由", "填写审核依据。", 400);
    const { inputs } = this.gateInputs(projectId, nodeId);
    if (request.report_material_id !== inputs.report!.material_id || request.candidate_material_id !== inputs.candidate!.material_id) throw new PlatformError("GRAPH_CONFLICT", "审核依据已变化", "重新查看当前报告和候选素材。", 409);
    const reviewId = `gate_review_${randomUUID()}`;
    this.store.db.prepare(`INSERT INTO graph_gate_reviews VALUES (?,?,?,?,?,?,?,?)`).run(reviewId, projectId, nodeId, inputs.report!.material_id, inputs.candidate!.material_id, request.decision, request.reason.trim(), new Date().toISOString());
    return { review_id: reviewId, decision: request.decision, report_material_id: request.report_material_id, candidate_material_id: request.candidate_material_id };
  }

  applyStylistChoice(projectId: string, nodeId: string, request: { output_port: string; material_id: string; confirmed: boolean }): { selection_id: string; subject_id: string; subject_version: number; material_id: string } {
    this.runtime.assertProjectWritable(projectId);
    if (request.confirmed !== true) throw new PlatformError("VALIDATION_FAILED", "须确认选中的造型方案", "审阅方案图片后确认应用。", 400);
    if (!["outfit_1", "outfit_2", "hair_1", "hair_2"].includes(request.output_port)) throw new PlatformError("VALIDATION_FAILED", "造型方案端口无效", "选择当前批次的服装或发型方案。", 400);
    const graph = this.graph.getGraph(projectId);
    const node = graph.nodes.find((entry) => entry.id === nodeId);
    if (!node || node.kind !== "agent" || node.params.type_id !== "agent.stylist") throw new PlatformError("GRAPH_NODE_NOT_FOUND", "造型总监节点不存在", "选择有效节点。", 404);
    const subjectId = String(node.params.subject_id ?? "").trim();
    if (!subjectId) throw new PlatformError("PAUSE_MISSING_MATERIAL", "造型节点尚未绑定主体", "在手动配置中选择主体。", 422);
    const materialId = this.outputMaterial(graph, nodeId, request.output_port);
    if (request.material_id !== materialId) throw new PlatformError("GRAPH_CONFLICT", "造型方案已变化", "重新查看当前方案后选择。", 409);
    const sourceRun = this.selectedRun(graph, node);
    if (!sourceRun) throw new PlatformError("TASK_NOT_RUNNABLE", "造型方案无真实运行记录", "重新执行造型总监。", 422);
    const source = this.runtime.getMaterialV2(materialId);
    if (source.mime_type !== "image/png" || source.metadata_json?.node_run_id !== sourceRun.node_run_id || source.metadata_json?.subject_id !== subjectId || source.metadata_json?.cli_prompt_id == null || source.metadata_json?.variant_type !== (request.output_port.startsWith("outfit_") ? "costume" : "hairstyle")) throw new PlatformError("GRAPH_INVALID", "造型图片缺少真实模型来源或主体关联", "重新执行造型总监。", 422);
    const current = this.subjects.getSubject(subjectId);
    const category = request.output_port.startsWith("outfit_") ? "outfit_" : "hair_";
    const previous = this.store.db.prepare(`SELECT material_id FROM graph_stylist_selections WHERE subject_id=? AND output_port LIKE ?`).all(subjectId, `${category}%`) as Array<{ material_id: string }>;
    const replacedIds = new Set(previous.map((entry) => entry.material_id));
    const nextMaterials = [...current.material_ids.filter((id) => !replacedIds.has(id) && id !== materialId), materialId];
    const traitPrefix = `造型:${category}`;
    const nextTraits = [...current.traits.filter((trait) => !trait.startsWith(traitPrefix) && !(trait.startsWith("造型:") && trait.includes(`:${category}`))), `${traitPrefix}${nodeId}:${request.output_port}:${String(source.metadata_json.variant_name ?? "已选方案")}`];
    const updated = this.subjects.updateSubject(subjectId, { material_ids: nextMaterials, traits: nextTraits });
    const selectionId = `stylist_selection_${randomUUID()}`;
    this.store.db.prepare(`INSERT INTO graph_stylist_selections VALUES (?,?,?,?,?,?,?,?,?,?)`).run(selectionId, projectId, nodeId, subjectId, sourceRun.node_run_id, request.output_port, materialId, current.version, updated.version, new Date().toISOString());
    return { selection_id: selectionId, subject_id: subjectId, subject_version: updated.version, material_id: materialId };
  }

  private executeQualityGate(projectId: string, node: GraphNode, inputs: Record<string, PortMaterial>): NodeOutputs {
    const { report } = this.gateInputs(projectId, node.id);
    const review = this.store.db.prepare(`SELECT review_id, decision, reason, created_at FROM graph_gate_reviews WHERE project_id=? AND node_id=? AND report_material_id=? AND candidate_material_id=? ORDER BY rowid DESC LIMIT 1`)
      .get(projectId, node.id, inputs.report!.material_id, inputs.candidate!.material_id) as GateReview | undefined;
    return evaluateQualityGate(node, inputs, report, review);
  }

  getLatestRun(projectId: string, nodeId: string): { node_run_id: string; status: string; outputs: Record<string, string>; stale: boolean } | null {
    const graph = this.graph.getGraph(projectId);
    const node = graph.nodes.find((entry) => entry.id === nodeId);
    if (!node) return null;
    const row = this.selectedRun(graph, node) ?? this.latest(projectId, nodeId);
    if (!row) return null;
    const outputs = JSON.parse(row.outputs_json) as Record<string, string>;
    let stale = false;
    try {
      const firstPort = Object.keys(outputs)[0];
      if (!firstPort) stale = true;
      else this.outputMaterial(graph, nodeId, firstPort);
    } catch {
      stale = true;
    }
    return { node_run_id: row.node_run_id, status: row.status, outputs, stale };
  }

  private outputMaterial(graph: ProjectGraph, nodeId: string, port: string, visiting = new Set<string>()): string {
    if (visiting.has(nodeId)) throw new PlatformError("GRAPH_INVALID", `节点 ${nodeId} 存在循环依赖`, "断开执行环路。", 422);
    visiting.add(nodeId);
    const node = graph.nodes.find((entry) => entry.id === nodeId);
    if (!node) throw new PlatformError("GRAPH_NODE_NOT_FOUND", `上游节点 ${nodeId} 不存在`, "重新连接有效节点。", 404);
    const declared = node.ports.find((entry) => entry.name === port && entry.direction === "out");
    if (!declared) throw new PlatformError("GRAPH_INVALID", `上游 ${node.title} 没有输出端口 ${port}`, "检查连线端口。", 422);
    if (node.kind === "material" && routeNodeExecution(node).family !== "generation") {
      return projectMaterialReferenceId(node, graph.project_id, this.runtime);
    }
    const selected = node.kind === "stage_gate" ? "" : String(node.params.selected_result_material_id ?? "");
    const last = this.selectedRun(graph, node);
    if (!last || (!selected && last.node_hash !== this.fingerprint(node))) {
      throw new PlatformError("TASK_NOT_RUNNABLE", `${node.title} 尚无与当前参数匹配的成功产物`, "先运行上游节点。", 422);
    }
    const priorInputs = JSON.parse(last.inputs_json) as Record<string, string>;
    if (!selected) {
      const currentInputs: Record<string, string> = {};
      for (const edge of graph.edges.filter((entry) => entry.to_node === nodeId)) {
        currentInputs[edge.to_port] = this.outputMaterial(graph, edge.from_node, edge.from_port, new Set(visiting));
      }
      for (const port of node.ports.filter((entry) => entry.direction === "in" && !currentInputs[entry.name])) {
        const fallback = this.subjectMediaInput(node, port.name);
        if (fallback) currentInputs[port.name] = fallback.material_id;
      }
      if (node.kind === "assembly" && node.params.type_id === "creative.timeline") {
        for (const { key, materialId } of timelineClipMaterialIds(node)) currentInputs[key] = materialId;
      }
      if (node.kind === "subject" && node.params.type_id === "subject.profile") {
        for (const { key, materialId } of subjectReferenceIds(node, this.subjects)) currentInputs[key] = materialId;
      }
      if (node.params.creative_dossier_material_id) currentInputs.creative_dossier = String(node.params.creative_dossier_material_id);
      const candidateInput = readSimpleMusicCandidateInput(this.runtime, graph.project_id, node);
      if (candidateInput) currentInputs.music_candidate_input = candidateInput.material_id;
      const keys = new Set([...Object.keys(priorInputs), ...Object.keys(currentInputs)]);
      if ([...keys].some((key) => priorInputs[key] !== currentInputs[key])) {
        throw new PlatformError("TASK_NOT_RUNNABLE", `${node.title} 的上游素材已变化，旧结果已失效`, "重新运行上游节点。", 422);
      }
    }
    const outputs = JSON.parse(last.outputs_json) as Record<string, string>;
    const materialId = outputs[port];
    if (!materialId) throw new PlatformError("TASK_NOT_RUNNABLE", `${node.title} 本次运行没有生成 ${port}`, "检查产物数量和输出端口。", 422);
    return materialId;
  }

  private subjectMediaInput(node: GraphNode, portName: string): PortMaterial | null {
    const generatedFromSubject = node.params.subject_id &&
      ((node.params.type_id === "material.image" && ["image_to_image", "image_edit"].includes(String(node.params.mode ?? "")) && portName === "image") ||
       (node.params.type_id === "material.video" && node.params.mode === "first_frame_to_video" && portName === "first_frame"));
    if (!generatedFromSubject) return null;
    const subject = resolveSubjectSnapshot(node, this.subjects);
    for (const materialId of [subject.cover_material_id, ...subject.material_ids]) {
      if (!materialId) continue;
      const asset = this.runtime.readMaterialV2Bytes(materialId);
      if (asset.mime.startsWith("image/")) return { material_id: materialId, mime_type: asset.mime, bytes: asset.bytes };
    }
    return null;
  }

  private collectInputs(graph: ProjectGraph, node: GraphNode, admitNewMusic = true): Record<string, PortMaterial> {
    const collected: Record<string, PortMaterial> = {};
    for (const port of node.ports.filter((entry) => entry.direction === "in")) {
      const edges = graph.edges.filter((edge) => edge.to_node === node.id && edge.to_port === port.name);
      if (edges.length > 1) throw new PlatformError("GRAPH_INVALID", `${node.title}.${port.name} 只能连接一个执行输入`, "断开多余的连线。", 422);
      if (edges.length === 0) {
        const subjectInput = this.subjectMediaInput(node, port.name);
        if (subjectInput) { collected[port.name] = subjectInput; continue; }
        if (node.kind === "workflow" && String(node.params.workflow_id ?? "")) {
          const workflow = this.workflows.getWorkflow(graph.project_id, String(node.params.workflow_id), node.params.workflow_revision === undefined ? undefined : Number(node.params.workflow_revision));
          if (hasWorkflowInputValue(node, workflow.io_schema, port.name)) continue;
        }
        if (port.required) throw new PlatformError("PAUSE_MISSING_MATERIAL", `${node.title} 缺少必填输入 ${port.name}`, "连接对应类型的输入端口。", 422);
        continue;
      }
      const edge = edges[0]!;
      const materialId = this.outputMaterial(graph, edge.from_node, edge.from_port);
      const asset = this.runtime.readMaterialV2Bytes(materialId);
      const type = expectedMaterialType(port.kind);
      if (type && !materialMimeMatches(asset.mime, type)) {
        throw new PlatformError("GRAPH_INVALID", `${port.name} 要求 ${type}，实际是 ${asset.mime}`, "连接类型正确的真实素材。", 422);
      }
      collected[port.name] = { material_id: materialId, mime_type: asset.mime, bytes: asset.bytes };
    }
    if (node.kind === "assembly" && node.params.type_id === "creative.timeline") {
      for (const { key, materialId } of timelineClipMaterialIds(node)) {
        const asset = this.runtime.readMaterialV2Bytes(materialId);
        collected[key] = { material_id: materialId, mime_type: asset.mime, bytes: asset.bytes };
      }
    }
    if (node.kind === "subject" && node.params.type_id === "subject.profile") {
      for (const { key, materialId } of subjectReferenceIds(node, this.subjects)) {
        const asset = this.runtime.readMaterialV2Bytes(materialId);
        collected[key] = { material_id: materialId, mime_type: asset.mime, bytes: asset.bytes };
      }
    }
    const candidateInput = readSimpleMusicCandidateInput(this.runtime, graph.project_id, node);
    if (candidateInput) collected.music_candidate_input = candidateInput;
    if (node.params.creative_dossier_material_id) {
      const id = String(node.params.creative_dossier_material_id);
      if (collected.creative_dossier && collected.creative_dossier.material_id !== id) throw new PlatformError('GRAPH_CONFLICT', '创作档案连线与显式引用不一致', '绑定同一份实际档案。', 409);
      const m = this.runtime.getMaterialV2(id);
      if (m.project_id !== graph.project_id) throw new PlatformError('GRAPH_CONFLICT', '创作档案不属于当前项目', '登记本项目实际创作档案。', 409);
      const bytes = this.runtime.readMaterialV2Bytes(id);
      collected.creative_dossier = { material_id: id, bytes: bytes.bytes, mime_type: bytes.mime };
    }
    if (collected.creative_dossier && this.runtime.getMaterialV2(collected.creative_dossier.material_id).project_id !== graph.project_id)
      throw new PlatformError('GRAPH_CONFLICT', '创作档案不属于当前项目', '登记本项目实际创作档案。', 409);
    const workflow = node.kind === 'workflow' && node.params.workflow_id
      ? this.workflows.getWorkflow(graph.project_id, String(node.params.workflow_id), node.params.workflow_revision === undefined ? undefined : Number(node.params.workflow_revision)) : undefined;
    // Recovery pins the original input IDs and bytes; current creative rules only admit new generation.
    if (admitNewMusic) requireMusicNodeCreative(node, collected, workflow, planBundleDossierLineage(this.runtime, graph.project_id, collected.plan_bundle));
    return collected;
  }

  async run(projectId: string, nodeId: string, options: { confirm_publish?: boolean; retry_distribution_run_id?: string; retry_platforms?: string[]; randomize_seed?: boolean; job_id?: string } = {}, batchIndex: number | null = null): Promise<{ node_run_id: string; status: string; graph_revision: number; inputs: Record<string, string>; outputs: Record<string, string> }> {
    this.runtime.assertProjectWritable(projectId);
    const stored = this.graph.getGraph(projectId);
    const graph = { ...stored, nodes: stored.nodes.map(normalizeCanonicalGraphNode) };
    const node = graph.nodes.find((entry) => entry.id === nodeId);
    if (!node) throw new PlatformError("GRAPH_NODE_NOT_FOUND", `节点 ${nodeId} 不存在`, "刷新画布后重试。", 404);
    const executionRoute = this.executionRoute(projectId, node);
    const generatedMedia = executionRoute.family === "generation";
    const generatedAudio = generatedMedia && node.params.type_id === "material.audio";
    const cloudWorkflow = node.kind === "workflow" && nodeExecutionBackend(node) === "runninghub";
    const batchable = executionRoute.batchable;
    if (batchIndex === null && batchable) {
      const count = executionRoute.expected_run_count;
      if (count > 1) {
        let last: Awaited<ReturnType<GraphNodeExecutor["run"]>> | undefined;
        for (let index = 0; index < count; index += 1) last = await this.run(projectId, nodeId, options, index);
        return last!;
      }
    }
    const typeId = String(node.params.type_id ?? "");
    const aiImageTool = typeId === "tool.image.inpaint" || typeId === "tool.image.outpaint";
    const isTimeline = executionRoute.family === "timeline";
    const isSubject = executionRoute.family === "subject";
    const isWriter = executionRoute.family === "agent.writer";
    const isJudge = executionRoute.family === "agent.judge";
    const isStylist = executionRoute.family === "agent.stylist";
    const isDirector = executionRoute.family === "agent.director";
    const isBrowser = executionRoute.family === "agent.browser";
    const isGate = executionRoute.family === "gate";
    const isDelivery = executionRoute.family === "delivery";
    validateRunnableRoute(node, executionRoute);
    this.validateMusicBackend(projectId, node);
    const inputs = this.collectInputs(graph, node);
    const inputIds = Object.fromEntries(Object.entries(inputs).map(([port, entry]) => [port, entry.material_id]));
    // A restarted graph call may have left a provider WorkItem behind. Reuse its
    // exact idempotency key when the graph and input snapshot still match; this
    // commits an already-paid result without submitting another provider task.
    let preProviderParent:NodeRunRow|undefined,providerContinueParent:NodeRunRow|undefined;
    const providerContinueEvent=typeId==='tool.sop.stage_producer'&&options.job_id?this.store.db.prepare("SELECT payload_json FROM graph_job_events WHERE job_id=? AND type='sop_provider_continue_rearmed' ORDER BY seq DESC LIMIT 1").get(options.job_id):null;
    const verifyProviderContinue=()=>{
      const record=providerContinueEvent?JSON.parse(String(providerContinueEvent.payload_json)):null,parent=record?this.store.db.prepare('SELECT * FROM graph_node_runs WHERE node_run_id=?').get(record.parent_node_run_id) as NodeRunRow|undefined:undefined;
      const child=record?this.store.db.prepare('SELECT * FROM drama_sop_cloud_tasks WHERE child_run_id=?').get(record.request?.child_run_id):null,receipt=child?this.providerReceipts.get(String(child.child_run_id)):null;
      if(!record||record.schema!=='acp-sop-provider-continue-v1'||record.project_id!==projectId||record.request.graph_job_id!==options.job_id||!parent||parent.status!=='failed'||parent.project_id!==projectId||parent.node_id!==nodeId||parent.graph_revision!==graph.revision||parent.node_hash!==this.fingerprint(node)||snapshotHash(JSON.parse(parent.inputs_json))!==snapshotHash(inputIds)||snapshotHash(JSON.parse(parent.outputs_json))!==snapshotHash({})||child?.state!=='succeeded'||child.parent_node_run_id!==parent.node_run_id||child.graph_job_id!==options.job_id||child.execution_id!==record.execution_id||child.request_sha256!==record.request.request_sha256||child.provider_request_sha256!==record.request.provider_request_sha256||child.provider_task_id!==record.request.external_task_id||receipt?.state!=='succeeded'||receipt.external_task_id!==record.request.external_task_id||receipt.request_hash!==record.request.provider_request_sha256)throw Error('SOP_PROVIDER_ORIGINAL_PARENT_CONTINUE_DENIED');
      const existing=this.store.db.prepare('SELECT child_run_id,state FROM drama_sop_cloud_tasks WHERE graph_job_id=? ORDER BY child_run_id').all(options.job_id!);if(!Array.isArray(record.existing_children)||snapshotHash(existing.map(r=>r.child_run_id))!==snapshotHash([...record.existing_children].sort())||existing.some(r=>r.state!=='succeeded'))throw Error('SOP_PROVIDER_CONTINUE_EXISTING_CLOSURE_CHANGED');for(const row of existing)verifySopCloudTaskSource(this.store.db,this.runtime as any,String(row.child_run_id));
      return parent;
    };
    if(providerContinueEvent)providerContinueParent=verifyProviderContinue();
    if(!providerContinueParent&&typeId==='tool.sop.stage_producer'&&options.job_id){
      const event=this.store.db.prepare("SELECT payload_json FROM graph_job_events WHERE job_id=? AND type='sop_pre_provider_rearmed'").get(options.job_id);
      if(event){const repair=JSON.parse(String(event.payload_json)),child=this.store.db.prepare('SELECT * FROM drama_sop_cloud_tasks WHERE child_run_id=?').get(repair.request?.child_run_id);const parent=this.store.db.prepare('SELECT * FROM graph_node_runs WHERE node_run_id=?').get(repair.parent_node_run_id) as NodeRunRow|undefined;
        if(repair.schema!=='acp-sop-pre-provider-repair-v1'||repair.project_id!==projectId||repair.request.graph_job_id!==options.job_id||!parent||parent.project_id!==projectId||parent.node_id!==nodeId||parent.status!=='failed'||parent.graph_revision!==graph.revision||parent.node_hash!==this.fingerprint(node)||snapshotHash(JSON.parse(parent.inputs_json))!==snapshotHash(inputIds)||child?.parent_node_run_id!==parent.node_run_id||child.graph_job_id!==options.job_id||child.request_sha256!==repair.request.request_sha256||child.state!=='prepared'||child.provider_request_sha256!==null||child.provider_task_id!==null||this.providerReceipts.get(String(child.child_run_id)))throw new Error('SOP_PRE_PROVIDER_ORIGINAL_PARENT_REPLAY_DENIED');
        preProviderParent=parent;
      }
    }
    const previous = providerContinueParent??preProviderParent??((cloudWorkflow || node.kind === "pipeline" || aiImageTool || (generatedMedia && !generatedAudio)) && batchIndex === null
      ? this.store.db.prepare(`SELECT * FROM graph_node_runs WHERE project_id=? AND node_id=? AND graph_revision=? AND node_hash=? ORDER BY rowid DESC LIMIT 1`)
        .get(projectId, nodeId, graph.revision, this.fingerprint(node)) as NodeRunRow | undefined
      : undefined);
    if (previous?.status === "running") {
      const backend = nodeExecutionBackend(node);
      const localGeneration = (node.kind === "pipeline" || aiImageTool || (generatedMedia && !generatedAudio)) &&
        backend === "comfyui";
      if (!localGeneration || !this.activeRunIds.has(previous.node_run_id)) {
        throw new PlatformError("RUNTIME_BUSY", "该节点已有一次生成正在运行", "等待现有生成结束。", 409);
      }
      const oldWorkItem = this.store.getWorkItemByIdempotency(`graph_${previous.node_run_id}`);
      if (oldWorkItem && oldWorkItem.project_id !== projectId) {
        throw new PlatformError("GRAPH_CONFLICT", "运行记录的项目归属不一致", "刷新画布后重试。", 409);
      }
      if (oldWorkItem && ["unknown", "reconciling"].includes(oldWorkItem.status)) {
        throw new PlatformError("RUNTIME_BUSY", "上次任务正在对账", "等待对账结束后再运行。", 409);
      }
      this.preemptedRunIds.add(previous.node_run_id);
      if (oldWorkItem && ["queued", "running", "inspecting"].includes(oldWorkItem.status)) {
        this.runtime.cancelWorkItem(oldWorkItem.workitem_id, "preempted_by_foreground_run");
      }
      this.store.db.prepare(`UPDATE graph_node_runs SET status='canceled', error_json=?, finished_at=? WHERE node_run_id=? AND status='running'`)
        .run(JSON.stringify({ code: "TASK_NOT_RUNNABLE", message: "已由新的本地运行中断" }), new Date().toISOString(), previous.node_run_id);
    }
    const previousWorkItem = previous?.status === "failed" && JSON.stringify(inputIds) === previous.inputs_json
      ? this.store.getWorkItemByIdempotency(`graph_${previous.node_run_id}`)
      : undefined;
    const previousProviderTask = cloudWorkflow && previous?.status === "failed" && JSON.stringify(inputIds) === previous.inputs_json
      ? this.providerReceipts.get(previous.node_run_id) : null;
    if (previousProviderTask && ["submitting", "submitted", "unknown"].includes(previousProviderTask.state)) {
      throw new PlatformError("TASK_NOT_RUNNABLE", "原云端工作流尚在执行或提交对账中，不能重复提交", "查询原 external_task_id，待真实任务状态明确后再运行。", 409);
    }
    if (previousWorkItem?.project_id === projectId && ["queued", "running", "unknown", "reconciling", "inspecting"].includes(previousWorkItem.status)) {
      const previousInputs = JSON.parse(previousWorkItem.inputs_json) as Record<string, unknown>;
      if (!executionRoute.foreground_local || previousInputs.preferred_backend !== "comfyui") {
        throw new PlatformError("TASK_NOT_RUNNABLE", "上次生成任务仍在运行或对账，不能再次提交", "等待原任务完成后重试；可在运行历史查看外部任务状态。", 409);
      }
      // A fresh foreground local run is allowed while an interrupted old run
      // reconciles. Never reuse its provider id or claim an unknown task canceled.
      if (["queued", "running", "inspecting"].includes(previousWorkItem.status)) {
        this.runtime.cancelWorkItem(previousWorkItem.workitem_id, "preempted_by_foreground_run");
        this.store.db.prepare("UPDATE graph_node_runs SET status='canceled',error_json=?,finished_at=? WHERE node_run_id=? AND status='failed'")
          .run(JSON.stringify({ code: "TASK_NOT_RUNNABLE", message: "已由新的本地运行中断" }), new Date().toISOString(), previous!.node_run_id);
      }
    }
    const resume = previous && !options.randomize_seed && (Boolean(providerContinueParent)||Boolean(preProviderParent)||(previousWorkItem?.project_id === projectId && previousWorkItem.status === "succeeded") || previousProviderTask?.state === "succeeded");
    const runId = resume ? previous.node_run_id : `node_run_${randomUUID()}`;
    const now = new Date().toISOString();
    if (this.activeRunIds.has(runId)) throw new PlatformError("RUNTIME_BUSY", "原生成结果正在恢复", "等待当前恢复完成。", 409);
    this.store.transaction(() => {
      if(providerContinueParent&&verifyProviderContinue().node_run_id!==runId)throw Error('SOP_PROVIDER_ORIGINAL_PARENT_CONTINUE_DENIED');
      this.runtime.assertProjectWritable(projectId);
      if(preProviderParent){
        const event=this.store.db.prepare("SELECT payload_json FROM graph_job_events WHERE job_id=? AND type='sop_pre_provider_rearmed'").get(options.job_id!);
        const repair=event?JSON.parse(String(event.payload_json)):null;
        const child=repair?this.store.db.prepare('SELECT * FROM drama_sop_cloud_tasks WHERE child_run_id=?').get(repair.request.child_run_id):null;
        if(!repair||repair.parent_node_run_id!==runId||repair.project_id!==projectId||child?.parent_node_run_id!==runId||child.graph_job_id!==options.job_id||child.state!=='prepared'||child.request_sha256!==repair.request.request_sha256||child.provider_request_sha256!==null||child.provider_task_id!==null||this.providerReceipts.get(String(child.child_run_id)))throw new Error('SOP_PRE_PROVIDER_ORIGINAL_PARENT_REPLAY_DENIED');
      }
      if (options.job_id) {
        const job = this.store.db.prepare("SELECT project_id,node_id,status,run_ids_json FROM graph_jobs WHERE job_id=?").get(options.job_id) as
          { project_id: string; node_id: string; status: string; run_ids_json: string } | undefined;
        if (!job || job.project_id !== projectId || job.node_id !== nodeId || job.status !== "running") {
          throw new PlatformError("TASK_NOT_RUNNABLE", "图任务已取消或归属不匹配", "查看 Job 状态后重试。", 409);
        }
        const ids = JSON.parse(job.run_ids_json) as string[];
        if (!ids.includes(runId)) ids.push(runId);
        this.store.db.prepare("UPDATE graph_jobs SET run_ids_json=?,updated_at=? WHERE job_id=? AND status='running'")
          .run(JSON.stringify(ids), now, options.job_id);
      }
      if (resume) {
        if (this.store.db.prepare(`UPDATE graph_node_runs SET status='running', error_json=NULL, finished_at=NULL WHERE node_run_id=? AND status='failed'`).run(runId).changes !== 1) {
          throw new PlatformError("RUNTIME_BUSY", "原生成结果正在恢复", "等待当前恢复完成。", 409);
        }
      } else {
        this.store.db.prepare(`INSERT INTO graph_node_runs VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
          .run(runId, projectId, nodeId, graph.revision, this.fingerprint(node), "running", JSON.stringify(inputIds), "{}", null, now, null);
      }
    });
    recordExecutionProgress(this.store, `node:${runId}`, {stage:"preparing"});
    this.activeRunIds.add(runId);
    let directGpuRun: ReturnType<RuntimeService["beginDirectLocalGpuRun"]> | null = null;
    try {
      if (executionRoute.direct_gpu) {
        // A direct GPU node that is not a foreground run (a workspace candidate on a local inline binding) queues for the GPU instead of preempting.
        directGpuRun = this.runtime.beginDirectLocalGpuRun(runId, () => this.preemptedRunIds.add(runId), { queued: !executionRoute.foreground_local });
      }
      this.assertNotPreempted(runId);
      const generated = node.kind === "workflow"
        ? nodeExecutionBackend(node) === "runninghub"
          ? await this.cloudWorkflowRunner.run(projectId, node, inputs, runId)
          : await this.workflowRunner.run(projectId, node, inputs, runId, directGpuRun?.signal)
        : typeId === "tool.sop.stage_producer"
          ? await this.executeSopProducer(projectId, node, options.job_id, runId, inputs)
        : isWriter
          ? await this.agentExecutor.executeWriterAgent(projectId, node, inputs)
        : isJudge
          ? await this.agentExecutor.executeJudgeAgent(projectId, node, inputs, runId)
        : isStylist
          ? await this.agentExecutor.executeStylistAgent(projectId, node, inputs, runId, directGpuRun?.signal)
        : isDirector
          ? await this.agentExecutor.executeDirectorAgent(projectId, node, inputs)
        : isBrowser
          ? await this.agentExecutor.executeBrowserAgent(node, inputs)
        : isGate
          ? this.executeQualityGate(projectId, node, inputs)
        : isDelivery
          ? await this.deliveryExecutor.executeDistribution(projectId, node, inputs, options)
        : isTimeline
          ? await renderTimeline(node, inputs, runId, activity=>recordExecutionProgress(this.store,`node:${runId}`,activity))
        : isSubject
          ? executeSubjectProfile(node, this.subjects)
        : generatedAudio
          ? node.params.mode === "music"
            ? await this.mediaExecutor.executeMusic(
                (options.randomize_seed || batchIndex !== null) && node.params.seed === undefined
                  ? { ...node, params: { ...node.params, seed: randomInt(0, 2 ** 32 - 4) } }
                  : node,
                inputs,
                runId,
                directGpuRun?.signal,
              )
            : await this.mediaExecutor.executeSpeech(node, inputs)
        : node.kind === "pipeline" || generatedMedia
          ? await this.mediaExecutor.executePipeline(
              projectId,
              batchIndex !== null
                ? { ...node, params: { ...node.params, seed: (Number(node.params.seed ?? randomInt(0, 2 ** 32 - 4)) + batchIndex) % (2 ** 32) } }
                : (options.randomize_seed && node.params.seed === undefined)
                  ? { ...node, params: { ...node.params, seed: randomInt(0, 2 ** 32 - 4) } }
                  : node,
              inputs,
              runId,
              batchIndex,
            )
          : typeId === "tool.image.upscale" || typeId === "tool.image.remove_bg"
            ? await this.mediaExecutor.executeComfyImageTool(node, inputs, runId, directGpuRun?.signal)
          : typeId === "tool.image.inpaint" || typeId === "tool.image.outpaint"
            ? await this.mediaExecutor.executeAiImageTool(
                projectId,
                (options.randomize_seed || batchIndex !== null) && node.params.seed === undefined
                  ? { ...node, params: { ...node.params, seed: randomInt(0, 2 ** 32 - 4) } }
                  : node,
                inputs,
                runId,
              )
          : await executeDeterministicTool(typeId, node, inputs, { runId });
      this.assertNotPreempted(runId);
      const outputs = this.outputCommitter.commit({ project_id: projectId, node, run_id: runId, graph_revision: graph.revision, input_material_ids: inputIds }, generated);
      if (typeId === "tool.sop.stage_producer") this.sopStageProducer!.committed(runId, outputs);
      return { node_run_id: runId, status: "succeeded", graph_revision: graph.revision, inputs: inputIds, outputs };
    } catch (error) {
      const workitem = this.store.getWorkItemByIdempotency(`graph_${runId}`);
      const status = this.preemptedRunIds.has(runId) || workitem?.status === "canceled" ? "canceled" : "failed";
      this.store.db.prepare(`UPDATE graph_node_runs SET status=?, error_json=?, finished_at=? WHERE node_run_id=? AND status='running'`)
        .run(status, JSON.stringify(error instanceof PlatformError ? error.toEnvelope() : { message: String(error) }), new Date().toISOString(), runId);
      const provider=this.providerReceipts.get(runId);
      recordExecutionProgress(this.store,`node:${runId}`,{stage:provider?.state==='unknown'||provider?.state==='submitted'?'reconciling':status});
      if (status === "canceled") {
        const canceledEvent = workitem ? this.runtime.listWorkItemEvents(workitem.workitem_id).findLast((event) => event.type === "canceled") : undefined;
        const preempted = this.preemptedRunIds.has(runId) || canceledEvent?.payload.reason === "preempted_by_foreground_run";
        throw new PlatformError("TASK_NOT_RUNNABLE", preempted ? "节点运行已被新的本地任务中断" : "节点运行已取消", preempted ? "当前执行以最新请求为准。" : "需要时重新运行节点。", 409);
      }
      throw error;
    } finally {
      directGpuRun?.finish();
      this.activeRunIds.delete(runId);
      this.preemptedRunIds.delete(runId);
    }
  }

  private assertNotPreempted(runId: string): void {
    if (this.cancelPendingRunIds.has(runId)) {
      throw new PlatformError("RUNTIME_BUSY", "节点运行正在等待提供方确认取消", "状态确认后查看运行结果。", 409);
    }
    if (this.preemptedRunIds.has(runId)) {
      throw new PlatformError("TASK_NOT_RUNNABLE", "节点运行已被新的本地任务中断", "查看最新运行记录。", 409);
    }
  }

  async preflightDistribution(projectId: string, nodeId: string): ReturnType<DeliveryNodeExecutor["preflightDistribution"]> {
    const graph = this.graph.getGraph(projectId);
    const node = graph.nodes.find((entry) => entry.id === nodeId);
    if (!node || node.kind !== "delivery" || node.params.type_id !== "delivery.platform") throw new PlatformError("GRAPH_NODE_NOT_FOUND", "平台分发节点不存在", "选择有效的平台分发节点。", 404);
    return this.deliveryExecutor.preflightDistribution(node, this.collectInputs(graph, node));
  }

}
