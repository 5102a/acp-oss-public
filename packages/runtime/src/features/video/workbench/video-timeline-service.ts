import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ExportVideoTimelineInput, getNodeDefinition, PlatformError, PrepareVideoTimelineInput, VIDEO_TIMELINE_NOTICE, VideoTimelineList, VideoTimelineSpec, VideoTimelineView,
  type GraphNode, type MaterialDescriptor, type ProjectGraph, type VideoTimelineAudioTrack, type VideoTimelineClip, type VideoTimelineExport, type VideoTimelineOutput, type VideoTimelineSubtitles, type VideoTimelineSubtitlesInput,
} from '@acp/contract';
import type { RuntimeService } from '../../../store.ts';
import type { GraphService } from '../../../graph-service.ts';
import type { GraphJobService, GraphJobView } from '../../../graph-job-service.ts';
import type { VideoWorkspaceService } from './video-workspace-service.ts';
import { snapshotHash } from '../../../execution/json-snapshot.ts';
import { runTool } from '../media/mv-verify.ts';
import { parseSrt } from '../media/mv-subtitles.ts';
import { parseTimelineSrt } from '../../../media/timeline-renderer.ts';

const MARKER = 'video_workspace';
const MANIFEST_MIME = 'application/vnd.acp.timeline+json';
const MAX_SRT_BYTES = 256 * 1024;
/** The renderer's original-song clock. */
const SONG_FPS = 24;
const conflict = (message: string): never => { throw new PlatformError('GRAPH_CONFLICT', message, '核对作品、素材SHA与范围；已准备的时间线和已提交的导出任务保持不变。', 409); };
const invalid = (message: string): never => { throw new PlatformError('VALIDATION_FAILED', message, '按素材的实际时长、帧、音轨和输出规格修改请求。', 422); };
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
/** A stored export that does not prove the frozen timeline; reported on read, never thrown to the caller. */
class Unverified extends Error {}
const unverified = (message: string): never => { throw new Unverified(message); };
type Ref = { material_id: string; sha256: string };
type Probe = { duration: number; video: { width: number; height: number; fps: number; seconds: number; frames: number | null } | null;
  audio: { seconds: number; exact: number; rate: number; streams: number } | null };
type RunRow = { project_id: string; node_id: string; graph_revision: number; status: string; inputs_json: string; outputs_json: string };
type Manifest = Record<string, any>;
const isTimeline = (node: GraphNode) => node.kind === 'assembly' && node.params.type_id === 'creative.timeline' && node.params.workbench_video_timeline === true;
const RENDER_KEYS = ['tracks', 'width', 'height', 'fps', 'audio_mode', 'original_song'] as const;
const renderSlice = (params: Record<string, unknown>) => Object.fromEntries(RENDER_KEYS.map(key => [key, params[key]]));
const near = (value: unknown, expected: number, tolerance = 1e-6) => typeof value === 'number' && Math.abs(value - expected) <= tolerance;
/** The renderer counts a fractional song tail as one more 24 fps frame. */
const songFrames = (seconds: number) => Math.ceil(seconds * SONG_FPS - 1e-8);
const fractionalTail = (seconds: number) => seconds * SONG_FPS > songFrames(seconds) - 1 + 1e-8 && seconds * SONG_FPS < songFrames(seconds) - 1e-8;

/** The renderer's own params for a frozen spec, checked by the existing creative.timeline node schema. */
function renderParams(spec: VideoTimelineSpec): Record<string, unknown> {
  const song = spec.original_song;
  const video = { id: 'video', kind: 'video', clips: spec.clips.map(c => song
    ? { id: c.clip_id, material_id: c.material_id, trim_start_frame: c.frames!.trim_start_frame, trim_end_frame: c.frames!.trim_end_frame,
      song_start_frame: c.frames!.song_start_frame, song_end_frame: c.frames!.song_end_frame, ...(c.frames!.hold_last_frames ? { hold_last_frames: 1 } : {}) }
    : { id: c.clip_id, material_id: c.material_id, trim_start_seconds: c.trim_start_seconds, trim_end_seconds: c.trim_end_seconds, ...(c.original_audio === 'mute' ? { muted: true } : {}) }) };
  // Original-song mode: the one locked song, whole, at 0, gain 1 (the renderer refuses anything else).
  const audio = song ? [{ id: 'song', kind: 'audio', clips: [{ id: 'song', material_id: song.material_id }] }]
    : spec.audio_tracks.length ? [{ id: 'audio', kind: 'audio', clips: spec.audio_tracks.map(a => ({ id: a.clip_id, material_id: a.material_id,
      trim_start_seconds: a.trim_start_seconds, trim_end_seconds: a.trim_end_seconds, at_seconds: a.at_seconds, gain: a.gain })) }] : [];
  const subtitles = spec.subtitles ? [{ id: 'subtitles', kind: 'subtitle', clips: [{ id: 'subtitles', material_id: spec.subtitles.material_id, at_seconds: spec.subtitles.at_seconds }] }] : [];
  return getNodeDefinition('creative.timeline')!.config_schema.parse({ tracks: [video, ...audio, ...subtitles], width: spec.width, height: spec.height, fps: spec.fps, audio_mode: spec.audio_mode,
    ...(song ? { original_song: { material_id: song.material_id, sha256: song.sha256, duration_seconds: song.duration_seconds } } : {}) }) as Record<string, unknown>;
}
/** The run's input bindings a frozen spec produces (the executor keys clip materials as clip_<id>). */
const expectedInputs = (spec: VideoTimelineSpec) => ({ ...Object.fromEntries([...spec.clips, ...spec.audio_tracks].map(c => [`clip_${c.clip_id}`, c.material_id])),
  ...(spec.original_song ? { clip_song: spec.original_song.material_id } : {}), ...(spec.subtitles ? { clip_subtitles: spec.subtitles.material_id } : {}) });

