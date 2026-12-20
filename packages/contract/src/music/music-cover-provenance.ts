/** Contract of `acp music-eval cover-provenance` (docs/acp-cli/P6-release-spec.md): the chain release cover file -> registered candidate (cover-candidates.json) ->
 * generation note (prompt, model, generated_at, source bytes) -> the cover the user chose on the song pipeline page (`music-eval cover-choice`).
 * The report is read-only evidence; it neither registers, chooses nor changes anything. */
import { z } from 'zod';

const Sha = z.string().regex(/^[a-f0-9]{64}$/);

export const MUSIC_COVER_PROVENANCE_SCHEMA = 'music-cover-provenance-report-v1';
export const MUSIC_COVER_PROVENANCE_LINKS = ['release_cover', 'candidate_record', 'candidate_source', 'user_choice'] as const;
export const MusicCoverProvenanceLink = z.enum(MUSIC_COVER_PROVENANCE_LINKS);
export type MusicCoverProvenanceLink = z.infer<typeof MusicCoverProvenanceLink>;

/** One broken link of the chain: which link, a stable code and what to look at. */
export const MusicCoverProvenanceBreak = z.object({ link: MusicCoverProvenanceLink, code: z.string().min(1), message: z.string().min(1) }).strict();
export type MusicCoverProvenanceBreak = z.infer<typeof MusicCoverProvenanceBreak>;

export const MusicCoverProvenanceReport = z.object({
  schema: z.literal(MUSIC_COVER_PROVENANCE_SCHEMA),
  song_id: z.string().min(1), slug: z.string().nullable(), version_id: z.string().nullable(),
  /** complete = every link present and consistent (exit 0); broken = at least one break (exit 2). */
  state: z.enum(['complete', 'broken']),
  links: z.array(z.object({ link: MusicCoverProvenanceLink, ok: z.boolean(), detail: z.string().min(1) }).strict()),
  breaks: z.array(MusicCoverProvenanceBreak),
  chain: z.object({
    release_cover: z.object({ path: z.string(), sha256: Sha.nullable(), recorded_sha256: Sha.nullable(), size_bytes: z.number().int().nonnegative().nullable(),
      width: z.number().int().positive().nullable(), height: z.number().int().positive().nullable(), provenance_source: z.string().nullable() }).strict().nullable(),
    candidate: z.object({ candidate_id: z.string(), material_id: z.string(), sha256: Sha, file: z.string(), record_path: z.string(), run_key: z.string().nullable() }).strict().nullable(),
    source: z.object({ file: z.string(), sha256: Sha.nullable(), prompt: z.string(), model: z.string(), generated_at: z.string(), source_bytes_match: z.boolean() }).strict().nullable(),
    user_choice: z.object({ choice_id: z.string().nullable(), chosen_at: z.string().nullable(), candidate_id: z.string(), material_id: z.string(), sha256: Sha,
      covers_run_key: z.string(), cover_provenance_sha256: Sha, page_candidates: z.enum(['matched', 'run_replaced', 'missing']) }).strict().nullable(),
  }).strict(),
  /** The GET routes of the cover-choice view this report used (empty when the chain broke before the user's choice was read). */
  routes: z.array(z.string()),
  read_only: z.literal(true), external_submission: z.literal(false), model_calls: z.literal(0),
}).strict();
export type MusicCoverProvenanceReport = z.infer<typeof MusicCoverProvenanceReport>;
