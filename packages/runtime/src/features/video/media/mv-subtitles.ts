/**
 * Whole-song SRT -> clip-local ASS/SRT for an MV window (P5-B). Port of the prototype make_subs.py and the lixi
 * prepare-final.py rules:
 *  - hold rule (user rule 2026-10-23, `MV_SUBTITLE_HOLD`): when the song's next line starts at most 3 s after this one ends, the line stays up
 *    until the next line starts (the singer is still sustaining the last syllable); across a longer gap, and after the song's last line, it
 *    disappears 1 s after its sung end. The window end still cuts it;
 *  - frame 0 never carries a subtitle;
 *  - times sit on the 24 fps grid;
 *  - trailing sentence punctuation is dropped;
 *  - PlayRes and the safe box follow the aspect ratio;
 *  - a window edge that cuts a line in half is refused.
 * Times are exact: SRT milliseconds become 48 kHz samples (x48), frames are 2000 samples.
 */
import { MV_FPS, MV_SAMPLE_RATE, type AvsFps, type MVAspectRatio, type MVSubtitleMap } from '@acp/contract';
import { createHash } from 'node:crypto';
import { SUBTITLE_STYLES, SUBTITLE_FONTS } from '@acp/contract/subtitle-styles';
import { subtitleArtLayers } from './subtitle-art.ts';

/** No parameter properties: the CLI entry loads this module through production-media, and `node packages/cli/src/index.ts` (strip-only, no tsx) must start. */
export class SubtitleError extends Error {
  readonly code: 'bad_srt' | 'window_cuts_cue' | 'no_cues' | 'ass_unsafe_text' | 'cue_collapsed' | 'cue_overflow';
  constructor(code: SubtitleError['code'], message: string) { super(message); this.code = code; this.name = 'SubtitleError'; }
}

export interface SrtCue { index: number; start_sample: number; end_sample: number; text: string; lines: string[] }

/** Retiming is a derivative: preserve the frozen lyrics and the complete original audio. */
export function validateSubtitleRetiming(original: string, edited: string, totalSamples: number): void {
  const source = parseSrt(original), cues = parseSrt(edited);
  if (!Number.isSafeInteger(totalSamples) || totalSamples <= 0 || cues.length !== source.length || cues.some((cue, i) =>
    cue.index !== source[i]!.index || cue.text !== source[i]!.text || cue.end_sample > totalSamples))
    throw new SubtitleError('bad_srt', '字幕校时只能调整原歌词的时间，不能改变歌词、句序或超出原曲');
}
const TIME = /^(\d+):([0-5]\d):([0-5]\d)[,.](\d{3})$/;
const toSamples = (stamp: string, where: string): number => {
  const m = TIME.exec(stamp.trim());
  if (!m) throw new SubtitleError('bad_srt', `SRT 时间格式错误（${where}）：${stamp}`);
  return ((Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])) * 1000 + Number(m[4])) * 48;
};
const isAsciiWord = (c: string | undefined) => c !== undefined && /[A-Za-z0-9]/.test(c);

/** Strict SRT parse: BOM and CRLF tolerated; blocks must be ordered and may not overlap. */
export function parseSrt(text: string): SrtCue[] {
  const blocks = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim().split(/\n[ \t]*\n/);
  const cues: SrtCue[] = [];
  for (const block of blocks) {
    if (!block.trim()) continue;
    const rows = block.split('\n');
    if (rows.length < 3 || !/^\d+$/.test(rows[0]!.trim())) throw new SubtitleError('bad_srt', `SRT 块格式错误：${rows[0] ?? ''}`);
    const [from, to, ...extra] = rows[1]!.split('-->');
    if (to === undefined || extra.length) throw new SubtitleError('bad_srt', `SRT 时间行格式错误：${rows[1]}`);
    let start = toSamples(from!, rows[0]!);
    const end = toSamples(to, rows[0]!), lines = rows.slice(2).map(line => line.trim()).filter(Boolean);
    let joined = '';
    for (const line of lines) joined += (isAsciiWord(joined.at(-1)) && isAsciiWord(line[0]) ? ' ' : '') + line;
    if (!joined) throw new SubtitleError('bad_srt', `SRT #${rows[0]} 没有文本`);
    if (end <= start) throw new SubtitleError('bad_srt', `SRT #${rows[0]} 时长不为正`);
    const index = Number(rows[0]);
    const previous = cues.at(-1);
    if (previous && start < previous.end_sample && previous.end_sample - start <= 48) start = previous.end_sample;
    if (end <= start) throw new SubtitleError('bad_srt', `SRT #${index} 校正后时长不为正`);
    if (previous && (index <= previous.index || start < previous.end_sample)) throw new SubtitleError('bad_srt', `SRT #${index} 与前一句乱序或重叠`);
    cues.push({ index, start_sample: start, end_sample: end, text: joined, lines });
  }
  if (!cues.length) throw new SubtitleError('no_cues', 'SRT 没有任何句子');
  return cues;
}