/** The renderer's manifest must state the frozen cut: mode, size, order, trims, placement, sound and, in original-song mode, the frame windows and the locked song. */
function manifestProblem(manifest: Manifest, spec: VideoTimelineSpec): string | null {
  if (manifest.audio_mode !== spec.audio_mode || manifest.width !== spec.width || manifest.height !== spec.height || manifest.fps !== spec.fps) return '时间线记录的模式或输出规格与冻结规格不同';
  const cues = spec.subtitles?.cues.map(cue => ({ start: cue.start_seconds, end: cue.end_seconds, text: cue.text, material_id: spec.subtitles!.material_id })) ?? [];
  if (!Array.isArray(manifest.subtitle_cues) || snapshotHash(manifest.subtitle_cues) !== snapshotHash(cues)) return '时间线记录的字幕内容、时间或来源与冻结字幕不同';
  const videos: Manifest[] = Array.isArray(manifest.video_clips) ? manifest.video_clips : [], audios: Manifest[] = Array.isArray(manifest.audio_clips) ? manifest.audio_clips : [];
  if (videos.length !== spec.clips.length) return '时间线记录的片段数与冻结来源不同';
  for (const [index, clip] of spec.clips.entries()) {
    const entry = videos[index]!, frames = clip.frames;
    const same = entry.id === clip.clip_id && entry.material_id === clip.material_id && near(entry.timeline_start_seconds, clip.timeline_start_seconds)
      && near(entry.source_start_seconds, clip.trim_start_seconds) && near(entry.source_end_seconds, clip.trim_end_seconds) && entry.muted === (clip.original_audio === 'mute')
      && (!frames || (entry.trim_start_frame === frames.trim_start_frame && entry.trim_end_frame === frames.trim_end_frame && entry.song_start_frame === frames.song_start_frame
        && entry.song_end_frame === frames.song_end_frame && (entry.hold_last_frames ?? 0) === frames.hold_last_frames));
    if (!same) return `时间线记录第 ${index + 1} 段的顺序、裁切或原音参数与冻结来源不同`;
  }
  const song = spec.original_song;
  if (song) {
    const entry = audios[0], locked = manifest.original_song, tolerance = Math.max(0.0001, 1 / song.sample_rate);
    if (audios.length !== 1 || entry!.material_id !== song.material_id || entry!.sha256 !== song.sha256 || entry!.mode !== 'original_song' || entry!.at_seconds !== 0 || entry!.source_start_seconds !== 0
      || entry!.gain !== 1 || !near(entry!.source_end_seconds, song.duration_seconds, tolerance) || locked?.material_id !== song.material_id || locked.sha256 !== song.sha256
      || locked.duration_seconds !== song.duration_seconds || !near(manifest.duration_seconds, song.duration_seconds, tolerance)) return '时间线记录的原曲与锁定原曲不同';
    return null;
  }
  if (manifest.original_song !== null) return '混音时间线的记录带有原曲';
  if (audios.length !== spec.audio_tracks.length) return '时间线记录的音轨数与冻结来源不同';
  for (const [index, track] of spec.audio_tracks.entries()) {
    const entry = audios[index]!;
    if (entry.id !== track.clip_id || entry.material_id !== track.material_id || !near(entry.at_seconds, track.at_seconds) || !near(entry.source_start_seconds, track.trim_start_seconds)
      || !near(entry.source_end_seconds, track.trim_end_seconds) || !near(entry.gain, track.gain)) return `时间线记录第 ${index + 1} 条音轨的位置、裁切或增益与冻结来源不同`;
  }
  return near(manifest.duration_seconds, spec.duration_seconds) ? null : '时间线记录的时长与冻结时间线不同';
}

