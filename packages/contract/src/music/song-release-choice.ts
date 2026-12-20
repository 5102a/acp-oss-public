import { z } from "zod";
import { SongMaterialIdentity } from "./song.ts";
import { SongHumanAcceptanceAudioRole } from "./song-human-acceptance.ts";

/**
 * User release choices (docs/music-pipeline-page-spec-20261017.md §7): the cover the user picked among the song's cover candidates and the user's
 * 正确/不正确 decision on every lyrics-timeline line the two models left open, both made on the song pipeline page while listening to the candidate.
 *
 * Same trust model as song human acceptances: created ONLY by the user pressing 「保存发行选择」 on the page. Agents never call
 * POST /songs/:song_id/versions/:version_id/release-choices (a documented procedural rule, not an identity check). The actor is always
 * written by the Runtime; the body cannot carry one. Each record is an immutable canonical-JSON material plus a table row, re-verified on read.
 * Saving choices never finalizes and never changes the song; `acp music-eval release-prepare` reads them after the user's finalization.
 */
export const SONG_RELEASE_CHOICE_MIME = "application/vnd.acp.song-release-choice+json";
export const SONG_RELEASE_CHOICE_ACTOR = Object.freeze({
  kind: "human", surface: "song_pipeline_page", identity: "user-web-song-pipeline",
} as const);

const id = z.string().trim().min(1).max(160);
const sha = z.string().regex(/^[a-f0-9]{64}$/);

export const SongReleaseChoiceActor = z.object({
  kind: z.literal(SONG_RELEASE_CHOICE_ACTOR.kind),
  surface: z.literal(SONG_RELEASE_CHOICE_ACTOR.surface),
  identity: z.literal(SONG_RELEASE_CHOICE_ACTOR.identity),
}).strict();
export type SongReleaseChoiceActor = z.infer<typeof SongReleaseChoiceActor>;

export const SongReleaseChoiceLineDecision = z.enum(["correct", "incorrect"]);
const lineId = z.string().min(1).max(200);
const decisions = <T extends z.ZodTypeAny>(item: T) => z.array(item).min(1).max(500).superRefine((value, ctx) => {
  const ids = value.map(entry => (entry as { line_id: string }).line_id);
  if (new Set(ids).size !== ids.length) ctx.addIssue({ code: "custom", message: "每句只能有一个决定（line_id 必须唯一）" });
});

/** POST body (page button only). At least one of cover / lyrics_alignment. No actor, ids or timestamps: those are server-owned. */
export const CreateSongReleaseChoiceInput = z.object({
  candidate: SongMaterialIdentity,
  cover: SongMaterialIdentity.optional(),
  lyrics_alignment: z.object({
    evidence_sha256: sha,
    decisions: decisions(z.object({ line_id: lineId, decision: SongReleaseChoiceLineDecision }).strict()),
  }).strict().optional(),
}).strict().superRefine((value, ctx) => {
  if (!value.cover && !value.lyrics_alignment) ctx.addIssue({ code: "custom", path: ["cover"], message: "至少给出 cover 或 lyrics_alignment 之一" });
});
export type CreateSongReleaseChoiceInput = z.infer<typeof CreateSongReleaseChoiceInput>;
export type CreateSongReleaseChoiceRequest = z.input<typeof CreateSongReleaseChoiceInput>;

/** The chosen cover, bound to the cover_candidates run it was picked from. */
export const SongReleaseChoiceCover = SongMaterialIdentity.extend({
  candidate_id: z.enum(["a", "b", "c", "d"]), covers_run_key: z.string().min(1).max(100), cover_provenance_sha256: sha,
}).strict();
/** The user's decision on every open line of the pre-human alignment run of this version's master. */
export const SongReleaseChoiceLyricsAlignment = z.object({
  run_key: z.string().min(1).max(100), evidence_sha256: sha, attempt: z.number().int().positive(), master: SongMaterialIdentity,
  decisions: decisions(z.object({ line_id: lineId, line_index: z.number().int().nonnegative(), decision: SongReleaseChoiceLineDecision }).strict()),
}).strict();

const PayloadShape = {
  choice_id: id, song_id: id, version_id: id, project_id: id,
  candidate: SongMaterialIdentity, audio_role: SongHumanAcceptanceAudioRole,
  cover: SongReleaseChoiceCover.nullable(), lyrics_alignment: SongReleaseChoiceLyricsAlignment.nullable(),
  actor: SongReleaseChoiceActor, created_at: z.string().datetime(),
};
/** Immutable material body: the full record minus its own material identity. */
export const SongReleaseChoicePayload = z.object(PayloadShape).strict();
export type SongReleaseChoicePayload = z.infer<typeof SongReleaseChoicePayload>;
export const SongReleaseChoice = z.object({ ...PayloadShape, material: SongMaterialIdentity }).strict();
export type SongReleaseChoice = z.infer<typeof SongReleaseChoice>;
export const SongReleaseChoiceListResponse = z.object({ choices: z.array(SongReleaseChoice) }).strict();
export type SongReleaseChoiceListResponse = z.infer<typeof SongReleaseChoiceListResponse>;
