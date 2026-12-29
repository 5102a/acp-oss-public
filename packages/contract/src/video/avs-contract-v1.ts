import { z } from "zod";
import { MV_OUTLINE_MUSIC } from "./mv-outline.ts";

/**
 * Frozen ACP x AVS cross-repo MV contract v1.0.
 * Pure browser-safe leaf module: depends on `zod` and `mv-outline.ts` only (zero `node:*` imports).
 * Every object schema is `.strict()` so draft-07 JSON Schema exports `additionalProperties: false`.
 */

export const AVS_MUSIC_TIMELINE_SCHEMA = "music_timeline.v1" as const;
export const AVS_HYBRID_RENDER_JOB_SCHEMA = "hybrid_render_job.v1" as const;
export const AVS_RENDER_ARTIFACT_RECEIPT_SCHEMA = "render_artifact_receipt.v1" as const;

export const AVS_SAMPLE_RATE_HZ = 48000 as const;
export const AVS_FPS_VALUES = [24, 30] as const;
export const AVS_DEFAULT_FPS = 24 as const;
export const AVS_DURATION_TOLERANCE_MS = 100 as const;
export const AVS_BEAT_CUT_SYNC_THRESHOLD_MS = 80 as const;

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

export const AVS_LYRIC_OVERLAY_MODES = ["overlay_layer", "ass_burnin"] as const;
export const AvsLyricOverlayMode = z.enum(AVS_LYRIC_OVERLAY_MODES);
export type AvsLyricOverlayMode = z.infer<typeof AvsLyricOverlayMode>;

export const AVS_ARTIFACT_ROLES = [
  "final_mv",
  "clean_mv",
  "shot_clip",
  "preview_thumbnail",
  "contact_sheet",
] as const;
export const AvsArtifactRole = z.enum(AVS_ARTIFACT_ROLES);
export type AvsArtifactRole = z.infer<typeof AvsArtifactRole>;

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

export const AvsSha256 = z.string().regex(/^[a-f0-9]{64}$/, "必须是 64 位小写十六进制 SHA-256");
export const AvsShotId = z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,31}$/, "镜头 ID 以字母开头，仅含字母数字下划线连字符，最长 32");

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const URL_SCHEME_RE = /^[A-Za-z][A-Za-z0-9+.-]*:/;
const WINDOWS_DRIVE_RE = /^[A-Za-z]:/;

/**
 * Validates that a path is a clean relative POSIX path inside the workspace.
 * Rejects absolute paths, Windows drive letters, URL schemes (`http://`, `https://`, `file://`, ...),
 * backslashes, empty segments, `.` / `..` traversal, and control characters.
 */
export function isSafeAvsRelPath(value: string): boolean {
  if (!value || value.length > 500) return false;
  if (value.trim() !== value) return false;
  if (CONTROL_CHAR_RE.test(value)) return false;
  if (value.includes("\\")) return false;
  if (value.startsWith("/") || value.endsWith("/")) return false;
  if (WINDOWS_DRIVE_RE.test(value) || URL_SCHEME_RE.test(value)) return false;
  const segments = value.split("/");
  return segments.every(segment => segment.length > 0 && segment !== "." && segment !== "..");
}

export const AvsPosixRelPath = z.string().min(1).max(500).refine(
  isSafeAvsRelPath,
  "必须是合法的相对 POSIX 路径，禁止绝对路径、.. 越界、反斜杠或 URL",
);
export type AvsPosixRelPath = z.infer<typeof AvsPosixRelPath>;

/** Keys that could carry executable code or shell/filter instructions; strictly rejected anywhere in `template_params`. */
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
]);

function findForbiddenParamKey(value: unknown, trail: string[] = []): string | null {
  if (!value || typeof value !== "object") return null;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const hit = findForbiddenParamKey(value[i], [...trail, String(i)]);
      if (hit) return hit;
    }
    return null;
  }
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (AVS_FORBIDDEN_PARAM_KEYS.has(key.toLowerCase())) {
      return [...trail, key].join(".");
    }
    const hit = findForbiddenParamKey(entry, [...trail, key]);
    if (hit) return hit;
  }
  return null;
}