/** CPU ffprobe (the existing tool runner) of exact bytes staged in an owned temp file; a caller never supplies a path. Frames are decoded and counted on request. */
async function probeBytes(bytes: Buffer, countFrames: boolean): Promise<Probe> {
  const dir = mkdtempSync(join(tmpdir(), 'acp-video-timeline-')), file = join(dir, 'media');
  try {
    writeFileSync(file, bytes, { flag: 'wx' });
    const { stdout } = await runTool('ffprobe', ['-v', 'error', ...(countFrames ? ['-count_frames'] : []), '-show_entries',
      'stream=codec_type,width,height,avg_frame_rate,start_time,duration,duration_ts,time_base,sample_rate,nb_read_frames:format=duration', '-of', 'json', file], { timeoutMs: 600_000 });
    const parsed = JSON.parse(stdout) as { streams?: Array<Record<string, unknown>>; format?: { duration?: string } };
    const format = Number(parsed.format?.duration), streams = parsed.streams ?? [];
    const video = streams.find(s => s.codec_type === 'video'), audio = streams.filter(s => s.codec_type === 'audio');
    const end = (stream: Record<string, unknown>) => {
      const duration = Number(stream.duration), start = Number(stream.start_time);
      return Number.isFinite(duration) ? (Number.isFinite(start) ? start : 0) + duration : format;
    };
    // The renderer's exact audio length: duration_ts in its time base when present.
    const exact = (stream: Record<string, unknown>) => {
      const [num, den] = String(stream.time_base ?? '').split('/').map(Number), ticks = Number(stream.duration_ts);
      return Number.isFinite(ticks) && num && den ? ticks * num / den : Number(stream.duration ?? format);
    };
    const [num, den] = String(video?.avg_frame_rate ?? '0/1').split('/').map(Number), frames = Number(video?.nb_read_frames);
    return { duration: Number.isFinite(format) ? format : 0,
      video: video ? { width: Number(video.width), height: Number(video.height), fps: den ? num! / den : 0, seconds: Math.min(end(video), Number.isFinite(format) ? format : Infinity),
        frames: countFrames && Number.isSafeInteger(frames) ? frames : null } : null,
      audio: audio.length ? { seconds: end(audio[0]!), exact: exact(audio[0]!), rate: Number(audio[0]!.sample_rate ?? 0), streams: audio.length } : null };
  } catch (error) {
    return invalid(`素材无法由CPU ffprobe读取：${error instanceof Error ? error.message.slice(0, 200) : String(error)}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

/**
 * Video work timelines over the existing creative.timeline node, FFmpeg renderer, GraphJob path, materials and lineage; no new tables.
 * Preparing freezes exact sources into one graph node and never renders; exporting submits that node as an ordinary GraphJob; reading reopens both from the records.
 */
export class VideoTimelineService {
  private readonly probes = new Map<string, Probe>();
  constructor(private readonly runtime: RuntimeService, private readonly graph: GraphService, private readonly videos: Pick<VideoWorkspaceService, 'get'>,
    private readonly jobs: GraphJobService) {}

  private workspace(projectId: string) {
    this.runtime.getProject(projectId);
    const graph = this.graph.getGraph(projectId), marker = graph.nodes.find(n => n.id === MARKER && n.params.workbench_kind === 'video-v1');
    if (!marker) throw new PlatformError('TASK_NOT_FOUND', '这不是视频工作区', '从视频工作区列表选择作品；原项目仍可使用画布。', 404);
    return { graph, marker };
  }
  private timeline(projectId: string, timelineId: string) {
    const { graph, marker } = this.workspace(projectId), node = graph.nodes.find(n => n.id === timelineId && isTimeline(n));
    if (!node) throw new PlatformError('TASK_NOT_FOUND', '时间线不存在', '从本作品的时间线列表选择；画布上的其他时间线不由本入口导出。', 404);
    const spec = VideoTimelineSpec.safeParse(node.params.workbench_timeline_spec);
    if (!spec.success) conflict('时间线的冻结记录已损坏，不能读取或导出');
    return { graph, marker, node, spec: spec.data! };
  }
  /**
   * Render params still equal the frozen spec, the stored spec still matches its digest, and nothing is wired into the node.
   * The digest covers the stored record as written, so a record written before a field was added keeps its digest.
   */
  private intact(graph: ProjectGraph, node: GraphNode, spec: VideoTimelineSpec): boolean {
    return snapshotHash(node.params.workbench_timeline_spec) === node.params.workbench_timeline_spec_sha256 && snapshotHash(renderSlice(node.params)) === snapshotHash(renderParams(spec))
      && !graph.edges.some(edge => edge.to_node === node.id);
  }
  /** Existing ownership rule: this work's or a public registered material of the declared kind, whose actual bytes match the requested SHA. */
  private identity(projectId: string, ref: Ref, kind: 'video' | 'audio' | 'subtitle', label: string): { material: MaterialDescriptor; bytes: Buffer; ownership: 'project' | 'public' } {
    const material = this.runtime.getMaterialV2(ref.material_id);
    if (material.project_id !== projectId && material.project_id !== null) conflict(`${label}不属于本作品，也不是公共登记素材`);
    const rightMime = kind === 'subtitle' ? ['application/x-subrip', 'text/srt', 'text/plain'].includes(material.mime_type) : material.mime_type.startsWith(`${kind}/`);
    if (material.type_id !== kind || !rightMime) conflict(`${label}不是登记的${kind === 'video' ? '视频' : kind === 'audio' ? '音频' : 'SRT字幕'}素材`);
    if (kind === 'subtitle' && material.size_bytes > MAX_SRT_BYTES) invalid('字幕超过256KB上限');
    if (material.sha256 !== ref.sha256) conflict(`${label}的SHA与请求不一致`);
    const actual = this.runtime.readMaterialV2Bytes(ref.material_id);
    if (actual.mime !== material.mime_type || sha(actual.bytes) !== material.sha256) conflict(`${label}的实际字节与登记SHA不一致`);
    return { material, bytes: actual.bytes, ownership: material.project_id === null ? 'public' : 'project' };
  }
  /** Every frozen source (clips, declared tracks, the locked song) still has its frozen bytes and ownership. */
  private recheck(projectId: string, spec: VideoTimelineSpec): void {
    for (const clip of spec.clips) this.identity(projectId, clip, 'video', `第 ${clip.position} 段镜头`);
    for (const track of spec.audio_tracks) this.identity(projectId, track, 'audio', `第 ${track.position} 条音轨`);
    if (spec.original_song) this.identity(projectId, spec.original_song, 'audio', '原曲');
    if (spec.subtitles) this.identity(projectId, spec.subtitles, 'subtitle', '字幕');
  }
  private subtitles(projectId: string, input: VideoTimelineSubtitlesInput, duration: number): VideoTimelineSubtitles {
    const { material, bytes, ownership } = this.identity(projectId, input, 'subtitle', '字幕');
    if (bytes.length > MAX_SRT_BYTES) invalid('字幕超过256KB上限');
    let text: string;
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
    catch { return invalid('字幕必须是有效的UTF-8 SRT'); }
    if (text.includes('\0')) invalid('字幕不能包含NUL字符');
    let validated: ReturnType<typeof parseSrt>;
    try { validated = parseSrt(text); } catch (error) { return invalid(`字幕不是有效的有序SRT：${error instanceof Error ? error.message : String(error)}`); }
    const parsed = parseTimelineSrt(text);
    if (parsed.length !== validated.length || parsed.length > 2000) invalid('字幕格式不能被当前渲染器完整读取，或超过2000条上限');
    const cues = parsed.map((cue, index) => {
      if (cue.text.length > 8000) invalid(`字幕第 ${index + 1} 条文字超过8000字符上限`);
      if (!near(cue.start, validated[index]!.start_sample / 48000) || !near(cue.end, validated[index]!.end_sample / 48000)) invalid('字幕时间不能被当前渲染器准确读取');
      const start = input.at_seconds + cue.start, end = input.at_seconds + cue.end;
      if (end > duration + 1e-6) invalid(`字幕第 ${index + 1} 条结束于 ${end} 秒，超出时间线 ${duration} 秒；请显式修改字幕`);
      return { start_seconds: start, end_seconds: end, text: cue.text };
    });
    return { ...input, mime_type: material.mime_type, ownership, cues };
  }
  private async probe(bytes: Buffer, countFrames = false): Promise<Probe> {
    const key = `${sha(bytes)}:${countFrames}`, cached = this.probes.get(key);
    if (cached) return cached;
    const probe = await probeBytes(bytes, countFrames);
    if (this.probes.size >= 64) this.probes.delete(this.probes.keys().next().value!);
    this.probes.set(key, probe);
    return probe;
  }

  /** The locked song as it actually is: one audio stream whose exact length is the declared one within the renderer's tolerance. */
  private async lockedSong(projectId: string, song: NonNullable<PrepareVideoTimelineInput['original_song']>): Promise<NonNullable<VideoTimelineSpec['original_song']>> {
    const { material, bytes, ownership } = this.identity(projectId, song, 'audio', '原曲'), audio = (await this.probe(bytes)).audio;
    if (!audio || audio.streams !== 1 || !(audio.rate > 0) || !(audio.exact > 0)) return invalid('原曲须是只有一条可解码音轨的音频');
    if (Math.abs(audio.exact - song.duration_seconds) > Math.max(0.0001, 1 / audio.rate)) invalid(`原曲实际时长 ${audio.exact} 秒与声明的 ${song.duration_seconds} 秒不一致；原曲不裁切、不补齐`);
    return { material_id: material.material_id, sha256: material.sha256, mime_type: material.mime_type, ownership, duration_seconds: song.duration_seconds,
      sample_rate: audio.rate, frames: songFrames(song.duration_seconds) };
  }

  private async resolve(projectId: string, input: PrepareVideoTimelineInput): Promise<VideoTimelineSpec> {
    const view = this.videos.get(projectId), fps = input.output.fps, frame = 1 / fps;
    const song = input.original_song ? await this.lockedSong(projectId, input.original_song) : null;
    const clips: VideoTimelineClip[] = [], tracks: VideoTimelineAudioTrack[] = [];
    let at = 0, first: NonNullable<Probe['video']> | null = null;
    for (const [index, clip] of input.clips.entries()) {
      const label = `第 ${index + 1} 段镜头`, { material, bytes, ownership } = this.identity(projectId, clip, 'video', label);
      const candidate = view.candidates.find(c => c.material_id === material.material_id);
      if (candidate && candidate.shot_id !== clip.shot_id) conflict(`${label}的素材是镜头 ${candidate.shot_id} 的候选，不能当作镜头 ${clip.shot_id}`);
      const probe = await this.probe(bytes, Boolean(song)), video = probe.video;
      if (!video || !(video.width > 0 && video.height > 0 && video.seconds > 0)) return invalid(`${label}没有可解码的视频流`);
      const facts = { position: index + 1, clip_id: `shot_${index + 1}`, shot_id: clip.shot_id, material_id: material.material_id, sha256: material.sha256, mime_type: material.mime_type,
        source: candidate ? 'candidate' as const : 'registered' as const, candidate_node_run_id: candidate?.node_run_id ?? null, ownership,
        selected_at_prepare: view.selected_shots[clip.shot_id]?.material_id === material.material_id, source_duration_seconds: video.seconds,
        source_width: video.width, source_height: video.height, original_audio: clip.original_audio, source_audio_seconds: probe.audio?.seconds ?? null };
      if (song) {
        // The contract already checked the windows are contiguous from frame 0 and as long as their song frames; here they meet the actual source and song.
        const start = clip.trim_start_frame!, end = clip.trim_end_frame!, songStart = clip.song_start_frame!, songEnd = clip.song_end_frame!, hold = clip.hold_last_frames ?? 0;
        if (Math.abs(video.fps - SONG_FPS) > 1e-6) invalid(`${label}的实际帧率是 ${video.fps}，原曲模式只接受24fps源，不转换帧率`);
        if (video.frames === null || end > video.frames) invalid(`${label}的源出帧 ${end} 超出实际 ${video.frames} 帧`);
        if (songEnd > song.frames) invalid(`${label}覆盖到原曲第 ${songEnd} 帧，原曲只有 ${song.frames} 帧`);
        if (hold && (end !== video.frames || songEnd !== song.frames || !fractionalTail(song.duration_seconds)))
          invalid(`${label}的末帧停留只用于取到源末帧、覆盖原曲不足一帧的尾部`);
        clips.push({ ...facts, trim_start_seconds: start / SONG_FPS, trim_end_seconds: end / SONG_FPS, timeline_start_seconds: songStart / SONG_FPS,
          frames: { trim_start_frame: start, trim_end_frame: end, song_start_frame: songStart, song_end_frame: songEnd, hold_last_frames: hold as 0 | 1, source_frames: video.frames!, source_fps: video.fps } });
      } else {
        const trimStart = clip.trim_start_seconds!, trimEnd = clip.trim_end_seconds!;
        if (trimEnd > video.seconds + 1e-3) invalid(`${label}的出点 ${trimEnd} 秒超出实际视频时长 ${video.seconds} 秒`);
        if (trimEnd - trimStart < frame - 1e-9) invalid(`${label}的区间短于输出的一帧`);
        // The renderer keeps a present audio stream even when muted (volume 0) and cuts the segment at the shorter stream, so that stream must reach the out point.
        if (probe.audio && probe.audio.seconds < trimEnd - frame) invalid(`${label}的原音只到 ${probe.audio.seconds} 秒，覆盖不到出点 ${trimEnd} 秒`);
        clips.push({ ...facts, trim_start_seconds: trimStart, trim_end_seconds: trimEnd, timeline_start_seconds: at, frames: null });
        at += trimEnd - trimStart;
      }
      first ??= video;
    }
    if (song && clips.at(-1)!.frames!.song_end_frame !== song.frames) invalid(`画面覆盖到原曲第 ${clips.at(-1)!.frames!.song_end_frame} 帧，原曲共 ${song.frames} 帧；须恰好覆盖完整原曲`);
    for (const [index, track] of input.audio_tracks.entries()) {
      const label = `第 ${index + 1} 条音轨`, { material, bytes, ownership } = this.identity(projectId, track, 'audio', label);
      const probe = await this.probe(bytes), audio = probe.audio;
      if (!audio || !(audio.seconds > 0)) return invalid(`${label}没有可解码的音频流`);
      if (track.trim_end_seconds > audio.seconds + 1e-3) invalid(`${label}的出点 ${track.trim_end_seconds} 秒超出实际音频时长 ${audio.seconds} 秒`);
      // The renderer trims the mix to the picture; a track running past the end would lose its tail without being declared.
      if (track.at_seconds + track.trim_end_seconds - track.trim_start_seconds > at + 1e-3) invalid(`${label}在时间线 ${track.at_seconds + track.trim_end_seconds - track.trim_start_seconds} 秒结束，超出画面总长 ${at} 秒；请显式裁切`);
      tracks.push({ position: index + 1, clip_id: `audio_${index + 1}`, material_id: material.material_id, sha256: material.sha256, mime_type: material.mime_type, ownership,
        trim_start_seconds: track.trim_start_seconds, trim_end_seconds: track.trim_end_seconds, at_seconds: track.at_seconds, gain: track.gain, source_duration_seconds: audio.seconds });
    }
    const width = input.output.width ?? first!.width, height = input.output.height ?? first!.height;
    if (![width, height].every(v => Number.isInteger(v) && v >= 64 && v <= 4096 && v % 2 === 0)) invalid(`首段实际尺寸 ${width}x${height} 不能直接作为输出（须为64–4096的偶数）；请声明 output.width/height`);
    const duration = song ? song.duration_seconds : at;
    return VideoTimelineSpec.parse({ width, height, fps, duration_seconds: duration, audio_mode: song ? 'original_song' : 'mix', clips, audio_tracks: tracks, original_song: song,
      ...(input.subtitles ? { subtitles: this.subtitles(projectId, input.subtitles, duration) } : {}) });
  }

  /** Freezes the cut into one creative.timeline node of this work. Never renders, never submits a job. */
  async prepare(projectId: string, raw: unknown): Promise<VideoTimelineView> {
    const input = PrepareVideoTimelineInput.parse(raw), digest = snapshotHash(input), nodeId = 'timeline_' + snapshotHash(input.idempotency_key).slice(0, 24);
    const replay = this.workspace(projectId).graph.nodes.find(n => n.id === nodeId);
    if (replay) {
      if (replay.params.workbench_timeline_request_sha256 !== digest) conflict('同一个时间线请求键的内容已改变');
      return this.get(projectId, nodeId);
    }
    if (this.runtime.getProject(projectId).status !== 'active') conflict('项目不是活动状态');
    const spec = await this.resolve(projectId, input), render = renderParams(spec);
    this.runtime.getStore().transaction(() => {
      const { graph } = this.workspace(projectId), duplicate = graph.nodes.find(n => n.id === nodeId);
      if (duplicate) { if (duplicate.params.workbench_timeline_request_sha256 !== digest) conflict('时间线请求并发冲突'); return; }
      if (this.runtime.getProject(projectId).status !== 'active') conflict('项目不是活动状态');
      // Probing awaited; the bytes and ownership must still be the ones measured.
      this.recheck(projectId, spec);
      const node: GraphNode = { id: nodeId, kind: 'assembly', title: `视频时间线 · ${input.title}`,
        params: { type_id: 'creative.timeline', ...render, workbench_video_timeline: true, workbench_timeline_key: input.idempotency_key, workbench_timeline_title: input.title,
          workbench_timeline_request_sha256: digest, workbench_timeline_spec: spec, workbench_timeline_spec_sha256: snapshotHash(spec) },
        ports: [{ name: 'video', kind: 'material.video', direction: 'in', required: false }, { name: 'audio', kind: 'material.audio', direction: 'in', required: false },
          { name: 'subtitle', kind: 'material.subtitle', direction: 'in', required: false }, { name: 'timeline', kind: 'material.timeline', direction: 'out', required: false },
          { name: 'video', kind: 'material.video', direction: 'out', required: false }] } as GraphNode;
      this.graph.applyGraphPatch(projectId, { base_revision: graph.revision, ops: [{ op: 'add_node', node }],
        note: `准备视频时间线（${spec.clips.length} 段，${spec.audio_mode === 'original_song' ? '原曲锁源' : '混音'}，${input.title}）；尚未渲染` });
    });
    return this.get(projectId, nodeId);
  }

  private jobsOf(projectId: string, nodeId: string): GraphJobView[] {
    return (this.runtime.getStore().db.prepare('SELECT job_id FROM graph_jobs WHERE project_id=? AND node_id=? ORDER BY created_at DESC, rowid DESC').all(projectId, nodeId) as Array<{ job_id: string }>)
      .map(row => this.jobs.get(row.job_id));
  }
  private stored(projectId: string, materialId: unknown, mime: (value: string) => boolean, label: string) {
    if (typeof materialId !== 'string') return unverified(`运行没有${label}产物`);
    const material = this.runtime.getMaterialV2(materialId), actual = this.runtime.readMaterialV2Bytes(materialId);
    if (material.project_id !== projectId || !mime(material.mime_type)) unverified(`${label}不属于本作品或类型不对`);
    if (actual.mime !== material.mime_type || sha(actual.bytes) !== material.sha256) unverified(`${label}的实际字节与登记SHA不一致`);
    return { material, bytes: actual.bytes };
  }
  /**
   * Proves a succeeded job rendered this frozen timeline: its run, frozen node, actual inputs, lineage, exact bytes, the renderer's own manifest and the measured file.
   * Measured: size and frame rate equal the spec; in mix mode the picture is the timeline's length within one frame per clip plus an encoder tail and the one audio
   * stream covers it; in original-song mode the frame count is the song's and the one audio stream is the song's exact length (the renderer's own acceptance).
   */
  private async verify(projectId: string, node: GraphNode, spec: VideoTimelineSpec, job: GraphJobView): Promise<VideoTimelineOutput> {
    const store = this.runtime.getStore(), runId = job.run_ids.at(-1);
    const run = runId ? store.db.prepare('SELECT * FROM graph_node_runs WHERE node_run_id=?').get(runId) as RunRow | undefined : undefined;
    if (!run || run.project_id !== projectId || run.node_id !== node.id || run.status !== 'succeeded') return unverified('任务没有本时间线的成功节点运行');
    const frozenRow = store.getGraphRevision(projectId, run.graph_revision);
    const frozen = frozenRow ? (JSON.parse(frozenRow.graph_json).nodes as GraphNode[]).find(n => n.id === node.id) : undefined;
    if (!frozen || snapshotHash(frozen.params.workbench_timeline_spec) !== snapshotHash(node.params.workbench_timeline_spec) || snapshotHash(renderSlice(frozen.params)) !== snapshotHash(renderParams(spec)))
      unverified('运行时的节点参数与准备时冻结的时间线不同');
    const inputs = JSON.parse(run.inputs_json) as Record<string, string>, outputs = JSON.parse(run.outputs_json) as Record<string, unknown>;
    if (snapshotHash(inputs) !== snapshotHash(expectedInputs(spec))) unverified('运行的实际输入与冻结来源不一致');
    // The executor reads sources by ID; their stored bytes must still be the ones frozen.
    this.recheck(projectId, spec);
    if (outputs.video !== job.outputs.video || outputs.timeline !== job.outputs.timeline) unverified('任务产物与运行记录不一致');
    const video = this.stored(projectId, outputs.video, mime => mime.startsWith('video/'), '导出视频'), manifestFile = this.stored(projectId, outputs.timeline, mime => mime === MANIFEST_MIME, '时间线记录');
    const lineage = store.getLineage(video.material.material_id);
    if (!lineage || lineage.produced_by !== runId || snapshotHash(JSON.parse(lineage.input_bindings)) !== snapshotHash(inputs)) unverified('导出视频的血缘与运行不一致');
    let manifest: Manifest;
    try { manifest = JSON.parse(manifestFile.bytes.toString('utf8')); } catch { return unverified('时间线记录不是有效JSON'); }
    if (manifest.schema_version !== 1 || manifest.run_id !== runId || manifest.node_id !== node.id || manifest.video_sha256 !== video.material.sha256) unverified('时间线记录不属于这次运行或这份导出视频');
    const problem = manifestProblem(manifest, spec);
    if (problem) unverified(problem);
    const song = spec.original_song, probe = await this.probe(video.bytes, Boolean(song)), picture = probe.video, sound = probe.audio;
    if (!picture) return unverified('导出文件没有可解码的视频流');
    if (picture.width !== spec.width || picture.height !== spec.height) unverified(`导出尺寸 ${picture.width}x${picture.height} 与冻结规格不同`);
    if (Math.abs(picture.fps - spec.fps) > 0.01) unverified(`导出帧率 ${picture.fps} 与冻结规格 ${spec.fps} 不同`);
    if (!sound || sound.streams !== 1) return unverified(`导出文件有 ${sound?.streams ?? 0} 条音轨，须恰好一条`);
    if (song) {
      if (picture.frames !== song.frames) unverified(`导出 ${picture.frames} 帧，原曲须 ${song.frames} 帧`);
      if (Math.abs(sound.exact - song.duration_seconds) > Math.max(0.001, 1 / song.sample_rate)) unverified(`导出音轨 ${sound.exact} 秒与原曲 ${song.duration_seconds} 秒不同`);
    } else {
      if (Math.abs(picture.seconds - spec.duration_seconds) > spec.clips.length / spec.fps + 0.05) unverified(`导出画面 ${picture.seconds} 秒与时间线 ${spec.duration_seconds} 秒相差超过帧和编码尾差`);
      if (Math.abs(sound.seconds - picture.seconds) > 1 / spec.fps + 0.05) unverified(`导出音轨 ${sound.seconds} 秒没有对齐覆盖画面 ${picture.seconds} 秒`);
    }
    const ids = (list: unknown) => Array.isArray(list) ? list.map(entry => String(entry?.material_id)) : [];
    return { node_run_id: runId!, graph_revision: run.graph_revision, inputs,
      video: { material_id: video.material.material_id, sha256: video.material.sha256, mime_type: video.material.mime_type, size_bytes: video.bytes.length,
        duration_seconds: probe.duration, width: picture.width, height: picture.height, fps: picture.fps, frames: picture.frames, audio_streams: sound.streams, audio_seconds: sound.seconds },
      timeline: { material_id: manifestFile.material.material_id, sha256: manifestFile.material.sha256, schema_version: 1, duration_seconds: Number(manifest.duration_seconds),
        video_clip_material_ids: ids(manifest.video_clips), audio_clip_material_ids: ids(manifest.audio_clips) } };
  }
  private async exportOf(projectId: string, node: GraphNode, spec: VideoTimelineSpec, job: GraphJobView): Promise<VideoTimelineExport> {
    const base = { job, output: null };
    if (job.status === 'queued') return { ...base, state: 'queued', detail: '排队等待本地FFmpeg渲染' };
    if (job.status === 'running') return { ...base, state: 'running', detail: '本地FFmpeg渲染中' };
    if (job.status === 'reconciling') return { ...base, state: 'unknown', detail: '原任务结果未知、正在对账；只能对账原Job，不能用新键重做' };
    if (job.status === 'failed') return { ...base, state: 'failed', detail: job.error?.message ?? '导出失败' };
    if (job.status === 'canceled') return { ...base, state: 'canceled', detail: job.error?.message ?? '导出已取消' };
    try {
      return { job, state: 'verified', detail: '技术核验通过：运行、冻结节点、输入、血缘、实际字节、时间线记录参数和实测帧率/时长/音轨一致', output: await this.verify(projectId, node, spec, job) };
    } catch (error) {
      if (error instanceof Unverified || error instanceof PlatformError) return { ...base, state: 'unverifiable', detail: error.message };
      throw error;
    }
  }

  /** Reopens a prepared timeline with every export job of it; succeeded exports are verified against the stored bytes on each read. */
  async get(projectId: string, timelineId: string): Promise<VideoTimelineView> {
    const { graph, marker, node, spec } = this.timeline(projectId, timelineId);
    const selected = (marker.params.selected_shots ?? {}) as Record<string, Ref | undefined>, drift = new Map<string, VideoTimelineView['selection_drift'][number]>();
    for (const clip of spec.clips) {
      const now = selected[clip.shot_id]?.material_id ?? null;
      if (now !== clip.material_id) drift.set(`${clip.shot_id}\n${clip.material_id}`, { shot_id: clip.shot_id, prepared_material_id: clip.material_id, selected_material_id: now });
    }
    const exports = await Promise.all(this.jobsOf(projectId, timelineId).map(job => this.exportOf(projectId, node, spec, job)));
    return VideoTimelineView.parse({ project_id: projectId, timeline_id: timelineId, title: String(node.params.workbench_timeline_title), idempotency_key: String(node.params.workbench_timeline_key),
      request_sha256: node.params.workbench_timeline_request_sha256, graph_revision: graph.revision, spec, spec_intact: this.intact(graph, node, spec), selection_drift: [...drift.values()],
      export_state: exports[0]?.state ?? 'not_submitted', exports, technical_only: true, notice: VIDEO_TIMELINE_NOTICE });
  }
  /** Timelines prepared in this work, newest job state only; open one for verified facts. A node whose frozen record is unreadable is left out. */
  list(projectId: string): VideoTimelineList {
    const { graph } = this.workspace(projectId);
    const timelines = graph.nodes.filter(isTimeline).flatMap(node => {
      const spec = VideoTimelineSpec.safeParse(node.params.workbench_timeline_spec);
      if (!spec.success) return [];
      const latest = this.jobsOf(projectId, node.id)[0];
      return [{ timeline_id: node.id, title: String(node.params.workbench_timeline_title), clip_count: spec.data.clips.length, duration_seconds: spec.data.duration_seconds,
        job_state: latest?.status ?? 'not_submitted', latest_job_id: latest?.job_id ?? null }];
    });
    return VideoTimelineList.parse({ project_id: projectId, timelines });
  }

  /**
   * Submits the frozen node to the existing GraphJob path. A replayed key returns its job unchanged. A new key needs an active work, an intact node and the same source bytes,
   * and is refused while an earlier export is queued, running or unknown (reconcile that job) or after one succeeded (prepare a new timeline to change the cut).
   */
  async export(projectId: string, timelineId: string, raw: unknown): Promise<VideoTimelineView> {
    const input = ExportVideoTimelineInput.parse(raw), { graph, node, spec } = this.timeline(projectId, timelineId);
    const prior = this.runtime.getStore().db.prepare('SELECT node_id FROM graph_jobs WHERE project_id=? AND idempotency_key=?').get(projectId, input.idempotency_key) as { node_id: string } | undefined;
    if (prior) {
      if (prior.node_id !== timelineId) conflict('这个导出键已用于本作品的其他节点');
      return this.get(projectId, timelineId);
    }
    if (this.runtime.getProject(projectId).status !== 'active') conflict('项目不是活动状态');
    if (!this.intact(graph, node, spec)) conflict('时间线节点已在本入口之外被改动或接入连线，与准备时冻结的内容不同；请重新准备');
    this.recheck(projectId, spec);
    const jobs = this.jobsOf(projectId, timelineId), open = jobs.find(job => ['queued', 'running', 'reconciling'].includes(job.status)), done = jobs.find(job => job.status === 'succeeded');
    if (open) conflict(`导出任务 ${open.job_id} 尚未结束或结果未知；只能查询或对账原Job，不能用新键重做`);
    if (done) conflict(`该时间线已有成功导出 ${done.job_id}；要改剪辑请准备新的时间线`);
    // No await between the checks above and submit's own synchronous insert, so a concurrent export cannot pass the same checks.
    await this.jobs.submit(projectId, timelineId, input.idempotency_key);
    return this.get(projectId, timelineId);
  }
}
