import { z } from "zod";

export const DRAMA_SOP_STAGES = ["B0", "T1", "P1", "A1", "S1", "F1", "R1", "V1", "C1", "E1", "D1"] as const;
export const DramaSopStage = z.enum(DRAMA_SOP_STAGES);
export type DramaSopStage = z.infer<typeof DramaSopStage>;
const Id = z.string().min(1).max(300);
const Sha = z.string().regex(/^[a-f0-9]{64}$/);
export const DRAMA_SOP_REQUIRED_SLOTS: Record<DramaSopStage, string[]> = {
  B0: ["baseline"], T1: ["script"], P1: ["segments"], A1: ["assets"], S1: ["storyboard"], F1: ["first_frame", "first_panel"],
  R1: ["render_contract"], V1: ["video", "segment_contract"], C1: ["boundary_contract"], E1: ["episode", "episode_contract"], D1: ["delivery_manifest"],
};
export const DramaSopArtifactRef = z.object({ material_id: Id, revision: z.number().int().positive(), sha256: Sha }).strict();
export type DramaSopArtifactRef = z.infer<typeof DramaSopArtifactRef>;
export const DramaSopOutput = z.object({ slot: Id, artifact: DramaSopArtifactRef }).strict();
export type DramaSopOutput = z.infer<typeof DramaSopOutput>;
export const DramaSopStageRule = z.object({ stage: DramaSopStage, required_output_slots: z.array(Id).min(1),
  required_reviewer_roles: z.array(Id), required_approval_ids: z.array(Id), allow_soft_semantic_exception: z.boolean().default(false), allow_user_arbitration: z.boolean().default(false) }).strict()
  .superRefine((r, ctx) => {
    for (const values of [r.required_output_slots, r.required_reviewer_roles, r.required_approval_ids]) if (new Set(values).size !== values.length) ctx.addIssue({ code: "custom", message: "阶段必需条目不可重复" });
    if (DRAMA_SOP_REQUIRED_SLOTS[r.stage].some(slot => !r.required_output_slots.includes(slot))) ctx.addIssue({ code: "custom", message: "不得删减阶段固定输出槽位" });
  });
export type DramaSopStageRule = z.infer<typeof DramaSopStageRule>;
export const DramaSopPlan = z.object({ schema: z.literal("drama-sop-plan-v1"), project_id: Id, baseline: DramaSopArtifactRef, baseline_id: Id, baseline_sha256: Sha,
  stages: z.array(DramaSopStageRule).length(11), policy_version: Id }).strict().superRefine((p, ctx) => {
  if (p.stages.some((r, i) => r.stage !== DRAMA_SOP_STAGES[i])) ctx.addIssue({ code: "custom", message: "计划须按B0至D1固定顺序覆盖全部阶段" });
});
export type DramaSopPlan = z.infer<typeof DramaSopPlan>;
export const DramaSopValidation = z.object({ status: z.enum(["passed", "failed", "cannot_judge"]),
  checks: z.array(z.object({ check_id: Id, passed: z.boolean().nullable(), evidence: z.array(z.string()), reason: z.string() }).strict()), source_fingerprint: Sha }).strict();
export type DramaSopValidation = z.infer<typeof DramaSopValidation>;
export const DramaSopResolvedReview = z.object({ receipt: DramaSopArtifactRef, role: Id, source_verified: z.boolean(), closure_sha256: Sha,
  decision: z.enum(["pass", "rework", "cannot_judge"]), soft_semantic_only: z.boolean(),audit_protocol:z.enum(['a1-image-audit-v2','a1-audio-native-v4']).optional(),audit_complete:z.boolean().optional(),audit_scope_sha256:Sha.optional() }).strict().superRefine((r,ctx)=>{if([r.audit_protocol,r.audit_complete,r.audit_scope_sha256].some(v=>v!==undefined)&&[r.audit_protocol,r.audit_complete,r.audit_scope_sha256].some(v=>v===undefined))ctx.addIssue({code:'custom',message:'audit protocol/complete/scope必须同时存在'});});
