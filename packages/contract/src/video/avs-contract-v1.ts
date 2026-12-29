import { z } from "zod";
import { MV_OUTLINE_MUSIC } from "./mv-outline.ts";

/**
 * Frozen ACP x AVS cross-repo MV contract v1.0, byte-aligned with the three
 * authoritative Draft 2020-12 JSON Schemas:
 * - music_timeline.v1.schema.json
 * - hybrid_render_job.v1.schema.json
 * - render_artifact_receipt.v1.schema.json
 *
 * Pure browser-safe leaf module: depends on `zod` and `mv-outline.ts` only (zero `node:*` imports).
 * Every object schema is `.strict()` so JSON Schema exports `additionalProperties: false`.
 */

export const AVS_MUSIC_TIMELINE_SCHEMA = "music_timeline.v1" as const;
export const AVS_HYBRID_RENDER_JOB_SCHEMA = "hybrid_render_job.v1" as const;
export const AVS_RENDER_ARTIFACT_RECEIPT_SCHEMA = "render_artifact_receipt.v1" as const;

export const AVS_SAMPLE_RATE_HZ = 48000 as const;
export const AVS_FPS_VALUES = [24, 30] as const;
export const AVS_DEFAULT_FPS = 24 as const;
export const AVS_DURATION_TOLERANCE_MS = 100 as const;
export const AVS_BEAT_CUT_SYNC_THRESHOLD_MS = 80 as const;
export const AVS_TEMPLATE_VERSION_DEFAULT = "1.0.0" as const;

export const AVS_ASPECT_PRESETS = ["16:9", "9:16"] as const;
export const AvsAspectPreset = z.enum(AVS_ASPECT_PRESETS);
export type AvsAspectPreset = z.infer<typeof AvsAspectPreset>;

export const AVS_RESOLUTION_BY_ASPECT: Readonly<Record<AvsAspectPreset, { width: number; height: number }>> = {
  "16:9": { width: 1920, height: 1080 },
  "9:16": { width: 1080, height: 1920 },
};

export const AvsFps = z.union([z.literal(24), z.literal(30)]);
export type AvsFps = z.infer<typeof AvsFps>;

export const AVS_RENDER_MODES = ["code_motion", "ai_video", "hybrid_composite"] as const;
export const AvsRenderMode = z.enum(AVS_RENDER_MODES);
export type AvsRenderMode = z.infer<typeof AvsRenderMode>;

export const AVS_LYRIC_OVERLAY_MODES = ["overlay_layer", "ass_burnin", "none"] as const;
export const AvsLyricOverlayMode = z.enum(AVS_LYRIC_OVERLAY_MODES);
export type AvsLyricOverlayMode = z.infer<typeof AvsLyricOverlayMode>;

export const AVS_FONT_FAMILIES = [
  "PingFang SC",
  "Hiragino Sans GB",
  "STHeiti Medium",
  "Songti SC",
  "Noto Sans CJK SC",
  "Noto Serif CJK SC",
  "CustomAssetFont",
] as const;
export const AvsFontFamily = z.enum(AVS_FONT_FAMILIES);
export type AvsFontFamily = z.infer<typeof AvsFontFamily>;

export const AVS_ARTIFACT_ROLES = [
  "final_mv",
  "clean_mv",
  "shot_clip",
  "preview_thumbnail",
  "contact_sheet",
] as const;
export const AvsArtifactRole = z.enum(AVS_ARTIFACT_ROLES);
export type AvsArtifactRole = z.infer<typeof AvsArtifactRole>;

export const AVS_REWORK_REASONS = [
  "beat_sync_exceeded",
  "black_frame",
  "freeze_frame",
  "flash_frame",
  "silence_gap",
  "lyric_overflow",
  "decode_error",
  "asset_hash_mismatch",
  "manual_review",
] as const;
export const AvsReworkReason = z.enum(AVS_REWORK_REASONS);
export type AvsReworkReason = z.infer<typeof AvsReworkReason>;

export const AVS_EXIT_CODES = {
  ok: 0,
  failed: 1,
  needs_review: 2,
} as const;
export const AvsExitCode = z.union([z.literal(0), z.literal(1), z.literal(2)]);
export type AvsExitCode = z.infer<typeof AvsExitCode>;
export const AvsReceiptStatus = z.enum(["ok", "failed", "needs_review"]);
export type AvsReceiptStatus = z.infer<typeof AvsReceiptStatus>;

export function avsStatusOfExitCode(exitCode: number): AvsReceiptStatus {
  if (exitCode === AVS_EXIT_CODES.ok) return "ok";
  if (exitCode === AVS_EXIT_CODES.needs_review) return "needs_review";
  return "failed";
}

export function avsExitCodeOfStatus(status: AvsReceiptStatus): AvsExitCode {
  return AVS_EXIT_CODES[status];
}

/** Whitelisted deterministic AVS code-motion template IDs (exact frozen set of 14). */
export const AVS_TEMPLATE_IDS = [
  "atmos.starfield_drift",
  "atmos.horizon_mist",
  "atmos.ink_wash_flow",
  "atmos.rain_glass_bokeh",
  "atmos.soft_organic_gradient",
  "rhythm.spectrum_bars",
  "rhythm.pulse_rings",
  "rhythm.particle_burst",
  "rhythm.geometric_tunnel",
  "rhythm.synthwave_grid",
  "rhythm.glitch_beat",
  "typo.kinetic_title",
  "typo.lyric_focus",
  "plate.ken_burns_image",
] as const;
export const AvsTemplateId = z.enum(AVS_TEMPLATE_IDS);
export type AvsTemplateId = z.infer<typeof AvsTemplateId>;

export const AvsSectionLabel = z.enum(MV_OUTLINE_MUSIC);
export type AvsSectionLabel = z.infer<typeof AvsSectionLabel>;

// ---- Shared regexes matching frozen Draft 2020-12 $defs byte-for-byte --------------------------------------------------

