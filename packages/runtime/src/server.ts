import Fastify, { type FastifyInstance } from "fastify";
import cors from "@fastify/cors";
import { PlatformError } from "@acp/contract";
import { RuntimeService } from "./store.ts";
import { ScreenwritingService } from "./features/screenwriting/service.ts";
import { registerScreenwritingRoutes } from "./features/screenwriting/routes.ts";
import { GraphService } from "./graph-service.ts";
import { GraphNodeExecutor } from "./graph-node-executor.ts";
import { WorkflowService } from "./workflows/workflow-service.ts";
import { PublicWorkflowService } from './workflows/public-workflow-service.ts';
import { registerPublicWorkflowRoutes } from './workflows/routes/public-workflows.ts';
import { InlineBindingService } from './workflows/inline-binding-service.ts';
import { InlineCapabilityService } from './workflows/inline-capability-service.ts';
import { registerInlineCapabilityRoutes } from './workflows/routes/inline-capabilities.ts';
import { RegionEditInline } from './features/image/region-edit-inline.ts';
import { registerInlineBindingRoutes } from './workflows/routes/inline-bindings.ts';
import { AgentService } from "./agent/agent-service.ts";
import type { DanceMotionRecipeService } from "./features/video/recipes/dance-motion-service.ts";
import { SubjectService } from "./assets/subject-service.ts";
import { EventEmitter } from "node:events";
import { registerHealthRoutes } from "./system/routes/health.ts";
import { registerBalanceRoutes, type RunningHubBalanceOptions } from "./system/routes/balance.ts";
import { registerRunningHubUsageRoutes } from "./system/routes/runninghub-usage.ts";
import { RunningHubUsageService } from "./system/runninghub-usage-service.ts";
import { registerProjectRoutes } from "./projects/routes.ts";
import type { ProjectRetentionService } from "./projects/retention.ts";
import { registerWorkItemRoutes } from "./tasks/routes/work-items.ts";
import { registerMaterialRoutes } from "./assets/routes/materials.ts";
import { MediaInfoService, workspaceBindingHints } from "./assets/media-info-service.ts";
import { ImageRefineService } from "./assets/image-refine-service.ts";
import { registerImageRefineRoutes } from "./assets/routes/image-refine.ts";
import { MaterialLibraryService } from './assets/material-library.ts';
import { registerMaterialLibraryRoutes } from './assets/routes/material-library.ts';
import { registerGraphCoreRoutes } from "./api/routes/graph-core.ts";
import { registerCanvasWorkflowRoutes } from "./workflows/routes/canvas-workflow.ts";
import { CanvasWorkflowService } from "./workflows/canvas-workflow-service.ts";
import { registerGraphRunRoutes } from "./api/routes/graph-runs.ts";
import { registerGraphJobRoutes } from "./tasks/routes/graph-jobs.ts";
import { registerPaidSubmissionRoutes } from "./tasks/routes/paid-submissions.ts";
import { registerLeaseRoutes } from "./system/routes/leases.ts";
import { DriveLeaseService } from "./system/drive-lease-service.ts";
import { registerOperationRunRoutes } from "./system/routes/operation-runs.ts";
import { registerAutopilotRoutes } from "./features/autopilot/routes/autopilot.ts";
import type { AutopilotDriver, AutopilotOwnership, AutopilotService } from "./features/autopilot/types.ts";
import { autopilotOwnershipOf, registerAutopilotOwnership } from "./features/autopilot/kinds.ts";
import { registerHumanDecisionWake } from "./features/autopilot/wake.ts";
import { OperationRunService } from "./system/operation-run-service.ts";
import type { GraphJobService } from "./graph-job-service.ts";
import { registerGraphMigrationRoutes } from "./api/routes/graph-migration.ts";
import { registerWorkflowRoutes } from "./workflows/routes/workflows.ts";
import { registerAgentRoutes } from "./agent/routes/agents.ts";
import { registerSubjectRoutes } from "./assets/routes/subjects.ts";
import { SingerService } from "./assets/singer-service.ts";
import { registerSingerRoutes } from "./assets/routes/singers.ts";
import { CandidateGenerationService } from './assets/candidate-generation.ts';
import { AssetGenerationService } from './assets/asset-generation-service.ts';
import { registerAssetGenerationRoutes } from './assets/routes/asset-generation.ts';
import { VoiceAuditionService } from './assets/voice-audition-service.ts';
import { registerStylePresetRoutes } from './assets/routes/style-presets.ts';
import { StylePresetService } from './assets/style-presets/service.ts';
import { StylePresetExampleService } from './assets/style-presets/examples.ts';
import { builtinCatalog } from './assets/style-presets/catalog.ts';
import { SingerCandidateGenerationService } from './assets/singer-candidate-generation.ts';
import { SingerAppearanceGuideService, type SingerAppearanceGuideRunner } from './assets/singer-appearance-guide.ts';
import { MvPipelineService } from "./features/video/services/mv-pipeline-service.ts";
import { registerMvPipelineRoutes } from "./features/video/routes/mv-pipeline.ts";
import { registerMvEvalRoutes } from "./features/mv-eval/routes.ts";
import { registerRuntimeOpsRoutes } from "./api/routes/runtime-ops.ts";
import { registerTemplateCaseRoutes } from "./workflows/routes/template-cases.ts";
import { registerRuntimeProfileRoutes } from "./system/routes/profiles.ts";
import { registerRuntimeTaskRoutes } from "./tasks/routes/runtime-tasks.ts";
import { registerOperationRoutes } from './system/routes/operations.ts';
import { registerWorkbenchInvalidation } from './api/workbench-invalidation.ts';
import { registerWorkbenchTaskRoutes } from './tasks/routes/workbench-tasks.ts';
import { registerWorkBoardInvalidation, registerWorkBoardRoutes } from './tasks/routes/work-board.ts';
import { WorkBoardService, type WorkBoardOptions } from './tasks/work-board-service.ts';
import { MusicLicenseService } from './music/music-license-service.ts';
import { registerExecutionBindingEvidenceRoutes } from './workflows/routes/execution-binding-evidence.ts';
import { ExecutionBindingEvidenceService } from './workflows/execution-binding-evidence-service.ts';
import { WorkbenchTaskObservationService } from './tasks/task-observation-service.ts';
import { registerImageWorkbenchRoutes } from './features/image/index.ts';
import { ImagePromptEnhancer } from './features/image/prompt-enhance.ts';
import { PromptEnhancementService, type PromptEnhancementRunner } from './system/prompt-enhancement.ts';
import { WorkbenchPromptEnhancement } from './system/prompt-enhancement-targets.ts';
import { PromptMaterials } from './assets/prompt-materials.ts';
import { generationQueueFor } from './execution/generation-queue.ts';
import { registerPromptEnhancementRoutes } from './system/routes/prompt-enhancement.ts';
import { PromptGeneratorService } from './system/prompt-generator.ts';
import { registerPromptGeneratorRoutes } from './system/routes/prompt-generator.ts';
import { registerVideoWorkbenchRoutes } from './features/video/routes/video-workbench.ts';
import { registerWorkbenchCapabilityRoutes } from './features/video/routes/workbench-capabilities.ts';
import { WorkbenchCapabilityService } from './features/video/workbench/capabilities.ts';
import { VideoWorkspaceService } from './features/video/workbench/video-workspace-service.ts';
import { VideoTimelineService } from './features/video/workbench/video-timeline-service.ts';
import { registerVideoTimelineRoutes } from './features/video/routes/video-timeline.ts';
import { ImageWorkspaceService } from './features/image/index.ts';
import { registerMusicRuntimeStatusRoutes } from "./music/routes/runtime-status.ts";
import { registerRuntimeMaintenanceRoutes } from "./system/routes/maintenance.ts";
import { registerEventStreamRoutes } from "./api/routes/event-stream.ts";
import { registerDanceProductionRoutes } from "./features/video/routes/dance-production.ts";
import { registerACPToolRoutes } from "./api/routes/acp-tools.ts";
import { registerProductionEvaluationRoutes } from "./api/routes/production-evaluations.ts";
import type { ProductionEvaluationService } from "./evaluation/service.ts";
import { registerDramaSopRoutes } from "./sop/routes/drama-sop.ts";
import { registerH3MotionSopRoutes } from "./api/routes/h3-motion-sop.ts";
import type { H3MotionSopService } from "./sop/h3-motion-service.ts";
import type { DramaSopService } from "./sop/service.ts";
import type { DramaSopPreparationService } from "./sop/prepare.ts";
import { registerDramaSopExecutionRoutes } from "./sop/routes/drama-sop-execution.ts";
import {registerDramaSopObserveRoutes} from './sop/routes/drama-sop-observe.ts';
import {SopExecutionObserver} from './sop/execution-observer.ts';
import type { DramaSopExecutionBridge } from "./sop/execution-bridge.ts";
import { registerDistributionRoutes } from "./distribution/routes.ts";
import { DistributionManager } from './distribution/distribution-manager.ts';
import { registerSkillRoutes } from "./agent/routes/skills.ts";
import { registerWorkflowCatalogRoutes } from "./workflows/routes/catalog.ts";
import { registerAsrRoutes } from "./api/routes/asr.ts";
import type { R2T2AsrService } from "./media/r2t2-asr-service.ts";
import { registerProductionPlanRoutes } from "./tasks/routes/production-plans.ts";
import { ProductionPlanService } from "./tasks/production-plan-service.ts";
import { registerSongRoutes } from "./music/routes/songs.ts";
import type { AutomaticReleasePreparation } from './music/automatic-release-prepare.ts';
import type { AutomaticMvExecution } from './features/video/execution/automatic-mv.ts';
import {registerMusicLibraryRoutes} from './api/routes/music-library.ts';
import {MusicLibraryService} from './music/music-library-service.ts';
import { registerSongVersionPackageRoutes } from "./music/routes/song-version-packages.ts";
import { SongVersionPackageService } from "./music/song-version-package-service.ts";
import { SongImportObservationService } from "./music/song-import-observation-service.ts";
import { SongService } from "./music/song-service.ts";
import { registerSongHumanAcceptanceRoutes } from "./music/routes/song-human-acceptances.ts";
import { SongHumanAcceptanceService } from "./music/song-human-acceptance-service.ts";
import { registerSongReleaseChoiceRoutes } from "./music/routes/song-release-choices.ts";
import { SongReleaseChoiceService } from "./music/song-release-choice-service.ts";
import { registerSongReleaseAuthorizationRoutes } from "./music/routes/song-release-authorizations.ts";
import { SongReleaseAuthorizationService } from "./music/song-release-authorization-service.ts";
import { registerSongMVConfirmationRoutes } from "./features/video/routes/song-mv-confirmations.ts";
import { SongMVConfirmationService } from "./features/video/services/song-mv-confirmation-service.ts";
import { isZeroPaidMode } from "./execution/zero-paid-guard.ts";
import { SongMVAttachmentService } from './features/video/services/mv-attachment-service.ts';
import { registerSongMVAttachmentRoutes } from './features/video/routes/mv-attachments.ts';
import { SongMVProposalService } from './features/video/services/mv-proposal-service.ts';
import { registerSongMVProposalRoutes } from './features/video/routes/mv-proposals.ts';
import { RuntimeConfigurationService } from './system/runtime-configuration-service.ts';
import { registerRuntimeConfigurationRoutes } from './system/routes/runtime-configuration.ts';
import { registerLlmRoutes } from './system/routes/llm.ts';
import type { LlmSettingsService } from './system/llm-settings.ts';
import { MusicLyricsResolutionService } from './music/music-lyrics-resolution-service.ts';
import { registerMusicLyricsResolutionRoutes } from './music/routes/music-lyrics-resolutions.ts';
import { MusicStemsService } from './music/music-stems-service.ts';
import { registerMusicStemsRoutes } from './music/routes/music-stems.ts';
import { registerMusicPipelineRoutes } from "./music/routes/music-pipeline.ts";
import { MusicPipelineService } from "./music/music-pipeline-service.ts";
import { MusicPaidConfirmationService } from "./music/music-paid-confirmation-service.ts";
import { registerLyricsFidelityRoutes } from "./music/routes/lyrics-fidelity.ts";
import { LyricsFidelityService } from "./music/lyrics-fidelity-service.ts";
import { NativeAudioReviewService } from "./music/native-audio-review-service.ts";
import { registerNativeAudioReviewRoutes } from "./music/routes/native-audio-reviews.ts";
import { LyricsArbitrationService } from './music/lyrics-arbitration-service.ts';
import { registerLyricsArbitrationRoutes } from './music/routes/lyrics-arbitrations.ts';
import { LyricsDisputeReviewV2Service } from './music/lyrics-dispute-review-v2-service.ts';
import { registerLyricsDisputeReviewV2Routes } from './music/routes/lyrics-dispute-reviews-v2.ts';
import type { LyricsDisputeOperatorV2 } from './bootstrap/lyrics-dispute-review-v2-operator.ts';
import { CloudR2T2ObservationService } from './music/cloud-r2t2-observation-service.ts';
import { registerCloudR2T2ObservationRoutes } from './music/routes/cloud-r2t2-observations.ts';
import { registerRequestBoundary } from "./api/request-boundary.ts";
import { registerHostGuard } from "./api/host-guard.ts";
import { registerHumanOnlyGuard, resolveWebHumanToken, webOriginAllowlist } from "./api/human-only.ts";
import { registerSongProductionRoutes } from "./music/routes/song-production.ts";
import { SongCreativeFreezeService } from "./music/song-creative-freeze-service.ts";
import { SongProductionService } from "./music/song-production-service.ts";
import { SongPronunciationCheckService } from "./music/song-pronunciation-check-service.ts";
import { registerSopProfileRefreshRoutes } from "./sop/routes/sop-profile-refresh.ts";
import type { DramaSopProfileRefreshService } from "./sop/profile-refresh.ts";
import type { SopProfileOperatorAuthority } from "./sop/profile-refresh.ts";
import type { SopReworkGovernance } from "./sop/rework-governance.ts";
import { registerSopReworkRoutes } from "./sop/routes/sop-rework.ts";
import { registerSopQualityReportRoutes } from './sop/routes/sop-quality-report.ts';
import { registerSopCheckpointRoutes } from './sop/routes/sop-checkpoints.ts';
import { MusicWorkspaceService } from './workbench/music-workspace-service.ts';
import { registerMusicWorkbenchRoutes, registerSongVersionComparisonRoutes } from './music/routes/music-workbench.ts';
import { SongWorkingVersionService } from './music/song-working-version-service.ts';
import { SongVersionComparisonService } from './music/song-version-comparison-service.ts';
import { AdvancedCreationService } from './workbench/advanced-creation-service.ts';
import { registerAdvancedCreationRoutes } from './api/routes/advanced-creation.ts';
import { MusicModelBoundaryService } from './music/music-model-boundary.ts';
import { registerMusicModelBoundaryRoutes, registerMusicLyricsAlignmentRoutes, registerMusicCreativeOmpRoutes } from './music/routes/music-model-boundary.ts';
import { MusicLyricsAlignmentService } from './music/lyrics-alignment-boundary.ts';
import { MusicCreativeOmpService } from './music/creative-omp-boundary.ts';
import { MusicHumanReviewService } from './music/music-human-review-service.ts';
import { registerMusicHumanReviewRoutes } from './music/routes/music-human-reviews.ts';
import { registerSongWorkingVersionRoutes } from './music/routes/song-working-version.ts';

