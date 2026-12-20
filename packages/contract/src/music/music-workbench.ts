import { z } from 'zod';
import { Song, SongBrief, SongMaterialIdentity, SongVersion } from './song.ts';
import { ProductionPlan } from '../tasks/production-plan.ts';
import { CliErrorProtocolFields, CliNextProtocolFields, CliProtocolFields } from '../system/cli-result.ts';

const id = z.string().trim().min(1).max(160);
export const PrepareMusicCandidateInput = z.object({
  idempotency_key: id, binding_id: id, song_id: id.optional(), brief: SongBrief,
  lyrics: z.string().min(1).max(30000).refine(value => value.trim().length > 0, '歌词不能为空'), dossier: SongMaterialIdentity,
  seed: z.number().int().min(0).max(2 ** 32 - 1), cfg_scale: z.number().finite().min(0).max(20).default(1),
  instance_type: z.enum(['plus', 'ultra']).default('plus'),
}).strict().superRefine((value, ctx) => {
  if (value.brief.style.length > 2000) ctx.addIssue({ code: 'custom', path: ['brief', 'style'], message: '当前音乐后端风格描述最多2000字' });
});
export type PrepareMusicCandidateInput = z.input<typeof PrepareMusicCandidateInput>;
export const PreparedMusicCandidate = z.object({ song: Song, node_id: id, plan: ProductionPlan }).strict();
export type PreparedMusicCandidate = z.infer<typeof PreparedMusicCandidate>;
export const MusicWorkbenchCandidates = z.object({ candidates: z.array(PreparedMusicCandidate) }).strict();
export type MusicWorkbenchCandidates = z.infer<typeof MusicWorkbenchCandidates>;
export const MusicWorkbenchBindings = z.object({ bindings: z.array(z.object({
  binding_id: id, region: z.enum(['cn', 'international']), workflow_id: id, workflow_revision: z.number().int().positive(),
  preparation_ready: z.boolean(), reason: z.string(), simple_candidate_ready: z.boolean().optional(),
}).strict()), unavailable_reason: z.string().nullable() }).strict();
export type MusicWorkbenchBindings = z.infer<typeof MusicWorkbenchBindings>;

const SimpleMusicInput = z.object({
  brief: SongBrief, lyrics: z.string().min(1).max(30000).refine(value => value.trim().length > 0, '歌词不能为空'),
  binding_id: id.optional(), region: z.enum(['cn', 'international']).optional(), song_id: id.optional(),
  seed: z.number().int().min(0).max(2 ** 32 - 1).optional(),
  cfg_scale: z.number().finite().min(0).max(20).default(1), instance_type: z.enum(['plus', 'ultra']).default('plus'),
  /** The song's latest creative freeze (SongCreativeFreeze.freeze_sha256): the Runtime renders only brief + lyrics equal to it. */
  freeze_sha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  /** Why this site was used (e.g. the international site failed and the render fell back to cn); stored on the version. */
  site_reason: z.string().trim().min(1).max(500).optional(),
}).strict();
const styleLimit = (value: { brief: { style: string } }, ctx: z.RefinementCtx) => {
  if (value.brief.style.length > 2000) ctx.addIssue({ code: 'custom', path: ['brief', 'style'], message: '当前音乐后端风格描述最多2000字' });
};
export const RunMusicWorkspaceInput = SimpleMusicInput.superRefine(styleLimit);
export type RunMusicWorkspaceInput = z.input<typeof RunMusicWorkspaceInput>;
export const PrepareSimpleMusicCandidateInput = SimpleMusicInput.extend({ idempotency_key: id, binding_id: id, seed: z.number().int().min(0).max(2 ** 32 - 1) }).superRefine(styleLimit);
export type PrepareSimpleMusicCandidateInput = z.input<typeof PrepareSimpleMusicCandidateInput>;
/** Original request facts only: no creative audit, license, human acceptance or release claim. */
export const SimpleMusicCandidateRequest = z.object({ project_id: id, song_id: id, input: PrepareSimpleMusicCandidateInput,
  creative_review: z.literal('not_reviewed'), native_template: z.record(z.string(), z.unknown()).optional() }).strict();
export const PreparedSimpleMusicCandidate = z.object({ song: Song, node_id: id, input: PrepareSimpleMusicCandidateInput,
  creative_review: z.literal('not_reviewed') }).strict();
export type PreparedSimpleMusicCandidate = z.infer<typeof PreparedSimpleMusicCandidate>;
export const CompleteSimpleMusicCandidateInput = z.object({ job_id: id }).strict();
export type CompleteSimpleMusicCandidateInput = z.infer<typeof CompleteSimpleMusicCandidateInput>;
export const MusicWorkspaceRunResult = z.object({
  task_id: z.string().uuid(), project_id: id, song_id: id.nullable(), node_id: id.nullable(), job_id: id.nullable(), submission_key: z.string().nullable(),
  site: z.object({ region: z.enum(['cn', 'international']), binding_id: id, reason: z.string().min(1) }).strict().nullable().default(null),
  stage: z.enum(['prepare', 'submit', 'generate', 'register', 'result']),
  state: z.enum(['succeeded', 'in_progress', 'unknown', 'failed', 'awaiting_confirmation', 'blocked_by_paid_gate', 'retry_later']),
  candidate: SongVersion.nullable(), output_url: z.string().url().nullable(), creative_review: z.literal('not_reviewed'),
  error: z.object({ code: z.string(), message: z.string(), fix: z.string(), ...CliErrorProtocolFields }).strict().nullable(),
  paid_gate: z.literal('would_deny').optional(), next: z.object({ command: z.string().nullable(), detail: z.string(), actor: z.enum(['user', 'agent', 'system']), ...CliNextProtocolFields }).strict(),
  receipt_path: z.string(), exit_code: z.number().int(), ...CliProtocolFields,
}).strict();
export type MusicWorkspaceRunResult = z.infer<typeof MusicWorkspaceRunResult>;

export const SongWorkingVersion = z.object({
  song_id: id, project_id: id, version_id: id.nullable(), version: z.number().int().positive().nullable(), set_at: z.string().datetime().nullable(),
}).strict().superRefine((value, ctx) => {
  if ((value.version_id === null) !== (value.version === null) || (value.version_id === null) !== (value.set_at === null))
    ctx.addIssue({ code: 'custom', message: '工作版身份、版本号和设置时间必须同时存在或同时为空' });
});
export type SongWorkingVersion = z.infer<typeof SongWorkingVersion>;
export const SetSongWorkingVersionInput = z.object({ version_id: id, expected_version_id: id.nullable() }).strict();
export type SetSongWorkingVersionInput = z.infer<typeof SetSongWorkingVersionInput>;
