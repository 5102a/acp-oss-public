import { videoPlacements } from './timeline-composition.ts';
import { TimelineTracks, type TimelineClip, type TimelineTrack, type TimelineEditOperation } from './timeline.ts';

export type { TimelineClip, TimelineTrack };
export type TimelineSource = { id: string; url: string; label: string; duration: number; width?: number; height?: number };
export type TimelineSources = Record<string, TimelineSource>;
export type EditClip = { track: TimelineTrack; clip: TimelineClip; materialId?: string; start: number; end: number; sourceStart: number; sourceEnd: number; known: boolean };
export const frameAt = (seconds: number, fps: number): number => Math.max(0, Math.round(seconds * fps));
export function timecode(frame: number, fps: number): string {
  const total = Math.max(0, Math.round(frame)), seconds = Math.floor(total / fps);
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60, total % fps].map(n => String(n).padStart(2, '0')).join(':');
}

/** Video tracks follow the renderer's flattened order; audio and subtitles have explicit positions. */
export function timelineItems(tracks: readonly TimelineTrack[], sources: TimelineSources, ports: Record<string, string>, fps: number): EditClip[] {
  const items = tracks.flatMap(track => track.clips.map(clip => {
    const materialId = clip.source_port ? ports[clip.source_port] : clip.material_id;
    const source = materialId ? sources[materialId] : undefined;
    const sourceStart = clip.trim_start_frame !== undefined ? clip.trim_start_frame / fps : clip.trim_start_seconds ?? 0;
    const sourceEnd = clip.trim_end_frame !== undefined ? clip.trim_end_frame / fps : clip.trim_end_seconds ?? (track.kind === 'subtitle' ? sourceStart + (clip.duration_seconds ?? 2) : source?.duration ?? sourceStart);
    const known = sourceEnd > sourceStart && Number.isFinite(sourceEnd);
    const length = known ? Math.max(1, Math.ceil((sourceEnd - sourceStart) * fps - 1e-8)) + (clip.hold_last_frames ?? 0) : 0;
    const start = frameAt(clip.at_seconds ?? 0, fps);
    return { track, clip, materialId, start, end: start + length, sourceStart, sourceEnd, known };
  }));
  const placements = videoPlacements(items.filter(item => item.track.kind === 'video').map(item => ({ ...item.clip, frames: item.end - item.start })), fps);
  return items.map(item => { const span = placements.find(span => span.id === item.clip.id); return span ? { ...item, start: span.start, end: span.end } : item; });
}

export function trimClip(clip: TimelineClip, edge: 'start' | 'end', delta: number, duration: number, fps: number): TimelineClip {
  const start = frameAt(clip.trim_start_seconds ?? 0, fps), end = frameAt(clip.trim_end_seconds ?? duration, fps);
  if (edge === 'start') return { ...clip, trim_start_seconds: Math.max(0, Math.min(end - 1, start + delta)) / fps };
  return { ...clip, trim_end_seconds: Math.min(frameAt(duration, fps), Math.max(start + 1, end + delta)) / fps };
}

export function reorderVideo(tracks: TimelineTrack[], id: string, targetFrame: number, items: EditClip[]): TimelineTrack[] {
  const moving = items.find(item => item.clip.id === id);
  if (!moving || moving.track.kind !== 'video' || moving.clip.overlay) return tracks;
  const videos = items.filter(item => item.track.kind === 'video' && !item.clip.overlay && item.clip.id !== id);
  const index = videos.findIndex(item => targetFrame < (item.start + item.end) / 2);
  const ordered = videos.map(item => item.clip);
  ordered.splice(index < 0 ? ordered.length : index, 0, moving.clip);
  let offset = 0;
  return tracks.map(track => track.kind !== 'video' ? track : { ...track, clips: track.clips.map(clip => clip.overlay ? clip : { ...ordered[offset++ ]!, ...(offset === 1 ? { transition_frames: undefined } : {}) }) });
}

export function splitClip(tracks: TimelineTrack[], item: EditClip, frame: number, fps: number, newId: string): TimelineTrack[] {
  if (item.track.kind !== 'video' || item.track.locked || frame <= item.start || frame >= item.end || item.clip.trim_start_frame !== undefined) return tracks;
  try { return applyTimelineEdits(tracks, [{op:'update_clip',clip_id:item.clip.id,changes:{trim_start_seconds:item.sourceStart,trim_end_seconds:item.sourceEnd}},{op:'split_clip',clip_id:item.clip.id,source_frame:Math.round(item.sourceStart*fps+frame-item.start),right_id:newId}],fps); } catch { return tracks; }
}

export function fadeOpacity(item: EditClip, frame: number): number {
  const into = frame - item.start, remaining = item.end - 1 - frame;
  return Math.max(0, Math.min(1, item.clip.fade_in_frames ? into / item.clip.fade_in_frames : 1, item.clip.fade_out_frames ? remaining / item.clip.fade_out_frames : 1));
}

/** Freeze connected media IDs into a standalone edit instead of keeping live graph edges. */
export function bindTimelinePorts(tracks: TimelineTrack[], ports: Record<string, string>): TimelineTrack[] {
  return tracks.map(track => ({ ...track, clips: track.clips.map(clip => {
    if (!clip.source_port) return { ...clip };
    const materialId = ports[clip.source_port];
    if (!materialId) throw new Error('时间线连线 ' + clip.source_port + ' 尚无可核验的产物，请在原画布完成该输入。');
    const { source_port: _port, ...source } = clip;
    return { ...source, material_id: materialId };
  }) }));
}

