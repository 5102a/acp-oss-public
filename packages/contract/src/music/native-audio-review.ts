import { z } from "zod";
import { SongMaterialIdentity, SongAssetReference, LyricsDocument } from "./song.ts";
const id = z.string().min(1).max(160), sha = z.string().regex(/^[a-f0-9]{64}$/);
/** Public snapshot uses provider-neutral model identifiers. Deployments may map these labels to their own
 *  configured review backends; stored receipts are validated against the same labels. */
export const GEMINI_REQUEST_MODEL = "reviewer-primary" as const;
/** Windowed fallback (2026-10-17): the full-song request of a master was rejected by the provider safety filter (HTTP 200, no candidates, promptFeedback.blockReason),
 *  so the SAME listening copy is observed as contiguous <= 60 s windows. `windowed` and `fallback_for_review_id` are accepted only together, and only when that review is a
 *  provider-block needs_review of the same version and audio (checked by the Runtime service, which owns the stored receipts). */
export const NATIVE_AUDIO_WINDOWED_METHOD = "runtime_native_audio_observation_windowed_v1" as const;
export const NATIVE_AUDIO_WINDOW_PLAN_VERSION = "native-audio-window-plan-v1" as const;
/** Secondary blind reviewer model label; independent from the primary reviewer. */
export const QWEN_REQUEST_MODEL = "reviewer-secondary" as const;
export const NATIVE_AUDIO_REQUEST_MODELS = [GEMINI_REQUEST_MODEL, QWEN_REQUEST_MODEL] as const;
export const NATIVE_AUDIO_GEMINI_ROUTE = "configured_primary_audio_reviewer" as const, NATIVE_AUDIO_QWEN_ROUTE = "configured_secondary_gateway" as const;
/** `windowed` goes with exactly one trigger: `fallback_for_review_id` (the Gemini full-song request was provider-blocked; Gemini only) or `recheck_for_report`
 *  (consensus_recheck: the pending dual lyrics report of the same version and audio names non-common items; both models). Checked by the Runtime service. */
export const CreateNativeAudioReview = z.object({
  idempotency_key: id, job_id: id, production_plan_id: id.nullable().default(null),
  model: z.enum(NATIVE_AUDIO_REQUEST_MODELS).default(GEMINI_REQUEST_MODEL),
  windowed: z.literal(true).optional(), fallback_for_review_id: id.optional(), recheck_for_report: SongMaterialIdentity.optional(),
}).strict();
/** The wire record of one secondary audio request, saved before the request is sent: the transport, the temp object upload url (null for inline base64) and the exact body
 *  the gateway reviewer hashed into request_sha256 (inline: the base64 payload replaced by `<audio:sha256>`; OSS: the body as sent, carrying the url). Re-read verification
 *  recomputes that body from the fixed instruction and this url and checks it against the gateway proof, so an OSS request is bound to its instruction too. */
