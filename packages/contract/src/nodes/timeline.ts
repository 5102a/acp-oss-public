import { z } from "zod";

export const TimelineClip = z.object({
  id: z.string().regex(/^[\w-]{1,80}$/),
  name: z.string().min(1).max(120).optional(),
  material_id: z.string().min(1).optional(),
  source_port: z.string().regex(/^[A-Za-z][A-Za-z0-9_:-]{0,79}$/).optional(),
  trim_start_seconds: z.number().finite().nonnegative().optional(),
  trim_end_seconds: z.number().finite().nonnegative().optional(),
  trim_start_frame: z.number().int().nonnegative().optional(),
  trim_end_frame: z.number().int().positive().optional(),
  song_start_frame: z.number().int().nonnegative().optional(),
  song_end_frame: z.number().int().positive().optional(),
  // Explicit editorial hold for the fractional final song frame, never inference padding.
  hold_last_frames: z.literal(1, { error: () => ({ message: '末帧停留仅支持一帧' }) }).optional(),
  fade_in_frames: z.number().int().min(1).max(600).optional(),
  fade_out_frames: z.number().int().min(1).max(600).optional(),
  transition_frames: z.number().int().min(1).max(600).optional(),
  overlay: z.object({ x: z.number().finite().min(0).max(1), y: z.number().finite().min(0).max(1), width: z.number().finite().positive().max(1), height: z.number().finite().positive().max(1) }).strict()
    .refine(rect => rect.x + rect.width <= 1 + 1e-9 && rect.y + rect.height <= 1 + 1e-9, '画中画必须位于输出画幅内').optional(),
  at_seconds: z.number().finite().nonnegative().optional(),
  duration_seconds: z.number().finite().positive().optional(),
  muted: z.boolean().optional(),
  gain: z.number().finite().nonnegative().optional(),
  text: z.string().optional(),
}).strict();
export type TimelineClip = z.infer<typeof TimelineClip>;

export const TimelineTrack = z.object({
  id: z.string().min(1).max(80),
  kind: z.enum(["video", "audio", "subtitle"]),
  name: z.string().min(1).max(120).optional(),
  hidden: z.boolean().optional(),
  locked: z.boolean().optional(),
  muted: z.boolean().optional(),
  clips: z.array(TimelineClip).max(100),
}).strict();
export type TimelineTrack = z.infer<typeof TimelineTrack>;

/** Frozen full parent identity; an explicit window never substitutes a new song. */
export const TimelineOriginalSong = z.object({
  material_id: z.string().min(1),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  duration_seconds: z.number().finite().positive().max(7200),
  source_window: z.object({ start_frame: z.number().int().nonnegative(), end_frame: z.number().int().positive() }).strict()
    .refine(window => window.end_frame > window.start_frame, '原音窗口终点必须大于起点').optional(),
}).strict();
export type TimelineOriginalSong = z.infer<typeof TimelineOriginalSong>;

