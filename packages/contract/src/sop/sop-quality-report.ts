import { z } from 'zod';
import { DramaSopArtifactRef, DramaSopOutput, DramaSopStage, DramaSopValidation, DramaSopQualifiedSelection, DramaSopFrozenDerivation } from './drama-sop.ts';
import{SopCheckpointScores}from './sop-checkpoint.ts';

const sha = z.string().regex(/^[a-f0-9]{64}$/);
export const SopQualityReportQuery=z.object({stage:DramaSopStage.optional()}).strict();
export type SopQualityReportQuery=z.infer<typeof SopQualityReportQuery>;
const score = z.union([z.literal(1), z.literal(2), z.literal(3)]).nullable();
const state = z.enum(['judged', 'cannot_judge']);
const dimension = z.object({ dimension_id: z.string().min(1), state, score, original_result: z.enum(['pass', 'fail', 'cannot_judge']), evidence: z.string().min(1) }).strict();
const observerScores=z.object({source_kind:z.enum(['human','demo_agent_delegate']),approval_receipt:DramaSopArtifactRef,approval_status:z.enum(['approved','rejected']),scores:SopCheckpointScores,source_bound:z.literal(true),not_human_approval:z.boolean()}).strict();

/** Derived original evidence only. A score never authorizes an approval. */
export const SopQualityReport = z.object({
  schema: z.literal('sop-checkpoint-rubric-evidence-v1'),
  rubric_version: z.literal('sop-checkpoint-rubric-v1'),
  score_meaning: z.literal('strict_checkpoint_satisfaction_not_general_P0_or_certification'),
  project_id: z.string().min(1), run_id: z.string().min(1), stage: DramaSopStage, closure_sha256: sha,
  artifact_refs: DramaSopOutput.array(),
  code: z.object({ source_kind: z.literal('code_original_checks'), dimension_id: z.string().min(1), state, score,
    source_bound: z.boolean(), source_check_ids: z.string().array(), evidence_sha256: sha.nullable(), checks: DramaSopValidation.shape.checks }).strict(),
  agent: z.object({ source_kind: z.literal('agent_original_report'), role: z.string().min(1), source_receipt: DramaSopArtifactRef,
    original_decision: z.enum(['pass', 'rework', 'cannot_judge']), original_source_verified: z.boolean(), original_soft_semantic_only: z.boolean(),
    document_verified: z.boolean(), state, score, dimensions: dimension.array(), source_evidence_sha256: sha, findings_sha256: sha.nullable() }).strict().array(),
  confidence: z.object({ value: z.null(), calibrated: z.literal(false), calibration_version: z.null() }).strict(),
  human_scores: observerScores.array().max(1), demo_delegate_scores: observerScores.array().max(1), approval_authority: z.literal(false), evaluator_maturity: z.null(),
  acceptance_basis: z.enum(['unselected', 'strict_pass', 'technical_only', 'policy_best_available', 'policy_frozen_derivation']),
  selection: DramaSopQualifiedSelection.nullable(), lineage_proof: DramaSopFrozenDerivation.nullable(), evidence_sha256: sha,
}).strict().superRefine((v,c)=>{for(const [kind,entries]of [['human',v.human_scores],['demo_agent_delegate',v.demo_delegate_scores]]as const)for(const e of entries)if(e.source_kind!==kind||e.not_human_approval!==(kind==='demo_agent_delegate')||e.scores.project_id!==v.project_id||e.scores.run_id!==v.run_id||e.scores.stage!==v.stage)c.addIssue({code:'custom',message:'Observer scores must retain exact report and actor identity'});if(v.human_scores.length&&v.demo_delegate_scores.length)c.addIssue({code:'custom',message:'A single bound checkpoint has one actual actor source'});});
export type SopQualityReport = z.infer<typeof SopQualityReport>;
