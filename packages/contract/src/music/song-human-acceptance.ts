import { z } from "zod";
import { SongMaterialIdentity } from "./song.ts";
import { SongRejectReason } from "./song-production.ts";

/**
 * Human acceptance records (music gate spec W0 §4). Created only by the user
 * pressing the button on the song pipeline Web page. There is no identity
 * verification: "agents never call this" is a documented procedural rule, not a
 * technical guarantee. The actor is always written by the Runtime.
 */
export const SONG_HUMAN_ACCEPTANCE_MIME = "application/vnd.acp.song-human-acceptance+json";
export const SONG_HUMAN_ACCEPTANCE_ACTOR = Object.freeze({
  kind: "human", surface: "song_pipeline_page", identity: "user-web-song-pipeline",
} as const);

const id = z.string().trim().min(1).max(160);
const seconds = z.number().finite();

export const SongHumanAcceptanceAudioRole = z.enum(["audio", "master"]);
export const SongHumanAcceptanceDecision = z.enum(["approve", "reject"]);
export const SONG_CONVERSATION_ACCEPTANCE_IDENTITY = 'user-codex-conversation' as const;
export const SongHumanAcceptanceActor = z.union([z.object({
  kind: z.literal(SONG_HUMAN_ACCEPTANCE_ACTOR.kind),
  surface: z.literal(SONG_HUMAN_ACCEPTANCE_ACTOR.surface),
  identity: z.literal(SONG_HUMAN_ACCEPTANCE_ACTOR.identity),
}).strict(), z.object({
  kind: z.literal('human'), surface: z.literal('codex_conversation'), identity: z.literal(SONG_CONVERSATION_ACCEPTANCE_IDENTITY),
  authorization: SongMaterialIdentity,
}).strict()]);
export type SongHumanAcceptanceActor = z.infer<typeof SongHumanAcceptanceActor>;

export const RestoreConversationFinalizationInput = z.object({
  thread_id: z.string().uuid(), message_id: z.string().regex(/^msg_[a-zA-Z0-9_-]+$/),
  targets: z.array(z.object({ song_id: id, version_id: id, expected_revision: z.number().int().nonnegative() }).strict()).min(1).max(4),
}).strict();

/** Player-recorded listening evidence; low coverage is recorded, never rejected. */
export const SongHumanAcceptanceHeard = z.object({
  duration_sec: seconds.positive(),
  windows: z.array(z.tuple([seconds.nonnegative(), seconds])).max(500),
  coverage_ratio: seconds.min(0).max(1),
}).strict().superRefine((heard, ctx) => {
  heard.windows.forEach(([start, end], index) => {
    if (!(start < end) || end > heard.duration_sec + 1)
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["windows", index], message: "收听窗口必须满足 0≤start<end≤duration_sec+1" });
  });
});
export type SongHumanAcceptanceHeard = z.infer<typeof SongHumanAcceptanceHeard>;

/** Request body: only these fields. actor, ids and timestamps are server-owned. */
export const CreateSongHumanAcceptanceInput = z.object({
  candidate: SongMaterialIdentity,
  audio_role: SongHumanAcceptanceAudioRole,
  decision: SongHumanAcceptanceDecision,
  notes: z.string().trim().max(2000).optional(),
  /** Required for a reject (at least one; the sentence in `notes` stays optional), refused for an approve. */
  reasons: z.array(SongRejectReason).max(5).optional(),
  heard: SongHumanAcceptanceHeard,
}).strict().superRefine((value, ctx) => {
  if (value.decision === "reject" && !value.reasons?.length) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["reasons"], message: "不认可须至少勾选一个原因（感觉/节奏/旋律/歌词发音/其他）" });
  if (value.decision === "approve" && value.reasons?.length) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["reasons"], message: "认可不带不认可原因" });
  if (value.reasons && new Set(value.reasons).size !== value.reasons.length) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["reasons"], message: "原因不能重复" });
});
export type CreateSongHumanAcceptanceInput = z.infer<typeof CreateSongHumanAcceptanceInput>;
export type CreateSongHumanAcceptanceRequest = z.input<typeof CreateSongHumanAcceptanceInput>;

