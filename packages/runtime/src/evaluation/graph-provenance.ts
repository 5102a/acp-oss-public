import { createHash } from "node:crypto";
import { PlatformError, ProductionEvaluationReceipt, type ProductionEvaluationArtifact } from "@acp/contract";
import { evaluationHash, type VerifiedEvaluationReceipt } from "./gate.ts";

/** Adapters must read Runtime/CAS/graph persistence, not request metadata.
 * The existing Graph Judge uses graph_node_runs inputs/outputs and material node_run_id.
 * This extends that source check for strict v1 receipts; legacy 0–100 reports are rejected. */
export interface GraphEvaluationSourceReader {
  readMaterial(id: string): { material_id: string; project_id: string; mime_type: string; bytes: Uint8Array; metadata: Record<string, unknown> };
  readNodeRun(id: string): { node_run_id: string; project_id: string; node_id: string; status: string; inputs_json: string; outputs_json: string } | undefined;
  readNode(projectId: string, nodeId: string): { id: string; kind: string; params: Record<string, unknown> } | undefined;
  /** Immutable effective evaluator configuration bound at execution, including
   * model/rules/observation adapter versions. Never return an LLM claimed version. */
  readEvaluatorVersion(nodeRunId: string): string | undefined;
}
export function loadVerifiedGraphEvaluationReceipt(reader: GraphEvaluationSourceReader, artifact: ProductionEvaluationArtifact, reportMaterialId: string): VerifiedEvaluationReceipt {
  const fail = (message: string): never => { throw new PlatformError("VALIDATION_FAILED", message, "使用本项目真实Judge执行的逐维回执，不能提交自填通过或旧总分报告。", 422); };
  const candidate = reader.readMaterial(artifact.material_id);
  if (candidate.project_id !== artifact.project_id || createHash("sha256").update(candidate.bytes).digest("hex") !== artifact.sha256) fail("当前候选媒体身份不一致");
  const material = reader.readMaterial(reportMaterialId);
  const runId = String(material.metadata.node_run_id ?? "");
  const run = reader.readNodeRun(runId);
  if (!run || run.status !== "succeeded" || run.project_id !== artifact.project_id || material.project_id !== artifact.project_id || material.metadata.type_id !== "agent.judge" || material.metadata.output_port !== "verdict") fail("回执缺少本项目Judge真实执行来源");
  const node = reader.readNode(artifact.project_id, run!.node_id);
  let inputs: Record<string, string>, outputs: Record<string, string>;
  try { inputs = JSON.parse(run!.inputs_json); outputs = JSON.parse(run!.outputs_json); } catch { return fail("Judge执行快照无法解析"); }
  if (node?.kind !== "agent" || node.params.type_id !== "agent.judge" || inputs!.candidate !== artifact.material_id || outputs!.verdict !== reportMaterialId) fail("Judge输入输出与当前素材不匹配");
  let receipt: ProductionEvaluationReceipt;
  try { receipt = ProductionEvaluationReceipt.parse(JSON.parse(Buffer.from(material.bytes).toString("utf8"))); } catch { return fail("报告不是严格逐维回执；legacy分数不会映射成3分"); }
  if (evaluationHash(receipt!.artifact) !== evaluationHash(artifact) || receipt!.source_id !== run!.node_id || receipt!.source === "authorized_human_review") fail("机器Judge回执身份或来源不合法");
  const evaluatorVersion = reader.readEvaluatorVersion(run!.node_run_id);
  if (!evaluatorVersion || evaluatorVersion !== receipt!.source_version) fail("Judge实际评估器版本未登记或与回执自报版本不一致");
  const evidenceIds: string[] = [];
  for (const evidence of receipt!.evidence) {
    const entry = reader.readMaterial(evidence.evidence_id);
    if (entry.project_id !== artifact.project_id || createHash("sha256").update(entry.bytes).digest("hex") !== evidence.sha256) fail("真实证据bytes与回执哈希不一致");
    evidenceIds.push(evidence.evidence_id);
  }
  return { receipt_material_id: reportMaterialId, origin_kind: "semantic_review", receipt: receipt!, provenance_sha256: evaluationHash({ run, node, evaluatorVersion, report_sha256: createHash("sha256").update(material.bytes).digest("hex") }), verified_evidence_ids: evidenceIds };
}