export const AVS_SAFE_RELPATH_RE = /^(?!\/)(?!.*:\/\/)(?!.*\\)(?!.*:)(?!.*(?:^|\/)\.\.(?:\/|$))(?!.*(?:^|\/)\.(?:\/|$))(?!.*\/\/)[A-Za-z0-9._/-]*[A-Za-z0-9_-]$/;
export const AVS_SAFE_MP4_RELPATH_RE = /^(?!\/)(?!.*:\/\/)(?!.*\\)(?!.*:)(?!.*(?:^|\/)\.\.(?:\/|$))(?!.*(?:^|\/)\.(?:\/|$))(?!.*\/\/)[A-Za-z0-9._/-]+\.[mM][pP]4$/;
export const AVS_SAFE_JSON_RELPATH_RE = /^(?!\/)(?!.*:\/\/)(?!.*\\)(?!.*:)(?!.*(?:^|\/)\.\.(?:\/|$))(?!.*(?:^|\/)\.(?:\/|$))(?!.*\/\/)[A-Za-z0-9._/-]+\.[jJ][sS][oO][nN]$/;
export const AVS_SAFE_AUDIO_RELPATH_RE = /^(?!\/)(?!.*:\/\/)(?!.*\\)(?!.*:)(?!.*(?:^|\/)\.\.(?:\/|$))(?!.*(?:^|\/)\.(?:\/|$))(?!.*\/\/)[A-Za-z0-9._/-]+\.(?:[wW][aA][vV]|[fF][lL][aA][cC]|[mM][pP]3)$/;
export const AVS_SAFE_IMAGE_RELPATH_RE = /^(?!\/)(?!.*:\/\/)(?!.*\\)(?!.*:)(?!.*(?:^|\/)\.\.(?:\/|$))(?!.*(?:^|\/)\.(?:\/|$))(?!.*\/\/)[A-Za-z0-9._/-]+\.(?:[pP][nN][gG]|[jJ][pP][eE]?[gG]|[wW][eE][bB][pP])$/;
export const AVS_SAFE_FONT_RELPATH_RE = /^(?!\/)(?!.*:\/\/)(?!.*\\)(?!.*:)(?!.*(?:^|\/)\.\.(?:\/|$))(?!.*(?:^|\/)\.(?:\/|$))(?!.*\/\/)[A-Za-z0-9._/-]+\.(?:[tT][tT][fF]|[oO][tT][fF]|[tT][tT][cC])$/;

