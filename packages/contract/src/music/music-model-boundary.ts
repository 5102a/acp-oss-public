import { z } from 'zod';
import { SongMaterialIdentity } from './song.ts';
import { MusicCreateOmpRunRecord } from './music-create.ts';
const id = z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/), sha = z.string().regex(/^[a-f0-9]{64}$/);
export const MusicListeningInput = z.object({
  review_id: id, track_ids: z.array(id).min(1).max(2).refine(ids => new Set(ids).size === ids.length, '听审轨道不得重复'),
  mode: z.enum(['blind', 'brief', 'pair', 'recheck']), model: z.enum(['gemini', 'qwen']).default('gemini'),
  compare_lyrics: z.boolean().optional(), reviewer_role: z.enum(['primary', 'cross']).optional(), repair_from_review_id: id.optional(),
  reopen_of: z.object({ review_id: id, reason: z.string().min(10) }).strict().optional(),
  recheck_of: z.object({ gemini: id, qwen: id }).strict().optional(),
  omp_cli: z.string().min(1).optional(), omp_cli_sha256: sha.optional(), omp_agent_dir: z.string().min(1).optional(),
  timeout_ms: z.number().int().positive().max(900000).optional(),
}).strict();
export type MusicListeningInput = z.input<typeof MusicListeningInput>;
export const MusicListeningReviewRequest = z.object({
  data_root: z.string().min(1), run_dir: z.string().min(1), manifest_sha256: sha, listening_map_sha256: sha, rubric_sha256: sha,
  input: MusicListeningInput,
}).strict();
export type MusicListeningReviewRequest = z.input<typeof MusicListeningReviewRequest>;
export const MusicListeningReviewResult = z.object({
  request_material: SongMaterialIdentity, result: z.object({ review_id: id, status: z.literal('observed'), observation: z.unknown() }).strict(),
}).strict();
export type MusicListeningReviewResult = z.infer<typeof MusicListeningReviewResult>;

export const MusicLyricsAlignmentRequest = z.object({
  data_root: z.string().min(1), releases_dir: z.string().min(1), source_sha256: sha,
  args: z.object({ slug: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/).optional(), attempt: z.number().int().positive().optional(),
    reviewRoundLimit: z.literal(2).optional(), modelReview: z.boolean().optional(), finishRun: z.string().min(1).optional(), song: id.optional(),
  }).strict().refine(a => Boolean(a.slug) !== Boolean(a.finishRun), '指定发行目录或finish运行之一'),
}).strict();
export type MusicLyricsAlignmentRequest = z.infer<typeof MusicLyricsAlignmentRequest>;
const fileRef = z.object({ path: z.string(), sha256: sha }).strict();
export const MusicLyricsAlignmentResult = z.object({
  schema: z.literal('music-lyrics-align-v1'), state: z.enum(['verified', 'needs_review', 'refused']), slug: z.string().nullable(),
  attempt: z.number().int().positive().optional(), reused: z.boolean().optional(), finish_run: z.string().optional(), song_id: z.string().optional(), version_id: z.string().optional(), attempt_dir: z.string().optional(),
  page_push: z.object({ run_key: z.string(), state: z.enum(['pushed', 'failed', 'skipped']), reason: z.string().optional() }).strict().optional(),
  missing: z.array(z.string()).optional(), message: z.string().optional(), evidence: fileRef.optional(), resolution: fileRef.optional(),
  manifest: z.object({ path: z.string(), backup: z.string().nullable(), written: z.boolean() }).strict().optional(),
  outputs: z.object({ lrc: fileRef, srt: fileRef }).strict().optional(), summary: z.record(z.string(), z.unknown()).optional(), needs_user: z.array(z.unknown()).optional(),
  next: z.string().optional(), external_submission: z.literal(false),
  /** The automatic ASR alignment (no model review, product spec 1.10): released as is; the lines the aligner is not sure about are listed on the song page. */
  automatic: z.object({ state: z.literal('auto_aligned_unreviewed'), reviewed: z.literal(false), confidence_low_below: z.number().min(0).max(1),
    low_confidence_lines: z.array(z.number().int().nonnegative()) }).strict().optional(),
}).strict();
export type MusicLyricsAlignmentResult = z.infer<typeof MusicLyricsAlignmentResult>;
export const MusicLyricsAlignmentResponse = z.object({ request_material: SongMaterialIdentity.nullable(), result: MusicLyricsAlignmentResult }).strict();
export type MusicLyricsAlignmentResponse = z.infer<typeof MusicLyricsAlignmentResponse>;

export const MusicCreativeOmpRequest = z.object({
  data_root: z.string().min(1), run_root: z.string().min(1), revision: z.number().int().positive().nullable(),
  label: z.string().regex(/^(draft|final|revise)(?:-r(?:[2-9]|[1-9]\d+))?(?:-(?:[2-9]|[1-9]\d+))?$/),
  design_sha256: sha, prompt_sha256: sha, policy_sha256: sha, project_id: z.string().min(1).optional(),
  timeout_ms: z.number().int().positive().max(900000), stall_ms: z.number().int().positive().max(900000),
}).strict();
export type MusicCreativeOmpRequest = z.infer<typeof MusicCreativeOmpRequest>;
export const MusicCreativeOmpResponse = z.object({ state: z.enum(['executed', 'in_progress', 'unknown']), project_id: z.string().nullable(),
  request_material: SongMaterialIdentity.nullable(), run: MusicCreateOmpRunRecord.nullable() }).strict();
export type MusicCreativeOmpResponse = z.infer<typeof MusicCreativeOmpResponse>;

/** A verified status alone does not prove both models accepted the final clip. */
export const lyricsAlignmentLineFinalOk = (line: any): boolean => line?.status === 'verified' && line?.final?.gemini?.tier === 'ok' && line?.final?.qwen?.tier === 'ok';
