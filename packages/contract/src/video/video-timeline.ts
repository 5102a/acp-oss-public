import { z } from 'zod';
import { GraphJob } from '../tasks/graph-job.ts';
import { TimelineOriginalSong } from '../nodes/timeline.ts';

const id = z.string().trim().min(1).max(160), hash = z.string().regex(/^[a-f0-9]{64}$/);
const seconds = z.number().finite().nonnegative().max(7200), count = z.number().int().nonnegative();
const ordered = (value: { trim_start_seconds: number; trim_end_seconds: number }) => value.trim_end_seconds > value.trim_start_seconds;
const FRAME_KEYS = ['trim_start_frame', 'trim_end_frame', 'song_start_frame', 'song_end_frame'] as const;

/**
 * One shot of the cut, in array order: an exact registered video (a succeeded candidate of this work, or a project/public video).
 * A mix clip gives a seconds range and keeps its own sound unless it explicitly mutes it. An original-song clip gives the existing frame fields
 * instead (its source frames and the song frames they cover, `hold_last_frames` only for the song's fractional last frame) and must mute its own sound.
 * There is no path, speed or implicit replacement field.
 */
export const VideoTimelineClipInput = z.object({ shot_id: id, material_id: id, sha256: hash, trim_start_seconds: seconds.optional(), trim_end_seconds: seconds.optional(),
  trim_start_frame: count.optional(), trim_end_frame: count.optional(), song_start_frame: count.optional(), song_end_frame: count.optional(), hold_last_frames: z.literal(1).optional(),
  original_audio: z.enum(['keep', 'mute']).default('keep') }).strict();
export type VideoTimelineClipInput = z.infer<typeof VideoTimelineClipInput>;
/** An explicitly declared extra audio track (with muted clips, a replacement): exact registered audio, its source range, its place and its gain. Never time-stretched. Mix mode only. */
export const VideoTimelineAudioInput = z.object({ material_id: id, sha256: hash, trim_start_seconds: seconds, trim_end_seconds: seconds, at_seconds: seconds,
  gain: z.number().finite().min(0).max(4).default(1) }).strict().refine(ordered, { message: '出点必须晚于入点', path: ['trim_end_seconds'] });
export type VideoTimelineAudioInput = z.infer<typeof VideoTimelineAudioInput>;
export const VideoTimelineSubtitlesInput = z.object({ material_id: id, sha256: hash, at_seconds: seconds.default(0) }).strict();
export type VideoTimelineSubtitlesInput = z.infer<typeof VideoTimelineSubtitlesInput>;
export const VideoTimelineSubtitleCue = z.object({ start_seconds: seconds, end_seconds: seconds, text: z.string().min(1).max(8000) }).strict()
  .refine(cue => cue.end_seconds > cue.start_seconds, '字幕出点必须晚于入点');
export const VideoTimelineSubtitles = VideoTimelineSubtitlesInput.extend({ mime_type: id, ownership: z.enum(['project', 'public']), cues: z.array(VideoTimelineSubtitleCue).min(1).max(2000) }).strict();
export type VideoTimelineSubtitles = z.infer<typeof VideoTimelineSubtitles>;
const even = z.number().int().min(64).max(4096).refine(value => value % 2 === 0, '宽高须为偶数');
/** Size defaults to the first clip's actual size and fps to 24; the Runtime freezes all three into the prepared node. */
export const VideoTimelineOutputInput = z.object({ width: even.optional(), height: even.optional(), fps: z.number().int().min(1).max(60).default(24) }).strict()
  .refine(value => (value.width === undefined) === (value.height === undefined), '宽高须同时声明或同时省略');
/**
 * Prepares a frozen creative.timeline node in a video work. Preparing never renders; the same key with the same content replays, changed content is refused.
 * Without `original_song` it is the renderer's mix mode. With it (the existing TimelineOriginalSong: ID, SHA, exact duration) it is the original-song mode:
 * the locked song is the only sound, at 24 fps, and the clips cover its frames from 0 exactly once, in order; no trimming, mixing or time stretching.
 * The existing renderer converts to canonical 48 kHz PCM and encodes AAC; output samples are not byte-identical to the source.
 */
