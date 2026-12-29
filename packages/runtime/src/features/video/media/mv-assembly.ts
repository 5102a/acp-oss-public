/**
 * MV assembly v2 renderer (P5-B): `music-mv-assembly-v2` -> mv.mp4 (+ subtitle-free mv-clean.mp4) with a receipt.
 * Local and deterministic. The v1 excerpt renderer (mv-excerpt.ts) is untouched.
 *
 * Picture: every shot is cropped (never padded) to the aspect ratio (H3 768x1344 -> 756x1344) and scaled with lanczos to 1080x1920 or 1920x1080. cut joins are
 * plain concatenation; dissolve/fade joins overlap only handle frames, so the timeline never changes length.
 * Sound: the frozen master is cut by sample; dialogue events are mixed in and the music bed is ducked under them.
 * Subtitles: libass `ass=...:fontsdir=...` with SHA-verified fonts staged in a private directory.
 */
import {
  MVAssemblyRequest, MV_FPS, MV_OUTPUT_SIZE, mvTransitionSpan,
  type AvsFps, type MVAssemblyReceipt,
} from '@acp/contract';
import { existsSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { dirname, resolve, sep } from 'node:path';
import { escapeFilterOptionValue, stageVerifiedFonts } from './promo-video.ts';
import { mediaFileSHA, productionFile } from '../../../media/production-media.ts';
import { fullDecode, measureLoudness, probeMedia, resolveCrop, runTool, verifyPcmEqual, verifyPcmEqualOutside, type CropRect } from './mv-verify.ts';

export interface AssemblyTimelineEntry {
  id: string; output_start_frame: number; output_end_frame: number; source_from_frame: number; source_to_frame: number;
  transition_in: { render: 'cut' | 'dissolve' | 'fade'; duration_frames: number; consumed_head_frames: number; consumed_tail_frames: number };
}
type Segments = MVAssemblyRequest['segments'];

/**
 * Where each shot sits on the final timeline and which raw frames it uses. A dissolve of d frames is centred on the cut:
 * floor(d/2) frames of the incoming shot's head handle show before the cut, ceil(d/2) frames of the outgoing shot's
 * tail handle after it. Delivered frames never move.
 */
export function planAssemblyTimeline(segments: Segments): AssemblyTimelineEntry[] {
  let position = 0;
  return segments.map((segment, index) => {
    const entry = segment.transition_in, next = segments[index + 1]?.transition_in;
    const consumedHead = entry.render === 'cut' ? 0 : mvTransitionSpan(entry.duration_frames).before;
    const consumedTail = !next || next.render === 'cut' ? 0 : mvTransitionSpan(next.duration_frames).after;
    const previousTailSpent = entry.render === 'cut' ? 0 : mvTransitionSpan(entry.duration_frames).after;
    const start = position; position += segment.deliver_frames;
    return {
      id: segment.id, output_start_frame: start, output_end_frame: position,
      source_from_frame: segment.head_frames - consumedHead, source_to_frame: segment.head_frames + segment.deliver_frames + consumedTail,
      transition_in: { render: entry.render, duration_frames: entry.duration_frames, consumed_head_frames: consumedHead, consumed_tail_frames: previousTailSpent },
    };
  });
}

const secondsAt = (frames: number, fps: AvsFps = MV_FPS) => (frames / fps).toFixed(6);
export interface AssemblyFilterInput {
  request: MVAssemblyRequest; crops: CropRect[];
  /** Optional fps override (defaults to `request.fps ?? 24`). */
  fps?: AvsFps;
  /** Filter-graph text that burns subtitles into [vsrc] and produces [vsub]; omitted when there are no subtitles. */
  subtitleFilter?: string;
}
/** The video filter graph. Pure; exported for tests. Outputs [vclean] and (with subtitles) [vsub]. */
export function buildAssemblyVideoFilter(input: AssemblyFilterInput): string {
  const { request, crops } = input, fps: AvsFps = input.fps ?? request.fps ?? MV_FPS, size = MV_OUTPUT_SIZE[request.aspect_ratio], timeline = planAssemblyTimeline(request.segments);
  const chains: string[] = [];
  request.segments.forEach((_, i) => {
    const crop = crops[i]!, span = timeline[i]!;
    chains.push(`[${i}:v:0]trim=start_frame=${span.source_from_frame}:end_frame=${span.source_to_frame},setpts=PTS-STARTPTS,crop=${crop.width}:${crop.height}:${crop.x}:${crop.y},scale=${size.width}:${size.height}:flags=lanczos,setsar=1,fps=${fps},format=yuv420p[s${i}]`);
  });
  // Consecutive dissolve/fade joins form one group; groups are concatenated at the end.
  const groups: number[][] = [];
  request.segments.forEach((segment, i) => { if (i === 0 || segment.transition_in.render === 'cut') groups.push([i]); else groups[groups.length - 1]!.push(i); });
  const groupLabels: string[] = [];
  groups.forEach((members, g) => {
    let label = `s${members[0]}`, length = timeline[members[0]!]!.source_to_frame - timeline[members[0]!]!.source_from_frame;
    for (const j of members.slice(1)) {
      const { render, duration_frames: d } = request.segments[j]!.transition_in, next = `g${g}x${j}`;
      chains.push(`[${label}][s${j}]xfade=transition=${render === 'dissolve' ? 'fade' : 'fadeblack'}:duration=${secondsAt(d, fps)}:offset=${secondsAt(length - d, fps)}[${next}]`);
      length += (timeline[j]!.source_to_frame - timeline[j]!.source_from_frame) - d; label = next;
    }
    groupLabels.push(label);
  });
  const joined = groupLabels.length === 1 ? groupLabels[0]! : 'joined';
  if (groupLabels.length > 1) chains.push(`${groupLabels.map(label => `[${label}]`).join('')}concat=n=${groupLabels.length}:v=1:a=0[joined]`);
  if (input.subtitleFilter) chains.push(`[${joined}]split=2[vclean][vsrc]`, `[vsrc]${input.subtitleFilter}[vsub]`);
  else chains.push(`[${joined}]null[vclean]`);
  return chains.join(';');
}

/** Music-bed gain over time while dialogue plays: product of one trapezoid per ducked event (attack ramp, hold, release ramp). */
export function buildDuckExpression(events: MVAssemblyRequest['audio_events']): string | null {
  const ducked = events.filter(event => event.duck !== null);
  if (!ducked.length) return null;
  return ducked.map(event => {
    const duck = event.duck!, g = Math.pow(10, duck.db / 20), t0 = event.start_sample / 48000, t1 = (event.start_sample + event.samples) / 48000;
    const attack = Math.max(duck.attack_ms / 1000, 0.001), release = Math.max(duck.release_ms / 1000, 0.001);
    return `(1-${(1 - g).toFixed(9)}*clip(min((t-${(t0 - attack).toFixed(6)})/${attack.toFixed(6)},(${(t1 + release).toFixed(6)}-t)/${release.toFixed(6)}),0,1))`;
  }).join('*');
}
/** Audio graph: input 0 is the sample-exact master slice, inputs 1..n are the event files. Output [mix]. */
export function buildAssemblyAudioFilter(request: MVAssemblyRequest): string {
  const events = request.audio_events, duck = buildDuckExpression(events);
  const bed = `[0:a]aresample=48000,aformat=channel_layouts=stereo${duck ? `,asetnsamples=n=480:p=0,volume='${duck}':eval=frame` : ''}[bed]`;
  const parts = [bed];
  events.forEach((event, i) => parts.push(`[${i + 1}:a]aresample=48000,aformat=channel_layouts=stereo,volume=${event.gain_db}dB,adelay=${event.start_sample}S|${event.start_sample}S[e${i}]`));
  parts.push(`[bed]${events.map((_, i) => `[e${i}]`).join('')}amix=inputs=${events.length + 1}:normalize=0:duration=first:dropout_transition=0,atrim=end_sample=${request.audio.samples}[mix]`);
  return parts.join(';');
}

function newOutputDirectory(base: string, output: string): string {
  const out = resolve(base, output), parent = dirname(out);
  if (!out.startsWith(base + sep) || existsSync(out) || !existsSync(parent) || !(realpathSync(parent) === base || realpathSync(parent).startsWith(base + sep))) throw new Error('输出必须为job-root内的新目录');
  return out;
}
const encodeArgs = (fps: AvsFps = MV_FPS) => ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p', '-r', String(fps), '-c:a', 'aac', '-b:a', '256k', '-ar', '48000', '-movflags', '+faststart'];
const TIMEOUT = 1_800_000;

export async function renderMVAssembly(root: string, input: unknown, output: string): Promise<MVAssemblyReceipt> {
  const request = MVAssemblyRequest.parse(input), fps: AvsFps = request.fps ?? MV_FPS, base = realpathSync(root);
  const audio = productionFile(base, request.audio.path, request.audio.sha256);
  const segmentPaths = request.segments.map(segment => productionFile(base, segment.source.path, segment.source.sha256));
  const eventPaths = request.audio_events.map(event => productionFile(base, event.source.path, event.source.sha256));
  const subtitlePath = request.subtitles ? productionFile(base, request.subtitles.ass.path, request.subtitles.ass.sha256) : null;
  const out = newOutputDirectory(base, output);

  // --- probe everything before creating the output directory ---
  const master = await probeMedia(audio);
  const a0 = master.audio[0];
  if (master.audio.length !== 1 || !a0 || a0.channels !== 2 || a0.sample_rate !== 48000) throw new Error('母带须单一 48 kHz 立体声音轨');
  const masterSamples = a0.samples ?? Math.round(master.duration_seconds * 48000);
  if (request.audio.start_sample + request.audio.samples > masterSamples) throw new Error('音频窗口超出母带');
  const crops: CropRect[] = [];
  for (const [i, segment] of request.segments.entries()) {
    const info = await probeMedia(segmentPaths[i]!, { countFrames: true }), v = info.video[0];
    if (info.video.length !== 1 || !v) throw new Error(`镜头 ${segment.id} 无唯一视频轨`);
    if (Math.abs(v.fps - fps) > 0.001 || v.r_frame_rate !== `${fps}/1`) throw new Error(`镜头 ${segment.id} 须为 ${fps} fps 恒定帧率（实际 ${v.r_frame_rate}）：先在取回时重采样，不在装配时改写帧率`);
    const expected = segment.head_frames + segment.deliver_frames + segment.tail_frames;
    if (v.frames !== expected) throw new Error(`镜头 ${segment.id} 源片 ${v.frames} 帧，与 head+deliver+tail=${expected} 不符`);
    crops.push(resolveCrop(v.width, v.height, request.aspect_ratio, segment.crop));
  }
  for (const [i, event] of request.audio_events.entries()) {
    const info = await probeMedia(eventPaths[i]!);
    if (info.audio.length !== 1) throw new Error(`声音事件 ${event.id} 须单一音轨`);
    const samples = Math.round(info.duration_seconds * 48000);
    if (Math.abs(samples - event.samples) > 48) throw new Error(`声音事件 ${event.id} 实测 ${samples} 样本，与声明的 ${event.samples} 不符（先配音定长）`);
  }

  mkdirSync(out);
  const outputs = { mv: resolve(out, 'mv.mp4'), clean: resolve(out, 'mv-clean.mp4'), cover: resolve(out, 'cover.jpg'), excerpt: resolve(out, 'audio-excerpt.wav'), mix: resolve(out, 'audio-mix.wav') };
  try {
    const staged = request.subtitles?.fonts_dir !== undefined ? stageVerifiedFonts(base, request.subtitles.fonts_dir, request.subtitles.fonts, resolve(out, 'fonts')) : undefined;
    const subtitleFilter = subtitlePath ? `ass=filename=${escapeFilterOptionValue(subtitlePath)}${staged ? `:fontsdir=${escapeFilterOptionValue(staged.dir)}` : ''}` : undefined;

    // --- sound: sample-exact slice, then (if needed) the dialogue mix ---
    const { start_sample: start, samples } = request.audio;
    await runTool('ffmpeg', ['-v', 'error', '-nostdin', '-n', '-i', audio, '-map', '0:a:0', '-af', `atrim=start_sample=${start}:end_sample=${start + samples},asetpts=PTS-STARTPTS`, '-c:a', 'pcm_s24le', outputs.excerpt], { timeoutMs: TIMEOUT });
    const slice = await verifyPcmEqual({ path: outputs.excerpt }, { path: audio, start_sample: start, samples });
    if (!slice.equal) throw new Error('音频切片与母带对应区间 PCM 不一致');
    let soundtrack = outputs.excerpt, mixPath: string | null = null;
    if (request.audio_events.length) {
      const args = ['-v', 'error', '-nostdin', '-n', '-i', outputs.excerpt, ...eventPaths.flatMap(path => ['-i', path]), '-filter_complex', buildAssemblyAudioFilter(request), '-map', '[mix]', '-c:a', 'pcm_s24le', outputs.mix];
      await runTool('ffmpeg', args, { timeoutMs: TIMEOUT });
      mixPath = soundtrack = outputs.mix;
      // Music outside the dialogue (plus its attack/release) must be bit-identical to the master.
      const spans = request.audio_events.filter(event => event.type === 'dialogue' || event.duck !== null).map(event => [Math.max(0, event.start_sample - Math.ceil(((event.duck?.attack_ms ?? 0) / 1000) * 48000) - 480), event.start_sample + event.samples + Math.ceil(((event.duck?.release_ms ?? 0) / 1000) * 48000) + 480] as const);
      const spliced = request.audio_events.filter(event => event.duck === null && event.type === 'diegetic').map(event => [event.start_sample, event.start_sample + event.samples] as const);
      const untouched = await verifyPcmEqualOutside({ path: mixPath }, { path: outputs.excerpt }, [...spans, ...spliced]);
      if (!untouched.equal) throw new Error(`对白/事件以外的原曲被改动（第 ${untouched.first_mismatch_sample} 个样本）`);
    }

    // --- picture + encode (one pass, one or two outputs) ---
    const total = request.segments.reduce((sum, segment) => sum + segment.deliver_frames, 0);
    const graph = buildAssemblyVideoFilter({ request, crops, fps, ...(subtitleFilter ? { subtitleFilter } : {}) });
    const audioIndex = request.segments.length;
    const encodeTo = (label: string, path: string) => ['-map', `[${label}]`, '-map', `${audioIndex}:a:0`, '-frames:v', String(total), ...encodeArgs(fps), path];
    const args = ['-v', 'error', '-nostdin', '-n', ...segmentPaths.flatMap(path => ['-i', path]), '-i', soundtrack, '-filter_complex', graph,
      ...(subtitleFilter ? [...encodeTo('vsub', outputs.mv), ...encodeTo('vclean', outputs.clean)] : encodeTo('vclean', outputs.mv))];
    await runTool('ffmpeg', args, { timeoutMs: TIMEOUT });

    // --- verification of what was actually written ---
    const check = async (path: string) => {
      await fullDecode(path);
      const probe = await probeMedia(path, { countFrames: true }), v = probe.video[0], a = probe.audio[0];
      const size = MV_OUTPUT_SIZE[request.aspect_ratio];
      if (probe.video.length !== 1 || probe.audio.length !== 1 || !v || !a) throw new Error('成片须恰有一条视频轨和一条音轨');
      if (v.width !== size.width || v.height !== size.height) throw new Error(`成片尺寸 ${v.width}x${v.height} 不是 ${size.width}x${size.height}`);
      if (v.r_frame_rate !== `${fps}/1`) throw new Error(`成片帧率 ${v.r_frame_rate} 不是 ${fps}`);
      if (v.frames !== total) throw new Error(`成片 ${v.frames} 帧，期望 ${total} 帧`);
      if (Math.abs(probe.duration_seconds - total / fps) > 1 / fps + 0.025) throw new Error('成片时长核验失败');
      return { width: v.width, height: v.height, fps: v.fps, frames: v.frames, duration_seconds: probe.duration_seconds, audio: { codec: a.codec, sample_rate: a.sample_rate, channels: a.channels } };
    };
    const probe = await check(outputs.mv);
    if (subtitleFilter) await check(outputs.clean);
    const loudness = await measureLoudness(outputs.mv);
    const coverSource = subtitleFilter ? outputs.clean : outputs.mv;
    await runTool('ffmpeg', ['-v', 'error', '-nostdin', '-n', '-i', coverSource, '-vf', `select='eq(n,${Math.floor(total / 3)})'`, '-frames:v', '1', '-fps_mode', 'passthrough', '-q:v', '2', outputs.cover], { timeoutMs: TIMEOUT });

    const ref = (path: string) => ({ path: path.slice(base.length + 1).split(sep).join('/'), sha256: mediaFileSHA(path) });
    const receipt: MVAssemblyReceipt = {
      schema: 'music-mv-assembly-receipt-v2', request,
      inputs: [
        { role: 'audio', id: null, path: request.audio.path, sha256: request.audio.sha256 },
        ...request.segments.map(segment => ({ role: 'segment' as const, id: segment.id, path: segment.source.path, sha256: segment.source.sha256 })),
        ...request.audio_events.map(event => ({ role: 'audio_event' as const, id: event.id, path: event.source.path, sha256: event.source.sha256 })),
        ...(request.subtitles ? [{ role: 'subtitles' as const, id: null, path: request.subtitles.ass.path, sha256: request.subtitles.ass.sha256 }, ...request.subtitles.fonts.map(font => ({ role: 'font' as const, id: font.file, path: `${request.subtitles!.fonts_dir}/${font.file}`, sha256: font.sha256 }))] : []),
      ],
      outputs: { mv: ref(outputs.mv), clean: subtitleFilter ? ref(outputs.clean) : null, cover: ref(outputs.cover), audio_excerpt: ref(outputs.excerpt), audio_mix: mixPath ? ref(mixPath) : null },
      verified: { sources_sha_verified: true, full_decode: true, one_audio_track: true, dimensions: true, fps: true, duration: true, frame_count: true, pcm_exact: true, music_bed_unchanged_outside_events: true },
      probe, loudness, timeline: planAssemblyTimeline(request.segments),
      subtitles: request.subtitles ? { ass_sha256: request.subtitles.ass.sha256, fonts: request.subtitles.fonts } : null,
      audio_processing: request.audio_events.length ? 'sample-exact master slice (PCM identical); dialogue events mixed over a ducked music bed; AAC encoding' : 'sample-exact master slice (PCM identical); AAC encoding; no gain, speed or loop changes',
      paid_inference: false, external_submission: false, content_review: 'pending_review',
    };
    writeFileSync(resolve(out, 'receipt.json'), JSON.stringify(receipt, null, 2) + '\n', 'utf8');
    return receipt;
  } catch (error) {
    writeFileSync(resolve(out, 'failure.json'), JSON.stringify({ error: String(error), request }, null, 2) + '\n', 'utf8');
    throw error;
  }
}