const PayloadShape = {
  acceptance_id: id, song_id: id, version_id: id, project_id: id,
  candidate: SongMaterialIdentity, audio_role: SongHumanAcceptanceAudioRole,
  decision: SongHumanAcceptanceDecision, notes: z.string().max(2000).nullable(),
  /** Absent on records written before reject reasons existed. */
  reasons: z.array(SongRejectReason).max(5).optional(),
  heard: SongHumanAcceptanceHeard, actor: SongHumanAcceptanceActor,
  created_at: z.string().datetime(),
};
/** Immutable material body: the full record minus its own material identity. */
export const SongHumanAcceptancePayload = z.object(PayloadShape).strict();
export type SongHumanAcceptancePayload = z.infer<typeof SongHumanAcceptancePayload>;
export const SongHumanAcceptance = z.object({ ...PayloadShape, material: SongMaterialIdentity }).strict();
export type SongHumanAcceptance = z.infer<typeof SongHumanAcceptance>;
export const SongHumanAcceptanceListResponse = z.object({ acceptances: z.array(SongHumanAcceptance) }).strict();
export type SongHumanAcceptanceListResponse = z.infer<typeof SongHumanAcceptanceListResponse>;

/** Query of GET /songs/:song_id/finalization/human-acceptance-check. Every field is optional: the Runtime checks the song's CURRENT finalization either way; a field names what the
 * asker believes it is (the release gate passes the exact version, release audio and role it is about to release), and any difference is reported as a problem.
 * material_id and sha256 name one candidate and come together. */
export const SongHumanAcceptanceCheckQuery = z.object({
  version_id: id.optional(),
  material_id: id.optional(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  audio_role: SongHumanAcceptanceAudioRole.optional(),
}).strict().superRefine((query, ctx) => {
  if ((query.material_id === undefined) !== (query.sha256 === undefined))
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: [query.material_id === undefined ? "material_id" : "sha256"], message: "material_id 与 sha256 必须一起给出（共同指明一个候选）" });
});
export type SongHumanAcceptanceCheckQuery = z.infer<typeof SongHumanAcceptanceCheckQuery>;

/** The latest page acceptance of the finalized candidate as stored (whether or not it passed every check): what the release gate shows about the user's listening. */
export const SongHumanAcceptanceCheckLatest = z.object({
  acceptance_id: z.string(), decision: z.string(), audio_role: z.string(), created_at: z.string(),
  /** heard.coverage_ratio of that record; null when the stored value is not a number. */
  coverage_ratio: z.number().nullable(),
  /** actor.surface of that record (song_pipeline_page or codex_conversation); null when the stored actor has none. */
  decision_source: z.string().nullable(),
}).strict();
export type SongHumanAcceptanceCheckLatest = z.infer<typeof SongHumanAcceptanceCheckLatest>;

export const SONG_HUMAN_ACCEPTANCE_CHECK_SCHEMA = "song-human-acceptance-check-v1" as const;
/**
 * The Runtime's verdict on whether the song's current finalization is backed by a valid user acceptance: the single place the rule lives (SongService.humanAcceptance applies the
 * same check when a finalization is written; the Python release gate reads this verdict instead of re-implementing it). `problems` lists every reason, Chinese, in release-report wording;
 * `ok` is true exactly when it is empty.
 */
export const SongHumanAcceptanceCheck = z.object({
  schema: z.literal(SONG_HUMAN_ACCEPTANCE_CHECK_SCHEMA),
  ok: z.boolean(),
  problems: z.array(z.string()),
  song_id: id,
  /** The finalized version (null while the song is not finalized). */
  version_id: id.nullable(),
  candidate: SongMaterialIdentity.nullable(),
  audio_role: z.string().nullable(),
  /** The acceptance the finalization cites (human_acceptance_id), if any. */
  acceptance_id: z.string().nullable(),
  /** The verified actor identity of the cited acceptance; only set when ok. */
  reviewer: z.string().nullable(),
  latest: SongHumanAcceptanceCheckLatest.nullable(),
}).strict().superRefine((value, ctx) => {
  if (value.ok !== (value.problems.length === 0)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["ok"], message: "ok 必须与 problems 是否为空一致" });
});
export type SongHumanAcceptanceCheck = z.infer<typeof SongHumanAcceptanceCheck>;
