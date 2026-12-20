import { z } from "zod";

const Id = z.string().min(1).max(200);
export const ProductionEvaluationSha256 = z.string().regex(/^[a-f0-9]{64}$/);
const unique = (values: string[]) => new Set(values).size === values.length;
export const ProductionEvaluationArtifact = z.object({ project_id: Id, material_id: Id, revision: z.number().int().positive(), sha256: ProductionEvaluationSha256 }).strict();
export type ProductionEvaluationArtifact = z.infer<typeof ProductionEvaluationArtifact>;
export const ProductionEvaluationReference = z.object({ reference_id: Id, sha256: ProductionEvaluationSha256 }).strict();
export const ProductionEvaluationSource = z.enum(["certified_evaluator", "authorized_human_review", "project_creative_policy"]);
export const ProductionEvaluationReviewProtocol = z.object({
  primary: z.object({ method_id: Id, reviewer_role: Id }).strict(),
  cross: z.object({ method_id: Id, reviewer_role: Id }).strict(),
}).strict().superRefine((p, ctx) => {
  if (p.primary.method_id === p.cross.method_id || p.primary.reviewer_role === p.cross.reviewer_role) ctx.addIssue({ code: "custom", message: "初审和交叉复审必须为不同方法及角色" });
});
export const ProductionEvaluationDimension = z.object({
  dimension_id: Id, domain_id: Id, rubric_version: Id, required: z.boolean(),
  hard: z.boolean(), creative_soft: z.boolean(), required_score: z.literal(3),
  // Every group requires one of its explicitly authorized alternative methods.
  method_groups: z.array(z.object({ group_id: Id, alternatives: z.array(Id).min(1).max(20) }).strict()).min(1).max(30),
  allowed_sources: z.array(ProductionEvaluationSource).min(1).max(3),
  coverage_requirements: z.array(Id).max(10000), quality_targets: z.array(Id).max(100),
  references: z.array(ProductionEvaluationReference).max(100),
  validation_kind: z.enum(["code", "semantic"]).optional(),
  review_protocol: ProductionEvaluationReviewProtocol.optional(),
}).strict().superRefine((d, ctx) => {
  if (d.hard && d.creative_soft) ctx.addIssue({ code: "custom", message: "硬维度不能声明为软创意维度" });
  if (d.hard && !d.required) ctx.addIssue({ code: "custom", message: "硬约束维度必须为必需检查" });
  if ((!d.creative_soft || d.hard) && d.allowed_sources.includes("project_creative_policy")) ctx.addIssue({ code: "custom", message: "项目创意政策只能审核软创意维度" });
  if (d.validation_kind === "code" && (d.review_protocol || d.allowed_sources.some(s => s !== "certified_evaluator"))) ctx.addIssue({ code: "custom", message: "程序校验维度只接受真实代码来源，不能由人工/创意政策替代" });
  if (d.validation_kind === "semantic" && (!d.review_protocol || ![d.review_protocol.primary.method_id, d.review_protocol.cross.method_id].every(method => d.method_groups.some(group => group.alternatives.includes(method))))) ctx.addIssue({ code: "custom", message: "语义维度必须配置已声明方法的初审及交叉复审协议" });
  if (d.validation_kind !== "semantic" && d.review_protocol) ctx.addIssue({ code: "custom", message: "复审协议只属于语义维度" });
  if (!unique(d.method_groups.map(g => g.group_id)) || !unique(d.references.map(r => r.reference_id)) || !unique(d.coverage_requirements) || !unique(d.quality_targets) || !unique(d.allowed_sources) || d.method_groups.some(g => !unique(g.alternatives))) ctx.addIssue({ code: "custom", message: "维度配置ID不能重复" });
});
export const ProductionEvaluationPlan = z.object({
  schema: z.literal("production-evaluation-plan-v1"), plan_id: Id, version: z.number().int().positive(), project_id: Id,
  intent_baseline_hash: ProductionEvaluationSha256, policy_version: Id,
  review_mode: z.enum(["automated", "human_assisted", "strict_human"]),
  dimensions: z.array(ProductionEvaluationDimension).min(1).max(100),
  required_approvals: z.array(Id).max(30),
}).strict().superRefine((p, ctx) => {
  if (!unique(p.dimensions.map(d => d.dimension_id)) || !unique(p.required_approvals)) ctx.addIssue({ code: "custom", message: "评测计划条目不能重复" });
  if (!p.dimensions.some(d => d.required)) ctx.addIssue({ code: "custom", message: "评测计划至少有一个必需维度" });
});
export type ProductionEvaluationPlan = z.infer<typeof ProductionEvaluationPlan>;