const AvsParamScalar = z.union([z.string().max(500), z.number().finite(), z.boolean(), z.null()]);
const AvsParamValue = z.union([
  AvsParamScalar,
  z.array(AvsParamScalar).max(64),
  z.record(z.string().min(1).max(64), AvsParamScalar),
]);

export const AvsTemplateParams = z.record(z.string().min(1).max(64), AvsParamValue).superRefine((params, ctx) => {
  const badKey = findForbiddenParamKey(params);
  if (badKey) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: [badKey],
      message: `template_params 禁止包含可执行代码或命令字段：${badKey}`,
    });
  }
});
export type AvsTemplateParams = z.infer<typeof AvsTemplateParams>;

// ---- 1. music_timeline.v1 ------------------------------------------------------------------------------------------------

export const MusicTimelineAudio = z.object({
  source_relpath: AvsPosixRelPath,
  source_sha256: AvsSha256,
  normalized_relpath: AvsPosixRelPath,
  normalized_sha256: AvsSha256,
  sample_rate_hz: z.literal(AVS_SAMPLE_RATE_HZ),
  channels: z.number().int().min(1).max(8),
  duration_ms: z.number().int().positive(),
  total_samples: z.number().int().safe().positive(),
  fps: AvsFps.default(AVS_DEFAULT_FPS),
  total_frames: z.number().int().positive(),
}).strict();
export type MusicTimelineAudio = z.infer<typeof MusicTimelineAudio>;

export const MusicTimelineTempo = z.object({
  bpm: z.number().finite().positive().nullable(),
  bpm_confidence: z.number().finite().min(0).max(1).nullable().optional(),
  beat_times_ms: z.array(z.number().int().nonnegative()),
  beat_frames: z.array(z.number().int().nonnegative()).optional(),
  downbeat_times_ms: z.array(z.number().int().nonnegative()).default([]),
  downbeat_frames: z.array(z.number().int().nonnegative()).optional(),
}).strict();
export type MusicTimelineTempo = z.infer<typeof MusicTimelineTempo>;

export const MusicTimelineEnergy = z.object({
  hop_ms: z.number().int().positive(),
  values: z.array(z.number().finite().min(0).max(1)),
  onsets_ms: z.array(z.number().int().nonnegative()).optional(),
}).strict();
export type MusicTimelineEnergy = z.infer<typeof MusicTimelineEnergy>;

export const MusicTimelineSection = z.object({
  index: z.number().int().nonnegative(),
  label: AvsSectionLabel,
  start_ms: z.number().int().nonnegative(),
  end_ms: z.number().int().positive(),
  start_frame: z.number().int().nonnegative(),
  end_frame: z.number().int().positive(),
  start_sample: z.number().int().safe().nonnegative().optional(),
  end_sample: z.number().int().safe().positive().optional(),
  energy: z.number().finite().min(0).max(1).optional(),
}).strict();
export type MusicTimelineSection = z.infer<typeof MusicTimelineSection>;

export const MusicTimelineLyricCue = z.object({
  index: z.number().int().positive(),
  start_ms: z.number().int().nonnegative(),
  end_ms: z.number().int().positive(),
  start_frame: z.number().int().nonnegative().optional(),
  end_frame: z.number().int().positive().optional(),
  text: z.string().trim().min(1).max(500),
}).strict();
export type MusicTimelineLyricCue = z.infer<typeof MusicTimelineLyricCue>;

export const MusicTimelineLyrics = z.object({
  format: z.enum(["none", "lrc", "srt", "timeline_json"]),
  source_relpath: AvsPosixRelPath.nullable().optional(),
  source_sha256: AvsSha256.nullable().optional(),
  aligned_audio_sha256: AvsSha256,
  cues: z.array(MusicTimelineLyricCue),
}).strict();
export type MusicTimelineLyrics = z.infer<typeof MusicTimelineLyrics>;

