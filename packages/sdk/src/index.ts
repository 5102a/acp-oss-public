/**
 * @acp/sdk
 * Public client, Embedded SDK, and port definitions.
 * Dependency direction: contract <- sdk <- adapters; sdk <- runtime/cli/mcp <- web.
 */

export * from "./embedded.ts";
export * from "./adapter.ts";
export * from "./agent-adapter.ts";
export * from "./domain-graph/index.ts";
export * from "./image/index.ts";
export * from "./music/index.ts";
export * from "./video/index.ts";
export * from "./assets/index.ts";
export * from "./workflows/index.ts";
export * from "./distribution/index.ts";
export * from "./tasks/index.ts";
export * from "./agent/index.ts";
export * from "./projects/index.ts";
export * from "./system/index.ts";
export * from "./autopilot/index.ts";
export * from "./node-config-compat.ts";
export * from "./subtitle.ts";
export * from "./templateApi.ts";
export * from "@acp/contract";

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
  ListMaterialsV2Query,
  Lineage,
  MediaInfoBatch,
  MaterialBinding,
  ExecutionProfile,
  CreateProjectInput,
  CreateBaselineInput,
  CreateWorkItemInput,
  RegisterMaterialInput,
  MaterialRole,
  ProjectGraph,
  GraphPatch,
  GraphJob,
  GraphJobEvent,
  SubmitGraphJobInput,
  PaidQuoteRequest,
  PaidQuote,
  CreatePaidAuthorizationInput,
  PaidAuthorizationResult,
  PaidSubmissionRecord,
  PaidCapsResponse,
  PaidSubmissionPolicyView,
  GraphValidationResult,
  ExecutionSnapshot,
  ImpactAnalysis,
  AgentRunView,
  AgentDecisionRecord,
  StartAgentRunInput,
  DeliveryAssetMeta,
} from "@acp/contract";
import type * as Contract from "@acp/contract";
import type { z } from "zod";

export type {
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
  MaterialRole,
  ProjectGraph,
  GraphPatch,
  GraphValidationResult,
  ExecutionSnapshot,
  ImpactAnalysis,
};


/** Runtime-only capabilities do not imply that Embedded can execute these operations. */
export type GraphNodeRunsApi = Pick<import("./client.ts").HttpCreativePlatformApi,
  "getLatestNodeRun" | "listNodeRuns" | "listProjectNodeRuns" | "getNodeRun" | "runGraphNodeSync" |
  "resolveGate" | "applyStylistChoice" | "previewWriterProposal" | "applyWriterProposal" |
  "previewDirectorProposal" | "applyDirectorProposal" | "preflightDistributionNode">;
export type RuntimeCatalogApi = Pick<import("./client.ts").HttpCreativePlatformApi,
  "tasks" | "projects" | "assets" | "agent" | "workflows" | "system">;

/** Result of reconcile() after a (possibly unclean) Runtime restart. */
export interface ReconcileResult {
  /** Tasks that were stuck in `running` and recovered/re-queued. */
  recovered: number;
  /** Tasks that were stuck and definitively marked failed. */
  failed: number;
  /** Human-readable per-task notes. */
  notes: string[];
  /** WorkItems demoted to `unknown` during reconcile. */
  workitems_unknown: number;
  /** WorkItems moved to `reconciling` (recoverable, not lost). */
  workitems_reconciling: number;
}

/**
 * The application port. Every consumer (CLI, MCP, web, tests) speaks ONLY to
 * this interface. It never exposes provider/node/model internals.
 */
/** Durable graph Jobs are a Runtime-host capability, separate from embedded execution. */
export interface GraphJobsApi {
  submitGraphJob(projectId: string, nodeId: string, input: SubmitGraphJobInput): Promise<GraphJob>;
  getGraphJob(jobId: string): Promise<GraphJob>;
  listProjectGraphJobs(projectId: string): Promise<GraphJob[]>;
  listGraphJobEvents(jobId: string, sinceSeq?: number): Promise<GraphJobEvent[]>;
  cancelGraphJob(jobId: string): Promise<GraphJob>;
  /** Server-side paid submission gate (P2). */
  paidQuote(projectId: string, nodeId: string, input: PaidQuoteRequest): Promise<PaidQuote>;
  createPaidAuthorization(input: CreatePaidAuthorizationInput): Promise<PaidAuthorizationResult>;
  listPaidSubmissions(projectId: string, targetKey?: string): Promise<PaidSubmissionRecord[]>;
  getPaidCaps(projectId: string, targetKey?: string): Promise<PaidCapsResponse>;
  getPaidSubmissionPolicy(): Promise<PaidSubmissionPolicyView>;
}

