import { z } from "zod";
import { SongBrief, SongMaterialIdentity } from "./song.ts";

/**
 * Song production (docs/product-spec.md §1, 2026-10-26). One song is made in rounds. Round 1 starts with the first creative freeze; every user
 * "不认可" (a reject on the song page) opens the next round. A round allows at most SONG_ROUND_RENDER_CAP successful renders, always of the
 * latest frozen brief + lyrics. Each render gets a free local pronunciation check; a version at or above the bar (LYRICS_PRONUNCIATION_MIN_MATCH)
 * is handed to the user, otherwise the agent re-renders; after the cap the best match is handed over ("best_of") and may be finalized.
 * The Runtime derives everything here from songs, versions, freezes, checks and the user's acceptances; it owns the counts and the refusals.
 */
const id = z.string().trim().min(1).max(160);
const sha = z.string().regex(/^[a-f0-9]{64}$/);
const at = z.string().datetime();

export const SONG_ROUND_RENDER_CAP = 3;
export const SONG_MIN_DURATION_SECONDS = 120;
export const SONG_MAX_DURATION_SECONDS = 300;

// ---- creative freeze -------------------------------------------------------------------------------------------------------------------------
/** POST /songs/:song_id/creative-freeze. The exact brief and lyrics every later render of this song must use, as frozen by the creative stage
 * (OMP writer + two reviewers, `acp music-create freeze`). A new freeze (after a user reject and a revision) replaces the previous one for the
 * following renders; earlier freezes stay in the history. `freeze_sha256` = sha256 of the canonical JSON {brief, lyrics} (keys sorted). */
export const CreateSongCreativeFreezeInput = z.object({
  idempotency_key: id,
  brief: SongBrief,
  lyrics: z.string().min(1).max(30000).refine(value => value.trim().length > 0, "歌词不能为空"),
  consensus_basis: z.enum(["agreed", "best_of"]),
  unresolved_objections: z.array(z.string().trim().min(1).max(2000)).max(50).default([]),
  /** sha256 of the CLI freeze receipt (creative dir) this freeze was made from. */
  creative_receipt_sha256: sha,
  /** Original dossier, writer and reviewer evidence in this project's CAS. Required for every new freeze. */
  creative_evidence: SongMaterialIdentity.optional(),
}).strict();
export type CreateSongCreativeFreezeInput = z.input<typeof CreateSongCreativeFreezeInput>;
export const SongCreativeFreeze = z.object({
  freeze_id: id, song_id: id, project_id: id, revision: z.number().int().positive(),
  brief: SongBrief, lyrics: z.string(), freeze_sha256: sha,
  consensus_basis: z.enum(["agreed", "best_of"]), unresolved_objections: z.array(z.string()),
  creative_receipt_sha256: sha, creative_evidence: SongMaterialIdentity.nullable().optional(), created_at: at,
}).strict();
export type SongCreativeFreeze = z.infer<typeof SongCreativeFreeze>;

// ---- user reject reasons -----------------------------------------------------------------------------------------------------------------------
/** Why the user did not accept a version (感觉 / 节奏 / 旋律 / 歌词发音 / 其他). A reject needs at least one; a sentence is optional. */
export const SongRejectReason = z.enum(["feel", "rhythm", "melody", "pronunciation", "other"]);
export type SongRejectReason = z.infer<typeof SongRejectReason>;
export const SONG_REJECT_REASON_LABELS: Readonly<Record<SongRejectReason, string>> = Object.freeze({
  feel: "感觉", rhythm: "节奏", melody: "旋律", pronunciation: "歌词发音", other: "其他",
});

// ---- local pronunciation check -----------------------------------------------------------------------------------------------------------------
/** POST /songs/:song_id/versions/:version_id/pronunciation-check starts (or returns) the free local check of one version: the Runtime transcribes
 * the sung vocals with a local CPU ASR engine (no model call, no money, below-normal priority) and scores them with lyrics-pronunciation-match-v1.
 * GET on the same path reads it. Idempotent per version: a finished check is returned as is; an interrupted one (Runtime restart) is started again. */
export const SongPronunciationWeakLine = z.object({
  line_id: id.nullable(), text: z.string().max(2000), heard: z.string().max(2000).nullable(), match_rate: z.number().min(0).max(1).nullable(),
}).strict();
export type SongPronunciationWeakLine = z.infer<typeof SongPronunciationWeakLine>;
export const SongPronunciationCheck = z.object({
  song_id: id, version_id: id,
  kind: z.enum(['pronunciation', 'instrumental']).optional(),
  state: z.enum(["running", "done", "failed"]),
  engine: z.string().max(80).nullable(), audio: z.enum(["vocals", "mix"]).nullable(),
  match_rate: z.number().min(0).max(1).nullable(),
  verdict: z.enum(["pass", "failed", "inconclusive"]).nullable(),
  weak_lines: z.array(SongPronunciationWeakLine).max(200),
  report: SongMaterialIdentity.nullable(),
  started_at: at, finished_at: at.nullable(), duration_ms: z.number().int().nonnegative().nullable(),
  error: z.object({ code: z.string(), message: z.string(), fix: z.string() }).strict().nullable(),
}).strict();
export type SongPronunciationCheck = z.infer<typeof SongPronunciationCheck>;