export const AvsSha256 = z.string().regex(/^[0-9a-f]{64}$/, "必须是 64 位小写十六进制 SHA-256");
export const AvsSafeId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/, "必须是安全的便携 ID（最长 64，不含空格或路径分隔符）");
export const AvsShotId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/, "镜头 ID 仅含 ASCII 字母数字下划线连字符，长度 1..64");
export const AvsIdempotencyKey = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/, "idempotency_key 须匹配 ^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$");
export const AvsHexColor = z.string().regex(/^#[0-9a-fA-F]{6}$/, "必须是 #RRGGBB 六位十六进制颜色值");
export const AvsSemver = z.string().regex(/^[0-9]+\.[0-9]+\.[0-9]+$/, "必须是 x.y.z 语义化版本号");
export const AvsDateTime = z.string().datetime({ offset: true });
export const AvsPlainTextShort = z.string().min(1).max(128).regex(/^[^<>{}\\\x00-\x1f]+$/, "单行纯文本，禁止尖括号、花括号、反斜杠与控制字符");
export const AvsUnitInterval = z.number().finite().min(0.0).max(1.0);
export const AvsPlanStamp = z.string().regex(/^avs(?:-hybrid)?-v1:[0-9a-f]{64}$/, "plan_stamp 须匹配 ^avs(?:-hybrid)?-v1:[0-9a-f]{64}$");
export const AvsLanguageTag = z.string().regex(/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*(?:\+[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*)?$/);

/**
 * Validates that a path is a clean ASCII relative POSIX path (<= 260 chars) inside the workspace.
 * Rejects absolute paths, Windows drive letters, colons, URL schemes, backslashes, empty segments,
 * `.` / `..` segments, trailing dots/slashes, non-ASCII characters, and control characters.
 */
export function isSafeAvsRelPath(value: string): boolean {
  if (typeof value !== "string" || value.length < 1 || value.length > 260) return false;
  return AVS_SAFE_RELPATH_RE.test(value);
}

export const AvsPosixRelPath = z.string().min(1).max(260).regex(
  AVS_SAFE_RELPATH_RE,
  "必须是合法的 ASCII 相对 POSIX 路径（<=260），禁止绝对路径、.. 越界、冒号、反斜杠或 URL",
);
export type AvsPosixRelPath = z.infer<typeof AvsPosixRelPath>;

export const AvsSafeMp4RelPath = z.string().min(5).max(260).regex(AVS_SAFE_MP4_RELPATH_RE, "必须是合法的 .mp4 相对 POSIX 路径（<=260）");
export const AvsSafeJsonRelPath = z.string().min(6).max(260).regex(AVS_SAFE_JSON_RELPATH_RE, "必须是合法的 .json 相对 POSIX 路径（<=260）");
export const AvsSafeAudioRelPath = z.string().min(5).max(260).regex(AVS_SAFE_AUDIO_RELPATH_RE, "必须是合法的 .wav/.flac/.mp3 相对 POSIX 路径（<=260）");
export const AvsSafeImageRelPath = z.string().min(5).max(260).regex(AVS_SAFE_IMAGE_RELPATH_RE, "必须是合法的 .png/.jpg/.jpeg/.webp 相对 POSIX 路径（<=260）");
export const AvsSafeFontRelPath = z.string().min(5).max(260).regex(AVS_SAFE_FONT_RELPATH_RE, "必须是合法的 .ttf/.otf/.ttc 相对 POSIX 路径（<=260）");

/** Lowercase forbidden tokens for executable code and paid/cloud execution bypass checks. */
export const AVS_FORBIDDEN_PARAM_KEYS: ReadonlySet<string> = new Set([
  "code",
  "script",
  "eval",
  "function",
  "exec",
  "command",
  "shell",
  "python",
  "js",
  "javascript",
  "ffmpeg_filter",
  "filter_complex",
  "expression",
  "__proto__",
  "constructor",
  "prototype",
  "runninghub",
  "seedance",
  "prerendered_clip",
  "ai_video",
  "hybrid_composite",
  "cloud",
  "workflow_id",
  "native_comfy",
]);

function hasUniqueItems(items: readonly string[]): boolean {
  return new Set(items).size === items.length;
}

// ---- 1. music_timeline.v1 ------------------------------------------------------------------------------------------------

export const MusicTimelineGeneratorConfig = z.object({
  analysis_sample_rate_hz: z.union([z.literal(22050), z.literal(24000), z.literal(48000)]),
  hop_length: z.number().int().min(64).max(4096),
  hop_ms: z.number().int().min(1).max(1000),
  frame_length: z.number().int().min(256).max(8192).optional(),
  bpm_hint: z.number().finite().min(20.0).max(300.0).nullable().optional(),
  deterministic_seed: z.number().int().min(0).max(2147483647),
}).strict();

export const MusicTimelineGenerator = z.object({
  tool: z.string().min(1).max(64),
  tool_version: z.string().min(1).max(64),
  backend: z.enum(["librosa", "avs.rhythm", "hybrid_offline"]),
  backend_version: z.string().min(1).max(64).optional(),
  generated_at: AvsDateTime,
  config_fingerprint: AvsSha256,
  config: MusicTimelineGeneratorConfig,
}).strict();

export const MusicTimelineLoudness = z.object({
  integrated_lufs: z.number().finite().min(-70.0).max(0.0).nullable(),
  true_peak_dbtp: z.number().finite().min(-96.0).max(6.0).nullable(),
  lra_lu: z.number().finite().min(0.0).max(60.0).nullable().optional(),
  method: z.enum(["ffmpeg_ebur128", "pcm_peak_fallback"]),
}).strict();

export const MusicTimelineAudio = z.object({
  source_id: AvsSafeId,
  source_relpath: AvsPosixRelPath,
  source_sha256: AvsSha256,
  normalized_relpath: AvsPosixRelPath,
  normalized_sha256: AvsSha256,
  sample_rate_hz: z.literal(AVS_SAMPLE_RATE_HZ),
  channels: z.number().int().min(1).max(2),
  total_samples: z.number().int().min(1).max(172800000),
  duration_ms: z.number().int().min(1).max(3600000),
  loudness: MusicTimelineLoudness,
}).strict();
export type MusicTimelineAudio = z.infer<typeof MusicTimelineAudio>;

export const MusicTimelineTempoSegment = z.object({
  start_ms: z.number().int().min(0),
  end_ms: z.number().int().min(1),
  start_frame: z.number().int().min(0),
  end_frame: z.number().int().min(1),
  bpm: z.number().finite().min(20.0).max(300.0),
  confidence: AvsUnitInterval,
}).strict();

export const MusicTimelineTiming = z.object({
  fps: z.number().int().min(1).max(120),
  total_frames: z.number().int().min(1).max(432000),
  bpm: z.number().finite().min(20.0).max(300.0),
  bpm_confidence: AvsUnitInterval,
  first_beat_ms: z.number().int().min(0).nullable().optional(),
  time_signature: z.object({
    numerator: z.number().int().min(1).max(16),
    denominator: z.union([z.literal(2), z.literal(4), z.literal(8), z.literal(16)]),
  }).strict(),
  tempo_map: z.array(MusicTimelineTempoSegment).max(128).optional(),
}).strict();
export type MusicTimelineTiming = z.infer<typeof MusicTimelineTiming>;

export const MusicTimelineBeatEvent = z.object({
  index: z.number().int().min(0),
  time_ms: z.number().int().min(0),
  frame: z.number().int().min(0),
  bar_index: z.number().int().min(0),
  beat_in_bar: z.number().int().min(1).max(16),
  is_downbeat: z.boolean(),
  strength: AvsUnitInterval,
  confidence: AvsUnitInterval,
}).strict();
export type MusicTimelineBeatEvent = z.infer<typeof MusicTimelineBeatEvent>;

export const MusicTimelineDownbeatEvent = z.object({
  bar_index: z.number().int().min(0),
  beat_index: z.number().int().min(0),
  time_ms: z.number().int().min(0),
  frame: z.number().int().min(0),
  confidence: AvsUnitInterval,
}).strict();
export type MusicTimelineDownbeatEvent = z.infer<typeof MusicTimelineDownbeatEvent>;

export const MusicTimelineEnergyCurve = z.object({
  step_ms: z.number().int().min(1).max(1000),
  normalization: z.enum(["peak_0_1", "percentile99_0_1"]),
  values: z.array(AvsUnitInterval).min(1).max(400000),
  onset_strength: z.array(AvsUnitInterval).min(1).max(400000).optional(),
  band_energy: z.object({
    low: z.array(AvsUnitInterval).min(1),
    mid: z.array(AvsUnitInterval).min(1),
    high: z.array(AvsUnitInterval).min(1),
  }).strict().optional(),
}).strict();
export type MusicTimelineEnergyCurve = z.infer<typeof MusicTimelineEnergyCurve>;

export const MusicTimelineSection = z.object({
  id: AvsSafeId,
  label: AvsSectionLabel,
  start_ms: z.number().int().min(0),
  end_ms: z.number().int().min(1),
  start_frame: z.number().int().min(0),
  end_frame: z.number().int().min(1),
  mean_energy: AvsUnitInterval,
  peak_energy: AvsUnitInterval.optional(),
  confidence: AvsUnitInterval.optional(),
}).strict();
export type MusicTimelineSection = z.infer<typeof MusicTimelineSection>;

export const MusicTimelineLyricWord = z.object({
  text: z.string().min(1).max(64),
  start_ms: z.number().int().min(0),
  end_ms: z.number().int().min(1),
  start_frame: z.number().int().min(0),
  end_frame: z.number().int().min(1),
  confidence: AvsUnitInterval.optional(),
}).strict();

export const MusicTimelineLyricLine = z.object({
  index: z.number().int().min(1),
  id: AvsSafeId,
  start_ms: z.number().int().min(0),
  end_ms: z.number().int().min(1),
  start_frame: z.number().int().min(0),
  end_frame: z.number().int().min(1),
  text: z.string().min(1).max(512),
  translation: z.string().min(1).max(512).nullable().optional(),
  section_id: AvsSafeId.nullable().optional(),
  words: z.array(MusicTimelineLyricWord).max(128).optional(),
}).strict();
export type MusicTimelineLyricLine = z.infer<typeof MusicTimelineLyricLine>;

export const MusicTimelineLyrics = z.object({
  aligned_audio_sha256: AvsSha256,
  source_format: z.enum(["lrc", "srt", "none"]),
  source_relpath: AvsPosixRelPath.nullable(),
  source_sha256: AvsSha256.nullable(),
  language: AvsLanguageTag.nullable().optional(),
  lines: z.array(MusicTimelineLyricLine).max(4096),
}).strict().superRefine((lyrics, ctx) => {
  const err = (path: (string | number)[], message: string) =>
    ctx.addIssue({ code: z.ZodIssueCode.custom, path, message });
  if (lyrics.source_format === "none") {
    if (lyrics.source_relpath !== null) err(["source_relpath"], "source_format=none 时 source_relpath 必须为 null");
    if (lyrics.source_sha256 !== null) err(["source_sha256"], "source_format=none 时 source_sha256 必须为 null");
    if (lyrics.lines.length > 0) err(["lines"], "source_format=none 时 lines 必须为空数组");
  } else {
    if (typeof lyrics.source_relpath !== "string") err(["source_relpath"], `source_format=${lyrics.source_format} 时必须提供 source_relpath`);
    if (typeof lyrics.source_sha256 !== "string") err(["source_sha256"], `source_format=${lyrics.source_format} 时必须提供 source_sha256`);
  }
});
export type MusicTimelineLyrics = z.infer<typeof MusicTimelineLyrics>;

export const MusicTimelineV1 = z.object({
  schema_version: z.literal(AVS_MUSIC_TIMELINE_SCHEMA),
  generator: MusicTimelineGenerator,
  audio: MusicTimelineAudio,
  timing: MusicTimelineTiming,
  beats: z.array(MusicTimelineBeatEvent).max(20000),
  downbeats: z.array(MusicTimelineDownbeatEvent).max(5000),
  energy_curve: MusicTimelineEnergyCurve,
  sections: z.array(MusicTimelineSection).min(1).max(64),
  lyrics: MusicTimelineLyrics,
}).strict().superRefine((timeline, ctx) => {
  const err = (path: (string | number)[], message: string) =>
    ctx.addIssue({ code: z.ZodIssueCode.custom, path, message });

  if (timeline.lyrics.aligned_audio_sha256 !== timeline.audio.normalized_sha256) {
    err(["lyrics", "aligned_audio_sha256"], "lyrics.aligned_audio_sha256 必须等于 audio.normalized_sha256");
  }

  const expectedSamples = (timeline.audio.duration_ms * timeline.audio.sample_rate_hz) / 1000;
  const sampleTol = Math.ceil(timeline.audio.sample_rate_hz / 1000);
  if (Math.abs(timeline.audio.total_samples - expectedSamples) > sampleTol) {
    err(["audio", "total_samples"], `total_samples=${timeline.audio.total_samples} 与 duration_ms=${timeline.audio.duration_ms}、sample_rate_hz=${timeline.audio.sample_rate_hz} 不一致`);
  }

  const limitMs = timeline.audio.duration_ms + AVS_DURATION_TOLERANCE_MS;
  for (let i = 0; i < timeline.beats.length; i++) {
    const beat = timeline.beats[i]!;
    if (beat.time_ms > limitMs) err(["beats", i, "time_ms"], `拍点时间 ${beat.time_ms}ms 超出音频时长`);
    if (i > 0 && beat.time_ms < timeline.beats[i - 1]!.time_ms) {
      err(["beats", i, "time_ms"], "拍点时间必须单调非递减");
    }
  }

  for (let i = 0; i < timeline.sections.length; i++) {
    const section = timeline.sections[i]!;
    if (section.end_ms <= section.start_ms) err(["sections", i, "end_ms"], "乐段结束时间必须大于开始时间");
    if (section.end_frame <= section.start_frame) err(["sections", i, "end_frame"], "乐段结束帧必须大于开始帧");
    if (section.end_ms > limitMs) err(["sections", i, "end_ms"], `乐段 ${section.id} 结束时间超出音频时长`);
    if (i > 0) {
      const prev = timeline.sections[i - 1]!;
      if (section.start_ms < prev.end_ms || section.start_frame < prev.end_frame) {
        err(["sections", i], "乐段必须按时间递增且不重叠");
      }
    }
  }

  for (let i = 0; i < timeline.lyrics.lines.length; i++) {
    const line = timeline.lyrics.lines[i]!;
    if (line.end_ms <= line.start_ms) err(["lyrics", "lines", i, "end_ms"], `歌词行 #${line.index} 结束时间必须晚于开始时间`);
    if (line.end_ms > limitMs) err(["lyrics", "lines", i, "end_ms"], `歌词行 #${line.index} 超出音频时长`);
    if (line.end_frame <= line.start_frame) err(["lyrics", "lines", i, "end_frame"], `歌词行 #${line.index} 结束帧必须大于开始帧`);
    if (i > 0) {
      const prev = timeline.lyrics.lines[i - 1]!;
      if (line.index <= prev.index || line.start_ms < prev.end_ms) {
        err(["lyrics", "lines", i], `歌词行 #${line.index} 与前一行乱序或重叠`);
      }
    }
  }
});
export type MusicTimelineV1 = z.infer<typeof MusicTimelineV1>;

// ---- 2. hybrid_render_job.v1 ---------------------------------------------------------------------------------------------

export const AvsShotTimingFrames = z.object({
  mode: z.literal("frames"),
  start_frame: z.number().int().min(0).max(431999),
  end_frame: z.number().int().min(1).max(432000),
}).strict();

export const AvsShotTimingBeatRange = z.object({
  mode: z.literal("beat_range"),
  start_beat: z.number().int().min(0).max(19999),
  end_beat: z.number().int().min(1).max(20000),
  beat_offset_frames: z.number().int().min(-12).max(12).optional(),
}).strict();

export const AvsShotTimingSectionRef = z.object({
  mode: z.literal("section_ref"),
  section_id: AvsSafeId,
  sub_index: z.number().int().min(0).max(63).optional(),
  sub_count: z.number().int().min(1).max(64).optional(),
}).strict();

export const AvsShotTiming = z.discriminatedUnion("mode", [
  AvsShotTimingFrames,
  AvsShotTimingBeatRange,
  AvsShotTimingSectionRef,
]);
export type AvsShotTiming = z.infer<typeof AvsShotTiming>;

export const AvsTransitionIn = z.object({
  kind: z.enum(["cut", "dissolve", "fade_black", "ink", "mist"]),
  frames: z.number().int().min(0).max(120),
}).strict().superRefine((transition, ctx) => {
  if (transition.kind === "cut" && transition.frames !== 0) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["frames"], message: "transition_in.kind=cut 时 frames 必须为 0" });
  }
  if (transition.kind !== "cut" && transition.frames < 2) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["frames"], message: `transition_in.kind=${transition.kind} 时 frames 必须 >= 2` });
  }
});
export type AvsTransitionIn = z.infer<typeof AvsTransitionIn>;

