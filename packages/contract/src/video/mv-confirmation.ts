import { z } from "zod";
import { MVShotId } from "./mv-direction.ts";
import { MvRejectReason } from "./mv-production.ts";

/**
 * MV human confirmation (acp CLI plan P5-A, docs/acp-cli/P5A-mv-confirmation-spec.md). Created only by the user pressing a button on the song pipeline
 * Web page, with the same trust model as the song human acceptances and the release authorizations: there is no identity verification, "agents and the
 * CLI never call the POST" is a documented procedural rule enforced by scripts/check-cli-contracts.mjs, the actor is fixed and written by the Runtime,
 * and the body can carry no actor. Append-only (migration 0048). An MV is NOT a new song version (selecting a new version would clear the
 * finalization): the library reads the confirmed MV from this table, and nothing here touches release_manifest.json.
 */
export const SONG_MV_CONFIRMATION_ACTOR = Object.freeze({ kind: "human", surface: "song_pipeline_page", identity: "user-web-song-pipeline" } as const);

const id = z.string().trim().min(1).max(160);
const sha = z.string().regex(/^[a-f0-9]{64}$/);
const timestamp = z.string().datetime();

export const SongMVConfirmationActor = z.object({
  kind: z.literal(SONG_MV_CONFIRMATION_ACTOR.kind), surface: z.literal(SONG_MV_CONFIRMATION_ACTOR.surface),
  identity: z.literal(SONG_MV_CONFIRMATION_ACTOR.identity),
}).strict();
export type SongMVConfirmationActor = z.infer<typeof SongMVConfirmationActor>;

export const SONG_MV_ASPECTS = ["9:16", "16:9"] as const;
export const SongMVAspect = z.enum(SONG_MV_ASPECTS);
export type SongMVAspect = z.infer<typeof SongMVAspect>;
/** excerpt = a 20-35 s window of the song; full = the whole song. */
export const SONG_MV_SCOPES = ["excerpt", "full"] as const;
export const SongMVScope = z.enum(SONG_MV_SCOPES);
export type SongMVScope = z.infer<typeof SongMVScope>;
/** The song window an MV covers, in seconds of the finalized master. */
export const SongMVWindow = z.object({ start_sec: z.number().finite().nonnegative(), end_sec: z.number().finite().positive() }).strict()
  .refine(value => value.start_sec < value.end_sec, "窗口必须满足 start_sec < end_sec");
export type SongMVWindow = z.infer<typeof SongMVWindow>;
/** excerpt names its window; a full-song MV may omit it. */
export const songMVWindowIssue = (value: { scope: SongMVScope; window?: SongMVWindow | null }): string | null =>
  value.scope === "excerpt" && !value.window ? "excerpt 范围必须给出 window" : null;

export const SongMVConfirmationDecision = z.enum(["approve", "reject"]);
export type SongMVConfirmationDecision = z.infer<typeof SongMVConfirmationDecision>;

/**
 * Request body (page button only): the MV the user saw on the page and the proposal digest of that page state. Ids, aspect, scope, window, run_key,
 * actor and timestamps are server-owned: `.strict()` refuses an `actor` field (or any other). A reject must carry a non-empty note.
 */
export const CreateSongMVConfirmationInput = z.object({
  decision: SongMVConfirmationDecision, mv_material_id: id, mv_sha256: sha, proposal_digest: sha,
  /** A reject names its shots (each gets a fresh budget of 3 successful versions) and carries reasons and/or a note. */
  rejected_shots: z.array(MVShotId).min(1).max(200).optional(),
  reasons: z.array(MvRejectReason).max(8).optional(),
  note: z.string().trim().max(2000).optional(),
}).strict().superRefine((value, ctx) => {
  const fail = (path: string, message: string) => ctx.addIssue({ code: "custom", path: [path], message });
  if (value.decision === "approve") { if (value.rejected_shots?.length || value.reasons?.length) fail("rejected_shots", "确认 MV 不能带镜头或原因"); return; }
  if (!value.rejected_shots?.length) fail("rejected_shots", "不认可 MV 要点名镜头：被点名的镜头各重新获得 3 次，其余镜头不变");
  else if (new Set(value.rejected_shots).size !== value.rejected_shots.length) fail("rejected_shots", "镜头不可重复");
  if (!value.reasons?.length && !value.note) fail("reasons", "不认可要勾选原因，或写一句话");
});
export type CreateSongMVConfirmationInput = z.infer<typeof CreateSongMVConfirmationInput>;
export type CreateSongMVConfirmationRequest = z.input<typeof CreateSongMVConfirmationInput>;

export const SongMVConfirmation = z.object({
  confirmation_id: id, song_id: id, version_id: id, project_id: id,
  mv_material_id: id, mv_sha256: sha, aspect: SongMVAspect, scope: SongMVScope, window: SongMVWindow.nullable(),
  run_key: z.string().regex(/^mv:\S+$/).max(100), proposal_digest: sha,
  decision: SongMVConfirmationDecision, note: z.string().max(2000).nullable(),
  /** Reject only: the shots the user named and the structured reasons ([] for an approve and for decisions written before shots were named). */
  rejected_shots: z.array(MVShotId).default([]), reasons: z.array(MvRejectReason).default([]),
  actor: SongMVConfirmationActor, created_at: timestamp,
}).strict().superRefine((value, ctx) => {
  const issue = songMVWindowIssue(value);
  if (issue) ctx.addIssue({ code: "custom", path: ["window"], message: issue });
  if (value.decision === "reject" && !value.note) ctx.addIssue({ code: "custom", path: ["note"], message: "不认可必须附备注" });
});
export type SongMVConfirmation = z.infer<typeof SongMVConfirmation>;
export const SongMVConfirmationListResponse = z.object({ confirmations: z.array(SongMVConfirmation) }).strict();
export type SongMVConfirmationListResponse = z.infer<typeof SongMVConfirmationListResponse>;
