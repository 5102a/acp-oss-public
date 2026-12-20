import { z } from 'zod';

const text = z.string().trim().min(1).max(12000);
const sha = z.string().regex(/^[a-f0-9]{64}$/);
export const AttentionSnapshot = z.object({
  platform: z.enum(['douyin','kuaishou','bilibili','xiaohongshu','hongguo','qishui','tencent','netease']),
  entry: z.enum(['card','autoplay','series']),
  aspect_ratio:z.enum(['1:1','9:16','16:9','3:4']).default('1:1'),
  audience: z.object({ interests: text, motivation: text, familiarity: z.enum(['new','familiar','mixed']) }).strict(),
  work_title: text, title: text, description: z.string().max(16000).default(''), tags: z.array(text).max(30).default([]),
  media_sha256: sha, cover_sha256: sha, package_sha256: sha.optional(),
}).strict();
export type AttentionSnapshot = z.infer<typeof AttentionSnapshot>;
export const AttentionContext = AttentionSnapshot.pick({entry:true,audience:true,work_title:true});
export type AttentionContext = z.infer<typeof AttentionContext>;
export const AttentionDimension = z.enum(['recognition','relevance','motivation','readability','complementarity','opening','continuity','fulfillment','title_craft']);
export type AttentionDimension = z.infer<typeof AttentionDimension>;
export const AttentionEvidence = z.object({
  id: text, kind: z.enum(['artifact','market','user_test','analytics']), source: text,
  sha256: sha.optional(), locator: text, observation: text,
  measurement:z.object({numerator:z.number().int().nonnegative(),denominator:z.number().int().positive(),
    metric:text,period:text,method:text,snapshot_sha256:sha,
    dimension:AttentionDimension.optional(), randomized_concurrent:z.boolean().optional(),
    baseline:z.object({numerator:z.number().int().nonnegative(),denominator:z.number().int().positive(),snapshot_sha256:sha.optional()}).strict(),
  }).strict().optional(),
}).strict().superRefine((value,ctx)=>{
  if(['user_test','analytics'].includes(value.kind)&&(!value.measurement||value.measurement.numerator>value.measurement.denominator||value.measurement.baseline.numerator>value.measurement.baseline.denominator))ctx.addIssue({code:'custom',message:'行为证据必须有合法分子、分母、口径、时间、方法及对照'});
});
export const AttentionReview = z.object({
  reviewer_id: text, session_id: text, raw_response: text,
  scores: z.array(z.object({dimension: AttentionDimension, score:z.number().int().min(0).max(4),
    reason:text, evidence_ids:z.array(text).min(1),
    checks:z.array(z.object({id:z.enum(['a','b','c']),passed:z.boolean(),observation:text,evidence_ids:z.array(text).min(1)}).strict()).length(3).optional(),
  }).strict()).min(1),
}).strict();
export const AttentionEvaluationInput = z.object({
  snapshot:AttentionSnapshot, content_summary:text, evidence:z.array(AttentionEvidence).min(1).max(100),
  reviews:z.array(AttentionReview).length(2),
  discussion:z.object({summary:text, resolved:z.boolean()}).strict(),
}).strict();
export type AttentionEvaluationInput = z.infer<typeof AttentionEvaluationInput>;
export const AttentionGate = z.object({
  state:z.enum(['scored','failed']), passed:z.boolean(),
  evaluation_id:z.string().nullable(), snapshot_sha256:sha, rubric_version:text,
  scores:z.array(z.object({dimension:AttentionDimension, score:z.number().nullable(), weight:z.number()})),
  total:z.number().nullable(), findings:z.array(z.string()),
  evidence_level:z.literal('agent_review'), calibrated_ctr:z.null(),
  release_axes:z.object({candidate_id:text,content:z.string(),entry:z.string(),technical:z.string(),report_url:text}).strict().optional(),
}).strict();
export type AttentionGate = z.infer<typeof AttentionGate>;
export const AttentionEvaluation = z.object({
  evaluation_id:text, created_at:text, rubric_version:text, snapshot_sha256:sha,
  input:AttentionEvaluationInput, gate:AttentionGate,
  cover_material_id:z.string().nullable().optional(),
}).strict();
export type AttentionEvaluation = z.infer<typeof AttentionEvaluation>;
export const AttentionListQuery = z.object({
  work_title: text.optional(), limit:z.coerce.number().int().min(1).max(200).default(200), offset:z.coerce.number().int().nonnegative().default(0),
}).strict();
export type AttentionListQuery = z.infer<typeof AttentionListQuery>;
export const AttentionList = z.object({
  items:z.array(AttentionEvaluation.pick({evaluation_id:true,created_at:true,snapshot_sha256:true,gate:true}).extend({
    snapshot:AttentionSnapshot,cover_material_id:z.string().nullable(),
  })), total:z.number().int().nonnegative(), unreadable_count:z.number().int().nonnegative(),
}).strict();
export type AttentionList = z.infer<typeof AttentionList>;
export const AttentionRubric = z.object({version:text, anchors:z.array(text),
  checklists:z.record(z.string(),z.object({a:text,b:text,c:text}).strict()),
  platform_notes:z.record(z.string(),text),
  profiles:z.record(z.string(),z.array(z.object({dimension:AttentionDimension,weight:z.number(),criteria:text}))),
  minimum_score:z.number(), policy_note:text, sources:z.array(z.object({url:text,note:text})),
}).strict();
export type AttentionRubric = z.infer<typeof AttentionRubric>;