export const NATIVE_AUDIO_OSS_URL = /^oss:\/\/[^\s/?#]+\/[^\s?#]+$/;
export const NativeAudioGatewayWire = z.object({
  transport: z.enum(["inline_base64", "object_temp_upload"]), oss_url: z.string().regex(NATIVE_AUDIO_OSS_URL).nullable(), hashed_body: z.string().min(1).max(400000),
}).strict().refine(value => (value.transport === "inline_base64") === (value.oss_url === null), "oss_url is null exactly for inline transport");
export type NativeAudioGatewayWire = z.infer<typeof NativeAudioGatewayWire>;
/** What the gateway proved about one Qwen audio request (mirrors assertGatewayOmniAudioProof in packages/runtime/src/media/omni-gateway-reviewer.ts). */
export const NativeAudioGatewayProof = z.object({
  schema: z.literal("acp-gateway-omni-audio-observation-v1"), source: z.literal("local_gateway"), material_id: id, mime: z.enum(["audio/flac", "audio/wav", "audio/mpeg"]),
  source_sha256: sha, wire_audio_data_sha256: sha, transport: z.enum(["inline_base64", "object_temp_upload"]), model: z.literal("reviewer-secondary"),
  returned_model: z.string().min(1).max(200), request_sha256: sha, response_sha256: sha, full_source_payload: z.literal(true),
}).strict();
export type NativeAudioGatewayProof = z.infer<typeof NativeAudioGatewayProof>;
export type CreateNativeAudioReview = z.input<typeof CreateNativeAudioReview>;
export const NativeAudioObservation = z.object({
  heard_lyrics: z.string(), coverage_complete: z.boolean(), audio_supported: z.boolean(),
  uncertain: z.boolean(), uncertainty_reasons: z.array(z.string()),
}).strict();
export type NativeAudioObservation = z.infer<typeof NativeAudioObservation>;
/** CPU-only admission of an existing generic native-Comfy source. Evidence is an explicitly
 * post-hoc API archive, never a provider ACK, a license certificate or an audio review. */
export const NativeComfyPosthocArchive = z.object({schema:z.literal('acp-native-comfy-yue2-posthoc-evidence-v1'),record_kind:z.literal('posthoc_archive_not_provider_ack'),api_prompt:z.record(z.string(),z.unknown())}).strict();
export const AdmitNativeComfySource = z.object({job_id:id,evidence:SongMaterialIdentity}).strict();
const NativeComfyAuditedSource = z.object({
 kind:z.literal('comfy_native_yue2_cloud_generate'), provider:z.literal('runninghub'),
 job_id:id,node_run_id:id,provider_task_id:id,runninghub_workflow_id:id,region:z.enum(['cn','international']),
 library_workflow_id:id,library_revision:z.number().int().positive(),library_doc_sha256:sha,
 request_sha256:sha,provider_request_body_sha256:sha,provider_prompt_sha256:sha,implementation_func_sha256:sha,
 checkpoint_sha256:sha,model_compute_dtype:z.literal('torch.bfloat16'),clip_parameter_dtype:z.literal('torch.bfloat16'),vae_dtype:z.literal('torch.float32'),
 posthoc_evidence:SongMaterialIdentity,dossier:SongMaterialIdentity.nullable(),candidate_input:SongMaterialIdentity.optional(),observation_audio:SongMaterialIdentity,
 abc:SongMaterialIdentity,load_observation:SongMaterialIdentity,artifact_count:z.literal(3),
 source_sample_rate:z.literal(48000),source_channels:z.literal(2),source_bits_per_sample:z.literal(16),source_total_samples:z.number().int().positive(),
 template_marker_is_task_identity:z.literal(false),evidence_scope:z.literal('posthoc_archive_not_provider_ack'),
 licensing_state:z.literal('not_assessed'),commercial_release_allowed:z.null(),
}).strict();
const nativeInputIdentity = (value: { dossier: unknown; candidate_input?: unknown }) => (value.dossier !== null) !== (value.candidate_input !== undefined);
/** Official node chain has no loader audit. Null means not observed, never a claimed FP32/BF16 measurement. */
export const NativeComfyOfficialSource = NativeComfyAuditedSource.omit({ load_observation: true }).extend({
 protocol:z.enum(['official-core-v2','official-instrumental-v1']), implementation_func_sha256:z.null(), checkpoint_sha256:z.null(),
 model_compute_dtype:z.null(),clip_parameter_dtype:z.null(),vae_dtype:z.null(),artifact_count:z.literal(2),
 checkpoint_name:z.literal('yue2_3b_bf16.safetensors'),precision_evidence:z.literal('not_observed'),
 score_plan:SongMaterialIdentity.optional(),score_transfer:SongMaterialIdentity.optional(),
}).strict().refine(nativeInputIdentity, 'Native source requires exactly one dossier or ordinary candidate input')
 .refine(value => value.protocol === 'official-instrumental-v1' ? !!value.score_plan && !!value.score_transfer : !value.score_plan && !value.score_transfer, 'Instrumental source requires original score and transfer proof');
export const NativeComfyYuE2AudioSource = z.union([NativeComfyAuditedSource.refine(nativeInputIdentity, 'Native source requires exactly one dossier or ordinary candidate input'), NativeComfyOfficialSource]);
export const NativeComfySourceAdmission = z.object({admission:z.literal('accepted_source_only'),
 source:NativeComfyYuE2AudioSource,assets:z.array(SongAssetReference).min(3).max(5),lyrics:LyricsDocument,
 audio:SongMaterialIdentity,abc:SongMaterialIdentity,dossier:SongMaterialIdentity.nullable(),candidate_input:SongMaterialIdentity.optional(),evidence:SongMaterialIdentity,
 source_format:z.object({sample_rate:z.literal(48000),channels:z.literal(2),bits_per_sample:z.literal(16),total_samples:z.number().int().positive()}).strict(),
 artistic_accepted:z.literal(false),lyrics_verified:z.literal(false),release_accepted:z.literal(false),
}).strict().refine(nativeInputIdentity, 'Native admission requires exactly one dossier or ordinary candidate input')
 .refine(value => value.assets.length === value.source.artifact_count + ('protocol' in value.source && value.source.protocol === 'official-instrumental-v1' ? 3 : 1), 'Native assets must match the protocol outputs and its manifest');
/** Source kinds of the deleted music routes (Music 3, T8, normal YuE2, MuLaCover; deleted 2026-11-07). Stored receipts that carry one still
 *  parse (read-only history), but no code reads their fields and no new receipt can carry one. */
export const RETIRED_MUSIC_SOURCE_KINDS = ["mulacover_cloud_task_adoption", "t8_local_saved_plan_render", "demo_production_plan", "t8_native_task_adoption",
  "t8_supplied_abc_cloud_render", "t8_edited_abc_cloud_render", "normal_yue2_cloud_v169_generate"] as const;
export const RetiredMusicAudioSource = z.object({ kind: z.enum(RETIRED_MUSIC_SOURCE_KINDS) }).passthrough();
// Derived master version (music gate spec W0 §3.3): the reviewed/report audio is the master M; the bytes heard are
// M's unique Runtime listening copy (`observation_audio`, FLAC mono 16 kHz, duration within 50 ms of M). Coverage is
// still the whole audio, recorded as `full_derived_master_listening_copy` (never relabeled as original audio).
export const DerivedMasterAudioSource = z.object({ kind: z.literal("derived_master_listening_copy"), parent_version_id: id, parent_job_id: id,
    parent_source_kind: id, source_audio: SongMaterialIdentity, master: SongMaterialIdentity, observation_audio: SongMaterialIdentity,
    separate_stems_node_run_id: id, mix_master_node_run_id: id, listening_copy_node_run_id: id, proof_config_sha256: sha,
    usage_purpose: z.enum(["personal", "research", "commercial", "editorial", "unknown"]),
    coverage: z.literal("full_derived_master_listening_copy") }).strict();
export const NativeAudioSource = z.union([DerivedMasterAudioSource, NativeComfyYuE2AudioSource, RetiredMusicAudioSource]);
/** One request of the windowed fallback: samples [start_sample, end_sample) of the listening copy, its own FLAC clip, request and response. `split` = this window was
 *  provider-blocked and replaced by its two halves (`half` 1/2, listed right after it); the leaves (status != split) cover [0, total_samples) exactly, in array order. */
export const NativeAudioWindowRecord = z.object({
  window_id: id, k: z.number().int().min(1), n: z.number().int().min(1), half: z.union([z.literal(1), z.literal(2)]).nullable(),
  start_sample: z.number().int().min(0), end_sample: z.number().int().min(1),
  clip_material: SongMaterialIdentity, clip_pcm_sha256: sha, request_material: SongMaterialIdentity, request_sha256: sha,
  response_material: SongMaterialIdentity.nullable(), http_status: z.number().int().min(100).max(599).nullable(), request_id: z.string().nullable(),
  returned_model: z.string().nullable(), response_id: z.string().nullable(), observation: NativeAudioObservation.nullable(),
  status: z.enum(["planned", "submitting", "observed", "needs_review", "failed", "submission_unknown", "split"]), error_code: z.string().nullable(),
  /** Qwen windows only: the gateway proof of this window's request (the clip is the proven source). */
  gateway_proof: NativeAudioGatewayProof.nullable().optional(),
  /** Qwen windows only: the wire record (transport, OSS url, hashed body) saved before the request was sent. */
  gateway_wire: NativeAudioGatewayWire.optional(),
}).strict();
export type NativeAudioWindowRecord = z.infer<typeof NativeAudioWindowRecord>;
/** Exactly one trigger: `fallback_for_review_id` (provider-blocked Gemini full-song review) or `recheck_for_report` (consensus_recheck of a pending dual lyrics report). */
export const NativeAudioWindowed = z.object({
  plan_version: z.literal(NATIVE_AUDIO_WINDOW_PLAN_VERSION), fallback_for_review_id: id.optional(), recheck_for_report: SongMaterialIdentity.optional(), source_pcm_sha256: sha,
  channels: z.number().int().min(1), window_count: z.number().int().min(1), windows: z.array(NativeAudioWindowRecord).min(1).max(64),
}).strict().refine(value => (value.fallback_for_review_id !== undefined) !== (value.recheck_for_report !== undefined), "windowed needs exactly one trigger");
export type NativeAudioWindowed = z.infer<typeof NativeAudioWindowed>;
export const NativeAudioReview = z.object({
  schema_version: z.literal(1), method: z.enum(["runtime_native_audio_observation_v1", NATIVE_AUDIO_WINDOWED_METHOD]), review_id: id,
  project_id: id, song_id: id, version_id: id, version_sha256: sha, lyrics_sha256: sha,
  job_id: id, production_plan_id: id.nullable(), node_run_id: id, audio: SongMaterialIdentity,
  source: NativeAudioSource.optional(),
  source_bytes: z.number().int().positive(), sample_rate: z.number().int().positive(),
  total_samples: z.number().int().positive(),
  // full_derived_master_listening_copy: whole master heard through its verified listening copy (derived masters only).
  // full_windowed_master_listening_copy: the same listening copy heard as contiguous windows that cover it exactly (method windowed only).
  coverage: z.enum(["full_original_audio", "full_derived_master_listening_copy", "full_windowed_master_listening_copy"]),
  requested_model: z.string(), returned_model: z.string().nullable(), response_id: z.string().nullable(), request_id: z.string().nullable(),
  http_status: z.number().int().min(100).max(599).nullable(),
  provider_route: z.enum([NATIVE_AUDIO_GEMINI_ROUTE, NATIVE_AUDIO_QWEN_ROUTE]), instruction_sha256: sha, request_sha256: sha,
  request_material: SongMaterialIdentity, response_material: SongMaterialIdentity.nullable(),
  observation_material: SongMaterialIdentity.nullable(), observation: NativeAudioObservation.nullable(),
  status: z.enum(["submitting", "observed", "needs_review", "failed", "submission_unknown"]),
  error_code: z.string().nullable(), created_at: z.string(), updated_at: z.string(),
  windowed: NativeAudioWindowed.optional(),
  /** Qwen full-song receipts only: the gateway proof (source sha = heard listening copy, returned model, request/response sha); null until the gateway answered. */
  gateway_proof: NativeAudioGatewayProof.nullable().optional(),
  /** Qwen full-song receipts only: the wire record (transport, OSS url, hashed body) saved before the request was sent. */
  gateway_wire: NativeAudioGatewayWire.optional(),
}).strict().superRefine((value, ctx) => {
  const qwen = value.provider_route === NATIVE_AUDIO_QWEN_ROUTE;
  if (qwen !== (value.requested_model === QWEN_REQUEST_MODEL)) ctx.addIssue({ code: "custom", message: "The Qwen model goes through the gateway route only, and the gateway route only carries it" });
  if (value.gateway_proof !== undefined && (!qwen || value.windowed !== undefined)) ctx.addIssue({ code: "custom", message: "gateway_proof belongs to Qwen full-song receipts" });
  if (value.windowed && value.windowed.fallback_for_review_id !== undefined && qwen) ctx.addIssue({ code: "custom", message: "The provider-block windowed fallback is Gemini-only" });
  if (value.windowed && value.windowed.windows.some(window => window.gateway_proof !== undefined) && !qwen) ctx.addIssue({ code: "custom", message: "Window gateway proofs belong to Qwen windows" });
  if (value.gateway_wire !== undefined && (!qwen || value.windowed !== undefined)) ctx.addIssue({ code: "custom", message: "gateway_wire belongs to Qwen full-song receipts" });
  if (value.windowed && value.windowed.windows.some(window => window.gateway_wire !== undefined) && !qwen) ctx.addIssue({ code: "custom", message: "Window gateway wire records belong to Qwen windows" });
  if (value.production_plan_id === null && (!value.source || value.source.kind === "demo_production_plan")) ctx.addIssue({ code: "custom", message: "Null plan requires verified native source" });
  const derived = value.source?.kind === "derived_master_listening_copy";
  const windowedMethod = value.method === NATIVE_AUDIO_WINDOWED_METHOD;
  if (derived !== (value.coverage === "full_derived_master_listening_copy" || value.coverage === "full_windowed_master_listening_copy")) ctx.addIssue({ code: "custom", message: "Listening-copy coverage is only for derived master sources" });
  if (windowedMethod !== (value.coverage === "full_windowed_master_listening_copy") || windowedMethod !== (value.windowed !== undefined)) ctx.addIssue({ code: "custom", message: "Windowed method, coverage and window plan go together" });
  if (value.windowed) {
    const windows = value.windowed.windows, leaves = windows.filter(window => window.status !== "split");
    let cursor = 0, contiguous = leaves.length > 0;
    for (const leaf of leaves) { if (leaf.start_sample !== cursor || leaf.end_sample <= leaf.start_sample) contiguous = false; cursor = leaf.end_sample; }
    if (!contiguous || cursor !== value.total_samples) ctx.addIssue({ code: "custom", message: "Window leaves must be contiguous and cover the whole listening copy" });
    windows.forEach((window, index) => {
      if (window.status !== "split") return;
      const first = windows[index + 1], second = windows[index + 2];
      if (window.half !== null || !first || !second || first.half !== 1 || second.half !== 2 || first.k !== window.k || second.k !== window.k || first.start_sample !== window.start_sample || first.end_sample !== second.start_sample || second.end_sample !== window.end_sample) ctx.addIssue({ code: "custom", message: "A split window is followed by its two exact halves" });
    });
  }
  if (value.source?.kind === "derived_master_listening_copy" && (value.production_plan_id !== null || value.source.master.material_id !== value.audio.material_id || value.source.master.sha256 !== value.audio.sha256 || value.source.observation_audio.material_id === value.audio.material_id)) ctx.addIssue({ code: "custom", message: "Derived master review needs null plan, audio = master and a separate listening copy" });
  if(value.source?.kind==='comfy_native_yue2_cloud_generate'&&(value.production_plan_id!==null||value.source.observation_audio.material_id!==value.audio.material_id||value.source.observation_audio.sha256!==value.audio.sha256))ctx.addIssue({code:'custom',message:'Native source needs a null plan and audio = its observation audio'});
});
export type NativeAudioReview = z.infer<typeof NativeAudioReview>;
export const NativeAudioReviews = z.object({ reviews: z.array(NativeAudioReview) }).strict();
