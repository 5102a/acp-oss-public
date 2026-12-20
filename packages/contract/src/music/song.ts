import { z } from "zod";

const id = z.string().trim().min(1).max(160);
const sha = z.string().regex(/^[a-f0-9]{64}$/);
const timestamp = z.string().datetime();

/** Immutable references to existing Material v2 objects; no song-owned copy of bytes. */
export const SongMaterialIdentity = z.object({ material_id: id, sha256: sha }).strict();
export type SongMaterialIdentity = z.infer<typeof SongMaterialIdentity>;
export const SongAssetRole = z.enum(["audio", "original_audio", "abc", "midi", "plan", "tokens", "latent", "stem", "bundle", "config", "models", "integrity", "worker_status", "request", "result", "manifest", "master", "qc_report", "cover", "mv", "license_evidence", "voice_reference"]);
export const SongAssetSource = z.enum(["original", "generated", "recognized", "separated", "converted", "mixed", "mastered", "derived"]);
export const SongAssetReference = SongMaterialIdentity.extend({
  role: SongAssetRole, label: id, source: SongAssetSource,
  source_refs: z.array(SongMaterialIdentity).max(128).default([]),
}).strict().superRefine((value, ctx) => {
  if (["recognized", "separated", "converted", "mixed", "mastered", "derived"].includes(value.source) && !value.source_refs.length)
    ctx.addIssue({ code: "custom", path: ["source_refs"], message: "派生产物必须引用实际来源素材" });
  if (value.source_refs.some(ref => ref.material_id === value.material_id))
    ctx.addIssue({ code: "custom", path: ["source_refs"], message: "产物不能引用自身作为来源" });
});
export type SongAssetReference = z.infer<typeof SongAssetReference>;

export const SongBrief = z.object({
  schema_version: z.literal(1).default(1), title: id, theme: z.string().trim().min(1).max(4000),
  language: id, kind: z.enum(["sung", "instrumental"]).default("sung"),
  style: z.string().trim().min(1).max(4000), structure: z.array(id).max(64).default([]),
  bpm: z.number().positive().max(400).nullable().default(null), key: id.nullable().default(null),
  target_duration_seconds: z.number().positive().max(3600).nullable().default(null),
  duration_intent: z.enum(["full_song", "exact_delivery", "preview"]).default("full_song"),
  acceptance_notes: z.array(z.string().trim().min(1).max(2000)).max(64).default([]),
}).strict().superRefine((value, ctx) => {
  if (value.duration_intent !== "full_song" && value.target_duration_seconds === null)
    ctx.addIssue({ code: "custom", path: ["target_duration_seconds"], message: "精确交付或预览须指定目标时长" });
});
export type SongBrief = z.infer<typeof SongBrief>;

export const LyricsDocument = z.object({
  document_id: id, revision: z.number().int().positive(), language: id,
  origin: z.enum(["authored", "imported", "recognized"]),
  sections: z.array(z.object({ section_id: id, label: id,
    lines: z.array(z.object({ line_id: id, text: z.string().max(4000) }).strict()).max(512),
  }).strict()).max(128), source_refs: z.array(SongMaterialIdentity).max(128).default([]),
}).strict().superRefine((value, ctx) => {
  const sectionIds = value.sections.map(section => section.section_id);
  const lineIds = value.sections.flatMap(section => section.lines.map(line => line.line_id));
  if (new Set(sectionIds).size !== sectionIds.length || new Set(lineIds).size !== lineIds.length)
    ctx.addIssue({ code: "custom", path: ["sections"], message: "段落和歌词行 ID 必须唯一" });
  if (value.origin === "recognized" && !value.source_refs.length)
    ctx.addIssue({ code: "custom", path: ["source_refs"], message: "识别歌词须引用源音频" });
});
export type LyricsDocument = z.infer<typeof LyricsDocument>;

export const SongUsage = z.object({
  subject: z.object({ kind: z.enum(["person", "creator", "musician", "organization", "unknown"]),
    identity: id, subject_id: id.optional(), subject_version: z.number().int().positive().optional(),
  }).strict(), purpose: z.enum(["personal", "research", "commercial", "editorial", "unknown"]),
  description: z.string().trim().min(1).max(2000),
}).strict().superRefine((value, ctx) => {
  if ((value.subject.subject_id !== undefined) !== (value.subject.subject_version !== undefined))
    ctx.addIssue({ code: "custom", path: ["subject"], message: "主体素材身份须同时固定 subject_id 和 subject_version" });
});
export type SongUsage = z.infer<typeof SongUsage>;

/** Evidence record, not an automatic grant of rights or a legal conclusion. */
export const SongLicenseSnapshot = z.object({
  snapshot_id: id, source_url: z.string().url(), source_revision: id,
  terms_sha256: sha, captured_at: timestamp,
  component: z.enum(["model", "code", "output", "input", "voice"]), model_id: id.nullable().default(null),
  weight_sha256: z.array(sha).max(256).default([]), usage: SongUsage,
  decision: z.enum(["allowed", "conditional", "prohibited", "unknown"]),
  conditions: z.array(z.string().trim().min(1).max(2000)).max(64).default([]),
  applies_to: z.array(SongMaterialIdentity).max(256).default([]),
  evidence_refs: z.array(SongMaterialIdentity).min(1).max(128),
}).strict().superRefine((value, ctx) => {
  if (!value.evidence_refs.some(ref => ref.sha256 === value.terms_sha256))
    ctx.addIssue({ code: "custom", path: ["evidence_refs"], message: "许可条款 SHA 必须对应实际条款证据素材" });
});
export type SongLicenseSnapshot = z.infer<typeof SongLicenseSnapshot>;

