import { createPromptReverseRunner } from '../system/prompt-reverse.ts';
import { generationQueueFor, queueAgentAdapter } from '../execution/generation-queue.ts';
import { LlmSettingsService } from '../system/llm-settings.ts';
import { createPromptEnhancementAdmission, createWorkspaceImageAdmission } from '../features/autopilot/grants.ts';
import type { SingerAppearanceGuideRunner } from '../assets/candidate-appearance-guide.ts';
import { machineConfig } from '../config/machine.ts';
import{SopReworkGovernance}from'../sop/rework-governance.ts';
import { mkdirSync } from "node:fs";
import { H3MotionSopService } from "../sop/h3-motion-service.ts";
import { SqliteH3MotionSopRepository } from "../sop/h3-motion-repo.ts";
import { createH3MotionExecutor } from "../sop/h3-motion-executor.ts";
import { loadRunningHubCredentials } from "./runninghub-credentials.ts";
import {loadLyricsDisputeReviewV2Operator} from './lyrics-dispute-review-v2-operator.ts';
import {assertRuntimeCpuExecutionCondition} from './runtime-cpu-profile.ts';
import { raiseRuntimePriority } from './process-priority.ts';
import { AutomaticReleasePreparation } from '../music/automatic-release-prepare.ts';
import { AutomaticMvExecution } from '../features/video/execution/automatic-mv.ts';
import { autopilotServerServices, createAutopilot, createAutopilotCore } from '../features/autopilot/assemble.ts';
import { fileReceiptSource } from '../features/autopilot/omp-runner.ts';
import { StylePresetService } from '../assets/style-presets/service.ts';
import { builtinCatalog } from '../assets/style-presets/catalog.ts';
import type { AutopilotDriver } from '../features/autopilot/types.ts';
import { runtimeMaintenance } from '../runtime-maintenance.ts';
import { randomUUID } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { openRuntimeStore } from "../storage/versioned-store.ts";
import { installPaidSubmissionGate } from "../execution/paid-submission-gate.ts";
import { RuntimeService } from "../store.ts";
import { GraphService } from "../graph-service.ts";
import { WorkflowService } from "../workflows/workflow-service.ts";
import { AgentService } from "../agent/agent-service.ts";
import { ProductionEvaluationService, SqliteProductionEvaluationRepository } from "../evaluation/service.ts";
import { RuntimeProductionEvaluationLoader } from "../evaluation/runtime-loader.ts";
import { createDramaSopServices } from "./drama-sop-services.ts";
import { DramaSopExecutionBridge, SqliteSopExecutionRepository } from "../sop/execution-bridge.ts";
import { installSopExecutionProfiles } from "./sop-execution-profiles.ts";
import { SopPaidConsentGate, sopNodeChargeCategory } from "./sop-paid-consent.ts";
import { DramaSopProfileRefreshService } from "../sop/profile-refresh.ts";
import { SopStageProducer } from "../sop/stage-producer.ts";
import { ScreenwritingService } from "../features/screenwriting/service.ts";
import { produceSopMediaStage } from "../sop/media-stage-producer.ts";
import { SopRunningHubBudgetLedger } from "../sop/runninghub-budget-ledger.ts";
import { LocalSopProfileOperatorAuthority } from "./sop-profile-operator.ts";
import { loadProductionEvaluationRegistry } from "./production-evaluation-registry.ts";
import { DistributionManager } from "../distribution/distribution-manager.ts";
import { buildServer } from "../server.ts";
import { ensureWebHumanToken } from "../api/human-only.ts";
import { EventEmitter } from "node:events";
import { GeneratedOutputRetention } from "../assets/generated-output-retention.ts";
import { ProjectRetentionService, resolveProjectPurgeConfig } from "../projects/retention.ts";
import { ProjectPurgeScheduler } from "../projects/purge-scheduler.ts";
import { mockAdapter } from "@acp/adapter-mock";
import { ComfyUIAdapter } from "@acp/adapter-comfyui";
import { RunningHubAdapter } from "@acp/adapter-runninghub";
import { LocalOmpAgentAdapter, assertLocalOmpRouteAuthorization } from "@acp/adapter-agent-omp";
import {loadSopReviewAgent,createSopJudgeResolver,buildReviewAdapterOptions,createSopModelAdmission,createSopModelJobCounter,createSopStageJobGate,loadHistoricalSopProtectedProjects,reviewAgentScopedToSingleProject} from './sop-review-agent.ts';
import {OmniGatewayReviewer,localSecondaryAudioReviewer} from '../media/omni-gateway-reviewer.ts';
import { NativeAudioReviewService, localNativeAudioTransport } from '../music/native-audio-review-service.ts';
import { GraphNodeExecutor } from "../graph-node-executor.ts";
import { GraphJobService, type GraphJobView } from "../graph-job-service.ts";
import { LocalGpuSupervisor } from "../local-gpu-supervisor.ts";
import { localGpuEnabled } from '../system/local-gpu.ts';
import { SubjectService } from "../assets/subject-service.ts";
import {P1TextRecoveryPreparer} from '../sop/p1-text-recovery.ts';
import type { ExecutionAdapter } from "@acp/sdk";
import type { Store } from "../db.ts";
import { startRuntimeHostHeartbeat, assertActiveRuntimeHostOwnership, type RuntimeHostHeartbeat } from "./host-heartbeat.ts";
let bootLeaseStore: Store | null = null;
let bootLeaseOwner: string | null = null;
let bootHostHeartbeat: RuntimeHostHeartbeat | null = null;
const HOST_LEASE_TTL_MS = 30_000;
const __dirname = dirname(fileURLToPath(import.meta.url));
// runtime-data lives at repo root (sibling of packages/).
const DATA_DIR = machineConfig().dataDir;
const MATERIALS_DIR = join(DATA_DIR, "materials");
const DB_FILE = join(DATA_DIR, "acp.sqlite");
const PORT = machineConfig().runtimePort;
const HOST = machineConfig().runtimeHost;
/** Backend selector: "mock" (default), "comfyui", or "runninghub". */
const MODE = (process.env.ACP_ADAPTER ?? "mock") as "mock" | "comfyui" | "runninghub";
const REAL_ONLY = process.env.ACP_REAL_ONLY === "1";
loadRunningHubCredentials(resolve(__dirname, "..", "..", "..", ".."));
// Legacy capability adapter keeps its historic generic credential. Regional
// workflow.new execution uses the independent region-specific credentials.
const RUNNINGHUB_KEY = process.env.RUNNINGHUB_API_KEY;
// Optional operator configs (the lyrics dispute review v2 operator): a stale pin (moved checkout, changed line endings) disables only
// that capability, the same as a missing file, instead of stopping the whole Runtime.
function optionalOperatorConfig<T>(name: string, load: () => T, absent: T): T {
  try { return load(); }
  catch (error) { console.error(`[runtime] ${name} unavailable; operator config not loaded:`, error instanceof Error ? error.message : String(error)); return absent; }
}
async function main(): Promise<void> {
  if (process.env.ACP_SCHEMA_MODE !== undefined && process.env.ACP_SCHEMA_MODE !== "versioned") throw new Error("ACP_SCHEMA_MODE 只支持 versioned；旧数据库须先在已核验的备份上显式导入。");
  let omni:OmniGatewayReviewer|undefined;
  if(process.env.ACP_AV_DUAL_MODEL==='qwen-omni-gateway'){
    omni=localSecondaryAudioReviewer();
  }
  if (REAL_ONLY && MODE === "mock") {
    throw new Error("ACP_REAL_ONLY=1 requires a real execution adapter; ACP_ADAPTER=mock is not allowed.");
  }
  mkdirSync(DATA_DIR, { recursive: true });

  // Refuse a manually launched P-core host before opening/reconciling the DB.
  const cpuCondition=assertRuntimeCpuExecutionCondition(DATA_DIR);
  if(cpuCondition)console.log('[runtime] qualified project CPU condition '+JSON.stringify(cpuCondition));
  // Before the host lease and its heartbeat: normal-priority work on this machine must not starve them (process-priority.ts).
  console.log('[runtime] process priority '+JSON.stringify(raiseRuntimePriority()));

  const owner = `${process.pid}-${randomUUID()}`;
  const store = openRuntimeStore(DB_FILE, { ownerId: owner, ttlMs: HOST_LEASE_TTL_MS });
  bootLeaseStore = store; bootLeaseOwner = owner;
  bootHostHeartbeat = await startRuntimeHostHeartbeat({ databasePath: DB_FILE, ownerId: owner, database: store.db, ttlMs: HOST_LEASE_TTL_MS, intervalMs: 5000 });
  bootHostHeartbeat.assertOwned();
  console.log("[runtime] schema_mode=versioned");
  // Server-side paid submission gate (P2): reads DATA_DIR/paid-submission-policy.json on every admission; no file = audit for every domain.
  installPaidSubmissionGate(store, { dataDir: DATA_DIR });
  const comfyBase = machineConfig().comfyUrl;
  const comfyGenerationEnabled = process.env.ACP_ENABLE_COMFY_GEN === "1";
  const localGpu = localGpuEnabled() && comfyGenerationEnabled && process.env.ACP_LOCAL_GPU_PYTHON && process.env.ACP_LOCAL_GPU_DIR
    ? new LocalGpuSupervisor({
        baseUrl: comfyBase,
        python: process.env.ACP_LOCAL_GPU_PYTHON,
        comfyDir: process.env.ACP_LOCAL_GPU_DIR,
        pythonPath: process.env.ACP_LOCAL_GPU_PYTHONPATH,
        logFile: join(DATA_DIR, "logs", "local-comfyui.log"),
      })
    : undefined;
  const adapters: ExecutionAdapter[] = [
    ...(!REAL_ONLY ? [mockAdapter] : []),
    new ComfyUIAdapter(comfyBase, {
      generationEnabled: comfyGenerationEnabled,
      validateObjectInfo: true,
    }),
  ];
  if (RUNNINGHUB_KEY) {
    adapters.push(new RunningHubAdapter({ apiKey: RUNNINGHUB_KEY }));
    console.log("[runtime] RunningHubAdapter registered with configured API key");
  }
  const svc = new RuntimeService(
    store,
    adapters,
    MATERIALS_DIR,
    { mode: MODE, localGpu },
  );
  console.log(`[runtime] ACP_ADAPTER=${MODE} (comfyui base=${comfyBase}, generation=${comfyGenerationEnabled ? "enabled" : "disabled"}, runninghub=${RUNNINGHUB_KEY ? "enabled" : "disabled"}, real_only=${REAL_ONLY ? "yes" : "no"})`);
  // Startup reconcile: any task left in `running` by an unclean shutdown is
  // marked failed (mock mode: we never auto-resume an interrupted run).
  const recon = svc.reconcile();
  if (recon.failed > 0) {
    console.log(`[runtime] reconcile: marked ${recon.failed} interrupted task(s) failed`);
  } else {
    console.log("[runtime] reconcile: no orphaned running tasks");
  }

  generationQueueFor(store).recoverInterrupted();
  const graph = new GraphService(store);
  const workflow = new WorkflowService(store);
  const subject = new SubjectService(store);
  const llmSettings = new LlmSettingsService(DATA_DIR, process.env, undefined, store);
  const agentAdapter = REAL_ONLY ? llmSettings?.adapter() : undefined;
  const singerAppearanceGuide: SingerAppearanceGuideRunner | undefined = llmSettings ? async (prompt, subjectId, attachments) => {
    const adapter = llmSettings.adapter();
    const session = await adapter.createSession(`asset:${subjectId}`, '资产候选共创');
    return (await adapter.step({ sessionId: session.session_id, projectId: session.project_id,
      input: { text: prompt, attachments, read_only: true, context: { expected_json: true } } })).reply_text;
  } : undefined;
  const promptEnhancementRunner = llmSettings ? async (prompt: string, subjectId: string, attachments?: import('@acp/sdk').AgentStepContext['input']['attachments']) => {
    const adapter = llmSettings.adapter(), session = await adapter.createSession(subjectId, '生成前提示词增强');
    const reply = await adapter.step({ sessionId: session.session_id, projectId: session.project_id,
      input: { text: prompt, attachments, read_only: true, context: { expected_json: true } } });
    const metadata = session.messages.at(-1)?.metadata;
    return { text: reply.reply_text, text_model: typeof metadata?.model === 'string' ? metadata.model : null,
      provider_usage: metadata?.provider_usage && typeof metadata.provider_usage === 'object' ? metadata.provider_usage as Record<string, unknown> : null };
  } : undefined;
  const agent = new AgentService(store, graph, undefined, agentAdapter, undefined, undefined, (materialId) => svc.readMaterialV2Bytes(materialId));
  // The production autopilot (docs/plans/production-autopilot-20261111.md): its store and grants exist before the SOP model admission and the production list use them; the driver and the service
  // are assembled below, once the graph jobs and the SOP services exist. Not on the cloud plane; the tables come with the versioned migrations.
  const autopilotCore = createAutopilotCore(store);
  let autopilotDriver: AutopilotDriver | undefined;
  const countAutopilotModelJob = autopilotCore ? createSopModelJobCounter(DATA_DIR, autopilotCore.grants) : undefined;
  const historicalSopProjects = loadHistoricalSopProtectedProjects(DATA_DIR);
  const sopReviewConfig=loadSopReviewAgent(DATA_DIR);
  const sopReviewOptions=sopReviewConfig?buildReviewAdapterOptions(DATA_DIR,sopReviewConfig):undefined;
  const sopReviewAdapter=sopReviewOptions?queueAgentAdapter(new LocalOmpAgentAdapter(sopReviewOptions),store,'local'):undefined;
  const sopReviewAgent=sopReviewAdapter?new AgentService(store,graph,undefined,sopReviewAdapter,undefined,undefined,materialId=>svc.readMaterialV2Bytes(materialId)):undefined;
  const allowDirectSopLlm=!sopReviewConfig&&Boolean(llmSettings);
  const sopModelAgent=sopReviewAgent??(allowDirectSopLlm?agent:undefined);
  const admitSopModel=createSopModelAdmission(DATA_DIR,sopReviewConfig,()=>{
    assertActiveRuntimeHostOwnership();
    if(sopReviewOptions)assertLocalOmpRouteAuthorization(sopReviewOptions);
    else if(!allowDirectSopLlm)throw new Error('SOP_OMP_AUTHORITY_MISSING');
  },autopilotCore?.grants,allowDirectSopLlm);
  const bus = new EventEmitter({ captureRejections: true });
  const evaluationLoader = new RuntimeProductionEvaluationLoader(svc, store, () => loadProductionEvaluationRegistry(DATA_DIR));
  const productionEvaluations = new ProductionEvaluationService(new SqliteProductionEvaluationRepository(store.db), evaluationLoader);
  let dramaSopExecutions: DramaSopExecutionBridge | undefined;
  // Cloud SOP execution is not part of the public snapshot; the local media stage producer remains the only stage backend.
  const sopPaidConsent = new SopPaidConsentGate(DATA_DIR, autopilotCore?.grants);
  const sopRework=new SopReworkGovernance(store.db),sopReworkOperator=new LocalSopProfileOperatorAuthority(DATA_DIR);
  const sopBudget = new SopRunningHubBudgetLedger(store.db, DATA_DIR,new LocalSopProfileOperatorAuthority(DATA_DIR), autopilotCore?.grants);
  // One executor decision for the page and the production list: server.ts builds the MV pipeline view from `automaticMvExecution`, the list must show the same owners.
  // `onResult` is the autopilot's wake when an automatic MV run reaches a result (the executor calls it once the option exists; until then the 60 s sweep catches the change).
  const automaticMvOptions = { onResult: (songId: string, aspect: string) => autopilotDriver?.wakeAll(`automatic-mv:${songId}:${aspect}`) };
  const automaticMvExecution = new AutomaticMvExecution(svc, automaticMvOptions);
  const { service: dramaSop, preparation: dramaSopPreparation, artifacts: sopArtifacts } = createDramaSopServices(svc, store, graph, {
    automaticMv: Boolean(automaticMvExecution),
    ...(autopilotCore ? { autopilot: autopilotCore.indexSource, autopilotConsent: autopilotCore.grants } : {}),
    reworkGovernance:sopRework,dataRoot: DATA_DIR, reviewAgent: sopReviewAgent,reviewRoute:sopReviewConfig?{provider:'configured-review-provider',model:sopReviewConfig.model,api:'openai-completions'}:undefined,
    beforeReviewModel: admitSopModel,omni,
    cancelOwned: async (projectId, runId, cutoffRevision) => {
      const outer = dramaSopExecutions ? await dramaSopExecutions.cancelOwned(projectId, runId, cutoffRevision) : { external_tasks_canceled: false };
      return { outer, cloud_children_reconciled: false };
    },
  });
  const distribution = new DistributionManager({ store });
  const nodeExecutor = new GraphNodeExecutor(store, graph, svc, workflow, subject, agent, distribution);
  nodeExecutor.setJudgeAgentResolver(createSopJudgeResolver(DATA_DIR,sopReviewConfig,sopReviewAgent,projectId=>Boolean(historicalSopProjects.includes(projectId)||store.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='drama_sop_runs'").get()&&store.db.prepare('SELECT run_id FROM drama_sop_runs WHERE project_id=? LIMIT 1').get(projectId)),mime=>sopReviewAdapter?.canObserveMime(mime)??false,()=>{if(!sopReviewOptions)throw new Error('SOP_OMP_REVIEW_AUTHORITY_MISSING');assertLocalOmpRouteAuthorization(sopReviewOptions);},omni));
  svc.setRecoveredWorkItemHandler(async (workitemId) => { await nodeExecutor.resumeRecoveredWorkItem(workitemId); });
  const graphRecon = nodeExecutor.reconcileInterruptedRuns();
  if (graphRecon.failed > 0) console.log(`[runtime] reconcile: marked ${graphRecon.failed} interrupted graph node run(s) failed`);
  let h3MotionSop:H3MotionSopService|undefined;
  const h3MotionExecutor=createH3MotionExecutor(svc,{comfyUrl:machineConfig().comfyUrl,comfyRoot:machineConfig().comfyDir,repoRoot:resolve(__dirname,"../../../.."),workRoot:process.env.ACP_DANCE_DIR});
  const restoredH3=await h3MotionExecutor.restoreActive(store.db.prepare("SELECT state_json FROM h3_motion_sop_runs WHERE json_extract(state_json,'$.status') IN ('running','blocked')").all().map(r=>JSON.parse(String(r.state_json))));
  for(const skipped of restoredH3.not_restored)console.warn('[runtime] H3 historical run not restored',skipped);
  h3MotionSop=new H3MotionSopService(new SqliteH3MotionSopRepository(store.db),h3MotionExecutor);
  svc.startWorker();
  const graphJobs = new GraphJobService(store, nodeExecutor, svc);
  const sopExecutionRepo = new SqliteSopExecutionRepository(store.db);
  dramaSopExecutions = new DramaSopExecutionBridge(sopExecutionRepo, {
    reworkGovernance:sopRework,sop: dramaSop, graph, executor: nodeExecutor, jobs: graphJobs, cas: svc, artifacts: sopArtifacts,
    allowPreProviderRepair:()=>false,
    recoverConfirmedProvider:async()=>{throw new Error('SOP_PROVIDER_RECOVERY_NOT_CONFIGURED');},
  });
  installSopExecutionProfiles(DATA_DIR, dramaSopExecutions, svc, graph, nodeExecutor);
  sopBudget.setPreProviderClaimVerifier(() => false);
  nodeExecutor.setSopStageProducer(new SopStageProducer(dramaSopExecutions, sopArtifacts, store.db, sopModelAgent, admitSopModel,
    params => produceSopMediaStage({ ...params, reader: sopArtifacts }),sopRework,new ScreenwritingService(svc)));
  const dramaSopProfileRefresh = new DramaSopProfileRefreshService(DATA_DIR, dramaSop, dramaSopExecutions, new LocalSopProfileOperatorAuthority(DATA_DIR));
  // The model part of a stage producer job: the grant of a production covers the job only through the SOP run its execution belongs to (the user confirmed that run, not every run of the
  // project), and a job no SOP execution owns is neither admitted by the grant nor counted. The job is one counted model call, once per job identity (the producer asks the admission several times).
  const admitStageProducerJob = createSopStageJobGate<GraphJobView>({
    admit: admitSopModel, count: countAutopilotModelJob,
    runOfJob: job => {
      const identity = sopExecutionRepo.forJob(job);
      return identity ? sopExecutionRepo.get(job.project_id, identity.execution_id).sop_run_id : null;
    },
    keyOfJob: job => {
      const persisted = store.db.prepare("SELECT idempotency_key FROM graph_jobs WHERE job_id=? AND project_id=?").get(job.job_id, job.project_id);
      if (!persisted) throw new Error("SOP_PAID_JOB_IDENTITY_MISSING");
      return String(persisted.idempotency_key);
    },
  });
  const admitWorkspaceImage = autopilotCore ? createWorkspaceImageAdmission(store.db, autopilotCore.grants) : undefined;
  graphJobs.setAdmissionHook(async job => {
    assertActiveRuntimeHostOwnership();
    const node = graph.getGraph(job.project_id).nodes.find(value => value.id === job.node_id);
    if (node?.kind === 'workflow' && node.params.paid_image_project === job.project_id && node.ports.some(port => port.direction === 'out' && port.kind === 'material.image')) {
      const persisted = store.db.prepare('SELECT idempotency_key FROM graph_jobs WHERE job_id=? AND project_id=?').get(job.job_id, job.project_id);
      if (!persisted) throw new Error('IMAGE_JOB_IDENTITY_MISSING');
      admitWorkspaceImage?.(job.project_id, String(persisted.idempotency_key));
    }
    await dramaSopExecutions!.authorizeJob(job);
    const category = sopNodeChargeCategory(node);
    if (!category) return;
    if (category === "model" && node?.params.type_id === "tool.sop.stage_producer") {
      admitStageProducerJob(job);
      return;
    }
    const persistedJob = store.db.prepare("SELECT idempotency_key FROM graph_jobs WHERE job_id=? AND project_id=?").get(job.job_id, job.project_id);
    if (!persistedJob) throw new Error("SOP_PAID_JOB_IDENTITY_MISSING");
    // The autopilot's confirmation covers a job through the SOP run its execution belongs to; a job no SOP execution owns is covered by the operator's file alone (null).
    const identity = sopExecutionRepo.forJob(job);
    sopPaidConsent.assert(job.project_id, category, String(persistedJob.idempotency_key).startsWith("sop:"), identity ? sopExecutionRepo.get(job.project_id, identity.execution_id).sop_run_id : null);
  });
  graphJobs.start();
  // The user's decision routes need the web credential: a file created once at startup (never overwritten, never logged; only its path is printed).
  const webHuman = ensureWebHumanToken(DATA_DIR);
  console.log(`[runtime] web human credential file: ${webHuman.file} (${webHuman.created ? "created" : "existing"})`);
  // Recycle bin retention (docs/product-spec.md 7.5): old projects in the bin are removed for good by this run (ACP_PROJECT_PURGE_* settings); released works are never touched.
  const purgeConfig = resolveProjectPurgeConfig();
  for (const warning of purgeConfig.warnings) console.warn(`[runtime] project purge setting: ${warning}`);
  const projectRetention = new ProjectRetentionService(svc, { retentionDays: purgeConfig.retention_days, intervalHours: purgeConfig.interval_hours, autoEnabled: purgeConfig.enabled,
    beforeRun: () => { assertActiveRuntimeHostOwnership(); } });
  const outputRetention = new GeneratedOutputRetention(svc, { beforeRun: () => { assertActiveRuntimeHostOwnership(); }, log: message => console.error(`[runtime] generated output cleanup: ${message}`) });
  const projectPurgeScheduler = purgeConfig.enabled ? new ProjectPurgeScheduler(projectRetention, { intervalMs: Math.round(purgeConfig.interval_hours * 3_600_000), log: message => console.log(message) }) : null;
  // The autopilot's driver and service (plan section 3). The omp route is the SOP review agent's, so the model used is only ever the operator's review-agent.json; a spawned `acp` points back at
  // this Runtime; no new side effect starts while the Runtime drains. The kinds (MV, drama) are plugged in by features/autopilot/kinds.ts.
  const autopilot = autopilotCore ? createAutopilot({ runtime: svc, store, autopilotStore: autopilotCore.autopilotStore, grants: autopilotCore.grants, dataDir: DATA_DIR, budget: sopBudget,
    baseUrl: () => machineConfig().runtimeUrl, acceptingNewWork: () => runtimeMaintenance(store).state !== "draining",
    omp: { agent: () => sopModelAgent, routeCheck: admitSopModel, receipts: fileReceiptSource(join(DATA_DIR, "local-omp-process-receipts")) },
    kindContext: { graph, graphJobs, nodeExecutor, dramaSop, dramaSopPreparation, dramaSopExecutions, automaticMv: automaticMvExecution, styles: new StylePresetService(builtinCatalog(), { store }) } }) : undefined;
  autopilotDriver = autopilot?.driver;
  const app = await buildServer(svc, { ...autopilotServerServices(autopilot), webHumanToken: webHuman.token, autoPronunciationCheck: true, automaticReleasePreparation: new AutomaticReleasePreparation(svc), automaticMvExecution, projectRetention, graph, nodeExecutor, graphJobs, workflow, subject, agent, productionEvaluations, dramaSop, dramaSopPreparation, dramaSopExecutions, dramaSopProfileRefresh, sopRework,sopReworkOperator,sopBudget, h3MotionSop, distribution, bus,
    singerAppearanceGuide, promptEnhancementRunner, llmSettings, promptReverseRunner: llmSettings ? createPromptReverseRunner(llmSettings) : undefined,
    promptEnhancementAdmission: autopilotCore ? createPromptEnhancementAdmission(store.db, autopilotCore.grants) : undefined,
    // Dual-model lyrics observation: the Qwen side uses the same gateway reviewer (null without ACP_AV_DUAL_MODEL=qwen-omni-gateway -> Qwen requests are 503).
    nativeAudioReviews: new NativeAudioReviewService(svc, localNativeAudioTransport, omni ?? null),
    lyricsDisputeReviewV2Operator: optionalOperatorConfig("lyrics-dispute-review-v2-operator", () => loadLyricsDisputeReviewV2Operator(DATA_DIR), null) });
  await app.listen({ port: PORT, host: HOST });
  console.log(`[runtime] listening on http://${HOST}:${PORT} (db=${DB_FILE})`);
  projectPurgeScheduler?.start();
  outputRetention.start();
  console.log(`[runtime] project purge: ${projectPurgeScheduler ? `every ${purgeConfig.interval_hours} h, projects in the bin for ${purgeConfig.retention_days} days` : "off"}`);
  void nodeExecutor.resumeCompletedGraphRuns().then((result) => {
    if (result.resumed || result.deferred) console.log(`[runtime] completed WorkItem graph resume: ${result.resumed} resumed, ${result.deferred} deferred`);
  }).catch((error) => console.error("[runtime] completed WorkItem graph resume failed", error));

  const shutdown = async (signal: string) => {
    console.log(`[runtime] received ${signal}, shutting down`);
    if (bootHostHeartbeat) await bootHostHeartbeat.stop();
    bootHostHeartbeat = null;
    svc.stopWorker();
    graphJobs.stop();
    projectPurgeScheduler?.stop();
    await outputRetention.stop();
    await app.close();
    if (bootLeaseOwner) store.releaseRuntimeHostLease(bootLeaseOwner);
    bootLeaseOwner = null;
    bootLeaseStore = null;
    store.close();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}

main().catch(async (e) => {
  console.error("[runtime] fatal", e);
  if (bootHostHeartbeat) await bootHostHeartbeat.stop();
  if (bootLeaseStore) {
    try { if (bootLeaseOwner) bootLeaseStore.releaseRuntimeHostLease(bootLeaseOwner); }
    catch (error) { console.error("[runtime] failed to release startup lease", error); }
    bootLeaseStore.close();
  }
  process.exit(1);
});