export interface CreativePlatformApi {
  /** Static: input JSON Schema + variants + tiers for a pipeline. */
  describe(pipeline: string): Promise<DescribeResult>;
  /** Dry-run structural + semantic validation. */
  validate(req: SubmitRequest): Promise<ValidationResult>;
  /** Dry-run plan: what variant/tier would run, at what estimate. */
  plan(req: SubmitRequest): Promise<PlanResult>;
  /** Cost/egress estimate only. */
  estimate(req: SubmitRequest): Promise<Estimate>;
  /** Idempotent submission. */
  submit(req: SubmitRequest): Promise<SubmitResult>;
  /** Current task lifecycle state. */
  status(taskHandle: string): Promise<TaskView>;
  /** Ordered run events, optionally only those after `sinceSeq`. */
  events(taskHandle: string, sinceSeq?: number): Promise<RunEvent[]>;
  /** Request cancellation; resolves to updated task view. */
  cancel(taskHandle: string): Promise<TaskView>;
  /** Reconcile orphaned `running` tasks after a restart. */
  reconcile(): Promise<ReconcileResult>;
  /** Read-only resolution snapshot for a run id. */
  inspect(runId: string): Promise<ResolutionSnapshot>;
  /** List all known materials. */
  listMaterials(): Promise<MaterialView[]>;
  /** Fetch a single material's metadata. */
  getMaterial(materialId: string): Promise<MaterialView>;
  /** Download a material's bytes. */
  downloadMaterial(materialId: string, options?: import('./http-transport.ts').HttpRequestOptions): Promise<{ kind: string; bytes: Uint8Array }>;

  // ---- Increment A: Project / Baseline ----
  createProject(input: CreateProjectInput): Promise<Project>;
  getProject(projectId: string): Promise<Project>;
  listProjects(): Promise<Project[]>;
  archiveProject(projectId: string): Promise<Project>;
  createBaseline(projectId: string, input: CreateBaselineInput): Promise<ProjectBaseline>;
  lockBaseline(projectId: string, baselineId?: string): Promise<ProjectBaseline>;
  proposeBaselineChange(projectId: string, changes: Record<string, unknown>): Promise<BaselineChangeProposal>;
  getBaselineProposal(proposalId: string): Promise<BaselineChangeProposal>;
  listBaselineProposals(projectId: string): Promise<BaselineChangeProposal[]>;
  decideBaselineProposal(proposalId: string, decision: "accepted" | "rejected"): Promise<BaselineChangeProposal>;
  getCurrentBaseline(projectId: string): Promise<ProjectBaseline>;

  // ---- Increment A: WorkItem / Attempt ----
  createWorkItem(input: CreateWorkItemInput): Promise<WorkItem>;
  getWorkItem(workitemId: string): Promise<WorkItem>;
  listWorkItems(projectId?: string): Promise<WorkItem[]>;
  listWorkItemEvents(workitemId: string, sinceSeq?: number): Promise<RunEvent[]>;
  cancelWorkItem(workitemId: string): Promise<WorkItem>;
  retryWorkItem(workitemId: string, fromAttemptId?: string): Promise<WorkItem>;
  reconcileWorkItem(workitemId: string): Promise<WorkItemRecoveryResult>;
  listAttempts(workitemId: string): Promise<Attempt[]>;
  getAttempt(attemptId: string): Promise<Attempt>;

  // ---- Increment A: Material Registry v2 ----
  registerMaterial(input: RegisterMaterialInput): Promise<MaterialDescriptor>;
  getMaterialV2(materialId: string): Promise<MaterialDescriptor>;
  listMaterialsV2(projectId?: string, typeId?: string, options?: Omit<ListMaterialsV2Query, 'project_id' | 'type_id'>): Promise<MaterialDescriptor[]>;
  getLineage(materialId: string): Promise<Lineage>;
  getMaterialMediaInfo(ids: readonly string[]): Promise<MediaInfoBatch>;
  bindMaterial(projectId: string, materialId: string, role: MaterialRole, label: string): Promise<MaterialBinding>;
  listBindings(projectId: string): Promise<MaterialBinding[]>;

  // ---- Increment A: Profiles ----
  listProfiles(): Promise<ExecutionProfile[]>;
  getProfile(profileId: string): Promise<ExecutionProfile>;

  // ---- v0.3 Increment A: ProjectGraph ----
  getGraph(projectId: string): Promise<ProjectGraph>;
  listGraphRevisions(projectId: string): Promise<{ revision: number; summary: string; created_at: string }[]>;
  applyGraphPatch(projectId: string, patch: GraphPatch): Promise<ProjectGraph>;
  validateGraph(projectId: string): Promise<GraphValidationResult>;
  compileGraph(projectId: string, revision?: number): Promise<ExecutionSnapshot>;
  inspectSnapshot(snapshotId: string): Promise<ExecutionSnapshot>;
  impactAnalysis(projectId: string, changedNodeIds: string[]): Promise<ImpactAnalysis>;

  // ---- v0.3 Increment B: constrained single-Agent orchestrator ----
  startAgentRun(input: StartAgentRunInput): Promise<AgentRunView>;
  getAgentRun(agentRunId: string): Promise<AgentRunView>;
  listAgentRuns(projectId: string): Promise<AgentRunView[]>;
  listAgentDecisions(agentRunId: string): Promise<AgentDecisionRecord[]>;
  listAgentNodeStates(agentRunId: string): Promise<{ node_id: string; status: string; output_material_id: string | null; error_code: string | null; attempt: number }[]>;

  // ---- v0.5.1 Runtime-owned comic-short production ----
}

export { HttpCreativePlatformApi } from "./client.ts";
export type { HttpCreativePlatformApiOptions, HttpRequestOptions } from './client.ts';
export { EmbeddedCreativePlatform, type ExecutionResolver, type ResolvedExecution } from "./embedded.ts";
export { applyPatch, validateGraph, compileGraph, analyzeImpact, type CompileOptions, type ValidateOptions } from "./domain-graph/index.ts";

export * from "./subtitle.ts";
export * from "./adapter.ts";