const VersionPayload = z.object({
  parent_version_id: id.nullable().default(null), brief: SongBrief,
  lyrics: LyricsDocument.nullable().default(null), assets: z.array(SongAssetReference).min(1).max(512),
  usage: SongUsage, license_snapshots: z.array(SongLicenseSnapshot).max(256).default([]),
  notes: z.string().max(4000).default(""),
}).strict();
function uniqueAssets(value: z.infer<typeof VersionPayload>, ctx: z.RefinementCtx) {
  const keys = value.assets.map(asset => `${asset.role}\0${asset.label}`);
  if (new Set(keys).size !== keys.length) ctx.addIssue({ code: "custom", path: ["assets"], message: "资产角色和标签组合必须唯一" });
  const snapshots = value.license_snapshots.map(snapshot => snapshot.snapshot_id);
  if (new Set(snapshots).size !== snapshots.length) ctx.addIssue({ code: "custom", path: ["license_snapshots"], message: "许可快照 ID 必须唯一" });
}
export const CreateSongVersionInput = VersionPayload.extend({ idempotency_key: id }).strict().superRefine(uniqueAssets);
export type CreateSongVersionInput = z.infer<typeof CreateSongVersionInput>;
export type CreateSongVersionRequest = z.input<typeof CreateSongVersionInput>;
export const SongVersion = VersionPayload.extend({
  version_id: id, song_id: id, project_id: id, version: z.number().int().positive(),
  content_sha256: sha, created_at: timestamp,
}).strict().superRefine(uniqueAssets);
export type SongVersion = z.infer<typeof SongVersion>;

/** Client finalize intent. `human_acceptance_id` names a song pipeline page acceptance (music gate spec W0 §2 R2);
 * commercial finalizations require it and the Runtime then writes `reviewer` from that record. */
export const SongAcceptance = z.object({
  kind: z.enum(["human", "agent"]), reviewer: id, reason: z.string().trim().min(1).max(4000),
  candidate: SongMaterialIdentity, audio_role: z.enum(["audio", "master"]),
  lyrics_fidelity_report: SongMaterialIdentity.optional(),
  human_acceptance_id: id.optional(),
}).strict();
export type SongAcceptance = z.infer<typeof SongAcceptance>;
/** Server-written derived master chain (spec W0 §3.2). Never accepted from clients: FinalizeSongVersionInput's
 * strict acceptance has no such key. `proof_config_sha256` is the canonical SHA of the frozen post-production config. */
export const SongFinalizationDerivation = z.object({
  parent_version_id: id, source_audio: SongMaterialIdentity, proof_config_sha256: sha,
}).strict();
export type SongFinalizationDerivation = z.infer<typeof SongFinalizationDerivation>;
/** Historical finalizations without human_acceptance_id/derivation still parse unchanged. */
export const SongFinalization = SongAcceptance.extend({ version_id: id, accepted_at: timestamp, derivation: SongFinalizationDerivation.optional() }).strict();
export const Song = z.object({
  song_id: id, project_id: id, brief: SongBrief,
  selected_version_id: id.nullable(), finalized_version_id: id.nullable(),
  finalization: SongFinalization.nullable(), revision: z.number().int().nonnegative(),
  created_at: timestamp, updated_at: timestamp,
}).strict();
export type Song = z.infer<typeof Song>;
export const CreateSongInput = z.object({ idempotency_key: id, brief: SongBrief }).strict();
export type CreateSongInput = z.infer<typeof CreateSongInput>;
export type CreateSongRequest = z.input<typeof CreateSongInput>;
export const SelectSongVersionInput = z.object({ version_id: id, expected_revision: z.number().int().nonnegative() }).strict();
export type SelectSongVersionInput = z.infer<typeof SelectSongVersionInput>;
// `acceptance` is the strict client intent: a supplied `derivation` (server-owned) is rejected as an unknown key.
export const FinalizeSongVersionInput = SelectSongVersionInput.extend({
  acceptance: SongAcceptance,
  /** User's finalize click may select its target atomically; omission keeps explicit-select callers unchanged. */
  select_if_needed: z.boolean().optional(),
}).strict();
export type FinalizeSongVersionInput = z.infer<typeof FinalizeSongVersionInput>;
export const SongListResponse = z.object({ songs: z.array(Song) }).strict();
export const SongVersionsResponse = z.object({ versions: z.array(SongVersion) }).strict();
export const SongEvent = z.object({
  event_id: id, song_id: id, revision: z.number().int().nonnegative(),
  kind: z.enum(["created", "version_created", "selected", "finalized", "lyrics_fidelity_checked", "music_model_requested", "music_model_result", "history_completed", "user_instruction_confirmed", "regeneration_requested"]),
  version_id: id.nullable(), detail: z.record(z.string(), z.unknown()), created_at: timestamp,
}).strict();
export const SongEventsResponse = z.object({ events: z.array(SongEvent) }).strict();