/** The same semantic edits are used by the human editor and the GraphPatch/SDK/CLI kernel. */
export function applyTimelineEdits(input: TimelineTrack[], edits: TimelineEditOperation[], fps: number): TimelineTrack[] {
  if (!Number.isInteger(fps) || fps < 1 || fps > 60) throw new Error('帧率须为1到60的整数');
  let tracks = input.map(track => ({ ...track, clips: track.clips.map(clip => ({ ...clip })) }));
  const trackOf = (id: string) => { const track = tracks.find(track => track.id === id); if (!track) throw new Error('轨道不存在：' + id); return track; };
  const clipOf = (id: string) => { for (const track of tracks) { const index = track.clips.findIndex(clip => clip.id === id); if (index >= 0) return { track, clip: track.clips[index]!, index }; } throw new Error('片段不存在：' + id); };
  const writable = (track: TimelineTrack) => { if (track.locked) throw new Error('轨道已锁定，请先解锁'); };
  for (const edit of edits) {
    if (edit.op === 'replace_tracks') { for (const old of tracks.filter(track=>track.locked)) { const next=edit.tracks.find(track=>track.id===old.id); if (!next || JSON.stringify(next.clips)!==JSON.stringify(old.clips)) throw new Error('轨道已锁定，请先解锁'); } tracks = edit.tracks.map(track => ({ ...track, clips: track.clips.map(clip => ({ ...clip })) })); continue; }
    if (edit.op === 'add_track') { if (tracks.some(track => track.id === edit.track.id)) throw new Error('轨道ID重复'); tracks.push({ ...edit.track, clips: [...edit.track.clips] }); continue; }
    if (edit.op === 'update_track') { const track = trackOf(edit.track_id); Object.assign(track, edit.changes); continue; }
    if (edit.op === 'remove_track') { writable(trackOf(edit.track_id)); tracks = tracks.filter(track => track.id !== edit.track_id); continue; }
    if (edit.op === 'add_clip') { const track = trackOf(edit.track_id); writable(track); if (tracks.some(track => track.clips.some(clip => clip.id === edit.clip.id))) throw new Error('片段ID重复'); track.clips.push({ ...edit.clip }); continue; }
    const { track, clip, index } = clipOf(edit.clip_id); writable(track);
    if (edit.op === 'remove_clip') track.clips.splice(index, 1);
    if (edit.op === 'update_clip') { Object.assign(clip, edit.changes); for (const key of edit.unset ?? []) delete clip[key]; }
    if (edit.op === 'trim_clip') { if (clip.trim_start_frame !== undefined) throw new Error('原曲帧区间不可改写'); if (edit.end_frame <= edit.start_frame) throw new Error('出点必须大于入点'); clip.trim_start_seconds = edit.start_frame / fps; clip.trim_end_seconds = edit.end_frame / fps; }
    if (edit.op === 'split_clip') {
      if (track.kind !== 'video') throw new Error('分割只支持视频片段');
      if (clip.trim_start_frame !== undefined || clip.trim_end_seconds === undefined) throw new Error('先设置可编辑片段的源出点再分割');
      const start = clip.trim_start_seconds ?? 0, cut = edit.source_frame / fps, end = clip.trim_end_seconds;
      const primary = tracks.flatMap(track => track.kind === 'video' ? track.clips.filter(clip => !clip.overlay) : []), next = primary[primary.findIndex(item => item.id === clip.id) + 1];
      if (cut <= start + (clip.transition_frames ?? 0) / fps || cut >= end - (!clip.overlay ? next?.transition_frames ?? 0 : 0) / fps) throw new Error('分割点须在片段内部且避开交叠区');
      if (tracks.some(track => track.clips.some(clip => clip.id === edit.right_id))) throw new Error('分割片段ID重复');
      const right = { ...clip, id: edit.right_id, trim_start_seconds: cut, fade_in_frames: undefined, transition_frames: undefined, ...(clip.overlay ? { at_seconds: (clip.at_seconds ?? 0) + cut - start } : {}) };
      clip.trim_end_seconds = cut; delete clip.fade_out_frames; track.clips.splice(index + 1, 0, right);
    }
    if (edit.op === 'move_clip') {
      if (edit.at_frame !== undefined && (edit.track_id || edit.before_clip_id)) throw new Error('定位与跨轨或重排请拆成同批次的两个操作');
      if (edit.at_frame !== undefined) { if (track.kind === 'video' && !clip.overlay) throw new Error('主画面连续排列，请指定前置片段进行重排'); clip.at_seconds = edit.at_frame / fps; }
      else { const target = edit.track_id ? trackOf(edit.track_id) : track; writable(target); if (target.kind !== track.kind) throw new Error('不能跨媒体类型移动'); track.clips.splice(index, 1); const before = edit.before_clip_id ? target.clips.findIndex(item => item.id === edit.before_clip_id) : target.clips.length; if (before < 0) throw new Error('目标片段不存在'); target.clips.splice(before, 0, clip); }
    }
  }
  const first = tracks.flatMap(track => track.kind === 'video' ? track.clips.filter(clip => !clip.overlay) : [])[0];
  if (first?.transition_frames) { const originalFirst=input.flatMap(track=>track.kind==='video'?track.clips.filter(clip=>!clip.overlay):[])[0]; if (first.id !== originalFirst?.id && edits.some(edit=>['move_clip','remove_clip','remove_track','replace_tracks'].includes(edit.op))) delete first.transition_frames; else throw new Error('首个主画面不能与前片交叠'); }
  for (const track of tracks) for (const clip of track.clips) if (clip.trim_end_seconds !== undefined && clip.trim_end_seconds <= (clip.trim_start_seconds ?? 0)) throw new Error('源出点必须大于入点');
  return TimelineTracks.parse(tracks);
}
