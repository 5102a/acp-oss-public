import { z } from 'zod';
import { MusicScoreCell } from '../schemas/music-quality.ts';
import { SongMaterialIdentity } from './song.ts';
const id = z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/), sha = z.string().regex(/^[a-f0-9]{64}$/);
export const MusicHumanReviewInput = z.object({
  review_id: id, track_id: id, sampling_plan_sha256: sha, closure_sha256: sha,
  observed_windows: z.array(z.tuple([z.number().nonnegative(), z.number().positive()])).min(1).max(512),
  observation_notes: z.string().min(1).max(20000).refine(value => value.trim().length > 0), dimensions: z.record(z.string(), MusicScoreCell),
}).strict();
export type MusicHumanReviewInput = z.infer<typeof MusicHumanReviewInput>;
export const MusicHumanReviewReceipt = MusicHumanReviewInput.extend({
  schema: z.literal('music-human-review-v2'), source_kind: z.literal('authenticated_human_observation'),
  identity: z.object({ subject_id: z.string().min(1), kind: z.literal('human'), auth_event_id: z.string().regex(/^sop_human_[a-z0-9-]+$/), expires_at: z.string().nullable().optional() }).strict(),
  scope: z.enum(['whole_song', 'sampled_windows']), approval_authority: z.literal(false),
}).strict();
export type MusicHumanReviewReceipt = z.infer<typeof MusicHumanReviewReceipt>;
export const RecordMusicHumanReviewInput = z.object({ data_root: z.string().min(1), run_dir: z.string().min(1), manifest_sha256: sha, rubric_sha256: sha, input: MusicHumanReviewInput }).strict();
export type RecordMusicHumanReviewInput = z.infer<typeof RecordMusicHumanReviewInput>;
export const MusicHumanReviewResult = z.object({
  state: z.enum(['recorded', 'recorded_copy_pending']), receipt: MusicHumanReviewReceipt, receipt_material: SongMaterialIdentity,
  copy_error: z.string().nullable(), replayed: z.boolean(),
}).strict();
export type MusicHumanReviewResult = z.infer<typeof MusicHumanReviewResult>;