export const ProductionEvaluationReceipt = z.object({
  schema: z.literal("production-evaluation-receipt-v1"), receipt_id: Id, artifact: ProductionEvaluationArtifact,
  plan_sha256: ProductionEvaluationSha256, dimension_id: Id, domain_id: Id, rubric_version: Id,
  method_id: Id, source: ProductionEvaluationSource, source_id: Id, source_version: Id,
  validation_kind: z.enum(["code", "semantic"]).optional(), reviewer_role: Id.optional(),
  state: z.enum(["judged", "cannot_judge", "pending_review", "not_applicable"]),
  score: z.union([z.literal(1), z.literal(2), z.literal(3)]).nullable(), severity: z.enum(["P0", "P1", "P2"]).nullable(),
  reason: z.string().min(1).max(5000),
  coverage: z.array(Id).max(10000), quality_targets_met: z.array(Id).max(100),
  references: z.array(ProductionEvaluationReference).max(100),
  evidence: z.array(z.object({ evidence_id: Id, sha256: ProductionEvaluationSha256, locator: z.string().min(1).max(2000) }).strict()).max(10000),
  confidence: z.object({ value: z.number().min(0).max(1).nullable(), calibrated: z.boolean(), calibration_version: Id.nullable() }).strict(),
  issues: z.array(z.object({ issue_id: Id, severity: z.enum(["P0", "P1", "P2"]), blocking: z.boolean(), description: z.string().min(1).max(5000) }).strict()).max(1000),
  attribution: z.object({ primary_fix_target: Id.nullable(), secondary_causes: z.array(Id).max(30), cause_status: z.enum(["confirmed", "suspected", "unknown"]) }).strict(),
}).strict().superRefine((r, ctx) => {
  if (r.validation_kind === "semantic" && !r.reviewer_role) ctx.addIssue({ code: "custom", message: "语义回执必须声明实际审核角色" });
  if (r.validation_kind === "code" && r.reviewer_role) ctx.addIssue({ code: "custom", message: "代码回执不能冒充语义审核角色" });
  if ((r.state === "judged") !== (r.score !== null)) ctx.addIssue({ code: "custom", message: "只有完成判断才能有三档评分" });
  if (r.score !== null && r.score < 3 && (!r.evidence.length || !r.issues.length || !r.severity)) ctx.addIssue({ code: "custom", message: "非3分必须保留证据、缺陷和严重度" });
  if (r.score === 3 && (r.issues.some(i => i.blocking) || r.severity !== null)) ctx.addIssue({ code: "custom", message: "3分不能带阻断缺陷或缺陷严重度" });
  if (r.confidence.calibrated && (!r.confidence.calibration_version || r.confidence.value === null)) ctx.addIssue({ code: "custom", message: "已校准置信度需要概率和校准版本" });
  if (!r.confidence.calibrated && r.confidence.calibration_version !== null) ctx.addIssue({ code: "custom", message: "未校准置信度不能携带校准版本" });
  if (!unique(r.coverage) || !unique(r.quality_targets_met) || !unique(r.references.map(x => x.reference_id)) || !unique(r.evidence.map(x => x.evidence_id)) || !unique(r.issues.map(x => x.issue_id))) ctx.addIssue({ code: "custom", message: "回执条目不能重复" });
});
export type ProductionEvaluationReceipt = z.infer<typeof ProductionEvaluationReceipt>;

// These snapshots are supplied by the trusted loader, never by the public run request.
export const ProductionEvaluationGrant = z.object({
  grant_id: Id, project_id: Id, dimension_id: Id, domain_id: Id, method_id: Id,
  source: ProductionEvaluationSource, source_id: Id, source_version: Id,
  validation_kind: z.enum(["code", "semantic"]).optional(), reviewer_role: Id.optional(),
  maturity: z.enum(["M0", "M1", "M2", "M3"]), authority: z.enum(["advisory", "release_authorized"]),
  policy_version: Id, artifact_sha256: ProductionEvaluationSha256.nullable(),
  expires_at: z.string().datetime().nullable().optional(), revoked: z.boolean(),
}).strict().superRefine((g, ctx) => {
  if (g.validation_kind === "semantic" && !g.reviewer_role) ctx.addIssue({ code: "custom", message: "语义权限须绑定实际审核角色" });
  if (g.validation_kind === "code" && (g.reviewer_role || g.source !== "certified_evaluator")) ctx.addIssue({ code: "custom", message: "代码权限不能由真人/创意角色替代" });
});
export type ProductionEvaluationGrant = z.infer<typeof ProductionEvaluationGrant>;
export const ProductionEvaluationException = z.object({
  exception_id: Id, project_id: Id, artifact_sha256: ProductionEvaluationSha256,
  plan_sha256: ProductionEvaluationSha256, dimension_id: Id, receipt_id: Id,
  issue_ids: z.array(Id).min(1), approved_by: Id, approval_record_id: Id,
  reason: z.string().min(1).max(5000), expires_at: z.string().datetime().nullable().optional(), revoked: z.boolean(),
}).strict();
export type ProductionEvaluationException = z.infer<typeof ProductionEvaluationException>;
export const ProductionEvaluationApproval = z.object({
  approval_id: Id, requirement_id: Id, project_id: Id, artifact_sha256: ProductionEvaluationSha256,
  plan_sha256: ProductionEvaluationSha256, approved_by: Id, approved_at: z.string().datetime(), revoked: z.boolean(),
}).strict();
export type ProductionEvaluationApproval = z.infer<typeof ProductionEvaluationApproval>;

