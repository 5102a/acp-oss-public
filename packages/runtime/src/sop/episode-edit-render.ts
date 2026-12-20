import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { DRAMA_EPISODE_EDIT, DRAMA_EPISODE_EDIT_SCHEMA, DramaEpisodeEdit, planDramaEpisodeEdit, type DramaEditSegment, type DramaEpisodeEditPlan } from '@acp/contract/sop';
import { ffmpeg } from '../media/ff.ts';
import { runTool } from '../features/video/media/mv-verify.ts';
import { escapeFilterOptionValue } from '../features/video/media/promo-video.ts';
import { shiftSubtitles } from '../features/video/media/mv-subtitles.ts';
import { subtitleFontPath } from '../features/video/media/subtitle-fonts.ts';
import { detectAudioSpeechWindows } from './visual-checklist-gate.ts';

/**
 * Renders a drama episode with its edit (`DramaEpisodeEdit`, contract drama-episode-edit.ts): the segments are joined in order exactly as the plain E1 join does (same frames, same
 * length), then the scene changes dip to black in place, the episode fades in and out, the dialogue subtitles are burned in, every cut gets a short audio fade and the track is brought to
 * one loudness in two passes (measure, then a linear correction). Everything runs on this machine; nothing is generated. The caller owns `dir` and removes it.
 */
export interface EpisodeEditInput {
  dir: string;
  /** One file per segment, in delivery order (the same files the plain join reads). */
  input_paths: readonly string[];
  /** In delivery order; `frames` is what the episode takes from each (the last one may be one short of its plan). */
  segments: readonly DramaEditSegment[];
  fps: number; width: number; height: number;
  /** The P1 document the line times come from; recorded in the subtitle map. */
  planning_sha256: string;
  target: string;
  /** Called between the long steps; throws when the stage was cancelled. */
  fresh: () => Promise<void>;
}

const sha = (bytes: Buffer | string): string => createHash('sha256').update(bytes).digest('hex');
const seconds = (frames: number, fps: number): string => (frames / fps).toFixed(6);