export const TimelineTracks = z.array(TimelineTrack).max(100).superRefine((tracks, ctx) => {
  const clipIds = new Set<string>();
  const trackIds = new Set<string>();
  const sourceKinds = new Map<string, string>([['video', 'video'], ['audio', 'audio'], ['subtitle', 'subtitle']]);
  for (const [trackIndex, track] of tracks.entries()) {
    if (trackIds.has(track.id)) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "轨道 ID 不可重复", path: [trackIndex, "id"] });
    trackIds.add(track.id);
    for (const [clipIndex, clip] of track.clips.entries()) {
      if (clip.source_port) {
        if (clip.material_id || clip.source_port === 'timeline' || sourceKinds.has(clip.source_port) && sourceKinds.get(clip.source_port) !== track.kind)
          ctx.addIssue({ code: z.ZodIssueCode.custom, message: '时间线具名输入不能同时指定素材、占用输出或跨媒体类型复用', path: [trackIndex, 'clips', clipIndex, 'source_port'] });
        sourceKinds.set(clip.source_port, track.kind);
      }
      if (clipIds.has(clip.id)) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "片段 ID 不可重复", path: [trackIndex, "clips", clipIndex, "id"] });
      clipIds.add(clip.id);
      if ((clip.fade_in_frames !== undefined || clip.fade_out_frames !== undefined) && track.kind !== 'video')
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: '画面淡入淡出只用于视频片段', path: [trackIndex, 'clips', clipIndex] });
      if ((clip.overlay || clip.transition_frames !== undefined) && track.kind !== 'video' || clip.overlay && clip.transition_frames !== undefined)
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: '画中画和交叠叠化只用于视频，画中画不能声明主画面转场', path: [trackIndex, 'clips', clipIndex] });
      const frameFields = [clip.trim_start_frame, clip.trim_end_frame, clip.song_start_frame, clip.song_end_frame];
      if ((frameFields.some((field) => field !== undefined) || clip.hold_last_frames !== undefined) && (track.kind !== "video" || frameFields.some((field) => field === undefined) ||
          clip.trim_end_frame! <= clip.trim_start_frame! || clip.song_end_frame! <= clip.song_start_frame! ||
          clip.trim_end_frame! - clip.trim_start_frame! + (clip.hold_last_frames ?? 0) !== clip.song_end_frame! - clip.song_start_frame!)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: "原曲画面区间不连续或不足：须同时提供有效源帧和同长度歌曲帧区间", path: [trackIndex, "clips", clipIndex] });
      }
    }
  }
  if (clipIds.size > 100) ctx.addIssue({ code: z.ZodIssueCode.custom, message: "时间线最多支持 100 个片段" });
});

const clipChanges = TimelineClip.omit({ id: true }).partial();
export const TimelineEditOperation = z.discriminatedUnion('op', [
  z.object({ op: z.literal('replace_tracks'), tracks: TimelineTracks }).strict(),
  z.object({ op: z.literal('add_track'), track: TimelineTrack }).strict(),
  z.object({ op: z.literal('update_track'), track_id: z.string().min(1), changes: TimelineTrack.pick({ name: true, muted: true, hidden: true, locked: true }).partial() }).strict(),
  z.object({ op: z.literal('remove_track'), track_id: z.string().min(1) }).strict(),
  z.object({ op: z.literal('add_clip'), track_id: z.string().min(1), clip: TimelineClip }).strict(),
  z.object({ op: z.literal('update_clip'), clip_id: z.string().min(1), changes: clipChanges, unset: z.array(clipChanges.keyof()).optional() }).strict(),
  z.object({ op: z.literal('remove_clip'), clip_id: z.string().min(1) }).strict(),
  z.object({ op: z.literal('trim_clip'), clip_id: z.string().min(1), start_frame: z.number().int().nonnegative(), end_frame: z.number().int().positive() }).strict(),
  z.object({ op: z.literal('split_clip'), clip_id: z.string().min(1), source_frame: z.number().int().positive(), right_id: TimelineClip.shape.id }).strict(),
  z.object({ op: z.literal('move_clip'), clip_id: z.string().min(1), track_id: z.string().min(1).optional(), before_clip_id: z.string().min(1).optional(), at_frame: z.number().int().nonnegative().optional() }).strict(),
]);
export type TimelineEditOperation = z.infer<typeof TimelineEditOperation>;
export const TimelineEditInput = z.object({ base_revision: z.number().int().nonnegative(), edits: z.array(TimelineEditOperation).min(1).max(100), note: z.string().optional() }).strict();
export type TimelineEditInput = z.infer<typeof TimelineEditInput>;

export const TimelineMediaPreview = z.object({ material_id: z.string().min(1), sha256: z.string(), duration_seconds: z.number().finite().positive(), width: z.number().int().nonnegative(), height: z.number().int().nonnegative(), fps: z.number().finite().nonnegative(), frames: z.array(z.object({ seconds: z.number().finite().nonnegative(), jpeg_base64: z.string().min(1) }).strict()).max(6), waveform_png_base64: z.string().min(1).nullable() }).strict();
export type TimelineMediaPreview = z.infer<typeof TimelineMediaPreview>;