export const AvsAudioReactiveParams = z.object({
  enabled: z.boolean(),
  source: z.enum(["rms", "onset", "beat_pulse", "low", "mid", "high"]).optional(),
  gain: z.number().finite().min(0.0).max(3.0).optional(),
  smoothing: z.number().finite().min(0.0).max(0.99).optional(),
}).strict();

export const AvsCameraParams = z.object({
  motion: z.enum(["static", "push_in", "pull_out", "pan_left", "pan_right", "drift"]),
  amount: z.number().finite().min(0.0).max(0.5),
}).strict();

/** Closed template_params schema matching hybrid_render_job.v1.schema.json $defs/template_params byte-for-byte. */
export const AvsTemplateParams = z.object({
  palette: z.array(AvsHexColor).min(1).max(6),
  seed: z.number().int().min(0).max(2147483647),
  motion_intensity: z.number().finite().min(0.0).max(2.0).optional(),
  density: z.number().finite().min(0.0).max(1.0).optional(),
  speed: z.number().finite().min(0.0).max(4.0).optional(),
  grain: z.number().finite().min(0.0).max(1.0).optional(),
  vignette: z.number().finite().min(0.0).max(1.0).optional(),
  audio_reactive: AvsAudioReactiveParams.optional(),
  camera: AvsCameraParams.optional(),
  plate_asset_id: AvsSafeId.nullable().optional(),
  title_text: AvsPlainTextShort.nullable().optional(),
  subtitle_text: AvsPlainTextShort.nullable().optional(),
}).strict();
export type AvsTemplateParams = z.infer<typeof AvsTemplateParams>;

