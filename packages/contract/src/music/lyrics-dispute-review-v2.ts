/** Independent bounded review. Not exported by the main contract entrypoint yet. */
import {z} from 'zod';
import {SongMaterialIdentity} from './song.ts';
import {NativeAudioObservation,GEMINI_REQUEST_MODEL} from './native-audio-review.ts';
const id=z.string().min(1).max(160),sha=z.string().regex(/^[a-f0-9]{64}$/);
/** Policy / window receipt carry the model that was (or will be) requested. The 3.7 id is HISTORICAL: it keeps pinned
 *  policy hashes and recorded window receipts verifiable; the policy validator only lets a 3.8 policy execute. */
export const LyricsDisputeRecordedModelV2=z.enum(['gemini-3.7-flash-high',GEMINI_REQUEST_MODEL]);
/** The only model a policy that executes may carry. */
export const LYRICS_DISPUTE_CURRENT_MODEL_V2=GEMINI_REQUEST_MODEL;
export const SelectLyricsDisputePolicyV2=z.object({policy_id:id}).strict();
export const LyricsDisputePolicyV2=z.object({
 schema:z.literal('acp-lyrics-dispute-policy-v2'),policy_id:id,execution_enabled:z.boolean(),project_id:id,song_id:id,version_id:id,version_sha256:sha,source_job_id:id,
 audio:SongMaterialIdentity,full_pcm_sha256:sha,total_samples:z.number().int().positive(),sample_rate:z.literal(48000),channels:z.literal(2),
 prior_failed_report:SongMaterialIdentity,prior_composite:z.object({observation_id:id,material:SongMaterialIdentity}).strict(),full_native_observation:SongMaterialIdentity,
 window:z.object({material:SongMaterialIdentity,pcm_sha256:sha,start_sample:z.number().int().nonnegative(),end_sample:z.number().int().positive(),target_line_id:id,context_line_ids:z.array(id).length(4)}).strict(),
 replacement_composite:z.object({observation_id:id,material:SongMaterialIdentity}).strict().nullable(),native_model:LyricsDisputeRecordedModelV2,maximum_window_model_calls:z.literal(1),maximum_chinese_p02_tasks:z.literal(1)
}).strict();
export type LyricsDisputePolicyV2=z.infer<typeof LyricsDisputePolicyV2>;
export const LyricsDisputeWindowReceiptV2=z.object({schema:z.literal('acp-lyrics-dispute-native-window-v2'),window_review_id:id,policy_id:id,policy_sha256:sha,
 status:z.enum(['submitting','submission_unknown','observed','needs_review','failed']),source_version_id:id,source_job_id:id,original_audio:SongMaterialIdentity,window:SongMaterialIdentity,
 start_sample:z.number().int().nonnegative(),end_sample:z.number().int().positive(),pcm_sha256:sha,coverage_scope:z.literal('entire_policy_window_only'),expected_lyrics_sent:z.literal(false),
 requested_model:LyricsDisputeRecordedModelV2,returned_model:z.string().nullable(),response_id:z.string().nullable(),http_status:z.number().int().nullable(),request_id:z.string().nullable(),
 request_material:SongMaterialIdentity,request_sha256:sha,response_material:SongMaterialIdentity.nullable(),observation_material:SongMaterialIdentity.nullable(),observation:NativeAudioObservation.nullable(),
 error_code:z.string().nullable(),created_at:z.string(),updated_at:z.string()
}).strict();
export type LyricsDisputeWindowReceiptV2=z.infer<typeof LyricsDisputeWindowReceiptV2>;
export const LyricsDisputeWarningDispositionV2=z.object({source:z.string(),reason:z.string(),disposition:z.enum(['unresolved','retained_metadata_mismatch_with_independent_checks','retained_old_p02_warning_with_new_chinese_evidence','retained_aggregate_warning_with_all_part_checks']),verification_basis:z.array(z.string())}).strict();
export const LyricsDisputeReviewReceiptV2=z.object({schema:z.literal('acp-lyrics-dispute-review-v2'),review_id:id,policy_id:id,policy_sha256:sha,input_sha256:sha,status:z.enum(['passed','needs_review']),
 source_version_id:id,source_job_id:id,prior_failed_report:SongMaterialIdentity,prior_composite:SongMaterialIdentity,replacement_composite:SongMaterialIdentity,full_native_observation:SongMaterialIdentity,window_observation:SongMaterialIdentity,
 target_line_id:id,context_line_ids:z.array(id).length(4),warning_dispositions:z.array(LyricsDisputeWarningDispositionV2),reasons:z.array(z.string()),
 prior_failed_report_preserved:z.literal(true),old_observations_preserved:z.literal(true),selection_changed:z.literal(false),finalization_changed:z.literal(false),stage1_accepted:z.literal(false),
 lyrics_fidelity_integration_completed:z.literal(false),material:SongMaterialIdentity,created_at:z.string()
}).strict();
export type LyricsDisputeReviewReceiptV2=z.infer<typeof LyricsDisputeReviewReceiptV2>;
