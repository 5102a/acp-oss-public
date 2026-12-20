import { z } from "zod";

/**
 * v0.3 Increment C — audio / subtitle / timeline / delivery metadata and the
 * five backend-agnostic media pipeline contracts (3.4 / 3.5).
 *
 * These contracts are provider-agnostic: they never name a vendor endpoint.
 * Subtitle timing is authoritative from the produced TTS audio + script
 * dialogue lines (never an ASR guess). FFmpeg is driven only by typed requests
 * turned into an argument array (no arbitrary shell strings).
 */

// ---------------------------------------------------------------------------
// Media metadata (attached to Material v2 records)
// ---------------------------------------------------------------------------
export const AudioMeta = z
  .object({
    duration_sec: z.number().positive(),
    sample_rate_hz: z.number().int().positive(),
    channels: z.number().int().min(1).max(2),
    codec: z.string().min(1),
    kind: z.enum(["dialogue", "bgm", "sfx", "mixed"]),
  })
  .strict();
export type AudioMeta = z.infer<typeof AudioMeta>;

/** One spoken line. Timing comes from the produced TTS audio, not ASR. */
export const DialogueLine = z
  .object({
    speaker: z.string().min(1),
    text: z.string().min(1),
    /** seconds within the produced audio the line starts at. */
    start_sec: z.number().nonnegative(),
    /** seconds within the produced audio the line ends at. */
    end_sec: z.number().positive(),
    voice_profile: z.string().min(1),
  })
  .strict();
export type DialogueLine = z.infer<typeof DialogueLine>;

export const SubtitleMeta = z
  .object({
    format: z.enum(["srt", "ass"]),
    lines: z.array(DialogueLine).min(1),
    /** safe-area vertical margin fraction (0..1) used by the style preset. */
    safe_area_fraction: z.number().min(0).max(0.5).default(0.08),
    style_preset: z.string().min(1).default("default"),
  })
  .strict();
export type SubtitleMeta = z.infer<typeof SubtitleMeta>;

export const VideoMeta = z
  .object({
    duration_sec: z.number().positive(),
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    fps: z.number().positive(),
    codec: z.string().min(1),
    playable: z.boolean(),
  })
  .strict();
export type VideoMeta = z.infer<typeof VideoMeta>;

/** Immutable, versioned delivery asset. v2 must never overwrite v1. */
export const DeliveryAssetMeta = z
  .object({
    delivery_id: z.string().min(1),
    version: z.number().int().positive(),
    project_id: z.string().min(1),
    /** Source snapshot + graph revision this delivery was built from. */
    snapshot_id: z.string().min(1),
    graph_revision: z.number().int().nonnegative(),
    /** Traceability: which shots / audio / subtitle materials went in. */
    shot_material_ids: z.array(z.string()).default([]),
    audio_material_ids: z.array(z.string()).default([]),
    subtitle_material_id: z.string().nullable().default(null),
    cover_material_id: z.string().nullable().default(null),
    duration_sec: z.number().positive(),
    sha256: z.string().min(1),
    created_at: z.string().min(1),
  })
  .strict();
export type DeliveryAssetMeta = z.infer<typeof DeliveryAssetMeta>;

// ---------------------------------------------------------------------------
// Five backend-agnostic media pipeline contracts (typed I/O)
// ---------------------------------------------------------------------------

export const TtsInput = z
  .object({
    speaker: z.string().min(1),
    text: z.string().min(1),
    voice_profile: z.string().min(1).default("default"),
    language: z.string().min(1).default("Chinese"),
  })
  .strict();
export const TtsVoiceEngine = z.enum(["qwen3_gpu", "sapi", "ffmpeg_fallback"]);
export const TtsOutput = z
  .object({
    audio_material_id: z.string().min(1),
    meta: AudioMeta,
    voice_engine: TtsVoiceEngine.default("qwen3_gpu"),
    voice_id: z.string().min(1).nullable().default(null),
    degraded: z.boolean().default(false),
  })
  .strict();

export const AudioMixInput = z
  .object({
    dialogue_material_ids: z.array(z.string()).min(1),
    bgm_material_id: z.string().nullable().default(null),
    sfx_material_ids: z.array(z.string()).default([]),
    /** linear gain for each layer. */
    dialogue_gain_db: z.number().default(0),
    bgm_gain_db: z.number().default(-18),
    sfx_gain_db: z.number().default(0),
    /** duck BGM under dialogue (seconds). */
    duck_sec: z.number().nonnegative().default(0.5),
    /** loudness normalization target LUFS. */
    loudness_lufs: z.number().default(-16),
    fade_in_sec: z.number().nonnegative().default(0),
    fade_out_sec: z.number().nonnegative().default(0),
  })
  .strict();
export const AudioMixOutput = z.object({ mixed_audio_material_id: z.string().min(1), meta: AudioMeta }).strict();

export const SubtitleComposeInput = z
  .object({
    dialogue_lines: z.array(DialogueLine).min(1),
    format: z.enum(["srt", "ass"]).default("srt"),
    style_preset: z.string().default("default"),
  })
  .strict();
export const SubtitleComposeOutput = z.object({ subtitle_material_id: z.string().min(1), meta: SubtitleMeta }).strict();

export const VideoAssembleInput = z
  .object({
    shot_material_ids: z.array(z.string()).min(1),
    mixed_audio_material_id: z.string().min(1),
    subtitle_material_id: z.string().nullable().default(null),
    subtitle_mode: z.enum(["burn_in", "sidecar", "none"]).default("burn_in"),
    cover_material_id: z.string().nullable().default(null),
    width: z.number().int().positive().default(1024),
    height: z.number().int().positive().default(576),
    fps: z.number().positive().default(24),
  })
  .strict();
export const VideoAssembleOutput = z.object({ video_material_id: z.string().min(1), meta: VideoMeta }).strict();

export const MediaInspectInput = z.object({ material_id: z.string().min(1) }).strict();
export const MediaInspectOutput = z
  .object({ material_id: z.string().min(1), kind: z.enum(["audio", "video", "other"]), duration_sec: z.number().nullable(), playable: z.boolean(), detail: z.record(z.string(), z.unknown()) })
  .strict();
