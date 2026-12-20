import type{SopReworkGovernance}from'../sop/rework-governance.ts';
import { DramaSopBaseline, reviewAgentAllowsProject } from "@acp/contract";
import type { RuntimeService } from "../store.ts";
import type { Store } from "../db.ts";
import { lockableSnapshotGap, type GraphService } from "../graph-service.ts";
import type { AgentService } from "../agent/agent-service.ts";
import { DramaSopService, type StageContext } from "../sop/service.ts";
import { SqliteDramaSopRepository } from "../sop/repo.ts";
import { SopRuntimeArtifactReader } from "../sop/source-reader.ts";
import { SopStageValidator } from "../sop/validators.ts";
import { SopReviewRunner, readSopReviewArtifactBatch } from "../sop/review-runner.ts";
import { DramaSopPreparationService } from "../sop/prepare.ts";
import { LocalSopHumanIdentityProvider } from "./sop-human-identity.ts";
import { snapshotHash } from "../execution/json-snapshot.ts";
import { withS1SourceVerificationScope } from "../sop/s1-retained-storyboards.ts";
import{SopCheckpointGovernance}from'../sop/checkpoints.ts';
import {historicalCheckpointPreexecutionProvider,nativeCheckpointErrorProvider} from './sop-checkpoint-history.ts';
import {loadSopReviewAgent} from './sop-review-agent.ts';
import {reviewAbandonUnknownProofProvider} from './sop-review-abandon-proof.ts';
import type { OmniGatewayReviewer } from "../media/omni-gateway-reviewer.ts";
import { MV_TYPE_LABELS } from "@acp/contract";
import { MvPipelineService } from "../features/video/services/mv-pipeline-service.ts";
import { SopRunningHubBudgetLedger } from "../sop/runninghub-budget-ledger.ts";
import { DramaSopWizardService } from "../sop/wizard-service.ts";
import type { AutopilotIndexSummary } from "../sop/wizard-view.ts";
import { listStartedMvAspects } from "../sop/wizard-mv.ts";
import type { SopConsentFallback } from "../sop/synthesized-consent.ts";

/** One synchronous readMany owns both the byte scope and the reader's private
 * V1 plan scope. Original LoadedArtifact objects and private brands are retained;
 * nothing survives this call as an authorization or validation cache. */
export function refreshSopValidatorContext(context: StageContext, artifacts: Pick<SopRuntimeArtifactReader, 'read' | 'readMany'>): StageContext {
  const bindings = [...context.outputs, ...context.parent_outputs];
  const loaded = readSopReviewArtifactBatch(artifacts, context.project_id, bindings.map(output => output.artifact.ref));
  return { ...context,
    outputs: context.outputs.map((output, i) => ({ ...output, artifact: loaded[i]! })),
    parent_outputs: context.parent_outputs.map((output, i) => ({ ...output, artifact: loaded[context.outputs.length + i]! })),
  };
}

/** The CLI/API/MCP all use this same Runtime composition, including real CAS
 * and current locked project facts. Test callers get no default model or human. */
