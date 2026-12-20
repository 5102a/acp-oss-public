import { createHash, randomUUID } from "node:crypto";
import { PlatformError, authorizationExpired } from "@acp/contract";
import { DRAMA_SOP_STAGES, DramaSopPlan, DramaSopRun, DramaSopEvent, DramaSopCreateRequest, DramaSopActionRequest, DramaSopValidateRequest,
  DramaSopReviewRequest, DramaSopReviseRequest, DramaSopDecideRequest, DramaSopValidation, DramaSopResolvedReview, DramaSopQualifiedSelection, DramaSopFrozenDerivation,
  type DramaSopArtifactRef, type DramaSopStage, type DramaSopStageRule, type DramaSopStageRecord } from "@acp/contract/sop";
import { snapshotHash } from "../execution/json-snapshot.ts";
import type { DramaSopRepository } from "./repo.ts";
import { applyInvalidation, assertSopRunLive } from "./invalidation.ts";
import type { DramaSopWizardService } from "./wizard-service.ts";
import type { DramaSopRevisePreviewRequest } from "@acp/contract/sop";
import { buildA1AssetAuditRequirements } from './asset-audit.ts';
import { buildA1AudioAuditRequirements } from './audio-audit.ts';
import { evaluationHash } from '../evaluation/gate.ts';
import { isTrustedF1Export, normalizeSopPanelRegion } from './f1-export-proof.ts';
import{SopReviewResultReconcileRequest,SopReviewAbandonUnknownRequest,SopReviewResumeAbandonedRequest,type SopReviewResultReconcileResult}from '@acp/contract/sop';
import{SopCheckpointAdoptVerifiedReportRequest,SopCheckpointActionRequest,SopCheckpointApprovalRequest,SopCheckpointReconcileRequest,SopCheckpointNativeErrorReconcileRequest,type SopCheckpointPolicySetRequest,type SopCheckpointState}from '@acp/contract/sop';
import type{SopCheckpointGovernance,CheckpointBundle,CheckpointDemoReport}from './checkpoints.ts';
import{checkpointRubricEvidence}from'./checkpoint-rubric.ts';
import type { SopAcceptanceStandard, SopAcceptanceStandardSetRequest } from '@acp/contract/sop';
type AcceptedParentProof={closure_sha256:string;seal_sha256:string};
const acceptedParentProofs=new WeakSet<object>();
/** Only this service can brand a proof after checking persisted parent seals.
 * A JSON request or copied scalar metadata cannot manufacture this authority. */
export function isTrustedAcceptedParentRevalidation(context:StageContext):boolean{
  const proof=context.revalidation_of_accepted_parent;
  return Boolean(proof&&acceptedParentProofs.has(proof)&&proof.closure_sha256===context.closure_sha256&&/^[a-f0-9]{64}$/.test(proof.seal_sha256));
}

export interface LoadedArtifact { ref: DramaSopArtifactRef; project_id: string; bytes: Buffer; source_verified: boolean; mime_type: string }
export interface ArtifactReader { read(projectId: string, ref: DramaSopArtifactRef): Promise<LoadedArtifact> | LoadedArtifact;
  readMany?(projectId:string,refs:readonly DramaSopArtifactRef[]):LoadedArtifact[] }
export interface StageContext {
  project_id: string; run_id: string; stage: DramaSopStage; plan: DramaSopPlan; rule: DramaSopStageRule; parent_seals: string[];
  expected_revision?: number; review_phase?: "primary" | "cross";
  acceptance_standard?: SopAcceptanceStandard;
  revalidation_of_accepted_parent?:AcceptedParentProof;
  parent_stages: DramaSopStageRecord[]; parent_outputs: { stage: DramaSopStage; slot: string; artifact: LoadedArtifact }[];
  outputs: { slot: string; artifact: LoadedArtifact }[]; closure_sha256: string;
}
export interface StageValidator { validate(context: StageContext): Promise<DramaSopValidation> | DramaSopValidation }
export interface ReviewAuthority {
  verifyCheckpointReportComplete?(context:StageContext,report:CheckpointDemoReport,bundleSha:string):Promise<boolean>;
  checkpointReview?(context:StageContext,bundle:CheckpointBundle,before:()=>Promise<void>|void):Promise<CheckpointDemoReport>;
  proveCheckpointNativeError?(context:StageContext,input:SopCheckpointNativeErrorReconcileRequest):Promise<unknown>;
  proveCheckpointPreExecution?(context:StageContext,input:SopCheckpointReconcileRequest):Promise<unknown>;
  preflightCheckpoint?(context:StageContext,bundle:CheckpointBundle):Promise<unknown>;
  abandonUnknown?(context:StageContext,input:SopReviewAbandonUnknownRequest,operator:{operator_id:string;authorization_id:string;expires_at?:string|null}):Promise<import('@acp/contract').SopReviewAbandonUnknownResult>;
  resumeAbandoned?(context:StageContext,input:SopReviewResumeAbandonedRequest):Promise<DramaSopArtifactRef[]>;
  reconcileResult?(context:StageContext,input:SopReviewResultReconcileRequest,operator?:{operator_id:string;authorization_id:string;expires_at?:string|null}):Promise<SopReviewResultReconcileResult>;
  replacedDurationFailure?(context:StageContext,newRefs:DramaSopArtifactRef[],oldRefs:DramaSopArtifactRef[],phase:'primary'|'cross'):Promise<DramaSopArtifactRef[]>;
  replacedFormatFailures?(context:StageContext,newRefs:DramaSopArtifactRef[],oldRefs:DramaSopArtifactRef[],phase:'primary'|'cross'):Promise<DramaSopArtifactRef[]>;
  review(context: StageContext, phase: "primary" | "cross"): Promise<DramaSopArtifactRef[]>;
  resolve(context: StageContext, refs: DramaSopArtifactRef[]): Promise<{ reviews: DramaSopResolvedReview[]; approved_requirement_ids: string[] }>;
}
export interface HumanIdentity { subject_id: string; kind: "human"; auth_event_id: string; expires_at?: string | null }
export interface HumanIdentityProvider { authenticate(credential: string, projectId: string, runId: string): Promise<HumanIdentity | null> }
export type TrustedDramaSopHuman = Readonly<{ subject_id: string }>;
/** The identity written for a decision made on the page. */
export const PAGE_SOP_HUMAN = "user-web-drama-sop";
export interface SopQualifiedCandidateSnapshot { snapshot_id: string; source_revision: number; created_at: string; stage: DramaSopStageRecord; parent_seals: string[] }
export interface SopReworkSelectionAuthority {
  getAcceptanceStandard?(projectId:string,runId:string,sha?:string):SopAcceptanceStandard|null;
  setAcceptanceStandard?(projectId:string,runId:string,input:SopAcceptanceStandardSetRequest,actor:{operator_id:string;authorization_id:string;expires_at?:string|null}):SopAcceptanceStandard;
  getEffectivePolicy(projectId: string, runId: string, stage: DramaSopStage): { policy_sha256: string; max_repairs: 3 } | null;
  getReworkState(projectId: string, runId: string, stage: DramaSopStage, options?: { readOnly: boolean }): { repair_count: number; selection_ready: boolean; policy_sha256: string | null; active_execution_ids?: string[]; unresolved_execution_ids?: string[] };
  getCandidateSnapshots(projectId: string, runId: string, stage: DramaSopStage): SopQualifiedCandidateSnapshot[];
}
export interface DramaSopDependencies { artifactReader?: ArtifactReader; validator?: StageValidator; reviews?: ReviewAuthority;
  checkpoints?:SopCheckpointGovernance;checkpointModelAdmission?:(projectId:string)=>Promise<void>|void;
  reworkGovernance?: SopReworkSelectionAuthority;
  baselineAuthority?: { requireCurrent(plan: DramaSopPlan): Promise<boolean> | boolean }; humanIdentityProvider?: HumanIdentityProvider;
  cancelExecutions?: (projectId: string, runId: string, cutoffRevision: number) => Promise<unknown>;
  /** The read side of the unified SOP pages (wizard view, rollback preview, production index); the Runtime composition root installs it. */
  wizard?: DramaSopWizardService }