export const PrepareVideoTimelineInput = z.object({ idempotency_key: id, title: z.string().trim().min(1).max(160),
  clips: z.array(VideoTimelineClipInput).min(1).max(50), audio_tracks: z.array(VideoTimelineAudioInput).max(8).default([]),
  original_song: TimelineOriginalSong.optional(), subtitles: VideoTimelineSubtitlesInput.optional(), output: VideoTimelineOutputInput.prefault({}) }).strict().superRefine((input, ctx) => {
  const issue = (message: string, path: Array<string | number>) => ctx.addIssue({ code: z.ZodIssueCode.custom, message, path });
  if (!input.original_song) {
    input.clips.forEach((clip, index) => {
      if (FRAME_KEYS.some(key => clip[key] !== undefined) || clip.hold_last_frames !== undefined) issue('帧区间只用于原曲模式', ['clips', index]);
      if (clip.trim_start_seconds === undefined || clip.trim_end_seconds === undefined) issue('混音模式的片段须声明入点和出点秒', ['clips', index]);
      else if (!ordered(clip as { trim_start_seconds: number; trim_end_seconds: number })) issue('出点必须晚于入点', ['clips', index, 'trim_end_seconds']);
    });
    return;
  }
  if (input.audio_tracks.length) issue('原曲模式下原曲是唯一音轨，不能再声明音轨', ['audio_tracks']);
  if (input.output.fps !== 24) issue('原曲模式锁定24fps', ['output', 'fps']);
  let next: number | null = 0;
  input.clips.forEach((clip, index) => {
    if (clip.trim_start_seconds !== undefined || clip.trim_end_seconds !== undefined) issue('原曲模式按帧裁切，不用秒区间', ['clips', index]);
    if (clip.original_audio !== 'mute') issue('原曲模式下片段原音须显式 mute', ['clips', index, 'original_audio']);
    if (clip.hold_last_frames !== undefined && index !== input.clips.length - 1) issue('末帧停留只用于最后一段', ['clips', index, 'hold_last_frames']);
    if (FRAME_KEYS.some(key => clip[key] === undefined)) { issue('原曲模式的片段须声明源帧和原曲帧区间', ['clips', index]); next = null; return; }
    const start = clip.trim_start_frame!, end = clip.trim_end_frame!, songStart = clip.song_start_frame!, songEnd = clip.song_end_frame!;
    if (end <= start || songEnd <= songStart || end - start + (clip.hold_last_frames ?? 0) !== songEnd - songStart) issue('源帧区间与原曲帧区间须非空且同长', ['clips', index]);
    if (next !== null && songStart !== next) issue(`原曲帧须从第 ${next} 帧连续覆盖，不能重叠或留空`, ['clips', index, 'song_start_frame']);
    next = songEnd;
  });
});
export type PrepareVideoTimelineInput = z.infer<typeof PrepareVideoTimelineInput>;
/** Submits the prepared node to the existing GraphJob path (local FFmpeg). A replayed key returns its original job; a new key is refused while another export is open, unknown or done. */
export const ExportVideoTimelineInput = z.object({ idempotency_key: id }).strict();
export type ExportVideoTimelineInput = z.infer<typeof ExportVideoTimelineInput>;

/** Original-song clips only: the frame windows and the source's counted frames and rate. Seconds fields of such a clip are these frames at 24 fps. */
export const VideoTimelineClipFrames = z.object({ trim_start_frame: count, trim_end_frame: count, song_start_frame: count, song_end_frame: count,
  hold_last_frames: z.union([z.literal(0), z.literal(1)]), source_frames: count, source_fps: z.number().positive() }).strict();
/** The source facts measured when the timeline was prepared (actual bytes, CPU ffprobe); frozen with the node. Fields added later default, so earlier records still read. */
export const VideoTimelineClip = z.object({ position: z.number().int().positive(), clip_id: id, shot_id: id, material_id: id, sha256: hash, mime_type: id,
  source: z.enum(['candidate', 'registered']), candidate_node_run_id: id.nullable(), ownership: z.enum(['project', 'public']), selected_at_prepare: z.boolean(),
  trim_start_seconds: seconds, trim_end_seconds: seconds, timeline_start_seconds: seconds, source_duration_seconds: seconds,
  source_width: z.number().int().positive(), source_height: z.number().int().positive(),
  original_audio: z.enum(['keep', 'mute']), source_audio_seconds: seconds.nullable(), frames: VideoTimelineClipFrames.nullable().default(null) }).strict();
export type VideoTimelineClip = z.infer<typeof VideoTimelineClip>;
export const VideoTimelineAudioTrack = z.object({ position: z.number().int().positive(), clip_id: id, material_id: id, sha256: hash, mime_type: id,
  ownership: z.enum(['project', 'public']), trim_start_seconds: seconds, trim_end_seconds: seconds, at_seconds: seconds, gain: z.number().finite().min(0).max(4),
  source_duration_seconds: seconds }).strict();