export function createDramaSopServices(runtime: RuntimeService, store: Store, graph: GraphService,
  options: { reworkGovernance?:SopReworkGovernance;dataRoot: string; reviewAgent?: AgentService;reviewRoute?:{provider:'configured-review-provider';model:string;api:'openai-completions'}; beforeReviewModel?: (projectId: string) => Promise<void> | void; omni?: OmniGatewayReviewer; cancelOwned?: (projectId: string, runId: string, cutoffRevision: number) => Promise<unknown>;
    /** Whether this Runtime drives the MV stages itself (the automatic MV executor is installed): the page and the production list must agree on who owns them. */ automaticMv?: boolean;
    /** The autopilot's productions for the production list (features/autopilot/view.ts summaryOf); without it the list is what it was before the autopilot. */ autopilot?: { list(): readonly AutopilotIndexSummary[] };
    /** The consent that an autopilot production's start confirmation stands in for, for the budget summary the pages show (sop/synthesized-consent.ts). */ autopilotConsent?: SopConsentFallback }) {
  const artifacts = new SopRuntimeArtifactReader(runtime, store);
  const validator = new SopStageValidator(artifacts);
  const reviews:SopReviewRunner=new SopReviewRunner(options.reviewAgent, artifacts, runtime, store, {enabled:Boolean(options.reviewAgent),omni:options.omni,expected_backend:'omp_native_cli',expected_route:options.reviewRoute,max_input_chars:240000,future_protocol_max_input_chars:500000,max_output_tokens:12000,acceptance_standard_at:(project,run,sha)=>options.reworkGovernance?.getAcceptanceStandard(project,run,sha)??null,review_abandon_unknown_proof:reviewAbandonUnknownProofProvider(options.dataRoot,store.db,artifacts,projectId=>{const cli=loadSopReviewAgent(options.dataRoot);return reviewAgentAllowsProject(cli,projectId)?cli:null;}),checkpoint_preexecution_proof:historicalCheckpointPreexecutionProvider(options.dataRoot),checkpoint_native_error_proof:nativeCheckpointErrorProvider(options.dataRoot,artifacts,context=>checkpoints.bundle(context),projectId=>{const cli=loadSopReviewAgent(options.dataRoot);return reviewAgentAllowsProject(cli,projectId)?cli:null;}),before_model:async context=>{await service.authorizeModelReview(context);if(!options.beforeReviewModel)throw Error('SOP_OMP_REVIEW_AUTHORITY_MISSING');await options.beforeReviewModel(context.project_id);}});
  const checkpoints:SopCheckpointGovernance=new SopCheckpointGovernance(store.db,runtime,artifacts,options.dataRoot,()=>Date.now(),(context,report,sha)=>reviews.verifyCheckpointReport(context,report,sha),(context,principal)=>service.resolveCheckpointHuman(context,principal),(context,report,sha)=>reviews.verifyCheckpointReportComplete(context,report,sha));
  // Read side of the unified SOP pages: selects and immutable CAS reads only; its budget ledger is never asked to reconcile or write.
  const repository = new SqliteDramaSopRepository(store.db), mv = new MvPipelineService(runtime, { automatic: options.automaticMv ?? false });
  const wizard = new DramaSopWizardService({ db: store.db, runs: repository, cas: runtime, projects: runtime, governance: options.reworkGovernance, budget: new SopRunningHubBudgetLedger(store.db, options.dataRoot, undefined, options.autopilotConsent),
    mv: { listAspects: () => listStartedMvAspects(runtime, mv) }, mvTypeLabel: view => view.mv_type ? MV_TYPE_LABELS[view.mv_type] : null, autopilot: options.autopilot });
  const service: DramaSopService = new DramaSopService(repository, {
    wizard,
    checkpoints,checkpointModelAdmission:async projectId=>{if(!options.beforeReviewModel)throw Error('SOP_OMP_REVIEW_AUTHORITY_MISSING');await options.beforeReviewModel(projectId);},
    reworkGovernance:options.reworkGovernance,
    artifactReader: artifacts,
    validator: { validate: context => {
      // Only synchronous source reads share closure work. The scope is already
      // cleared before validator.validate starts any asynchronous media decode.
      const refreshed = withS1SourceVerificationScope(store.db, runtime, () => refreshSopValidatorContext(context, artifacts));
      return validator.validate(refreshed);
    } },
    reviews,
    humanIdentityProvider: new LocalSopHumanIdentityProvider(options.dataRoot),
    cancelExecutions: options.cancelOwned,
    baselineAuthority: { requireCurrent: plan => {
      const project = runtime.getProject(plan.project_id), current = runtime.getCurrentBaseline(plan.project_id);
      const frozen = DramaSopBaseline.parse(JSON.parse(artifacts.read(plan.project_id, plan.baseline).bytes.toString("utf8")));
      return project.status === "active" && current.locked && current.baseline_id === plan.baseline_id &&
        snapshotHash(current) === plan.baseline_sha256 && snapshotHash(frozen.project_baseline) === snapshotHash(current) &&
        lockableSnapshotGap(store, frozen.production_bible.locked_snapshot_id, plan.project_id, frozen.production_bible.locked_graph_revision) === null &&
        graph.getGraph(plan.project_id).revision === frozen.production_bible.locked_graph_revision;
    } },
  });
  return { service, preparation: new DramaSopPreparationService(runtime, artifacts, graph, store), artifacts };
}
