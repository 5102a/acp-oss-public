import {getReleaseEvaluation,listReleaseEvaluations,getAttentionRubric,listAttentionEvaluations,getAttentionEvaluation} from './distribution/evaluation-reports.ts';
import { listMaterialsV2 } from './assets/material-read.ts';
import {
  Attempt as AttemptSchema,
  BaselineChangeProposal as BaselineChangeProposalSchema,
  GpuHealthResponse,
  GraphPatch as GraphPatchSchema,
  GraphJob as GraphJobSchema,
  GraphJobEvent as GraphJobEventSchema,
  SubmitGraphJobInput as SubmitGraphJobInputSchema,
  Lineage as LineageSchema,
  MaterialBinding as MaterialBindingSchema,
  MaterialDescriptor as MaterialDescriptorSchema,
  RegisterBinaryMaterialQuery as RegisterBinaryMaterialQuerySchema,
  ResumableUploadStatus as ResumableUploadStatusSchema,
  PlatformError,
  Project as ProjectSchema,
  ProjectBaseline as ProjectBaselineSchema,
  ProjectGraph as ProjectGraphSchema,
  WorkItem as WorkItemSchema,
  WorkItemRecoveryResult as WorkItemRecoveryResultSchema,
  RunEvent as RunEventSchema,
  CreateWorkflowDocumentResult as CreateWorkflowDocumentResultSchema,
  UpdateWorkflowDocumentResult as UpdateWorkflowDocumentResultSchema,
  WorkflowLibraryDetail as WorkflowLibraryDetailSchema,
  WorkflowLibraryList as WorkflowLibraryListSchema,
  type GpuHealth,
} from "@acp/contract";
import { sha256 } from "@noble/hashes/sha2.js";
import * as Contract from "@acp/contract";
import type { z } from "zod";
import { createRuntimeFetch, createRuntimeRequests, parseRuntimeInput, parseRuntimeSchema, parseRuntimeResponse, readRuntimeResponse, type HttpRequestOptions } from './http-transport.ts';
export type { HttpRequestOptions } from './http-transport.ts';
import { createImageApi, type ImageApi } from './image/index.ts';
import { createMusicApi, createNativeAudioReviewApi, createSongApi, type MusicApi, type NativeAudioReviewApi, type SongApi } from './music/index.ts';
import { createVideoApi, type VideoApi } from './video/index.ts';
import { createAssetsApi, type AssetsApi } from './assets/index.ts';
import { getMaterialMediaInfo } from './assets/material-library.ts';
import { createWorkflowsApi, type WorkflowsApi } from './workflows/index.ts';
import { createDistributionApi, type DistributionApi } from './distribution/index.ts';
import { createProductionPlanApi, createTasksApi, type ProductionPlanApi, type TasksApi } from './tasks/index.ts';
import { createAgentApi, type AgentApi } from './agent/index.ts';
import { createProjectsApi, listProjects, type ProjectsApi } from './projects/index.ts';
import { createSystemApi, type SystemApi } from './system/index.ts';
import { createScreenwritingApi } from './system/screenwriting.ts';
import { createAutopilotApi, type AutopilotApi } from './autopilot/index.ts';
import type {
  DescribeResult,
  Estimate,
  MaterialView,
  PlanResult,
  ResolutionSnapshot,
  SubmitRequest,
  SubmitResult,
  TaskView,
  ValidationResult,
  RunEvent,
  Project,
  ProjectBaseline,
  BaselineChangeProposal,
  WorkItem,
  WorkItemRecoveryResult,
  Attempt,
  MaterialDescriptor,
  Lineage,
  MaterialBinding,
  ExecutionProfile,
  CreateProjectInput,
  CreateBaselineInput,
  CreateWorkItemInput,
  RegisterMaterialInput,
  RegisterBinaryMaterialQuery,
  ResumableUploadStatus,
  MaterialRole,
  ProjectGraph,
  GraphPatch,
  GraphJob,
  GraphJobEvent,
  SubmitGraphJobInput,
  GraphValidationResult,
  ExecutionSnapshot,
  ImpactAnalysis,
  AgentRunView,
  AgentDecisionRecord,
  StartAgentRunInput,
  AgentSession,
  AgentStepResponse,
  AgentMentionRef,
  DanceMotionRecipeInput,
  DanceMotionRecipeResult,
  DistributionRun,
  ChannelPlatform,
  CreateWorkflowDocumentInput,
  CreateWorkflowDocumentResult,
  UpdateWorkflowDocumentInput,
  UpdateWorkflowDocumentResult,
  WorkflowLibraryDetail,
  WorkflowLibraryList,
} from "@acp/contract";
import type { CreativePlatformApi, GraphJobsApi, ReconcileResult } from "./index.ts";
export { PlatformError } from "@acp/contract";

export interface HttpCreativePlatformApiOptions extends HttpRequestOptions {
  /** e.g. http://127.0.0.1:8789 */
  baseUrl: string;
  /** Optional fetch override (tests). Defaults to global fetch. */
  fetch?: typeof globalThis.fetch;
  /** The web credential for the user's decision routes (header x-acp-human-token). Only the web page and tests pass it; agents and the CLI never do. */
  humanToken?: string;
}

/**
 * Thin stateless HTTP client over the Runtime Host. All errors are normalized
 * into a PlatformError carrying the stable code + a `fix` hint.
 */
