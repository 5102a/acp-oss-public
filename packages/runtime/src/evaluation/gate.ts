import { createHash } from "node:crypto";
import {
  ProductionEvaluationPlan, ProductionEvaluationArtifact, ProductionEvaluationReceipt,
  ProductionEvaluationGrant, ProductionEvaluationException, ProductionEvaluationApproval,
  ProductionEvaluationGateDecision,
  PlatformError, authorizationExpired,
} from "@acp/contract";

/** The loader has verified actual source runs and every referenced evidence byte.
 * This internal type is not accepted by any HTTP endpoint. Never wrap caller JSON in it. */
export type VerifiedEvaluationReceipt = {
  receipt_material_id: string;
  /** Fact supplied by the executed adapter, never the model's JSON declaration. */
  origin_kind?: "code_validator" | "semantic_review";
  receipt: ProductionEvaluationReceipt;
  provenance_sha256: string;
  verified_evidence_ids: string[];
};
export type ProductionEvaluationContext = {
  /** Additional immutable authority snapshot (e.g. current locked ACP baseline).
   * The production Runtime loader always supplies this; pure test contexts may omit it. */
  authority_context_sha256?: string;
  plan: ProductionEvaluationPlan;
  artifact: ProductionEvaluationArtifact;
  artifact_bytes: Uint8Array;
  receipts: VerifiedEvaluationReceipt[];
  grants: ProductionEvaluationGrant[];
  exceptions: ProductionEvaluationException[];
  approvals: ProductionEvaluationApproval[];
};

