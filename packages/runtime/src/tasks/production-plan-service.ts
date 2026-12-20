import { createHash, randomUUID } from "node:crypto";
import { dirname } from "node:path";
import { CreateProductionPlan, ProductionPlan, ProductionPlanPageReview, ProductionReviewCard, ProductionReviewDecision, PlatformError, authorizationExpired, type ProductionAssetRef } from "@acp/contract";
import type { RuntimeService } from "../store.ts";
import type { GraphJobService, GraphJobView } from "../graph-job-service.ts";
import type { GraphNodeExecutor } from "../graph-node-executor.ts";
import { GraphService } from "../graph-service.ts";
import { assertPlanMusicLyrics } from "../music/lyrics-fidelity-service.ts";
import { assertHistoryNotExecuted } from "../music/song-import-history.ts";
import { assertRuntimeAcceptingNewWork } from "../runtime-maintenance.ts";
import { classifyPaidNode, paidGateFor } from "../execution/paid-submission-gate.ts";
import { captureSkillOrigin, readSkillReceipt, skillReceipt } from "../agent/skill-provenance.ts";
import { snapshotHash } from "../execution/json-snapshot.ts";
import type { HumanIdentity, HumanIdentityProvider } from "../sop/service.ts";
import { LocalSopHumanIdentityProvider } from "../bootstrap/sop-human-identity.ts";

const now = () => new Date().toISOString();
const canonical = (value: unknown): string => JSON.stringify(value, (_key, item) => item && typeof item === "object" && !Array.isArray(item) ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item);
const hash = (value: unknown) => createHash("sha256").update(canonical(value)).digest("hex");
function fail(message: string): never { throw new PlatformError("GRAPH_CONFLICT", message, "核对固定版本、真实素材和审核依据。", 409); }
type PlanRow = { plan_id: string; project_id: string; recipe_id: string; parent_plan_id: string | null; request_hash: string; definition_json: string; status: ProductionPlan["status"]; created_at: string; updated_at: string };
type Stage = ProductionPlan["stages"][number];
type StageRow = { stage_id: string; definition_json: string; node_fingerprint: string | null; node_snapshot_json: string | null;
  status: Stage["status"]; attempt: number; job_id: string | null; input_digest: string | null; review_bundle_json: string | null; execution_snapshot_json: string | null; outputs_json: string; error: string | null };

/** The fixed identity the Runtime writes for a decision made on the page (the body never names a reviewer). */
export const PAGE_PLAN_REVIEWER = "user-web-production-plan";
const SCOPE_LABEL: Record<string, string> = { source: "来源审核", prompt: "提示词审核", shot: "镜头审核", pair: "镜头衔接审核", subtitle: "字幕审核", audio: "音频审核", final: "最终审核", delivery: "交付审核" };

/** Recipes whose final human gate is NOT a plan stage but song finalization (R2 in docs/music-gate-spec-w0-20261017.md): the commercial
 * finalize of the song requires a recorded human acceptance, so the plan stops at source review -> render and succeeds with the render. */
export const SONG_FINALIZATION_GATED_RECIPES: readonly string[] = ["music-produce-new-v2", "music-produce-revise-v2"];
/** The ONLY plan shape exempt from the final-review rule: an allowlisted recipe, production mode, exactly one `source` review and exactly one
 * `music.song` node that depends on it. Any other stage (extra node, extra review, wrong scope/capability) keeps the rule in force. */
export function isSongFinalizationGatedPlan(input: ReturnType<typeof CreateProductionPlan.parse>): boolean {
  if (!SONG_FINALIZATION_GATED_RECIPES.includes(input.recipe_id) || input.mode !== "production" || input.stages.length !== 2) return false;
  const reviews = input.stages.filter(stage => stage.kind === "review"), nodes = input.stages.filter(stage => stage.kind === "node");
  if (reviews.length !== 1 || nodes.length !== 1) return false;
  const [review] = reviews, [node] = nodes;
  return review!.scope === "source" && review!.depends_on.length === 0 && node!.capability_id === "music.song" && node!.depends_on.length === 1 && node!.depends_on[0] === review!.stage_id;
}