export const MusicTimelineV1 = z.object({
  schema_version: z.literal(AVS_MUSIC_TIMELINE_SCHEMA),
  audio: MusicTimelineAudio,
  tempo: MusicTimelineTempo,
  energy: MusicTimelineEnergy.optional(),
  sections: z.array(MusicTimelineSection).min(1),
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
  for (let i = 0; i < timeline.tempo.beat_times_ms.length; i++) {
    const t = timeline.tempo.beat_times_ms[i]!;
    if (t > limitMs) err(["tempo", "beat_times_ms", i], `拍点时间 ${t}ms 超出音频时长`);
    if (i > 0 && t < timeline.tempo.beat_times_ms[i - 1]!) {
      err(["tempo", "beat_times_ms", i], "拍点时间必须单调非递减");
    }
  }

  for (let i = 0; i < timeline.sections.length; i++) {
    const section = timeline.sections[i]!;
    if (section.end_ms <= section.start_ms) err(["sections", i, "end_ms"], "乐段结束时间必须大于开始时间");
    if (section.end_frame <= section.start_frame) err(["sections", i, "end_frame"], "乐段结束帧必须大于开始帧");
    if (section.end_ms > limitMs) err(["sections", i, "end_ms"], `乐段 ${section.index} 结束时间超出音频时长`);
    if (section.start_sample !== undefined && section.end_sample !== undefined && section.end_sample <= section.start_sample) {
      err(["sections", i, "end_sample"], "乐段结束采样必须大于开始采样");
    }
    if (i > 0) {
      const prev = timeline.sections[i - 1]!;
      if (section.start_ms < prev.end_ms || section.start_frame < prev.end_frame) {
        err(["sections", i], "乐段必须按时间递增且不重叠");
      }
    }
  }

  for (let i = 0; i < timeline.lyrics.cues.length; i++) {
    const cue = timeline.lyrics.cues[i]!;
    if (cue.end_ms <= cue.start_ms) err(["lyrics", "cues", i, "end_ms"], `歌词句 #${cue.index} 结束时间必须晚于开始时间`);
    if (cue.end_ms > limitMs) err(["lyrics", "cues", i, "end_ms"], `歌词句 #${cue.index} 超出音频时长`);
    if (cue.start_frame !== undefined && cue.end_frame !== undefined && cue.end_frame <= cue.start_frame) {
      err(["lyrics", "cues", i, "end_frame"], `歌词句 #${cue.index} 结束帧必须大于开始帧`);
    }
    if (i > 0) {
      const prev = timeline.lyrics.cues[i - 1]!;
      if (cue.index <= prev.index || cue.start_ms < prev.end_ms) {
        err(["lyrics", "cues", i], `歌词句 #${cue.index} 与前一句乱序或重叠`);
      }
    }
  }
});
export type MusicTimelineV1 = z.infer<typeof MusicTimelineV1>;

// ---- 2. hybrid_render_job.v1 ---------------------------------------------------------------------------------------------

export const HybridRenderTemplateShotV1 = z.object({
  shot_id: AvsShotId,
  kind: z.literal("template"),
  start_ms: z.number().int().nonnegative(),
  end_ms: z.number().int().positive(),
  start_frame: z.number().int().nonnegative(),
  end_frame: z.number().int().positive(),
  template_id: AvsTemplateId,
  template_params: AvsTemplateParams.default({}),
  seed: z.number().int().nonnegative(),
  section_label: AvsSectionLabel.optional(),
  asset_relpath: AvsPosixRelPath.optional(),
  asset_sha256: AvsSha256.optional(),
}).strict();
export type HybridRenderTemplateShotV1 = z.infer<typeof HybridRenderTemplateShotV1>;

export const HybridRenderPrerenderedClipShotV1 = z.object({
  shot_id: AvsShotId,
  kind: z.literal("prerendered_clip"),
  start_ms: z.number().int().nonnegative(),
  end_ms: z.number().int().positive(),
  start_frame: z.number().int().nonnegative(),
  end_frame: z.number().int().positive(),
  clip_relpath: AvsPosixRelPath,
  clip_sha256: AvsSha256,
  section_label: AvsSectionLabel.optional(),
  provider_ref: z.string().trim().min(1).max(160).optional(),
}).strict();
export type HybridRenderPrerenderedClipShotV1 = z.infer<typeof HybridRenderPrerenderedClipShotV1>;

export const HybridRenderShotV1 = z.discriminatedUnion("kind", [
  HybridRenderTemplateShotV1,
  HybridRenderPrerenderedClipShotV1,
]);
export type HybridRenderShotV1 = z.infer<typeof HybridRenderShotV1>;

