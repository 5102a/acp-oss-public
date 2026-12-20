import { CreateProductionPlan, PlatformError, SkillExecutionSource, SkillExecutionReceipt, type SkillExecutionSnapshot } from "@acp/contract";
import type { Store } from "../db.ts";
import { freezeSkillExecution, verifySkillExecutionSnapshot } from "./skill-instructions.ts";
import { snapshotHash } from "../execution/json-snapshot.ts";

function fail(message: string): never { throw new PlatformError("GRAPH_CONFLICT", message, "读取当前Skill规范后准备新请求；原任务只能使用其已冻结来源，不补签或覆盖。", 409); }
type Subject = SkillExecutionReceipt["subject"];
type Origin = Pick<SkillExecutionReceipt, "source" | "snapshot" | "inherited_from">;

function assertSource(snapshot: SkillExecutionSnapshot, source: SkillExecutionSource, operationId: string): void {
  verifySkillExecutionSnapshot(snapshot);
  if (snapshot.definition.skill_id !== source.skill_id || snapshot.instructions.definition_sha256 !== source.definition_sha256
    || snapshot.instructions.text_sha256 !== source.text_sha256) fail("Skill配置或规范正文与冻结引用不一致");
  const capability = source.context.capability_id;
  if (!snapshot.links.operations.some(operation => operation.operation_id === operationId)
    || capability && !snapshot.links.capabilities.some(item => item.capability_id === capability && item.operation_ids.includes(operationId))) fail("所选Skill能力未映射该受控操作");
}

export function captureSkillOrigin(store: Store, raw: SkillExecutionSource, operationId: string): Origin {
  const source = SkillExecutionSource.parse(raw), skill = store.getSkill(source.skill_id);
  if (!skill?.enabled) fail("所选Skill不存在或已停用");
  const snapshot = freezeSkillExecution(skill, { ...source.context,
    disabled_skill_ids: [...(source.context.disabled_skill_ids ?? []), ...store.listSkills().filter(item => !item.enabled).map(item => item.skill_id)] });
  assertSource(snapshot, source, operationId);
  return { source, snapshot };
}

export function skillReceipt(subject: Subject, origin: Origin): SkillExecutionReceipt {
  const body = { schema: "acp-skill-operation-v1" as const, subject, ...origin };
  return SkillExecutionReceipt.parse({ ...body, sha256: snapshotHash(body) });
}

/** The existing immutable event ledger owns provenance; mutable Skill files are not read on replay. */
export function readSkillReceipt(store: Store, subject: Subject, rawSource: unknown): SkillExecutionReceipt | undefined {
  const table = subject.kind === "graph_job" ? "graph_job_events" : "production_plan_events", idColumn = subject.kind === "graph_job" ? "job_id" : "plan_id";
  const rows = store.db.prepare(`SELECT payload_json FROM ${table} WHERE ${idColumn}=? AND type='skill_frozen'`).all(subject.id);
  if (rawSource === undefined) { if (rows.length) fail("普通历史任务存在未声明的Skill冻结事件"); return; }
  const source = SkillExecutionSource.parse(rawSource);
  if (rows.length !== 1) fail("明确来自Skill的任务缺少唯一原冻结事件");
  const receipt = SkillExecutionReceipt.parse(JSON.parse(String(rows[0]!.payload_json)));
  const { sha256, ...body } = receipt;
  if (snapshotHash(body) !== sha256 || snapshotHash(receipt.subject) !== snapshotHash(subject) || snapshotHash(receipt.source) !== snapshotHash(source)) fail("Skill冻结事件与原任务或请求摘要不一致");
  assertSource(receipt.snapshot, source, receipt.inherited_from ? "production-plan.advance" : subject.operation_id);
  if (receipt.inherited_from) {
    if (subject.kind !== "graph_job") fail("制作计划不能继承伪造的子任务来源");
    const inherited = planSkillOrigin(store, receipt.inherited_from.plan_id, receipt.inherited_from.stage_id, subject.project_id, undefined, undefined, receipt.inherited_from.attempt);
    if (!inherited || inherited.inherited_from?.receipt_sha256 !== receipt.inherited_from.receipt_sha256
      || snapshotHash(inherited.snapshot) !== snapshotHash(receipt.snapshot)) fail("子任务Skill来源与原制作计划不一致");
    const job = store.db.prepare("SELECT node_id,idempotency_key FROM graph_jobs WHERE job_id=?").get(subject.id);
    const stage = store.db.prepare("SELECT definition_json FROM production_plan_stages WHERE plan_id=? AND stage_id=?").get(receipt.inherited_from.plan_id, receipt.inherited_from.stage_id);
    if (!job || !stage || JSON.parse(String(stage.definition_json)).node_id !== job.node_id
      || job.idempotency_key !== `${receipt.inherited_from.plan_id}:${receipt.inherited_from.stage_id}:${receipt.inherited_from.attempt}`) fail("子任务不属于冻结制作阶段的确切尝试");
  }
  return receipt;
}

export function planSkillOrigin(store: Store, planId: string, stageId: string, projectId: string, nodeId?: string, requestKey?: string, historicalAttempt?: number): Origin | undefined {
  const plan = store.db.prepare("SELECT * FROM production_plans WHERE plan_id=?").get(planId);
  const stage = store.db.prepare("SELECT definition_json,attempt FROM production_plan_stages WHERE plan_id=? AND stage_id=?").get(planId, stageId);
  if (!plan || plan.project_id !== projectId || !stage) fail("Skill继承来源不是当前项目的制作阶段");
  const definition = CreateProductionPlan.parse(JSON.parse(String(plan.definition_json))), stageDefinition = JSON.parse(String(stage.definition_json));
  const frozenStage = definition.stages.find(item => item.stage_id === stageId);
  if (!frozenStage || snapshotHash(stageDefinition) !== snapshotHash(frozenStage)) fail("Skill继承阶段与原冻结计划不一致");
  const attempt = historicalAttempt ?? Number(stage.attempt);
  if (!Number.isSafeInteger(attempt) || attempt < 1 || attempt > Number(stage.attempt)
    || stageDefinition.kind !== "node" || nodeId !== undefined && stageDefinition.node_id !== nodeId
    || requestKey !== undefined && requestKey !== `${planId}:${stageId}:${attempt}`) fail("Skill继承节点或请求键与制作阶段不一致");
  const receipt = readSkillReceipt(store, { kind: "production_plan", id: planId, project_id: projectId, operation_id: "production-plan.advance",
    request_sha256: String(plan.request_hash), execution_sha256: snapshotHash(definition) }, definition.skill_source);
  return receipt ? { source: receipt.source, snapshot: receipt.snapshot, inherited_from: { plan_id: planId, stage_id: stageId, attempt, receipt_sha256: receipt.sha256 } } : undefined;
}