export interface SubtitleStyle {
  style_id: string; font_family: string; font_size: number;
  /** ASS colours, &HAABBGGRR. */
  primary: string; outline: string; back: string;
  spacing: number; outline_px: number; shadow_px: number;
  margin_v: number; margin_lr: number; fade_in_ms: number; fade_out_ms: number;
  font_id?: string; color?: string; accent?: string; bold?: boolean;
  /** Explicit user weight, separate from the legacy ASS header weight. */
  font_bold?: boolean;
  position_x?: number; position_y?: number;
}
export const PLAY_RES: Record<MVAspectRatio, { width: number; height: number }> = { '9:16': { width: 1080, height: 1920 }, '16:9': { width: 1920, height: 1080 } };
/**
 * Defaults per aspect ratio. 9:16 is the prototype's: baseline near y 1450 of 1920, above Douyin's bottom caption band
 * and left of the right icon column. 16:9 is provisional until a landscape safe area is confirmed.
 */
export function defaultSubtitleStyle(aspect: MVAspectRatio, overrides: Partial<SubtitleStyle> = {}): SubtitleStyle {
  if (overrides.font_bold !== undefined && typeof overrides.font_bold !== 'boolean') throw new SubtitleError('bad_srt', '字幕加粗须为开关值');
  const weight = overrides.font_bold === undefined ? {} : { bold: overrides.font_bold };
  if (overrides.font_size !== undefined && (typeof overrides.font_size !== 'number' || !Number.isFinite(overrides.font_size) || overrides.font_size <= 0))
    throw new SubtitleError('bad_srt', '字幕字号须为正数');
  for (const value of [overrides.position_x, overrides.position_y]) if (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 100))
    throw new SubtitleError('bad_srt', '字幕位置须为画面内 0–100 的百分比坐标');
  const base: SubtitleStyle = aspect === '9:16'
    ? { style_id: 'plain-yahei-9x16', font_family: 'Microsoft YaHei', font_size: 60, primary: '&H00F4F4F4', outline: '&H80101010', back: '&H64000000', spacing: 4, outline_px: 2.2, shadow_px: 1.2, margin_v: 470, margin_lr: 150, fade_in_ms: 80, fade_out_ms: 80 }
    : { style_id: 'plain-yahei-16x9', font_family: 'Microsoft YaHei', font_size: 54, primary: '&H00F4F4F4', outline: '&H80101010', back: '&H64000000', spacing: 3, outline_px: 2.2, shadow_px: 1.2, margin_v: 90, margin_lr: 200, fade_in_ms: 80, fade_out_ms: 80 };
  const preset = SUBTITLE_STYLES.find(item => item.id === overrides.style_id);
  if (!preset) return { ...base, ...overrides, ...weight };
  const { id, name, genres, description, color, ...settings } = preset;
  const assColor = (value: string) => {
    if (/^&H[0-9A-F]{8}$/i.test(value)) return value.toUpperCase();
    if (!/^#[0-9a-f]{6}$/i.test(value)) throw new SubtitleError('bad_srt', '字幕颜色须为六位十六进制颜色');
    return `&H00${value.slice(5, 7)}${value.slice(3, 5)}${value.slice(1, 3)}`.toUpperCase();
  };
  const font = SUBTITLE_FONTS.find(font => font.id === (overrides.font_id ?? ('font_id' in preset ? preset.font_id : undefined)));
  return { ...base, ...settings, ...('font_id' in preset ? { font_family: font?.family ?? base.font_family, margin_lr: 100 } : {}),
    font_size: Math.round(settings.font_size * (aspect === '16:9' ? 0.9 : 1)), ...overrides,
    primary: overrides.color ? assColor(overrides.color) : overrides.primary ?? assColor(color),
    ...((overrides.font_id ?? ('font_id' in preset ? preset.font_id : '')) === 'yahei-bold' ? { bold: true } : {}),
    ...('accent' in preset ? { accent: assColor(overrides.accent ?? preset.accent) } : {}), ...weight };
}