/** Canonical JSON hashes bind full snapshots, not mutable IDs or summaries. */
export function evaluationCanonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(evaluationCanonicalJson).join(",")}]`;
  const object = value as Record<string, unknown>;
  return `{${Object.keys(object).sort().map(key => `${JSON.stringify(key)}:${evaluationCanonicalJson(object[key])}`).join(",")}}`;
}
export function evaluationHash(value: unknown): string { return createHash("sha256").update(evaluationCanonicalJson(value)).digest("hex"); }
const byId = <T>(items: T[], id: (item: T) => string): T[] => [...items].sort((a, b) => id(a).localeCompare(id(b), "en"));

/** New production SOP requires explicit code/semantic routing. General historical
 * plans remain parseable but cannot silently opt out of the production policy. */
export function assertSopEvaluationPlan(input: ProductionEvaluationPlan): ProductionEvaluationPlan {
  const plan = ProductionEvaluationPlan.parse(input);
  if (plan.dimensions.some(d => !d.validation_kind)) throw new PlatformError("VALIDATION_FAILED", "正式SOP评测计划每维必须声明code或semantic校验类型", "程序化规则由真实代码校验；语义项配置独立初审及交叉复审。", 422);
  if (plan.dimensions.some(d => d.validation_kind === "semantic" && !d.required)) throw new PlatformError("VALIDATION_FAILED", "正式SOP计划中的语义校验必须执行初审及交叉复审，不能声明optional逃逸", "非必需审美建议单独保存为observations。", 422);
  return plan;
}

/** Pure decision function. No grants are invented and no legacy score is translated. */
export function evaluateProductionQualityGate(context: ProductionEvaluationContext, now: string): ProductionEvaluationGateDecision {
  const plan = ProductionEvaluationPlan.parse(context.plan);
  const artifact = ProductionEvaluationArtifact.parse(context.artifact);
  const receipts = byId(context.receipts.map(r => ({ ...r, receipt: ProductionEvaluationReceipt.parse(r.receipt) })), r => r.receipt.receipt_id);
  const grants = byId(context.grants.map(g => ProductionEvaluationGrant.parse(g)), g => g.grant_id);
  const exceptions = byId(context.exceptions.map(e => ProductionEvaluationException.parse(e)), e => e.exception_id);
  const approvals = byId(context.approvals.map(a => ProductionEvaluationApproval.parse(a)), a => a.approval_id);
  const planHash = evaluationHash(plan);
  const actualHash = createHash("sha256").update(context.artifact_bytes).digest("hex");
  const instant = Date.parse(now);
  if (!Number.isFinite(instant)) throw new Error("门禁时间必须有效");
  const effectiveAuthorities = {
    grants: grants.filter(g => !g.revoked && !authorizationExpired(g.expires_at,instant)).map(g => g.grant_id),
    exceptions: exceptions.filter(e => !e.revoked && !authorizationExpired(e.expires_at,instant)).map(e => e.exception_id),
    approvals: approvals.filter(a => !a.revoked && Date.parse(a.approved_at) <= instant).map(a => a.approval_id),
  };
  const closureHash = evaluationHash({ plan, artifact, actualHash, receipts, grants, exceptions, approvals, effectiveAuthorities, authority_context_sha256: context.authority_context_sha256 ?? null });
  const reasons: ProductionEvaluationGateDecision["reasons"] = [];
  const basis = new Set<ProductionEvaluationGateDecision["acceptance_basis"][number]>();
  const usedExceptions = new Set<string>();
  const flags = { blocked: false, unknown: false, regenerate: false, repair: false };
  const add = (kind: keyof typeof flags, dimension: string | null, code: string, detail: string) => { flags[kind] = true; reasons.push({ dimension_id: dimension, code, detail }); };
  if (actualHash !== artifact.sha256 || artifact.project_id !== plan.project_id) add("blocked", null, "artifact_identity_mismatch", "实际产物bytes、版本身份或项目与计划不匹配");
  if (new Set(receipts.map(r => r.receipt.receipt_id)).size !== receipts.length) add("blocked", null, "duplicate_receipt", "回执ID重复");
  if (new Set(grants.map(g => g.grant_id)).size !== grants.length || new Set(exceptions.map(e => e.exception_id)).size !== exceptions.length || new Set(approvals.map(a => a.approval_id)).size !== approvals.length) add("blocked", null, "duplicate_authority", "授权快照ID重复");
  const valid = new Map<string, ProductionEvaluationReceipt[]>();
  // Coverage controls positive release evidence, never whether an already
  // authenticated observed defect is allowed to disappear.
  const observed = new Map<string, ProductionEvaluationReceipt[]>();
  for (const verified of receipts) {
    const r = verified.receipt;
    const d = plan.dimensions.find(x => x.dimension_id === r.dimension_id);
    if (!d || evaluationHash(r.artifact) !== evaluationHash(artifact) || r.plan_sha256 !== planHash || r.domain_id !== d.domain_id || r.rubric_version !== d.rubric_version) { add("blocked", r.dimension_id, "receipt_binding_mismatch", "回执未绑定确切产物、计划、维度域及rubric版本"); continue; }
    if (!/^[a-f0-9]{64}$/.test(verified.provenance_sha256) || !r.evidence.length || r.evidence.some(e => !verified.verified_evidence_ids.includes(e.evidence_id))) { add("blocked", r.dimension_id, "unverified_evidence", "回执来源或证据bytes未经可信loader验证"); continue; }
    if (evaluationHash(byId(r.references, x => x.reference_id)) !== evaluationHash(byId(d.references, x => x.reference_id))) { add("blocked", r.dimension_id, "reference_mismatch", "回执参考版本与冻结计划不一致"); continue; }
    if (!d.allowed_sources.includes(r.source) || !d.method_groups.some(g => g.alternatives.includes(r.method_id))) { add("blocked", r.dimension_id, "source_not_planned", "来源或方法未在计划授权"); continue; }
    if (d.validation_kind && r.validation_kind !== d.validation_kind) { add("blocked", r.dimension_id, "validation_kind_mismatch", "代码校验不能由语义/模型意见替代；实际回执类型必须与计划相同"); continue; }
    if (d.validation_kind && !verified.origin_kind) { add("unknown", r.dimension_id, "execution_kind_unverified", "实际执行器未提供code/semantic来源事实，不能相信模型自报校验类型"); continue; }
    if (d.validation_kind && verified.origin_kind !== (d.validation_kind === "code" ? "code_validator" : "semantic_review")) { add("blocked", r.dimension_id, "execution_kind_mismatch", "实际执行来源与计划类型不一致，LLM Judge不能作为代码校验器"); continue; }
    if (d.review_protocol && ![d.review_protocol.primary, d.review_protocol.cross].some(role => role.method_id === r.method_id && role.reviewer_role === r.reviewer_role)) { add("blocked", r.dimension_id, "review_role_mismatch", "语义回执的方法/实际角色不符合冻结初审及交叉复审协议"); continue; }
    const grant = grants.find(g => g.project_id === plan.project_id && g.dimension_id === d.dimension_id && g.domain_id === d.domain_id && g.method_id === r.method_id && g.source === r.source && g.source_id === r.source_id && g.source_version === r.source_version && g.policy_version === plan.policy_version && (!d.validation_kind || (g.validation_kind === d.validation_kind && (d.validation_kind !== "semantic" || g.reviewer_role === r.reviewer_role))) && g.authority === "release_authorized" && !g.revoked && !authorizationExpired(g.expires_at,instant) && (!g.artifact_sha256 || g.artifact_sha256 === artifact.sha256));
    if (!grant || (r.source === "certified_evaluator" && grant.maturity !== "M3") || (r.source !== "certified_evaluator" && grant.artifact_sha256 !== artifact.sha256)) { add("unknown", r.dimension_id, "source_not_release_authorized", "缺少该域/版本正式权限；M0/M1/M2意见不能替代放行回执"); continue; }
    if (r.source === "project_creative_policy" && (!d.creative_soft || d.hard || plan.review_mode === "strict_human")) { add("blocked", r.dimension_id, "creative_policy_forbidden", "创意政策不能代替硬约束或严格真人审核"); continue; }
    if (r.state !== "judged") continue;
    observed.set(d.dimension_id, [...(observed.get(d.dimension_id) ?? []), r]);
    if (d.coverage_requirements.some(id => !r.coverage.includes(id))) continue;
    valid.set(d.dimension_id, [...(valid.get(d.dimension_id) ?? []), r]);
  }
  // Optional means no mandatory measurement; it never waives a known blocker.
  for (const d of plan.dimensions) {
    for (const r of observed.get(d.dimension_id) ?? []) {
      if (r.score === 1 || r.severity === "P0" || r.issues.some(i => i.severity === "P0")) { add(d.validation_kind === "code" ? "blocked" : "regenerate", d.dimension_id, d.validation_kind === "code" ? "code_validation_failed" : "unusable_or_p0", r.reason); continue; }
      if (r.score === 2 || r.issues.some(i => i.blocking)) {
        const exception = !d.hard && d.validation_kind !== "code" && r.score === 2 ? exceptions.find(e => !e.revoked && !authorizationExpired(e.expires_at,instant) && e.project_id === plan.project_id && e.artifact_sha256 === artifact.sha256 && e.plan_sha256 === planHash && e.dimension_id === d.dimension_id && e.receipt_id === r.receipt_id && e.issue_ids.length === r.issues.length && r.issues.every(i => e.issue_ids.includes(i.issue_id)) && approvals.some(a => a.approval_id === e.approval_record_id && a.approved_by === e.approved_by && !a.revoked && a.project_id === plan.project_id && a.artifact_sha256 === artifact.sha256 && a.plan_sha256 === planHash && Date.parse(a.approved_at) <= instant)) : undefined;
        if (!exception) { add("repair", d.dimension_id, "repair_not_closed", "2分保持原值，必须返修复检或取得确切版本软规则例外"); continue; }
        basis.add("approved_exception"); usedExceptions.add(exception.exception_id);
      }
    }
  }
  for (const d of plan.dimensions.filter(d => d.required)) {
    const judged = valid.get(d.dimension_id) ?? [];
    if (d.validation_kind === "semantic" && d.review_protocol) {
      const protocol = d.review_protocol;
      const matches = (r: ProductionEvaluationReceipt, role: typeof protocol.primary) => r.method_id === role.method_id && r.reviewer_role === role.reviewer_role;
      const primary = judged.filter(r => matches(r, protocol.primary));
      const cross = judged.filter(r => matches(r, protocol.cross));
      const observedCross = (observed.get(d.dimension_id) ?? []).filter(r => matches(r, protocol.cross));
      if (observedCross.some(r => r.score !== 3 || r.issues.some(i => i.blocking || i.severity === "P0"))) add("unknown", d.dimension_id, "semantic_user_arbitration_required", "交叉复审仍存在问题，等待真实用户仲裁，系统不能自行消除缺陷");
      if (!primary.length || !cross.length) { add("unknown", d.dimension_id, "semantic_review_missing", "语义内容必须具有实际初审和独立交叉复审的完整回执"); continue; }
      const provenance = (r: ProductionEvaluationReceipt) => receipts.find(v => v.receipt.receipt_id === r.receipt_id)!.provenance_sha256;
      if (primary.some(p => cross.some(c => p.source_id === c.source_id || provenance(p) === provenance(c)))) { add("unknown", d.dimension_id, "semantic_reviews_not_independent", "初审与复审须为不同实际来源及执行来源，不能同一角色改名自审"); continue; }
      if (new Set([...primary, ...cross].map(r => r.score)).size > 1) add("unknown", d.dimension_id, "semantic_user_arbitration_required", "初审与独立复审档位存在分歧，等待真实用户仲裁");
    }
    if (d.method_groups.some(group => !judged.some(r => group.alternatives.includes(r.method_id)))) { add("unknown", d.dimension_id, "required_method_or_coverage_missing", "必需方法组没有完整覆盖的有效判定（缺失/超域/待复核不能放行）"); continue; }
    if (plan.review_mode === "strict_human" && d.validation_kind !== "code" && !judged.some(r => r.source === "authorized_human_review")) { add("unknown", d.dimension_id, "human_review_required", "严格真人模式需要实际授权真人回执"); continue; }
    for (const r of judged) {
      if (d.quality_targets.some(target => !r.quality_targets_met.includes(target))) { add("unknown", d.dimension_id, "quality_target_not_met", "锁定质量目标尚未全部满足"); continue; }
      basis.add(r.source === "certified_evaluator" ? "certification" : r.source === "authorized_human_review" ? "authorized_human_review" : "policy_acceptance");
    }
  }
  for (const requirement of plan.required_approvals) if (!approvals.some(a => a.requirement_id === requirement && !a.revoked && a.project_id === plan.project_id && a.artifact_sha256 === artifact.sha256 && a.plan_sha256 === planHash && Date.parse(a.approved_at) <= instant)) add("blocked", null, "independent_approval_missing", `独立批准未满足：${requirement}`);
  const decision = flags.blocked ? "blocked" : flags.unknown ? "awaiting_review" : flags.regenerate ? "regenerate_required" : flags.repair ? "repair_required" : "accepted";
  return ProductionEvaluationGateDecision.parse({ schema: "production-evaluation-gate-v1", artifact, plan_sha256: planHash, closure_sha256: closureHash, decision, acceptance_basis: decision === "accepted" ? [...basis].sort() : [], reasons, receipt_ids: receipts.map(r => r.receipt.receipt_id), exception_ids: [...usedExceptions].sort() });
}