export const HybridRenderTemplateShotV1 = z.object({
  shot_id: AvsShotId,
  kind: z.literal("template"),
  timing: AvsShotTiming,
  template_id: AvsTemplateId,
  template_version: AvsSemver,
  params: AvsTemplateParams,
  transition_in: AvsTransitionIn.optional(),
  overlay_asset_ids: z.array(AvsSafeId).max(4).refine(hasUniqueItems, "overlay_asset_ids 不可重复").optional(),
  intent: AvsPlainTextShort.optional(),
}).strict();
export type HybridRenderTemplateShotV1 = z.infer<typeof HybridRenderTemplateShotV1>;

export const HybridRenderPrerenderedClipShotV1 = z.object({
  shot_id: AvsShotId,
  kind: z.literal("prerendered_clip"),
  timing: AvsShotTiming,
  asset_id: AvsSafeId,
  fit: z.enum(["cover", "contain"]),
  in_frame: z.number().int().min(0).max(2147483647),
  out_frame: z.number().int().min(1).max(2147483647).nullable().optional(),
  speed: z.number().finite().min(0.25).max(4.0),
  loop_policy: z.enum(["once", "loop", "ping_pong", "hold_last"]),
  mute_source_audio: z.boolean().optional(),
  color_grade: z.object({
    exposure_ev: z.number().finite().min(-2.0).max(2.0).optional(),
    saturation: z.number().finite().min(0.0).max(2.0).optional(),
    contrast: z.number().finite().min(0.5).max(2.0).optional(),
    tint_hex: AvsHexColor.nullable().optional(),
  }).strict().optional(),
  transition_in: AvsTransitionIn.optional(),
  overlay_asset_ids: z.array(AvsSafeId).max(4).refine(hasUniqueItems, "overlay_asset_ids 不可重复").optional(),
  intent: AvsPlainTextShort.optional(),
}).strict();
export type HybridRenderPrerenderedClipShotV1 = z.infer<typeof HybridRenderPrerenderedClipShotV1>;

export const HybridRenderShotV1 = z.discriminatedUnion("kind", [
  HybridRenderTemplateShotV1,
  HybridRenderPrerenderedClipShotV1,
]);
export type HybridRenderShotV1 = z.infer<typeof HybridRenderShotV1>;

export const HybridRenderAssetEntryV1 = z.union([
  z.object({
    asset_id: AvsSafeId,
    kind: z.enum(["image", "overlay_image"]),
    relpath: AvsSafeImageRelPath,
    sha256: AvsSha256,
    license: z.string().min(1).max(128).optional(),
  }).strict(),
  z.object({
    asset_id: AvsSafeId,
    kind: z.literal("font"),
    relpath: AvsSafeFontRelPath,
    sha256: AvsSha256,
    license: z.string().min(1).max(128).optional(),
  }).strict(),
  z.object({
    asset_id: AvsSafeId,
    kind: z.literal("video"),
    relpath: AvsSafeMp4RelPath,
    sha256: AvsSha256,
    source_tag: z.string().min(1).max(64).optional(),
    license: z.string().min(1).max(128).optional(),
  }).strict(),
]);
export type HybridRenderAssetEntryV1 = z.infer<typeof HybridRenderAssetEntryV1>;

export const HybridRenderInputsV1 = z.object({
  audio: z.object({
    relpath: AvsSafeAudioRelPath,
    sha256: AvsSha256,
  }).strict(),
  music_timeline: z.object({
    relpath: AvsSafeJsonRelPath,
    sha256: AvsSha256,
  }).strict(),
}).strict();
export type HybridRenderInputsV1 = z.infer<typeof HybridRenderInputsV1>;

export const HybridRenderOutputSpecV1 = z.object({
  aspect_preset: AvsAspectPreset,
  width: z.union([z.literal(1920), z.literal(1080)]),
  height: z.union([z.literal(1080), z.literal(1920)]),
  fps: AvsFps,
  color_space: z.literal("bt709"),
  pixel_format: z.literal("yuv420p"),
  video_codec: z.literal("libx264"),
  crf: z.number().int().min(12).max(26).optional(),
  audio_codec: z.literal("aac"),
  audio_sample_rate_hz: z.literal(AVS_SAMPLE_RATE_HZ),
  audio_bitrate_kbps: z.number().int().min(128).max(320).optional(),
  output_relpath: AvsSafeMp4RelPath,
  clean_output_relpath: AvsSafeMp4RelPath.nullable().optional(),
  preview_thumbnail_relpath: AvsSafeImageRelPath.nullable().optional(),
  preview_sheet_relpath: AvsSafeImageRelPath.nullable().optional(),
}).strict().superRefine((spec, ctx) => {
  const expected = AVS_RESOLUTION_BY_ASPECT[spec.aspect_preset];
  if (spec.width !== expected.width || spec.height !== expected.height) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["width"],
      message: `aspect_preset=${spec.aspect_preset} 要求输出分辨率 ${expected.width}x${expected.height}，实际为 ${spec.width}x${spec.height}`,
    });
  }
  if (spec.clean_output_relpath && spec.clean_output_relpath === spec.output_relpath) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["clean_output_relpath"],
      message: "clean_output_relpath 必须与 output_relpath 不同",
    });
  }
});
export type HybridRenderOutputSpecV1 = z.infer<typeof HybridRenderOutputSpecV1>;

