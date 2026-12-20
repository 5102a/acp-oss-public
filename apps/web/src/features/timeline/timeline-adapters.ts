import type { VideoTimelineSpec, MvStoryboardView } from '@acp/contract/video';
import type { TimelineTrack } from '@acp/contract';

export function videoTimelineTracks(spec: VideoTimelineSpec): TimelineTrack[] {
  const tracks: TimelineTrack[] = [{ id: 'video', kind: 'video', clips: spec.clips.map(clip => ({ id: clip.clip_id, material_id: clip.material_id, trim_start_seconds: clip.trim_start_seconds, trim_end_seconds: clip.trim_end_seconds, muted: clip.original_audio === 'mute', ...(clip.frames ? { trim_start_frame: clip.frames.trim_start_frame, trim_end_frame: clip.frames.trim_end_frame, song_start_frame: clip.frames.song_start_frame, song_end_frame: clip.frames.song_end_frame, ...(clip.frames.hold_last_frames ? { hold_last_frames: 1 as const } : {}) } : {}) })) }];
  if (spec.original_song) tracks.push({ id: 'original-song', kind: 'audio', clips: [{ id: 'original-song', material_id: spec.original_song.material_id }] });
  tracks.push(...spec.audio_tracks.map(track => ({ id: 'audio-' + track.position, kind: 'audio' as const, clips: [{ id: track.clip_id, material_id: track.material_id, trim_start_seconds: track.trim_start_seconds, trim_end_seconds: track.trim_end_seconds, at_seconds: track.at_seconds, gain: track.gain }] })));
  if (spec.subtitles) tracks.push({ id: 'subtitles', kind: 'subtitle', clips: spec.subtitles.cues.map((cue, index) => ({ id: 'subtitle-' + index, text: cue.text, at_seconds: cue.start_seconds, duration_seconds: cue.end_seconds - cue.start_seconds })) });
  return tracks;
}

/** Segment the actual assembled movie at the storyboard's verified song-frame boundaries. */
export function mvEditingTracks(materialId: string, storyboard: MvStoryboardView | null | undefined): TimelineTrack[] | undefined {
  if (!storyboard?.shots.length) return undefined;
  const origin = storyboard.window?.start_frame ?? storyboard.shots[0]!.start_frame;
  return [{ id: 'storyboard', kind: 'video', clips: storyboard.shots.map(shot => ({ id: shot.id, material_id: materialId, trim_start_seconds: (shot.start_frame - origin) / 24, trim_end_seconds: (shot.end_frame - origin) / 24 })) }];
}