const TRAILING = /[\s，。！？、；：,.!?;:…~～]+$/u;
/** Drops trailing sentence punctuation (the lixi rule); keeps the text when nothing else would be left. */
export function stripSentencePunctuation(text: string): string { const stripped = text.replace(TRAILING, ''); return stripped || text; }

const charWidth = (c: string, size: number) => /[\u0000-\u00ff]/.test(c) ? size * 0.55 : size;
const lineWidth = (line: string, style: SubtitleStyle) => [...line].reduce((sum, c) => sum + charWidth(c, style.font_size) + style.spacing, 0) - style.spacing;
function wrapToFit(text: string, style: SubtitleStyle, aspect: MVAspectRatio, wraps: Record<string, string[]>, index: number, resized = false): string[] {
  const limit = PLAY_RES[aspect].width - 2 * style.margin_lr;
  const supplied = wraps[text];
  if (supplied) {
    if (supplied.join('') !== text) throw new SubtitleError('cue_overflow', `SRT #${index} 的指定换行改变了文字`);
    if (supplied.every(part => lineWidth(part, style) <= limit)) return supplied;
  } else if (lineWidth(text, style) <= limit) return [text];
  // Break only at punctuation or a space, as close to the middle as possible; mid-word breaks need an explicit entry.
  const breaks: number[] = [];
  [...text].forEach((c, i, all) => { if (i < all.length - 1 && /[\s，、。！？；：,.!?;:]/.test(c)) breaks.push(i + 1); });
  const middle = [...text].length / 2;
  breaks.sort((a, b) => Math.abs(a - middle) - Math.abs(b - middle));
  for (const at of breaks) {
    const chars = [...text], parts = [chars.slice(0, at).join(''), chars.slice(at).join('')];
    if (parts.every(part => lineWidth(part.trimEnd(), style) <= limit)) return parts.map(part => part.trim());
  }
  // shortcut: automatic resized CJK lines only; mixed-script words keep the existing explicit-wrap rule.
  if (resized && /^[\p{Script=Han}\p{Punctuation}\s]+$/u.test(text)) {
    const chars = [...text];
    for (const count of [2, 3]) {
      const chunk = Math.ceil(chars.length / count), parts = Array.from({ length: count }, (_, i) => chars.slice(i * chunk, (i + 1) * chunk).join('')).filter(Boolean);
      if (parts.every(part => lineWidth(part, style) <= limit)) return parts;
    }
  }
  throw new SubtitleError('cue_overflow', `SRT #${index} 太长，放不进安全框（${Math.round(limit)}px）：${text}。请在标点处分行或提供 wraps 指定换行`);
}

const assTime = (frame: number, fps: AvsFps = MV_FPS): string => {
  // Floor to centiseconds so an event starts at or before its frame time and ends at or before the next: libass then
  // shows the line from exactly frame `start` up to, not including, frame `end`.
  let cs = Math.floor((frame * 100) / fps);
  const h = Math.floor(cs / 360000); cs -= h * 360000; const m = Math.floor(cs / 6000); cs -= m * 6000; const s = Math.floor(cs / 100); cs -= s * 100;
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(cs).padStart(2, '0')}`;
};
const srtTime = (frame: number, fps: AvsFps = MV_FPS): string => {
  let ms = Math.round((frame * 1000) / fps);
  const h = Math.floor(ms / 3600000); ms -= h * 3600000; const m = Math.floor(ms / 60000); ms -= m * 60000; const s = Math.floor(ms / 1000); ms -= s * 1000;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')},${String(ms).padStart(3, '0')}`;
};
const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex');
/** Nearest frame, halves rounding up (the prototype used Python's banker's rounding; they differ only on exact half frames). */
const frameOf = (sampleOffset: number, samplesPerFrame: number) => Math.floor((sampleOffset + samplesPerFrame / 2) / samplesPerFrame);