/** Durable orchestration owns intent and review snapshots; the original GraphJob owns execution. */
export class ProductionPlanService {
  private readonly store; private readonly graph; private readonly busy = new Set<string>(); private timer?: ReturnType<typeof setInterval>;
  constructor(private readonly runtime: RuntimeService, private readonly jobs?: GraphJobService, private readonly executor?: GraphNodeExecutor, private readonly identityProvider?: HumanIdentityProvider) { this.store = runtime.getStore(); this.graph = new GraphService(this.store); }
  private available() { return Boolean(this.store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='production_plans'").get()); }
  private ensure() { if (!this.available()) throw new PlatformError("ADAPTER_UNAVAILABLE", "制作计划存储未迁移", "应用版本化迁移0020。", 503); }
  private row(id: string): PlanRow { this.ensure(); const row = this.store.db.prepare("SELECT * FROM production_plans WHERE plan_id=?").get(id) as PlanRow | undefined; if (!row) throw new PlatformError("TASK_NOT_FOUND", "制作计划不存在", "使用有效plan_id。", 404); return row; }
  private rows(id: string) { return this.store.db.prepare("SELECT * FROM production_plan_stages WHERE plan_id=? ORDER BY rowid").all(id) as StageRow[]; }
  private event(id: string, type: string, payload: unknown) { const seq = (this.store.db.prepare("SELECT COALESCE(MAX(seq),0)+1 seq FROM production_plan_events WHERE plan_id=?").get(id) as { seq: number }).seq; this.store.db.prepare("INSERT INTO production_plan_events VALUES(?,?,?,?,?)").run(id, seq, type, JSON.stringify(payload), now()); }
  private verify(project: string, ref: ProductionAssetRef) {
    const descriptor = this.store.getMaterialV2(ref.material_id); if (!descriptor || descriptor.sha256 !== ref.sha256) fail(`素材 ${ref.role} SHA不匹配`);
    if (descriptor.project_id !== null && descriptor.project_id !== project) fail(`素材 ${ref.role} 属于其他项目`);
    let bytes: Buffer; try { bytes = this.runtime.readMaterialV2Bytes(ref.material_id).bytes; }
    catch { throw new PlatformError("ADAPTER_UNAVAILABLE", `素材 ${ref.role} 字节暂不可读取`, "恢复素材对象后继续原计划，不要重新提交任务。", 503); }
    if (bytes.length !== descriptor.size_bytes || createHash("sha256").update(bytes).digest("hex") !== ref.sha256) fail(`素材 ${ref.role} 实际内容不匹配`);
  }
  private configuration(project: string, nodeId: string): unknown {
    const graph = this.graph.getGraph(project), nodes: Record<string, unknown> = {}, edges: unknown[] = [], visited = new Set<string>();
    const visit = (id: string) => {
      if (visited.has(id)) return; visited.add(id);
      const node = graph.nodes.find(entry => entry.id === id); if (!node) fail(`阶段节点 ${id} 不存在`);
      if (node.kind === "delivery" || node.type_id === "delivery.platform" || node.params.type_id === "delivery.platform") fail("自动制作计划禁止发布节点，正式发布由用户操作");
      nodes[id] = { kind: node.kind, type_id: node.type_id, config_version: node.config_version, config: node.config, params: node.params,
        ports: node.ports, material_id: node.kind === "material" ? node.material_id : undefined };
      for (const edge of graph.edges.filter(edge => edge.to_node === id).sort((a, b) => a.id.localeCompare(b.id))) { edges.push(edge); visit(edge.from_node); }
    };
    visit(nodeId); return { nodes, edges };
  }
  create(project: string, raw: CreateProductionPlan): ProductionPlan {
    this.ensure(); if (this.runtime.getProject(project).status !== "active") fail("项目不是活动状态");
    const input = CreateProductionPlan.parse(raw), digest = hash(input);
    const prior = this.store.db.prepare("SELECT * FROM production_plans WHERE project_id=? AND idempotency_key=?").get(project, input.idempotency_key) as PlanRow | undefined;
    if (prior) { if (prior.request_hash !== digest) fail("幂等键对应不同计划"); return this.get(prior.plan_id); }
    input.source_refs.forEach(ref => this.verify(project, ref));
    if (input.parent_plan_id && this.row(input.parent_plan_id).project_id !== project) fail("父计划项目不匹配");
    const ancestors = (stageId: string, seen = new Set<string>()): Set<string> => { const stage = input.stages.find(stage => stage.stage_id === stageId)!;
      for (const dep of stage.depends_on) if (!seen.has(dep)) { seen.add(dep); ancestors(dep, seen); } return seen; };
    for (const stage of input.stages.filter(stage => stage.kind === "node")) {
      if (!input.stages.some(review => review.kind === "review" && ["source", "prompt"].includes(review.scope ?? "") && ancestors(stage.stage_id).has(review.stage_id))) fail("执行节点必须依赖来源或提示词审核");
    }
    if (!isSongFinalizationGatedPlan(input) && !input.stages.some(stage => stage.kind === "review" && stage.scope === "final" && input.stages.filter(stage => stage.kind === "node").every(node => ancestors(stage.stage_id).has(node.stage_id)))) fail("计划缺少覆盖全部执行节点的最终审核");
    const snapshots = input.stages.map(stage => {
      if (/^delivery\.|^music\.release\.(?:submit|update|withdraw|publish)/.test(stage.capability_id)) fail("自动制作计划禁止发布能力");
      return stage.node_id ? this.configuration(project, stage.node_id) : null;
    });
    return this.store.transaction(() => {
      const old = this.store.db.prepare("SELECT * FROM production_plans WHERE project_id=? AND idempotency_key=?").get(project, input.idempotency_key) as PlanRow | undefined;
      if (old) { if (old.request_hash !== digest) fail("幂等键对应不同计划"); return this.get(old.plan_id); }
      const id = `plan_${randomUUID()}`, time = now();
      const skill = input.skill_source ? captureSkillOrigin(this.store, input.skill_source, "production-plan.advance") : undefined;
      this.store.db.prepare("INSERT INTO production_plans VALUES(?,?,?,?,?,?,?,?,?,?)").run(id, project, input.recipe_id, input.parent_plan_id ?? null, input.idempotency_key, digest, JSON.stringify(input), "running", time, time);
      input.stages.forEach((stage, index) => this.store.db.prepare("INSERT INTO production_plan_stages(plan_id,stage_id,definition_json,node_fingerprint,node_snapshot_json,status,updated_at) VALUES(?,?,?,?,?,?,?)")
        .run(id, stage.stage_id, JSON.stringify(stage), snapshots[index] ? hash(snapshots[index]) : null, snapshots[index] ? JSON.stringify(snapshots[index]) : null, "pending", time));
      if (skill) this.event(id, "skill_frozen", skillReceipt({ kind: "production_plan", id, project_id: project, operation_id: "production-plan.advance",
        request_sha256: digest, execution_sha256: snapshotHash(input) }, skill));
      this.event(id, "created", { mode: input.mode, request_hash: digest }); return this.get(id);
    });
  }
  get(id: string): ProductionPlan {
    const row = this.row(id), input = CreateProductionPlan.parse(JSON.parse(row.definition_json)), rows = this.rows(id);
    readSkillReceipt(this.store, { kind: "production_plan", id, project_id: row.project_id, operation_id: "production-plan.advance",
      request_sha256: row.request_hash, execution_sha256: snapshotHash(input) }, input.skill_source);
    if (hash(input) !== row.request_hash || rows.length !== input.stages.length || row.recipe_id !== input.recipe_id || row.parent_plan_id !== (input.parent_plan_id ?? null)) fail("制作计划快照已改变");
    rows.forEach((stage, index) => {
      if (canonical(JSON.parse(stage.definition_json)) !== canonical(input.stages[index])) fail("阶段定义与冻结计划不一致");
      if (stage.node_snapshot_json && hash(JSON.parse(stage.node_snapshot_json)) !== stage.node_fingerprint) fail("阶段节点快照已改变");
      if (input.stages[index]!.kind === "node" && !stage.node_snapshot_json) fail("执行节点缺少冻结配置");
      if (input.stages[index]!.kind === "review" && stage.status === "succeeded") {
        const record = this.store.db.prepare("SELECT review_json FROM production_plan_reviews WHERE plan_id=? AND stage_id=? AND attempt=? AND input_digest=? ORDER BY rowid DESC LIMIT 1")
          .get(id, stage.stage_id, stage.attempt, stage.input_digest) as { review_json: string } | undefined;
        if (!record || !stage.review_bundle_json || hash(JSON.parse(stage.review_bundle_json)) !== stage.input_digest) fail("成功审核阶段缺少匹配的原始审核记录");
        const review = ProductionReviewDecision.parse(JSON.parse(record.review_json));
        if (review.decision !== "approve" || (input.mode !== "demo" && ["final", "delivery"].includes(input.stages[index]!.scope ?? "") && review.reviewer.kind !== "human")) fail("审核记录不满足阶段门禁");
      }
    });
    return ProductionPlan.parse({ plan_id: id, project_id: row.project_id, recipe_id: row.recipe_id, parent_plan_id: row.parent_plan_id, mode: input.mode,
      status: row.status, source_refs: input.source_refs, stages: rows.map(stage => ({ definition: JSON.parse(stage.definition_json), status: stage.status, attempt: stage.attempt,
        job_id: stage.job_id, input_digest: stage.input_digest, review_bundle: stage.review_bundle_json ? JSON.parse(stage.review_bundle_json) : null,
        outputs: JSON.parse(stage.outputs_json), error: stage.error })), created_at: row.created_at, updated_at: row.updated_at });
  }
  list(project: string) { this.ensure(); this.runtime.requireProject(project); return (this.store.db.prepare("SELECT plan_id FROM production_plans WHERE project_id=? ORDER BY created_at").all(project) as { plan_id: string }[]).map(row => this.get(row.plan_id)); }
  private bundle(plan: ProductionPlan, stage: Stage) {
    const visited = new Set<string>(), dependencies: Record<string, unknown> = {}, candidates: ProductionAssetRef[] = [];
    const gather = (id: string) => { if (visited.has(id)) return; visited.add(id); const dep = plan.stages.find(entry => entry.definition.stage_id === id)!;
      dependencies[id] = { attempt: dep.attempt, outputs: dep.outputs, input_digest: dep.input_digest };
      Object.values(dep.outputs).forEach(ref => this.verify(plan.project_id, ref)); dep.definition.depends_on.forEach(gather); };
    stage.definition.depends_on.forEach(gather);
    const frontier = (id: string, seen = new Set<string>()) => { if (seen.has(id)) return; seen.add(id); const dep = plan.stages.find(entry => entry.definition.stage_id === id)!;
      if (dep.definition.kind === "node" && Object.keys(dep.outputs).length) candidates.push(...Object.values(dep.outputs)); else dep.definition.depends_on.forEach(key => frontier(key, seen)); };
    stage.definition.depends_on.forEach(key => frontier(key));
    if (!candidates.length) candidates.push(...plan.source_refs);
    const nodes: Record<string, unknown> = {};
    for (const row of this.rows(plan.plan_id).filter(row => row.node_snapshot_json)) {
      const definition = plan.stages.find(item => item.definition.stage_id === row.stage_id)!.definition;
      if (hash(this.configuration(plan.project_id, definition.node_id!)) !== row.node_fingerprint) fail("节点配置、提示词或输入连线已改变，需要新计划");
      nodes[row.stage_id] = JSON.parse(row.node_snapshot_json!);
    }
    return { plan_id: plan.plan_id, stage_id: stage.definition.stage_id, attempt: stage.attempt,
      source_refs: plan.source_refs, candidates: [...new Map(candidates.map(ref => [`${ref.material_id}:${ref.sha256}`, ref])).values()], nodes, dependencies };
  }
  private setStage(id: string, stage: string, status: StageRow["status"], extra: { digest?: string; bundle?: unknown; snapshot?: unknown; job?: string; outputs?: Record<string, ProductionAssetRef>; error?: string } = {}) {
    this.store.db.prepare("UPDATE production_plan_stages SET status=?,input_digest=COALESCE(?,input_digest),review_bundle_json=COALESCE(?,review_bundle_json),execution_snapshot_json=COALESCE(?,execution_snapshot_json),job_id=COALESCE(?,job_id),outputs_json=COALESCE(?,outputs_json),error=?,updated_at=? WHERE plan_id=? AND stage_id=?")
      .run(status, extra.digest ?? null, extra.bundle ? JSON.stringify(extra.bundle) : null, extra.snapshot ? JSON.stringify(extra.snapshot) : null, extra.job ?? null, extra.outputs ? JSON.stringify(extra.outputs) : null, extra.error ?? null, now(), id, stage);
    this.event(id, status, { stage_id: stage, ...extra });
  }
  // A plan that an awaited submit may have raced: failed, cancel/block requested, or a stage rejected, failed or canceled. No new Job may leave it.
  private halted(plan: ProductionPlan) { return ["failed", "canceling", "canceled", "blocked"].includes(plan.status) || plan.stages.some(stage => ["failed", "canceled"].includes(stage.status)); }
  private setPlan(id: string, status: PlanRow["status"]) { this.store.db.prepare("UPDATE production_plans SET status=?,updated_at=? WHERE plan_id=?").run(status, now(), id); }
  private key(id: string, stage: Stage) { return `${id}:${stage.definition.stage_id}:${stage.attempt}`; }
  private originalJob(plan: ProductionPlan, stage: Stage): GraphJobView | null {
    if (stage.definition.kind !== "node") return null;
    const row = this.store.db.prepare("SELECT job_id,node_id,snapshot_json FROM graph_jobs WHERE project_id=? AND idempotency_key=?").get(plan.project_id, this.key(plan.plan_id, stage)) as { job_id: string; node_id: string; snapshot_json: string } | undefined;
    if (!row) return null;
    if (!this.jobs || row.node_id !== stage.definition.node_id || (stage.job_id && stage.job_id !== row.job_id)) fail("原任务回执身份与阶段不匹配");
    const owned = this.rows(plan.plan_id).find(row => row.stage_id === stage.definition.stage_id)!;
    if (!owned.execution_snapshot_json || canonical(JSON.parse(owned.execution_snapshot_json)) !== canonical(JSON.parse(row.snapshot_json))) fail("原任务执行快照与审核派发意图不匹配");
    return this.jobs.get(row.job_id);
  }
  private uncertain(job: GraphJobView): boolean {
    if (["queued", "running", "reconciling"].includes(job.status)) return true;
    for (const runId of job.run_ids) {
      const run = this.store.db.prepare("SELECT status FROM graph_node_runs WHERE node_run_id=?").get(runId) as { status: string } | undefined;
      const provider = this.store.db.prepare("SELECT state FROM graph_provider_tasks WHERE node_run_id=?").get(runId) as { state: string } | undefined;
      const work = this.store.getWorkItemByIdempotency(`graph_${runId}`);
      if (job.status !== "succeeded" && (run?.status === "succeeded" || (provider && !["failed", "canceled"].includes(provider.state)) || (work && !["failed", "canceled"].includes(work.status)))) return true;
    }
    return false;
  }
  private reconcile(plan: ProductionPlan): void {
    for (const stage of plan.stages.filter(entry => entry.definition.kind === "node" && (entry.job_id || entry.status === "submitting"))) {
      const job = this.originalJob(plan, stage); if (!job) { if (stage.job_id) fail("阶段原任务已缺失，必须对账"); continue; }
      if (job.status === "succeeded") {
        const outputs = Object.fromEntries(Object.entries(job.outputs).map(([port, material_id]) => { const descriptor = this.store.getMaterialV2(material_id); if (!descriptor) fail("任务产物不存在");
          const ref = { material_id, sha256: descriptor.sha256, role: port }; this.verify(plan.project_id, ref); return [port, ref]; }));
        if (!Object.keys(outputs).length) fail("成功任务没有实际产物");
        if (stage.status !== "succeeded") this.store.transaction(() => this.setStage(plan.plan_id, stage.definition.stage_id, "succeeded", { outputs, job: job.job_id }));
      } else if (["failed", "canceled"].includes(job.status) && !this.uncertain(job)) {
        if (stage.status !== job.status) this.store.transaction(() => this.setStage(plan.plan_id, stage.definition.stage_id, job.status as "failed" | "canceled", { job: job.job_id, error: job.error?.message ?? job.status }));
      } else {
        const error = ["failed", "canceled"].includes(job.status)
          ? `原GraphJob ${job.job_id} 已${job.status}，provider终态或原产物登记尚待对账；${job.error?.message ?? job.status}；保留原任务，禁止重新提交`
          : undefined;
        if (stage.status !== "running" || !stage.job_id || stage.error !== (error ?? null)) this.store.transaction(() => this.setStage(plan.plan_id, stage.definition.stage_id, "running", { job: job.job_id, error }));
      }
    }
  }
  private validateInputs(plan: ProductionPlan, stage: Stage) {
    const actual = this.executor!.snapshotRunInput(plan.project_id, stage.definition.node_id!);
    for (const [port, materialId] of Object.entries(actual.input_material_ids)) {
      const binding = stage.definition.input_bindings[port];
      const expected = binding ? plan.stages.find(entry => entry.definition.stage_id === binding.stage_id)?.outputs[binding.output_port] : plan.source_refs.find(ref => ref.material_id === materialId);
      if (!expected || expected.material_id !== materialId) fail(`输入 ${port} 未引用审核来源或指定阶段产物`); this.verify(plan.project_id, expected);
    }
    for (const port of Object.keys(stage.definition.input_bindings)) if (!actual.input_material_ids[port]) fail(`输入 ${port} 没有实际素材`);
    return actual;
  }
  async advance(id: string): Promise<ProductionPlan> {
    assertHistoryNotExecuted(this.runtime,"production_plans",id);
    if (this.busy.has(id)) return this.get(id); this.busy.add(id);
    try {
      let plan = this.get(id); if (plan.status === "canceling") return await this.cancelOwned(plan);
      if (["succeeded", "canceled", "blocked"].includes(plan.status)) return plan;
      this.runtime.assertProjectWritable(plan.project_id);
      this.assertHumanReviewAuthority(plan);
      plan.source_refs.forEach(ref => this.verify(plan.project_id, ref)); this.reconcile(plan); plan = this.get(id);
      if (plan.stages.some(stage => ["failed", "canceled"].includes(stage.status))) { this.store.transaction(() => this.setPlan(id, "failed")); return this.get(id); }
      if (plan.stages.every(stage => stage.status === "succeeded")) { this.store.transaction(() => this.setPlan(id, "succeeded")); return this.get(id); }
      // Independent stages proceed while others run; an original task that still needs reconciliation (running with an error) stops all new dispatch.
      if (plan.stages.some(stage => stage.status === "running" && stage.error)) { this.store.transaction(() => this.setPlan(id, "running")); return this.get(id); }
      for (const stage of plan.stages) {
        if (!["pending", "submitting"].includes(stage.status) || !stage.definition.depends_on.every(dep => plan.stages.find(entry => entry.definition.stage_id === dep)?.status === "succeeded")) continue;
        const bundle = this.bundle(plan, stage), digest = hash(bundle);
        if (stage.definition.kind === "review") { this.store.transaction(() => {
          if (this.row(id).status === "canceling" || this.rows(id).find(row => row.stage_id === stage.definition.stage_id)!.status !== "pending") return;
          this.setStage(id, stage.definition.stage_id, "waiting_review", { digest, bundle }); }); continue; }
        if (!this.jobs || !this.executor) throw new PlatformError("ADAPTER_UNAVAILABLE", "制作执行器未启用", "启用持久GraphJob服务。", 503);
        const snapshot = this.validateInputs(plan, stage);
        const claim = this.store.transaction(() => { const current = this.get(id), state = current.stages.find(row => row.definition.stage_id === stage.definition.stage_id)!;
          if (this.halted(current) || !["pending", "submitting"].includes(state.status) || state.attempt !== stage.attempt || !state.definition.depends_on.every(dep => current.stages.find(entry => entry.definition.stage_id === dep)?.status === "succeeded")) return false;
          if (state.status === "pending" && this.store.db.prepare("SELECT 1 FROM graph_jobs WHERE project_id=? AND idempotency_key=?").get(plan.project_id, this.key(id, stage))) fail("派发审核前已有同键任务，不能冒认其执行回执");
          if (state.status === "submitting" && state.input_digest !== digest) fail("原提交意图输入已变化，必须恢复原任务");
          this.setStage(id, stage.definition.stage_id, "submitting", { digest, snapshot }); return true; });
        if (!claim) return this.get(id);
        const job = await this.jobs.submit(plan.project_id, stage.definition.node_id!, this.key(id, stage), {}, { plan_id: id, stage_id: stage.definition.stage_id });
        // A key replay must belong to the exact command whose review was accepted.
        this.originalJob(this.get(id), stage);
        this.store.transaction(() => { this.setStage(id, stage.definition.stage_id, "running", { job: job.job_id, digest }); if (!this.halted(this.get(id))) this.setPlan(id, "running"); });
        // A cancel that another owner already completed while the submit was awaited still closes through cancelOwned, so no stage stays running under a canceled plan.
        if (["canceling", "canceled"].includes(this.row(id).status)) return await this.cancelOwned(this.get(id));
        if (this.halted(this.get(id))) return this.get(id);
      }
      // Running work outranks a waiting review in the plan summary.
      plan = this.get(id); this.store.transaction(() => this.setPlan(id, plan.stages.some(stage => ["running", "submitting"].includes(stage.status)) ? "running" : plan.stages.some(stage => stage.status === "waiting_review") ? "waiting_review" : "running")); return this.get(id);
    } finally { this.busy.delete(id); }
  }
  review(id: string, stageId: string, raw: ProductionReviewDecision): ProductionPlan {
    return this.commitReview(id, stageId, raw);
  }
  async reviewAuthenticated(id: string, stageId: string, raw: ProductionReviewDecision, credential = ''): Promise<ProductionPlan> {
    const input = ProductionReviewDecision.parse(raw);
    if (input.reviewer.kind !== 'human') return this.review(id, stageId, input);
    if (!credential.trim()) throw new PlatformError('VALIDATION_FAILED', '人工审核缺少可信身份凭据', '使用目标Runtime配置的真实人工身份；reviewer.kind不能自签授权。', 403);
    assertHistoryNotExecuted(this.runtime, 'production_plans', id);
    const plan = this.get(id), stage = plan.stages.find(entry => entry.definition.stage_id === stageId);
    if (!stage || stage.definition.kind !== 'review' || stage.status !== 'waiting_review' || stage.input_digest !== input.input_digest) fail('阶段不是当前待审核版本');
    const file = this.store.db.prepare('PRAGMA database_list').all().find(row => row.name === 'main')?.file;
    if (typeof file !== 'string' || !file) fail('人工审核要求目标Runtime持久数据库');
    const scope = `${id}/${stageId}/${stage.attempt}/${stage.definition.scope}/${input.input_digest}`;
    const identity = await (this.identityProvider ?? new LocalSopHumanIdentityProvider(dirname(file))).authenticate(credential, plan.project_id, scope);
    if (!identity || identity.kind !== 'human' || !identity.subject_id || !identity.auth_event_id || authorizationExpired(identity.expires_at, Date.now())) throw new PlatformError('VALIDATION_FAILED', '缺少该项目有效的真实人工身份', '核对原目标Runtime人工凭据与项目范围。', 403);
    return this.commitReview(id, stageId, { ...input, reviewer: { kind: 'human', identity: identity.subject_id } }, { identity: { ...identity }, project: plan.project_id, attempt: stage.attempt, scope: stage.definition.scope! });
  }
  /**
   * The user's decision on the page (the route needs the web credential, api/human-only.ts). Who decided is the fixed page identity and the evidence is the
   * stage's own review bundle: nothing in the request names a reviewer or evidence. Everything else (the digest of what was shown, the stage state, the
   * evidence check, the paid authorization of the stages this approval releases) is the same commitReview as for any other review.
   */
  async reviewFromPage(id: string, stageId: string, raw: ProductionPlanPageReview): Promise<ProductionPlan> {
    const input = ProductionPlanPageReview.parse(raw);
    assertHistoryNotExecuted(this.runtime, 'production_plans', id);
    const plan = this.get(id), stage = plan.stages.find(entry => entry.definition.stage_id === stageId);
    if (!stage || stage.definition.kind !== 'review' || stage.status !== 'waiting_review' || stage.input_digest !== input.input_digest) fail('阶段不是当前待审核版本');
    const evidence = stage.review_bundle?.candidates.length ? stage.review_bundle.candidates : plan.source_refs;
    const decision: ProductionReviewDecision = { input_digest: input.input_digest, decision: input.decision, reviewer: { kind: 'human', identity: PAGE_PLAN_REVIEWER },
      reason: input.reason ?? '用户在页面批准', evidence_refs: evidence, ...(input.paid_authorization ? { paid_authorization: input.paid_authorization } : {}) };
    const identity: HumanIdentity = { subject_id: PAGE_PLAN_REVIEWER, kind: 'human', auth_event_id: `page_${randomUUID()}`, expires_at: null };
    return this.commitReview(id, stageId, decision, { identity, project: plan.project_id, attempt: stage.attempt, scope: stage.definition.scope! });
  }
  /** Everything the page shows next to 通过 / 退回: what is being approved, what runs after it, whether that costs money. Reads only; no bytes are verified here. */
  reviewCard(id: string, stageId: string): ProductionReviewCard {
    const plan = this.get(id), stage = plan.stages.find(entry => entry.definition.stage_id === stageId);
    if (!stage || stage.definition.kind !== 'review') throw new PlatformError('TASK_NOT_FOUND', '审核阶段不存在', '使用制作计划里 kind=review 的阶段 ID。', 404);
    const scope = stage.definition.scope!, rows = this.rows(id);
    const gate = paidGateFor(this.store), policy = gate?.ready() ? gate.policy() : null;
    const upstream: ProductionReviewCard['upstream'] = [], seen = new Set<string>();
    const climb = (key: string) => { if (seen.has(key)) return; seen.add(key); const dep = plan.stages.find(entry => entry.definition.stage_id === key); if (!dep) return;
      dep.definition.depends_on.forEach(climb); upstream.push({ stage_id: key, capability_id: dep.definition.capability_id, status: dep.status, outputs: dep.outputs }); };
    stage.definition.depends_on.forEach(climb);
    const releases: ProductionReviewCard['releases'] = plan.stages.filter(entry => entry.definition.kind === 'node' && entry.definition.depends_on.includes(stageId)).map(entry => {
      const row = rows.find(item => item.stage_id === entry.definition.stage_id);
      const snapshot = row?.node_snapshot_json ? JSON.parse(row.node_snapshot_json) as { nodes?: Record<string, Record<string, unknown>> } : null;
      const node = snapshot?.nodes?.[entry.definition.node_id!] ?? null;
      const info = node ? classifyPaidNode(node as never, entry.definition.node_id!) : null;
      const paid = Boolean(info?.paid);
      return { stage_id: entry.definition.stage_id, capability_id: entry.definition.capability_id, node_id: entry.definition.node_id!, status: entry.status, frozen_node: node,
        paid, paid_submissions: paid ? info!.expected_submissions : 0, domain: paid ? info!.domain : null, target_key: paid ? info!.target_key : null,
        gate_mode: paid && policy ? policy.domains[info!.domain].mode : null };
    });
    const pending = releases.filter(item => !['succeeded', 'running', 'submitting'].includes(item.status)), paidStages = pending.filter(item => item.paid);
    const submissions = paidStages.reduce((sum, item) => sum + item.paid_submissions, 0);
    let cannot: string | null = null;
    if (stage.status !== 'waiting_review') cannot = stage.status === 'succeeded' ? '这个阶段已经通过' : stage.status === 'failed' ? '这个阶段已经退回' : '这个阶段还没有到审核，前面的任务还没做完';
    else if (['canceling', 'canceled'].includes(plan.status)) cannot = '计划已取消';
    else if (this.runtime.getProject(plan.project_id).status !== 'active') cannot = '项目不是活动状态';
    const approve = releases.length
      ? `通过后，计划继续：会提交 ${pending.length} 个后续任务${paidStages.length ? `，其中 ${paidStages.length} 个是付费云任务（共 ${submissions} 次提交，按 RunningHub 实际扣费）` : '，都不花钱'}。`
      : ['final', 'delivery'].includes(scope) ? '通过后，这一版被记为你认可的最终版本；不会自动发布。' : '通过后，计划继续往下走，没有新的付费任务。';
    return ProductionReviewCard.parse({ schema: 'acp-production-review-card-v1', plan_id: plan.plan_id, project_id: plan.project_id, recipe_id: plan.recipe_id, mode: plan.mode, plan_status: plan.status,
      stage_id: stageId, scope, scope_label: SCOPE_LABEL[scope] ?? scope, attempt: stage.attempt, stage_status: stage.status, input_digest: stage.status === 'waiting_review' ? stage.input_digest : null,
      can_decide: cannot === null, cannot_decide_reason: cannot, sources: plan.source_refs, candidates: stage.review_bundle?.candidates ?? [], upstream, releases,
      cost: { paid_submissions: submissions, estimate_coins: null, note: paidStages.length ? '付费云任务没有事先报价，花费以 RunningHub 实际扣费为准，提交后页面显示已用币数。' : '后续任务不花钱。' },
      effects: { approve, reject: '退回后，这个计划到此停止（标记为失败），Agent 要按你写的原因重新出方案。' } });
  }
  private assertHumanReviewAuthority(plan: ProductionPlan): void {
    for (const stage of plan.stages.filter(entry => entry.definition.kind === 'review' && entry.status === 'succeeded')) {
      const row = this.store.db.prepare('SELECT review_id,review_json FROM production_plan_reviews WHERE plan_id=? AND stage_id=? AND attempt=? AND input_digest=? ORDER BY rowid DESC LIMIT 1').get(plan.plan_id, stage.definition.stage_id, stage.attempt, stage.input_digest);
      const review = row && ProductionReviewDecision.parse(JSON.parse(String(row.review_json)));
      if (review?.reviewer.kind !== 'human') continue;
      const event = this.store.db.prepare("SELECT payload_json FROM production_plan_events WHERE plan_id=? AND type='human_review_authenticated' AND json_extract(payload_json,'$.review_id')=? ORDER BY seq DESC LIMIT 1").get(plan.plan_id, row!.review_id!);
      const payload = event && JSON.parse(String(event.payload_json));
      if (!payload || payload.project_id !== plan.project_id || payload.stage_id !== stage.definition.stage_id || payload.attempt !== stage.attempt || payload.scope !== stage.definition.scope || payload.input_digest !== stage.input_digest || payload.review_sha256 !== hash(review) || payload.identity?.kind !== 'human' || payload.identity.subject_id !== review.reviewer.identity || !payload.identity.auth_event_id) fail('旧人工审核缺少原Runtime鉴权事件；历史可读，不能继续执行');
    }
  }
  private commitReview(id: string, stageId: string, raw: ProductionReviewDecision, authenticated?: { identity: HumanIdentity; project: string; attempt: number; scope: string }): ProductionPlan {
    assertHistoryNotExecuted(this.runtime,"production_plans",id);
    const input = ProductionReviewDecision.parse(raw);
    if (input.reviewer.kind === 'human' && !authenticated) throw new PlatformError('VALIDATION_FAILED', '人工审核必须经过目标Runtime真实身份验证', '通过带人工凭据的review入口提交，不自报human。', 403);
    // An approval is the paid trigger; refuse it while the Runtime drains (a rejection stays allowed).
    if (input.decision === "approve") assertRuntimeAcceptingNewWork(this.store, "制作计划审核批准");
    const plan = this.get(id), stage = plan.stages.find(entry => entry.definition.stage_id === stageId);
    if (!stage || stage.definition.kind !== "review" || stage.status !== "waiting_review" || ["canceling", "canceled"].includes(plan.status)) fail("阶段不是待审核状态");
    if (authenticated && (authenticated.project !== plan.project_id || authenticated.attempt !== stage.attempt || authenticated.scope !== stage.definition.scope || authorizationExpired(authenticated.identity.expires_at, Date.now()) || this.runtime.getProject(plan.project_id).status !== 'active')) fail('人工审核的身份、范围或阶段已变化');
    this.assertHumanReviewAuthority(plan);
    const bundle = this.bundle(plan, stage);
    if (stage.input_digest !== input.input_digest || hash(bundle) !== input.input_digest) fail("审核输入版本已过期");
    if (plan.mode !== "demo" && ["final", "delivery"].includes(stage.definition.scope!) && input.reviewer.kind !== "human") fail("正式创作最终定稿需要用户确认");
    [...plan.source_refs, ...input.evidence_refs].forEach(ref => this.verify(plan.project_id, ref));
    if (!bundle.candidates.every(ref => input.evidence_refs.some(evidence => evidence.material_id === ref.material_id && evidence.sha256 === ref.sha256))) fail("审核证据没有覆盖实际候选素材");
    if (input.decision === "approve" && stage.definition.scope === "final") {
      const music = plan.stages.flatMap(entry => {
        const audio = entry.outputs.audio;
        return entry.job_id && audio && this.runtime.getMaterialV2(audio.material_id).metadata_json.music_job_schema_version === 1
          ? [{ job_id: entry.job_id, audio }] : [];
      });
      assertPlanMusicLyrics(this.runtime, music, input.evidence_refs);
    }
    return this.store.transaction(() => { this.runtime.assertProjectWritable(plan.project_id); const current = this.get(id), state = current.stages.find(entry => entry.definition.stage_id === stageId)!;
      if (state.status !== "waiting_review" || state.attempt !== stage.attempt || state.input_digest !== input.input_digest || ["canceling", "canceled"].includes(current.status)) fail("审核状态已变化");
      if (authenticated && authorizationExpired(authenticated.identity.expires_at, Date.now())) fail('人工审核身份已过期');
      const reviewId = `review_${randomUUID()}`;
      this.store.db.prepare("INSERT INTO production_plan_reviews VALUES(?,?,?,?,?,?,?)").run(reviewId, id, stageId, stage.attempt, input.input_digest, JSON.stringify(input), now());
      if (authenticated) this.event(id, 'human_review_authenticated', { review_id: reviewId, project_id: plan.project_id, stage_id: stageId, attempt: stage.attempt, scope: stage.definition.scope, input_digest: input.input_digest, review_sha256: hash(input), identity: authenticated.identity });
      if (input.decision === "approve") this.authorizePaidStages(current, stageId, input);
      this.setStage(id, stageId, input.decision === "approve" ? "succeeded" : "failed"); this.setPlan(id, input.decision === "approve" ? "running" : "failed"); return this.get(id); });
  }
  /** An approval is the paid trigger: write the paid authorization (or refuse / record would-deny) for each paid node stage this review directly releases.
   * Same transaction as the review record, so a refused approval leaves nothing behind. `reviewer.kind` is never consent. */
  private authorizePaidStages(plan: ProductionPlan, reviewStageId: string, input: ProductionReviewDecision): void {
    const gate = paidGateFor(this.store); if (!gate) return;
    const rows = this.rows(plan.plan_id);
    for (const stage of plan.stages) {
      if (stage.definition.kind !== "node" || !stage.definition.depends_on.includes(reviewStageId) || ["succeeded", "running", "submitting"].includes(stage.status)) continue;
      const frozen = rows.find(row => row.stage_id === stage.definition.stage_id)?.node_snapshot_json; if (!frozen) continue;
      const node = (JSON.parse(frozen) as { nodes?: Record<string, Record<string, unknown>> }).nodes?.[stage.definition.node_id!]; if (!node) continue;
      const result = gate.authorizeForPlanStage({ project_id: plan.project_id, plan_id: plan.plan_id, stage_id: stage.definition.stage_id, attempt: stage.attempt,
        node_id: stage.definition.node_id!, node: node as never, review_input_digest: input.input_digest, paid_authorization: input.paid_authorization });
      if (result.would_deny) this.event(plan.plan_id, "paid_gate_would_deny", { stage_id: stage.definition.stage_id, attempt: stage.attempt, reason: result.would_deny, mode: result.mode });
      else if (result.authorization) this.event(plan.plan_id, "paid_authorized", { stage_id: stage.definition.stage_id, attempt: stage.attempt, authorization_id: result.authorization.authorization_id, source: result.authorization.source });
    }
  }
  /** Authorizations of node stages that will never run on this attempt (invalidated or canceled before their job existed) stop reserving cap. */
  private revokePaidStages(plan: ProductionPlan, stages: Stage[], reason: string): void {
    const gate = paidGateFor(this.store); if (!gate) return;
    for (const stage of stages) if (stage.definition.kind === "node") gate.revokeUnconsumed(plan.project_id, this.key(plan.plan_id, stage), reason);
  }
  invalidate(id: string, stageId: string): ProductionPlan {
    assertHistoryNotExecuted(this.runtime,"production_plans",id);
    if (this.busy.has(id)) fail("计划正在派发任务");
    return this.store.transaction(() => { const plan = this.get(id); this.runtime.assertProjectWritable(plan.project_id); if (["canceling", "canceled"].includes(plan.status)) fail("取消计划不能重新派发，需创建新计划");
      if (!plan.stages.some(stage => stage.definition.stage_id === stageId)) fail("阶段不存在");
      const affected = new Set([stageId]); let changed = true;
      while (changed) { changed = false; for (const stage of plan.stages) if (!affected.has(stage.definition.stage_id) && stage.definition.depends_on.some(dep => affected.has(dep))) { affected.add(stage.definition.stage_id); changed = true; } }
      for (const stage of plan.stages.filter(stage => affected.has(stage.definition.stage_id))) {
        const job = this.originalJob(plan, stage);
        if (["running", "submitting"].includes(stage.status) || (job && this.uncertain(job))) fail("原任务未终结或后端已有待恢复结果，禁止失效另开任务");
        if (stage.job_id && !job) fail("原任务回执缺失，禁止失效");
      }
      this.revokePaidStages(plan, plan.stages.filter(stage => affected.has(stage.definition.stage_id)), `plan_stage_invalidated:${id}:${stageId}`);
      for (const key of affected) this.store.db.prepare("UPDATE production_plan_stages SET status='pending',attempt=attempt+1,job_id=NULL,input_digest=NULL,review_bundle_json=NULL,execution_snapshot_json=NULL,outputs_json='{}',error=NULL,updated_at=? WHERE plan_id=? AND stage_id=?").run(now(), id, key);
      this.event(id, "invalidated", { root_stage: stageId, affected: [...affected] }); this.setPlan(id, "running"); return this.get(id); });
  }
  async cancel(id: string): Promise<ProductionPlan> {
    assertHistoryNotExecuted(this.runtime,"production_plans",id);
    const plan = this.get(id); if (["canceled", "succeeded"].includes(plan.status)) return plan;
    this.store.transaction(() => { this.setPlan(id, "canceling"); this.event(id, "cancel_requested", {}); });
    if (this.busy.has(id)) return this.get(id);
    this.busy.add(id); try { return await this.cancelOwned(this.get(id)); } finally { this.busy.delete(id); }
  }
  private async cancelOwned(plan: ProductionPlan): Promise<ProductionPlan> {
    let deferred = false;
    for (const stage of plan.stages) {
      const job = this.originalJob(plan, stage);
      if (job && !["succeeded", "failed", "canceled"].includes(job.status)) {
        if (!this.jobs) { deferred = true; continue; }
        try { const result = await this.jobs.cancel(job.job_id); if (!["succeeded", "failed", "canceled"].includes(result.status)) deferred = true; }
        catch (error) { deferred = true; this.store.transaction(() => this.event(plan.plan_id, "cancel_deferred", { job_id: job.job_id, message: error instanceof Error ? error.message : String(error) })); }
      } else if (job && this.uncertain(job)) deferred = true;
    }
    this.reconcile(this.get(plan.plan_id));
    this.store.transaction(() => {
      for (const stage of this.get(plan.plan_id).stages) if (["pending", "waiting_review", "submitting"].includes(stage.status) && !this.originalJob(this.get(plan.plan_id), stage)) {
        this.revokePaidStages(plan, [stage], `plan_canceled:${plan.plan_id}`);
        this.setStage(plan.plan_id, stage.definition.stage_id, "canceled");
      }
      if (!deferred && !this.get(plan.plan_id).stages.some(stage => stage.status === "running")) { this.setPlan(plan.plan_id, "canceled"); this.event(plan.plan_id, "canceled", {}); }
    }); return this.get(plan.plan_id);
  }
  events(id: string) { this.row(id); return this.store.db.prepare("SELECT seq,type,payload_json,at FROM production_plan_events WHERE plan_id=? ORDER BY seq").all(id).map(row => ({ seq: row.seq, type: row.type, payload: JSON.parse(String(row.payload_json)), at: row.at })); }
  start() {
    if (this.timer || !this.available()) return;
    this.timer = setInterval(() => {
      const ids = this.store.db.prepare("SELECT plan_id FROM production_plans WHERE status IN ('running','canceling')").all() as { plan_id: string }[];
      for (const { plan_id } of ids) void this.advance(plan_id).catch(error => {
        // A rejected archived plan remains read-only, including its background error log.
        try { this.runtime.assertProjectWritable(this.row(plan_id).project_id); } catch { return; }
        this.store.transaction(() => { const message = error instanceof Error ? error.message : String(error), last = this.events(plan_id).at(-1);
          if (last?.type !== "advance_deferred" || last.payload.message !== message) this.event(plan_id, "advance_deferred", { message });
          if (error instanceof PlatformError && error.code === "GRAPH_CONFLICT") this.setPlan(plan_id, "blocked"); });
      });
    }, 1000); this.timer.unref?.();
  }
  stop() { if (this.timer) clearInterval(this.timer); this.timer = undefined; }
}
