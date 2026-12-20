import { z } from "zod";
import { NativeAudioReview, GEMINI_REQUEST_MODEL } from "./native-audio-review.ts";
import { R2T2TranscriptionResponse } from "../schemas/asr.ts";
import { SongMaterialIdentity } from "./song.ts";

export const SONG_VERSION_PACKAGE_MIME = "application/vnd.acp.song-version-package+json";
export const SONG_VERSION_PACKAGE_MAX_BYTES = 256 * 1024 * 1024;
export const SONG_VERSION_PACKAGE_TABLES = ["projects", "subjects", "subject_versions", "materials_v2", "material_lineages", "songs", "song_versions", "song_version_materials", "graph_revisions", "graph_node_runs", "graph_jobs", "graph_job_events", "graph_provider_tasks", "workflow_documents", "workflow_document_revisions", "production_plans", "production_plan_stages", "production_plan_reviews", "production_plan_events", "asr_transcriptions", "cloud_r2t2_observations", "native_audio_reviews", "lyrics_arbitration_diagnostics", "lyrics_arbitrations", "song_events"] as const;
export const SongVersionPackageTable = z.enum(SONG_VERSION_PACKAGE_TABLES);
export type SongVersionPackageTable = z.infer<typeof SongVersionPackageTable>;
const id = z.string().min(1).max(160), sha = z.string().regex(/^[a-f0-9]{64}$/);
export const SongVersionPackageRecord = z.object({ table: SongVersionPackageTable, key: z.string().min(1).max(640), row_sha256: sha, original_order: z.number().int().positive(),
  row: z.record(z.string().min(1).max(80), z.union([z.string(), z.number().finite(), z.null()])) }).strict();
export type SongVersionPackageRecord = z.infer<typeof SongVersionPackageRecord>;
export const SongVersionPackage = z.object({ schema_version: z.literal(1), format: z.literal("acp-song-version-package-v1"),
  source_project_id: id, song_id: id, root_version_id: id, root_version_sha256: sha,
  records: z.array(SongVersionPackageRecord).min(1).max(20000),
  objects: z.array(z.object({ sha256: sha, size_bytes: z.number().int().positive().max(SONG_VERSION_PACKAGE_MAX_BYTES),
    bytes_base64: z.string().min(1).max(SONG_VERSION_PACKAGE_MAX_BYTES) }).strict()).min(1).max(2048),
  bounds: z.object({ same_id_restore_only: z.literal(true), historical_receipts_only: z.literal(true),
    includes_credentials: z.literal(false), includes_model_weights: z.literal(false), provider_dispatch_allowed: z.literal(false) }).strict(),
}).strict();
export type SongVersionPackage = z.infer<typeof SongVersionPackage>;
export const SongVersionImportInput = z.object({ package_material_id: id, package_sha256: sha, idempotency_key: id }).strict();
export type SongVersionImportInput = z.infer<typeof SongVersionImportInput>;
export const SongVersionRevalidateInput = z.object({ allow_provider: z.literal(false).default(false),version_id:id.optional() }).strict();
export type SongVersionRevalidateInput = z.input<typeof SongVersionRevalidateInput>;
export const SongVersionImportStatus = z.object({ historical_import: z.boolean(), import_id: id.nullable(), requires_revalidation: z.boolean(),
  can_select: z.boolean(), can_finalize: z.boolean(), can_observe:z.boolean(), archived_selected: z.boolean(), archived_finalized: z.boolean(),
  /** Present only when can_finalize is false because finalization must happen elsewhere (commercial: the song pipeline page). */
  finalize_blocked_reason: z.string().optional() }).strict();
export type SongVersionImportStatus = z.infer<typeof SongVersionImportStatus>;
export const SongVersionImportReceipt = z.object({ schema_version: z.literal(1), import_id: id, package_sha256: sha,
  package_material_id: id, source_project_id: id, song_id: id, version_id: id, version_sha256: sha,
  status: z.enum(["imported_requires_revalidation", "revalidated", "failed"]), history_only: z.literal(true),
  material_count: z.number().int().nonnegative(), record_count: z.number().int().nonnegative(),
  revalidation_result: z.object({ integrity: z.enum(["not_checked", "passed", "failed"]), lyrics: z.enum(["not_checked", "not_applicable", "pass", "failed", "inconclusive"]),
    reasons: z.array(z.string()), report_material_id: id.nullable(), report_sha256: sha.nullable() }).strict(),
  /** Product spec 1.13: importing an existing release package selects that version automatically (the one automatic human-decision exception); it is never finalized.
   * `not_applicable` = a version that cannot be selected at all (MuLaCover / supplied-score history). Receipts from before this rule carry no field. */
  auto_select: z.object({ state: z.enum(["selected", "not_applicable"]), reason: z.string().min(1).max(400), version_id: id,
    selected_at: z.string().datetime().nullable(), song_revision: z.number().int().nonnegative().nullable() }).strict().optional(),
  created_at: z.string().datetime(), updated_at: z.string().datetime(),
}).strict();
export type SongVersionImportReceipt = z.infer<typeof SongVersionImportReceipt>;
export const SongVersionRevalidation=z.object({import_id:id,version_id:id,version_sha256:sha,
  status:z.enum(["imported_requires_revalidation","revalidated"]),
  revalidation_result:SongVersionImportReceipt.shape.revalidation_result,updated_at:z.string().datetime(),
}).strict();
export type SongVersionRevalidation=z.infer<typeof SongVersionRevalidation>;

/** Explicitly authorize one NEW observation, never a historical music replay. */
export const SongVersionFreshObservationInput = z.object({
  confirm_provider:z.literal(true), method:z.enum(["r2t2","native_audio"]), idempotency_key:id,
  version_id:id.optional(),
  // A restored version's fresh observation stays the single Gemini model it always was (the dual-model lyrics flow runs through finish).
  model:z.literal(GEMINI_REQUEST_MODEL).default(GEMINI_REQUEST_MODEL).optional(),
}).strict().refine(value=>value.method==="native_audio"||value.model===undefined,{message:"R2T2不接受Native模型参数"});
export type SongVersionFreshObservationInput = z.input<typeof SongVersionFreshObservationInput>;
export const SongVersionFreshObservationQuery=z.object({idempotency_key:id}).strict();
export const SongVersionFreshObservation = z.object({
  observation_id:id,import_id:id,method:z.enum(["r2t2","native_audio"]),version_id:id,version_sha256:sha,audio:SongMaterialIdentity,
  status:z.enum(["submitting","completed","failed","submission_unknown"]),provider_attempted:z.boolean(),
  child_observation_id:id.nullable(),
  asr_transcription:R2T2TranscriptionResponse.nullable(),native_review:NativeAudioReview.nullable(),
  error_code:z.string().nullable(),created_at:z.string().datetime(),updated_at:z.string().datetime(),
}).strict();
export type SongVersionFreshObservation = z.infer<typeof SongVersionFreshObservation>;
export const SongVersionFreshObservations=z.object({observations:z.array(SongVersionFreshObservation)}).strict();
export type SongVersionFreshObservations=z.infer<typeof SongVersionFreshObservations>;