/** Stage control only. Existing ACP producers supply artifacts; no phantom generation or caller pass flags. */
const PARENT_VALIDATION_TTL_MS = 10 * 60_000, PARENT_VALIDATION_MAX = 2000;
export class DramaSopService {
  private readonly humans = new WeakMap<object, HumanIdentity & { project_id: string; run_id: string; revision: number }>();
  private readonly policyReads = new WeakMap<object, string>();
  /**
   * Passed code validations of accepted parents, so that reading a run's context (every poll of the autopilot, every page read of a checkpoint) does not run the validators again over
   * the same accepted outputs (ffmpeg checks of every frame and video: seconds per read). A hit needs the same project, run, run revision, stage, dependency closure (plan, baseline,
   * parent seals and the exact output references) and stage seal; the bytes themselves are still read and hash-checked on every read (readBatch), and review, selection and checkpoint
   * checks still run every time. Only passed validations are kept, in process, at most PARENT_VALIDATION_MAX of them for PARENT_VALIDATION_TTL_MS each.
   */
  private readonly parentValidations = new Map<string, { at: number; validation: DramaSopValidation }>();
  private readonly readOnlyChecks = new WeakSet<DramaSopRun>();
  constructor(private readonly repo: DramaSopRepository, private readonly deps: DramaSopDependencies = {}, private readonly clock: () => string = () => new Date().toISOString()) {}
  get(projectId: string, runId: string): DramaSopRun {
    const run = this.repo.get(projectId, runId);
    if (!run) throw new PlatformError("TASK_NOT_FOUND", "SOP运行不存在或不属于本项目", "读取正确的项目运行。", 404);
    return run;
  }
  list(projectId: string): DramaSopRun[] { return this.repo.list(projectId); }
  private wizard(): DramaSopWizardService {
    if (!this.deps.wizard) throw new PlatformError("ADAPTER_UNAVAILABLE", "分步视图读取器未接入", "由 Runtime 组合根接入分步视图（wizard）。", 503);
    return this.deps.wizard;
  }
  /** Read-only: the per-run view of the unified SOP page. Never commits a command or recomputes a checkpoint. */
  wizardView(projectId: string, runId: string) { return this.wizard().view(projectId, runId); }
  /** Read-only: what a rollback to `input.target_stage` would drop, keep and cancel, by the same rule the rollback applies. */
  revisePreview(projectId: string, runId: string, input: DramaSopRevisePreviewRequest) { return this.wizard().revisePreview(projectId, runId, input); }
  /** Read-only: drama runs and started MV aspects for the production list. */
  wizardIndex() { return this.wizard().index(); }
  events(projectId: string, runId: string): DramaSopEvent[] { this.get(projectId, runId); return this.repo.events(projectId, runId); }
  getAcceptanceStandard(projectId:string,runId:string,sha?:string){this.get(projectId,runId);if(!this.deps.reworkGovernance?.getAcceptanceStandard)throw new PlatformError('ADAPTER_UNAVAILABLE','验收标准治理未接入','接入既有治理事件存储。',503);return this.deps.reworkGovernance.getAcceptanceStandard(projectId,runId,sha);}
  setAcceptanceStandard(projectId:string,runId:string,input:SopAcceptanceStandardSetRequest,actor:{operator_id:string;authorization_id:string;expires_at?:string|null}){this.get(projectId,runId);if(!this.deps.reworkGovernance?.setAcceptanceStandard)throw new PlatformError('ADAPTER_UNAVAILABLE','验收标准治理未接入','接入既有治理事件存储。',503);return this.deps.reworkGovernance.setAcceptanceStandard(projectId,runId,input,actor);}
  /** Read-only fresh parent/baseline/CAS/review gate. This is not an execution
   * permit: start and every paid task still repeat their own live admission. */
  async checkEntry(projectId:string,runId:string){
    const run=this.get(projectId,runId),base={schema:'drama-sop-entry-check-v1' as const,project_id:projectId,run_id:runId,revision:run.revision,stage:run.current_stage,read_only:true as const,provider_calls:0 as const};
    this.readOnlyChecks.add(run);
    try{this.live(run);if(this.current(run).started)throw Error('当前阶段已进入，使用原执行对账，不重复start');const context=await this.context(run);this.requireFresh(run,run.revision);return{...base,status:'ready' as const,eligible:true,parent_seals:context.parent_seals,closure_sha256:context.closure_sha256,reason:'当前基线、父seal、实际CAS、程序校验及独立评审闭包已实时核验；此检查不授予生产执行许可'};}
    catch(error){return{...base,status:'blocked' as const,eligible:false,parent_seals:[],closure_sha256:null,reason:String((error as Error).message)};}
  }
  private async read(projectId: string, ref: DramaSopArtifactRef): Promise<LoadedArtifact> {
    if (!this.deps.artifactReader) throw new PlatformError("ADAPTER_UNAVAILABLE", "SOP真实产物读取器未配置", "接入ACP CAS来源核验。", 503);
    const artifact = await this.deps.artifactReader.read(projectId, ref);
    return this.checkRead(projectId,ref,artifact);
  }
  private checkRead(projectId:string,ref:DramaSopArtifactRef,artifact:LoadedArtifact):LoadedArtifact{
    if (!artifact || artifact.project_id !== projectId || snapshotHash(artifact.ref) !== snapshotHash(ref) || !artifact.source_verified || createHash("sha256").update(artifact.bytes).digest("hex") !== ref.sha256) {
      throw new PlatformError("GRAPH_CONFLICT", "SOP产物身份、来源或实际SHA失配", "只使用本项目真实冻结产物。", 409);
    }
    return artifact;
  }
  private async readBatch(projectId:string,refs:readonly DramaSopArtifactRef[]):Promise<LoadedArtifact[]>{
    if(!this.deps.artifactReader)throw new PlatformError("ADAPTER_UNAVAILABLE","SOP真实产物读取器未配置","接入ACP CAS来源核验。",503);
    // Runtime readMany is synchronous and closes its scope before returning.
    // Async fixture readers retain ordinary per-reference verification.
    const artifacts=this.deps.artifactReader.readMany?this.deps.artifactReader.readMany(projectId,refs):await Promise.all(refs.map(ref=>this.read(projectId,ref)));
    if(!Array.isArray(artifacts)||artifacts.length!==refs.length)throw new PlatformError("GRAPH_CONFLICT","SOP批读取产物数量失配","保持确切引用顺序及完整覆盖。",409);
    return artifacts.map((artifact,i)=>this.checkRead(projectId,refs[i]!,artifact));
  }
  private current(run: DramaSopRun): DramaSopStageRecord { return run.stages[DRAMA_SOP_STAGES.indexOf(run.current_stage)]!; }
  private event(run: DramaSopRun, kind: string, payload: Record<string, unknown> = {}): DramaSopEvent { return { event_id: `sop_event_${randomUUID()}`, run_id: run.run_id, project_id: run.project_id, revision: run.revision,
    kind, stage: run.current_stage, created_at: run.updated_at, payload }; }
  private command(projectId: string, runId: string, action: string, input: DramaSopActionRequest): { replay?: DramaSopRun; run: DramaSopRun; hash: string } {
    const hash = snapshotHash({ projectId, runId, action, input });
    const replay = this.repo.replay(projectId, input.idempotency_key, hash);
    const run = this.get(projectId, runId);
    if (!replay && run.revision !== input.expected_revision) throw new PlatformError("GRAPH_CONFLICT", "SOP revision已改变", "读取当前revision后重试。", 409);
    return { replay, run, hash };
  }
  private commit(run: DramaSopRun, input: DramaSopActionRequest, hash: string, kind: string, payload: Record<string, unknown> = {}, guard?: () => void): DramaSopRun {
    run.revision++; run.updated_at = this.clock();
    return this.repo.commit(DramaSopRun.parse(run), input.expected_revision, input.idempotency_key, hash, this.event(run, kind, payload), guard);
  }
  private live(run: DramaSopRun): void { assertSopRunLive(run); }
  private async fixed(run: DramaSopRun): Promise<boolean> {
    const source = await this.read(run.project_id, run.plan_ref); await this.read(run.project_id, run.baseline_ref);
    if (snapshotHash(DramaSopPlan.parse(JSON.parse(source.bytes.toString("utf8")))) !== snapshotHash(run.plan) || snapshotHash(run.plan.baseline) !== snapshotHash(run.baseline_ref)) throw new Error("持久阶段计划与冻结CAS计划不同");
    return this.deps.baselineAuthority ? await this.deps.baselineAuthority.requireCurrent(run.plan) : false;
  }
  async create(input: DramaSopCreateRequest): Promise<DramaSopRun> {
    input = DramaSopCreateRequest.parse(input);
    const hash = snapshotHash({ action: "create", input });
    const replay = this.repo.replay(input.project_id, input.idempotency_key, hash); if (replay) return replay;
    const source = await this.read(input.project_id, input.plan);
    const plan = DramaSopPlan.parse(JSON.parse(source.bytes.toString("utf8")));
    if (plan.project_id !== input.project_id) throw new PlatformError("GRAPH_CONFLICT", "SOP计划跨项目", "选择本项目计划。", 409);
    await this.read(input.project_id, plan.baseline);
    const current = this.deps.baselineAuthority ? await this.deps.baselineAuthority.requireCurrent(plan) : false;
    const now = this.clock();
    const run: DramaSopRun = { schema: "drama-sop-run-v1", run_id: `sop_${randomUUID()}`, project_id: input.project_id, revision: 0, plan_ref: input.plan, plan, baseline_ref: plan.baseline,
      current_stage: "B0", status: current ? "ready" : "blocked", stages: DRAMA_SOP_STAGES.map(stage => ({ stage, status: stage === "B0" && !current ? "blocked" : "pending", started: false, attempt: 0,
        parent_seals: [], outputs: [], validation: null, review_receipts: [], reviews: [], approved_requirement_ids: [], closure_sha256: null, seal_sha256: null, human_exception: null, human_adjudication: null,
        reason: stage === "B0" && !current ? "真实当前基线授权未满足" : "" })), created_at: now, updated_at: now };
    return this.repo.create(DramaSopRun.parse(run), input.idempotency_key, hash, this.event(run, "created"));
  }
  /** Old strict seals are byte-for-byte unchanged. A qualified selection seals
   * the original verdicts and remaining defects instead of rewriting them. */
  private stageSeal(stage: DramaSopStageRecord): string {
    const strict = { closure: stage.closure_sha256, validation: stage.validation, review_receipts: stage.review_receipts, reviews: stage.reviews,
      approvals: stage.approved_requirement_ids, exception: stage.human_exception, adjudication: stage.human_adjudication };
    return snapshotHash(stage.acceptance_basis === "technical_only" ? { schema: "drama-sop-technical-seal-v1", ...strict, acceptance_basis: stage.acceptance_basis }
      : stage.acceptance_basis === "policy_best_available" ? { schema: "drama-sop-qualified-seal-v1", ...strict, acceptance_basis: stage.acceptance_basis, selection: stage.selection }
      : stage.acceptance_basis === "policy_frozen_derivation" ? { schema: "drama-sop-frozen-derivation-seal-v1", ...strict, acceptance_basis: stage.acceptance_basis, lineage_proof: stage.lineage_proof } : strict);
  }
  private selectionPolicyState(run: DramaSopRun, stage: DramaSopStage, expectedPolicy?: string) {
    const authority = this.deps.reworkGovernance;
    if (!authority) throw new Error("SOP_REWORK_GOVERNANCE_UNAVAILABLE");
    const policy = authority.getEffectivePolicy(run.project_id, run.run_id, stage), state = authority.getReworkState(run.project_id, run.run_id, stage, { readOnly: this.readOnlyChecks.has(run) });
    if (!policy || policy.max_repairs !== 3 || state.policy_sha256 !== policy.policy_sha256 || expectedPolicy && policy.policy_sha256 !== expectedPolicy || state.repair_count < 3 || !state.selection_ready) throw new Error("SOP_BEST_AVAILABLE_POLICY_OR_ROUNDS_NOT_READY");
    return { policy, state, fingerprint: snapshotHash({ policy: policy.policy_sha256, state }) };
  }
  private async qualifyCandidate(run: DramaSopRun, context: StageContext, candidate: SopQualifiedCandidateSnapshot) {
    const s = candidate.stage;
    if (s.stage !== context.stage || s.selection || !s.started || !s.outputs.length || !s.validation || s.validation.status !== "passed" || s.validation.checks.some(c => c.passed !== true) || snapshotHash(s.parent_seals) !== snapshotHash(context.parent_seals) || snapshotHash(candidate.parent_seals) !== snapshotHash(context.parent_seals)) throw new Error("SOP_CANDIDATE_PARENT_OR_TECHNICAL_INVALID");
    const closure = this.closure(run, s, context.parent_seals);
    if (closure !== s.closure_sha256 || s.validation.source_fingerprint !== closure || context.rule.required_output_slots.some(slot => !s.outputs.some(o => o.slot === slot)) || new Set(s.outputs.map(o => o.slot)).size !== s.outputs.length) throw new Error("SOP_CANDIDATE_CLOSURE_OR_OUTPUT_SCOPE_INVALID");
    const candidateArtifacts=await this.readBatch(run.project_id,s.outputs.map(o=>o.artifact));
    const candidateContext: StageContext = { ...context, outputs: s.outputs.map((o,i)=>({slot:o.slot,artifact:candidateArtifacts[i]!})), closure_sha256: closure };
    const validation = this.deps.validator ? DramaSopValidation.parse(await this.deps.validator.validate(candidateContext)) : null;
    if (!validation || validation.status !== "passed" || !validation.checks.length || validation.checks.some(c => c.passed !== true) || validation.source_fingerprint !== closure || !this.deps.reviews) throw new Error("SOP_CANDIDATE_FRESH_TECHNICAL_INVALID");
    for (const ref of s.review_receipts) await this.read(run.project_id, ref);
    const resolved = await this.deps.reviews.resolve(candidateContext, s.review_receipts);
    const reviews = resolved.reviews.map(r => DramaSopResolvedReview.parse(r));
    if (reviews.length !== s.review_receipts.length || new Set(reviews.map(r => r.receipt.material_id)).size !== reviews.length || reviews.some(r => !r.source_verified || r.closure_sha256 !== closure || r.decision === "cannot_judge" || !s.review_receipts.some(ref => snapshotHash(ref) === snapshotHash(r.receipt))) || ["primary", "cross", ...context.rule.required_reviewer_roles].some(role => !reviews.some(r => r.role === role)) || context.rule.required_approval_ids.some(id => !resolved.approved_requirement_ids.includes(id))) throw new Error("SOP_CANDIDATE_REAL_DUAL_REVIEW_INCOMPLETE");
    if (context.stage === "A1") {
      const imageScope = evaluationHash(buildA1AssetAuditRequirements(candidateContext));
      if (["primary", "cross"].some(role => !reviews.some(r => r.role === role && r.audit_protocol === "a1-image-audit-v2" && r.audit_complete === true && r.audit_scope_sha256 === imageScope))) throw new Error("SOP_CANDIDATE_A1_IMAGE_AUDIT_INCOMPLETE");
      const audioScope = buildA1AudioAuditRequirements(candidateContext);
      if (audioScope.length && ["primary:audio", "cross:audio"].some(role => !reviews.some(r => r.role === role && r.audit_protocol === "a1-audio-native-v4" && r.audit_complete === true && r.audit_scope_sha256 === evaluationHash(audioScope)))) throw new Error("SOP_CANDIDATE_A1_AUDIO_AUDIT_INCOMPLETE");
    }
    const findings: DramaSopQualifiedSelection["residual_findings"] = [], sessions = new Set<string>();
    for (const review of reviews) {
      const d = JSON.parse((await this.read(run.project_id, review.receipt)).bytes.toString("utf8"));
      // A Qwen gateway receipt of a dual-model pair has no OMP session; its identity is the gateway proof (job id + provider request id).
      const dualGateway = d.protocol === "sop-dual-gq-v1" && d.dual_review?.own?.kind === "omni_gateway", sessionKey = String(d.session_id || (dualGateway ? "gateway:" + d.job_id : ""));
      if (d.schema !== "drama-sop-review-receipt-v1" || d.actual_model_execution !== true || d.project_id !== run.project_id || d.run_id !== run.run_id || d.stage !== s.stage || d.closure_sha256 !== closure || d.role !== review.role || (typeof d.session_id !== "string" || !d.session_id) && !dualGateway || typeof d.provider_request_id !== "string" || !d.provider_request_id || sessions.has(sessionKey) || d.judgment?.decision !== review.decision || !Array.isArray(d.judgment.findings)) throw new Error("SOP_CANDIDATE_NATIVE_REPORT_IDENTITY_INVALID");
      sessions.add(sessionKey);
      // Both receipts of a dual-model pair carry the same consensus judgment: its findings count once (from the primary-side receipt).
      if (d.protocol === "sop-dual-gq-v1" && d.dual_review?.side === "cross") continue;
      for (const f of d.judgment.findings) findings.push({ role: review.role, receipt: review.receipt, kind: f.kind, locator: f.locator, evidence: f.evidence, reason: f.reason });
    }
    // Schema parsing also rejects malformed finding fields; caller scores are
    // never involved. Resolve has already reverified original native receipts.
    const ranking = { snapshot_id: candidate.snapshot_id, source_revision: candidate.source_revision, closure_sha256: closure,
      hard_count: findings.filter(f => f.kind === "hard").length, soft_count: findings.filter(f => f.kind === "soft").length,
      findings_sha256: snapshotHash(findings), report_refs: s.review_receipts };
    return { candidate, validation, reviews, approvals: [...new Set(resolved.approved_requirement_ids)], findings, ranking };
  }
  private async qualifiedCandidates(run: DramaSopRun, context: StageContext) {
    if (!["T1", "P1", "A1", "S1", "F1", "R1", "V1", "C1", "E1"].includes(context.stage)) throw new Error("SOP_BEST_AVAILABLE_STAGE_UNSUPPORTED");
    const snapshots = this.deps.reworkGovernance!.getCandidateSnapshots(run.project_id, run.run_id, context.stage), candidates = [];
    for (const snapshot of snapshots) try { candidates.push(await this.qualifyCandidate(run, context, snapshot)); } catch { /* Ineligible source/code/unknown candidates are never ranked. */ }
    candidates.sort((a, b) => a.ranking.hard_count - b.ranking.hard_count || a.ranking.soft_count - b.ranking.soft_count || b.ranking.source_revision - a.ranking.source_revision || a.ranking.snapshot_id.localeCompare(b.ranking.snapshot_id));
    if (!candidates.length) throw new Error("SOP_BEST_AVAILABLE_NO_QUALIFIED_CANDIDATE");
    return candidates;
  }
  private async verifyQualifiedSelection(run: DramaSopRun, context: StageContext, stage: DramaSopStageRecord) {
    const selection = DramaSopQualifiedSelection.parse(stage.selection), authority = this.selectionPolicyState(run, stage.stage, selection.policy_sha256);
    const candidates = await this.qualifiedCandidates(run, context), best = candidates[0]!, rankings = candidates.map(c => c.ranking);
    if (selection.governance_state_sha256 !== authority.fingerprint || selection.repair_count !== authority.state.repair_count || selection.selected_snapshot_id !== best.candidate.snapshot_id || selection.source_revision !== best.candidate.source_revision || selection.source_attempt !== best.candidate.stage.attempt || selection.selected_source_closure_sha256 !== best.ranking.closure_sha256 || selection.selected_source_closure_sha256 !== context.closure_sha256 || snapshotHash(selection.source_outputs) !== snapshotHash(stage.outputs) || snapshotHash(selection.source_outputs) !== snapshotHash(best.candidate.stage.outputs) || snapshotHash(selection.source_review_receipts) !== snapshotHash(stage.review_receipts) || snapshotHash(selection.source_review_receipts) !== snapshotHash(best.candidate.stage.review_receipts) || snapshotHash(selection.rankings) !== snapshotHash(rankings) || selection.ranking_sha256 !== snapshotHash(rankings) || snapshotHash(selection.residual_findings) !== snapshotHash(best.findings) || snapshotHash(stage.reviews) !== snapshotHash(best.reviews)) throw new Error("SOP_QUALIFIED_SELECTION_FRESH_PROOF_CHANGED");
    return authority;
  }
  private async frozenDerivationEvidence(run: DramaSopRun, context: StageContext, stage: DramaSopStageRecord, expectedPolicy?: string) {
    if (context.stage !== "F1" || stage.stage !== "F1") throw new Error("SOP_FROZEN_DERIVATION_F1_ONLY");
    const source = context.parent_stages.find(s => s.stage === "S1");
    if (!source || source.status !== "accepted" || source.acceptance_basis !== "policy_best_available" || !source.selection || source.selection.repair_count !== 3 || !source.seal_sha256 || !source.closure_sha256) throw new Error("SOP_FROZEN_DERIVATION_SOURCE_NOT_QUALIFIED");
    // context has already revalidated the source's actual selection seal,
    // native reviews, CAS bytes and validator; no supplied metadata grants this.
    const sourceAuthority = this.selectionPolicyState(run, "S1", source.selection.policy_sha256);
    const authority = this.deps.reworkGovernance, policy = authority?.getEffectivePolicy(run.project_id, run.run_id, "F1"), state = authority?.getReworkState(run.project_id, run.run_id, "F1", { readOnly: this.readOnlyChecks.has(run) });
    if (!policy || policy.max_repairs !== 3 || !state || state.policy_sha256 !== policy.policy_sha256 || expectedPolicy && policy.policy_sha256 !== expectedPolicy || !Array.isArray(state.active_execution_ids) || !Array.isArray(state.unresolved_execution_ids) || state.active_execution_ids.length || state.unresolved_execution_ids.length) throw new Error("SOP_FROZEN_DERIVATION_POLICY_OR_WORK_UNRESOLVED");
    const fingerprint = snapshotHash({ policy: policy.policy_sha256, state });
    const qualified = await this.qualifyCandidate(run, context, { snapshot_id: "current-frozen-derivation", source_revision: run.revision, created_at: run.updated_at, stage, parent_seals: context.parent_seals });
    const planning = context.parent_outputs.find(p => p.stage === "P1" && p.slot === "segments")?.artifact, storyboard = context.parent_outputs.find(p => p.stage === "S1" && p.slot === "storyboard")?.artifact;
    if (!planning || !storyboard) throw new Error("SOP_FROZEN_DERIVATION_SOURCES_MISSING");
    const segments = JSON.parse(planning.bytes.toString("utf8")).segments, document = JSON.parse(storyboard.bytes.toString("utf8"));
    if (!Array.isArray(segments) || !segments.length || segments.some(s => typeof s.id !== "string" || !s.id) || new Set(segments.map(s => s.id)).size !== segments.length || stage.outputs.length !== segments.length * 2 || stage.outputs.some(o => !/^(first_frame|first_panel)(:|$)/.test(o.slot))) throw new Error("SOP_FROZEN_DERIVATION_SCOPE_INVALID");
    const links: DramaSopFrozenDerivation["output_links"] = [];
    const bindings=segments.map((segment:any,i:number)=>{
      const first_frame_slot = i ? `first_frame:${segment.id}` : "first_frame", first_panel_slot = i ? `first_panel:${segment.id}` : "first_panel";
      const frameRef = stage.outputs.find(o => o.slot === first_frame_slot)?.artifact, panelRef = stage.outputs.find(o => o.slot === first_panel_slot)?.artifact;
      const board = Array.isArray(document.storyboards) ? document.storyboards.find((b: {segment_id?:string;id?:string}) => (b.segment_id ?? b.id) === segment.id) : document;
      const panel = board?.panels?.[0], region = panel && normalizeSopPanelRegion(panel);
      if (!frameRef || !panelRef || !panel?.artifact || !board?.image || !region) throw new Error("SOP_FROZEN_DERIVATION_BINDINGS_MISSING");
      return{segment,first_frame_slot,first_panel_slot,frameRef,panelRef,panel,board,region};
    });
    const boundArtifacts=await this.readBatch(run.project_id,bindings.flatMap(b=>[b.frameRef,b.panelRef,b.panel.artifact,b.board.image]));
    for(const [i,binding]of bindings.entries()){
      const {segment,first_frame_slot,first_panel_slot,region}=binding;
      const frame=boundArtifacts[i*4]!,exported=boundArtifacts[i*4+1]!,accepted=boundArtifacts[i*4+2]!,image=boundArtifacts[i*4+3]!;
      const provenance = { project_id: run.project_id, sop_run_id: run.run_id, segment_id: segment.id, accepted_panel_ref: accepted.ref, storyboard_ref: storyboard.ref, planning_ref: planning.ref, region };
      if (!frame.mime_type.startsWith("image/") || !exported.mime_type.startsWith("image/") || !frame.bytes.equals(exported.bytes) || frame.ref.sha256 !== exported.ref.sha256 || !isTrustedF1Export(frame, provenance) || !isTrustedF1Export(exported, provenance)) throw new Error("SOP_FROZEN_DERIVATION_OWNED_EXPORT_REQUIRED");
      const pixel = qualified.validation.checks.find(c => c.check_id === "first_panel:pixel_derivation" && c.passed === true && c.evidence.includes(image.ref.material_id) && c.evidence.includes(exported.ref.material_id));
      if (!pixel) throw new Error("SOP_FROZEN_DERIVATION_FULL_RGBA_REQUIRED");
      links.push({ segment_id: segment.id, first_frame_slot, first_panel_slot, first_frame_ref: frame.ref, first_panel_ref: exported.ref, accepted_panel_ref: accepted.ref, storyboard_ref: storyboard.ref, source_image_ref: image.ref, planning_ref: planning.ref, region });
    }
    for (const id of ["first_frame:exact_first_panel", "first_panel:registered_export", "first_panel:valid_region", "first_panel:pixel_derivation"]) if (qualified.validation.checks.filter(c => c.check_id === id && c.passed === true).length !== segments.length) throw new Error("SOP_FROZEN_DERIVATION_ALL_SEGMENT_PROOFS_REQUIRED");
    return { source, sourceAuthority, policy, state, fingerprint, qualified, links, pixel_validation_sha256: snapshotHash(qualified.validation) };
  }
  private async verifyFrozenDerivation(run: DramaSopRun, context: StageContext, stage: DramaSopStageRecord) {
    const proof = DramaSopFrozenDerivation.parse(stage.lineage_proof), evidence = await this.frozenDerivationEvidence(run, context, stage, proof.policy_sha256);
    if (proof.source_seal_sha256 !== evidence.source.seal_sha256 || proof.source_closure_sha256 !== evidence.source.closure_sha256 || proof.source_policy_sha256 !== evidence.source.selection!.policy_sha256 || proof.source_selection_sha256 !== snapshotHash(evidence.source.selection) || proof.source_governance_state_sha256 !== evidence.sourceAuthority.fingerprint || proof.governance_state_sha256 !== evidence.fingerprint || proof.current_closure_sha256 !== context.closure_sha256 || snapshotHash(proof.outputs) !== snapshotHash(stage.outputs) || snapshotHash(proof.review_receipts) !== snapshotHash(stage.review_receipts) || snapshotHash(proof.output_links) !== snapshotHash(evidence.links) || snapshotHash(proof.residual_findings) !== snapshotHash(evidence.qualified.findings) || proof.pixel_validation_sha256 !== evidence.pixel_validation_sha256 || snapshotHash(stage.reviews) !== snapshotHash(evidence.qualified.reviews)) throw new Error("SOP_FROZEN_DERIVATION_LINEAGE_CHANGED");
    return evidence;
  }
  /** Read-only eligibility; performs no model/provider calls and grants no
   * production authorization. selectBest repeats the complete gate. */
  async checkFrozenDerivation(projectId: string, runId: string) {
    const run = this.get(projectId, runId), base = { stage: run.current_stage, revision: run.revision, provider_calls: 0 as const, read_only: true as const };
    this.readOnlyChecks.add(run);
    try { this.live(run); const context = await this.context(run), evidence = await this.frozenDerivationEvidence(run, context, this.current(run)); this.requireFresh(run, run.revision); return { ...base, eligible: true, policy_sha256: evidence.policy.policy_sha256, reason: "F1全部owned导出及全RGBA同源、冻结S1合格选版、真实完整双审与无未知在途均已核验" }; }
    catch (error) { return { ...base, eligible: false, policy_sha256: null, reason: String((error as Error).message) }; }
  }
  private async selectFrozenDerivation(cmd: { run: DramaSopRun; hash: string }, input: DramaSopActionRequest & { policy_sha256: string }, context: StageContext): Promise<DramaSopRun> {
    const current = this.current(cmd.run), evidence = await this.frozenDerivationEvidence(cmd.run, context, current, input.policy_sha256);
    this.requireFresh(cmd.run, input.expected_revision); current.acceptance_basis = "policy_frozen_derivation"; delete current.selection;
    current.human_exception = null; current.human_adjudication = null;
    current.lineage_proof = DramaSopFrozenDerivation.parse({ schema: "drama-sop-frozen-derivation-v1", source_stage: "S1", source_seal_sha256: evidence.source.seal_sha256, source_closure_sha256: evidence.source.closure_sha256, source_policy_sha256: evidence.source.selection!.policy_sha256, source_selection_sha256: snapshotHash(evidence.source.selection), source_governance_state_sha256: evidence.sourceAuthority.fingerprint, source_repair_count: 3,
      policy_sha256: evidence.policy.policy_sha256, governance_state_sha256: evidence.fingerprint, current_closure_sha256: context.closure_sha256, outputs: current.outputs, review_receipts: current.review_receipts, residual_findings: evidence.qualified.findings, output_links: evidence.links, pixel_validation_sha256: evidence.pixel_validation_sha256, created_at: this.clock() });
    await this.assess(cmd.run, true); if (this.current(cmd.run).status !== "accepted") throw new Error(current.reason);
    return this.commit(cmd.run, input, cmd.hash, "frozen_derivation_selected", { acceptance_basis: current.acceptance_basis, lineage_proof: current.lineage_proof }, () => {
      const source = this.selectionPolicyState(cmd.run, "S1", evidence.source.selection!.policy_sha256), policy = this.deps.reworkGovernance!.getEffectivePolicy(cmd.run.project_id, cmd.run.run_id, "F1"), state = this.deps.reworkGovernance!.getReworkState(cmd.run.project_id, cmd.run.run_id, "F1");
      if (source.fingerprint !== evidence.sourceAuthority.fingerprint || snapshotHash({policy:policy?.policy_sha256,state}) !== evidence.fingerprint) throw new Error("SOP_FROZEN_DERIVATION_POLICY_CHANGED_BEFORE_COMMIT");
    });
  }
  async selectBest(projectId: string, runId: string, input: DramaSopActionRequest & { policy_sha256: string }): Promise<DramaSopRun> {
    DramaSopActionRequest.parse({ expected_revision: input.expected_revision, idempotency_key: input.idempotency_key });
    if (!/^[a-f0-9]{64}$/.test(input.policy_sha256)) throw new Error("SOP_BEST_AVAILABLE_POLICY_SHA_INVALID");
    const cmd = this.command(projectId, runId, "selectBest", input); if (cmd.replay) return cmd.replay;
    this.live(cmd.run); const current = this.current(cmd.run);
    if (!current.started || current.status === "accepted") throw new Error("SOP_BEST_AVAILABLE_STAGE_NOT_SELECTABLE");
    if (current.stage === "F1" && cmd.run.stages.find(s => s.stage === "S1")?.acceptance_basis === "policy_best_available") return this.selectFrozenDerivation(cmd, input, await this.context(cmd.run));
    const authority = this.selectionPolicyState(cmd.run, current.stage, input.policy_sha256), context = await this.context(cmd.run);
    const candidates = await this.qualifiedCandidates(cmd.run, context), best = candidates[0]!, rankings = candidates.map(c => c.ranking);
    this.requireFresh(cmd.run, input.expected_revision);
    if (this.selectionPolicyState(cmd.run, current.stage, input.policy_sha256).fingerprint !== authority.fingerprint) throw new Error("SOP_BEST_AVAILABLE_POLICY_CHANGED_DURING_SELECTION");
    current.outputs = best.candidate.stage.outputs; current.review_receipts = best.candidate.stage.review_receipts;
    current.validation = best.validation; current.reviews = best.reviews; current.approved_requirement_ids = best.approvals;
    current.closure_sha256 = best.ranking.closure_sha256; current.parent_seals = context.parent_seals;
    current.human_exception = null; current.human_adjudication = null; current.acceptance_basis = "policy_best_available";
    current.selection = DramaSopQualifiedSelection.parse({ schema: "drama-sop-qualified-selection-v1", policy_sha256: input.policy_sha256, governance_state_sha256: authority.fingerprint,
      repair_count: authority.state.repair_count, max_repairs: 3, selected_snapshot_id: best.candidate.snapshot_id, source_revision: best.candidate.source_revision,
      source_attempt: best.candidate.stage.attempt, selected_source_closure_sha256: best.ranking.closure_sha256,
      source_outputs: best.candidate.stage.outputs, source_review_receipts: best.candidate.stage.review_receipts, rankings, ranking_sha256: snapshotHash(rankings), residual_findings: best.findings, selected_at: this.clock() });
    if(['A1','E1'].includes(current.stage)){
      // Adopt the independently qualified source first, without an accepted
      // seal. Its exact full media bundle can then receive the separate user
      // checkpoint; approving the previous/latest version cannot approve this.
      const adoptedContext=await this.context(cmd.run);await this.verifyQualifiedSelection(cmd.run,adoptedContext,current);
      current.status='awaiting_human';cmd.run.status='awaiting_human';current.seal_sha256=null;
      current.reason='已冻结三轮后最佳已有版本及原低分/残余问题；尚待此完整版本的独立A1/E1批准，不授通过';
    }else{await this.assess(cmd.run,true);if(this.current(cmd.run).status!=='accepted')throw Error(current.reason);}
    return this.commit(cmd.run, input, cmd.hash, "best_available_selected", { acceptance_basis: current.acceptance_basis, selection: current.selection }, () => {
      if (this.selectionPolicyState(cmd.run, current.stage, input.policy_sha256).fingerprint !== authority.fingerprint) throw new Error("SOP_BEST_AVAILABLE_POLICY_CHANGED_BEFORE_COMMIT");
    });
  }
  private async context(run: DramaSopRun,checkpointTarget?:'A1'|'E1'): Promise<StageContext> {
    const policyFingerprint = this.policyFingerprint(run);
    if (!this.policyReads.has(run)) this.policyReads.set(run, policyFingerprint);
    else if (this.policyReads.get(run) !== policyFingerprint) throw new Error("SOP_REWORK_POLICY_CHANGED_DURING_GATE");
    if (!await this.fixed(run)) throw new PlatformError("TASK_NOT_RUNNABLE", "真实当前基线授权未满足", "接入可信基线授权或更新计划。", 409);
    // Historical checkpoints depend on their own frozen ancestors, never on
    // later production stages. Ordinary execution still uses current_stage.
    const stage = checkpointTarget ? run.stages[DRAMA_SOP_STAGES.indexOf(checkpointTarget)]! : this.current(run), index = DRAMA_SOP_STAGES.indexOf(stage.stage), parents = run.stages.slice(0, index);
    const historicalReview = Boolean(checkpointTarget && stage.acceptance_basis !== 'technical_only');
    if (parents.some(parent => parent.status !== "accepted" || !parent.seal_sha256)) throw new PlatformError("TASK_NOT_RUNNABLE", "父阶段未全部正式通过", "依顺序完成前置门禁。", 409);
    const parentBindings=parents.flatMap(parent=>parent.outputs.map(output=>({stage:parent.stage,slot:output.slot,ref:output.artifact})));
    const parentArtifacts=await this.readBatch(run.project_id,parentBindings.map(o=>o.ref));
    const parentOutputs: StageContext["parent_outputs"] = parentBindings.map((o,i)=>({stage:o.stage,slot:o.slot,artifact:parentArtifacts[i]!}));
    for (let i = 0; i < parents.length; i++) {
      const parent = parents[i]!, preceding = parents.slice(0, i), parentSeals = preceding.map(p => p.seal_sha256!);
      const parentClosure = this.closure(run, parent, parentSeals);
      const expectedSeal = this.stageSeal(parent);
      if (parentClosure !== parent.closure_sha256 || expectedSeal !== parent.seal_sha256 || snapshotHash(parent.parent_seals) !== snapshotHash(parentSeals)) throw new Error("父阶段冻结seal或依赖闭包损坏");
      const revalidation=Object.freeze({closure_sha256:parentClosure,seal_sha256:parent.seal_sha256!});acceptedParentProofs.add(revalidation);
      const parentContext: StageContext = { project_id: run.project_id, run_id: run.run_id, stage: parent.stage, expected_revision: run.revision, plan: run.plan, rule: run.plan.stages[i]!, parent_seals: parentSeals,
        parent_stages: preceding, parent_outputs: parentOutputs.filter(output => preceding.some(p => p.stage === output.stage)),
        outputs: parentOutputs.filter(output => output.stage === parent.stage).map(({ slot, artifact }) => ({ slot, artifact })), closure_sha256: parentClosure,revalidation_of_accepted_parent:revalidation };
      const memoKey = snapshotHash({ project: run.project_id, run: run.run_id, revision: run.revision, stage: parent.stage, closure: parentClosure, seal: parent.seal_sha256 });
      const memo = this.parentValidations.get(memoKey), fresh = memo && Date.now() - memo.at < PARENT_VALIDATION_TTL_MS ? memo.validation : null;
      const validation = fresh ?? (this.deps.validator ? DramaSopValidation.parse(await this.deps.validator.validate(parentContext)) : null);
      if (!validation || validation.status !== "passed" || !validation.checks.length || validation.checks.some(check => check.passed !== true) || validation.source_fingerprint !== parentClosure) throw new Error(`父阶段代码核验已失效:${parent.stage}:${JSON.stringify({status:validation?.status??'missing',fingerprint_matches:validation?.source_fingerprint===parentClosure,failed_checks:validation?.checks.filter(check=>check.passed!==true).map(check=>({check_id:check.check_id,reason:check.reason}))??[]})}`);
      if (!fresh) {
        this.parentValidations.delete(memoKey);
        this.parentValidations.set(memoKey, { at: Date.now(), validation });
        while (this.parentValidations.size > PARENT_VALIDATION_MAX) this.parentValidations.delete(this.parentValidations.keys().next().value!);
      }
      for (const ref of parent.review_receipts) await this.read(run.project_id, ref);
      if (parentContext.rule.required_approval_ids.length || historicalReview && parent.acceptance_basis !== 'technical_only') {
        const resolved = this.deps.reviews ? await this.deps.reviews.resolve(parentContext, parent.review_receipts) : { reviews: [], approved_requirement_ids: [] as string[] };
        if (historicalReview && parent.acceptance_basis !== 'technical_only' && snapshotHash(resolved.reviews) !== snapshotHash(parent.reviews) || parentContext.rule.required_approval_ids.some(id => !resolved.approved_requirement_ids.includes(id))) throw new Error("父阶段评审/独立批准权限已失效");
      }
      if (parent.acceptance_basis === "policy_best_available") await this.verifyQualifiedSelection(run, parentContext, parent);
      if (parent.acceptance_basis === "policy_frozen_derivation") await this.verifyFrozenDerivation(run, parentContext, parent);
      if(['A1','E1'].includes(parent.stage)&&parent.stage!==checkpointTarget)await this.requireCheckpoint(parentContext);
    }
    const outputArtifacts=await this.readBatch(run.project_id,stage.outputs.map(o=>o.artifact));
    const outputs: StageContext["outputs"] = stage.outputs.map((o,i)=>({slot:o.slot,artifact:outputArtifacts[i]!}));
    const seals = parents.map(parent => parent.seal_sha256!);
    const closure = this.closure(run, stage, seals);
    const acceptance=this.deps.reworkGovernance?.getAcceptanceStandard?.(run.project_id,run.run_id);
    return { project_id: run.project_id, run_id: run.run_id, stage: stage.stage, expected_revision: run.revision, plan: run.plan, rule: run.plan.stages[index]!, parent_seals: seals,
      parent_stages: parents, parent_outputs: parentOutputs, outputs, closure_sha256: closure,...(acceptance?.stages.includes(stage.stage as 'V1'|'C1'|'E1')?{acceptance_standard:acceptance}:{}) };
  }
  private closure(run: DramaSopRun, stage: DramaSopStageRecord, parentSeals: string[]): string {
    return snapshotHash({ plan: run.plan_ref, baseline: run.baseline_ref, baseline_id: run.plan.baseline_id, baseline_sha256: run.plan.baseline_sha256,
      stage: stage.stage, parent_seals: parentSeals, outputs: stage.outputs });
  }
  async authorizeExecution(projectId: string, runId: string, expectedRevision: number, stageId: DramaSopStage): Promise<{ run: DramaSopRun; parent_seals: string[]; authorization_sha256: string }> {
    const run = this.get(projectId, runId); this.live(run); const stage = this.current(run);
    if (run.revision !== expectedRevision || run.current_stage !== stageId || run.status !== "awaiting_outputs" || stage.status !== "awaiting_outputs" || !stage.started || stage.outputs.length) {
      throw new PlatformError("TASK_NOT_RUNNABLE", "SOP阶段未获当前执行授权", "先start当前stage，并保持确切revision/attempt。", 409);
    }
    const context = await this.context(run);
    const fresh = this.requireFresh(run, expectedRevision);
    if (fresh.status !== "awaiting_outputs" || this.current(fresh).status !== "awaiting_outputs" || this.current(fresh).outputs.length) throw new PlatformError("GRAPH_CONFLICT", "异步核验期间执行授权已撤回", "读取当前阶段，不提交旧授权。", 409);
    const policy = this.deps.reworkGovernance?.getEffectivePolicy(projectId, runId, stageId);
    return { run, parent_seals: context.parent_seals, authorization_sha256: snapshotHash({ projectId, runId, expectedRevision, stageId, attempt: stage.attempt, closure: context.closure_sha256, ...(policy ? { repair_policy_sha256: policy.policy_sha256 } : {}) }) };
  }
  private requireFresh(run: DramaSopRun, expectedRevision: number): DramaSopRun {
    const fresh = this.get(run.project_id, run.run_id), previous = this.current(run), current = this.current(fresh);
    if (fresh.revision !== expectedRevision || fresh.current_stage !== run.current_stage || ["canceled", "completed"].includes(fresh.status) || current.started !== previous.started || current.attempt !== previous.attempt ||
      snapshotHash(fresh.stages.slice(0, DRAMA_SOP_STAGES.indexOf(fresh.current_stage)).map(stage => stage.seal_sha256)) !== snapshotHash(run.stages.slice(0, DRAMA_SOP_STAGES.indexOf(run.current_stage)).map(stage => stage.seal_sha256)) ||
      snapshotHash(current.outputs) !== snapshotHash(previous.outputs)) {
      throw new PlatformError("GRAPH_CONFLICT", "异步核验期间SOP阶段/授权已改变", "取消或重做优先，不能提交旧阶段任务。", 409);
    }
    if (this.policyReads.has(run) && this.policyReads.get(run) !== this.policyFingerprint(fresh)) throw new Error("SOP_REWORK_POLICY_CHANGED_DURING_GATE");
    return fresh;
  }
  private policyFingerprint(run: DramaSopRun): string {
    const policy = this.deps.reworkGovernance?.getEffectivePolicy(run.project_id, run.run_id, run.current_stage);
    const acceptance=this.deps.reworkGovernance?.getAcceptanceStandard?.(run.project_id,run.run_id);
    return snapshotHash({rework:policy?.policy_sha256??null,checkpoint:this.deps.checkpoints?.fingerprint(run.project_id,run.run_id)??null,acceptance:acceptance?.standard_sha256??null});
  }
  async authorizeModelReview(context: StageContext): Promise<void> {
    const run = this.get(context.project_id, context.run_id); this.live(run); const stage = this.current(run);
    if (!Number.isInteger(context.expected_revision) || run.revision !== context.expected_revision || run.current_stage !== context.stage || !stage.started || !stage.outputs.length) {
      throw new PlatformError("GRAPH_CONFLICT", "模型Review原阶段授权已变化或未入场", "不发送旧上下文的模型请求。", 409);
    }
    const actual = await this.context(run);
    if (actual.closure_sha256 !== context.closure_sha256 || snapshotHash(actual.parent_seals) !== snapshotHash(context.parent_seals) || snapshotHash(actual.acceptance_standard ?? null) !== snapshotHash(context.acceptance_standard ?? null)) throw new PlatformError("GRAPH_CONFLICT", "模型Review冻结闭包或验收标准已改变", "重新核验当前确切产物及冻结标准。", 409);
    const validation = this.deps.validator ? DramaSopValidation.parse(await this.deps.validator.validate(actual)) : null;
    if (!validation || validation.status !== "passed" || !validation.checks.length || validation.checks.some(check => check.passed !== true) || validation.source_fingerprint !== actual.closure_sha256) throw new PlatformError("TASK_NOT_RUNNABLE", "模型Review前代码未通过", "先修复确定性问题，不付费送审。", 409);
    if (context.review_phase === "cross") {
      const resolved = this.deps.reviews ? await this.deps.reviews.resolve(actual, stage.review_receipts) : { reviews: [] };
      if (!resolved.reviews.some(review => review.role === "primary" && review.source_verified && review.closure_sha256 === actual.closure_sha256)) throw new PlatformError("TASK_NOT_RUNNABLE", "交叉模型请求缺少可信初审", "先完成primary实际回执。", 409);
    }
    this.requireFresh(run, context.expected_revision!);
  }
  async start(projectId: string, runId: string, input: DramaSopActionRequest): Promise<DramaSopRun> {
    input = DramaSopActionRequest.parse(input); const cmd = this.command(projectId, runId, "start", input); if (cmd.replay) return cmd.replay;
    this.live(cmd.run); const stage = this.current(cmd.run);
    if (stage.started) throw new PlatformError("TASK_NOT_RUNNABLE", "当前阶段已经启动", "读取原阶段；不要重复发起生产。", 409);
    // A retry keeps the reason it was rolled back for (applyInvalidation wrote it, then the retry's start would overwrite it): the authoring stages read it back as targeted
    // feedback (stage-producer.ts extractPreviousStageFeedback). A first start, or a stage whose record carries no such reason, still gets the neutral note.
    const previous = stage.reason, retry = Boolean(previous && previous !== "阶段已进入，等待现有ACP执行器的真实输出" && previous !== "全部必需检查、角色及批准齐全");
    try { const context = await this.context(cmd.run); stage.parent_seals = context.parent_seals; stage.started = true; stage.attempt++; stage.status = "awaiting_outputs"; stage.reason = retry ? previous : "阶段已进入，等待现有ACP执行器的真实输出"; cmd.run.status = "awaiting_outputs"; }
    catch (error) { stage.status = "blocked"; stage.reason = String((error as Error).message); cmd.run.status = "blocked"; }
    return this.commit(cmd.run, input, cmd.hash, stage.started ? "stage_started" : "stage_start_blocked");
  }
  private async assess(run: DramaSopRun, explicitReview = false): Promise<void> {
    const stage = this.current(run), sealed = stage.status === 'accepted' && stage.seal_sha256 && stage.acceptance_basis !== 'technical_only' ? structuredClone(stage) : null;
    stage.seal_sha256 = null; stage.validation = null; stage.closure_sha256 = null; stage.approved_requirement_ids = [];
    try {
      const context = await this.context(run); stage.parent_seals = context.parent_seals; stage.closure_sha256 = context.closure_sha256;
      if (!stage.started) throw new Error("当前阶段尚未start");
      if (new Set(stage.outputs.map(output => output.slot)).size !== stage.outputs.length || context.rule.required_output_slots.some(slot => !stage.outputs.some(output => output.slot === slot))) throw new Error("当前阶段必需输出未齐全");
      const validation = this.deps.validator ? await this.deps.validator.validate(context) : { status: "cannot_judge", checks: [], source_fingerprint: context.closure_sha256 };
      stage.validation = DramaSopValidation.parse(validation);
      if (stage.validation.status !== "passed" || !stage.validation.checks.length || stage.validation.checks.some(check => check.passed !== true) || stage.validation.source_fingerprint !== context.closure_sha256) throw new Error("代码校验失败、无法判断、异闭包或未覆盖");
      for (const ref of stage.review_receipts) await this.read(run.project_id, ref);
      if (!explicitReview) {
        if (stage.human_adjudication?.closure_sha256 === context.closure_sha256 && stage.human_adjudication.verdict === 'rework') {
          stage.status = run.status = 'awaiting_human'; stage.reason = '真实用户最终裁决要求重做；不由技术接受覆盖'; return;
        }
        if (sealed && sealed.closure_sha256 === context.closure_sha256 && sealed.seal_sha256 === this.stageSeal(sealed)) {
          if (['A1','E1'].includes(stage.stage)) await this.requireCheckpoint(context);
          Object.assign(stage, sealed); run.status = 'ready'; return;
        }
        // Existing acceptance records are history: a qualified selection or frozen derivation keeps its original verification,
        // and an A1/E1 version a real human already approved keeps the exact bundle that approval covers.
        const checkpoint = ['A1','E1'].includes(stage.stage);
        const legacyBasis = stage.acceptance_basis === 'policy_best_available' || stage.acceptance_basis === 'policy_frozen_derivation';
        const approvedLegacy = checkpoint && !legacyBasis && stage.acceptance_basis !== 'technical_only' && await this.checkpointApproved(context, stage);
        if (legacyBasis) {
          if (checkpoint) await this.requireCheckpoint(context, stage);
          if (stage.acceptance_basis === 'policy_best_available') await this.verifyQualifiedSelection(run, context, stage); else await this.verifyFrozenDerivation(run, context, stage);
        } else if (!approvedLegacy) stage.acceptance_basis = 'technical_only';
        if (context.rule.required_approval_ids.length) {
          const resolved = this.deps.reviews ? await this.deps.reviews.resolve(context, stage.review_receipts) : { approved_requirement_ids: [] as string[] };
          stage.approved_requirement_ids = [...new Set(resolved.approved_requirement_ids)];
          if (context.rule.required_approval_ids.some(id => !stage.approved_requirement_ids.includes(id))) {
            stage.status = run.status = 'awaiting_human'; stage.reason = '独立批准要求未满足；模型审核不要求'; return;
          }
        }
        if (checkpoint && !legacyBasis) await this.requireCheckpoint(context, stage);
        stage.status = 'accepted'; run.status = 'ready'; stage.reason = legacyBasis || approvedLegacy
          ? '程序、来源与原音检查通过；保留原验收依据与真人已批准的确切版本；模型审核不要求，原审核记录不作为审核通过'
          : stage.review_receipts.length
          ? '程序、来源与原音检查通过；模型审核不要求，原审核记录保留，不作为审核通过'
          : '程序、来源与原音检查通过；模型审核不要求，未执行模型审核';
        stage.seal_sha256 = this.stageSeal(stage); return;
      }
      if (stage.acceptance_basis === 'technical_only' && context.rule.required_reviewer_roles.length) delete stage.acceptance_basis;
      const resolved = this.deps.reviews ? await this.deps.reviews.resolve(context, stage.review_receipts) : { reviews: [], approved_requirement_ids: [] };
      stage.reviews = resolved.reviews.map(review => DramaSopResolvedReview.parse(review)); stage.approved_requirement_ids = [...new Set(resolved.approved_requirement_ids)];
      if (new Set(stage.reviews.map(review => review.receipt.material_id)).size !== stage.reviews.length || stage.reviews.some(review => !review.source_verified || review.closure_sha256 !== context.closure_sha256 || !stage.review_receipts.some(ref => snapshotHash(ref) === snapshotHash(review.receipt)))) throw new Error("评审真实来源、角色或闭包失配");
      if (context.rule.required_reviewer_roles.some(role => !stage.reviews.some(review => review.role === role))) { stage.status = "blocked"; run.status = "blocked"; stage.reason = "必需独立评审角色未齐全"; return; }
      if(context.stage==='A1'){
        const expectedScope=evaluationHash(buildA1AssetAuditRequirements(context));
        if(['primary','cross'].some(role=>!stage.reviews.some(review=>review.role===role&&review.audit_protocol==='a1-image-audit-v2'&&review.audit_complete===true&&review.audit_scope_sha256===expectedScope))){
          stage.status='blocked';run.status='blocked';stage.reason='A1逐资产必检证据不完整：初审和交叉审查均须覆盖当前每张图片的身份、性别与类型必检项';return;
        }
        const audioScope=buildA1AudioAuditRequirements(context);
        if(audioScope.length&&['primary:audio','cross:audio'].some(role=>!stage.reviews.some(review=>review.role===role&&review.audit_protocol==='a1-audio-native-v4'&&review.audit_complete===true&&review.audit_scope_sha256===evaluationHash(audioScope)))){
          stage.status='blocked';run.status='blocked';stage.reason='A1完整原音必检证据不完整：程序校验及两份独立真实听音回执均须覆盖当前全部音色';return;
        }
      }
      if (stage.acceptance_basis === "policy_best_available") {
        if(['A1','E1'].includes(stage.stage))await this.requireCheckpoint(context);
        await this.verifyQualifiedSelection(run, context, stage);
        stage.status = "accepted"; run.status = "ready";
        stage.reason = "已达三次内容返修上限，依据真实双审选用合格来源中的最佳已有版本；残留语义问题保留，未宣称严格通过";
        stage.seal_sha256 = this.stageSeal(stage);
        return;
      }
      if (stage.acceptance_basis === "policy_frozen_derivation") {
        await this.verifyFrozenDerivation(run, context, stage);
        stage.status = "accepted"; run.status = "ready";
        stage.reason = "F1为达到三次上限后冻结S1的全像素owned导出；保留原真实双审与残留问题，不宣称修复或严格通过，未增加内容返修次数";
        stage.seal_sha256 = this.stageSeal(stage); return;
      }
      if (stage.reviews.some(review => review.decision === "rework" && !review.soft_semantic_only)) {
        stage.status = "blocked"; run.status = "blocked"; stage.reason = "真实评审发现硬性身份/内容失败，必须返修；音频未知或人工裁决不能覆盖已知硬失败"; return;
      }
      const adjudication = stage.human_adjudication;
      const refSet = (refs: DramaSopArtifactRef[]) => snapshotHash(refs.map(ref => snapshotHash(ref)).sort());
      const adjudicatedPass = context.rule.allow_user_arbitration && adjudication?.closure_sha256 === context.closure_sha256 && adjudication.verdict === "pass" &&
        refSet(adjudication.observed_outputs) === refSet(stage.outputs.map(output => output.artifact)) && refSet(adjudication.reviewed_receipts) === refSet(stage.review_receipts);
      if (stage.reviews.some(review => review.decision === "cannot_judge") && !adjudicatedPass) {
        stage.status = "awaiting_human"; run.status = "awaiting_human"; stage.reason = "真实语义审核无法判断，等待用户对确切产物最终裁决"; return;
      }
      if (context.rule.required_approval_ids.some(id => !stage.approved_requirement_ids.includes(id))) { stage.status = "awaiting_human"; run.status = "awaiting_human"; stage.reason = "独立批准要求未满足"; return; }
      const rejected = stage.reviews.filter(review => review.decision !== "pass");
      const exception = stage.human_exception;
      if (adjudication?.closure_sha256 === context.closure_sha256 && adjudication.verdict === "rework") { stage.status = "awaiting_human"; run.status = "awaiting_human"; stage.reason = "真实用户最终裁决要求重做"; return; }
      if (rejected.length && !adjudicatedPass && !(exception?.closure_sha256 === context.closure_sha256 && context.rule.allow_soft_semantic_exception && rejected.every(review => review.soft_semantic_only))) {
        stage.status = "awaiting_human"; run.status = "awaiting_human"; stage.reason = "语义复审要求返工，等待可信用户裁决"; return;
      }
      if(['A1','E1'].includes(stage.stage))await this.requireCheckpoint(context);
      stage.status = "accepted"; run.status = "ready"; stage.reason = adjudicatedPass && rejected.length ? "真实用户对确切观察闭包完成最终语义裁决" : exception && rejected.length ? "可信用户已批准该闭包的软语义例外" : "全部必需检查、角色及批准齐全";
      stage.seal_sha256 = this.stageSeal(stage);
    } catch (error) { stage.status = String((error as Error).message).startsWith('SOP_CHECKPOINT_REQUIRED:')?'awaiting_human':"blocked"; run.status = stage.status; stage.reason = String((error as Error).message); }
  }
  async validate(projectId: string, runId: string, input: DramaSopValidateRequest): Promise<DramaSopRun> {
    input = DramaSopValidateRequest.parse(input); const cmd = this.command(projectId, runId, "validate", input); if (cmd.replay) return cmd.replay;
    this.live(cmd.run); const stage = this.current(cmd.run);
    if (!stage.started) throw new PlatformError("TASK_NOT_RUNNABLE", "阶段尚未启动", "先执行start。", 409);
    if (stage.stage === "B0" && !input.outputs.some(output => output.slot === "baseline" && snapshotHash(output.artifact) === snapshotHash(cmd.run.baseline_ref))) {
      throw new PlatformError("GRAPH_CONFLICT", "B0输出不是锁定计划的确切基线版本", "绑定计划中真实baseline CAS版本。", 409);
    }
    if (stage.outputs.length && snapshotHash(stage.outputs) !== snapshotHash(input.outputs)) throw new PlatformError("GRAPH_CONFLICT", "阶段输出已冻结，需要revise创建新attempt", "不得原地替换已评审输出。", 409);
    stage.outputs = input.outputs; await this.assess(cmd.run);
    return this.commit(cmd.run, input, cmd.hash, "stage_validated");
  }
  async review(projectId: string, runId: string, input: DramaSopActionRequest): Promise<DramaSopRun> { return this.runReview(projectId, runId, input, "primary"); }
  /** `pending`: the in-memory stage record about to be committed; without it the persisted record is checked. */
  private async requireCheckpoint(context:StageContext,pending?:DramaSopStageRecord){
    const b0 = context.parent_outputs.find(o => o.stage === 'B0' && o.slot === 'baseline')?.artifact;
    if (b0) {
      try {
        const parsed = JSON.parse(b0.bytes.toString('utf8')) as { acceptance_policy?: { require_human_review?: boolean } };
        if (parsed.acceptance_policy?.require_human_review === false) return;
      } catch { /* fall through to normal checkpoint */ }
    }
    if(!this.deps.checkpoints)throw Error('SOP_CHECKPOINT_AUTHORITY_MISSING');
    await this.deps.checkpoints.require(context,pending);
  }
  private async checkpointApproved(context:StageContext,pending:DramaSopStageRecord){try{await this.requireCheckpoint(context,pending);return true;}catch{return false;}}
  resolveCheckpointHuman(context:StageContext,principal:unknown){const identity=principal&&typeof principal==='object'?this.humans.get(principal as TrustedDramaSopHuman):undefined;return identity&&identity.kind==='human'&&identity.project_id===context.project_id&&identity.run_id===context.run_id&&identity.revision===context.expected_revision&&!authorizationExpired(identity.expires_at,Date.parse(this.clock()))?identity:null;}
  private async checkpointContext(projectId:string,runId:string,target:'A1'|'E1',readonly=false){
    const run=this.get(projectId,runId);if(readonly)this.readOnlyChecks.add(run);else this.live(run);const base=await this.context(run,target),index=DRAMA_SOP_STAGES.indexOf(target),s=run.stages[index]!;
    if(index>DRAMA_SOP_STAGES.indexOf(run.current_stage)||!s.outputs.length)throw Error('SOP_CHECKPOINT_TARGET_NOT_PRODUCED');
    const refs=await this.readBatch(projectId,s.outputs.map(o=>o.artifact)),parents=run.stages.slice(0,index),seals=parents.map(p=>p.seal_sha256!);
    const context:StageContext={...base,stage:target,rule:run.plan.stages[index]!,parent_stages:parents,parent_seals:seals,parent_outputs:base.parent_outputs.filter(o=>parents.some(p=>p.stage===o.stage)),outputs:s.outputs.map((o,i)=>({slot:o.slot,artifact:refs[i]!})),closure_sha256:this.closure(run,s,seals)};
    if(s.status==='accepted'){if(s.seal_sha256!==this.stageSeal(s)||s.closure_sha256!==context.closure_sha256||snapshotHash(s.parent_seals)!==snapshotHash(seals))throw Error('SOP_CHECKPOINT_ACCEPTED_SOURCE_SEAL_INVALID');const proof=Object.freeze({closure_sha256:context.closure_sha256,seal_sha256:s.seal_sha256!});acceptedParentProofs.add(proof);context.revalidation_of_accepted_parent=proof;}
    if(!this.deps.validator)throw Error('SOP_CHECKPOINT_VALIDATOR_MISSING');const validation=await this.deps.validator.validate(context);
    if(validation.status!=='passed'||validation.checks.some(c=>c.passed!==true)||snapshotHash(validation)!==snapshotHash(s.validation))throw Error('SOP_CHECKPOINT_ACTUAL_CODE_CHANGED_OR_FAILED');
    for(const ref of s.review_receipts)await this.read(projectId,ref);
    if(s.acceptance_basis!=='technical_only'){
      if(!this.deps.reviews)throw Error('SOP_CHECKPOINT_REVIEW_AUTHORITY_MISSING');const resolved=await this.deps.reviews.resolve(context,s.review_receipts);
      if(snapshotHash(resolved.reviews)!==snapshotHash(s.reviews)||s.reviews.some(r=>!r.source_verified)||!['primary','cross'].every(role=>s.reviews.some(r=>r.role===role)))throw Error('SOP_CHECKPOINT_ORIGINAL_REVIEW_SOURCE_INVALID');
      if(context.rule.required_approval_ids.some(id=>!resolved.approved_requirement_ids.includes(id)))throw Error('SOP_CHECKPOINT_ORIGINAL_APPROVAL_INVALID');
      if(s.acceptance_basis==='policy_best_available')await this.verifyQualifiedSelection(run,context,s);
      if(s.acceptance_basis==='policy_frozen_derivation')await this.verifyFrozenDerivation(run,context,s);
    }else if(context.rule.required_approval_ids.length){
      const resolved=this.deps.reviews?await this.deps.reviews.resolve(context,s.review_receipts):{approved_requirement_ids:[] as string[]};
      if(context.rule.required_approval_ids.some(id=>!resolved.approved_requirement_ids.includes(id)))throw Error('SOP_CHECKPOINT_ORIGINAL_APPROVAL_INVALID');
    }
    if(readonly){if(snapshotHash(this.get(projectId,runId))!==snapshotHash(run))throw Error('SOP_CHECKPOINT_READ_SNAPSHOT_CHANGED');}else this.requireFresh(run,run.revision);return context;
  }
  async checkpointState(projectId:string,runId:string,stage:'A1'|'E1'){if(!this.deps.checkpoints)throw Error('SOP_CHECKPOINT_AUTHORITY_MISSING');return this.deps.checkpoints.state(await this.checkpointContext(projectId,runId,stage,true));}
  async observeCheckpoint(projectId:string,runId:string,stage:'A1'|'E1'):Promise<Pick<SopCheckpointState,'status'|'reason'>>{
    if(!this.deps.checkpoints)throw Error('SOP_CHECKPOINT_AUTHORITY_MISSING');
    // The planner only needs a decision. Revalidate real media when there is a record to check.
    if(!this.deps.checkpoints.hasCheckpointRecord(projectId,runId,stage))return{status:'blocked',reason:'等待这一版的验收决定'};
    return this.checkpointState(projectId,runId,stage);
  }
  async qualityReport(projectId:string,runId:string,requested?:DramaSopStage){
    const run=this.get(projectId,runId),target=requested??run.current_stage,index=DRAMA_SOP_STAGES.indexOf(target),s=run.stages[index];
    this.readOnlyChecks.add(run);
    if(index<0||index>DRAMA_SOP_STAGES.indexOf(run.current_stage)||!s?.outputs.length)throw new PlatformError('TASK_NOT_RUNNABLE','阶段尚无实际产物评分','评分未知，不生成模型或伪造通过。',409);
    const base=await this.context(run,target==='A1'||target==='E1'?target:undefined),parents=run.stages.slice(0,index),seals=parents.map(p=>p.seal_sha256!),refs=await this.readBatch(projectId,s.outputs.map(o=>o.artifact)),closure=this.closure(run,s,seals);
    const context:StageContext={...base,stage:target,rule:run.plan.stages[index]!,parent_stages:parents,parent_seals:seals,parent_outputs:base.parent_outputs.filter(o=>parents.some(p=>p.stage===o.stage)),outputs:s.outputs.map((o,i)=>({slot:o.slot,artifact:refs[i]!})),closure_sha256:closure};
    if(s.status==='accepted'){if(s.seal_sha256!==this.stageSeal(s)||s.closure_sha256!==closure)throw Error('SOP_QUALITY_ACCEPTED_SOURCE_SEAL_INVALID');const proof=Object.freeze({closure_sha256:closure,seal_sha256:s.seal_sha256!});acceptedParentProofs.add(proof);context.revalidation_of_accepted_parent=proof;}
    const validator=this.deps.validator;if(!validator)throw Error('SOP_QUALITY_VALIDATOR_MISSING');const validation=await validator.validate(context);
    if((target==='A1'||target==='E1')&&s.status==='accepted'){
      if(validation.status!=='passed'||!validation.checks.length||validation.checks.some(c=>c.passed!==true)||validation.source_fingerprint!==closure)throw Error('SOP_QUALITY_ACCEPTED_CODE_INVALID');
      for(const ref of s.review_receipts)await this.read(projectId,ref);
      if(s.acceptance_basis!=='technical_only'){
        if(!this.deps.reviews)throw Error('SOP_QUALITY_REVIEW_AUTHORITY_MISSING');
        const resolved=await this.deps.reviews.resolve(context,s.review_receipts);
        if(snapshotHash(resolved.reviews)!==snapshotHash(s.reviews)||context.rule.required_approval_ids.some(id=>!resolved.approved_requirement_ids.includes(id)))throw Error('SOP_QUALITY_ORIGINAL_REVIEW_AUTHORITY_INVALID');
        if(s.acceptance_basis==='policy_best_available')await this.verifyQualifiedSelection(run,context,s);
        if(s.acceptance_basis==='policy_frozen_derivation')await this.verifyFrozenDerivation(run,context,s);
      }
    }
    if(snapshotHash(this.get(projectId,runId))!==snapshotHash(run))throw Error('SOP_QUALITY_READ_SNAPSHOT_CHANGED');const record={...s,validation};
    const rubric=checkpointRubricEvidence(context,record,this.deps.artifactReader?.readMany?{read:(p,ref)=>{const values=this.deps.artifactReader!.readMany!(p,[ref]);if(values.length!==1)throw Error('SOP_QUALITY_READER_SCOPE');return this.checkRead(p,ref,values[0]!);}}:undefined);
    return this.deps.checkpoints?this.deps.checkpoints.qualityScores(context,rubric):rubric;
  }
  setCheckpointPolicy(projectId:string,runId:string,input:SopCheckpointPolicySetRequest,actor:{operator_id:string;authorization_id:string;expires_at?:string|null}){if(!this.deps.checkpoints)throw Error('SOP_CHECKPOINT_AUTHORITY_MISSING');return this.deps.checkpoints.setPolicy(projectId,runId,input,actor);}
  async approveCheckpoint(projectId:string,runId:string,raw:SopCheckpointApprovalRequest,principal:TrustedDramaSopHuman){
    const input=SopCheckpointApprovalRequest.parse(raw),identity=this.humans.get(principal);
    if(!identity||identity.project_id!==projectId||identity.run_id!==runId||identity.revision!==input.expected_revision||authorizationExpired(identity.expires_at,Date.parse(this.clock()))||!this.deps.checkpoints)throw Error('SOP_CHECKPOINT_REAL_HUMAN_REQUIRED');
    const context=await this.checkpointContext(projectId,runId,input.stage);return this.deps.checkpoints.approve(context,input,principal);
  }
  async approveCheckpointCollaborative(projectId:string,runId:string,stage:'A1'|'E1',opts:{expected_revision:number;idempotency_key:string;observation_notes?:string;authorized_by?:string}){
    if(!this.deps.checkpoints)throw Error('SOP_CHECKPOINT_AUTHORITY_MISSING');
    const context=await this.checkpointContext(projectId,runId,stage);
    const state=this.deps.checkpoints.state(context);
    if(state.status==='approved')return state;
    return this.deps.checkpoints.approveCollaborative(context,{expected_revision:opts.expected_revision,idempotency_key:opts.idempotency_key,stage,bundle_sha256:state.bundle_sha256,observation_notes:opts.observation_notes,authorized_by:opts.authorized_by});
  }
  async reconcileCheckpointPreExecution(projectId:string,runId:string,raw:SopCheckpointReconcileRequest,operator:{operator_id:string;authorization_id:string;expires_at?:string|null}){
    const input=SopCheckpointReconcileRequest.parse(raw);if(!this.deps.checkpoints||!this.deps.reviews?.proveCheckpointPreExecution)throw Error('SOP_CHECKPOINT_RECONCILIATION_AUTHORITY_MISSING');
    const context=await this.checkpointContext(projectId,runId,input.stage),proof=await this.deps.reviews.proveCheckpointPreExecution(context,input);return this.deps.checkpoints.reconcilePreExecution(context,input,operator,proof);
  }
  async reconcileCheckpointNativeError(projectId:string,runId:string,raw:SopCheckpointNativeErrorReconcileRequest,operator:{operator_id:string;authorization_id:string;expires_at?:string|null}){
    const input=SopCheckpointNativeErrorReconcileRequest.parse(raw);if(!this.deps.checkpoints||!this.deps.reviews?.proveCheckpointNativeError)throw Error('SOP_CHECKPOINT_NATIVE_ERROR_AUTHORITY_MISSING');const context=await this.checkpointContext(projectId,runId,input.stage),proof=await this.deps.reviews.proveCheckpointNativeError(context,input);return this.deps.checkpoints.reconcilePreExecution(context,input,operator,proof);
  }
  async adoptVerifiedCheckpointReport(projectId:string,runId:string,raw:SopCheckpointAdoptVerifiedReportRequest,operator:{operator_id:string;authorization_id:string;expires_at?:string|null}){
    const input=SopCheckpointAdoptVerifiedReportRequest.parse(raw);if(!this.deps.checkpoints||!this.deps.reviews?.verifyCheckpointReportComplete)throw Error('SOP_CHECKPOINT_ADOPTION_AUTHORITY_MISSING');
    const run=this.get(projectId,runId),context=await this.checkpointContext(projectId,runId,'E1');
    if(context.expected_revision!==input.expected_revision||context.closure_sha256!==input.closure_sha256||authorizationExpired(operator.expires_at,Date.parse(this.clock())))throw Error('SOP_CHECKPOINT_ADOPTION_SCOPE');
    const approval=await this.read(projectId,input.approval_receipt),document=JSON.parse(approval.bytes.toString('utf8')),report=document.report?.delegate_report as CheckpointDemoReport|undefined;
    if(!report||snapshotHash(report.receipt)!==snapshotHash(input.delegate_report)||report.session_id!==input.session_id||!await this.deps.reviews.verifyCheckpointReportComplete(context,report,input.bundle_sha256))throw Error('SOP_CHECKPOINT_ADOPTION_COMPLETE_OBSERVATION_REQUIRED');
    this.requireFresh(run,input.expected_revision);return this.deps.checkpoints.adoptVerifiedReport(context,input,operator,report);
  }
  async demoReviewCheckpoint(projectId:string,runId:string,raw:SopCheckpointActionRequest){
    const input=SopCheckpointActionRequest.parse(raw);if(!this.deps.checkpoints||!this.deps.reviews?.checkpointReview||!this.deps.checkpointModelAdmission)throw Error('SOP_CHECKPOINT_DEMO_EXECUTOR_MISSING');
    const context=await this.checkpointContext(projectId,runId,input.stage),expected=snapshotHash(this.deps.checkpoints.bundle(context));
    if(!this.deps.reviews.preflightCheckpoint)throw Error('SOP_CHECKPOINT_PREFLIGHT_MISSING');const preflight=await this.deps.reviews.preflightCheckpoint(context,this.deps.checkpoints.bundle(context));
    const preflightFresh=await this.checkpointContext(projectId,runId,input.stage);if(preflightFresh.expected_revision!==input.expected_revision||snapshotHash(this.deps.checkpoints.bundle(preflightFresh))!==expected)throw Error('SOP_CHECKPOINT_PREFLIGHT_CONTEXT_CHANGED');
    await this.deps.checkpointModelAdmission(projectId);
    const recovery=this.deps.checkpoints.recoveryRequest(context,input),recoveryProof=recovery?('process_receipt_sha256' in recovery?await this.deps.reviews.proveCheckpointNativeError?.(context,recovery):await this.deps.reviews.proveCheckpointPreExecution?.(context,recovery)):undefined;
    return this.deps.checkpoints.demo(context,input,(bundle,fresh)=>this.deps.reviews!.checkpointReview!(context,bundle,async()=>{fresh();const current=await this.checkpointContext(projectId,runId,input.stage);if(current.expected_revision!==input.expected_revision||snapshotHash(this.deps.checkpoints!.bundle(current))!==expected)throw Error('SOP_CHECKPOINT_CHANGED_BEFORE_MODEL');await this.deps.checkpointModelAdmission!(projectId);fresh();}),preflight,recoveryProof);
  }
  async reconcileReviewResult(projectId:string,runId:string,raw:SopReviewResultReconcileRequest,operator?:{operator_id:string;authorization_id:string;expires_at?:string|null}):Promise<SopReviewResultReconcileResult>{
    const input=SopReviewResultReconcileRequest.parse(raw),run=this.get(projectId,runId);this.live(run);
    if(run.revision!==input.expected_revision||!this.deps.reviews?.reconcileResult)throw Error('SOP_REVIEW_RECONCILIATION_REVISION_OR_AUTHORITY');
    const context=await this.context(run);this.requireFresh(run,input.expected_revision);
    if('mode' in input){
      if(context.stage!=='E1'||!operator||!this.deps.validator)throw Error('SOP_REVIEW_DURATION_SCOPE_OR_OPERATOR');
      const validation=DramaSopValidation.parse(await this.deps.validator.validate(context));
      if(validation.status!=='passed'||validation.checks.some(c=>c.passed!==true)||validation.source_fingerprint!==context.closure_sha256||snapshotHash(validation)!==snapshotHash(this.current(run).validation))throw Error('SOP_REVIEW_DURATION_CURRENT_CODE_NOT_PASSED');
      this.requireFresh(run,input.expected_revision);
    }
    return this.deps.reviews.reconcileResult(context,input,operator);
  }
  async abandonUnknownReview(projectId:string,runId:string,raw:SopReviewAbandonUnknownRequest,operator:{operator_id:string;authorization_id:string;expires_at?:string|null}){
    const input=SopReviewAbandonUnknownRequest.parse(raw),run=this.get(projectId,runId);this.live(run);if(run.current_stage!=='V1'||run.revision!==input.expected_revision||!this.deps.reviews?.abandonUnknown)throw Error('SOP_REVIEW_ABANDON_SCOPE');await this.assess(run);const context=await this.context(run);this.requireFresh(run,input.expected_revision);return this.deps.reviews.abandonUnknown(context,input,operator);
  }
  async resumeAbandonedReview(projectId:string,runId:string,raw:SopReviewResumeAbandonedRequest,operator:{operator_id:string;authorization_id:string;expires_at?:string|null}){
    const input=SopReviewResumeAbandonedRequest.parse(raw);if(!operator.operator_id||!operator.authorization_id||authorizationExpired(operator.expires_at,Date.parse(this.clock()))||!this.deps.reviews?.resumeAbandoned||this.get(projectId,runId).current_stage!=='V1')throw Error('SOP_REVIEW_ABANDON_OPERATOR_OR_STAGE');return this.runReview(projectId,runId,input,'cross',input);
  }
  async crossReview(projectId: string, runId: string, input: DramaSopReviewRequest): Promise<DramaSopRun> { return this.runReview(projectId, runId, DramaSopReviewRequest.parse(input), "cross"); }
  private async runReview(projectId: string, runId: string, input: DramaSopActionRequest, phase: "primary" | "cross",resume?:SopReviewResumeAbandonedRequest): Promise<DramaSopRun> {
    input = resume?SopReviewResumeAbandonedRequest.parse(resume):DramaSopActionRequest.parse(input); const cmd = this.command(projectId, runId, resume?"reviewResumeAbandoned":phase === "primary" ? "review" : "crossReview", input); if (cmd.replay) return cmd.replay;
    this.live(cmd.run); const stage = this.current(cmd.run);
    await this.assess(cmd.run, true);
    if (!stage.validation || stage.validation.status !== "passed" || stage.validation.checks.some(check => check.passed !== true) || !this.deps.reviews) {
      stage.status = "blocked"; cmd.run.status = "blocked"; stage.reason = "代码检查或真实评审执行器尚未就绪";
    } else {
      const context = await this.context(cmd.run);
      if (phase === "cross" && !stage.reviews.some(review => review.role === "primary" && review.source_verified)) {
        stage.status = "blocked"; cmd.run.status = "blocked"; stage.reason = "交叉复审前必须有真实primary回执";
      } else {
        this.requireFresh(cmd.run, input.expected_revision);
        const refs = resume?await this.deps.reviews.resumeAbandoned!(context,resume):await this.deps.reviews.review(context, phase);
        for (const ref of refs) await this.read(projectId, ref);
        if(context.stage==='E1'&&this.deps.reviews.replacedDurationFailure){
          const replaced=await this.deps.reviews.replacedDurationFailure(context,refs,stage.review_receipts,phase);
          stage.review_receipts=stage.review_receipts.filter(ref=>!replaced.some(old=>snapshotHash(old)===snapshotHash(ref)));
        }
        if(['V1','C1','E1'].includes(context.stage)&&this.deps.reviews.replacedFormatFailures){
          const replaced=await this.deps.reviews.replacedFormatFailures(context,refs,stage.review_receipts,phase);
          stage.review_receipts=stage.review_receipts.filter(ref=>!replaced.some(old=>snapshotHash(old)===snapshotHash(ref)));
        }
        if (context.stage === "A1") {
          // Keep immutable CAS/audit history but replace active legacy whole-stage
          // receipts for this phase; they did not observe any of the images.
          const retained: DramaSopArtifactRef[] = [];
          for (const ref of stage.review_receipts) {
            const document = JSON.parse((await this.read(projectId, ref)).bytes.toString("utf8")) as { role?: string; phase?: string };
            if ((document.phase ?? document.role?.split(":")[0]) !== phase) retained.push(ref);
          }
          stage.review_receipts = retained;
        }
        stage.review_receipts = [...stage.review_receipts, ...refs].filter((ref, index, all) => all.findIndex(item => snapshotHash(item) === snapshotHash(ref)) === index);
        await this.assess(cmd.run, true);
        if (!context.rule.required_reviewer_roles.length) await this.assess(cmd.run);
      }
    }
    return this.commit(cmd.run, input, cmd.hash, phase === "primary" ? "review_executed" : "cross_review_executed");
  }
  async advance(projectId: string, runId: string, input: DramaSopActionRequest): Promise<DramaSopRun> {
    input = DramaSopActionRequest.parse(input); const cmd = this.command(projectId, runId, "advance", input); if (cmd.replay) return cmd.replay;
    this.live(cmd.run); await this.assess(cmd.run);
    const stage = this.current(cmd.run);
    if (stage.status === "accepted") { const index = DRAMA_SOP_STAGES.indexOf(stage.stage);
      if (index === DRAMA_SOP_STAGES.length - 1) cmd.run.status = "completed";
      else { cmd.run.current_stage = DRAMA_SOP_STAGES[index + 1]!; cmd.run.status = "ready"; }
    }
    return this.commit(cmd.run, input, cmd.hash, stage.status === "accepted" ? "stage_advanced" : "advance_blocked", { from_stage: stage.stage, seal: stage.seal_sha256 });
  }
  /** The rollback rule lives in invalidation.ts: the wizard's revise-preview reads the same function, so the preview and the rollback cannot drift apart. */
  private invalidate(run: DramaSopRun, target: DramaSopStage, reason: string): void { applyInvalidation(run, target, reason); }
  async revise(projectId: string, runId: string, input: DramaSopReviseRequest): Promise<DramaSopRun> {
    input = DramaSopReviseRequest.parse(input); const cmd = this.command(projectId, runId, "revise", input); if (cmd.replay) return this.cancelOwnedAfterCommit(cmd.replay, input.idempotency_key);
    this.live(cmd.run); this.assertAgentMayRevise(cmd.run, input.target_stage); this.invalidate(cmd.run, input.target_stage, input.reason);
    const saved = this.commit(cmd.run, input, cmd.hash, "stages_invalidated", { target_stage: input.target_stage, reason: input.reason });
    return this.cancelOwnedAfterCommit(saved, input.idempotency_key);
  }
  /**
   * The agent's own rework never goes past a step the user confirmed (docs/product-spec.md 11.5): a target at or before an accepted A1 or E1 that a real person approved would void that
   * confirmation, and only the user's page decision (decide rework, which does not come through here) may do that. The guard lives in this agent route only; the shared rollback rule
   * (invalidation.ts) is untouched, so the preview and the page's rollback keep reading the same function.
   */
  private assertAgentMayRevise(run: DramaSopRun, target: DramaSopStage): void {
    const targetIndex = DRAMA_SOP_STAGES.indexOf(target);
    for (const stage of ["A1", "E1"] as const) {
      const index = DRAMA_SOP_STAGES.indexOf(stage);
      if (targetIndex > index || run.stages[index]!.status !== "accepted" || !this.deps.checkpoints?.humanApproved(run.project_id, run.run_id, stage)) continue;
      const label = stage === "A1" ? "角色与场景" : "成片审片";
      throw new PlatformError("HUMAN_ONLY", "这一步之后有你确认过的步骤，Agent 不能越过；请用户在页面上退回",
        `「${label}」已由用户确认：请用户在页面上用「退回到这一步修改」或审片「不认可」退回；Agent 只能重做「${label}」之后的步骤。`, 409);
    }
  }
  async cancel(projectId: string, runId: string, input: DramaSopActionRequest): Promise<DramaSopRun> {
    input = DramaSopActionRequest.parse(input); const cmd = this.command(projectId, runId, "cancel", input); if (cmd.replay) return this.cancelOwnedAfterCommit(cmd.replay, input.idempotency_key);
    this.live(cmd.run); cmd.run.status = "canceled"; for (const stage of cmd.run.stages) if (stage.status !== "accepted") { stage.status = "canceled"; stage.reason = "SOP控制运行取消，已提交的ACP外部任务需按原回执另行确认取消"; }
    const saved = this.commit(cmd.run, input, cmd.hash, "canceled", { external_tasks_canceled: false });
    return this.cancelOwnedAfterCommit(saved, input.idempotency_key);
  }
  private async cancelOwnedAfterCommit(saved: DramaSopRun, commandKey: string): Promise<DramaSopRun> {
    if (!this.deps.cancelExecutions) return saved;
    const reportKey = `${commandKey}:owned-cancellation`, reportHash = snapshotHash({ run_id: saved.run_id, commandKey, cutoff_revision: saved.revision });
    const existing = this.repo.replay(saved.project_id, reportKey, reportHash);
    let report: Record<string, unknown>;
    try { const result = await this.deps.cancelExecutions(saved.project_id, saved.run_id, saved.revision); report = { state: "reported", cutoff_revision: saved.revision, source_command_key: commandKey, cancellation_report_sha256: snapshotHash(result ?? null), external_tasks_canceled: false }; }
    catch { report = { state: "unknown", cutoff_revision: saved.revision, source_command_key: commandKey, reason: "原后台任务取消未确认，保留原回执待对账", external_tasks_canceled: false }; }
    // The bridge persists exact task receipts; SOP records a redacted report identity.
    // A concurrent new action must not be overwritten merely to append this audit.
    const current = this.get(saved.project_id, saved.run_id);
    if (existing || current.revision !== saved.revision) return current;
    const input = { expected_revision: saved.revision, idempotency_key: reportKey };
    return this.commit(current, input, reportHash, "owned_cancellation_report", report);
  }
  async authorizeHuman(projectId: string, runId: string, credential: string): Promise<TrustedDramaSopHuman> {
    const run = this.get(projectId, runId);
    const identity = this.deps.humanIdentityProvider ? await this.deps.humanIdentityProvider.authenticate(credential, projectId, runId) : null;
    if (!identity || identity.kind !== "human" || !identity.subject_id || !identity.auth_event_id || authorizationExpired(identity.expires_at,Date.parse(this.clock()))) {
      throw new PlatformError("TASK_NOT_RUNNABLE", "缺少可信真人仲裁权限", "由独立配置的操作员身份验证后仲裁。", 403);
    }
    const principal = Object.freeze({ subject_id: identity.subject_id }); this.humans.set(principal, { ...identity, project_id: projectId, run_id: runId, revision: run.revision }); return principal;
  }
  /**
   * The user's own decision on the page (docs/product-spec.md 6.3). Only the routes that need the web credential (api/human-only.ts) call this, so reaching it
   * is the proof; the identity is the fixed page identity, never a request field. Bound to the run and its current revision like authorizeHuman.
   */
  authorizeHumanFromPage(projectId: string, runId: string): TrustedDramaSopHuman {
    const run = this.get(projectId, runId);
    const principal = Object.freeze({ subject_id: PAGE_SOP_HUMAN });
    this.humans.set(principal, { subject_id: PAGE_SOP_HUMAN, kind: "human", auth_event_id: `page_${randomUUID()}`, expires_at: null, project_id: projectId, run_id: runId, revision: run.revision });
    return principal;
  }
  async decide(projectId: string, runId: string, input: DramaSopDecideRequest, principal: TrustedDramaSopHuman): Promise<DramaSopRun> {
    input = DramaSopDecideRequest.parse(input); const identity = principal && this.humans.get(principal);
    if (!identity || identity.project_id !== projectId || identity.run_id !== runId || authorizationExpired(identity.expires_at,Date.parse(this.clock()))) throw new PlatformError("TASK_NOT_RUNNABLE", "真人仲裁principal无可信来源或已过期", "经独立身份验证后重试。", 403);
    const cmd = this.command(projectId, runId, "decide", input); if (cmd.replay) return ["stop", "rework"].includes(input.action) ? this.cancelOwnedAfterCommit(cmd.replay, input.idempotency_key) : cmd.replay;
    if (identity.revision !== cmd.run.revision) throw new PlatformError("GRAPH_CONFLICT", "真人授权绑定的运行revision已变化", "重新确认当前版本。", 409);
    this.live(cmd.run);
    if (input.action === "stop") { cmd.run.status = "canceled"; for (const stage of cmd.run.stages) if (stage.status !== "accepted") stage.status = "canceled"; }
    else if (input.action === "rework") this.invalidate(cmd.run, input.target_stage ?? cmd.run.current_stage, input.reason);
    else if (input.action === "adjudicate") {
      await this.assess(cmd.run); const stage = this.current(cmd.run), rule = cmd.run.plan.stages[DRAMA_SOP_STAGES.indexOf(stage.stage)]!;
      const sameRefs = (left: DramaSopArtifactRef[], right: DramaSopArtifactRef[]) => snapshotHash(left.map(ref => snapshotHash(ref)).sort()) === snapshotHash(right.map(ref => snapshotHash(ref)).sort());
      if (!rule.allow_user_arbitration || stage.validation?.status !== "passed" || !stage.validation.checks.length || stage.validation.checks.some(check => check.passed !== true) || !stage.closure_sha256 ||
        stage.acceptance_basis !== 'technical_only' && (rule.required_reviewer_roles.some(role => !stage.reviews.some(review => review.role === role && review.source_verified)) || stage.reviews.some(review => !review.source_verified || review.closure_sha256 !== stage.closure_sha256 || review.decision === "rework" && !review.soft_semantic_only)) ||
        rule.required_approval_ids.some(id => !stage.approved_requirement_ids.includes(id)) || !sameRefs(input.observed_outputs!, stage.outputs.map(output => output.artifact)) || !sameRefs(input.reviewed_receipts!, stage.review_receipts)) {
        throw new PlatformError("TASK_NOT_RUNNABLE", "最终裁决缺少当前实际观察闭包、真实双角色或有效代码检查", "未知能力、代码失败、缺基线/批准不得由真人命令伪造通过。", 409);
      }
      for (const ref of [...input.observed_outputs!, ...input.reviewed_receipts!]) await this.read(projectId, ref);
      stage.human_adjudication = { actor_id: identity.subject_id, auth_event_id: identity.auth_event_id, closure_sha256: stage.closure_sha256, verdict: input.verdict!,
        observed_outputs: input.observed_outputs!, reviewed_receipts: input.reviewed_receipts!, observation_notes: input.observation_notes!, decided_at: this.clock() };
      await this.assess(cmd.run);
    } else {
      await this.assess(cmd.run); const stage = this.current(cmd.run), rule = cmd.run.plan.stages[DRAMA_SOP_STAGES.indexOf(stage.stage)]!;
      if (!rule.allow_soft_semantic_exception || stage.validation?.status !== "passed" || !stage.validation.checks.length || stage.validation.checks.some(check => check.passed !== true) ||
        rule.required_reviewer_roles.some(role => !stage.reviews.some(review => review.role === role && review.source_verified)) || stage.reviews.some(review => review.decision === "cannot_judge" || (review.decision !== "pass" && !review.soft_semantic_only)) ||
        rule.required_approval_ids.some(id => !stage.approved_requirement_ids.includes(id)) || !stage.closure_sha256) {
        throw new PlatformError("TASK_NOT_RUNNABLE", "真人accept仅能解决已完成核验的软语义争议", "代码失败、未知、缺角色或缺批准不能例外放行。", 409);
      }
      stage.human_exception = { actor_id: identity.subject_id, auth_event_id: identity.auth_event_id, closure_sha256: stage.closure_sha256, reason: input.reason, approved_at: this.clock() };
      await this.assess(cmd.run);
    }
    const saved = this.commit(cmd.run, input, cmd.hash, "human_decision", { action: input.action, actor_id: identity.subject_id, auth_event_id: identity.auth_event_id, reason: input.reason,
      ...(input.action === "adjudicate" ? { adjudication: this.current(cmd.run).human_adjudication } : {}) });
    return ["stop", "rework"].includes(input.action) ? this.cancelOwnedAfterCommit(saved, input.idempotency_key) : saved;
  }
}