export type DramaSopResolvedReview = z.infer<typeof DramaSopResolvedReview>;
export const DramaSopEntryCheck=z.object({schema:z.literal('drama-sop-entry-check-v1'),project_id:Id,run_id:Id,revision:z.number().int().nonnegative(),stage:DramaSopStage,status:z.enum(['ready','blocked']),eligible:z.boolean(),parent_seals:z.array(Sha),closure_sha256:Sha.nullable(),reason:z.string(),read_only:z.literal(true),provider_calls:z.literal(0)}).strict();
export type DramaSopEntryCheck=z.infer<typeof DramaSopEntryCheck>;
export const DramaSopQualifiedFinding = z.object({ role: Id, receipt: DramaSopArtifactRef,
  kind: z.enum(["hard", "soft"]), locator: Id, evidence: z.string().min(1), reason: z.string().min(1) }).strict();
export const DramaSopQualifiedSelection = z.object({ schema: z.literal("drama-sop-qualified-selection-v1"),
  policy_sha256: Sha, governance_state_sha256: Sha, repair_count: z.number().int().nonnegative(), max_repairs: z.literal(3),
  selected_snapshot_id: Id, source_revision: z.number().int().nonnegative(), source_attempt: z.number().int().positive(),
  selected_source_closure_sha256: Sha, source_outputs: z.array(DramaSopOutput).min(1), source_review_receipts: z.array(DramaSopArtifactRef).min(2),
  rankings: z.array(z.object({ snapshot_id: Id, source_revision: z.number().int().nonnegative(), closure_sha256: Sha,
    hard_count: z.number().int().nonnegative(), soft_count: z.number().int().nonnegative(), findings_sha256: Sha,
    report_refs: z.array(DramaSopArtifactRef).min(2) }).strict()).min(1),
  ranking_sha256: Sha, residual_findings: z.array(DramaSopQualifiedFinding), selected_at: z.string().datetime() }).strict();
export type DramaSopQualifiedSelection = z.infer<typeof DramaSopQualifiedSelection>;
export const DramaSopFrozenDerivation = z.object({ schema: z.literal("drama-sop-frozen-derivation-v1"), source_stage: z.literal("S1"),
  source_seal_sha256: Sha, source_closure_sha256: Sha, source_policy_sha256: Sha, source_selection_sha256: Sha,
  source_governance_state_sha256: Sha, source_repair_count: z.literal(3),
  policy_sha256: Sha, governance_state_sha256: Sha, current_closure_sha256: Sha, outputs: z.array(DramaSopOutput).min(2),
  review_receipts: z.array(DramaSopArtifactRef).min(2), residual_findings: z.array(DramaSopQualifiedFinding),
  output_links: z.array(z.object({ segment_id: Id, first_frame_slot: Id, first_panel_slot: Id,
    first_frame_ref: DramaSopArtifactRef, first_panel_ref: DramaSopArtifactRef, accepted_panel_ref: DramaSopArtifactRef,
    storyboard_ref: DramaSopArtifactRef, source_image_ref: DramaSopArtifactRef, planning_ref: DramaSopArtifactRef,
    region: z.object({ x: z.number().int().nonnegative(), y: z.number().int().nonnegative(), width: z.number().int().positive(), height: z.number().int().positive() }).strict() }).strict()).min(1),
  pixel_validation_sha256: Sha, created_at: z.string().datetime() }).strict();
