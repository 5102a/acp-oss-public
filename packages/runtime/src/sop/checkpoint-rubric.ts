import { createHash } from "node:crypto";
import type { DramaSopStageRecord, DramaSopArtifactRef } from "@acp/contract/sop";
import type { LoadedArtifact, StageContext } from "./service.ts";
import { snapshotHash } from "../execution/json-snapshot.ts";
import {SopCheckpointScores} from '@acp/contract';
import type{CheckpointBundle}from './checkpoints.ts';

export function bindCheckpointScores(raw:unknown,bundle:CheckpointBundle){
 const scores=SopCheckpointScores.parse(raw);
 if(scores.project_id!==bundle.project_id||scores.run_id!==bundle.run_id||scores.stage!==bundle.stage||scores.bundle_sha256!==snapshotHash(bundle))throw Error('SOP_CHECKPOINT_SCORE_BINDING');
 const scope=bundle.required_refs.map(snapshotHash).sort();
 for(const d of scores.dimensions){const refs=d.observed_refs.map(snapshotHash).sort();if(refs.length!==scope.length||new Set(refs).size!==refs.length||snapshotHash(refs)!==snapshotHash(scope))throw Error('SOP_CHECKPOINT_SCORE_COVERAGE');}
 return scores;
}
export function assertCheckpointScoreApproval(context:StageContext,bundle:CheckpointBundle,raw:unknown,decision:string,humanAcceptSoft=false){
 const scores=bindCheckpointScores(raw,bundle);if(decision!=='approve')return scores;
 if(scores.dimensions.some(d=>d.score===null||d.score===1))throw Error('SOP_CHECKPOINT_SCORE_NOT_APPROVABLE');
 if(scores.dimensions.some(d=>d.score===2)){
  const selected=context.stage==='A1'||context.stage==='E1'?bundle.rubric as any:null;
  const reviews=(bundle.rubric as any)?.agent as any[];
  const authorized=humanAcceptSoft||selected?.acceptance_basis==='policy_best_available'&&!!selected?.selection;
  if(!authorized||!humanAcceptSoft&&(!Array.isArray(reviews)||!['primary','cross'].every(role=>reviews.some(r=>r.role===role&&r.document_verified&&[2,3].includes(r.score)))||reviews.some(r=>!r.document_verified||![2,3].includes(r.score))||selected?.selection?.residual_findings?.some((f:any)=>f.kind==='hard')))throw Error('SOP_CHECKPOINT_SOFT_RESIDUAL_NOT_AUTHORIZED');
 }
 return scores;
}

type Score = 1 | 2 | 3 | null;
type Reader = { read(projectId: string, ref: DramaSopArtifactRef): LoadedArtifact };
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const jsonObject = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const scoreState = (score: Score) => score === null ? "cannot_judge" as const : "judged" as const;
/** A deterministic checkpoint evidence rubric, not an evaluator certification,
 * approval authority, calibrated probability or replacement of original reports.
 * The rubric scores strict checkpoint satisfaction: 1=required failure,
 * 2=only explicitly soft rework, 3=all required observed checks passed.
 * 1 does not imply P0 or that every use of the artifact is unusable. */