function srtTime(frame: number, fps: number): string {
  let total = Math.round((frame * 1000) / fps);
  const h = Math.floor(total / 3_600_000); total -= h * 3_600_000;
  const m = Math.floor(total / 60_000); total -= m * 60_000;
  const s = Math.floor(total / 1000); total -= s * 1000;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(total).padStart(3, '0')}`;
}

type Subtitles = DramaEpisodeEdit['subtitles'];
type Burn = { ass_path: string; fonts_dir: string } | null;

/**
 * The aspect ratio a subtitle grid can take for an episode of `width`×`height`: the drama's two delivery frames, 9:16 (576×1024 and its multiples) and 16:9 (1024×576 and its
 * multiples), or null for any other frame, which is not rendered with subtitles. Pure; the E1 renderer and its tests read it.
 */
export function resolveEpisodeSubtitleAspect(width: number, height: number): '9:16' | '16:9' | null {
  if (width * 16 === height * 9) return '9:16';
  if (width * 9 === height * 16) return '16:9';
  return null;
}

/**
 * Aligns each segment's planned SRT cues to actual measured H3 native speech windows when clear silence/speech
 * boundaries exist, keeping the native audio untouched. Falls back to planned frames when the track is continuous
 * (e.g. constant background music or synthetic test sine wave) or has no detectable audio.
 */
function alignCuesToMeasuredSpeech(plan: DramaEpisodeEditPlan, input: EpisodeEditInput): DramaEpisodeEditPlan['cues'] {
  if (!plan.cues.length) return plan.cues;
  const segRanges: Array<{ id: string; index: number; startFrame: number; endFrame: number; durSec: number }> = [];
  let cursor = 0;
  for (let i = 0; i < input.segments.length; i++) {
    const seg = input.segments[i]!;
    const end = Math.min(plan.delivery_frames, cursor + seg.frames);
    segRanges.push({ id: seg.id, index: i, startFrame: cursor, endFrame: end, durSec: (end - cursor) / input.fps });
    cursor = end;
  }

  const aligned = plan.cues.map(c => ({ ...c }));
  for (const range of segRanges) {
    const cueIndices: number[] = [];
    for (let j = 0; j < aligned.length; j++) {
      const c = aligned[j]!;
      if (c.segment_id === range.id || (c.start_frame >= range.startFrame && c.start_frame < range.endFrame)) {
        cueIndices.push(j);
      }
    }
    if (!cueIndices.length || range.durSec <= 0.2) continue;

    const audioPath = input.input_paths[range.index];
    if (!audioPath) continue;
    let windows = detectAudioSpeechWindows(audioPath, 0, range.durSec);
    if (!windows.length) continue;
    // Continuous audio spanning the whole segment (e.g. steady BGM or synthetic sine) has no speech boundaries to align to.
    if (windows.length === 1 && windows[0]!.start_sec <= 0.25 && range.durSec - windows[0]!.end_sec <= 0.25) continue;

    const filtered = windows.filter(w => w.end_sec - w.start_sec >= 0.2);
    if (filtered.length) windows = filtered;

    const minCueFrames = Math.max(6, Math.round(0.25 * input.fps));
    const clampFrame = (f: number) => Math.max(range.startFrame, Math.min(range.endFrame, Math.round(f)));

    if (windows.length === cueIndices.length) {
      let prevEnd = range.startFrame;
      for (let k = 0; k < cueIndices.length; k++) {
        const w = windows[k]!;
        const idx = cueIndices[k]!;
        const startF = Math.max(prevEnd, clampFrame(range.startFrame + w.start_sec * input.fps));
        const endF = Math.max(startF + minCueFrames, clampFrame(range.startFrame + w.end_sec * input.fps));
        aligned[idx] = { ...aligned[idx]!, start_frame: startF, end_frame: Math.min(range.endFrame, endF) };
        prevEnd = aligned[idx]!.end_frame;
      }
    } else {
      const spanStart = windows[0]!.start_sec;
      const spanEnd = windows[windows.length - 1]!.end_sec;
      const spanDur = Math.max(0.3, spanEnd - spanStart);
      const weights = cueIndices.map(idx => Math.max(1, aligned[idx]!.end_frame - aligned[idx]!.start_frame));
      const totalWeight = weights.reduce((a, b) => a + b, 0);
      let accSec = spanStart;
      let prevEnd = range.startFrame;
      for (let k = 0; k < cueIndices.length; k++) {
        const idx = cueIndices[k]!;
        const sliceSec = (spanDur * weights[k]!) / totalWeight;
        const startF = Math.max(prevEnd, clampFrame(range.startFrame + accSec * input.fps));
        const endF = Math.max(startF + minCueFrames, clampFrame(range.startFrame + (accSec + sliceSec) * input.fps));
        aligned[idx] = { ...aligned[idx]!, start_frame: startF, end_frame: Math.min(range.endFrame, endF) };
        accSec += sliceSec;
        prevEnd = aligned[idx]!.end_frame;
      }
    }
  }
  return aligned;
}

/** The dialogue subtitles as an ASS file in `dir`, or why there are none. The look is the MV renderer's (same ASS writer, same fonts), on the episode's own 9:16 or 16:9 24 fps grid. */
function buildSubtitles(plan: DramaEpisodeEditPlan, input: EpisodeEditInput): { record: Subtitles; burn: Burn } {
  const look = DRAMA_EPISODE_EDIT.subtitles;
  const base: Subtitles = { state: 'none', reason: null, style_id: look.style_id, font_id: look.font_id, font_sha256: null, font_size: look.font_size, cues: [], ass_sha256: null };
  if (!plan.cues.length) return { record: base, burn: null };
  const skipped = (reason: string): { record: Subtitles; burn: Burn } => ({ record: { ...base, state: 'skipped', reason: reason.slice(0, 500), cues: plan.cues }, burn: null });
  if (input.fps !== 24) return skipped(`字幕按 24 fps 的时间网格渲染，这一集是 ${input.fps} fps`);
  const aspect = resolveEpisodeSubtitleAspect(input.width, input.height);
  if (!aspect) return skipped(`字幕版式只支持 9:16 或 16:9，这一集是 ${input.width}×${input.height}`);
  try {
    const font = subtitleFontPath(look.font_id);
    if (!font) return skipped(`字幕字体 ${look.font_id} 不在字体目录里`);
    const fontsDir = join(input.dir, 'fonts'), fontCopy = join(fontsDir, basename(font));
    mkdirSync(fontsDir, { recursive: true });
    copyFileSync(font, fontCopy);
    const fontSha = sha(readFileSync(fontCopy));
    const alignedCues = alignCuesToMeasuredSpeech(plan, input);
    const srtText = alignedCues.map((cue, i) => `${i + 1}\n${srtTime(cue.start_frame, input.fps)} --> ${srtTime(cue.end_frame, input.fps)}\n${cue.text}`).join('\n\n') + '\n';
    const result = shiftSubtitles({ srt_text: srtText, srt_sha256: sha(srtText), aligned_master_sha256: input.planning_sha256, window: { start_frame: 0, end_frame: plan.delivery_frames },
      aspect_ratio: aspect, hold: { max_gap_ms: 0, release_after_ms: 0 },
      // Spacing and margins are pinned here, not taken from the preset: the planner measured every cue to fit one line with exactly these.
      style: { style_id: look.style_id, font_id: look.font_id, font_family: look.font_family, font_size: look.font_size, spacing: look.letter_spacing, margin_lr: look.margin_lr } });
    const assPath = join(input.dir, 'dialogue.ass');
    writeFileSync(assPath, result.ass, 'utf8');
    const cues = result.map.cues.map(rendered => ({ ...alignedCues[rendered.srt_index - 1]!, start_frame: rendered.clip_start_frame, end_frame: rendered.clip_end_frame }));
    return { record: { ...base, state: 'burned', font_sha256: fontSha, cues, ass_sha256: result.ass_sha256 }, burn: { ass_path: assPath, fonts_dir: fontsDir } };
  } catch (error) {
    return skipped(`字幕没有生成：${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * Per segment: trim to its frames, fade in/out where the plan says (picture), short fades at both ends (sound). ffmpeg's `fade` leaves the first frame of a fade-out untouched
 * and reaches black one frame after its last: a fade-in of k frames is `s=0:n=k` (frames 0..k-1, the first black), a fade-out of k frames starts one frame earlier, `s=F-k-1:n=k`
 * (frames F-k..F-1, the last black). A scene change therefore shows one black frame on each side of the cut.
 */
function segmentChains(plan: DramaEpisodeEditPlan, input: EpisodeEditInput): { video: string[]; audio: string[] } {
  const last = input.segments.length - 1, video: string[] = [], audio: string[] = [];
  input.segments.forEach((segment, i) => {
    const fades = plan.segment_fades[i]!, frames = segment.frames;
    const picture = [`trim=end_frame=${frames}`, 'setpts=PTS-STARTPTS'];
    if (fades.fade_in_frames > 0) picture.push(`fade=t=in:s=0:n=${fades.fade_in_frames}`);
    if (fades.fade_out_frames > 0) picture.push(`fade=t=out:s=${frames - fades.fade_out_frames - 1}:n=${fades.fade_out_frames}`);
    video.push(`[${i}:v:0]${picture.join(',')}[v${i}]`);
    const length = frames / input.fps, fadeIn = (i === 0 ? DRAMA_EPISODE_EDIT.open_audio_fade_ms : DRAMA_EPISODE_EDIT.cut_audio_fade_ms) / 1000;
    const fadeOut = Math.min((i === last ? DRAMA_EPISODE_EDIT.close_audio_fade_ms : DRAMA_EPISODE_EDIT.cut_audio_fade_ms) / 1000, length / 2);
    audio.push(`[${i}:a:0]atrim=duration=${seconds(frames, input.fps)},asetpts=PTS-STARTPTS,afade=t=in:st=0:d=${Math.min(fadeIn, length / 2).toFixed(3)},afade=t=out:st=${(length - fadeOut).toFixed(6)}:d=${fadeOut.toFixed(3)}[a${i}]`);
  });
  return { video, audio };
}

type Loudness = DramaEpisodeEdit['audio']['loudness'];
const LOUDNORM = `I=${DRAMA_EPISODE_EDIT.loudness.integrated_lufs}:TP=${DRAMA_EPISODE_EDIT.loudness.true_peak_db}:LRA=${DRAMA_EPISODE_EDIT.loudness.range_lu}`;

/** First pass: the joined, faded track measured by loudnorm (its JSON report on stderr). */
async function measureLoudness(input: EpisodeEditInput, audio: string[]): Promise<{ record: Loudness; filter: string }> {
  const target = { target_lufs: DRAMA_EPISODE_EDIT.loudness.integrated_lufs, target_true_peak_db: DRAMA_EPISODE_EDIT.loudness.true_peak_db, target_range_lu: DRAMA_EPISODE_EDIT.loudness.range_lu };
  const graph = [...audio, `${audio.map((_chain, i) => `[a${i}]`).join('')}concat=n=${audio.length}:v=0:a=1[ac]`, `[ac]loudnorm=${LOUDNORM}:print_format=json[an]`].join(';');
  const { stderr } = await runTool('ffmpeg', ['-hide_banner', '-nostdin', '-nostats', ...input.input_paths.flatMap(path => ['-i', path]), '-filter_complex', graph, '-map', '[an]', '-f', 'null', '-'], { timeoutMs: 300_000 });
  const start = stderr.lastIndexOf('{'), end = stderr.lastIndexOf('}');
  let report: Record<string, string> | null = null;
  try { report = start >= 0 && end > start ? JSON.parse(stderr.slice(start, end + 1)) as Record<string, string> : null; } catch { report = null; }
  const number = (key: string): number | null => { const value = Number(report?.[key]); return Number.isFinite(value) ? value : null; };
  const measured = { measured_input_lufs: number('input_i'), measured_input_true_peak_db: number('input_tp') };
  const lra = number('input_lra'), thresh = number('input_thresh'), offset = number('target_offset');
  if (!report) return { record: { ...target, ...measured, normalized: false, reason: '响度测量没有给出结果，保留原响度' }, filter: 'anull' };
  if (measured.measured_input_lufs === null || measured.measured_input_true_peak_db === null || lra === null || thresh === null || offset === null)
    return { record: { ...target, ...measured, normalized: false, reason: '整轨几乎无声，测不出响度，保留原响度' }, filter: 'anull' };
  return { record: { ...target, ...measured, normalized: true, reason: null },
    filter: `loudnorm=${LOUDNORM}:measured_I=${measured.measured_input_lufs}:measured_TP=${measured.measured_input_true_peak_db}:measured_LRA=${lra}:measured_thresh=${thresh}:offset=${offset}:linear=true,aresample=48000` };
}

/** Renders `input.target` and returns the edit as recorded in the E1 contract. */
export async function renderEditedEpisode(input: EpisodeEditInput): Promise<DramaEpisodeEdit> {
  if (input.input_paths.length !== input.segments.length || !input.segments.length) throw new Error('SOP_EPISODE_EDIT_INPUTS_INVALID');
  const plan = planDramaEpisodeEdit(input.segments, input.fps), subtitles = buildSubtitles(plan, input), chains = segmentChains(plan, input);
  await input.fresh();
  const loudness = await measureLoudness(input, chains.audio);
  await input.fresh();
  const pairs = input.segments.map((_segment, i) => `[v${i}][a${i}]`).join('');
  const picture = subtitles.burn ? `[vc]ass=filename=${escapeFilterOptionValue(subtitles.burn.ass_path)}:fontsdir=${escapeFilterOptionValue(subtitles.burn.fonts_dir)}[v]` : '[vc]null[v]';
  const graph = [...chains.video, ...chains.audio, `${pairs}concat=n=${input.segments.length}:v=1:a=1[vc][ac]`, picture, `[ac]${loudness.filter}[a]`].join(';');
  await ffmpeg(['-v', 'error', '-xerror', ...input.input_paths.flatMap(path => ['-i', path]), '-filter_complex', graph, '-t', seconds(plan.delivery_frames, input.fps), '-frames:v', String(plan.delivery_frames),
    '-map', '[v]', '-map', '[a]', '-c:v', 'libx264', '-crf', '18', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', input.target], { timeoutMs: 600_000 });
  return DramaEpisodeEdit.parse({
    schema: DRAMA_EPISODE_EDIT_SCHEMA, fps: input.fps, delivery_frames: plan.delivery_frames, open_fade_frames: plan.open_fade_frames, close_fade_frames: plan.close_fade_frames,
    transitions: plan.transitions, subtitles: subtitles.record,
    audio: { cut_fade_ms: DRAMA_EPISODE_EDIT.cut_audio_fade_ms, open_fade_ms: DRAMA_EPISODE_EDIT.open_audio_fade_ms, close_fade_ms: DRAMA_EPISODE_EDIT.close_audio_fade_ms, loudness: loudness.record },
  });
}