export const HybridRenderLyricsOverlayV1 = z.object({
  mode: AvsLyricOverlayMode,
  font_family: AvsFontFamily.optional(),
  font_asset_id: AvsSafeId.nullable().optional(),
  font_size_px: z.number().int().min(16).max(160).optional(),
  safe_margin_ratio: z.object({
    horizontal: z.number().finite().min(0.05).max(0.25),
    vertical: z.number().finite().min(0.05).max(0.25),
  }).strict().optional(),
  position: z.enum(["bottom_center", "middle_center", "top_center", "lower_third"]).optional(),
  colors: z.object({
    primary_hex: AvsHexColor,
    secondary_hex: AvsHexColor,
    outline_hex: AvsHexColor,
    outline_width_px: z.number().finite().min(0.0).max(12.0),
    shadow_opacity: z.number().finite().min(0.0).max(1.0).optional(),
  }).strict().optional(),
  animation: z.enum(["none", "fade", "slide_up", "karaoke_fill", "word_pop", "typewriter"]).optional(),
  bilingual_layout: z.enum(["none", "stacked_below", "stacked_above", "side_by_side"]).optional(),
  translation_scale: z.number().finite().min(0.5).max(1.0).optional(),
}).strict().superRefine((overlay, ctx) => {
  const err = (path: string[], message: string) =>
    ctx.addIssue({ code: z.ZodIssueCode.custom, path, message });
  if (overlay.mode !== "none") {
    for (const key of ["font_family", "font_size_px", "safe_margin_ratio", "position", "colors", "animation", "bilingual_layout"] as const) {
      if (overlay[key] === undefined) {
        err([key], `lyrics_overlay.mode=${overlay.mode} 时必须提供 ${key}`);
      }
    }
  }
  if (overlay.font_family === "CustomAssetFont" && typeof overlay.font_asset_id !== "string") {
    err(["font_asset_id"], "font_family=CustomAssetFont 时必须提供非空字符串 font_asset_id");
  }
});
export type HybridRenderLyricsOverlayV1 = z.infer<typeof HybridRenderLyricsOverlayV1>;

export const HybridRenderQaPolicyV1 = z.object({
  max_cut_beat_offset_ms: z.number().int().min(1).max(500),
  black_frame_luma_max: z.number().finite().min(0.0).max(32.0),
  max_consecutive_black_frames: z.number().int().min(0).max(240),
  freeze_frame_mad_max: z.number().finite().min(0.0).max(5.0),
  max_freeze_ms: z.number().int().min(200).max(30000),
  silence_db_threshold: z.number().finite().min(-90.0).max(-20.0),
  max_silence_ms: z.number().int().min(200).max(30000),
  flash_step_mad: z.number().finite().min(8.0).max(128.0).optional(),
  require_lyric_safe_margin: z.boolean().optional(),
  disk_budget_mb: z.number().int().min(128).max(524288),
  cleanup_temp_cache: z.boolean().optional(),
}).strict();
export type HybridRenderQaPolicyV1 = z.infer<typeof HybridRenderQaPolicyV1>;

export const HybridRenderJobV1 = z.object({
  schema_version: z.literal(AVS_HYBRID_RENDER_JOB_SCHEMA),
  job_id: AvsSafeId,
  project_id: AvsSafeId,
  idempotency_key: AvsIdempotencyKey,
  render_mode: AvsRenderMode,
  paid: z.boolean(),
  created_at: AvsDateTime.optional(),
  inputs: HybridRenderInputsV1,
  output_spec: HybridRenderOutputSpecV1,
  assets: z.array(HybridRenderAssetEntryV1).max(256),
  shots: z.array(HybridRenderShotV1).min(1).max(256),
  lyrics_overlay: HybridRenderLyricsOverlayV1.optional(),
  qa_policy: HybridRenderQaPolicyV1,
}).strict().superRefine((job, ctx) => {
  const err = (path: (string | number)[], message: string) =>
    ctx.addIssue({ code: z.ZodIssueCode.custom, path, message });

  if (job.render_mode === "code_motion") {
    if (job.paid !== false) {
      err(["paid"], "render_mode=code_motion 时 paid 必须为严格布尔 false");
    }
    job.shots.forEach((shot, index) => {
      if (shot.kind !== "template") {
        err(["shots", index, "kind"], "render_mode=code_motion 只允许 template 确定性镜头");
      }
    });
  }

  const seenIds = new Set<string>();
  for (let i = 0; i < job.shots.length; i++) {
    const shot = job.shots[i]!;
    const lower = shot.shot_id.toLowerCase();
    if (seenIds.has(lower)) err(["shots", i, "shot_id"], `镜头 ID ${shot.shot_id} 重复`);
    seenIds.add(lower);

    if (shot.timing.mode === "frames" && shot.timing.end_frame <= shot.timing.start_frame) {
      err(["shots", i, "timing", "end_frame"], "镜头结束帧必须大于开始帧");
    }
    if (shot.timing.mode === "beat_range" && shot.timing.end_beat <= shot.timing.start_beat) {
      err(["shots", i, "timing", "end_beat"], "镜头结束拍必须大于开始拍");
    }
    if (i > 0) {
      const prev = job.shots[i - 1]!;
      if (prev.timing.mode === "frames" && shot.timing.mode === "frames" && shot.timing.start_frame !== prev.timing.end_frame) {
        err(["shots", i, "timing", "start_frame"], `镜头 ${shot.shot_id} 必须与前一镜头帧区间首尾相接`);
      }
    }
  }
});
export type HybridRenderJobV1 = z.infer<typeof HybridRenderJobV1>;

// ---- 3. render_artifact_receipt.v1 ---------------------------------------------------------------------------------------