export const HybridRenderLyricsOverlayV1 = z.object({
  mode: AvsLyricOverlayMode.default("overlay_layer"),
  enabled: z.boolean().default(true),
  source_relpath: AvsPosixRelPath.optional(),
  source_sha256: AvsSha256.optional(),
  aligned_audio_sha256: AvsSha256.optional(),
  safe_margin_ratio: z.number().finite().min(0).max(0.45).optional(),
  font_size_px: z.number().int().min(12).max(200).optional(),
}).strict();
export type HybridRenderLyricsOverlayV1 = z.infer<typeof HybridRenderLyricsOverlayV1>;

export const HybridRenderOutputSpecV1 = z.object({
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  final_output_relpath: AvsPosixRelPath,
  clean_output_relpath: AvsPosixRelPath.optional(),
  preview_thumbnail_relpath: AvsPosixRelPath.optional(),
  contact_sheet_relpath: AvsPosixRelPath.optional(),
}).strict();
export type HybridRenderOutputSpecV1 = z.infer<typeof HybridRenderOutputSpecV1>;

export const HybridRenderJobAudioV1 = z.object({
  normalized_relpath: AvsPosixRelPath,
  normalized_sha256: AvsSha256,
  sample_rate_hz: z.literal(AVS_SAMPLE_RATE_HZ),
  start_sample: z.number().int().safe().nonnegative().default(0),
  duration_samples: z.number().int().safe().positive(),
}).strict();
export type HybridRenderJobAudioV1 = z.infer<typeof HybridRenderJobAudioV1>;

export const HybridRenderJobV1 = z.object({
  schema_version: z.literal(AVS_HYBRID_RENDER_JOB_SCHEMA),
  job_id: z.string().trim().min(1).max(160),
  idempotency_key: z.string().trim().min(1).max(200),
  render_mode: AvsRenderMode,
  paid: z.boolean(),
  timeline_relpath: AvsPosixRelPath,
  timeline_sha256: AvsSha256,
  audio: HybridRenderJobAudioV1,
  fps: AvsFps.default(AVS_DEFAULT_FPS),
  aspect_preset: AvsAspectPreset,
  output_spec: HybridRenderOutputSpecV1,
  lyrics_overlay: HybridRenderLyricsOverlayV1.default({ mode: "overlay_layer", enabled: true }),
  shots: z.array(HybridRenderShotV1).min(1),
}).strict().superRefine((job, ctx) => {
  const err = (path: (string | number)[], message: string) =>
    ctx.addIssue({ code: z.ZodIssueCode.custom, path, message });

  const expectedRes = AVS_RESOLUTION_BY_ASPECT[job.aspect_preset];
  if (job.output_spec.width !== expectedRes.width || job.output_spec.height !== expectedRes.height) {
    err(["output_spec"], `aspect_preset=${job.aspect_preset} 要求输出分辨率 ${expectedRes.width}x${expectedRes.height}，实际为 ${job.output_spec.width}x${job.output_spec.height}`);
  }
  if (job.output_spec.clean_output_relpath && job.output_spec.clean_output_relpath === job.output_spec.final_output_relpath) {
    err(["output_spec", "clean_output_relpath"], "clean_output_relpath 必须与 final_output_relpath 不同");
  }
  if (job.lyrics_overlay.aligned_audio_sha256 && job.lyrics_overlay.aligned_audio_sha256 !== job.audio.normalized_sha256) {
    err(["lyrics_overlay", "aligned_audio_sha256"], "lyrics_overlay.aligned_audio_sha256 必须等于 audio.normalized_sha256");
  }

  if (job.render_mode === "code_motion") {
    if (job.paid !== false) err(["paid"], "render_mode=code_motion 时 paid 必须为 false");
    job.shots.forEach((shot, index) => {
      if (shot.kind !== "template") {
        err(["shots", index, "kind"], "render_mode=code_motion 只允许 template 确定性镜头");
      }
    });
  }
  if (job.render_mode === "ai_video") {
    job.shots.forEach((shot, index) => {
      if (shot.kind !== "prerendered_clip") {
        err(["shots", index, "kind"], "render_mode=ai_video 只允许 prerendered_clip 镜头");
      }
    });
  }

  const seenIds = new Set<string>();
  for (let i = 0; i < job.shots.length; i++) {
    const shot = job.shots[i]!;
    const lower = shot.shot_id.toLowerCase();
    if (seenIds.has(lower)) err(["shots", i, "shot_id"], `镜头 ID ${shot.shot_id} 重复`);
    seenIds.add(lower);

    if (shot.end_ms <= shot.start_ms) err(["shots", i, "end_ms"], "镜头结束毫秒必须大于开始毫秒");
    if (shot.end_frame <= shot.start_frame) err(["shots", i, "end_frame"], "镜头结束帧必须大于开始帧");
    if (i > 0) {
      const prev = job.shots[i - 1]!;
      if (shot.start_frame !== prev.end_frame) {
        err(["shots", i, "start_frame"], `镜头 ${shot.shot_id} 必须与前一镜头帧区间首尾相接`);
      }
      if (shot.start_ms < prev.end_ms) {
        err(["shots", i, "start_ms"], `镜头 ${shot.shot_id} 时间区间重叠`);
      }
    }
    if (shot.kind === "template") {
      const hasPath = shot.asset_relpath !== undefined;
      const hasSha = shot.asset_sha256 !== undefined;
      if (hasPath !== hasSha) {
        err(["shots", i, "asset_relpath"], "asset_relpath 与 asset_sha256 必须同时提供或同时省略");
      }
      if (shot.template_id === "plate.ken_burns_image" && (!hasPath || !hasSha)) {
        err(["shots", i, "asset_relpath"], "plate.ken_burns_image 模板必须提供 asset_relpath 与 asset_sha256");
      }
    }
  }
});
export type HybridRenderJobV1 = z.infer<typeof HybridRenderJobV1>;