export type VideoTimelineAudioTrack = z.infer<typeof VideoTimelineAudioTrack>;
/** The locked song as measured: the declared exact duration (checked against the actual stream), its sample rate and the 24 fps frames it spans (a fractional tail counts as a frame). */
export const VideoTimelineOriginalSong = z.object({ material_id: id, sha256: hash, mime_type: id, ownership: z.enum(['project', 'public']), duration_seconds: seconds,
  sample_rate: z.number().int().positive(), frames: z.number().int().positive() }).strict();
/**
 * `mix` is the existing renderer's mix: kept clip sound is the base track, declared tracks are mixed over it by FFmpeg amix (inputs are scaled by its default normalization).
 * `original_song` is its original-song mode: the clips' own sound is dropped and the locked song is mapped once, unmixed and untrimmed; the renderer decodes it
 * to canonical 48 kHz stereo PCM and encodes AAC, so output samples are not byte-identical to the source (`sample_rate` here is the source's).
 */
export const VideoTimelineSpec = z.object({ width: z.number().int().positive(), height: z.number().int().positive(), fps: z.number().int().positive(),
  duration_seconds: seconds, audio_mode: z.enum(['mix', 'original_song']), clips: z.array(VideoTimelineClip).min(1), audio_tracks: z.array(VideoTimelineAudioTrack),
  original_song: VideoTimelineOriginalSong.nullable().default(null), subtitles: VideoTimelineSubtitles.optional() }).strict();
export type VideoTimelineSpec = z.infer<typeof VideoTimelineSpec>;

/**
 * Facts read back from the stored export: the run, its actual input bindings, the exact MP4 bytes (ffprobe on read; frames counted in original-song mode,
 * null otherwise) and the existing timeline manifest.
 */
export const VideoTimelineOutput = z.object({ node_run_id: id, graph_revision: count, inputs: z.record(z.string(), id),
  video: z.object({ material_id: id, sha256: hash, mime_type: id, size_bytes: z.number().int().positive(), duration_seconds: seconds,
    width: z.number().int().positive(), height: z.number().int().positive(), fps: z.number().positive(), frames: count.nullable(), audio_streams: count, audio_seconds: seconds.nullable() }).strict(),
  timeline: z.object({ material_id: id, sha256: hash, schema_version: z.literal(1), duration_seconds: seconds, video_clip_material_ids: z.array(id), audio_clip_material_ids: z.array(id) }).strict(),
}).strict();
export type VideoTimelineOutput = z.infer<typeof VideoTimelineOutput>;
/**
 * One export job. `unknown` is the job's reconciling state: only the original job may be reconciled, never redone under a new key.
 * `unverifiable` is a job that reports success whose stored run, bytes, measured media or manifest do not prove the frozen timeline; `detail` names what failed.
 */
export const VideoTimelineExportState = z.enum(['queued', 'running', 'unknown', 'failed', 'canceled', 'verified', 'unverifiable']);
export const VideoTimelineExport = z.object({ job: GraphJob, state: VideoTimelineExportState, detail: z.string(), output: VideoTimelineOutput.nullable() }).strict();
export type VideoTimelineExport = z.infer<typeof VideoTimelineExport>;
export const VIDEO_TIMELINE_NOTICE = '技术导出：选片与导出不代表人类质量认可、定稿或发行授权';
/**
 * A prepared timeline reopened from the graph and GraphJob records. `spec_intact` is false when the node's render parameters no longer match what was frozen
 * (an edit outside this entry); such a node is not exported again. `selection_drift` lists shots whose working version changed after preparing; the timeline keeps its own clips.
 */
export const VideoTimelineView = z.object({ project_id: id, timeline_id: id, title: z.string(), idempotency_key: id, request_sha256: hash, graph_revision: count,
  spec: VideoTimelineSpec, spec_intact: z.boolean(),
  selection_drift: z.array(z.object({ shot_id: id, prepared_material_id: id, selected_material_id: id.nullable() }).strict()),
  export_state: z.union([z.literal('not_submitted'), VideoTimelineExportState]), exports: z.array(VideoTimelineExport),
  technical_only: z.literal(true), notice: z.literal(VIDEO_TIMELINE_NOTICE) }).strict();
export type VideoTimelineView = z.infer<typeof VideoTimelineView>;
/** Job states only (no media reads); open one timeline for verified facts. */
export const VideoTimelineList = z.object({ project_id: id, timelines: z.array(z.object({ timeline_id: id, title: z.string(), clip_count: z.number().int().positive(),
  duration_seconds: seconds, job_state: z.enum(['not_submitted', 'queued', 'running', 'reconciling', 'succeeded', 'failed', 'canceled']), latest_job_id: id.nullable() }).strict()) }).strict();
export type VideoTimelineList = z.infer<typeof VideoTimelineList>;