export type DramaSopFrozenDerivation = z.infer<typeof DramaSopFrozenDerivation>;
export const DramaSopStageRecord = z.object({ stage: DramaSopStage, status: z.enum(["pending", "awaiting_outputs", "blocked", "awaiting_human", "accepted", "invalidated", "canceled"]),
  started: z.boolean(), attempt: z.number().int().nonnegative(), parent_seals: z.array(Sha), outputs: z.array(DramaSopOutput),
  validation: DramaSopValidation.nullable(), review_receipts: z.array(DramaSopArtifactRef), reviews: z.array(DramaSopResolvedReview),
  approved_requirement_ids: z.array(Id), closure_sha256: Sha.nullable(), seal_sha256: Sha.nullable(), reason: z.string(),
  human_exception: z.object({ actor_id: Id, auth_event_id: Id, closure_sha256: Sha, reason: z.string(), approved_at: z.string().datetime() }).strict().nullable(),
  human_adjudication: z.object({ actor_id: Id, auth_event_id: Id, closure_sha256: Sha, verdict: z.enum(["pass", "rework"]),
    observed_outputs: z.array(DramaSopArtifactRef), reviewed_receipts: z.array(DramaSopArtifactRef), observation_notes: z.string().min(1), decided_at: z.string().datetime() }).strict().nullable().default(null),
  acceptance_basis: z.enum(["strict_pass", "technical_only", "policy_best_available", "policy_frozen_derivation"]).optional(),
  selection: DramaSopQualifiedSelection.optional(), lineage_proof: DramaSopFrozenDerivation.optional() }).strict().superRefine((stage, ctx) => {
    if ((stage.acceptance_basis === "policy_best_available") !== Boolean(stage.selection)) ctx.addIssue({code:"custom",message:"qualified selection与policy_best_available必须同时存在"});
    if ((stage.acceptance_basis === "policy_frozen_derivation") !== Boolean(stage.lineage_proof) || stage.lineage_proof && stage.stage !== "F1") ctx.addIssue({code:"custom",message:"frozen derivation仅允许F1且须匹配独立lineage proof"});
  });
export type DramaSopStageRecord = z.infer<typeof DramaSopStageRecord>;
export const DramaSopRun = z.object({ schema: z.literal("drama-sop-run-v1"), run_id: Id, project_id: Id, revision: z.number().int().nonnegative(),
  plan_ref: DramaSopArtifactRef, plan: DramaSopPlan, baseline_ref: DramaSopArtifactRef, current_stage: DramaSopStage,
  status: z.enum(["ready", "awaiting_outputs", "blocked", "awaiting_human", "completed", "canceled"]), stages: z.array(DramaSopStageRecord).length(11),
  created_at: z.string().datetime(), updated_at: z.string().datetime() }).strict();
export type DramaSopRun = z.infer<typeof DramaSopRun>;
export const DramaSopEvent = z.object({ event_id: Id, run_id: Id, project_id: Id, revision: z.number().int().nonnegative(),
  kind: Id, stage: DramaSopStage, created_at: z.string().datetime(), payload: z.record(z.string(), z.unknown()) }).strict();
export type DramaSopEvent = z.infer<typeof DramaSopEvent>;
export const DramaSopCreateRequest = z.object({ project_id: Id, plan: DramaSopArtifactRef, idempotency_key: Id }).strict();
export type DramaSopCreateRequest = z.infer<typeof DramaSopCreateRequest>;
export const DramaSopActionRequest = z.object({ expected_revision: z.number().int().nonnegative(), idempotency_key: Id }).strict();
export type DramaSopActionRequest = z.infer<typeof DramaSopActionRequest>;
export const DramaSopValidateRequest = DramaSopActionRequest.extend({ outputs: z.array(DramaSopOutput).min(1) }).strict();
export type DramaSopValidateRequest = z.infer<typeof DramaSopValidateRequest>;
export const DramaSopReviewRequest = DramaSopActionRequest;
export type DramaSopReviewRequest = z.infer<typeof DramaSopReviewRequest>;
export const DramaSopReviseRequest = DramaSopActionRequest.extend({ target_stage: DramaSopStage, reason: z.string().min(1).max(5000) }).strict();
export type DramaSopReviseRequest = z.infer<typeof DramaSopReviseRequest>;
export const DramaSopDecideRequest = DramaSopActionRequest.extend({ action: z.enum(["rework", "stop", "accept", "adjudicate"]), reason: z.string().min(1).max(5000), target_stage: DramaSopStage.optional(),
  verdict: z.enum(["pass", "rework"]).optional(), observed_outputs: z.array(DramaSopArtifactRef).optional(), reviewed_receipts: z.array(DramaSopArtifactRef).optional(), observation_notes: z.string().min(1).max(10000).optional() }).strict()
  .superRefine((r, ctx) => { if (r.action === "adjudicate" && (!r.verdict || !r.observed_outputs?.length || r.reviewed_receipts === undefined || !r.observation_notes?.trim())) ctx.addIssue({ code: "custom", message: "真人最终裁决须明确实际观察产物、评审回执列表（未审核时为空）和观察说明" }); });
export type DramaSopDecideRequest = z.infer<typeof DramaSopDecideRequest>;
