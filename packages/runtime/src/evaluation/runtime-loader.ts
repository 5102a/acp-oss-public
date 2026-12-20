import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  PlatformError, ProductionEvaluationPlan, ProductionEvaluationRegistry, ProductionEvaluationGrant,
  ProductionEvaluationException, ProductionEvaluationApproval,
  type ProductionEvaluationArtifactBinding, type ProductionEvaluationRequest,
  type MaterialDescriptor, type Project, type ProjectBaseline,
} from "@acp/contract";
import { evaluationHash, type ProductionEvaluationContext } from "./gate.ts";
import { loadVerifiedGraphEvaluationReceipt, type GraphEvaluationSourceReader } from "./graph-provenance.ts";
import type { ProductionEvaluationLoader } from "./service.ts";

export const EMPTY_PRODUCTION_EVALUATION_REGISTRY: ProductionEvaluationRegistry = {
  schema: "production-evaluation-registry-v1", plans: [], artifact_bindings: [], grants: [], exceptions: [], approvals: [],
};
export interface ProductionEvaluationRuntimeReader {
  getProject(projectId: string): Project;
  getCurrentBaseline(projectId: string): ProjectBaseline;
  getMaterialV2(id: string): MaterialDescriptor;
  readMaterialV2Bytes(id: string): { bytes: Buffer; mime: string };
}
/** Implementations resolve genuine persisted capability certification/review events.
 * A registry JSON object is NOT such an implementation. Never synthesize human
 * events or M3 grants from local configuration. Default readers return no facts. */
export interface ProductionEvaluationAuthorityReader {
  resolveGrant(recordId: string): ProductionEvaluationGrant | undefined;
  resolveException(recordId: string): ProductionEvaluationException | undefined;
  resolveApproval(recordId: string): ProductionEvaluationApproval | undefined;
  readEvaluatorVersion(nodeRunId: string): string | undefined;
}
export const EMPTY_PRODUCTION_EVALUATION_AUTHORITY: ProductionEvaluationAuthorityReader = {
  resolveGrant: () => undefined, resolveException: () => undefined, resolveApproval: () => undefined, readEvaluatorVersion: () => undefined,
};

