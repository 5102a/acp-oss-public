import { z } from "zod";
import { PaidReviewAuthorization } from "./paid-submission.ts";
import { SkillExecutionSource } from "../agent/skill-operations.ts";

export const ProductionAssetRef = z.object({ material_id: z.string().min(1), sha256: z.string().regex(/^[a-f0-9]{64}$/), role: z.string().min(1).max(100) }).strict();
export type ProductionAssetRef = z.infer<typeof ProductionAssetRef>;
export const ProductionReviewScope = z.enum(["source", "prompt", "shot", "pair", "subtitle", "audio", "final", "delivery"]);
export const ProductionStageDefinition = z.object({
  stage_id: z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/), capability_id: z.string().min(1),
  kind: z.enum(["node", "review"]), node_id: z.string().min(1).optional(),
  depends_on: z.array(z.string().min(1)).max(200).default([]),
  scope: ProductionReviewScope.optional(),
  input_bindings: z.record(z.string(), z.object({ stage_id: z.string().min(1), output_port: z.string().min(1) }).strict()).default({}),
}).strict().superRefine((stage, ctx) => {
  if (stage.kind === "node" && (!stage.node_id || stage.scope)) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "节点阶段需要node_id且不能包含review scope" });
  if (stage.kind === "review" && (!stage.scope || stage.node_id)) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "审核阶段需要scope且不能执行节点" });
});
export type ProductionStageDefinition = z.infer<typeof ProductionStageDefinition>;
export const CreateProductionPlan = z.object({
  idempotency_key: z.string().min(1).max(150), recipe_id: z.string().min(1).max(100),
  parent_plan_id: z.string().min(1).optional(), mode: z.enum(["demo", "production"]).default("production"),
  source_refs: z.array(ProductionAssetRef).min(1).max(100),
  stages: z.array(ProductionStageDefinition).min(1).max(500),
  skill_source: SkillExecutionSource.optional(),
}).strict().superRefine((plan, ctx) => {
  const known = new Map(plan.stages.map((stage) => [stage.stage_id, stage]));
  if (known.size !== plan.stages.length) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "阶段ID重复" });
  const visiting = new Set<string>(), visited = new Set<string>();
  const visit = (id: string): boolean => {
    if (visiting.has(id)) return false;
    if (visited.has(id)) return true;
    const stage = known.get(id); if (!stage) return false;
    visiting.add(id);
    for (const dep of stage.depends_on) if (!visit(dep)) return false;
    visiting.delete(id); visited.add(id); return true;
  };
  for (const stage of plan.stages) {
    if (!visit(stage.stage_id)) { ctx.addIssue({ code: z.ZodIssueCode.custom, message: "阶段依赖缺失或循环" }); break; }
    for (const binding of Object.values(stage.input_bindings)) if (!stage.depends_on.includes(binding.stage_id) || known.get(binding.stage_id)?.kind !== "node")
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: "输入必须引用已声明的节点依赖" });
  }
});
export type CreateProductionPlan = z.input<typeof CreateProductionPlan>;
export const ProductionReviewBundle = z.object({ plan_id: z.string(), stage_id: z.string(), attempt: z.number().int().positive(),
  source_refs: z.array(ProductionAssetRef), candidates: z.array(ProductionAssetRef), nodes: z.record(z.string(), z.unknown()), dependencies: z.record(z.string(), z.unknown()) }).strict();
export const ProductionStage = z.object({
  definition: ProductionStageDefinition, status: z.enum(["pending", "submitting", "running", "waiting_review", "succeeded", "failed", "canceled"]),
  attempt: z.number().int().positive(), job_id: z.string().nullable(), input_digest: z.string().nullable(),
  outputs: z.record(z.string(), ProductionAssetRef), error: z.string().nullable(),
  review_bundle: ProductionReviewBundle.nullable(),
}).strict();
export const ProductionPlan = z.object({
  plan_id: z.string(), project_id: z.string(), recipe_id: z.string(), parent_plan_id: z.string().nullable(),
  mode: z.enum(["demo", "production"]), status: z.enum(["running", "waiting_review", "canceling", "blocked", "succeeded", "failed", "canceled"]),
  source_refs: z.array(ProductionAssetRef), stages: z.array(ProductionStage), created_at: z.string(), updated_at: z.string(),
}).strict();
export type ProductionPlan = z.infer<typeof ProductionPlan>;
/** GET /projects/:projectId/production-plans: every plan of one project (newest first as the Runtime orders them). */
export const ProductionPlanList = z.object({ plans: z.array(ProductionPlan) }).strict();
export type ProductionPlanList = z.infer<typeof ProductionPlanList>;
export const ProductionReviewDecision = z.object({
  input_digest: z.string().regex(/^[a-f0-9]{64}$/), decision: z.enum(["approve", "reject"]),
  reviewer: z.object({ kind: z.enum(["agent", "human", "system"]), identity: z.string().min(1), model: z.string().optional() }).strict(),
  reason: z.string().min(1), evidence_refs: z.array(ProductionAssetRef).min(1).max(100),
  /** The authorization basis for the paid node stages this approval releases (server-side paid gate, P2). Ignored when no paid stage follows;
   * `reviewer.kind` is never trusted as consent. */
  paid_authorization: PaidReviewAuthorization.optional(),
}).strict();
export type ProductionReviewDecision = z.infer<typeof ProductionReviewDecision>;

