import { z } from "zod";
import { AvsFps } from "./avs-contract-v1.ts";
import { MediaRelativePath } from "../schemas/production-media.ts";
import { MVAspectRatio, MVShotId, MV_EXCERPT_FRAMES, MV_FPS, MV_SAMPLE_RATE, MV_MAX_TRANSITION_FRAMES } from "./mv-direction.ts";

/**
 * `music-mv-assembly-v2` (P5-B). The v1 `music-mv-excerpt-v1` request stays as it is; this one adds both aspect
 * ratios, cropping instead of padding, handle-based transitions, ducked dialogue and an ASS font directory.
 */

const Sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const File = z.object({ path: MediaRelativePath, sha256: Sha256 }).strict();
const Frames = z.number().int().nonnegative();

/** Output size per aspect ratio (cropped to fill, never letterboxed). */
export const MV_OUTPUT_SIZE = { "9:16": { width: 1080, height: 1920 }, "16:9": { width: 1920, height: 1080 } } as const;
/** Largest dissolve/fade the assembler accepts, same ceiling as the plan. */
export const MV_ASSEMBLY_MAX_TRANSITION_FRAMES = MV_MAX_TRANSITION_FRAMES;

export const MVAssemblyCrop = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("center") }).strict(),
  z.object({ mode: z.literal("rect"), x: Frames, y: Frames, width: z.number().int().positive(), height: z.number().int().positive() }).strict(),
]);
export type MVAssemblyCrop = z.infer<typeof MVAssemblyCrop>;

export const MVAssemblySegment = z.object({
  id: MVShotId,
  /** The raw generated clip: `head_frames` + `deliver_frames` + `tail_frames` frames at 24 fps (verified by probe). */
  source: File,
  head_frames: Frames, deliver_frames: z.number().int().positive(), tail_frames: Frames,
  crop: MVAssemblyCrop.default({ mode: "center" }),
  /** How this segment is entered. dissolve/fade overlap only the handles; the timeline length never changes. */
  transition_in: z.object({ render: z.enum(["cut", "dissolve", "fade"]), duration_frames: Frames }).strict().default({ render: "cut", duration_frames: 0 }),
}).strict();
export type MVAssemblySegment = z.infer<typeof MVAssemblySegment>;

export const MVAssemblyAudioEvent = z.object({
  id: MVShotId, type: z.enum(["dialogue", "diegetic"]), source: File,
  /** Window-relative 48 kHz samples: 0 is the first sample of the window. */
  start_sample: z.number().int().safe().nonnegative(), samples: z.number().int().safe().positive(),
  gain_db: z.number().finite().min(-40).max(12).default(0),
  /** Music bed is ducked by `db` while the event plays, with linear attack before and release after it. */
  duck: z.object({ db: z.number().finite().min(-60).max(0), attack_ms: z.number().int().min(0).max(5000), release_ms: z.number().int().min(0).max(5000) }).strict().nullable(),
}).strict();
export type MVAssemblyAudioEvent = z.infer<typeof MVAssemblyAudioEvent>;

export const MVAssemblySubtitles = z.object({
  ass: File,
  /** Directory (relative to the job root) holding the fonts listed in `fonts`; passed to libass as `fontsdir`. */
  fonts_dir: MediaRelativePath.optional(),
  fonts: z.array(z.object({ file: z.string().min(1).refine(name => !/[\\/]/.test(name) && name !== "." && name !== "..", "字体文件名不可带路径"), sha256: Sha256 }).strict()).default([]),
}).strict().superRefine((value, ctx) => {
  if ((value.fonts_dir === undefined) !== (value.fonts.length === 0)) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "fonts_dir 与 fonts[] 必须同时提供或同时省略", path: ["fonts"] });
  const names = new Set<string>();
  for (const font of value.fonts) { if (names.has(font.file.toLowerCase())) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "字体文件重复（Windows 大小写不敏感）", path: ["fonts"] }); names.add(font.file.toLowerCase()); }
});
export type MVAssemblySubtitles = z.infer<typeof MVAssemblySubtitles>;