export interface ShiftSubtitlesInput {
  srt_text: string; srt_sha256: string; aligned_master_sha256: string;
  window: { start_frame: number; end_frame: number };
  aspect_ratio: MVAspectRatio;
  /** Optional target FPS (`24 | 30`, defaults to `24`). */
  fps?: AvsFps;
  style?: Partial<SubtitleStyle>;
  /** Explicit two-line breaks for cues that do not fit: cue text -> parts that join back to the text. */
  wraps?: Record<string, string[]>;
  /** How far a line may overhang a window edge before it counts as cut in half; default half a frame, enough for SRT millisecond rounding. */
  edge_tolerance_samples?: number;
  /** Hold rule; default `MV_SUBTITLE_HOLD` (user rule 2026-10-23). `{max_gap_ms: 0, release_after_ms: 0}` shows every line exactly for its sung span. */
  hold?: SubtitleHold;
}
export interface SubtitleHold {
  /** A line is held until the next line starts when the gap between them is at most this long. */
  max_gap_ms: number;
  /** Across a longer gap, and after the song's last line, the line disappears this long after its sung end. */
  release_after_ms: number;
}
/** User rule 2026-10-23: gaps up to 3 s are bridged; across a longer gap a line disappears 1 s after it is sung. */
export const MV_SUBTITLE_HOLD: Readonly<SubtitleHold> = Object.freeze({ max_gap_ms: 3000, release_after_ms: 1000 });
export interface ShiftSubtitlesResult { ass: string; srt: string; ass_sha256: string; srt_sha256: string; map: MVSubtitleMap }

