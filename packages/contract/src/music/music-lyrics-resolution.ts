import { z } from 'zod';
import { MusicLyricsAlignmentResult } from './music-model-boundary.ts';
const sha = z.string().regex(/^[a-f0-9]{64}$/);
export const ResolveMusicLyricsRequest = z.object({
  data_root: z.string().min(1), releases_dir: z.string().min(1), slug: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/),
  attempt: z.number().int().positive().optional(), manifest_sha256: sha, resolution_path: z.string().min(1), resolution_sha256: sha,
}).strict();
export type ResolveMusicLyricsRequest = z.infer<typeof ResolveMusicLyricsRequest>;
export const ResolveMusicLyricsResponse = z.object({
  state: z.enum(['recorded', 'recorded_copy_pending', 'refused']), auth_event_id: z.string().nullable(), replayed: z.boolean(), result: MusicLyricsAlignmentResult,
}).strict();
export type ResolveMusicLyricsResponse = z.infer<typeof ResolveMusicLyricsResponse>;