/** Real CAS/SQLite loader. All operations are read-only and fail closed. */
export class RuntimeProductionEvaluationLoader implements ProductionEvaluationLoader {
  constructor(
    private readonly runtime: ProductionEvaluationRuntimeReader,
    private readonly store: { db: DatabaseSync },
    private readonly registryProvider: () => ProductionEvaluationRegistry = () => EMPTY_PRODUCTION_EVALUATION_REGISTRY,
    private readonly authority: ProductionEvaluationAuthorityReader = EMPTY_PRODUCTION_EVALUATION_AUTHORITY,
  ) {}
  lookupBinding(projectId: string, planId: string, artifactSha256: string, productionSource?: { run_id: string; stage: string; material_id: string }): ProductionEvaluationArtifactBinding | undefined {
    const registry = ProductionEvaluationRegistry.parse(this.registryProvider());
    const matches = registry.artifact_bindings.filter(b => b.project_id === projectId && b.plan_id === planId && b.artifact_sha256 === artifactSha256 && (!productionSource || (b.production_source?.run_id === productionSource.run_id && b.production_source.stage === productionSource.stage && b.production_source.material_id === productionSource.material_id)));
    // Equal bytes do not establish execution identity. Ambiguous aliases never select the first entry.
    return matches.length === 1 ? matches[0] : undefined;
  }
  private readMaterial(id: string, projectId: string) {
    const descriptor = this.runtime.getMaterialV2(id);
    const content = this.runtime.readMaterialV2Bytes(id);
    const hash = createHash("sha256").update(content.bytes).digest("hex");
    if (descriptor.material_id !== id || descriptor.project_id !== projectId || descriptor.sha256 !== hash || descriptor.mime_type !== content.mime || descriptor.size_bytes !== content.bytes.length) throw new PlatformError("VALIDATION_FAILED", "CAS素材bytes/身份/项目与登记记录不一致", "核验本项目真实素材和内容哈希。", 422);
    return { descriptor, bytes: content.bytes, sha256: hash };
  }
  load(request: ProductionEvaluationRequest): ProductionEvaluationContext {
    const registry = ProductionEvaluationRegistry.parse(this.registryProvider());
    const project = this.runtime.getProject(request.project_id);
    if (project.project_id !== request.project_id || project.status !== "active") throw new PlatformError("TASK_NOT_RUNNABLE", "评测项目不是active", "恢复项目后再评测。", 409);
    const entry = registry.plans.find(p => p.project_id === request.project_id && p.plan_id === request.plan_id);
    if (!entry) throw new PlatformError("ADAPTER_UNAVAILABLE", "没有登记此项目的冻结评测计划", "管理员登记真实CAS计划索引；默认不会授予评测权限。", 503);
    const baseline = this.runtime.getCurrentBaseline(request.project_id);
    if (!baseline.locked || baseline.project_id !== request.project_id || baseline.baseline_id !== entry.baseline_id || evaluationHash(baseline) !== entry.baseline_sha256) throw new PlatformError("GRAPH_CONFLICT", "当前锁定基线与评测计划冻结索引不一致", "对新基线冻结新评测计划，不能使用历史放行。", 409);
    const planMaterial = this.readMaterial(entry.plan_material_id, request.project_id);
    if (planMaterial.descriptor.mime_type !== "application/vnd.acp.production-evaluation-plan+json" || planMaterial.sha256 !== entry.plan_sha256) throw new PlatformError("VALIDATION_FAILED", "评测计划MIME或实际SHA与冻结索引不一致", "登记不可变计划素材的实际SHA。", 422);
    let plan: ProductionEvaluationPlan;
    try { plan = ProductionEvaluationPlan.parse(JSON.parse(planMaterial.bytes.toString("utf8"))); }
    catch { throw new PlatformError("VALIDATION_FAILED", "冻结计划不符合严格逐维契约", "使用production-evaluation-plan-v1。", 422); }
    if (plan.project_id !== request.project_id || plan.plan_id !== request.plan_id) throw new PlatformError("VALIDATION_FAILED", "计划JSON身份与索引不一致", "检查计划所属项目。", 422);
    const candidate = this.readMaterial(request.artifact_material_id, request.project_id);
    const revision = candidate.descriptor.metadata_json.production_artifact_revision ?? candidate.descriptor.metadata_json.artifact_revision ?? candidate.descriptor.metadata_json.revision ?? 1;
    if (revision !== request.artifact_revision) throw new PlatformError("GRAPH_CONFLICT", "请求产物revision与当前CAS登记不一致", "使用确切素材版本。", 409);
    const artifact = { project_id: request.project_id, material_id: request.artifact_material_id, revision: request.artifact_revision, sha256: candidate.sha256 };
    for (const dimension of plan.dimensions) for (const reference of dimension.references) {
      // In this v1 implementation reference_id is a project-owned CAS material ID.
      const actual = this.readMaterial(reference.reference_id, request.project_id);
      if (actual.sha256 !== reference.sha256) throw new PlatformError("GRAPH_CONFLICT", "参考素材与冻结计划SHA不一致", "重评当前参考版本，不回写历史结论。", 409);
    }
    const sourceReader: GraphEvaluationSourceReader = {
      readMaterial: id => { const m = this.readMaterial(id, request.project_id); return { material_id: id, project_id: request.project_id, mime_type: m.descriptor.mime_type, bytes: m.bytes, metadata: m.descriptor.metadata_json }; },
      readNodeRun: id => this.store.db.prepare("SELECT node_run_id,project_id,node_id,status,inputs_json,outputs_json FROM graph_node_runs WHERE node_run_id=?").get(id) as ReturnType<GraphEvaluationSourceReader["readNodeRun"]>,
      readNode: (projectId, nodeId) => {
        const row = this.store.db.prepare("SELECT r.graph_json FROM graph_revisions r JOIN project_graphs p ON p.project_id=r.project_id AND p.current_revision=r.revision WHERE p.project_id=?").get(projectId) as { graph_json: string } | undefined;
        if (!row) return undefined;
        const graph = JSON.parse(row.graph_json) as { nodes: Array<{ id: string; kind: string; params: Record<string, unknown> }> };
        return graph.nodes.find(n => n.id === nodeId);
      },
      readEvaluatorVersion: id => this.authority.readEvaluatorVersion(id),
    };
    const receipts = request.receipt_material_ids.map(id => loadVerifiedGraphEvaluationReceipt(sourceReader, artifact, id));
    const planHash = evaluationHash(plan);
    const grants = registry.grants.flatMap(index => { const record = this.authority.resolveGrant(index.record_id); return record ? [ProductionEvaluationGrant.parse(record)] : []; }).filter(g => g.project_id === request.project_id && plan.dimensions.some(d => d.dimension_id === g.dimension_id && d.domain_id === g.domain_id) && (!g.artifact_sha256 || g.artifact_sha256 === artifact.sha256));
    const exceptions = registry.exceptions.flatMap(index => { const record = this.authority.resolveException(index.record_id); return record ? [ProductionEvaluationException.parse(record)] : []; }).filter(e => e.project_id === request.project_id && e.artifact_sha256 === artifact.sha256 && e.plan_sha256 === planHash);
    const approvals = registry.approvals.flatMap(index => { const record = this.authority.resolveApproval(index.record_id); return record ? [ProductionEvaluationApproval.parse(record)] : []; }).filter(a => a.project_id === request.project_id && a.artifact_sha256 === artifact.sha256 && a.plan_sha256 === planHash);
    return { authority_context_sha256: evaluationHash({ baseline, plan_index: entry }), plan, artifact, artifact_bytes: candidate.bytes, receipts, grants, exceptions, approvals };
  }
}