/**
 * Builds the Fastify HTTP surface. This is the ONLY place that exposes the
 * platform to the network. Errors are normalized to the stable envelope
 * { code, message, fix }.
 */
export async function buildServer(
  svc: RuntimeService,
  services: {
    graph?: GraphService;
    asr?: R2T2AsrService;
    imageWorkspaces?: ImageWorkspaceService;
    /** 图片精修 (超分 / 生成 2K); tests inject one with their own catalog cache; the Runtime builds its own on first use. */
    imageRefine?: ImageRefineService;
    videoWorkspaces?: VideoWorkspaceService;
    videoTimelines?: VideoTimelineService;
    songWorkingVersions?: SongWorkingVersionService;
    nodeExecutor?: GraphNodeExecutor;
    graphJobs?: GraphJobService;
    workflow?: WorkflowService;
    publicWorkflows?: PublicWorkflowService;
    inlineBindings?: InlineBindingService;
    /** Where the platform capabilities that run their canonical graph inline stand per site (region edit, MV shot, singing, SOP stage); tests inject one with their own site clients. */
    inlineCapabilities?: InlineCapabilityService;
    agent?: AgentService;
    singerAppearanceGuide?: SingerAppearanceGuideRunner;
    promptEnhancementRunner?: PromptEnhancementRunner;
    promptReverseRunner?: PromptEnhancementRunner;
    promptEnhancementAdmission?: (projectId: string, enhancementId: string) => void;
    productionEvaluations?: ProductionEvaluationService;
    dramaSop?: DramaSopService;
    h3MotionSop?: H3MotionSopService;
    dramaSopPreparation?: DramaSopPreparationService;
    dramaSopExecutions?: DramaSopExecutionBridge;
    dramaSopProfileRefresh?: DramaSopProfileRefreshService;
    sopBudget?: SopRunningHubBudgetLedger;
    sopRework?: SopReworkGovernance;
    sopReworkOperator?: SopProfileOperatorAuthority;
    danceMotion?: DanceMotionRecipeService;
    distribution?: DistributionManager;
    subject?: SubjectService;
    bus?: EventEmitter;
    songImportObservations?: SongImportObservationService;
    nativeAudioReviews?: NativeAudioReviewService;
    musicModelBoundary?: MusicModelBoundaryService;
    musicLyricsAlignment?: MusicLyricsAlignmentService;
    musicCreativeOmp?: MusicCreativeOmpService;
    musicHumanReviews?: MusicHumanReviewService;
    musicLyricsResolutions?: MusicLyricsResolutionService;
    mvAttachments?: SongMVAttachmentService;
    mvProposals?: SongMVProposalService;
    /** The production autopilot (docs/plans/production-autopilot-20261111.md): without one its routes answer 501 (phase 0). */
    autopilot?: AutopilotService;
    /** The autopilot's driver: started when the server listens (it continues every unfinished production), stopped on close, and woken by the user's decisions on the page. */
    autopilotDriver?: AutopilotDriver;
    /** Whether a project/run is driven by an autopilot production: the SOP write routes refuse other callers (autopilotOwnershipOf(app)). */
    autopilotOwnership?: AutopilotOwnership;
    runtimeConfiguration?: RuntimeConfigurationService;
    llmSettings?: LlmSettingsService;
    lyricsArbitrations?: LyricsArbitrationService;
    lyricsDisputeReviewV2Operator?: LyricsDisputeOperatorV2 | null;
    /** The web credential (header x-acp-human-token) the user's decision routes require; null = none configured (all such routes are refused); undefined = read ACP_WEB_HUMAN_TOKEN_FILE when set. */
    webHumanToken?: string | null;
    /** Browser origins allowed by CORS; default ACP_WEB_ORIGINS, else http://127.0.0.1:5174 and http://localhost:5174. */
    webOrigins?: readonly string[];
    /** The free local pronunciation check (tests inject a fake transcriber); default uses the R2T2 CPU worker. */
    pronunciationChecks?: SongPronunciationCheckService;
    /** Start the free local pronunciation check as soon as a native candidate version is registered (the production Runtime does; tests start checks explicitly). */
    autoPronunciationCheck?: boolean;
    automaticReleasePreparation?: AutomaticReleasePreparation;
    automaticMvExecution?: AutomaticMvExecution;
    /** The recycle bin retention (docs/product-spec.md 7.5): the production Runtime passes the instance its scheduler drives; default is built from the environment. */
    projectRetention?: ProjectRetentionService;
    /** GET /runninghub/balance: tests inject `fetchFn`, `env` and the clock; the production Runtime uses the process environment and the real network. */
    runningHubBalance?: RunningHubBalanceOptions;
    /** GET /workbench/board: tests inject the clock and the read reuse time (default 5 s). */
    workBoard?: WorkBoardOptions;
  } = {},
): Promise<FastifyInstance> {
  // Keep the legacy base64 JSON endpoint while clients move to the binary stream route.
  const app = Fastify({ logger: false, bodyLimit: 256 * 1024 * 1024 });
  await app.register(cors, { origin: webOriginAllowlist(services.webOrigins) });
  registerHostGuard(app);
  registerHumanOnlyGuard(app, resolveWebHumanToken(services.webHumanToken));
  registerRequestBoundary(app);
  // B03: in-process event bus. SSE clients subscribe; every event carries a
  // project_id so the web workbench can filter out events for the project it is
  // not currently viewing (late events must never bleed across projects).
  const bus = services.bus ?? new EventEmitter({ captureRejections: true });
  const workBoardInvalidation = registerWorkBoardInvalidation(app);
  registerWorkbenchInvalidation(app, svc, bus);

  app.setErrorHandler((err, req, reply) => {
    const request_id = req.id;
    if (err instanceof PlatformError) {
      return reply.status(err.httpStatus).send({ ...err.toEnvelope(), request_id });
    }
    if (err instanceof Error && /^SOP_[A-Z0-9_]+$/.test(err.message)) {
      const fix = err.message.startsWith("SOP_REVIEW_")
        ? "读取当前 SOP 阶段和评审记录，核对原请求、来源与回执后补齐前置条件；已提交的执行先对账，不重复提交。"
        : err.message.startsWith("SOP_CHECKPOINT_")
          ? "读取当前 checkpoint 状态，补齐来源、校验和独立授权；需要人工批准时请用户在页面操作，不绕过审批。"
          : "读取当前 SOP run、entry-check 和事件，补齐错误码所指的前置条件；保留原执行记录，核对完成后再继续。";
      const error = new PlatformError(err.message, `SOP 前置条件未满足：${err.message}`, fix, err.message.endsWith("_UNAVAILABLE") ? 503 : 409);
      return reply.status(error.httpStatus).send({ ...error.toEnvelope(), request_id });
    }
    const issues = typeof err === "object" && err !== null && "issues" in err && Array.isArray(err.issues) ? err.issues as Array<{ path?: Array<string | number>; message?: string }> : undefined;
    if (issues) {
      const details = issues.map((issue) => ({ field: (issue.path ?? []).join("."), message: issue.message ?? "Invalid value" }));
      return reply.status(400).send({ code: "VALIDATION_FAILED", message: "Request does not match the contract", fix: "Correct the listed fields and retry.", details, request_id });
    }
    const statusCode = typeof err === "object" && err !== null && "statusCode" in err ? err.statusCode : undefined;
    if (typeof statusCode === "number" && statusCode >= 400 && statusCode < 500) {
      return reply.status(statusCode).send({ code: "VALIDATION_FAILED", message: "Invalid HTTP request", fix: "Check the request body and headers.", request_id });
    }
    console.error("[runtime] unhandled request failure", { request_id, method: req.method, url: req.url, error_name: err instanceof Error ? err.name : typeof err });
    return reply.status(500).send({
      code: "INTERNAL_ERROR",
      message: "Runtime request failed",
      fix: "Check Runtime Host logs using the request ID, then retry.",
      request_id,
    });
  });

  registerHealthRoutes(app);
  const runningHubBalance = registerBalanceRoutes(app, services.runningHubBalance);
  registerRunningHubUsageRoutes(app, new RunningHubUsageService(svc.getStore().db));

  registerRuntimeOpsRoutes(app, svc);
  registerTemplateCaseRoutes(app, svc);
  registerRuntimeProfileRoutes(app, svc);
  registerRuntimeTaskRoutes(app, svc);
  registerOperationRoutes(app, svc, services.nodeExecutor);
  const taskObservation = new WorkbenchTaskObservationService(svc);
  registerWorkbenchTaskRoutes(app, taskObservation);
  const imageWorkspaces = services.imageWorkspaces ?? new ImageWorkspaceService(svc, services.graph ?? new GraphService(svc.getStore()), services.workflow ?? new WorkflowService(svc.getStore()), services.graphJobs, undefined, undefined, undefined, runningHubBalance);
  const inlineCapabilities = services.inlineCapabilities ?? new InlineCapabilityService(svc);
  app.addHook('onListen', async () => { new PromptMaterials(svc).backfillGeneratorHistory(); });
  app.addHook('onClose', () => generationQueueFor(svc.getStore()).idle());
  const assetRunner = services.singerAppearanceGuide ? ((...args: Parameters<NonNullable<typeof services.singerAppearanceGuide>>) => generationQueueFor(svc.getStore()).run({ project_id: svc.getStore().getProject(args[1]) ? args[1] : null, title: '资产与风格文本生成', location: 'api', source: { subject_id: args[1], original_prompt: args[0] } }, () => services.singerAppearanceGuide!(...args))) : undefined;
  const promptRunner = services.promptEnhancementRunner ?? assetRunner;
  const screenwriting = new ScreenwritingService(svc, services.promptEnhancementRunner ?? services.singerAppearanceGuide, services.promptEnhancementAdmission);
  registerScreenwritingRoutes(app, screenwriting);
  app.addHook("onListen", () => { screenwriting.recoverInterrupted(); });
  const promptEnhancements = new PromptEnhancementService(svc, promptRunner, services.promptEnhancementAdmission);
  const imagePromptEnhancer = new ImagePromptEnhancer(svc, imageWorkspaces, promptRunner, promptEnhancements);
  registerImageWorkbenchRoutes(app, imageWorkspaces, new RegionEditInline(svc, services.graph ?? new GraphService(svc.getStore()), services.workflow ?? new WorkflowService(svc.getStore()), imageWorkspaces, inlineCapabilities), imagePromptEnhancer);
  const videoWorkspaces = services.videoWorkspaces ?? new VideoWorkspaceService(svc, services.graph ?? new GraphService(svc.getStore()), services.workflow ?? new WorkflowService(svc.getStore()), services.graphJobs, undefined, undefined, services.h3MotionSop);
  registerVideoWorkbenchRoutes(app, videoWorkspaces, resolveWebHumanToken(services.webHumanToken));
  registerWorkbenchCapabilityRoutes(app, new WorkbenchCapabilityService(imageWorkspaces, videoWorkspaces));
  if (services.videoTimelines || services.graphJobs) registerVideoTimelineRoutes(app, services.videoTimelines ?? new VideoTimelineService(svc, services.graph ?? new GraphService(svc.getStore()), videoWorkspaces, services.graphJobs!));
  registerMusicRuntimeStatusRoutes(app, svc);
  registerRuntimeMaintenanceRoutes(app, svc);

  // One media-info service (and its cache) for the preview line and for 图片精修; built on first use.
  let sharedMediaInfo: MediaInfoService | undefined;
  const mediaInfoService = () => sharedMediaInfo ??= new MediaInfoService(svc, { bindingResolver: workspaceBindingHints(imageWorkspaces, videoWorkspaces) });
  registerMaterialRoutes(app, svc, mediaInfoService);
  // Built now (not on first request): it watches the graph jobs, so a refinement that finishes while nobody looks is still recorded and kept like a saved source.
  const imageRefine = services.imageRefine ?? new ImageRefineService(svc, imageWorkspaces, services.graphJobs, mediaInfoService());
  app.addHook('onClose', async () => imageRefine.close());
  registerImageRefineRoutes(app, () => imageRefine);
  registerAsrRoutes(app, svc, services.asr);

  registerProjectRoutes(app, svc, services.projectRetention);
  const automaticRelease = services.automaticReleasePreparation;
  registerSongRoutes(app, new SongService(svc), automaticRelease?.schedule.bind(automaticRelease));
  if (automaticRelease) {
    app.addHook('onListen', async () => { automaticRelease.resumeInterrupted(); });
    app.addHook('onClose', () => automaticRelease.idle());
  }
  const pronunciationChecks = services.pronunciationChecks ?? new SongPronunciationCheckService(svc);
  registerSongProductionRoutes(app, { freezes: new SongCreativeFreezeService(svc), production: new SongProductionService(svc), checks: pronunciationChecks,
    onLicenseConfirmed: automaticRelease?.afterLicenseConfirmed.bind(automaticRelease) });
  // A check the previous process left running is started again (it is free); a stopping server aborts its worker and leaves the row for the next start.
  try { pronunciationChecks.resumeInterrupted(); } catch (error) { console.error("[runtime] pronunciation check resume failed", error instanceof Error ? error.message : String(error)); }
  app.addHook('onClose', async () => { pronunciationChecks.abortAll(); await pronunciationChecks.idle(); });
  registerMusicLibraryRoutes(app,new MusicLibraryService(svc),{webOrigins:services.webOrigins});
  registerSongVersionPackageRoutes(app, new SongVersionPackageService(svc),services.songImportObservations??new SongImportObservationService(svc));
  registerLyricsFidelityRoutes(app, new LyricsFidelityService(svc));
  registerSongHumanAcceptanceRoutes(app, new SongHumanAcceptanceService(svc));
  registerSongReleaseChoiceRoutes(app, new SongReleaseChoiceService(svc));
  registerSongReleaseAuthorizationRoutes(app, new SongReleaseAuthorizationService(svc));
  const automaticMv = services.automaticMvExecution;
  if (automaticMv) {
    app.addHook('onListen', async () => { automaticMv.resumeInterrupted(); });
    app.addHook('onClose', () => automaticMv.stop());
  }
  registerSongMVConfirmationRoutes(app, new SongMVConfirmationService(svc), automaticMv ? record => { if (!isZeroPaidMode()) automaticMv.schedule(record.song_id, record.aspect === '9:16' ? '9x16' : '16x9'); } : undefined);
  registerSongMVAttachmentRoutes(app, services.mvAttachments ?? new SongMVAttachmentService(svc));
  registerSongMVProposalRoutes(app, services.mvProposals ?? new SongMVProposalService(svc));
  registerRuntimeConfigurationRoutes(app, services.runtimeConfiguration ?? new RuntimeConfigurationService(svc, services.sopReworkOperator, services.dramaSop, services.dramaSopExecutions));
  if (services.llmSettings) registerLlmRoutes(app, services.llmSettings);
  registerMusicPipelineRoutes(app, new MusicPipelineService(svc), new MusicPaidConfirmationService(svc));
  registerNativeAudioReviewRoutes(app, services.nativeAudioReviews ?? new NativeAudioReviewService(svc));
  registerMusicModelBoundaryRoutes(app,services.musicModelBoundary ?? new MusicModelBoundaryService(svc));
  registerMusicLyricsAlignmentRoutes(app,services.musicLyricsAlignment ?? new MusicLyricsAlignmentService(svc));
  registerMusicCreativeOmpRoutes(app,services.musicCreativeOmp ?? new MusicCreativeOmpService(svc));
  registerMusicHumanReviewRoutes(app,services.musicHumanReviews ?? new MusicHumanReviewService(svc));
  registerMusicLyricsResolutionRoutes(app,services.musicLyricsResolutions ?? new MusicLyricsResolutionService(svc));
  registerMusicStemsRoutes(app,new MusicStemsService(svc,services.graph ?? new GraphService(svc.getStore())));
  registerLyricsArbitrationRoutes(app, services.lyricsArbitrations ?? new LyricsArbitrationService(svc));
  registerLyricsDisputeReviewV2Routes(app, services.lyricsDisputeReviewV2Operator ? new LyricsDisputeReviewV2Service(svc, services.lyricsDisputeReviewV2Operator) : null);
  registerCloudR2T2ObservationRoutes(app, new CloudR2T2ObservationService(svc));

  registerWorkItemRoutes(app, svc);

  const productionPlans = new ProductionPlanService(svc, services.graphJobs, services.nodeExecutor);
  registerProductionPlanRoutes(app, productionPlans);
  registerPaidSubmissionRoutes(app, svc.getStore());
  registerLeaseRoutes(app, new DriveLeaseService(svc.getStore()));
  registerOperationRunRoutes(app, new OperationRunService(svc.getStore()));
  registerAutopilotRoutes(app, services.autopilot);
  if (services.autopilotOwnership) registerAutopilotOwnership(app, services.autopilotOwnership);
  const autopilotDriver = services.autopilotDriver;
  if (autopilotDriver) {
    // The user's decisions on the page wake the driver; it continues every unfinished production when the server listens (plan section 10.2) and takes no new work after close.
    registerHumanDecisionWake(app, reason => autopilotDriver.wakeAll(reason));
    app.addHook('onListen', async () => { await autopilotDriver.start(); });
    app.addHook('onClose', () => autopilotDriver.stop());
  }

  // ===== v0.3 Increment A: ProjectGraph =====
  const graph = services.graph;
  if (graph) {
    registerGraphRunRoutes(app, services.nodeExecutor);
    registerGraphCoreRoutes(app, graph);
    registerCanvasWorkflowRoutes(app, new CanvasWorkflowService(graph.getStore()));
    registerGraphMigrationRoutes(app, svc, graph, services.workflow);
  }

  // ===== ComfyUI Workflow Library =====
  const workflow = services.workflow ?? (services.graph ? new WorkflowService(services.graph.getStore()) : undefined);
  if (workflow) registerWorkflowRoutes(app, workflow);
  registerPublicWorkflowRoutes(app, services.publicWorkflows ?? new PublicWorkflowService(svc));
  registerInlineBindingRoutes(app, services.inlineBindings ?? new InlineBindingService(svc, imageWorkspaces, videoWorkspaces));
  registerInlineCapabilityRoutes(app, inlineCapabilities);
  const musicWorkspaces = graph && workflow ? new MusicWorkspaceService(svc, graph, workflow, productionPlans) : undefined;
  registerGraphJobRoutes(app, services.graphJobs, services.graph ?? new GraphService(svc.getStore()), services.workflow ?? new WorkflowService(svc.getStore()), svc, musicWorkspaces);
  const workbenchPromptEnhancement = new WorkbenchPromptEnhancement(svc, promptEnhancements, imagePromptEnhancer, videoWorkspaces, musicWorkspaces);
  svc.setPromptEnhancementStage((projectId, input) => workbenchPromptEnhancement.enhance(projectId, input), promptEnhancements);
  registerPromptEnhancementRoutes(app, workbenchPromptEnhancement, promptEnhancements);
  if (musicWorkspaces) registerMusicWorkbenchRoutes(app, musicWorkspaces, services.autoPronunciationCheck ? version => { pronunciationChecks.start(version.song_id, version.version_id); } : undefined);
  registerExecutionBindingEvidenceRoutes(app, new ExecutionBindingEvidenceService(svc, { images: imageWorkspaces, videos: videoWorkspaces, music: musicWorkspaces }));
  const songWorkingVersions=services.songWorkingVersions ?? new SongWorkingVersionService(svc, graph ?? new GraphService(svc.getStore()));
  registerSongWorkingVersionRoutes(app,songWorkingVersions);
  registerSongVersionComparisonRoutes(app,new SongVersionComparisonService(svc,songWorkingVersions));
  registerAdvancedCreationRoutes(app,new AdvancedCreationService(svc,productionPlans,services.dramaSop,workflow,inlineCapabilities));

  registerEventStreamRoutes(app, bus);
  const unsubscribeTaskEvents = svc.getStore().subscribeEvents(event => {
    const item = svc.getStore().getWorkItem(event.task_handle);
    bus.emit('acp', { type: 'task.updated', task_id: event.task_handle, ...(item?.project_id ? { project_id: item.project_id } : {}) });
  });
  app.addHook('onClose', async () => { unsubscribeTaskEvents(); });
  if (services.graphJobs) {
    const unsubscribe = services.graphJobs.subscribe(job => bus.emit('acp', { type: 'graph.job.updated', project_id: job.project_id, task_id: job.job_id, status: job.status }));
    app.addHook('onClose', async () => { unsubscribe(); });
  }

  // Agent and subject APIs retain their original direct and /api aliases.
  if (services.agent) registerAgentRoutes(app, services.agent, bus);
  const subjectStore = services.agent?.getStore() ?? (svc instanceof RuntimeService ? svc.getStore() : undefined);
  const subject = services.subject ?? (subjectStore ? new SubjectService(subjectStore) : undefined);
  if (subject) registerSubjectRoutes(app, subject);
  // 风格预设库: one service for this Runtime (the built-in catalog plus the custom presets of this database). The batches freeze their selection through it, and the routes and the AI draft use it too.
  const stylePresets = new StylePresetService(builtinCatalog(), { ...(subjectStore ? { store: subjectStore } : {}), runner: assetRunner });
  const singers = subject && subjectStore ? new SingerService(subjectStore, subject) : undefined;
  const singerGeneration = singers && subjectStore && services.graphJobs ? new SingerCandidateGenerationService(subjectStore, singers, imageWorkspaces, services.graphJobs, assetRunner, 'singer_candidate_generations', svc, stylePresets) : undefined;
  const appearanceGuide = new SingerAppearanceGuideService(assetRunner, id => svc.readMaterialV2Bytes(id));
  if (singerGeneration) app.addHook('onClose', async () => singerGeneration.close());
  const assets = subject && subjectStore && singers && subjectStore.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='asset_generation_profiles'").get() ? new AssetGenerationService(subjectStore, subject, singers, id => { svc.resolveMaterialFile(id); }) : undefined;
  let assetGeneration: CandidateGenerationService | undefined;
  if (assets && subjectStore) {
    const generation = services.graphJobs ? new CandidateGenerationService(subjectStore, { get: id => assets.owner(id), registerCandidates: (id, input) => assets.registerCandidates(id, input) }, imageWorkspaces, services.graphJobs, assetRunner, 'asset_candidate_generations', svc, stylePresets) : undefined;
    assetGeneration = generation;
    const auditions = services.graphJobs ? new VoiceAuditionService(svc, services.graph ?? new GraphService(svc.getStore()), services.workflow ?? new WorkflowService(svc.getStore()), services.graphJobs, { get: id => assets.get(id) }) : undefined;
    if (auditions) app.addHook('onClose', async () => auditions.close());
    registerAssetGenerationRoutes(app, assets, appearanceGuide, generation, singerGeneration, auditions);
    if (generation) app.addHook('onClose', async () => generation.close());
  }
  if (singers) registerSingerRoutes(app, singers, singerGeneration, appearanceGuide, assets ? { assets, generation: assetGeneration } : undefined);
  // 风格预设库 (docs/plans/style-preset-library-20261108.md): the built-in catalog, read-only; the candidate services above freeze their own copy of what a batch selects.
  registerStylePresetRoutes(app, stylePresets, svc instanceof RuntimeService ? new StylePresetExampleService(svc, stylePresets) : undefined);
  registerPromptGeneratorRoutes(app, new PromptGeneratorService(svc, promptEnhancements, stylePresets, new PromptEnhancementService(svc, services.promptReverseRunner, services.promptEnhancementAdmission)));
  registerMaterialLibraryRoutes(app, new MaterialLibraryService(svc, assets));
  const mvOptions = { singers, automatic: Boolean(automaticMv) };
  registerMvPipelineRoutes(app, new MvPipelineService(svc, mvOptions), automaticMv);
  registerMvEvalRoutes(app, svc.getStore().db);
  // The home page board composes the services above; it reads only and decides nothing.
  const boardMv = new MvPipelineService(svc, mvOptions);
  workBoardInvalidation.bind(registerWorkBoardRoutes(app, new WorkBoardService({ runtime: svc, music: new MusicPipelineService(svc), mv: boardMv, singers: singers ?? null,
    license: new MusicLicenseService(svc), videos: videoWorkspaces, images: imageWorkspaces, tasks: taskObservation }, services.workBoard)));

  registerDanceProductionRoutes(app, svc, bus, services.danceMotion);
  registerACPToolRoutes(app);
  if (services.productionEvaluations) registerProductionEvaluationRoutes(app, services.productionEvaluations);
  if (services.dramaSop) registerDramaSopRoutes(app, services.dramaSop, services.dramaSopPreparation, services.sopReworkOperator, () => autopilotOwnershipOf(app));
  if (services.dramaSopExecutions) registerDramaSopExecutionRoutes(app, services.dramaSopExecutions, () => autopilotOwnershipOf(app));
  if (services.dramaSopExecutions) registerDramaSopObserveRoutes(app,new SopExecutionObserver(svc.getStore().db));
  registerSopProfileRefreshRoutes(app, services.dramaSopProfileRefresh);
  registerSopBudgetRoutes(app, services.sopBudget);
  registerSopReworkRoutes(app,services.dramaSop,services.sopRework,services.sopReworkOperator,() => autopilotOwnershipOf(app));
  registerSopQualityReportRoutes(app, services.dramaSop);
  registerSopCheckpointRoutes(app, services.dramaSop, services.sopReworkOperator);
  if (services.h3MotionSop) registerH3MotionSopRoutes(app, services.h3MotionSop);
  registerDistributionRoutes(app, services.distribution ?? new DistributionManager({store:svc.getStore()}), svc, services.llmSettings);
  registerSkillRoutes(app, svc.getStore());
  registerWorkflowCatalogRoutes(app, svc.getStore());

  return app;
}
import { registerSopBudgetRoutes } from "./sop/routes/sop-budget.ts";
import type { SopRunningHubBudgetLedger } from "./sop/runninghub-budget-ledger.ts";