export const AvsFrameRangeTuple = z.tuple([z.number().int().min(0), z.number().int().min(1)]);
export const AvsTimeRangeMsTuple = z.tuple([z.number().int().min(0), z.number().int().min(1)]);

export const RenderArtifactV1 = z.object({
  role: AvsArtifactRole,
  relpath: AvsPosixRelPath,
  size_bytes: z.number().int().min(1),
  sha256: AvsSha256,
  plan_stamp: AvsPlanStamp.nullable().optional(),
  shot_id: AvsShotId.nullable().optional(),
}).strict();
export type RenderArtifactV1 = z.infer<typeof RenderArtifactV1>;

export const RenderErrorItemV1 = z.object({
  code: z.string().min(1).max(64).regex(/^[a-z][a-z0-9_.-]{0,63}$/),
  severity: z.enum(["warning", "blocker"]),
  message: z.string().min(1).max(1000),
  retryable: z.boolean(),
  shot_id: AvsShotId.nullable().optional(),
  detail: z.record(
    z.string().regex(/^[A-Za-z0-9._-]{1,64}$/),
    z.union([z.string(), z.number().finite(), z.boolean(), z.null()]),
  ).optional(),
}).strict();
export type RenderErrorItemV1 = z.infer<typeof RenderErrorItemV1>;

export const RenderMediaProbeV1 = z.object({
  frame_count: z.number().int().min(1),
  fps_int: z.number().int().min(1).max(120),
  avg_fps: z.number().finite().gt(0.0).max(240.0),
  width: z.number().int().min(2).max(4096).multipleOf(2),
  height: z.number().int().min(2).max(4096).multipleOf(2),
  duration_ms: z.number().int().min(1),
  video_codec: z.string().min(1).max(32),
  audio_codec: z.string().min(1).max(32).nullable(),
  audio_sample_rate_hz: z.number().int().min(8000).max(192000).nullable(),
  audio_channels: z.number().int().min(1).max(8).nullable(),
  pix_fmt: z.string().min(1).max(32),
  color_space: z.string().min(1).max(32).nullable(),
  color_primaries: z.string().min(1).max(32).nullable().optional(),
  color_transfer: z.string().min(1).max(32).nullable().optional(),
  integrated_lufs: z.number().finite().min(-70.0).max(0.0).nullable(),
  true_peak_dbtp: z.number().finite().min(-96.0).max(6.0).nullable(),
  pcm_sha256: AvsSha256.nullable().optional(),
}).strict();
export type RenderMediaProbeV1 = z.infer<typeof RenderMediaProbeV1>;

export const RenderBeatCutOutlierV1 = z.object({
  shot_id: AvsShotId,
  cut_frame: z.number().int().min(0),
  nearest_beat_frame: z.number().int().min(0),
  offset_ms: z.number().int().min(0),
}).strict();
export type RenderBeatCutOutlierV1 = z.infer<typeof RenderBeatCutOutlierV1>;

export const RenderBeatCutSyncV1 = z.object({
  threshold_ms: z.number().int().min(1),
  cuts_evaluated: z.number().int().min(0),
  max_offset_ms: z.number().int().min(0).nullable(),
  mean_offset_ms: z.number().int().min(0).nullable(),
  p95_offset_ms: z.number().int().min(0).nullable().optional(),
  pass: z.boolean(),
  outliers: z.array(RenderBeatCutOutlierV1),
}).strict();
export type RenderBeatCutSyncV1 = z.infer<typeof RenderBeatCutSyncV1>;

export const RenderQaAnomaliesV1 = z.object({
  black_frames: z.object({
    detected: z.boolean(),
    count: z.number().int().min(0),
    max_consecutive: z.number().int().min(0),
    ranges: z.array(AvsFrameRangeTuple),
  }).strict(),
  freeze_frames: z.object({
    detected: z.boolean(),
    count: z.number().int().min(0),
    max_duration_ms: z.number().int().min(0),
    shot_ids: z.array(AvsShotId),
  }).strict(),
  silence_gaps: z.object({
    detected: z.boolean(),
    count: z.number().int().min(0),
    max_duration_ms: z.number().int().min(0),
    ranges_ms: z.array(AvsTimeRangeMsTuple),
  }).strict(),
  flash_frames: z.object({
    detected: z.boolean(),
    count: z.number().int().min(0),
    frames: z.array(z.number().int().min(0)),
  }).strict(),
}).strict();
export type RenderQaAnomaliesV1 = z.infer<typeof RenderQaAnomaliesV1>;

export const RenderLyricSafeMarginV1 = z.object({
  checked: z.boolean(),
  mode: AvsLyricOverlayMode,
  pass: z.boolean().nullable(),
  min_horizontal_margin_ratio: z.number().finite().min(0.0).max(0.5).nullable(),
  min_vertical_margin_ratio: z.number().finite().min(0.0).max(0.5).nullable(),
  overflow_line_ids: z.array(AvsSafeId),
}).strict();
export type RenderLyricSafeMarginV1 = z.infer<typeof RenderLyricSafeMarginV1>;

export const RenderReworkShotItemV1 = z.object({
  shot_id: AvsShotId,
  severity: z.enum(["warning", "blocker"]),
  reasons: z.array(AvsReworkReason).min(1).refine(hasUniqueItems, "rework_shots[].reasons 不可重复"),
  frame_range: AvsFrameRangeTuple,
  detail: z.string().min(1).max(512),
}).strict();
export type RenderReworkShotItemV1 = z.infer<typeof RenderReworkShotItemV1>;

export const RenderQaReportV1 = z.object({
  verify_ok: z.boolean(),
  beat_cut_sync: RenderBeatCutSyncV1,
  anomalies: RenderQaAnomaliesV1,
  lyric_safe_margin: RenderLyricSafeMarginV1,
  unchecked: z.array(z.string().min(1).max(128)).refine(hasUniqueItems, "qa.unchecked 不可重复"),
  rework_shots: z.array(RenderReworkShotItemV1),
}).strict();
export type RenderQaReportV1 = z.infer<typeof RenderQaReportV1>;

export const RenderTemplateUsageV1 = z.object({
  template_id: z.string().min(1).max(64),
  template_version: AvsSemver,
  shot_count: z.number().int().min(1),
}).strict();
export type RenderTemplateUsageV1 = z.infer<typeof RenderTemplateUsageV1>;