export class HttpCreativePlatformApi implements CreativePlatformApi, GraphJobsApi {
  readonly baseUrl: string;
  private readonly doFetch: ReturnType<typeof createRuntimeFetch>;
  private readonly requests: ReturnType<typeof createRuntimeRequests>;
  readonly image: ImageApi;
  readonly music: MusicApi;
  /** Songs, versions, lyrics reports and human acceptances (the standalone song client, on this client's transport and credential). */
  readonly songs: SongApi;
  /** The Runtime's native audio reviews of a song version. */
  readonly nativeAudioReviews: NativeAudioReviewApi;
  /** Production plans (read, advance, cancel; the stage review is the page's decision). */
  readonly productionPlans: ProductionPlanApi;
  readonly video: VideoApi;
  readonly assets: AssetsApi;
  readonly workflows: WorkflowsApi;
  readonly distribution: DistributionApi;
  readonly tasks: TasksApi;
  readonly agent: AgentApi;
  readonly projects: ProjectsApi;
  readonly system: SystemApi;
  readonly screenwriting: ReturnType<typeof createScreenwritingApi>;
  /** The production autopilot (create, read, wake, pause, resume, end; the user's confirmation is the page's human-only route and has no method here). */
  readonly autopilot: AutopilotApi;
  getDramaSopCheckpoint(project:string,run:string,stage:'A1'|'E1'):Promise<Contract.SopCheckpointState>{return this.requestSchema(Contract.SopCheckpointState,'GET',this.dramaSopPath(project,run)+'/checkpoint-state?stage='+stage);}
  private async checkpointWrite<T>(schema:{parse(x:unknown):T},project:string,run:string,action:string,body:unknown,token:string):Promise<T>{if(!token.trim())throw new PlatformError('VALIDATION_FAILED','缺少checkpoint独立身份凭据','配置对应human/operator凭据。',403);const path=this.dramaSopPath(project,run)+'/'+action,response=await this.doFetch(this.url(path),{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+token},body:JSON.stringify(body)});return this.responseSchema(schema,await this.readResponse('POST',path,response),path);}
  setDramaSopCheckpointPolicy(p:string,r:string,input:Contract.SopCheckpointPolicySetRequest,operatorToken:string):Promise<Contract.SopCheckpointPolicy>{return this.checkpointWrite(Contract.SopCheckpointPolicy,p,r,'checkpoint-policy',this.inputSchema(Contract.SopCheckpointPolicySetRequest,input),operatorToken);}
  /** The user's A1/E1 approval (the web page button): 403 HUMAN_ONLY unless the client carries the web credential, which only the page's proxy adds. The Runtime writes the page identity, so no Bearer credential is needed. */
  approveDramaSopCheckpoint(p:string,r:string,input:Contract.SopCheckpointApprovalRequest):Promise<Contract.SopCheckpointState>{return this.requestSchema(Contract.SopCheckpointState,'POST',this.dramaSopPath(p,r)+'/checkpoint-approve',this.inputSchema(Contract.SopCheckpointApprovalRequest,input));}
  reconcileDramaSopCheckpointPreExecution(p:string,r:string,input:Contract.SopCheckpointReconcileRequest,operatorToken:string):Promise<Contract.SopCheckpointReconcileResult>{return this.checkpointWrite(Contract.SopCheckpointReconcileResult,p,r,'checkpoint-reconcile-preexecution',this.inputSchema(Contract.SopCheckpointReconcileRequest,input),operatorToken);}
  reconcileDramaSopCheckpointNativeError(p:string,r:string,input:Contract.SopCheckpointNativeErrorReconcileRequest,operatorToken:string):Promise<Contract.SopCheckpointNativeErrorReconcileResult>{return this.checkpointWrite(Contract.SopCheckpointNativeErrorReconcileResult,p,r,'checkpoint-reconcile-native-error',this.inputSchema(Contract.SopCheckpointNativeErrorReconcileRequest,input),operatorToken);}
  adoptVerifiedDramaSopCheckpointReport(p:string,r:string,input:Contract.SopCheckpointAdoptVerifiedReportRequest,operatorToken:string):Promise<Contract.SopCheckpointAdoptVerifiedReportResult>{return this.checkpointWrite(Contract.SopCheckpointAdoptVerifiedReportResult,p,r,'checkpoint-adopt-verified-report',this.inputSchema(Contract.SopCheckpointAdoptVerifiedReportRequest,input),operatorToken);}
  demoReviewDramaSopCheckpoint(p:string,r:string,input:Contract.SopCheckpointActionRequest,operatorToken:string):Promise<Contract.SopCheckpointState>{return this.checkpointWrite(Contract.SopCheckpointState,p,r,'checkpoint-demo-review',this.inputSchema(Contract.SopCheckpointActionRequest,input),operatorToken);}

  constructor(opts: HttpCreativePlatformApiOptions | string) {
    const cfg = typeof opts === "string" ? { baseUrl: opts } : opts;
    this.baseUrl = cfg.baseUrl.replace(/\/+$/, "");
    const baseFetch = cfg.fetch ?? globalThis.fetch.bind(globalThis), humanToken = cfg.humanToken;
    const authenticatedFetch: typeof fetch = humanToken ? ((input, init) => { const headers = { ...Object.fromEntries(new Headers(init?.headers)), 'x-acp-human-token': humanToken }; return baseFetch(input, { ...init, headers }); }) : baseFetch;
    this.doFetch = createRuntimeFetch(authenticatedFetch, cfg);
    this.requests = createRuntimeRequests(this.baseUrl, this.doFetch);
    this.image = createImageApi(this.requestSchema.bind(this), this.inputSchema.bind(this));
    this.music = createMusicApi(this.requestSchema.bind(this), this.inputSchema.bind(this), this.request.bind(this), this.responseSchema.bind(this));
    // The standalone clients take a base URL and a fetch: they get this client's (credential included), with the same deadline and signal.
    const shared = { timeoutMs: cfg.timeoutMs, signal: cfg.signal };
    this.songs = createSongApi(this.baseUrl, authenticatedFetch, shared);
    this.nativeAudioReviews = createNativeAudioReviewApi(this.baseUrl, authenticatedFetch, shared);
    this.productionPlans = createProductionPlanApi(this.baseUrl, authenticatedFetch, shared);
    this.video = createVideoApi(this.requestSchema.bind(this), this.inputSchema.bind(this));
    this.assets = createAssetsApi(this.requestSchema.bind(this), this.inputSchema.bind(this));
    this.workflows = createWorkflowsApi(this.requestSchema.bind(this), this.inputSchema.bind(this));
    this.distribution = createDistributionApi(this.requestSchema.bind(this), this.inputSchema.bind(this));
    this.tasks = createTasksApi(this.requestSchema.bind(this), this.inputSchema.bind(this));
    this.agent = createAgentApi(this.requestSchema.bind(this), this.inputSchema.bind(this));
    this.projects = createProjectsApi(this.requestSchema.bind(this));
    this.system = createSystemApi(this.requestSchema.bind(this));
    this.screenwriting = createScreenwritingApi(this.requestSchema.bind(this));
    this.autopilot = createAutopilotApi(this.requestSchema.bind(this));
  }

  private url(path: string): string {
    return `${this.baseUrl}${path}`;
  }

  private async parse(res: Response): Promise<unknown> {
    return parseRuntimeResponse(res);
  }

  private async request<T>(method: string, path: string, body?: unknown, headers?: Record<string, string>, options?: HttpRequestOptions): Promise<T> {
    return this.requests.request<T>(method, path, body, headers, options);
  }

  private async readResponse<T>(method: string, path: string, res: Response): Promise<T> {
    return readRuntimeResponse<T>(method, path, res);
  }

  private async requestSchema<T>(schema: { parse(data: unknown): T }, method: string, path: string, body?: unknown, headers?: Record<string, string>, options?: HttpRequestOptions): Promise<T> {
    return this.requests.requestSchema(schema, method, path, body, headers, options);
  }

  private responseSchema<T>(schema: { parse(data: unknown): T }, data: unknown, endpoint: string): T {
    return parseRuntimeSchema(schema, data, endpoint);
  }

  private inputSchema<T>(schema: { parse(data: unknown): T }, input: unknown): T {
    return parseRuntimeInput(schema, input);
  }

  async configureNativeReview(input: Contract.ConfigureNativeReviewInput, credential: string): Promise<Contract.ConfigureNativeReviewResult> {
    if (!credential?.trim()) throw new PlatformError('VALIDATION_FAILED', '缺少配置管理员凭据', '配置 ACP_SOP_OPERATOR_TOKEN。', 403);
    const path = '/runtime/configuration/native-review', body = this.inputSchema(Contract.ConfigureNativeReviewInput, input);
    const response = await this.doFetch(this.url(path), { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${credential}` }, body: JSON.stringify(body), redirect: 'error' });
    return this.responseSchema(Contract.ConfigureNativeReviewResult, await this.readResponse('POST', path, response), path);
  }
  async registerSopExecutionProfile(input: Contract.RegisterSopExecutionProfileInput, credential: string): Promise<Contract.RegisterSopExecutionProfileResult> {
    if (!credential?.trim()) throw new PlatformError('VALIDATION_FAILED', '缺少配置管理员凭据', '配置 ACP_SOP_OPERATOR_TOKEN。', 403);
    const path = '/production/sop-profile-register', body = this.inputSchema(Contract.RegisterSopExecutionProfileInput, input);
    const response = await this.doFetch(this.url(path), { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${credential}` }, body: JSON.stringify(body), redirect: 'error' });
    return this.responseSchema(Contract.RegisterSopExecutionProfileResult, await this.readResponse('POST', path, response), path);
  }
  async configureSyncNet(input: Contract.ConfigureSyncNetInput): Promise<Contract.ConfigureSyncNetResult> {
    const path = '/runtime/configuration/syncnet', body = this.inputSchema(Contract.ConfigureSyncNetInput, input);
    const response = await this.doFetch(this.url(path), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), redirect: 'error' });
    return this.responseSchema(Contract.ConfigureSyncNetResult, await this.readResponse('POST', path, response), path);
  }
  reconcileNativeAVLock(input: Contract.NativeAVReconcileInput): Promise<Contract.NativeAVReconcileResult> {
    return this.requestSchema(Contract.NativeAVReconcileResult, 'POST', '/runtime/media-review/reconcile-lock', this.inputSchema(Contract.NativeAVReconcileInput, input));
  }
  reconcileNativeAVCompletedImage(input: Contract.NativeAVReconcileInput): Promise<Contract.NativeAVReconcileResult> {
    return this.requestSchema(Contract.NativeAVReconcileResult, 'POST', '/runtime/media-review/reconcile-completed-image', this.inputSchema(Contract.NativeAVReconcileInput, input));
  }
  reconcileNativeAVGatewayLost(input: Contract.NativeAVReconcileInput): Promise<Contract.NativeAVReconcileResult> {
    return this.requestSchema(Contract.NativeAVReconcileResult, 'POST', '/runtime/media-review/reconcile-gateway-lost', this.inputSchema(Contract.NativeAVReconcileInput, input));
  }

  prepareGenerationCopies(projectId: string, nodeId: string, input: Contract.PrepareGenerationCopiesInput): Promise<Contract.PreparedGenerationCopies> {
    return this.requestSchema(Contract.PreparedGenerationCopies, 'POST', `/projects/${encodeURIComponent(projectId)}/graph/nodes/${encodeURIComponent(nodeId)}/generation-copies`, this.inputSchema(Contract.PrepareGenerationCopiesInput, input));
  }

  submitGraphJob(projectId: string, nodeId: string, input: SubmitGraphJobInput): Promise<GraphJob> {
    const body = this.inputSchema(SubmitGraphJobInputSchema, input);
    return this.requestSchema(GraphJobSchema, "POST", `/projects/${encodeURIComponent(projectId)}/graph/nodes/${encodeURIComponent(nodeId)}/jobs`, body);
  }

  getGraphJob(jobId: string): Promise<GraphJob> {
    return this.requestSchema(GraphJobSchema, "GET", `/graph/jobs/${encodeURIComponent(jobId)}`);
  }

  /** Read-only: provider identity (provider, request_hash, external task id, state, site) of every node run of a job. */
  async getGraphJobProviderTasks(jobId: string): Promise<Contract.GraphJobProviderTasks> {
    const path = `/graph/jobs/${encodeURIComponent(jobId)}/provider-tasks`;
    // Older Runtimes ignore this opt-in; older strict clients still receive the original response shape.
    const response = await this.doFetch(this.url(path), { method: 'GET', headers: { 'x-acp-provider-diagnostics': 'v3' } });
    return this.responseSchema(Contract.GraphJobProviderTasks, await this.readResponse('GET', path, response), path);
  }

  listProjectGraphJobs(projectId: string, nodeId?: string): Promise<GraphJob[]> {
    const query=this.inputSchema(Contract.GraphJobListQuery,{node_id:nodeId});
    return this.requestSchema(Contract.GraphJobListResponse, "GET", `/projects/${encodeURIComponent(projectId)}/graph/jobs${query.node_id?'?node_id='+encodeURIComponent(query.node_id):''}`).then((result) => result.jobs);
  }
  getGraphCloudQueueLoad() { return this.requestSchema(Contract.GraphCloudQueueLoad,'GET','/graph/queue-load'); }

  listGraphJobEvents(jobId: string, sinceSeq = 0): Promise<GraphJobEvent[]> {
    if (!Number.isSafeInteger(sinceSeq) || sinceSeq < 0) throw new PlatformError("VALIDATION_FAILED", "事件序号必须为非负整数", "使用上次读取的 seq。", 400);
    return this.requestSchema(GraphJobEventSchema.array(), "GET", `/graph/jobs/${encodeURIComponent(jobId)}/events?since=${sinceSeq}`);
  }

  cancelGraphJob(jobId: string): Promise<GraphJob> {
    return this.requestSchema(GraphJobSchema, "POST", `/graph/jobs/${encodeURIComponent(jobId)}/cancel`, {});
  }

  /** Server-side paid gate: read-only quote of what a graph job on this node would submit (domain, cap target, confirm_token). */
  paidQuote(projectId: string, nodeId: string, input: Contract.PaidQuoteRequest): Promise<Contract.PaidQuote> {
    return this.requestSchema(Contract.PaidQuote, "POST", `/projects/${encodeURIComponent(projectId)}/graph/nodes/${encodeURIComponent(nodeId)}/paid-quote`, this.inputSchema(Contract.PaidQuoteRequest, input));
  }

  createPaidAuthorization(input: Contract.CreatePaidAuthorizationInput): Promise<Contract.PaidAuthorizationResult> {
    return this.requestSchema(Contract.PaidAuthorizationResult, "POST", "/paid-authorizations", this.inputSchema(Contract.CreatePaidAuthorizationInput, input));
  }

  listPaidSubmissions(projectId: string, targetKey?: string): Promise<Contract.PaidSubmissionRecord[]> {
    const query = new URLSearchParams({ project_id: projectId, ...(targetKey === undefined ? {} : { target_key: targetKey }) });
    return this.requestSchema(Contract.PaidSubmissionListResponse, "GET", `/paid-submissions?${query}`).then((result) => result.submissions);
  }

  getPaidCaps(projectId: string, targetKey?: string): Promise<Contract.PaidCapsResponse> {
    const query = new URLSearchParams({ project_id: projectId, ...(targetKey === undefined ? {} : { target_key: targetKey }) });
    return this.requestSchema(Contract.PaidCapsResponse, "GET", `/paid-caps?${query}`);
  }

  getPaidSubmissionPolicy(): Promise<Contract.PaidSubmissionPolicyView> {
    return this.requestSchema(Contract.PaidSubmissionPolicyView, "GET", "/paid-submission-policy");
  }

  /**
   * docs/product-spec.md 5.3: clear the safety stop of one paid target. The Runtime allows it only while its own health check passes and every blocking submission is a
   * definite failure; an unknown outcome needs `verified_no_charge` (the agent's RunningHub task-list statement), which is kept in the audit row.
   */
  releasePaidTarget(targetKey: string, input: Contract.PaidReleaseInput): Promise<Contract.PaidReleaseResult> {
    return this.requestSchema(Contract.PaidReleaseResult, "POST", `/paid-submissions/${encodeURIComponent(targetKey)}/release`, this.inputSchema(Contract.PaidReleaseInput, input));
  }


  getLatestNodeRun(projectId: string, nodeId: string) {
    return this.requestSchema(Contract.GraphRunLatestResponse, "GET", `/projects/${encodeURIComponent(projectId)}/graph/nodes/${encodeURIComponent(nodeId)}/runs/latest`);
  }

  listNodeRuns(projectId: string, nodeId: string) {
    return this.requestSchema(Contract.GraphNodeRunChoicesResponse, "GET", `/projects/${encodeURIComponent(projectId)}/graph/nodes/${encodeURIComponent(nodeId)}/runs`);
  }

  listProjectNodeRuns(projectId: string) {
    return this.requestSchema(Contract.GraphRunHistoryResponse, "GET", `/projects/${encodeURIComponent(projectId)}/graph/node-runs`);
  }

  getNodeRun(runId: string) {
    return this.requestSchema(Contract.GraphRunRecordResponse, "GET", `/graph/node-runs/${encodeURIComponent(runId)}`);
  }

  runGraphNodeSync(projectId: string, nodeId: string, input: z.input<typeof Contract.GraphRunInput> = {}, options?: HttpRequestOptions) {
    return this.requestSchema(Contract.GraphRunResult, "POST", `/projects/${encodeURIComponent(projectId)}/graph/nodes/${encodeURIComponent(nodeId)}/run`, this.inputSchema(Contract.GraphRunInput, input), undefined, options);
  }

  resolveGate(projectId: string, nodeId: string, input: z.input<typeof Contract.GateResolveInput>) {
    return this.requestSchema(Contract.GateResolveResponse, "POST", `/projects/${encodeURIComponent(projectId)}/graph/nodes/${encodeURIComponent(nodeId)}/gate/resolve`, this.inputSchema(Contract.GateResolveInput, input));
  }

  applyStylistChoice(projectId: string, nodeId: string, input: z.input<typeof Contract.StylistApplyInput>) {
    return this.requestSchema(Contract.StylistApplyResponse, "POST", `/projects/${encodeURIComponent(projectId)}/graph/nodes/${encodeURIComponent(nodeId)}/stylist/apply`, this.inputSchema(Contract.StylistApplyInput, input));
  }

  previewWriterProposal(projectId: string, nodeId: string, target: z.input<typeof Contract.WriterPreviewInput>["target"]) {
    return this.requestSchema(Contract.WriterPreviewResponse, "POST", `/projects/${encodeURIComponent(projectId)}/graph/nodes/${encodeURIComponent(nodeId)}/writer-proposals/preview`, this.inputSchema(Contract.WriterPreviewInput, { target }));
  }

  applyWriterProposal(projectId: string, nodeId: string, input: z.input<typeof Contract.WriterApplyInput>) {
    return this.requestSchema(Contract.WriterApplyResponse, "POST", `/projects/${encodeURIComponent(projectId)}/graph/nodes/${encodeURIComponent(nodeId)}/writer-proposals/apply`, this.inputSchema(Contract.WriterApplyInput, input));
  }

  previewDirectorProposal(projectId: string, nodeId: string) {
    return this.requestSchema(Contract.DirectorPreviewResponse, "POST", `/projects/${encodeURIComponent(projectId)}/graph/nodes/${encodeURIComponent(nodeId)}/director-proposals/preview`, {});
  }

  applyDirectorProposal(projectId: string, nodeId: string, input: z.input<typeof Contract.DirectorApplyInput>) {
    return this.requestSchema(Contract.DirectorApplyResponse, "POST", `/projects/${encodeURIComponent(projectId)}/graph/nodes/${encodeURIComponent(nodeId)}/director-proposals/apply`, this.inputSchema(Contract.DirectorApplyInput, input));
  }

  preflightDistributionNode(projectId: string, nodeId: string) {
    return this.requestSchema(Contract.GraphDeliveryPreflightResponse, "POST", `/projects/${encodeURIComponent(projectId)}/graph/nodes/${encodeURIComponent(nodeId)}/delivery/preflight`, {});
  }










  transcribeSpeech(projectId: string, input: Contract.R2T2TranscriptionRequestInput, options?: HttpRequestOptions) {
    return this.requestSchema(Contract.R2T2TranscriptionResponse, "POST", `/projects/${encodeURIComponent(projectId)}/asr/transcribe`, this.inputSchema(Contract.R2T2TranscriptionRequest, input), undefined, options);
  }

  getR2T2CpuBinding(projectId: string) {
    return this.requestSchema(Contract.R2T2CpuBinding, "GET", `/projects/${encodeURIComponent(projectId)}/asr/cpu-binding`);
  }

  importR2T2Workflow(projectId: string, builtinWorkflowId: Contract.R2T2ImportWorkflowRequest["builtin_workflow_id"]) {
    return this.requestSchema(Contract.WorkflowLibraryDetail, "POST", `/projects/${encodeURIComponent(projectId)}/asr/workflows/import`,
      this.inputSchema(Contract.R2T2ImportWorkflowRequest, { builtin_workflow_id: builtinWorkflowId }));
  }

  generateSrtSubtitles(projectId: string, input: Contract.R2T2TranscriptionRequestInput, options?: HttpRequestOptions) {
    return this.requestSchema(Contract.R2T2TranscriptionResponse, "POST", `/projects/${encodeURIComponent(projectId)}/asr/subtitles`, this.inputSchema(Contract.R2T2TranscriptionRequest, input), undefined, options);
  }

  cancelSpeechTranscription(projectId: string, transcriptionId: string) {
    return this.requestSchema(Contract.HttpOkResponse, "POST", `/projects/${encodeURIComponent(projectId)}/asr/${encodeURIComponent(transcriptionId)}/cancel`, {});
  }

  getSpeechTranscription(projectId: string, transcriptionId: string) {
    return this.requestSchema(Contract.R2T2TranscriptionResponse, "GET", `/projects/${encodeURIComponent(projectId)}/asr/${encodeURIComponent(transcriptionId)}`);
  }





  async getGpuHealth(): Promise<GpuHealth> {
    const response = await this.doFetch(this.url("/health/gpu"));
    if (!response.ok) {
      if (response.status === 503) {
        const health = GpuHealthResponse.safeParse(await this.parse(response.clone()).catch(() => undefined));
        if (health.success) return health.data;
      }
      await this.readResponse('GET', '/health/gpu', response);
    }
    return this.responseSchema(GpuHealthResponse, await this.parse(response), "GET /health/gpu");
  }

  describe(pipeline: string): Promise<DescribeResult> {
    return this.requestSchema(Contract.DescribeResult, "GET", `/describe/${encodeURIComponent(pipeline)}`);
  }
  validate(req: SubmitRequest): Promise<ValidationResult> {
    return this.requestSchema(Contract.ValidationResult, "POST", "/validate", this.inputSchema(Contract.SubmitRequest, req));
  }
  plan(req: SubmitRequest): Promise<PlanResult> {
    return this.requestSchema(Contract.PlanResult, "POST", "/plan", this.inputSchema(Contract.SubmitRequest, req));
  }
  estimate(req: SubmitRequest): Promise<Estimate> {
    return this.requestSchema(Contract.Estimate, "POST", "/estimate", this.inputSchema(Contract.SubmitRequest, req));
  }
  submit(req: SubmitRequest): Promise<SubmitResult> {
    return this.requestSchema(Contract.SubmitResult, "POST", "/submit", this.inputSchema(Contract.SubmitRequest, req));
  }
  status(taskHandle: string): Promise<TaskView> {
    return this.requestSchema(Contract.TaskView, "GET", `/status/${encodeURIComponent(taskHandle)}`);
  }
  events(taskHandle: string, sinceSeq?: number): Promise<RunEvent[]> {
    const q = sinceSeq !== undefined ? `?since=${sinceSeq}` : "";
    return this.requestSchema(Contract.RunEvent.array(), "GET", `/events/${encodeURIComponent(taskHandle)}${q}`);
  }
  cancel(taskHandle: string): Promise<TaskView> {
    return this.requestSchema(Contract.TaskView, "POST", `/cancel/${encodeURIComponent(taskHandle)}`);
  }
  reconcile(): Promise<ReconcileResult> {
    return this.requestSchema(Contract.RuntimeReconcileResponse, "POST", "/reconcile");
  }
  inspect(runId: string): Promise<ResolutionSnapshot> {
    return this.requestSchema(Contract.ResolutionSnapshot, "GET", `/inspect/${encodeURIComponent(runId)}`);
  }
  listMaterials(): Promise<MaterialView[]> {
    return this.requestSchema(Contract.MaterialView.array(), "GET", "/materials");
  }
  getMaterial(materialId: string): Promise<MaterialView> {
    return this.requestSchema(Contract.MaterialView, "GET", `/materials/${encodeURIComponent(materialId)}`);
  }
  async downloadMaterial(materialId: string, options?: HttpRequestOptions): Promise<{ kind: string; bytes: Uint8Array }> {
    const path = `/materials/${encodeURIComponent(materialId)}/download`;
    const res = await this.doFetch(this.url(path), options);
    if (!res.ok) await this.readResponse('GET', path, res);
    const kind = res.headers.get("content-type") ?? "application/octet-stream";
    const buf = new Uint8Array(await res.arrayBuffer());
    return { kind, bytes: buf };
  }

  // ---- Increment A: Project / Baseline ----
  createProject(input: CreateProjectInput): Promise<Project> {
    return this.requestSchema(ProjectSchema, "POST", "/projects", this.inputSchema(Contract.CreateProjectInput, input));
  }
  getProject(projectId: string): Promise<Project> {
    return this.requestSchema(ProjectSchema, "GET", `/projects/${encodeURIComponent(projectId)}`);
  }
  listProjects(): Promise<Project[]> {
    return listProjects(this.requestSchema.bind(this));
  }
  archiveProject(projectId: string): Promise<Project> {
    return this.requestSchema(ProjectSchema, "POST", `/projects/${encodeURIComponent(projectId)}/archive`);
  }
  createBaseline(projectId: string, input: CreateBaselineInput): Promise<ProjectBaseline> {
    return this.requestSchema(ProjectBaselineSchema, "POST", `/projects/${encodeURIComponent(projectId)}/baselines`, this.inputSchema(Contract.CreateBaselineInput, input));
  }
  lockBaseline(projectId: string, baselineId?: string): Promise<ProjectBaseline> {
    return this.requestSchema(ProjectBaselineSchema, "POST", `/projects/${encodeURIComponent(projectId)}/baselines/lock`, { baseline_id: baselineId ?? null });
  }
  proposeBaselineChange(projectId: string, changes: Record<string, unknown>): Promise<BaselineChangeProposal> {
    return this.requestSchema(BaselineChangeProposalSchema, "POST", `/projects/${encodeURIComponent(projectId)}/baselines/propose-change`, { changes });
  }
  getBaselineProposal(proposalId: string): Promise<BaselineChangeProposal> {
    return this.requestSchema(BaselineChangeProposalSchema, "GET", `/baseline-proposals/${encodeURIComponent(proposalId)}`);
  }
  listBaselineProposals(projectId: string): Promise<BaselineChangeProposal[]> {
    return this.requestSchema(BaselineChangeProposalSchema.array(), "GET", `/projects/${encodeURIComponent(projectId)}/baseline-proposals`);
  }
  decideBaselineProposal(proposalId: string, decision: "accepted" | "rejected"): Promise<BaselineChangeProposal> {
    return this.requestSchema(BaselineChangeProposalSchema, "POST", `/baseline-proposals/${encodeURIComponent(proposalId)}/${decision === "accepted" ? "accept" : "reject"}`, {});
  }
  getCurrentBaseline(projectId: string): Promise<ProjectBaseline> {
    return this.requestSchema(ProjectBaselineSchema, "GET", `/projects/${encodeURIComponent(projectId)}/baselines/current`);
  }

  // ---- Increment A: WorkItem / Attempt ----
  createWorkItem(input: CreateWorkItemInput): Promise<WorkItem> {
    return this.requestSchema(WorkItemSchema, "POST", "/workitems", this.inputSchema(Contract.CreateWorkItemInput, input));
  }
  getWorkItem(workitemId: string): Promise<WorkItem> {
    return this.requestSchema(WorkItemSchema, "GET", `/workitems/${encodeURIComponent(workitemId)}`);
  }
  listWorkItems(projectId?: string): Promise<WorkItem[]> {
    const q = projectId ? `?project_id=${encodeURIComponent(projectId)}` : "";
    return this.requestSchema(WorkItemSchema.array(), "GET", `/workitems${q}`);
  }
  listWorkItemEvents(workitemId: string, sinceSeq?: number): Promise<RunEvent[]> {
    const q = sinceSeq === undefined ? "" : `?since=${encodeURIComponent(String(sinceSeq))}`;
    return this.requestSchema(RunEventSchema.array(), "GET", `/workitems/${encodeURIComponent(workitemId)}/events${q}`);
  }
  cancelWorkItem(workitemId: string): Promise<WorkItem> {
    return this.requestSchema(WorkItemSchema, "POST", `/workitems/${encodeURIComponent(workitemId)}/cancel`, {});
  }
  retryWorkItem(workitemId: string, fromAttemptId?: string): Promise<WorkItem> {
    return this.requestSchema(WorkItemSchema, "POST", `/workitems/${encodeURIComponent(workitemId)}/retry`, { from_attempt_id: fromAttemptId ?? null });
  }
  reconcileWorkItem(workitemId: string): Promise<WorkItemRecoveryResult> {
    return this.requestSchema(WorkItemRecoveryResultSchema, "POST", `/workitems/${encodeURIComponent(workitemId)}/reconcile`, {});
  }
  listAttempts(workitemId: string): Promise<Attempt[]> {
    return this.requestSchema(AttemptSchema.array(), "GET", `/workitems/${encodeURIComponent(workitemId)}/attempts`);
  }
  getAttempt(attemptId: string): Promise<Attempt> {
    return this.requestSchema(AttemptSchema, "GET", `/attempts/${encodeURIComponent(attemptId)}`);
  }

  // ---- Increment A: Material Registry v2 ----
  registerMaterial(input: RegisterMaterialInput): Promise<MaterialDescriptor> {
    return this.requestSchema(MaterialDescriptorSchema, "POST", "/materials/register", this.inputSchema(Contract.RegisterMaterialInput, input));
  }
  private async hashMaterialPayload(payload: Blob | Uint8Array): Promise<string> {
    const hasher = sha256.create();
    if (payload instanceof Blob) {
      const reader = payload.stream().getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          hasher.update(value);
        }
      } finally { reader.releaseLock(); }
    } else hasher.update(payload);
    return Array.from(hasher.digest(), (value) => value.toString(16).padStart(2, "0")).join("");
  }
  async registerBinaryMaterial(
    input: Omit<RegisterBinaryMaterialQuery, "sha256" | "size_bytes">,
    payload: Blob | Uint8Array,
  ): Promise<MaterialDescriptor> {
    const body = payload instanceof Blob ? payload : Uint8Array.from(payload).buffer as ArrayBuffer;
    const size = payload instanceof Blob ? payload.size : payload.byteLength;
    if (!size) throw new PlatformError("VALIDATION_FAILED", "Material is empty", "Choose a non-empty file.", 400);
    if (size > 2 * 1024 * 1024 * 1024) throw new PlatformError("VALIDATION_FAILED", "Material exceeds the 2 GiB limit", "Choose a smaller file.", 400);
    const digest = await this.hashMaterialPayload(payload);
    const query = this.inputSchema(RegisterBinaryMaterialQuerySchema, { ...input, sha256: digest, size_bytes: size });
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) if (value !== null && value !== undefined) params.set(key, String(value));
    const path = `/materials/register-binary?${params}`;
    const response = await this.doFetch(this.url(path), { method: "POST", headers: { "content-type": "application/octet-stream" }, body });
    const result = await this.readResponse("POST", path, response);
    try {
      return MaterialDescriptorSchema.parse(result);
    } catch {
      throw new PlatformError("INTERNAL_ERROR", "Runtime response violates the binary material contract", "Update the Runtime Host and SDK to compatible versions.", 502);
    }
  }
  createResumableMaterialUpload(input: RegisterBinaryMaterialQuery): Promise<ResumableUploadStatus> {
    return this.requestSchema(ResumableUploadStatusSchema, "POST", "/materials/uploads", this.inputSchema(Contract.RegisterBinaryMaterialQuery, input));
  }
  getResumableMaterialUpload(uploadId: string): Promise<ResumableUploadStatus> {
    return this.requestSchema(ResumableUploadStatusSchema, "GET", `/materials/uploads/${encodeURIComponent(uploadId)}`);
  }
  async appendResumableMaterialUpload(uploadId: string, offset: number, payload: Blob | Uint8Array): Promise<ResumableUploadStatus> {
    if (!Number.isSafeInteger(offset) || offset < 0) throw new PlatformError("VALIDATION_FAILED", "上传偏移须为非负整数", "使用上传状态返回的 offset。", 400);
    const path = `/materials/uploads/${encodeURIComponent(uploadId)}`;
    const body = payload instanceof Blob ? payload : Uint8Array.from(payload).buffer as ArrayBuffer;
    const response = await this.doFetch(this.url(path), { method: "PATCH", headers: { "content-type": "application/octet-stream", "upload-offset": String(offset) }, body });
    return this.responseSchema(ResumableUploadStatusSchema, await this.readResponse("PATCH", path, response), `PATCH ${path}`);
  }
  completeResumableMaterialUpload(uploadId: string): Promise<MaterialDescriptor> {
    return this.requestSchema(MaterialDescriptorSchema, "POST", `/materials/uploads/${encodeURIComponent(uploadId)}/complete`, {});
  }
  async deleteResumableMaterialUpload(uploadId: string): Promise<void> {
    const path = `/materials/uploads/${encodeURIComponent(uploadId)}`;
    const response = await this.doFetch(this.url(path), { method: "DELETE" });
    const result = await this.readResponse("DELETE", path, response);
    if (result !== undefined) throw new PlatformError("INTERNAL_ERROR", "Runtime returned an unexpected upload-delete response", "Update the Runtime Host and SDK to compatible versions.", 502);
  }
  async registerResumableMaterial(
    input: Omit<RegisterBinaryMaterialQuery, "sha256" | "size_bytes">,
    payload: Blob | Uint8Array,
    options: { uploadId?: string; chunkSize?: number; cleanupOnComplete?: boolean; onSession?: (uploadId: string) => void; onProgress?: (offset: number, sizeBytes: number) => void;
      resumeStore?: { get: (sha256: string) => string | null; set: (sha256: string, uploadId: string) => void; delete: (sha256: string) => void } } = {},
  ): Promise<MaterialDescriptor> {
    const size = payload instanceof Blob ? payload.size : payload.byteLength;
    if (!size || size > 2 * 1024 * 1024 * 1024) throw new PlatformError("VALIDATION_FAILED", "素材大小须为 1 字节至 2 GiB", "选择有效文件。", 400);
    const chunkSize = options.chunkSize ?? 4 * 1024 * 1024;
    if (!Number.isSafeInteger(chunkSize) || chunkSize < 1 || chunkSize > 8 * 1024 * 1024) throw new PlatformError("VALIDATION_FAILED", "分片大小须为 1 字节至 8 MiB", "调整分片大小。", 400);
    const sha256Digest = await this.hashMaterialPayload(payload);
    const query = this.inputSchema(RegisterBinaryMaterialQuerySchema, { ...input, sha256: sha256Digest, size_bytes: size });
    const savedUploadId = options.uploadId ?? options.resumeStore?.get(sha256Digest) ?? undefined;
    let status: ResumableUploadStatus;
    if (savedUploadId) {
      try { status = await this.getResumableMaterialUpload(savedUploadId); }
      catch (error) {
        if (options.uploadId || !(error instanceof PlatformError) || error.code !== "TASK_NOT_FOUND") throw error;
        options.resumeStore?.delete(sha256Digest);
        status = await this.createResumableMaterialUpload(query);
      }
    } else status = await this.createResumableMaterialUpload(query);
    if (status.sha256 !== sha256Digest || status.size_bytes !== size || status.project_id !== query.project_id ||
        status.type_id !== query.type_id || status.mime_type !== query.mime_type || status.retention_class !== query.retention_class ||
        status.name !== (query.name ?? null) || status.source !== (query.source ?? null)) {
      throw new PlatformError("GRAPH_CONFLICT", "续传任务与当前文件不一致", "为此文件创建新的上传任务。", 409);
    }
    options.onSession?.(status.upload_id);
    options.resumeStore?.set(sha256Digest, status.upload_id);
    if (status.complete) {
      options.resumeStore?.delete(sha256Digest);
      const material = await this.getMaterialV2(status.material_id!);
      if (options.cleanupOnComplete) await this.deleteResumableMaterialUpload(status.upload_id).catch(() => undefined);
      return material;
    }
    while (status.offset < size) {
      const end = Math.min(size, status.offset + chunkSize);
      const chunk = payload instanceof Blob ? payload.slice(status.offset, end) : payload.subarray(status.offset, end);
      status = await this.appendResumableMaterialUpload(status.upload_id, status.offset, chunk);
      options.onProgress?.(status.offset, size);
    }
    const material = await this.completeResumableMaterialUpload(status.upload_id);
    options.resumeStore?.delete(sha256Digest);
    if (options.cleanupOnComplete) await this.deleteResumableMaterialUpload(status.upload_id).catch(() => undefined);
    return material;
  }
  getTimelineMediaPreview(materialId: string): Promise<Contract.TimelineMediaPreview> {
    return this.requestSchema(Contract.TimelineMediaPreview, 'GET', `/materials/${encodeURIComponent(materialId)}/timeline-preview`);
  }
  async copyMaterialToProject(materialId: string, projectId: string): Promise<MaterialDescriptor> {
    const source = await this.getMaterialV2(materialId);
    if (!source.project_id || source.project_id === projectId) return source;
    const origin = 'timeline-copy:' + materialId;
    const existing = (await this.listMaterialsV2(projectId)).find(item => item.sha256 === source.sha256 && item.type_id === source.type_id && item.metadata_json.source === origin);
    if (existing) return existing;
    const { bytes } = await this.downloadMaterial(materialId);
    const copy = await this.registerResumableMaterial({ project_id: projectId, type_id: source.type_id, mime_type: source.mime_type, retention_class: 'project', name: typeof source.metadata_json.name === 'string' ? source.metadata_json.name : '剪辑来源', source: origin }, bytes, {cleanupOnComplete:true});
    if (copy.sha256 !== source.sha256) throw new Error('剪辑来源复制校验失败，未绑定到新时间线');
    return copy;
  }
  getMaterialV2(materialId: string): Promise<MaterialDescriptor> {
    return this.requestSchema(MaterialDescriptorSchema, "GET", `/materials-v2/${encodeURIComponent(materialId)}`);
  }
  listMaterialsV2(projectId?: string, typeId?: string, options: Omit<Contract.ListMaterialsV2Query, 'project_id' | 'type_id'> = {}): Promise<MaterialDescriptor[]> {
    return listMaterialsV2(this.requestSchema.bind(this), this.inputSchema.bind(this), projectId, typeId, options);
  }
  getLineage(materialId: string): Promise<Lineage> {
    return this.requestSchema(LineageSchema, "GET", `/materials-v2/${encodeURIComponent(materialId)}/lineage`);
  }
  /** Measured size, aspect and generating model of 1 to 100 images or videos (the preview line). An unfinished video probe answers `probe: "pending"`; ask again. */
  getMaterialMediaInfo(ids: readonly string[]): Promise<Contract.MediaInfoBatch> {
    return getMaterialMediaInfo(this.requestSchema.bind(this), parseRuntimeInput, ids);
  }
  /** 超分 / 生成 2K: what can be done with this image now (each action with its reason when it is not offered) and the refinements already started from it. Read-only. */
  getImageRefine(materialId: string): Promise<Contract.ImageRefineView> {
    return this.requestSchema(Contract.ImageRefineView, "GET", `/materials-v2/${encodeURIComponent(materialId)}/refine`);
  }
  /** Starts a paid refinement of one image (VOSR2 upscale, or the same prompt and seed again at 2K). The same idempotency_key returns the same refinement. */
  startImageRefine(materialId: string, input: Contract.StartImageRefineInput): Promise<Contract.ImageRefinement> {
    return this.requestSchema(Contract.ImageRefinement, "POST", `/materials-v2/${encodeURIComponent(materialId)}/refine`, this.inputSchema(Contract.StartImageRefineInput, input));
  }
  bindMaterial(projectId: string, materialId: string, role: MaterialRole, label: string): Promise<MaterialBinding> {
    return this.requestSchema(MaterialBindingSchema, "POST", `/projects/${encodeURIComponent(projectId)}/materials/bind`, {
      material_id: materialId,
      role,
      label,
    });
  }
  listBindings(projectId: string): Promise<MaterialBinding[]> {
    return this.requestSchema(MaterialBindingSchema.array(), "GET", `/projects/${encodeURIComponent(projectId)}/materials/bindings`);
  }

  // ---- Increment A: Profiles ----
  listProfiles(): Promise<ExecutionProfile[]> {
    return this.requestSchema(Contract.ExecutionProfile.array(), "GET", "/profiles");
  }
  getProfile(profileId: string): Promise<ExecutionProfile> {
    return this.requestSchema(Contract.ExecutionProfile, "GET", `/profiles/${encodeURIComponent(profileId)}`);
  }

  // ---- Scheduler ----
  getSchedulerState(): Promise<z.infer<typeof Contract.SchedulerStateResponse>> {
    return this.requestSchema(Contract.SchedulerStateResponse, "GET", "/scheduler/state");
  }
  // ---- v0.3 Increment A: ProjectGraph ----
  async getGraph(projectId: string): Promise<ProjectGraph> {
    return this.requestSchema(ProjectGraphSchema, "GET", `/projects/${encodeURIComponent(projectId)}/graph`);
  }
  listGraphRevisions(projectId: string): Promise<{ revision: number; summary: string; created_at: string }[]> {
    return this.requestSchema(Contract.GraphRevisionListResponse, "GET", `/projects/${encodeURIComponent(projectId)}/graph/revisions`);
  }
  editTimeline(projectId: string, nodeId: string, input: Contract.TimelineEditInput): Promise<ProjectGraph> {
    const body = this.inputSchema(Contract.TimelineEditInput, input);
    return this.applyGraphPatch(projectId, { base_revision: body.base_revision, note: body.note, ops: [{ op: 'edit_timeline', node_id: nodeId, edits: body.edits }] });
  }
  async applyGraphPatch(projectId: string, patch: GraphPatch): Promise<ProjectGraph> {
    const body = this.inputSchema(GraphPatchSchema, patch);
    return this.requestSchema(ProjectGraphSchema, "POST", `/projects/${encodeURIComponent(projectId)}/graph/patch`, body);
  }
  listWorkflowDocuments(projectId: string): Promise<WorkflowLibraryList> {
    return this.requestSchema(WorkflowLibraryListSchema, "GET", `/projects/${encodeURIComponent(projectId)}/workflows`);
  }
  getGraphNodeRunSnapshot(projectId: string, nodeId: string): Promise<Contract.GraphNodeRunSnapshot> {
    return this.requestSchema(Contract.GraphNodeRunSnapshot, "GET", `/projects/${encodeURIComponent(projectId)}/graph/nodes/${encodeURIComponent(nodeId)}/run-snapshot`);
  }
  async setSopBudget(projectId:string,input:Contract.SopBudgetSetRequest,operatorToken:string):Promise<Contract.SopRunningHubBudgetSummary>{
    const body=this.inputSchema(Contract.SopBudgetSetRequest,input);
    if(!operatorToken.trim())throw new PlatformError('VALIDATION_FAILED','缺少SOP operator授权凭据','配置ACP_SOP_OPERATOR_TOKEN。',403);
    const path=`/projects/${encodeURIComponent(projectId)}/sop-budget`;
    const response=await this.doFetch(this.url(path),{method:'POST',headers:{'content-type':'application/json',authorization:`Bearer ${operatorToken}`},body:JSON.stringify(body)});
    return this.responseSchema(Contract.SopRunningHubBudgetSummary,await this.readResponse('POST',path,response),path);
  }
  getSopBudget(projectId: string): Promise<Contract.SopRunningHubBudgetSummary> {
    return this.requestSchema(Contract.SopRunningHubBudgetSummary,"GET",`/projects/${encodeURIComponent(projectId)}/sop-budget`);
  }
  createWorkflowDocument(projectId: string, input: CreateWorkflowDocumentInput): Promise<CreateWorkflowDocumentResult> {
    return this.requestSchema(CreateWorkflowDocumentResultSchema, "POST", `/projects/${encodeURIComponent(projectId)}/workflows`, this.inputSchema(Contract.CreateWorkflowDocumentInput, input));
  }
  getWorkflowDocument(projectId: string, workflowId: string, revision?: number): Promise<WorkflowLibraryDetail> {
    const query = revision === undefined ? "" : `?revision=${encodeURIComponent(String(revision))}`;
    return this.requestSchema(WorkflowLibraryDetailSchema, "GET", `/projects/${encodeURIComponent(projectId)}/workflows/${encodeURIComponent(workflowId)}${query}`);
  }
  updateWorkflowDocument(projectId: string, workflowId: string, patch: UpdateWorkflowDocumentInput): Promise<UpdateWorkflowDocumentResult> {
    return this.requestSchema(UpdateWorkflowDocumentResultSchema, "PUT", `/projects/${encodeURIComponent(projectId)}/workflows/${encodeURIComponent(workflowId)}`, this.inputSchema(Contract.UpdateWorkflowDocumentInput, patch));
  }
  validateGraph(projectId: string): Promise<GraphValidationResult> {
    return this.requestSchema(Contract.GraphValidationResult, "POST", `/projects/${encodeURIComponent(projectId)}/graph/validate`, {});
  }
  compileGraph(projectId: string, revision?: number): Promise<ExecutionSnapshot> {
    return this.requestSchema(Contract.ExecutionSnapshot, "POST", `/projects/${encodeURIComponent(projectId)}/graph/compile`, this.inputSchema(Contract.GraphCompileInput, revision === undefined ? {} : { revision }));
  }
  inspectSnapshot(snapshotId: string): Promise<ExecutionSnapshot> {
    return this.requestSchema(Contract.ExecutionSnapshot, "GET", `/graph/snapshots/${encodeURIComponent(snapshotId)}`);
  }
  impactAnalysis(projectId: string, changedNodeIds: string[]): Promise<ImpactAnalysis> {
    return this.requestSchema(Contract.ImpactAnalysis, "POST", `/projects/${encodeURIComponent(projectId)}/graph/impact`, { changed_node_ids: changedNodeIds });
  }
  // ---- v0.3 Increment B: constrained single-Agent orchestrator ----
  startAgentRun(input: StartAgentRunInput): Promise<AgentRunView> {
    return this.requestSchema(Contract.AgentRunView, "POST", "/agents/start", this.inputSchema(Contract.StartAgentRunInput, input));
  }
  getAgentRun(agentRunId: string): Promise<AgentRunView> {
    return this.requestSchema(Contract.AgentRunView, "GET", `/agents/${encodeURIComponent(agentRunId)}`);
  }
  listAgentRuns(projectId: string): Promise<AgentRunView[]> {
    return this.requestSchema(Contract.AgentRunView.array(), "GET", `/projects/${encodeURIComponent(projectId)}/agents`);
  }
  listAgentDecisions(agentRunId: string): Promise<AgentDecisionRecord[]> {
    return this.requestSchema(Contract.AgentDecisionRecord.array(), "GET", `/agents/${encodeURIComponent(agentRunId)}/decisions`);
  }
  listAgentNodeStates(agentRunId: string): Promise<{ node_id: string; status: string; output_material_id: string | null; error_code: string | null; attempt: number }[]> {
    return this.requestSchema(Contract.AgentNodeStatesResponse, "GET", `/agents/${encodeURIComponent(agentRunId)}/node-states`);
  }

  createDramaSop(input: Contract.DramaSopCreateRequest): Promise<Contract.DramaSopRun> {
    return this.requestSchema(Contract.DramaSopRun, "POST", "/production/sop-runs", this.inputSchema(Contract.DramaSopCreateRequest, input));
  }
  createH3MotionSop(input: import("zod").infer<typeof Contract.H3MotionSopCreate>): Promise<Contract.H3MotionSopRun> {
    return this.requestSchema(Contract.H3MotionSopRun,"POST","/production/h3-motion-sop-runs",this.inputSchema(Contract.H3MotionSopCreate,input));
  }
  getH3MotionSop(projectId:string,runId:string):Promise<Contract.H3MotionSopRun> {return this.requestSchema(Contract.H3MotionSopRun,"GET",this.h3MotionSopPath(projectId,runId));}
  listH3MotionSops(projectId:string):Promise<Contract.H3MotionSopRun[]> {return this.requestSchema(Contract.H3MotionSopRun.array(),"GET",`/projects/${encodeURIComponent(projectId)}/h3-motion-sop-runs`);}
  getH3MotionSopEvents(projectId:string,runId:string):Promise<Contract.H3MotionSopEvent[]> {return this.requestSchema(Contract.H3MotionSopEvent.array(),"GET",`${this.h3MotionSopPath(projectId,runId)}/events`);}
  private h3MotionSopPath(projectId:string,runId:string):string {return `/projects/${encodeURIComponent(projectId)}/h3-motion-sop-runs/${encodeURIComponent(runId)}`;}
  actionH3MotionSop(projectId:string,runId:string,action:"start"|"execute"|"poll"|"advance"|"cancel",input:import("zod").infer<typeof Contract.H3MotionSopAction>):Promise<Contract.H3MotionSopRun> {return this.requestSchema(Contract.H3MotionSopRun,"POST",`${this.h3MotionSopPath(projectId,runId)}/${action}`,this.inputSchema(Contract.H3MotionSopAction,input));}
  reviewH3MotionSop(projectId:string,runId:string,input:import("zod").infer<typeof Contract.H3MotionSopReview>):Promise<Contract.H3MotionSopRun> {return this.requestSchema(Contract.H3MotionSopRun,"POST",`${this.h3MotionSopPath(projectId,runId)}/review`,this.inputSchema(Contract.H3MotionSopReview,input));}
  reviseH3MotionSop(projectId:string,runId:string,input:import("zod").infer<typeof Contract.H3MotionSopRevise>):Promise<Contract.H3MotionSopRun> {return this.requestSchema(Contract.H3MotionSopRun,"POST",`${this.h3MotionSopPath(projectId,runId)}/revise`,this.inputSchema(Contract.H3MotionSopRevise,input));}
  executeDramaSop(projectId: string, runId: string, input: Contract.SopExecuteRequest): Promise<Contract.SopStageExecution> { return this.requestSchema(Contract.SopStageExecution, "POST", `${this.dramaSopPath(projectId, runId)}/execute`, this.inputSchema(Contract.SopExecuteRequest, input)); }
  getDramaSopExecution(projectId: string, executionId: string): Promise<Contract.SopStageExecution> { return this.requestSchema(Contract.SopStageExecution, "GET", `/projects/${encodeURIComponent(projectId)}/sop-executions/${encodeURIComponent(executionId)}`); }
  observeDramaSopExecution(projectId:string,executionId:string):Promise<Contract.SopExecutionObservation>{return this.requestSchema(Contract.SopExecutionObservation,'GET',`/projects/${encodeURIComponent(projectId)}/sop-executions/${encodeURIComponent(executionId)}/observe`);}
  reconcileDramaSopExecution(projectId: string, executionId: string): Promise<Contract.SopStageExecution> { return this.requestSchema(Contract.SopStageExecution, "POST", `/projects/${encodeURIComponent(projectId)}/sop-executions/${encodeURIComponent(executionId)}/reconcile`, {}); }
  recoverDramaSopText(projectId:string,executionId:string,input:Contract.SopP1RecoverRequest):Promise<Contract.SopStageExecution>{return this.requestSchema(Contract.SopStageExecution,'POST',`/projects/${encodeURIComponent(projectId)}/sop-executions/${encodeURIComponent(executionId)}/recover-text`,this.inputSchema(Contract.SopP1RecoverRequest,input));}
  recoverDramaSopProvider(projectId:string,executionId:string,input:Contract.SopProviderRecoverRequest):Promise<Contract.SopStageExecution>{return this.requestSchema(Contract.SopStageExecution,'POST',`/projects/${encodeURIComponent(projectId)}/sop-executions/${encodeURIComponent(executionId)}/recover-provider`,this.inputSchema(Contract.SopProviderRecoverRequest,input));}
  continueDramaSopProvider(projectId:string,executionId:string,input:Contract.SopProviderRecoverRequest):Promise<Contract.SopStageExecution>{return this.requestSchema(Contract.SopStageExecution,'POST',`/projects/${encodeURIComponent(projectId)}/sop-executions/${encodeURIComponent(executionId)}/continue-provider`,this.inputSchema(Contract.SopProviderRecoverRequest,input));}
  recoverDramaSopPreProvider(projectId:string,executionId:string,input:Contract.SopPreProviderRecoverRequest):Promise<Contract.SopStageExecution>{return this.requestSchema(Contract.SopStageExecution,'POST',`/projects/${encodeURIComponent(projectId)}/sop-executions/${encodeURIComponent(executionId)}/recover-pre-provider`,this.inputSchema(Contract.SopPreProviderRecoverRequest,input));}
  async refreshDramaSopProfile(input: Contract.SopProfileRefreshRequest, operatorToken: string): Promise<Contract.SopProfileRefreshResult> {
    const body = this.inputSchema(Contract.SopProfileRefreshRequest, input);
    if (!operatorToken.trim()) throw new PlatformError("VALIDATION_FAILED", "缺少SOP operator授权凭据", "配置ACP_SOP_OPERATOR_TOKEN；不能使用人工决定token。", 403);
    const path = "/production/sop-profile-refresh";
    const response = await this.doFetch(this.url(path), { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${operatorToken}` }, body: JSON.stringify(body) });
    return this.responseSchema(Contract.SopProfileRefreshResult, await this.readResponse("POST", path, response), path);
  }
  getDramaSopAcceptanceStandard(projectId:string,runId:string,sha?:string):Promise<Contract.SopAcceptanceStandard|null>{const query=Contract.SopAcceptanceStandardQuery.parse(sha?{standard_sha256:sha}:{});return this.requestSchema(Contract.SopAcceptanceStandard.nullable(),'GET',`${this.dramaSopPath(projectId,runId)}/acceptance-standard${query.standard_sha256?'?standard_sha256='+query.standard_sha256:''}`);}
  setDramaSopAcceptanceStandard(projectId:string,runId:string,input:Contract.SopAcceptanceStandardSetRequest,token:string):Promise<Contract.SopAcceptanceStandard>{return this.checkpointWrite(Contract.SopAcceptanceStandard,projectId,runId,'acceptance-standard',this.inputSchema(Contract.SopAcceptanceStandardSetRequest,input),token);}
  prepareDramaSop(input: Contract.DramaSopPrepareRequest): Promise<Contract.DramaSopPrepareResult> {
    return this.requestSchema(Contract.DramaSopPrepareResult, "POST", "/production/sop-prepare", this.inputSchema(Contract.DramaSopPrepareRequest, input));
  }
  getDramaSop(projectId: string, runId: string): Promise<Contract.DramaSopRun> {
    return this.requestSchema(Contract.DramaSopRun, "GET", this.dramaSopPath(projectId, runId));
  }
  checkDramaSopEntry(projectId:string,runId:string):Promise<Contract.DramaSopEntryCheck>{return this.requestSchema(Contract.DramaSopEntryCheck,'GET',`${this.dramaSopPath(projectId,runId)}/entry-check`);}
  getDramaSopQualityReport(projectId:string,runId:string,stage?:Contract.DramaSopStage):Promise<Contract.SopQualityReport>{return this.requestSchema(Contract.SopQualityReport,'GET',`${this.dramaSopPath(projectId,runId)}/quality-report${stage?'?stage='+encodeURIComponent(stage):''}`);}
  getDramaSopReworkState(projectId:string,runId:string,stage?:Contract.DramaSopStage):Promise<Contract.SopReworkState>{return this.requestSchema(Contract.SopReworkState,'GET',`${this.dramaSopPath(projectId,runId)}/rework-state${stage?'?stage='+encodeURIComponent(stage):''}`);}
  /** The unified SOP page's per-run view in one read: 8 steps with state, jobs, outputs, budget and rollback targets. Read only. */
  getDramaSopWizardView(projectId:string,runId:string):Promise<Contract.DramaSopWizardView>{return this.requestSchema(Contract.DramaSopWizardView,'GET',`${this.dramaSopPath(projectId,runId)}/wizard-view`);}
  /** What "退回到这一步修改" would drop, keep and cancel, by the rule the rollback itself applies. Read only (a POST because it takes a body); the rollback is the user's decide rework. */
  previewDramaSopRevise(projectId:string,runId:string,input:Contract.DramaSopRevisePreviewRequest):Promise<Contract.DramaSopRevisePreview>{return this.requestSchema(Contract.DramaSopRevisePreview,'POST',`${this.dramaSopPath(projectId,runId)}/revise-preview`,this.inputSchema(Contract.DramaSopRevisePreviewRequest,input));}
  /** Production list of the unified SOP pages: drama runs and started MV aspects. Read only. */
  getSopWizardIndex():Promise<Contract.SopWizardIndex>{return this.requestSchema(Contract.SopWizardIndex,'GET','/sop-wizard/index');}
  async setDramaSopReworkPolicy(projectId:string,runId:string,input:Contract.SopReworkPolicySetRequest,operatorToken:string):Promise<Contract.SopReworkPolicy>{const path=`${this.dramaSopPath(projectId,runId)}/rework-policy`,body=this.inputSchema(Contract.SopReworkPolicySetRequest,input);if(!operatorToken.trim())throw new PlatformError('VALIDATION_FAILED','缺少SOP配置管理凭据','配置ACP_SOP_OPERATOR_TOKEN。',403);const response=await this.doFetch(this.url(path),{method:'POST',headers:{'content-type':'application/json',authorization:`Bearer ${operatorToken}`},body:JSON.stringify(body)});return this.responseSchema(Contract.SopReworkPolicy,await this.readResponse('POST',path,response),path);}
  async selectDramaSopBestAvailable(projectId:string,runId:string,input:Contract.SopBestAvailableSelectionRequest,operatorToken:string):Promise<Contract.DramaSopRun>{const path=`${this.dramaSopPath(projectId,runId)}/select-best`,body=this.inputSchema(Contract.SopBestAvailableSelectionRequest,input);if(!operatorToken.trim())throw new PlatformError('VALIDATION_FAILED','缺少SOP配置管理凭据','配置ACP_SOP_OPERATOR_TOKEN。',403);const response=await this.doFetch(this.url(path),{method:'POST',headers:{'content-type':'application/json',authorization:`Bearer ${operatorToken}`},body:JSON.stringify(body)});return this.responseSchema(Contract.DramaSopRun,await this.readResponse('POST',path,response),path);}
  listDramaSops(projectId: string): Promise<Contract.DramaSopRun[]> {
    return this.requestSchema(Contract.DramaSopRun.array(), "GET", `/projects/${encodeURIComponent(projectId)}/sop-runs`);
  }
  getDramaSopEvents(projectId: string, runId: string): Promise<Contract.DramaSopEvent[]> { return this.requestSchema(Contract.DramaSopEvent.array(), "GET", `${this.dramaSopPath(projectId, runId)}/events`); }
  /** The user's decision on a drama flow stage (the web page button): 403 HUMAN_ONLY unless the client carries the web credential, which only the page's proxy adds. The Runtime writes the page identity. */
  decideDramaSop(projectId: string, runId: string, input: Contract.DramaSopDecideRequest): Promise<Contract.DramaSopRun> {
    return this.requestSchema(Contract.DramaSopRun, "POST", `${this.dramaSopPath(projectId, runId)}/decide`, this.inputSchema(Contract.DramaSopDecideRequest, input));
  }
  private dramaSopPath(projectId: string, runId: string): string { return `/projects/${encodeURIComponent(projectId)}/sop-runs/${encodeURIComponent(runId)}`; }
  startDramaSop(projectId: string, runId: string, input: Contract.DramaSopActionRequest): Promise<Contract.DramaSopRun> { return this.requestSchema(Contract.DramaSopRun, "POST", `${this.dramaSopPath(projectId, runId)}/start`, this.inputSchema(Contract.DramaSopActionRequest, input)); }
  validateDramaSop(projectId: string, runId: string, input: Contract.DramaSopValidateRequest): Promise<Contract.DramaSopRun> { return this.requestSchema(Contract.DramaSopRun, "POST", `${this.dramaSopPath(projectId, runId)}/validate`, this.inputSchema(Contract.DramaSopValidateRequest, input)); }
  reviewDramaSop(projectId: string, runId: string, input: Contract.DramaSopActionRequest): Promise<Contract.DramaSopRun> { return this.requestSchema(Contract.DramaSopRun, "POST", `${this.dramaSopPath(projectId, runId)}/review`, this.inputSchema(Contract.DramaSopActionRequest, input)); }
  crossReviewDramaSop(projectId: string, runId: string, input: Contract.DramaSopReviewRequest): Promise<Contract.DramaSopRun> { return this.requestSchema(Contract.DramaSopRun, "POST", `${this.dramaSopPath(projectId, runId)}/cross-review`, this.inputSchema(Contract.DramaSopReviewRequest, input)); }
  abandonUnknownDramaSopReview(p:string,r:string,input:Contract.SopReviewAbandonUnknownRequest,token:string):Promise<Contract.SopReviewAbandonUnknownResult>{return this.checkpointWrite(Contract.SopReviewAbandonUnknownResult,p,r,'review-abandon-unknown',this.inputSchema(Contract.SopReviewAbandonUnknownRequest,input),token);}
  resumeAbandonedDramaSopReview(p:string,r:string,input:Contract.SopReviewResumeAbandonedRequest,token:string):Promise<Contract.DramaSopRun>{return this.checkpointWrite(Contract.DramaSopRun,p,r,'review-resume-abandoned',this.inputSchema(Contract.SopReviewResumeAbandonedRequest,input),token);}
  async reconcileDramaSopReviewResult(projectId:string,runId:string,input:Contract.SopReviewResultReconcileRequest,operatorToken:string):Promise<Contract.SopReviewResultReconcileResult>{const path=`${this.dramaSopPath(projectId,runId)}/review-result-reconcile`,body=this.inputSchema(Contract.SopReviewResultReconcileRequest,input);if(!operatorToken.trim())throw new PlatformError('VALIDATION_FAILED','缺少SOP配置管理凭据','配置ACP_SOP_OPERATOR_TOKEN。',403);const response=await this.doFetch(this.url(path),{method:'POST',headers:{'content-type':'application/json',authorization:`Bearer ${operatorToken}`},body:JSON.stringify(body)}),result=await this.readResponse('POST',path,response);return 'mode' in body?this.responseSchema(Contract.SopReviewKnownDurationBoundaryResult,result,path):this.responseSchema(Contract.SopReviewKnownFormatReconcileResult,result,path);}
  advanceDramaSop(projectId: string, runId: string, input: Contract.DramaSopActionRequest): Promise<Contract.DramaSopRun> { return this.requestSchema(Contract.DramaSopRun, "POST", `${this.dramaSopPath(projectId, runId)}/advance`, this.inputSchema(Contract.DramaSopActionRequest, input)); }
  reviseDramaSop(projectId: string, runId: string, input: Contract.DramaSopReviseRequest): Promise<Contract.DramaSopRun> { return this.requestSchema(Contract.DramaSopRun, "POST", `${this.dramaSopPath(projectId, runId)}/revise`, this.inputSchema(Contract.DramaSopReviseRequest, input)); }
  cancelDramaSop(projectId: string, runId: string, input: Contract.DramaSopActionRequest): Promise<Contract.DramaSopRun> { return this.requestSchema(Contract.DramaSopRun, "POST", `${this.dramaSopPath(projectId, runId)}/cancel`, this.inputSchema(Contract.DramaSopActionRequest, input)); }
  runProductionEvaluation(input: Contract.ProductionEvaluationRequest): Promise<Contract.ProductionEvaluationResult> {
    return this.requestSchema(Contract.ProductionEvaluationResult, "POST", "/production/evaluations", this.inputSchema(Contract.ProductionEvaluationRequest, input));
  }
  getProductionEvaluation(projectId: string, runId: string): Promise<Contract.ProductionEvaluationResult> {
    return this.requestSchema(Contract.ProductionEvaluationResult, "GET", `/projects/${encodeURIComponent(projectId)}/production/evaluations/${encodeURIComponent(runId)}`);
  }
  runProductionTool(tool: string, input: unknown, jobRoot?: string): Promise<Record<string, unknown>> {
    return this.request("POST", `/production/tools/${encodeURIComponent(tool)}`, { input, job_root: jobRoot });
  }
  createAgentSession(projectId: string, title?: string): Promise<AgentSession> {
    return this.requestSchema(Contract.AgentSession, "POST", "/agents/sessions", this.inputSchema(Contract.AgentCreateSessionInput, { project_id: projectId, title }));
  }
  stepAgentSession(sessionId: string, input: { text: string; role?: "user" | "system"; refs?: AgentMentionRef[]; context?: Record<string, unknown>; read_only?: boolean }): Promise<AgentStepResponse> {
    return this.requestSchema(Contract.AgentHttpStepResponse, "POST", `/agents/sessions/${encodeURIComponent(sessionId)}/step`, this.inputSchema(Contract.AgentStepInput, input));
  }
  getAgentSession(sessionId: string): Promise<AgentSession> {
    return this.requestSchema(Contract.AgentSession, "GET", `/agents/sessions/${encodeURIComponent(sessionId)}`);
  }
  getAgentSessionMessages(sessionId: string): Promise<z.infer<typeof Contract.AgentSessionMessagesResponse>> {
    return this.requestSchema(Contract.AgentSessionMessagesResponse, "GET", `/agents/sessions/${encodeURIComponent(sessionId)}/messages`);
  }
  startDanceMotion(input: DanceMotionRecipeInput): Promise<DanceMotionRecipeResult> {
    return this.requestSchema(Contract.DanceMotionRecipeResult, "POST", "/production/dance-motion/start", this.inputSchema(Contract.DanceMotionRecipeInput, input));
  }
  getDistributionChannelHealth(input: Contract.DistributionHealthQuery = {}): Promise<Contract.DistributionChannelHealth> {
    const query = this.inputSchema(Contract.DistributionHealthQuery, input);
    const suffix = query.transport ? `?transport=${encodeURIComponent(query.transport)}` : "";
    return this.requestSchema(Contract.DistributionChannelHealth, "GET", `/distribution/channels/health${suffix}`);
  }
  getReleaseStandards():Promise<Contract.ReleaseStandards>{return this.requestSchema(Contract.ReleaseStandards,'GET','/release-evaluations/standards');}
  startReleaseEvaluation(input:Contract.ReleaseDelivery):Promise<Contract.ReleaseReport>{return this.requestSchema(Contract.ReleaseReport,'POST','/release-evaluations',this.inputSchema(Contract.ReleaseDelivery,input));}
  prepareReleaseEvaluation(id:string):Promise<Contract.ReleaseReport>{return this.requestSchema(Contract.ReleaseReport,'POST',`/release-evaluations/${encodeURIComponent(id)}/prepare`,{});}
  getReleaseEvaluation(id:string):Promise<Contract.ReleaseReport>{return getReleaseEvaluation(this.requestSchema.bind(this),id);}
  listReleaseEvaluations(query:Partial<Contract.AttentionListQuery>={}):Promise<Contract.ReleaseList>{return listReleaseEvaluations(this.requestSchema.bind(this),query);}
  getReleaseReviewPacket(id:string,assignment:string):Promise<Contract.ReleaseReviewPacket>{return this.requestSchema(Contract.ReleaseReviewPacket,'GET',`/release-evaluations/${encodeURIComponent(id)}/packets/${encodeURIComponent(assignment)}`);}
  getReleaseObservations(id:string,assignment:string):Promise<Contract.ReleaseObservations>{return this.requestSchema(Contract.ReleaseObservations,'GET',`/release-evaluations/${encodeURIComponent(id)}/observations/${encodeURIComponent(assignment)}`);}
  observeReleaseMedia(id:string,input:Contract.ObserveReleaseInput):Promise<Contract.ReleaseObservation>{return this.requestSchema(Contract.ReleaseObservation,'POST',`/release-evaluations/${encodeURIComponent(id)}/observe`,this.inputSchema(Contract.ObserveReleaseInput,input));}
  recordReleaseReview(id:string,input:Contract.RecordReleaseReview):Promise<Contract.ReleaseReport>{return this.requestSchema(Contract.ReleaseReport,'POST',`/release-evaluations/${encodeURIComponent(id)}/reviews`,this.inputSchema(Contract.RecordReleaseReview,input));}
  getAttentionRubric():Promise<Contract.AttentionRubric>{return getAttentionRubric(this.requestSchema.bind(this));}
  listAttentionEvaluations(query:Partial<Contract.AttentionListQuery>={}):Promise<Contract.AttentionList>{return listAttentionEvaluations(this.requestSchema.bind(this),query);}
  getAttentionEvaluation(id:string):Promise<Contract.AttentionEvaluation>{return getAttentionEvaluation(this.requestSchema.bind(this),id);}
  checkReleaseEvaluation(input:Contract.AttentionSnapshot):Promise<Contract.AttentionGate>{return this.requestSchema(Contract.AttentionGate,'POST','/release-evaluations/check',this.inputSchema(Contract.AttentionSnapshot,input));}
  /** draft_only needs no credential. Formal modes send the target Runtime human credential as Bearer and refuse locally without it. */
  startDistribution(input: z.input<typeof Contract.DistributionStartInput>, credential?: string): Promise<DistributionRun> {
    const body = this.inputSchema(Contract.DistributionStartInput, input), formal = (body.options?.mode ?? "draft_only") !== "draft_only";
    if (formal && !credential?.trim()) return Promise.reject(new PlatformError("VALIDATION_FAILED", "正式发布需要目标Runtime的真实人工身份，未发送请求", "由用户本人配置ACP_SOP_HUMAN_TOKEN后发起；draft_only草稿不需要凭据。", 403));
    return this.requestSchema(Contract.DistributionRun, "POST", "/distribution/runs", body, formal ? { authorization: `Bearer ${credential}` } : undefined);
  }
  getDistributionRun(runId: string): Promise<DistributionRun> {
    return this.requestSchema(Contract.DistributionRun, "GET", `/distribution/runs/${encodeURIComponent(runId)}`);
  }
  listTemplateCases(): Promise<Record<string, string[]>> {
    return this.requestSchema(Contract.TemplateCasesResponse, "GET", "/templates/cases").then((result) => result.cases);
  }
  saveTemplateCases(templateId: string, caseImages: string[]): Promise<{ template_id: string; case_images: string[] }> {
    return this.requestSchema(Contract.TemplateCasesSaveResponse, "PUT", `/templates/${encodeURIComponent(templateId)}/cases`, this.inputSchema(Contract.TemplateCasesInput, { case_images: caseImages }));
  }
}
