import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { PlatformError, ProductionEvaluationRequest, ProductionEvaluationResult } from "@acp/contract";
import { evaluateProductionQualityGate, evaluationHash, type ProductionEvaluationContext } from "./gate.ts";

export interface ProductionEvaluationLoader {
  /** Resolve a LOCKED plan, current artifact bytes, verified source/evidence receipts,
   * persistent capability grants, independently authorized human/policy approvals
   * and version-scoped exceptions. No default M3 grants or automatic human events.
   * The loader must verify actual reference bytes against the frozen plan too. */
  load(request: ProductionEvaluationRequest): Promise<ProductionEvaluationContext> | ProductionEvaluationContext;
}
export type StoredProductionEvaluation = { request_hash: string; closure_hash: string; result: ProductionEvaluationResult };
export interface ProductionEvaluationRepository {
  findByKey(projectId: string, key: string): StoredProductionEvaluation | undefined;
  get(runId: string, projectId: string): StoredProductionEvaluation | undefined;
  insert(request: ProductionEvaluationRequest, value: StoredProductionEvaluation): StoredProductionEvaluation;
}

/** Persistence only. The application migration owns the table; constructing this
 * repository never creates a business table or changes an existing schema. */
export class SqliteProductionEvaluationRepository implements ProductionEvaluationRepository {
  constructor(private readonly db: DatabaseSync) {}
  private decode(row: unknown): StoredProductionEvaluation | undefined {
    if (!row) return undefined;
    const record = row as { request_hash: string; closure_hash: string; result_json: string };
    const result = ProductionEvaluationResult.parse(JSON.parse(record.result_json));
    if (result.gate.closure_sha256 !== record.closure_hash) throw new PlatformError("VALIDATION_FAILED", "持久评测闭包不一致", "审计记录完整性。", 409);
    return { request_hash: record.request_hash, closure_hash: record.closure_hash, result };
  }
  findByKey(projectId: string, key: string): StoredProductionEvaluation | undefined { return this.decode(this.db.prepare("SELECT request_hash,closure_hash,result_json FROM production_evaluations WHERE project_id=? AND idempotency_key=?").get(projectId, key)); }
  get(runId: string, projectId: string): StoredProductionEvaluation | undefined { return this.decode(this.db.prepare("SELECT request_hash,closure_hash,result_json FROM production_evaluations WHERE run_id=? AND project_id=?").get(runId, projectId)); }
  insert(request: ProductionEvaluationRequest, value: StoredProductionEvaluation): StoredProductionEvaluation {
    const r = value.result;
    this.db.prepare("INSERT INTO production_evaluations(run_id,project_id,idempotency_key,request_hash,closure_hash,result_json,created_at) VALUES(?,?,?,?,?,?,?) ON CONFLICT(project_id,idempotency_key) DO NOTHING").run(r.run_id, r.project_id, request.idempotency_key, value.request_hash, value.closure_hash, JSON.stringify(r), r.created_at);
    const saved = this.findByKey(request.project_id, request.idempotency_key);
    if (!saved) throw new Error("评测记录提交失败");
    return saved;
  }
}

export class ProductionEvaluationService {
  constructor(private readonly repository: ProductionEvaluationRepository, private readonly loader: ProductionEvaluationLoader, private readonly clock: () => string = () => new Date().toISOString()) {}
  async run(input: ProductionEvaluationRequest): Promise<ProductionEvaluationResult> {
    const request = ProductionEvaluationRequest.parse(input);
    const context = await this.loader.load(request);
    if (context.plan.project_id !== request.project_id || context.plan.plan_id !== request.plan_id || context.artifact.project_id !== request.project_id || context.artifact.material_id !== request.artifact_material_id || context.artifact.revision !== request.artifact_revision) throw new PlatformError("VALIDATION_FAILED", "可信加载结果与请求身份不一致", "重新选择确切项目/计划/产物版本。", 422);
    if (evaluationHash(context.receipts.map(r => r.receipt_material_id).sort()) !== evaluationHash([...request.receipt_material_ids].sort())) throw new PlatformError("VALIDATION_FAILED", "可信加载回执集合与请求不一致", "使用实际回执素材集合，未知能力不生成伪回执。", 422);
    const now = this.clock();
    const gate = evaluateProductionQualityGate(context, now);
    const requestHash = evaluationHash({ ...request, receipt_material_ids: [...request.receipt_material_ids].sort() });
    const existing = this.repository.findByKey(request.project_id, request.idempotency_key);
    const ensureSame = (saved: StoredProductionEvaluation): ProductionEvaluationResult => {
      if (saved.request_hash !== requestHash || saved.closure_hash !== gate.closure_sha256) throw new PlatformError("GRAPH_CONFLICT", "幂等评测的请求或可信闭包已变化", "使用新的幂等键重评，旧版结论不会被覆盖。", 409);
      return saved.result;
    };
    if (existing) return ensureSame(existing);
    const result = ProductionEvaluationResult.parse({ schema: "production-evaluation-run-v1", run_id: `evaluation_${randomUUID()}`, project_id: request.project_id, created_at: now, execution_status: "succeeded", request, plan: context.plan, artifact: context.artifact, receipts: context.receipts.map(r => r.receipt), gate });
    return ensureSame(this.repository.insert(request, { request_hash: requestHash, closure_hash: gate.closure_sha256, result }));
  }
  inspect(projectId: string, runId: string): ProductionEvaluationResult {
    const saved = this.repository.get(runId, projectId);
    if (!saved) throw new PlatformError("TASK_NOT_FOUND", "评测运行不存在或不属于此项目", "使用本项目返回的run_id。", 404);
    // Historical snapshots only; consumers must re-evaluate the current closure to release.
    return saved.result;
  }
  /** Production consumers must use this rather than historical inspect(). */
  async requireCurrentAccepted(projectId: string, runId: string): Promise<ProductionEvaluationResult> {
    const snapshot = this.inspect(projectId, runId);
    const context = await this.loader.load(snapshot.request);
    const current = evaluateProductionQualityGate(context, this.clock());
    if (current.closure_sha256 !== snapshot.gate.closure_sha256 || current.decision !== "accepted" || snapshot.gate.decision !== "accepted") throw new PlatformError("GRAPH_CONFLICT", "正式放行闭包已失效或尚未通过", "先以新幂等键重评当前确切产物版本。", 409);
    return snapshot;
  }
}