export const ProductionEvaluationArtifactBinding = z.object({
  project_id: Id, plan_id: Id, artifact_material_id: Id, artifact_revision: z.number().int().positive(),
  artifact_sha256: ProductionEvaluationSha256, receipt_material_ids: z.array(Id).max(1000),
  production_source: z.object({ run_id: Id, stage: z.enum(["inspect_first_frames", "inspect_shots", "final_inspect"]), material_id: Id }).strict().optional(),
}).strict().superRefine((b, ctx) => { if (!unique(b.receipt_material_ids)) ctx.addIssue({ code: "custom", message: "绑定回执素材不能重复" }); });
export type ProductionEvaluationArtifactBinding = z.infer<typeof ProductionEvaluationArtifactBinding>;
export const ProductionEvaluationRegistry = z.object({
  schema: z.literal("production-evaluation-registry-v1"),
  plans: z.array(z.object({ project_id: Id, plan_id: Id, plan_material_id: Id, plan_sha256: ProductionEvaluationSha256, baseline_id: Id, baseline_sha256: ProductionEvaluationSha256 }).strict()).max(1000),
  artifact_bindings: z.array(ProductionEvaluationArtifactBinding).max(10000),
  // Operator files index existing authoritative records. They cannot manufacture them.
  grants: z.array(z.object({ record_id: Id }).strict()).max(10000),
  exceptions: z.array(z.object({ record_id: Id }).strict()).max(10000),
  approvals: z.array(z.object({ record_id: Id }).strict()).max(10000),
}).strict().superRefine((r, ctx) => {
  if (!unique(r.plans.map(p => `${p.project_id}\u0000${p.plan_id}`)) || !unique(r.artifact_bindings.map(b => JSON.stringify([b.project_id, b.plan_id, b.artifact_material_id, b.artifact_revision, b.artifact_sha256, b.production_source?.run_id ?? null, b.production_source?.stage ?? null, b.production_source?.material_id ?? null]))) || !unique(r.grants.map(x => x.record_id)) || !unique(r.exceptions.map(x => x.record_id)) || !unique(r.approvals.map(x => x.record_id))) ctx.addIssue({ code: "custom", message: "评测权威索引不能重复或包含歧义绑定" });
});
export type ProductionEvaluationRegistry = z.infer<typeof ProductionEvaluationRegistry>;

// Public requests contain locators only. Scores, grants and approvals are never caller facts.
export const ProductionEvaluationRequest = z.object({
  project_id: Id, plan_id: Id, artifact_material_id: Id, artifact_revision: z.number().int().positive(),
  receipt_material_ids: z.array(Id).max(1000), idempotency_key: z.string().min(1).max(150),
}).strict().superRefine((r, ctx) => { if (!unique(r.receipt_material_ids)) ctx.addIssue({ code: "custom", message: "回执素材ID不能重复" }); });
export type ProductionEvaluationRequest = z.infer<typeof ProductionEvaluationRequest>;

export const ProductionEvaluationGateDecision = z.object({
  schema: z.literal("production-evaluation-gate-v1"), artifact: ProductionEvaluationArtifact,
  plan_sha256: ProductionEvaluationSha256, closure_sha256: ProductionEvaluationSha256,
  decision: z.enum(["blocked", "awaiting_review", "regenerate_required", "repair_required", "accepted"]),
  acceptance_basis: z.array(z.enum(["certification", "authorized_human_review", "policy_acceptance", "approved_exception"])).max(4),
  reasons: z.array(z.object({ dimension_id: Id.nullable(), code: Id, detail: z.string().min(1).max(5000) }).strict()).max(10000),
  receipt_ids: z.array(Id).max(1000), exception_ids: z.array(Id).max(1000),
}).strict().superRefine((d, ctx) => {
  if (d.decision === "accepted" && (!d.acceptance_basis.length || d.reasons.length)) ctx.addIssue({ code: "custom", message: "放行必须有依据且无阻断原因" });
  if (d.decision !== "accepted" && d.acceptance_basis.length) ctx.addIssue({ code: "custom", message: "未放行不能声明验收依据" });
});
export type ProductionEvaluationGateDecision = z.infer<typeof ProductionEvaluationGateDecision>;
export const ProductionEvaluationResult = z.object({
  schema: z.literal("production-evaluation-run-v1"), run_id: Id, project_id: Id, created_at: z.string().datetime(),
  execution_status: z.literal("succeeded"), plan: ProductionEvaluationPlan, artifact: ProductionEvaluationArtifact,
  request: ProductionEvaluationRequest,
  receipts: z.array(ProductionEvaluationReceipt).max(1000), gate: ProductionEvaluationGateDecision,
}).strict();
export type ProductionEvaluationResult = z.infer<typeof ProductionEvaluationResult>;