export const MVAssemblyRequest = z.object({
  schema: z.literal("music-mv-assembly-v2"),
  purpose: z.enum(["technical_rehearsal", "release_candidate"]),
  scope: z.enum(["excerpt", "full"]),
  aspect_ratio: MVAspectRatio,
  fps: AvsFps.default(MV_FPS),
  /** The frozen master (48 kHz stereo PCM or lossless). The window is cut by sample, never by time. */
  audio: z.object({ path: MediaRelativePath, sha256: Sha256, start_sample: z.number().int().safe().nonnegative(), samples: z.number().int().safe().positive() }).strict(),
  segments: z.array(MVAssemblySegment).min(1).max(80),
  audio_events: z.array(MVAssemblyAudioEvent).max(200).default([]),
  subtitles: MVAssemblySubtitles.optional(),
}).strict().superRefine((request, ctx) => {
  const error = (message: string, path: (string | number)[] = []) => ctx.addIssue({ code: z.ZodIssueCode.custom, message, path });
  const samplesPerFrame = MV_SAMPLE_RATE / request.fps;
  const frames = request.segments.reduce((sum, segment) => sum + segment.deliver_frames, 0);
  if (frames !== Math.ceil(request.audio.samples / samplesPerFrame)) error(`镜头交付帧数之和 ${frames} 必须等于音频窗口帧数 ${Math.ceil(request.audio.samples / samplesPerFrame)}：不得循环、补帧或删尾`, ["segments"]);
  if (request.scope === "excerpt" && (frames < (MV_EXCERPT_FRAMES.min / MV_FPS) * request.fps || frames > (MV_EXCERPT_FRAMES.max / MV_FPS) * request.fps)) error("片段 MV 必须是 20–35 秒", ["audio", "samples"]);
  const ids = new Set<string>();
  for (const [index, segment] of request.segments.entries()) {
    const path = ["segments", index];
    if (ids.has(segment.id.toLowerCase())) error("镜头 ID 不可重复", [...path, "id"]); ids.add(segment.id.toLowerCase());
    const { render, duration_frames: d } = segment.transition_in;
    if (render === "cut") { if (d !== 0) error("cut 的 duration_frames 必须为 0", [...path, "transition_in"]); continue; }
    if (index === 0) { error("第一个镜头只能 cut 进入", [...path, "transition_in"]); continue; }
    if (d < 1 || d > MV_ASSEMBLY_MAX_TRANSITION_FRAMES) { error(`转场时长须为 1–${MV_ASSEMBLY_MAX_TRANSITION_FRAMES} 帧`, [...path, "transition_in"]); continue; }
    if (request.segments[index - 1]!.tail_frames < d || segment.head_frames < d) error("dissolve/fade 只消耗头尾余量：前镜尾部余量和本镜头部余量都必须 ≥ 转场时长", [...path, "transition_in"]);
  }
  const events = new Set<string>();
  for (const [index, event] of request.audio_events.entries()) {
    const path = ["audio_events", index];
    if (events.has(event.id.toLowerCase())) error("声音事件 ID 不可重复", [...path, "id"]); events.add(event.id.toLowerCase());
    if (event.start_sample + event.samples > request.audio.samples) error("声音事件越出窗口", path);
    if (event.type === "dialogue" && event.duck === null) error("对白必须带音乐压低设置", [...path, "duck"]);
  }
});
export type MVAssemblyRequest = z.infer<typeof MVAssemblyRequest>;

const Measured = z.object({ path: MediaRelativePath, sha256: Sha256 }).strict();
export const MVAssemblyReceipt = z.object({
  schema: z.literal("music-mv-assembly-receipt-v2"),
  request: MVAssemblyRequest,
  inputs: z.array(z.object({ role: z.enum(["audio", "segment", "audio_event", "subtitles", "font"]), id: z.string().nullable(), path: z.string(), sha256: Sha256 }).strict()),
  outputs: z.object({ mv: Measured, clean: Measured.nullable(), cover: Measured, audio_excerpt: Measured, audio_mix: Measured.nullable() }).strict(),
  verified: z.object({
    sources_sha_verified: z.literal(true), full_decode: z.literal(true), one_audio_track: z.literal(true), dimensions: z.literal(true),
    fps: z.literal(true), duration: z.literal(true), frame_count: z.literal(true), pcm_exact: z.literal(true),
    music_bed_unchanged_outside_events: z.literal(true),
  }).strict(),
  probe: z.object({
    width: z.number().int().positive(), height: z.number().int().positive(), fps: z.number().positive(), frames: z.number().int().positive(), duration_seconds: z.number().positive(),
    audio: z.object({ codec: z.string(), sample_rate: z.number().int().positive(), channels: z.number().int().positive() }).strict(),
  }).strict(),
  loudness: z.object({ integrated_lufs: z.number().nullable(), true_peak_dbtp: z.number().nullable(), lra: z.number().nullable() }).strict(),
  timeline: z.array(z.object({
    id: MVShotId, output_start_frame: Frames, output_end_frame: Frames,
    source_from_frame: Frames, source_to_frame: Frames,
    transition_in: z.object({ render: z.enum(["cut", "dissolve", "fade"]), duration_frames: Frames, consumed_head_frames: Frames, consumed_tail_frames: Frames }).strict(),
  }).strict()),
  subtitles: z.object({ ass_sha256: Sha256, fonts: z.array(z.object({ file: z.string(), sha256: Sha256 }).strict()) }).strict().nullable(),
  audio_processing: z.string(),
  paid_inference: z.literal(false), external_submission: z.literal(false),
  content_review: z.literal("pending_review"),
}).strict();
export type MVAssemblyReceipt = z.infer<typeof MVAssemblyReceipt>;