export function checkpointRubricEvidence(context: StageContext, stage: DramaSopStageRecord, reader?: Reader) {
  const artifactRefs = context.outputs.map(o => ({ slot: o.slot, artifact: o.artifact.ref }));
  const bound = stage.stage === context.stage && stage.closure_sha256 === context.closure_sha256 && snapshotHash(stage.outputs) === snapshotHash(artifactRefs) && snapshotHash(stage.parent_seals) === snapshotHash(context.parent_seals);
  const actualOutputs = context.outputs.length > 0 && context.rule.required_output_slots.every(slot => context.outputs.some(o => o.slot === slot)) && context.outputs.every(o => o.artifact.source_verified && o.artifact.project_id === context.project_id && sha(o.artifact.bytes) === o.artifact.ref.sha256);
  const validation = stage.validation;
  const codeBound = Boolean(bound && actualOutputs && validation?.source_fingerprint === context.closure_sha256 && validation.checks.length);
  const codeScore: Score = !codeBound ? null : validation!.checks.some(c => c.passed === false) || validation!.status === "failed" ? 1 : validation!.status === "passed" && validation!.checks.every(c => c.passed === true) ? 3 : null;
  const agent = stage.reviews.map(review => {
    let documentVerified = false; let raw: Record<string, unknown> | null = null;
    try {
      if (!bound || !actualOutputs || !reader || !review.source_verified || review.closure_sha256 !== context.closure_sha256 || !stage.review_receipts.some(ref => snapshotHash(ref) === snapshotHash(review.receipt))) throw Error("Unbound original review");
      const artifact = reader.read(context.project_id, review.receipt);
      if (!artifact.source_verified || artifact.project_id !== context.project_id || snapshotHash(artifact.ref) !== snapshotHash(review.receipt) || sha(artifact.bytes) !== review.receipt.sha256) throw Error("Original review CAS mismatch");
      const d: unknown = JSON.parse(artifact.bytes.toString("utf8"));
      if (!jsonObject(d) || d.schema !== "drama-sop-review-receipt-v1" || d.project_id !== context.project_id || d.run_id !== context.run_id || d.stage !== context.stage || d.closure_sha256 !== context.closure_sha256 || d.role !== review.role || d.actual_model_execution !== true || (typeof d.session_id !== "string" || !d.session_id) && !(d.protocol === "sop-dual-gq-v1" && jsonObject(d.dual_review) && jsonObject(d.dual_review.own) && d.dual_review.own.kind === "omni_gateway") || typeof d.provider_request_id !== "string" || !d.provider_request_id || !jsonObject(d.judgment) || d.judgment.decision !== review.decision || d.judgment.soft_semantic_only !== review.soft_semantic_only || !Array.isArray(d.judgment.findings)) throw Error("Original native report identity mismatch");
      raw = d.judgment; documentVerified = true;
    } catch { /* Unknown remains explicit; caller flags never manufacture a score. */ }
    const checks: Array<{ dimension_id: string; state: "judged" | "cannot_judge"; score: Score; original_result: string; evidence: string }> = [];
    let complete = documentVerified;
    if (raw) for (const section of ["asset_checks", "audio_checks", "video_checks"]) {
      const entries = raw[section]; if (entries === undefined) continue;
      if (!Array.isArray(entries)) { complete = false; continue; }
      for (const entry of entries) {
        if (!jsonObject(entry) || !jsonObject(entry.checks) || typeof entry.material_id !== "string") { complete = false; continue; }
        for (const [name, value] of Object.entries(entry.checks)) {
          if (!jsonObject(value) || !["pass", "fail", "cannot_judge"].includes(String(value.result)) || typeof value.evidence !== "string" || !value.evidence.trim()) { complete = false; continue; }
          const score: Score = value.result === "pass" ? 3 : value.result === "fail" ? 1 : null;
          checks.push({ dimension_id: `${review.role}/${section}/${entry.material_id}/${name}`, state: scoreState(score), score, original_result: String(value.result), evidence: value.evidence });
        }
      }
    }
    const findings = raw && Array.isArray(raw.findings) ? raw.findings : [];
    const hard = findings.some(f => jsonObject(f) && f.kind === "hard");
    const unknownCheck = checks.some(c => c.score === null);
    const agentScore: Score = !complete ? null : hard || checks.some(c => c.score === 1) ? 1 : review.decision === "cannot_judge" || unknownCheck ? null : review.decision === "rework" ? review.soft_semantic_only && findings.length > 0 ? 2 : null : review.decision === "pass" && findings.length === 0 ? 3 : null;
    return { source_kind: "agent_original_report" as const, role: review.role, source_receipt: review.receipt, original_decision: review.decision, original_source_verified: review.source_verified, original_soft_semantic_only: review.soft_semantic_only, document_verified: documentVerified, state: scoreState(agentScore), score: agentScore, dimensions: checks, source_evidence_sha256: review.receipt.sha256, findings_sha256: documentVerified ? snapshotHash(findings) : null };
  });
  const evidence = {
    schema: "sop-checkpoint-rubric-evidence-v1" as const, rubric_version: "sop-checkpoint-rubric-v1" as const,
    score_meaning: "strict_checkpoint_satisfaction_not_general_P0_or_certification" as const,
    project_id: context.project_id, run_id: context.run_id, stage: context.stage, closure_sha256: context.closure_sha256,
    artifact_refs: artifactRefs,
    code: { source_kind: "code_original_checks" as const, dimension_id: `${context.stage}/code`, state: scoreState(codeScore), score: codeScore, source_bound: codeBound, source_check_ids: validation?.checks.map(c => c.check_id) ?? [], evidence_sha256: validation ? snapshotHash(validation) : null, checks: validation?.checks ?? [] },
    agent, confidence: { value: null, calibrated: false as const, calibration_version: null },
    human_scores: [], demo_delegate_scores: [],
    approval_authority: false as const, evaluator_maturity: null,
    acceptance_basis: stage.acceptance_basis ?? "unselected", selection: stage.selection ?? null, lineage_proof: stage.lineage_proof ?? null,
  };
  return { ...evidence, evidence_sha256: snapshotHash(evidence) };
}