/**
 * The user's decision on the page (docs/product-spec.md 6.3): `POST /production-plans/:planId/stages/:stageId/review` needs the web credential
 * (api/human-only.ts). The Runtime fills in who decided (the fixed page identity) and which evidence the decision covers (the stage's own review bundle),
 * so the body carries only the decision: a reviewer or evidence_refs in the body is refused. A rejection needs a reason.
 */
export const ProductionPlanPageReview = z.object({
  input_digest: z.string().regex(/^[a-f0-9]{64}$/),
  decision: z.enum(["approve", "reject"]),
  reason: z.string().trim().min(1).max(2000).optional(),
  /** Needed only when approving releases a paid cloud stage and the paid gate for its domain is in enforce mode. */
  paid_authorization: PaidReviewAuthorization.optional(),
}).strict().superRefine((value, ctx) => {
  if (value.decision === "reject" && !value.reason) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["reason"], message: "退回必须写原因" });
});
export type ProductionPlanPageReview = z.input<typeof ProductionPlanPageReview>;

/** A node stage the approval releases: what runs next and whether it is paid. */
export const ProductionReviewRelease = z.object({
  stage_id: z.string(), capability_id: z.string(), node_id: z.string(), status: ProductionStage.shape.status,
  /** The frozen node (type, configuration and parameters, i.e. the prompt) that will run, exactly as the plan froze it. */
  frozen_node: z.record(z.string(), z.unknown()).nullable(),
  paid: z.boolean(), paid_submissions: z.number().int().nonnegative(),
  domain: z.string().nullable(), target_key: z.string().nullable(),
  /** The paid gate mode of the domain: audit records only, enforce refuses without an authorization, off does not gate. null = not paid or not gated. */
  gate_mode: z.enum(["off", "audit", "enforce"]).nullable(),
}).strict();
export type ProductionReviewRelease = z.infer<typeof ProductionReviewRelease>;

/** `GET /production-plans/:planId/stages/:stageId/review-card`: everything the page shows next to the 通过 / 退回 buttons. */
export const ProductionReviewCard = z.object({
  schema: z.literal("acp-production-review-card-v1"),
  plan_id: z.string(), project_id: z.string(), recipe_id: z.string(), mode: z.enum(["demo", "production"]), plan_status: ProductionPlan.shape.status,
  stage_id: z.string(), scope: ProductionReviewScope, scope_label: z.string(), attempt: z.number().int().positive(), stage_status: ProductionStage.shape.status,
  /** The digest the decision must carry; null until the stage is waiting for review. */
  input_digest: z.string().nullable(),
  can_decide: z.boolean(), cannot_decide_reason: z.string().nullable(),
  sources: z.array(ProductionAssetRef), candidates: z.array(ProductionAssetRef),
  /** The stages this review sits behind, with what they produced. */
  upstream: z.array(z.object({ stage_id: z.string(), capability_id: z.string(), status: ProductionStage.shape.status, outputs: z.record(z.string(), ProductionAssetRef) }).strict()),
  releases: z.array(ProductionReviewRelease),
  cost: z.object({
    paid_submissions: z.number().int().nonnegative(),
    /** RunningHub coins: no quote exists for a plan stage, so this stays null; the page shows the submission count and the actual coins used afterwards. */
    estimate_coins: z.number().nonnegative().nullable(),
    note: z.string(),
  }).strict(),
  effects: z.object({ approve: z.string(), reject: z.string() }).strict(),
}).strict();
export type ProductionReviewCard = z.infer<typeof ProductionReviewCard>;