export const RenderReproducibilityV1 = z.object({
  avs_version: z.string().min(1).max(64),
  template_catalog_version: z.string().min(1).max(64),
  templates_used: z.array(RenderTemplateUsageV1),
  input_digests: z.record(z.string().regex(/^[A-Za-z0-9._:/-]{1,128}$/), AvsSha256),
  ffmpeg_version: z.string().min(1).max(64),
  ffprobe_version: z.string().min(1).max(64),
  python_version: z.string().min(1).max(32),
  platform: z.string().min(1).max(64),
  render_elapsed_ms: z.number().int().min(0),
  peak_temp_disk_mb: z.number().finite().min(0.0),
  temp_cache_cleaned: z.boolean(),
}).strict();
export type RenderReproducibilityV1 = z.infer<typeof RenderReproducibilityV1>;

export const RenderArtifactReceiptV1 = z.object({
  schema_version: z.literal(AVS_RENDER_ARTIFACT_RECEIPT_SCHEMA),
  job_id: AvsSafeId,
  project_id: AvsSafeId,
  idempotency_key: AvsIdempotencyKey,
  input_job_sha256: AvsSha256.nullable(),
  timeline_sha256: AvsSha256.nullable(),
  render_mode: AvsRenderMode,
  paid: z.boolean(),
  status: AvsReceiptStatus,
  exit_code: AvsExitCode,
  started_at: AvsDateTime,
  finished_at: AvsDateTime,
  next_action: z.string().min(1).max(256).nullable(),
  errors: z.array(RenderErrorItemV1).max(256),
  artifacts: z.array(RenderArtifactV1).max(512),
  media_probe: RenderMediaProbeV1.nullable(),
  qa: RenderQaReportV1,
  reproducibility: RenderReproducibilityV1,
}).strict().superRefine((receipt, ctx) => {
  const err = (path: (string | number)[], message: string) =>
    ctx.addIssue({ code: z.ZodIssueCode.custom, path, message });

  if (receipt.exit_code !== AVS_EXIT_CODES[receipt.status]) {
    err(["exit_code"], `status=${receipt.status} 必须对应 exit_code=${AVS_EXIT_CODES[receipt.status]}，实际为 ${receipt.exit_code}`);
  }
  if (receipt.render_mode === "code_motion" && receipt.paid !== false) {
    err(["paid"], "render_mode=code_motion 的回执 paid 必须为严格布尔 false");
  }

  if (receipt.status === "ok") {
    if (receipt.exit_code !== 0) {
      err(["exit_code"], "status=ok 时 exit_code 必须为 0");
    }
    if (receipt.input_job_sha256 === null) {
      err(["input_job_sha256"], "status=ok 时 input_job_sha256 不可为 null");
    }
    if (receipt.timeline_sha256 === null) {
      err(["timeline_sha256"], "status=ok 时 timeline_sha256 不可为 null");
    }
    if (!receipt.artifacts.some(item => item.role === "final_mv")) {
      err(["artifacts"], "status=ok 时必须包含至少一个 role=final_mv 的产物");
    }
    if (receipt.media_probe === null) {
      err(["media_probe"], "status=ok 时必须提供 media_probe");
    }
    if (receipt.qa.verify_ok !== true) {
      err(["qa", "verify_ok"], "status=ok 时 qa.verify_ok 必须为 true");
    }
    if (receipt.qa.beat_cut_sync.pass !== true) {
      err(["qa", "beat_cut_sync", "pass"], "status=ok 时 qa.beat_cut_sync.pass 必须为 true");
    }
    if (receipt.qa.beat_cut_sync.outliers.length > 0) {
      err(["qa", "beat_cut_sync", "outliers"], "status=ok 时 qa.beat_cut_sync.outliers 必须为空数组");
    }
    if (receipt.qa.beat_cut_sync.cuts_evaluated > 0) {
      if (receipt.qa.beat_cut_sync.max_offset_ms === null) {
        err(["qa", "beat_cut_sync", "max_offset_ms"], "status=ok 且 cuts_evaluated>0 时 max_offset_ms 不可为 null");
      } else if (receipt.qa.beat_cut_sync.max_offset_ms > receipt.qa.beat_cut_sync.threshold_ms) {
        err(
          ["qa", "beat_cut_sync", "max_offset_ms"],
          `status=ok 时 max_offset_ms=${receipt.qa.beat_cut_sync.max_offset_ms} 不得超过 threshold_ms=${receipt.qa.beat_cut_sync.threshold_ms}`,
        );
      }
    }
    if (receipt.qa.lyric_safe_margin.checked === true) {
      if (receipt.qa.lyric_safe_margin.pass !== true) {
        err(["qa", "lyric_safe_margin", "pass"], "status=ok 且 lyric_safe_margin.checked=true 时 pass 必须为 true");
      }
      if (receipt.qa.lyric_safe_margin.overflow_line_ids.length > 0) {
        err(["qa", "lyric_safe_margin", "overflow_line_ids"], "status=ok 且 lyric_safe_margin.checked=true 时 overflow_line_ids 必须为空数组");
      }
    }
    for (const anomalyKey of ["black_frames", "freeze_frames", "silence_gaps", "flash_frames"] as const) {
      if (receipt.qa.anomalies[anomalyKey].detected !== false) {
        err(["qa", "anomalies", anomalyKey, "detected"], `status=ok 时 qa.anomalies.${anomalyKey}.detected 必须为 false`);
      }
    }
    if (receipt.qa.rework_shots.length > 0) {
      err(["qa", "rework_shots"], "status=ok 时 qa.rework_shots 必须为空数组");
    }
    if (receipt.errors.some(item => item.severity === "blocker")) {
      err(["errors"], "status=ok 时 errors 中不可存在 severity=blocker 的错误项");
    }
  }

  if (receipt.status === "failed") {
    if (receipt.next_action === null || receipt.next_action.length < 1) {
      err(["next_action"], "status=failed 时必须提供非空 next_action");
    }
    if (receipt.errors.length < 1) {
      err(["errors"], "status=failed 时 errors 至少包含 1 项");
    }
  }

  if (receipt.status === "needs_review") {
    if (receipt.next_action === null || receipt.next_action.length < 1) {
      err(["next_action"], "status=needs_review 时必须提供非空 next_action");
    }
  }
});
export type RenderArtifactReceiptV1 = z.infer<typeof RenderArtifactReceiptV1>;