// ---- production view ---------------------------------------------------------------------------------------------------------------------------
export const SongProductionState = z.enum([
  "needs_freeze",     // no creative freeze yet: finish lyric writing and review, then `acp music-create freeze`
  "ready_to_render",  // the round has room and no version is waiting
  "rendering",        // a render of this song is queued or running
  "checking",         // a version waits for its pronunciation check
  "needs_rework",     // every version of the round is below the bar and the cap is not reached: render again
  "post_production",  // the handed-over version waits for mastering / MP3
  "awaiting_user",    // handed over: the user listens and decides (确认定稿 / 不认可)
  "finalized",
  "failed",          // the render cap was reached without a duration-compliant version
]);
export type SongProductionState = z.infer<typeof SongProductionState>;
export const SongProductionVersion = z.object({
  version_id: id, round: z.number().int().positive(), created_at: at,
  seed: z.number().int().nullable(), region: z.enum(["cn", "international"]).nullable(), site_reason: z.string().max(500).nullable(),
  coins: z.number().nonnegative().nullable(),
  /** Verified native container duration; legacy renders without frozen source facts remain null. */
  duration_sec: z.number().positive().nullable().optional(), duration_accepted: z.boolean().nullable().optional(),
  check: SongPronunciationCheck.nullable(),
  /** The mastered version derived from this one by post-production, and its MP3, once they exist. */
  master_version_id: id.nullable(), mp3: SongMaterialIdentity.nullable(),
}).strict();
export type SongProductionVersion = z.infer<typeof SongProductionVersion>;
export const SongProductionView = z.object({
  schema: z.literal("acp-song-production-v1"),
  song_id: id, project_id: id, title: z.string(),
  freeze: SongCreativeFreeze.nullable(),
  round: z.number().int().nonnegative(),
  round_opened: z.object({ by: z.enum(["initial", "user_reject", "user_request"]), at: at.nullable(), reasons: z.array(SongRejectReason), note: z.string().nullable() }).strict().nullable(),
  render_cap: z.literal(SONG_ROUND_RENDER_CAP),
  renders_in_round: z.number().int().nonnegative(),
  renders_in_flight: z.number().int().nonnegative(),
  coins_in_round: z.number().nonnegative().nullable(), coins_total: z.number().nonnegative().nullable(),
  versions: z.array(SongProductionVersion),
  handover: z.object({ version_id: id, kind: z.enum(["pass", "best_of"]), match_rate: z.number().min(0).max(1).nullable(), reason: z.string() }).strict().nullable(),
  finalized_version_id: id.nullable(),
  state: SongProductionState,
  next: z.object({ owner: z.enum(["agent", "user", "system"]), action: z.string(), command: z.string().nullable() }).strict(),
  /** What the next render is expected to cost (RunningHub coins). Only while a render is due (`ready_to_render` / `needs_rework`), else null. From this song's earlier renders, else from
   *  the Runtime's recent renders; always an estimate, never a quote; `per_render_coins` null = no history yet. Optional so an older Runtime still parses. */
  estimate: z.object({ per_render_coins: z.number().nonnegative().nullable(), basis: z.string() }).strict().nullable().default(null),
}).strict();
export type SongProductionView = z.infer<typeof SongProductionView>;

export const RequestSongRegenerationInput = z.object({
  thread_id: z.string().uuid(), message_id: z.string().regex(/^msg_[a-zA-Z0-9_-]+$/),
  version_id: id, expected_revision: z.number().int().nonnegative(),
}).strict();
export type RequestSongRegenerationInput = z.infer<typeof RequestSongRegenerationInput>;

// ---- additions by the Runtime side (B2-A) ------------------------------------------------------------------------------------------------------
/** GET /music/production?project_id= : the production views of the songs of one project, or of every song of an active project. */
export const SongProductionListResponse = z.object({ songs: z.array(SongProductionView) }).strict();
export type SongProductionListResponse = z.infer<typeof SongProductionListResponse>;
export const SongProductionListQuery = z.object({ project_id: id.optional() }).strict();
export type SongProductionListQuery = z.infer<typeof SongProductionListQuery>;

/** POST /music/songs: creates the Project and the Song with its brief in one call, without rendering (idempotent by key). The creative stage then
 * freezes brief + lyrics (POST /songs/:song_id/creative-freeze) and renders reference the freeze. */
export const CreateMusicSongInput = z.object({ idempotency_key: id, brief: SongBrief, project_name: z.string().trim().min(1).max(200).optional(), project_id: id.optional() }).strict();
export type CreateMusicSongInput = z.input<typeof CreateMusicSongInput>;
export const MusicSongCreated = z.object({ project_id: id, song_id: id, created: z.boolean(), revision: z.number().int().nonnegative() }).strict();
export type MusicSongCreated = z.infer<typeof MusicSongCreated>;

/** POST /songs/:song_id/versions/:version_id/import-select: the one automatic selection (spec 1.13), for a song and version made by `release-import`. */
export const ImportSelectSongVersionInput = z.object({ expected_revision: z.number().int().nonnegative() }).strict();
export type ImportSelectSongVersionInput = z.infer<typeof ImportSelectSongVersionInput>;
