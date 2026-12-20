import { z } from 'zod';
import { SongMaterialIdentity } from './song.ts';
import { GEMINI_REQUEST_MODEL } from './native-audio-review.ts';
const id=z.string().min(1).max(160), sha=z.string().regex(/^[a-f0-9]{64}$/);
export const PrepareLyricsArbitration=z.object({job_id:id,production_plan_id:id,prior_failed_report:SongMaterialIdentity,diagnostic_refs:z.array(SongMaterialIdentity).min(1).max(8)}).strict();
/** Models a STORED arbitration intent / receipt may carry: the 3.7 history stays verifiable, new requests are 3.8 only. */
export const LyricsArbitrationRecordedModel=z.enum(['gemini-3.7-flash-high',GEMINI_REQUEST_MODEL]);
/** NEW request (HTTP body): only the single permitted Gemini model. */
export const CreateLyricsArbitration=PrepareLyricsArbitration.extend({idempotency_key:id,expected_evidence_set_sha256:sha,model:z.literal(GEMINI_REQUEST_MODEL)}).strict();
/** The intent as persisted in `input_material`: same shape, but historical records keep their recorded model. */
export const StoredLyricsArbitrationIntent=PrepareLyricsArbitration.extend({idempotency_key:id,expected_evidence_set_sha256:sha,model:LyricsArbitrationRecordedModel}).strict();
export type CreateLyricsArbitration=z.infer<typeof CreateLyricsArbitration>;
export type PrepareLyricsArbitration=z.infer<typeof PrepareLyricsArbitration>;
export const LyricsArbitrationWindow=z.object({window_id:id,start_sample:z.number().int().nonnegative(),end_sample:z.number().int().positive(),line_ids:z.array(id).min(1),context_line_ids:z.array(id).min(1).max(3),clip:SongMaterialIdentity}).strict();
export const LyricsArbitrationObservation=z.object({heard_lyrics:z.string(),audio_supported:z.boolean(),coverage_complete:z.boolean(),uncertain:z.boolean(),uncertainty_reasons:z.array(z.string()),targets:z.array(z.object({window_id:id,heard_lyrics:z.string(),uncertain:z.boolean(),uncertainty_reasons:z.array(z.string())}).strict()).max(4)}).strict();
export type LyricsArbitrationObservation=z.infer<typeof LyricsArbitrationObservation>;
export const LyricsArbitrationReceipt=z.object({schema_version:z.literal(1),method:z.literal('runtime_edited_lyrics_arbitration_v1'),arbitration_id:id,project_id:id,song_id:id,version_id:id,version_sha256:sha,lyrics_sha256:sha,job_id:id,production_plan_id:id,node_run_id:id,audio:SongMaterialIdentity,source_bytes:z.number().int().positive(),sample_rate:z.number().int().positive(),total_samples:z.number().int().positive(),prior_failed_report:SongMaterialIdentity,evidence_set_sha256:sha,input_material:SongMaterialIdentity,evidence_material:SongMaterialIdentity,windows:z.array(LyricsArbitrationWindow).min(1).max(4),requested_model:LyricsArbitrationRecordedModel,returned_model:z.string().nullable(),response_id:z.string().nullable(),http_status:z.number().int().nullable(),request_id:z.string().nullable(),request_material:SongMaterialIdentity,response_material:SongMaterialIdentity.nullable(),observation_material:SongMaterialIdentity.nullable(),observation:LyricsArbitrationObservation.nullable(),report_material:SongMaterialIdentity.nullable(),status:z.enum(['submitting','observed','needs_review','failed','submission_unknown']),error_code:z.string().nullable(),created_at:z.string(),updated_at:z.string()}).strict();
export type LyricsArbitrationReceipt=z.infer<typeof LyricsArbitrationReceipt>;
export const LyricsArbitrationReceipts=z.object({arbitrations:z.array(LyricsArbitrationReceipt)}).strict();
export const LyricsArbitrationEvidence=z.object({evidence_set_sha256:sha,conflict_line_ids:z.array(id),prior_failed_report:SongMaterialIdentity,audio:SongMaterialIdentity,version_sha256:sha,lyrics_sha256:sha}).strict();