// ---- 3. render_artifact_receipt.v1 ---------------------------------------------------------------------------------------

export const RenderArtifactV1 = z.object({
  role: AvsArtifactRole,
  relpath: AvsPosixRelPath,
  sha256: AvsSha256,
  size_bytes: z.number().int().nonnegative(),
  mime_type: z.string().trim().min(1).max(120).optional(),
  shot_id: AvsShotId.optional(),
}).strict();
export type RenderArtifactV1 = z.infer<typeof RenderArtifactV1>;

export const RenderMediaProbeV1 = z.object({
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  fps: AvsFps,
  duration_ms: z.number().int().positive(),
  total_frames: z.number().int().positive(),
  video_codec: z.string().trim().min(1).max(80),
  audio_codec: z.string().trim().min(1).max(80),
  audio_sample_rate_hz: z.number().int().positive(),
  audio_channels: z.number().int().min(1).max(8),
  integrated_lufs: z.number().finite().nullable().optional(),
  true_peak_dbtp: z.number().finite().nullable().optional(),
}).strict();
export type RenderMediaProbeV1 = z.infer<typeof RenderMediaProbeV1>;

export const RenderBeatCutOutlierV1 = z.object({
  shot_id: AvsShotId,
  cut_ms: z.number().int().nonnegative(),
  nearest_beat_ms: z.number().int().nonnegative(),
  offset_ms: z.number().int().nonnegative(),
}).strict();
export type RenderBeatCutOutlierV1 = z.infer<typeof RenderBeatCutOutlierV1>;

export const RenderBeatCutSyncV1 = z.object({
  threshold_ms: z.number().int().positive().default(AVS_BEAT_CUT_SYNC_THRESHOLD_MS),
  max_offset_ms: z.number().int().nonnegative(),
  mean_offset_ms: z.number().finite().nonnegative(),
  cuts_checked: z.number().int().nonnegative(),
  cuts_within_threshold: z.number().int().nonnegative(),
  passed: z.boolean(),
  outliers: z.array(RenderBeatCutOutlierV1).default([]),
}).strict();
export type RenderBeatCutSyncV1 = z.infer<typeof RenderBeatCutSyncV1>;

export const RenderQaAnomalyV1 = z.object({
  code: z.string().trim().min(1).max(80),
  severity: z.enum(["info", "warn", "error"]),
  message: z.string().trim().min(1).max(500),
  shot_id: AvsShotId.optional(),
  at_ms: z.number().int().nonnegative().optional(),
}).strict();
export type RenderQaAnomalyV1 = z.infer<typeof RenderQaAnomalyV1>;

