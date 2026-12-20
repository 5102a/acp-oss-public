import type { ExecutionActivity } from '@acp/contract/tasks';
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { createReadStream, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { PlatformError, TimelineOriginalSong, TimelineTracks, type GraphNode, type TimelineClip } from "@acp/contract";
import { decodeCanonicalAudio, inspectPCM } from "./production-media.ts";

import { compositionIssue, parseTimelineSrt, overlayPixels, videoPlacements, type VideoSpan } from '@acp/contract/timeline-composition';

const runFile = promisify(execFile);
type MediaInput = { material_id: string; mime_type: string; bytes: Buffer };
type Clip = TimelineClip;
type Track = { id: string; kind: "video" | "audio" | "subtitle"; muted?: boolean; hidden?: boolean; clips: Clip[] };
type MediaProbe = { duration: number; width: number; height: number; hasVideo: boolean; hasAudio: boolean; frames: number; fps: number; audioDuration: number; audioStreams: number; sampleRate: number };
type TimelineOutput = { bytes: Buffer; mime: string; metadata: Record<string, unknown> };

async function pcmRangeHash(path: string, offset: number, bytes: number): Promise<string> {
  const hash = createHash('sha256'); let read = 0;
  for await (const chunk of createReadStream(path, { start: offset, end: offset + bytes - 1 })) { hash.update(chunk); read += chunk.length; }
  if (read !== bytes) throw new PlatformError('GRAPH_CONFLICT', '原音PCM窗口字节不足', '核对完整父音频与绝对样本区间。', 409);
  return hash.digest('hex');
}

async function ffmpeg(args: string[]): Promise<void> {
  try {
    await runFile("ffmpeg", ["-hide_banner", "-loglevel", "error", "-nostdin", "-y", ...args], { timeout: 300_000, maxBuffer: 8 * 1024 * 1024, windowsHide: true });
  } catch (error) {
    const stderr = String((error as { stderr?: string | Buffer }).stderr ?? "").trim();
    throw new PlatformError("TASK_NOT_RUNNABLE", `时间线渲染失败：${stderr.split(/\r?\n/).slice(-2).join("；").slice(0, 340) || String(error)}`, "检查片段时间、媒体编码和字幕内容。", 422);
  }
}

async function probe(path: string, countFrames = false): Promise<MediaProbe> {
  try {
    const { stdout } = await runFile("ffprobe", ["-v", "error", ...(countFrames ? ["-count_frames"] : []), "-show_entries", "stream=codec_type,width,height,nb_read_frames,avg_frame_rate,duration,duration_ts,time_base,sample_rate:format=duration", "-of", "json", path], { timeout: 60_000, windowsHide: true });
    const parsed = JSON.parse(stdout) as { streams?: Array<{ codec_type?: string; width?: number; height?: number; nb_read_frames?: string; avg_frame_rate?: string; duration?: string; duration_ts?: number; time_base?: string; sample_rate?: string }>; format?: { duration?: string } };
    const visual = parsed.streams?.find((stream) => stream.codec_type === "video");
    const audio = parsed.streams?.filter((stream) => stream.codec_type === "audio") ?? [];
    const rate = visual?.avg_frame_rate?.split("/").map(Number) ?? [];
    const audioTimeBase = audio[0]?.time_base?.split("/").map(Number) ?? [];
    const exactAudioDuration = audio[0]?.duration_ts !== undefined && audioTimeBase[1] ? audio[0].duration_ts * audioTimeBase[0]! / audioTimeBase[1] : Number(audio[0]?.duration ?? parsed.format?.duration ?? 0);
    return {
      duration: visual ? Number(parsed.format?.duration ?? 0) : exactAudioDuration,
      width: visual?.width ?? 0,
      height: visual?.height ?? 0,
      hasVideo: Boolean(visual),
      hasAudio: Boolean(parsed.streams?.some((stream) => stream.codec_type === "audio")),
      frames: Number(visual?.nb_read_frames ?? 0), fps: rate[1] ? rate[0]! / rate[1] : 0,
      audioDuration: exactAudioDuration, audioStreams: audio.length,
      sampleRate: Number(audio[0]?.sample_rate ?? 0),
    };
  } catch (error) {
    const failure = error as { code?: number | string; signal?: string; killed?: boolean; stderr?: string | Buffer };
    const detail = String(failure.stderr ?? '').trim() || String(error);
    throw new PlatformError("VALIDATION_FAILED", `时间线素材探测失败 [exit=${failure.code ?? 'unknown'}, signal=${failure.signal ?? 'none'}, killed=${failure.killed === true}]：${detail.slice(-500)}`,
      "核对原任务的进程退出状态与媒体编码；失败不代表媒体已通过。", 422);
  }
}

function finite(value: unknown, fallback: number, min = 0): number {
  const result = value === undefined || value === null || value === "" ? fallback : Number(value);
  if (!Number.isFinite(result) || result < min) throw new PlatformError("VALIDATION_FAILED", `时间线数值必须不小于 ${min}`, "修正片段入点、出点或时间位置。", 422);
  return result;
}

function tracksFrom(node: GraphNode): Track[] {
  const raw = node.params.tracks;
  if (!Array.isArray(raw)) throw new PlatformError("VALIDATION_FAILED", "时间线缺少轨道列表", "添加视频、音频或字幕轨道。", 422);
  const parsed = TimelineTracks.safeParse(raw);
  if (!parsed.success) throw new PlatformError('VALIDATION_FAILED', parsed.error.issues[0]!.message, '修正时间线片段配置。', 422);
  const tracks = parsed.data;
  if (!tracks.some(track => track.kind === 'video' && track.clips.some(clip => !clip.overlay))) throw new PlatformError('PAUSE_MISSING_MATERIAL', '时间线至少需要一段主画面视频', '添加主画面；画中画不能单独成片。', 422);
  return tracks;
}

function extension(mime: string): string {
  if (mime.includes("mp4")) return ".mp4";
  if (mime.includes("wav")) return ".wav";
  if (mime.includes("flac")) return ".flac";
  if (mime.includes("mpeg")) return ".mp3";
  if (mime.includes("srt")) return ".srt";
  if (mime.startsWith("text/")) return ".txt";
  return ".bin";
}

function srtTime(seconds: number): string {
  const ms = Math.max(0, Math.round(seconds * 1000));
  const h = Math.floor(ms / 3_600_000);
  const m = Math.floor(ms / 60_000) % 60;
  const s = Math.floor(ms / 1000) % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")},${String(ms % 1000).padStart(3, "0")}`;
}

export { parseTimelineSrt } from "@acp/contract/timeline-composition";

export function timelineClipMaterialIds(node: GraphNode): Array<{ key: string; materialId: string }> {
  const result: Array<{ key: string; materialId: string }> = [];
  for (const track of tracksFrom(node)) for (const clip of track.clips) {
    if (clip.material_id) result.push({ key: `clip_${clip.id}`, materialId: String(clip.material_id) });
  }
  return result;
}

export async function renderTimeline(node: GraphNode, inputs: Record<string, MediaInput>, runId: string, progress?: (activity: Omit<ExecutionActivity,"at">) => void): Promise<Record<"video" | "timeline", TimelineOutput>> {
  const tracks = tracksFrom(node);
  const videoClips = tracks.filter((track) => track.kind === "video").flatMap((track) => track.clips.map((clip) => ({ track, clip })));
  const audioClips = tracks.filter((track) => track.kind === "audio").flatMap((track) => track.clips.map((clip) => ({ track, clip })));
  const originalSongMode = node.params.audio_mode === "original_song";
  for (const track of tracks) for (const clip of track.clips) {
    if (originalSongMode && (clip.overlay || clip.transition_frames)) throw new PlatformError('VALIDATION_FAILED', '原曲锁定模式不能缩短歌曲覆盖区间或叠加画中画', '另存为普通剪辑后编辑，原曲冻结记录保持不变。', 422);
    if (clip.hold_last_frames !== undefined && (clip.hold_last_frames !== 1 || track.kind !== "video" || !originalSongMode)) throw new PlatformError("VALIDATION_FAILED", "末帧停留仅支持原曲独占模式的末段视频一帧", "不能用停留补偿缺失镜头、音频或生成帧。", 422);
  }
  if (node.params.audio_mode !== undefined && !["mix", "original_song"].includes(String(node.params.audio_mode))) throw new PlatformError("VALIDATION_FAILED", "未知时间线音轨模式", "选择mix或original_song。", 422);
  const temp = mkdtempSync(join(tmpdir(), "acp-timeline-"));
  const songContract = node.params.original_song as { material_id?: string; sha256?: string; duration_seconds?: number; source_window?: { start_frame: number; end_frame: number } } | undefined;
  const subtitleClips = tracks.filter((track) => track.kind === "subtitle").flatMap((track) => track.clips.map((clip) => ({ track, clip })));
  const resolveInput = (clip: Clip, kind: "video" | "audio" | "subtitle"): MediaInput => {
    const input = clip.source_port ? inputs[clip.source_port] : inputs[`clip_${clip.id}`];
    if (!input) throw new PlatformError("PAUSE_MISSING_MATERIAL", `时间线片段 ${clip.id} 缺少素材`, "从本地、资产库、画布或连接端口选择素材。", 422);
    const mime = input.mime_type;
    if (kind === "video" ? !mime.startsWith("video/") : kind === "audio" ? !mime.startsWith("audio/") : !(mime.startsWith("text/") || mime.includes("srt") || mime.includes("subrip"))) {
      throw new PlatformError("GRAPH_INVALID", `时间线片段 ${clip.id} 需要${kind}素材，实际为 ${mime}`, "更换相同类型的素材。", 422);
    }
    return input;
  };
  const stage = (input: MediaInput, stem: string): string => {
    const path = join(temp, `${stem}${extension(input.mime_type)}`);
    writeFileSync(path, input.bytes);
    return path;
  };
  try {
    const firstIndex = videoClips.findIndex(({ clip }) => !clip.overlay);
    const firstInput = resolveInput(videoClips[firstIndex]!.clip, "video");
    const firstPath = stage(firstInput, "first");
    const firstInfo = await probe(firstPath, originalSongMode);
    if (!firstInfo.hasVideo || firstInfo.duration <= 0) throw new PlatformError("VALIDATION_FAILED", "首个视频片段无法播放", "选择真实可解码的视频。", 422);
    const width = finite(node.params.width, firstInfo.width, 64);
    const height = finite(node.params.height, firstInfo.height, 64);
    const fps = finite(node.params.fps, 24, 1);
    if (![width, height, fps].every(Number.isInteger) || width > 4096 || height > 4096 || fps > 60 || width % 2 || height % 2) {
      throw new PlatformError("VALIDATION_FAILED", "时间线宽高需为 64–4096 的偶数，帧率 1–60", "调整输出规格。", 422);
    }
    let originalSong: { input: MediaInput; path: string; duration: number; frames: number; sampleRate: number; samples: number; pcmSHA: string;
      window?: { start_frame: number; end_frame: number; start_sample: number; end_sample: number; parent_samples: number; parent_pcm_sha256: string } } | null = null;
    if (originalSongMode) {
      if (fps !== 24 || audioClips.length !== 1 || !songContract?.material_id || !/^[a-f0-9]{64}$/i.test(songContract.sha256 ?? "") || typeof songContract.duration_seconds !== "number" || !Number.isFinite(songContract.duration_seconds)) throw new PlatformError("VALIDATION_FAILED", "原曲独占模式须锁定24fps与唯一完整原曲ID、SHA、精确时长", "从制作计划绑定一份已冻结原曲。", 422);
      const { track, clip } = audioClips[0]!;
      if (track.muted || clip.muted || Number(clip.at_seconds ?? 0) !== 0 || Number(clip.trim_start_seconds ?? 0) !== 0 || clip.trim_end_seconds !== undefined || Number(clip.gain ?? 1) !== 1) throw new PlatformError("VALIDATION_FAILED", "原曲独占模式不允许静音、重启、裁切、偏移或变更增益", "完整原曲只使用一次，画面按原曲时钟裁切。", 422);
      const input = resolveInput(clip, "audio");
      if (input.material_id !== songContract.material_id || createHash("sha256").update(input.bytes).digest("hex") !== songContract.sha256) throw new PlatformError("GRAPH_CONFLICT", "原曲内容与冻结版本不一致", "重新锁定歌曲并使依赖任务失效。", 409);
      const path = stage(input, "original-song");
      const info = await probe(path);
      if (!info.hasAudio || info.audioStreams !== 1 || info.sampleRate <= 0 || info.duration <= 0 || Math.abs(info.duration - songContract.duration_seconds) > Math.max(0.0001, 1 / info.sampleRate)) throw new PlatformError("VALIDATION_FAILED", "原曲真实时长或音轨与冻结契约不一致", "读取真实完整音频重新锁定。", 422);
      const masterPath = join(temp, "canonical-master.wav");
      const pcm = await decodeCanonicalAudio(path, masterPath);
      const pcmDuration = pcm.samples / pcm.rate;
      if (Math.abs(pcmDuration - songContract.duration_seconds) > Math.max(1 / pcm.rate, 1 / info.sampleRate) + 1e-9) throw new PlatformError("VALIDATION_FAILED", "冻结原曲时长与实际解码样本数不一致", "按完整PCM样本数重新锁定，不能删尾或补静音。", 422);
      originalSong = { input, path: masterPath, duration: pcmDuration, frames: Math.ceil(pcmDuration * fps - 1e-8), sampleRate: pcm.rate, samples: pcm.samples, pcmSHA: pcm.pcm_sha256 };
      if (songContract.source_window !== undefined) {
        const window = TimelineOriginalSong.shape.source_window.unwrap().parse(songContract.source_window);
        const start = window.start_frame * 2000, end = Math.min(window.end_frame * 2000, pcm.samples);
        if (window.end_frame > originalSong.frames || start >= pcm.samples || end <= start) throw new PlatformError('VALIDATION_FAILED', '原音窗口超出完整父音频样本区间', '使用父原音24fps绝对帧范围，不补静音或截去未声明音频。', 422);
        const windowPath = join(temp, 'canonical-window.wav');
        await ffmpeg(['-i', masterPath, '-map', '0:a:0', '-af', `atrim=start_sample=${start}:end_sample=${end},asetpts=PTS-STARTPTS`, '-c:a', 'pcm_s16le', windowPath]);
        const selected = inspectPCM(windowPath), expected = await pcmRangeHash(masterPath, pcm.offset + start * pcm.block, (end - start) * pcm.block);
        const actual = await pcmRangeHash(windowPath, selected.offset, selected.bytes);
        if (selected.samples !== end - start || expected !== actual) throw new PlatformError('GRAPH_CONFLICT', '样片原音与完整父音频指定PCM区间不一致', '保留完整原音与窗口，不能替换、重复或拉伸。', 409);
        originalSong = { ...originalSong, path: windowPath, duration: selected.samples / selected.rate, frames: window.end_frame - window.start_frame,
          samples: selected.samples, pcmSHA: actual, window: { ...window, start_sample: start, end_sample: end, parent_samples: pcm.samples, parent_pcm_sha256: pcm.pcm_sha256 } };
      }
    }
    const videoManifest: Array<Record<string, unknown>> = [];
    const normalized: string[] = [];
    const spans: VideoSpan[] = [];
    let duration = 0;
    for (const [index, { track, clip }] of videoClips.entries()) {
      progress?.({stage:'encoding',step_key:'clips',completed:index,total:videoClips.length,unit:'items'});
      const input = resolveInput(clip, "video");
      const path = index === firstIndex ? firstPath : stage(input, `video-${index}`);
      const info = index === firstIndex ? firstInfo : await probe(path, originalSongMode);
      if (!info.hasVideo || info.duration <= 0) throw new PlatformError("VALIDATION_FAILED", `视频片段 ${clip.id} 无法播放`, "更换真实视频素材。", 422);
      let sourceStart = finite(clip.trim_start_seconds, 0);
      let sourceEnd = finite(clip.trim_end_seconds, info.duration);
      let frameTrim: string | null = null;
      const hold = clip.hold_last_frames ?? 0;
      if (originalSong) {
        const start = clip.trim_start_frame, end = clip.trim_end_frame, songStart = clip.song_start_frame, songEnd = clip.song_end_frame;
        if (![start, end, songStart, songEnd].every((x) => typeof x === "number" && Number.isSafeInteger(x) && x >= 0) || end! <= start! || songEnd! <= songStart! || end! - start! + hold !== songEnd! - songStart! || songStart !== Math.round(duration * fps) || songEnd! > originalSong.frames || info.frames < end! || Math.abs(info.fps - fps) > 1e-6) throw new PlatformError("VALIDATION_FAILED", `演唱片段${clip.id}的源帧与原曲区间不连续或不足`, "使用批准交付窗口；禁止重复上下文、漏帧或借padding续接。", 422);
        if (hold && (index !== videoClips.length - 1 || end !== info.frames || songEnd !== originalSong.frames || originalSong.duration * fps <= originalSong.frames - 1 + 1e-8 || originalSong.duration * fps >= originalSong.frames - 1e-8)) throw new PlatformError("VALIDATION_FAILED", "末帧停留须显式用于完整原曲小数尾帧且源帧取到末尾", "只允许末段克隆一帧覆盖不足一帧的原音尾部，禁止延长其他镜头。", 422);
        if (clip.trim_start_seconds !== undefined && Math.abs(clip.trim_start_seconds - start! / fps) > 1e-9 || clip.trim_end_seconds !== undefined && Math.abs(clip.trim_end_seconds - end! / fps) > 1e-9 || clip.at_seconds !== undefined && Math.abs(clip.at_seconds - songStart! / fps) > 1e-9) throw new PlatformError("VALIDATION_FAILED", "演唱秒区间与批准帧区间冲突", "按同一原曲时钟设置画面边界。", 422);
        sourceStart = start! / fps; sourceEnd = end! / fps;
        frameTrim = `trim=start_frame=${start}:end_frame=${end},setpts=N/(${fps}*TB),${hold ? "tpad=stop_mode=clone:stop=1," : ""}`;
      }
      if (sourceEnd <= sourceStart || sourceEnd > info.duration + 0.05) throw new PlatformError("VALIDATION_FAILED", `视频片段 ${clip.id} 的裁剪范围超出源时长`, "修改入点与出点。", 422);
      const clipFrames = Math.ceil((sourceEnd - sourceStart + hold / fps) * fps - 1e-8);
      const length = clipFrames / fps;
      const fadeIn = clip.fade_in_frames ?? 0, fadeOut = clip.fade_out_frames ?? 0;
      if (![fadeIn, fadeOut].every(value => Number.isInteger(value) && value >= 0 && value <= 600) || fadeIn + fadeOut > clipFrames - 1)
        throw new PlatformError('VALIDATION_FAILED', '淡入淡出帧数不能超过片段长度', '缩短转场或延长片段，不能自动补帧。', 422);
      const fades = [fadeIn ? `fade=t=in:s=0:n=${fadeIn}` : '', fadeOut ? `fade=t=out:s=${clipFrames - 1 - fadeOut}:n=${fadeOut}` : ''].filter(Boolean).join(',');
      const target = clip.overlay ? overlayPixels(clip.overlay, width, height) : { width, height };
      const out = join(temp, `normalized-${index}.mov`);
      const args = originalSong ? ["-i", path] : ["-ss", String(sourceStart), "-i", path];
      if (!originalSong && !info.hasAudio) args.push("-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo");
      args.push("-t", String(length), "-map", "0:v:0");
      if (originalSong) args.push("-an");
      else args.push("-map", info.hasAudio ? "0:a:0" : "1:a:0", "-c:a", "pcm_s16le", "-ar", "48000", "-ac", "2");
      args.push("-vf", `${frameTrim ?? ""}scale=${target.width}:${target.height}:force_original_aspect_ratio=decrease,pad=${target.width}:${target.height}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=${fps}${fades ? "," + fades : ""}${track.hidden && !clip.overlay ? ",drawbox=color=black:t=fill" : ""}`, "-r", String(fps), "-c:v", "libx264", "-pix_fmt", "yuv420p");
      if (!originalSong) args.push('-af', 'apad,atrim=duration=' + length + (track.muted || clip.muted ? ',volume=0' : ''));
      if (!originalSong) args.push("-shortest");
      else args.push("-frames:v", String(clip.song_end_frame! - clip.song_start_frame!));
      args.push(out);
      await ffmpeg(args);
      progress?.({stage:'encoding',step_key:'clips',completed:index+1,total:videoClips.length,unit:'items'});
      normalized.push(out);
      videoManifest.push({ id: clip.id, material_id: input.material_id, timeline_start_seconds: duration, source_start_seconds: sourceStart, source_end_seconds: sourceEnd, ...(fadeIn ? { fade_in_frames: fadeIn } : {}), ...(fadeOut ? { fade_out_frames: fadeOut } : {}), muted: originalSong ? true : Boolean(track.muted || clip.muted), ...(originalSong ? { song_start_frame: clip.song_start_frame, song_end_frame: clip.song_end_frame, trim_start_frame: clip.trim_start_frame, trim_end_frame: clip.trim_end_frame, ...(hold ? { hold_last_frames: hold, edit_operation: "clone_final_source_frame", source_frame_count: clip.trim_end_frame! - clip.trim_start_frame!, source_sha256: createHash("sha256").update(input.bytes).digest("hex") } : {}) } : {}) });
      spans.push({ id: clip.id, frames: clipFrames, transition_frames: clip.transition_frames, at_seconds: clip.at_seconds, overlay: clip.overlay });
      if (!clip.overlay) duration += length - (clip.transition_frames ?? 0) / fps;
    }
    if (originalSong && Math.round(duration * fps) !== originalSong.frames) throw new PlatformError("VALIDATION_FAILED", originalSong.window ? "演唱画面没有恰好覆盖声明的原曲窗口帧区间" : "演唱画面没有恰好覆盖完整原曲帧区间", "补齐或修正镜头交付窗口。", 422);
    const issue = compositionIssue(spans, fps);
    if (issue) throw new PlatformError('VALIDATION_FAILED', issue, '缩短交叠或调整画中画位置和出点。', 422);
    const placements = videoPlacements(spans, fps), primary = placements.filter(span => !span.overlay), overlays = placements.filter(span => span.overlay);
    duration = Math.max(...primary.map(span => span.end)) / fps;
    for (const entry of videoManifest) {
      const span = placements.find(span => span.id === entry.id)!;
      entry.timeline_start_seconds = span.start / fps;
      entry.timeline_end_seconds = span.end / fps;
      if (span.transition_frames) entry.transition_frames = span.transition_frames;
      if (span.overlay) entry.overlay = { ...span.overlay, pixels: overlayPixels(span.overlay, width, height) };
    }
    const frameDuration = duration;
    // PCM avoids per-clip AAC priming shifting the concatenated video by one frame.
    let joined = join(temp, 'joined.mov');
    const primaryPaths = primary.map(span => normalized[spans.findIndex(source => source.id === span.id)]!);
    if (primary.some(span => span.transition_frames)) {
      const filters = primary.flatMap((_, index) => ['[' + index + ':v]settb=AVTB,setpts=PTS-STARTPTS[v' + index + ']', '[' + index + ':a]asetpts=PTS-STARTPTS[a' + index + ']']);
      let v = 'v0', a = 'a0';
      for (let index = 1; index < primary.length; index++) {
        const span = primary[index]!, nextV = 'joinedv' + index, nextA = 'joineda' + index;
        if (span.transition_frames) {
          filters.push('[' + v + '][v' + index + ']xfade=transition=fade:duration=' + span.transition_frames / fps + ':offset=' + span.start / fps + '[' + nextV + ']');
          filters.push('[' + a + '][a' + index + ']acrossfade=d=' + span.transition_frames / fps + ':c1=tri:c2=tri[' + nextA + ']');
        } else filters.push('[' + v + '][' + a + '][v' + index + '][a' + index + ']concat=n=2:v=1:a=1[' + nextV + '][' + nextA + ']');
        v = nextV; a = nextA;
      }
      await ffmpeg([...primaryPaths.flatMap(path => ['-i', path]), '-filter_complex_threads', '1', '-filter_complex', filters.join(';'), '-map', '[' + v + ']', '-map', '[' + a + ']', '-t', String(duration), '-r', String(fps), '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'pcm_s16le', joined]);
    } else {
      const concatList = join(temp, 'clips.txt');
      writeFileSync(concatList, primaryPaths.map(path => "file '" + path.replaceAll('\\', '/') + "'").join('\n'), 'utf8');
      await ffmpeg(['-f', 'concat', '-safe', '0', '-i', concatList, '-c', 'copy', joined]);
    }
    if (overlays.length) {
      const args = ['-i', joined], filters: string[] = [], sounds = ['[0:a]'];
      let visual = '0:v';
      for (const [index, span] of overlays.entries()) {
        const position = spans.findIndex(source => source.id === span.id), { clip, track } = videoClips[position]!, rect = overlayPixels(span.overlay!, width, height);
        args.push('-i', normalized[position]!);
        const input = index + 1, pip = 'pip' + index, out = 'over' + index;
        filters.push('[' + input + ':v]scale=' + rect.width + ':' + rect.height + ':force_original_aspect_ratio=decrease,pad=' + rect.width + ':' + rect.height + ':(ow-iw)/2:(oh-ih)/2,setsar=1,setpts=PTS-STARTPTS+' + span.start / fps + '/TB[' + pip + ']');
        filters.push('[' + visual + '][' + pip + ']overlay=x=' + rect.x + ':y=' + rect.y + ':eof_action=pass:repeatlast=0:enable=' + (track.hidden ? '0*' : '') + 'gte(n\\,' + span.start + ')*lt(n\\,' + span.end + ')[' + out + ']');
        const sound = 'pipa' + index, delay = Math.round(span.start / fps * 48000);
        filters.push('[' + input + ':a]volume=' + (track.muted || clip.muted ? 0 : clip.gain ?? 1) + ',adelay=' + delay + 'S:all=1[' + sound + ']');
        sounds.push('[' + sound + ']'); visual = out;
      }
      filters.push(sounds.join('') + 'amix=inputs=' + sounds.length + ':duration=first:dropout_transition=0[pipmix]');
      const composed = join(temp, 'composed.mov');
      await ffmpeg([...args, '-filter_complex_threads', '1', '-filter_complex', filters.join(';'), '-map', '[' + visual + ']', '-map', '[pipmix]', '-t', String(duration), '-r', String(fps), '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'pcm_s16le', composed]);
      joined = composed;
    }
    const actual = await probe(joined, originalSongMode);
    if (!actual.hasVideo || Math.abs(actual.duration - duration) > 0.3) throw new PlatformError("GRAPH_INVALID", "拼接视频时长与片段不一致", "检查各段编码和时间范围。", 502);
    const audioManifest: Array<Record<string, unknown>> = [];
    let mixed = joined;
    const activeAudio = audioClips.filter(({ track, clip }) => !track.muted && !clip.muted);
    if (originalSong) {
      if (actual.frames !== originalSong.frames) throw new PlatformError("GRAPH_INVALID", "演唱拼接帧数与冻结原曲覆盖区间不一致", "检查源帧裁切和拼接。", 502);
      mixed = join(temp, "original-song.mp4");
      // Map the one song directly. No base/amix/normalization, no per-shot restart.
      await ffmpeg(["-i", joined, "-i", originalSong.path, "-map", "0:v:0", "-map", "1:a:0", "-c:v", "copy", "-c:a", "aac", "-b:a", "192k", "-t", String(originalSong.duration), "-movflags", "+faststart", mixed]);
      audioManifest.push({ material_id: originalSong.input.material_id, sha256: songContract!.sha256, at_seconds: 0, source_start_seconds: (originalSong.window?.start_sample ?? 0) / originalSong.sampleRate,
        source_end_seconds: originalSong.window ? originalSong.window.end_sample / originalSong.sampleRate : originalSong.duration, gain: 1, mode: "original_song" });
      duration = originalSong.duration;
    } else if (activeAudio.length) {
      const args = ["-i", joined];
      const filters = ["[0:a]aformat=channel_layouts=stereo[base]"];
      const names = ["[base]"];
      for (const [index, { clip }] of activeAudio.entries()) {
        const input = resolveInput(clip, "audio");
        const path = stage(input, `audio-${index}`);
        const info = await probe(path);
        if (!info.hasAudio || info.duration <= 0) throw new PlatformError("VALIDATION_FAILED", `音频片段 ${clip.id} 无法播放`, "更换真实音频素材。", 422);
        const sourceStart = finite(clip.trim_start_seconds, 0);
        const sourceEnd = finite(clip.trim_end_seconds, info.duration);
        const at = finite(clip.at_seconds, 0);
        const gain = finite(clip.gain, 1);
        if (sourceEnd <= sourceStart || sourceEnd > info.duration + 0.05 || at >= duration) throw new PlatformError("VALIDATION_FAILED", `音频片段 ${clip.id} 的位置或裁剪范围无效`, "调整音频入点、出点或放置时间。", 422);
        args.push("-i", path);
        const label = `a${index}`;
        const delay = Math.round(at * 1000);
        filters.push(`[${index + 1}:a]atrim=start=${sourceStart}:end=${sourceEnd},asetpts=PTS-STARTPTS,aresample=48000,aformat=channel_layouts=stereo,volume=${gain},adelay=${delay}|${delay}[${label}]`);
        names.push(`[${label}]`);
        audioManifest.push({ id: clip.id, material_id: input.material_id, at_seconds: at, source_start_seconds: sourceStart, source_end_seconds: sourceEnd, gain });
      }
      filters.push(`${names.join("")}amix=inputs=${names.length}:duration=longest:dropout_transition=0,atrim=duration=${duration},asetpts=PTS-STARTPTS[mix]`);
      mixed = join(temp, "mixed.mp4");
      await ffmpeg([...args, "-filter_complex", filters.join(";"), "-map", "0:v:0", "-map", "[mix]", "-c:v", "copy", "-c:a", "aac", "-ar", "48000", "-ac", "2", "-t", String(duration), "-movflags", "+faststart", mixed]);
    }
    if (mixed === joined) {
      mixed = join(temp, 'base.mp4');
      await ffmpeg(['-i', joined, '-map', '0:v:0', '-map', '0:a:0', '-c:v', 'copy', '-c:a', 'aac', '-ar', '48000', '-ac', '2', '-t', String(duration), '-movflags', '+faststart', mixed]);
    }
    const cues: Array<{ start: number; end: number; text: string; material_id?: string }> = [];
    for (const { track, clip } of subtitleClips) {
      if (track.hidden || track.muted || clip.muted) continue;
      const at = finite(clip.at_seconds, 0);
      const subtitleInput = clip.material_id || clip.source_port ? resolveInput(clip, "subtitle") : undefined;
      const text = subtitleInput ? subtitleInput.bytes.toString("utf8") : String(clip.text ?? "").trim();
      const materialId = subtitleInput?.material_id;
      const parsed = parseTimelineSrt(text);
      if (subtitleInput && /subrip|srt/.test(subtitleInput.mime_type) && parsed.length === 0) {
        throw new PlatformError("VALIDATION_FAILED", `字幕片段 ${clip.id} 不是有效的 SRT`, "检查字幕时间码和文本。", 422);
      }
      const generated = parsed.length ? parsed.map((cue) => ({ start: at + cue.start, end: at + cue.end, text: cue.text, material_id: materialId })) : [{ start: at, end: at + finite(clip.duration_seconds, 2, 0.1), text, material_id: materialId }];
      for (const cue of generated) {
        if (!cue.text || cue.start >= duration || cue.end <= cue.start) throw new PlatformError("VALIDATION_FAILED", `字幕片段 ${clip.id} 的内容或时间无效`, "填写字幕内容并调整显示时间。", 422);
        cues.push({ ...cue, end: Math.min(cue.end, duration) });
      }
    }
    cues.sort((a, b) => a.start - b.start);
    let rendered = mixed;
    if (cues.length) {
      const subtitlePath = join(temp, "timeline.srt");
      writeFileSync(subtitlePath, cues.map((cue, index) => `${index + 1}\n${srtTime(cue.start)} --> ${srtTime(cue.end)}\n${cue.text}\n`).join("\n"), "utf8");
      const escaped = subtitlePath.replace(/\\/g, "/").replace(":", "\\:");
      rendered = join(temp, "rendered.mp4");
      await ffmpeg(["-i", mixed, "-vf", `subtitles='${escaped}':force_style='FontName=Arial,FontSize=16,PrimaryColour=&H00FFFFFF,OutlineColour=&H00000000,BorderStyle=1,Outline=1,Shadow=0,Alignment=2,MarginV=14'`, "-map", "0:v:0", "-map", "0:a:0", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "copy", "-movflags", "+faststart", rendered]);
    }
    progress?.({stage:'validating'});
    const resultInfo = await probe(rendered, true);
    if (!originalSong && resultInfo.frames !== Math.round(frameDuration * fps)) throw new PlatformError("GRAPH_INVALID", "合成成片帧数与剪辑时间轴不一致", "检查交叠和画中画的真实输出帧。", 502);
    if (!resultInfo.hasVideo || !resultInfo.hasAudio || Math.abs(resultInfo.duration - duration) > 0.35 || resultInfo.width !== width || resultInfo.height !== height) {
      throw new PlatformError("GRAPH_INVALID", "时间线成片规格或音画时长不匹配", "检查视频、音频和输出规格。", 502);
    }
    if (originalSong && (resultInfo.frames !== originalSong.frames || resultInfo.audioStreams !== 1 || Math.abs(resultInfo.audioDuration - originalSong.duration) > Math.max(0.001, 1 / originalSong.sampleRate))) throw new PlatformError("GRAPH_INVALID", "演唱成片帧数、唯一音轨或精确原音时长未通过技术验收", "检查最终文件，不以FFmpeg退出成功代替验收。", 502);
    const videoBytes = readFileSync(rendered);
    const canonicalAudio = originalSong ? { sample_rate: originalSong.sampleRate, channels: 2, samples: originalSong.samples, pcm_sha256: originalSong.pcmSHA, duration_seconds: originalSong.duration, decoded_once: true, final_audio_encoding: "aac", final_audio_sample_identity: "lossy_encoding_not_byte_exact", ...(originalSong.window ? { source_window: originalSong.window } : {}) } : null;
    const manifest = { schema_version: 1, run_id: runId, node_id: node.id, duration_seconds: duration, frame_duration_seconds: frameDuration, audio_mode: originalSongMode ? "original_song" : "mix", original_song: originalSong ? songContract : null, canonical_audio: canonicalAudio, width, height, fps, video_clips: videoManifest, audio_clips: audioManifest, subtitle_cues: cues, tracks, video_sha256: createHash("sha256").update(videoBytes).digest("hex"), rendered_at: new Date().toISOString() };
    return {
      video: { bytes: videoBytes, mime: "video/mp4", metadata: { duration_seconds: resultInfo.duration, width, height, fps, source_video_count: videoClips.length, source_audio_count: activeAudio.length, subtitle_count: cues.length, renderer: "ffmpeg" } },
      timeline: { bytes: Buffer.from(JSON.stringify(manifest, null, 2), "utf8"), mime: "application/vnd.acp.timeline+json", metadata: { schema_version: 1, duration_seconds: duration, video_sha256: manifest.video_sha256, renderer: "ffmpeg" } },
    };
  } finally {
    const safeRoot = resolve(tmpdir()) + sep;
    const target = resolve(temp);
    if (target.startsWith(safeRoot) && basename(target).startsWith("acp-timeline-")) rmSync(target, { recursive: true, force: true });
  }
}