export function shiftSubtitles(input: ShiftSubtitlesInput): ShiftSubtitlesResult {
  const fps: AvsFps = input.fps ?? MV_FPS, samplesPerFrame = MV_SAMPLE_RATE / fps;
  const style = defaultSubtitleStyle(input.aspect_ratio, input.style), res = PLAY_RES[input.aspect_ratio];
  const w0 = input.window.start_frame * samplesPerFrame, w1 = input.window.end_frame * samplesPerFrame;
  if (!(w1 > w0)) throw new SubtitleError('window_cuts_cue', '窗口终点必须晚于起点');
  const all = parseSrt(input.srt_text), selected = all.filter(cue => cue.end_sample > w0 && cue.start_sample < w1);
  if (!selected.length) throw new SubtitleError('no_cues', '窗口内没有任何歌词');
  const tolerance = input.edge_tolerance_samples ?? samplesPerFrame / 2;
  for (const cue of selected) if (cue.start_sample < w0 - tolerance || cue.end_sample > w1 + tolerance) throw new SubtitleError('window_cuts_cue', `窗口边缘切断了 SRT #${cue.index}（${cue.text}）：窗口必须落在句间空档，换窗口或调整边界`);

  const holdRule = input.hold ?? MV_SUBTITLE_HOLD;
  if (!(holdRule.max_gap_ms >= 0 && holdRule.release_after_ms >= 0)) throw new SubtitleError('bad_srt', '字幕延续规则的时长不能为负');
  const rows = selected.map(cue => {
    if (/[{}\\]/.test(cue.text)) throw new SubtitleError('ass_unsafe_text', `SRT #${cue.index} 含 ASS 控制字符 { } \\：${cue.text}`);
    // The song's next line, which may lie outside the window: the rule is about the song, the window end only cuts the result.
    const next = all[all.indexOf(cue) + 1];
    const bridged = next !== undefined && next.start_sample - cue.end_sample <= holdRule.max_gap_ms * 48;
    const heldEnd = bridged ? Math.max(cue.end_sample, next.start_sample) : cue.end_sample + holdRule.release_after_ms * 48;
    const display = stripSentencePunctuation(cue.text);
    return { cue, heldEnd, display, parts: wrapToFit(display, style, input.aspect_ratio, input.wraps ?? {}, cue.index, input.style?.font_size !== undefined) };
  });
  const frames = rows.map(row => ({ start: Math.max(frameOf(row.cue.start_sample - w0, samplesPerFrame), 1), end: Math.min(frameOf(row.heldEnd - w0, samplesPerFrame), input.window.end_frame - input.window.start_frame) }));
  frames.forEach((span, i) => { const next = frames[i + 1]; if (next && span.end > next.start) span.end = next.start; });
  rows.forEach((row, i) => { if (frames[i]!.end <= frames[i]!.start) throw new SubtitleError('cue_collapsed', `SRT #${row.cue.index} 在 ${fps} fps 网格上不足一帧：${row.cue.text}`); });

  const fade = style.fade_in_ms || style.fade_out_ms ? `{\\fad(${style.fade_in_ms},${style.fade_out_ms})}` : '';
  const effect = style.style_id === 'pop' ? '{\\blur1.2\\t(0,240,\\blur0)}' : style.style_id === 'pulse' ? '{\\fscx94\\fscy94\\t(0,140,\\fscx100\\fscy100)}' : '';
  const dialogue = rows.flatMap((row, i) => {
    const span = frames[i]!, duration = (span.end - span.start) * 1000 / fps;
    const x = res.width * (style.position_x ?? 50) / 100, y = style.position_y === undefined ? res.height - style.margin_v : res.height * style.position_y / 100;
    const slide = style.style_id === 'slide' ? `{\\move(${x - Math.min(32, style.font_size * .4)},${y},${x},${y},0,${Math.floor(Math.min(240, duration / 3))})\\fad(${Math.floor(Math.min(style.fade_in_ms, duration / 3))},${Math.floor(Math.min(style.fade_out_ms, duration / 3))})}` : '';
    return subtitleArtLayers(style, row.parts.join('\\N'), res).map(layer =>
      `Dialogue: ${layer.layer},${assTime(span.start, fps)},${assTime(span.end, fps)},Lyric,,0,0,0,,${slide || fade + effect}${slide ? layer.tags.replace(/\\pos\([^)]*\)/g, '') : layer.tags}${layer.text}`);
  });
  const header = `[Script Info]\nScriptType: v4.00+\nPlayResX: ${res.width}\nPlayResY: ${res.height}\nWrapStyle: 2\nScaledBorderAndShadow: yes\nYCbCr Matrix: TV.709\n\n[V4+ Styles]\n` +
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\n' +
    `Style: Lyric,${style.font_family},${style.font_size},${style.primary},${style.primary},${style.outline},${style.back},${style.bold ? -1 : 0},0,0,0,100,100,${style.spacing},0,1,${style.outline_px},${style.shadow_px},2,${style.margin_lr},${style.margin_lr},${style.margin_v},1\n\n` +
    '[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n';
  const positioned = style.position_x !== undefined || style.position_y !== undefined;
  const metadata = `${style.accent ? `; ACP-Art-Accent: ${style.accent}\n` : ''}${style.font_id ? `; ACP-Font-Id: ${style.font_id}\n` : ''}${style.font_bold !== undefined ? `; ACP-Font-Bold: ${style.font_bold ? 1 : 0}\n` : ''}${positioned ? `; ACP-Position: ${style.position_x ?? 50},${style.position_y ?? 100 * (1 - style.margin_v / res.height)}\n` : ''}`;
  const ass = (metadata ? header.replace('[Script Info]\n', `[Script Info]\n${metadata}`) : header) + dialogue.join('\n') + '\n';
  const srt = rows.map((row, i) => `${i + 1}\n${srtTime(frames[i]!.start, fps)} --> ${srtTime(frames[i]!.end, fps)}\n${row.parts.join('\n')}`).join('\n\n') + '\n';
  const map: MVSubtitleMap = {
    schema: 'mv-subtitle-map-v1', aspect_ratio: input.aspect_ratio, fps,
    source_srt_sha256: input.srt_sha256, aligned_master_sha256: input.aligned_master_sha256,
    window: { start_frame: input.window.start_frame, end_frame: input.window.end_frame },
    style_id: style.style_id, ass_sha256: sha256(ass), srt_sha256: sha256(srt),
    cues: rows.map((row, i) => ({ srt_index: row.cue.index, text: row.cue.text, display_text: row.parts.join('\n'), srt_start_sample: row.cue.start_sample, srt_end_sample: row.cue.end_sample, held_end_sample: row.heldEnd, clip_start_frame: frames[i]!.start, clip_end_frame: frames[i]!.end })),
  };
  return { ass, srt, ass_sha256: map.ass_sha256, srt_sha256: map.srt_sha256, map };
}