export const RenderLyricSafeMarginV1 = z.object({
  passed: z.boolean(),
  min_margin_ratio: z.number().finite().min(0).max(0.5),
  required_margin_ratio: z.number().finite().min(0).max(0.5).optional(),
  overflow_cues: z.number().int().nonnegative().default(0),
}).strict();
export type RenderLyricSafeMarginV1 = z.infer<typeof RenderLyricSafeMarginV1>;

export const RenderQaReportV1 = z.object({
  beat_cut_sync: RenderBeatCutSyncV1,
  anomalies: z.array(RenderQaAnomalyV1).default([]),
  lyric_safe_margin: RenderLyricSafeMarginV1,
  rework_shots: z.array(AvsShotId).default([]),
  lyrics_overlay_mode: AvsLyricOverlayMode.optional(),
}).strict();
export type RenderQaReportV1 = z.infer<typeof RenderQaReportV1>;

export const RenderReproducibilityV1 = z.object({
  engine_version: z.string().trim().min(1).max(120),
  ffmpeg_version: z.string().trim().min(1).max(120),
  python_version: z.string().trim().min(1).max(80).optional(),
  deterministic_seed: z.number().int().nonnegative().optional(),
  command_digest: AvsSha256.optional(),
  platform: z.string().trim().min(1).max(80).optional(),
}).strict();
export type RenderReproducibilityV1 = z.infer<typeof RenderReproducibilityV1>;

export const RenderArtifactReceiptV1 = z.object({
  schema_version: z.literal(AVS_RENDER_ARTIFACT_RECEIPT_SCHEMA),
  job_id: z.string().trim().min(1).max(160),
  idempotency_key: z.string().trim().min(1).max(200),
  status: AvsReceiptStatus,
  exit_code: AvsExitCode,
  render_mode: AvsRenderMode,
  paid: z.boolean(),
  timeline_sha256: AvsSha256,
  job_sha256: AvsSha256.optional(),
  normalized_audio_sha256: AvsSha256.optional(),
  artifacts: z.array(RenderArtifactV1),
  media_probe: RenderMediaProbeV1.nullable(),
  qa: RenderQaReportV1,
  reproducibility: RenderReproducibilityV1,
  error_message: z.string().trim().min(1).max(1000).optional(),
}).strict().superRefine((receipt, ctx) => {
  const err = (path: (string | number)[], message: string) =>
    ctx.addIssue({ code: z.ZodIssueCode.custom, path, message });

  if (receipt.exit_code !== AVS_EXIT_CODES[receipt.status]) {
    err(["exit_code"], `status=${receipt.status} 必须对应 exit_code=${AVS_EXIT_CODES[receipt.status]}，实际为 ${receipt.exit_code}`);
  }
  if (receipt.render_mode === "code_motion" && receipt.paid !== false) {
    err(["paid"], "render_mode=code_motion 的回执 paid 必须为 false");
  }
  if (receipt.qa.beat_cut_sync.cuts_within_threshold > receipt.qa.beat_cut_sync.cuts_checked) {
    err(["qa", "beat_cut_sync", "cuts_within_threshold"], "cuts_within_threshold 不可大于 cuts_checked");
  }
  if (receipt.status === "ok") {
    if (!receipt.media_probe) err(["media_probe"], "status=ok 时必须提供 media_probe");
    if (!receipt.artifacts.some(item => item.role === "final_mv")) {
      err(["artifacts"], "status=ok 时必须包含至少一个 role=final_mv 的产物");
    }
    if (receipt.qa.rework_shots.length > 0) {
      err(["qa", "rework_shots"], "存在 rework_shots 时 status 不可静默标为 ok，应为 needs_review (exit 2) 或 failed (exit 1)");
    }
  }
  if (receipt.status === "needs_review" && !receipt.media_probe) {
    err(["media_probe"], "status=needs_review 时必须提供 media_probe");
  }
  if (receipt.status === "failed" && !receipt.error_message) {
    err(["error_message"], "status=failed 时必须提供 error_message");
  }
});
export type RenderArtifactReceiptV1 = z.infer<typeof RenderArtifactReceiptV1>;
