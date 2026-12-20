import {z} from 'zod';
import {R2T2TranscriptionResult} from '../schemas/asr.ts';
import {AttentionSnapshot,AttentionEvidence,AttentionReview,AttentionListQuery} from './attention.ts';
const text=z.string().trim().min(1).max(24000),sha=z.string().regex(/^[a-f0-9]{64}$/);
export const ReleaseWorkType=z.enum(['music','mv','drama','manju','short_video']);
export type ReleaseWorkType=z.infer<typeof ReleaseWorkType>;
export const ReleaseDelivery=z.object({
 idempotency_key:text,work_id:text,project_id:text,work_type:ReleaseWorkType,work_title:text,
 host_session_id:z.string().uuid(),producer_refs:z.array(text).min(1),
 completion:z.object({state:z.literal('ready_for_release'),completed_at:z.string().datetime()}).strict(),
 brief:z.object({intent:text,audience:text,requirements:z.array(text).max(30)}).strict(),
 assets:z.array(z.object({material_id:text,role:z.enum(['primary','episode','lyrics','subtitles','cover','manifest']),label:text}).strict()).min(2).max(100),
 targets:z.array(AttentionSnapshot).min(1).max(8),supersedes_id:text.optional(),observation_source_candidate_id:text.optional(),
}).strict();
export type ReleaseDelivery=z.infer<typeof ReleaseDelivery>;
export const ReleaseDimension=z.object({id:text,label:text,checks:z.object({a:text,b:text,c:text}).strict(),levels:z.object({1:text,2:text,3:text,4:text,5:text}).strict().optional()}).strict();
export const ReleaseStandards=z.object({version:text,policy:text,scale_max_score:z.literal(5).optional(),pass_score:z.literal(4).optional(),content:z.object({music:z.array(ReleaseDimension),mv:z.array(ReleaseDimension),drama:z.array(ReleaseDimension),manju:z.array(ReleaseDimension),short_video:z.array(ReleaseDimension)}).strict(),entry:z.object({card:z.array(ReleaseDimension),autoplay:z.array(ReleaseDimension),series:z.array(ReleaseDimension)}).strict()}).strict();
export type ReleaseStandards=z.infer<typeof ReleaseStandards>;
export const ReleaseReview=z.object({
 candidate_id:text,assignment_id:text,candidate_sha256:sha,axis:z.enum(['content','entry']),conclusion:text,raw_response:text,
 evidence:z.array(z.strictObject(AttentionEvidence.shape).extend({kind:z.literal('artifact'),modality:z.enum(['audio','video','image','text','technical'])}).omit({measurement:true}).strict()).max(150),
 scores:z.array(AttentionReview.shape.scores.element.extend({dimension:text,score:z.number().int().min(0).max(5),confirmed_issue:z.object({description:text,impact:text,evidence_ids:z.array(text).min(2)}).strict().optional()})).max(30),
 observation_refs:z.array(z.object({source_sha256:sha,receipt_sha256:sha}).strict()).default([]),
 coverage:z.array(z.object({sha256:sha,modality:z.enum(['audio','video','text']),complete:z.boolean(),evidence_ids:z.array(text)}).strict()).max(100),
}).strict();
export type ReleaseReview=z.infer<typeof ReleaseReview>;
export const RecordReleaseReview=z.object({assignment_id:text,spawn_call_id:text.optional(),review_material_id:text,corrects_raw_sha256:sha.optional()}).strict();
export type RecordReleaseReview=z.infer<typeof RecordReleaseReview>;
export const ReleaseAssignment=z.object({assignment_id:text,task_name:text,axis:z.enum(['content','entry']),target_index:z.number().int().nonnegative().nullable(),issued_at:text}).strict();
export const ReleaseAsset=ReleaseDelivery.shape.assets.element.extend({sha256:sha,mime_type:text,size_bytes:z.number().int().nonnegative()});
export type ReleaseAsset=z.infer<typeof ReleaseAsset>;
export const ReleaseTechnical=z.object({state:z.enum(['passed','failed']),findings:z.array(text),assets:z.array(z.object({sha256:sha,duration_seconds:z.number().positive().nullable(),has_audio:z.boolean(),has_video:z.boolean(),decoded:z.boolean()}).strict())}).strict();
export type ReleaseTechnical=z.infer<typeof ReleaseTechnical>;
export const ReleaseAxisResult=z.object({state:z.enum(['scored','failed']),passed:z.boolean(),max_score:z.literal(5).optional(),pass_score:z.literal(4).optional(),total:z.number().nullable(),scores:z.array(z.object({dimension:text,label:text,score:z.number().nullable()}).strict()),findings:z.array(text),conclusions:z.array(z.object({reviewer:text,text:text}).strict())}).strict();
export type ReleaseAxisResult=z.infer<typeof ReleaseAxisResult>;
export const ObserveReleaseInput=z.object({assignment_id:text,material_id:text,transcript_material_id:text.optional(),retry_unknown_receipt_sha256:sha.optional()}).strict();
export type ObserveReleaseInput=z.infer<typeof ObserveReleaseInput>;
export const ReleaseTimeAnchor=z.object({id:text,time_seconds:z.number().nonnegative(),frame_index:z.number().int().nonnegative(),sha256:sha}).strict();
export type ReleaseTimeAnchor=z.infer<typeof ReleaseTimeAnchor>;
export const ReleaseObservationWindow=z.object({index:z.number().int().nonnegative(),start_seconds:z.number().nonnegative(),end_seconds:z.number().positive(),audio_sha256:sha.nullable(),audio_samples:z.tuple([z.number().int().nonnegative(),z.number().int().nonnegative()]).nullable(),video_sha256:sha.nullable(),video_frames:z.tuple([z.number().int().nonnegative(),z.number().int().nonnegative()]).nullable(),state:z.enum(['pending','running','succeeded','failed','unknown']),reported_model:z.string().nullable(),request_sha256:sha.nullable(),response_sha256:sha.nullable(),failure:text.nullable(),raw_response:z.string()}).strict();
export type ReleaseObservationWindow=z.infer<typeof ReleaseObservationWindow>;
export const ReleaseCoverageManifest=z.object({source_sha256:sha,duration_seconds:z.number().positive(),sample_rate:z.number().int().nonnegative(),channels:z.number().int().nonnegative(),decoded_samples:z.number().int().nonnegative(),pcm_sha256:sha.nullable(),frame_count:z.number().int().nonnegative(),video_frames_sha256:sha.nullable(),windows:z.array(ReleaseObservationWindow).min(1),audio_controls:z.array(ReleaseObservationWindow).optional()}).strict();
export type ReleaseCoverageManifest=z.infer<typeof ReleaseCoverageManifest>;
export const ReleaseObservation=z.object({candidate_id:text,assignment_id:text,material_id:text,receipt_sha256:sha,observer_version:text.optional(),retry_of_receipt_sha256:sha.optional(),time_anchors:z.array(ReleaseTimeAnchor).optional(),coverage_manifest:ReleaseCoverageManifest.optional(),independent_transcript:z.object({material_id:text,sha256:sha,result:R2T2TranscriptionResult}).strict().optional(),state:z.enum(['running','succeeded','failed','unknown']),provider:text,model:text,reported_model:z.string().nullable(),protocol:text,source_sha256:sha,wire_sha256:sha,transform:text,request_sha256:sha,response_sha256:sha.nullable(),full_source_payload:z.boolean(),all_frames_certified:z.literal(false),observation:z.unknown().nullable(),raw_response:z.string(),failure:z.string().nullable(),created_at:text}).strict();
export type ReleaseObservation=z.infer<typeof ReleaseObservation>;
export const ReleaseObservations=z.object({candidate_id:text,assignment_id:text,in_flight:z.boolean().default(false),observations:z.array(ReleaseObservation)}).strict();
export type ReleaseObservations=z.infer<typeof ReleaseObservations>;

