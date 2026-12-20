import { z } from 'zod';
const sha = z.string().regex(/^[a-f0-9]{64}$/);
export const MusicStemSeparationParameters = z.object({
  threads: z.number().int().min(1).max(32).default(8), shifts: z.number().int().min(1).max(10).default(1),
  overlap: z.number().min(0.1).max(0.9).default(0.25), seed: z.number().int().min(0).max(2 ** 32 - 1).default(0),
  device: z.enum(['cpu', 'cuda']).optional(), instrumental_method: z.enum(['original_minus_vocal', 'sum_of_non_vocal_sources']).optional(),
}).strict();
export const PrepareMusicStemsInput = z.object({
  idempotency_key: z.string().min(1).max(190), source: z.object({ material_id: z.string().min(1), sha256: sha }).strict(),
  project_id: z.string().min(1).optional(), parameters: MusicStemSeparationParameters,
}).strict();
export type PrepareMusicStemsInput = z.infer<typeof PrepareMusicStemsInput>;
export const PreparedMusicStems = z.object({
  project_id: z.string().min(1), node_id: z.string().min(1), source_node_id: z.string().min(1), graph_revision: z.number().int().nonnegative(),
  request_sha256: sha, idempotency_key: z.string().min(1), generation_submitted: z.literal(false),
  job_idempotency_key: z.string().min(1), job_id: z.string().min(1).nullable(),
}).strict();
export type PreparedMusicStems = z.infer<typeof PreparedMusicStems>;
export const LegacyMusicStemsInput = MusicStemSeparationParameters.extend({
  source: z.object({ path: z.string().min(1), sha256: sha }).strict(), output_dir: z.string().min(1),
}).strict();
