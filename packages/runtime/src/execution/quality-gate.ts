import { PlatformError, type GraphNode } from "@acp/contract";
import { numberParam } from "./deterministic-tools.ts";
import type { PortMaterial, NodeOutputs } from "./node-execution.ts";

// v2 production callers use the strict three-tier kernel. The legacy graph function
// below retains its 0–100 contract; it is never interpreted as v2 certification.
export { evaluateProductionQualityGate } from "../evaluation/gate.ts";

export type JudgeGateReport = { candidate_material_id: string; candidate_sha256: string; score: number; verdict: "pass" | "review" | "fail"; summary: string; findings?: unknown[] };
export type GateReview = { review_id: string; decision: string; reason: string; created_at: string };

/** Evaluate only a provenance-verified report; persistence/authorization stay in the coordinator. */
export function evaluateQualityGate(node: GraphNode, inputs: Record<string, PortMaterial>, report: JudgeGateReport, review?: GateReview): NodeOutputs {
  const candidate = inputs.candidate;
  const reportMaterial = inputs.report;
  if (!candidate || !reportMaterial) throw new PlatformError("PAUSE_MISSING_MATERIAL", "质检门禁缺少候选素材或 Judge 报告", "连接两个必填端口。", 422);
  const score = numberParam(node, "min_score", 80, 0);
  if (score > 100) throw new PlatformError("VALIDATION_FAILED", "门禁阈值须在 0 到 100 分之间", "修改评分阈值。", 400);
  const policy = String(node.params.policy ?? "require_human");
  if (!["auto", "require_human"].includes(policy)) throw new PlatformError("VALIDATION_FAILED", "门禁审核模式无效", "选择自动或人工确认。", 400);
  const finalDelivery = node.params.final_delivery === true;
  const autoQualified = report.verdict === "pass" && report.score >= score;
  const decision = review?.decision === "reject" ? "rejected" : review?.decision === "approve" ? "approved" : policy === "auto" && !finalDelivery && autoQualified ? "approved" : autoQualified ? "awaiting_human" : "blocked";
  const record = { schema_version: 1, decision, policy, final_delivery: finalDelivery, threshold_score: score, judge_score: report.score, judge_verdict: report.verdict, judge_summary: report.summary, report_material_id: reportMaterial.material_id, candidate_material_id: candidate.material_id, candidate_sha256: report.candidate_sha256, review_id: review?.review_id ?? null, review_reason: review?.reason ?? null, reviewed_at: review?.created_at ?? null, exception: review?.decision === "approve" && !autoQualified, reason: decision === "approved" ? review ? "人工审核通过" : "评分自动通过" : decision === "rejected" ? "人工退回" : decision === "awaiting_human" ? "等待最终或指定人工确认" : "未达到门禁标准" };
  const outputs: NodeOutputs = { record: { bytes: Buffer.from(JSON.stringify(record, null, 2)), mime: "application/vnd.acp.gate+json", metadata: { gate_decision: decision, report_material_id: reportMaterial.material_id, candidate_material_id: candidate.material_id, review_id: review?.review_id ?? null } } };
  if (decision === "approved") {
    const mediaKind = candidate.mime_type.split("/")[0]!;
    outputs[`accepted_${mediaKind}`] = { bytes: candidate.bytes, mime: candidate.mime_type, metadata: { gate_decision: decision, gate_review_id: review?.review_id ?? null, source_material_id: candidate.material_id, report_material_id: reportMaterial.material_id } };
  }
  return outputs;
}