export const ReleaseReport=z.object({
 candidate_id:text,created_at:text,candidate_sha256:sha,content_sha256:sha,delivery:ReleaseDelivery,assets:z.array(ReleaseAsset),standard:ReleaseStandards,
 technical:ReleaseTechnical,assignments:z.array(ReleaseAssignment),
 reviews:z.array(z.object({assignment_id:text,actor:text,spawn_call_id:text,host_session_id:text,raw_sha256:sha,receipt_sha256:sha,review_material_id:text,verified_at:text,review:ReleaseReview,evidence_corrections:z.array(z.object({raw_sha256:sha,review_material_id:text}).strict()).optional()}).strict()),
 observations:z.array(ReleaseObservation),
 content:ReleaseAxisResult,entry:z.array(z.object({target:AttentionSnapshot,result:ReleaseAxisResult}).strict()),
 passed:z.boolean(),state:ReleaseAxisResult.shape.state,conclusion:text,
 reused_content_from:text.nullable(),
}).strict();
export type ReleaseReport=z.infer<typeof ReleaseReport>;
export const ReleaseListQuery=AttentionListQuery;
export const ReleaseList=z.object({items:z.array(z.object({candidate_id:text,created_at:text,work_id:text,work_title:text,work_type:ReleaseWorkType,platforms:z.array(text),cover_material_id:text.nullable(),passed:z.boolean(),state:ReleaseAxisResult.shape.state,content_state:ReleaseAxisResult.shape.state,content_passed:z.boolean(),entry_states:z.array(ReleaseAxisResult.shape.state),entry_passed:z.array(z.boolean()),reused_content_from:text.nullable()}).strict()),total:z.number().int().nonnegative(),unreadable_count:z.number().int().nonnegative()}).strict();
export type ReleaseList=z.infer<typeof ReleaseList>;
export const ReleaseReviewPacket=z.object({candidate_id:text,assignment:ReleaseAssignment,candidate_sha256:sha,work_type:ReleaseWorkType,work_title:text,brief:ReleaseDelivery.shape.brief,target:AttentionSnapshot.nullable(),assets:z.array(ReleaseAsset),technical:ReleaseTechnical,dimensions:z.array(ReleaseDimension),instructions:text}).strict();
export type ReleaseReviewPacket=z.infer<typeof ReleaseReviewPacket>;

