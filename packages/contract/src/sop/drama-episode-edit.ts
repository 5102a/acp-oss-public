import { z } from "zod";

/**
 * The edit E1 applies to a drama episode (user 2026-11-15: every final cut includes an editing stage — transitions, subtitles and sound, not only salvage).
 *
 * The drama grid has no head or tail handles and E1 must deliver the frozen frame count (drama-grid.ts), so every effect works in place:
 * - where the scene changes (`scene_id` differs) the picture dips to black inside the two segments: the last frames of the outgoing segment fade out and the first frames
 *   of the incoming one fade in; nothing overlaps and nothing is shortened. Other cuts stay hard cuts (restrained transitions, user 2026-11-15);
 * - the episode opens straight on the picture (its first frame is the cover on the short-video platforms and the platform's own poster) and fades out to black;
 * - every cut gets a few milliseconds of audio fade against clicks, the ending a longer one, and the whole track is brought to one loudness;
 * - dialogue subtitles come from the planned lines of P1 at their planned times (the drama has no measured line timing yet), long lines split into several cues.
 * Pure: no I/O, no clock. The Runtime renders it (`packages/runtime/src/sop/episode-edit-render.ts`) and records the result in the E1 contract as `edit`.
 */
export const DRAMA_EPISODE_EDIT_SCHEMA = "drama-episode-edit-v1" as const;
export const DRAMA_EPISODE_EDIT = {
  /** Frames faded on each side of a scene change (1/3 s at 24 fps); never more than a quarter of either segment. */
  scene_fade_frames: 8,
  /** None: the first frame is the cover (short-video platforms, the platform's own poster) and the first second carries the hook, so the episode opens on the picture. */
  open_fade_frames: 0,
  close_fade_frames: 16,
  cut_audio_fade_ms: 30,
  open_audio_fade_ms: 30,
  close_audio_fade_ms: 500,
  /** The platform's mastering default (`tool.audio.master`, the comic-short recipe). */
  loudness: { integrated_lufs: -16, true_peak_db: -1.5, range_lu: 11 },
  /**
   * A plain readable system-font look above the short-video bottom band. Every cue is one line: `line_width` is the renderer's safe box on the
   * 1080-wide 9:16 canvas (1080 - 2 x margin_lr), and longer lines are split into several cues, each shown for its share of the line's time.
   */
  subtitles: { style_id: "clean", font_id: "yahei", font_family: "Microsoft YaHei", font_size: 64, letter_spacing: 4, margin_lr: 100, line_width: 880 },
  /** A short line stays up at least this long when the next line and the episode leave room (1/2 s at 24 fps). */
  cue_min_frames: 12,
} as const;

const Id = z.string().min(1).max(300);
const Sha = z.string().regex(/^[a-f0-9]{64}$/);
const Frame = z.number().int().nonnegative();

export const DramaEpisodeEditCue = z.object({
  segment_id: Id, speaker: z.string().min(1).max(100), text: z.string().min(1).max(200),
  /** Episode frames: shown from `start_frame` up to, not including, `end_frame`. */
  start_frame: Frame, end_frame: z.number().int().positive(),
}).strict();
export type DramaEpisodeEditCue = z.infer<typeof DramaEpisodeEditCue>;

export const DramaEpisodeEditTransition = z.object({
  before_segment_id: Id, after_segment_id: Id,
  /** The episode frame the incoming segment starts at. */
  at_frame: z.number().int().positive(),
  kind: z.enum(["cut", "fade_black"]),
  /** Frames faded on each side of the cut (0 for a hard cut). */
  fade_frames: Frame,
  reason: z.enum(["same_scene", "scene_change", "segment_too_short"]),
}).strict();
export type DramaEpisodeEditTransition = z.infer<typeof DramaEpisodeEditTransition>;

export const DramaEpisodeEdit = z.object({
  schema: z.literal(DRAMA_EPISODE_EDIT_SCHEMA),
  fps: z.number().positive(), delivery_frames: z.number().int().positive(),
  open_fade_frames: Frame, close_fade_frames: Frame,
  transitions: z.array(DramaEpisodeEditTransition).max(100),
  subtitles: z.object({
    /** `burned`: the cues are in the picture; `none`: the episode has no dialogue line; `skipped`: lines exist but could not be rendered (`reason` says why). */
    state: z.enum(["burned", "none", "skipped"]),
    reason: z.string().max(500).nullable(),
    style_id: z.string().min(1), font_id: z.string().min(1), font_sha256: Sha.nullable(), font_size: z.number().positive(),
    /** The cues as planned (the burned text drops trailing sentence punctuation, the renderer's rule). */
    cues: z.array(DramaEpisodeEditCue).max(2000),
    ass_sha256: Sha.nullable(),
  }).strict(),
  audio: z.object({
    cut_fade_ms: z.number().nonnegative(), open_fade_ms: z.number().nonnegative(), close_fade_ms: z.number().nonnegative(),
    loudness: z.object({
      target_lufs: z.number(), target_true_peak_db: z.number(), target_range_lu: z.number(),
      measured_input_lufs: z.number().nullable(), measured_input_true_peak_db: z.number().nullable(),
      normalized: z.boolean(), reason: z.string().max(300).nullable(),
    }).strict(),
  }).strict(),
}).strict();
export type DramaEpisodeEdit = z.infer<typeof DramaEpisodeEdit>;

export interface DramaEditSegment {
  id: string; scene_id: string;
  /** The frames E1 delivers from this segment (the last one may be one frame short of its planned length). */
  frames: number;
  dialogue: ReadonlyArray<{ speaker: string; text: string; start_sec: number; end_sec: number }>;
}
export interface DramaEpisodeEditPlan {
  fps: number; delivery_frames: number; open_fade_frames: number; close_fade_frames: number;
  transitions: DramaEpisodeEditTransition[];
  /** Per segment, in order: frames faded in at its start and out at its end (the scene dips plus the opening and closing fades). */
  segment_fades: Array<{ segment_id: string; fade_in_frames: number; fade_out_frames: number }>;
  cues: DramaEpisodeEditCue[];
}

/** A planned line as it is shown: no `<d>` tags, no leading language marker (`[Chinese]`), no ASS control characters, single spaces. */
export function dramaSubtitleText(text: string): string {
  return text.replace(/<\/?d>/giu, " ").replace(/^\s*\[[^\]\n]{1,24}\]\s*/u, "").replace(/[{}\\]/gu, "").replace(/\s+/gu, " ").trim();
}

/**
 * The width the subtitle renderer gives a line, in canvas pixels (`lineWidth` of packages/runtime/src/features/video/media/mv-subtitles.ts): Latin-1 characters 0.55 em,
 * every other character 1 em, letter spacing between characters.
 */
export function dramaCueWidth(text: string): number {
  const { font_size, letter_spacing } = DRAMA_EPISODE_EDIT.subtitles, chars = [...text];
  return chars.reduce((sum, c) => sum + (c.codePointAt(0)! <= 0xff ? font_size * 0.55 : font_size) + letter_spacing, 0) - (chars.length ? letter_spacing : 0);
}

const BREAK = /[，,、。！!？?；;：:…\s]/u;
const LEADING_PUNCTUATION = /[，,、。！!？?；;：:…]/u;
const LATIN = /[A-Za-z0-9]/u;
/**
 * A line in parts that each fit on one subtitle line: as few parts as the width needs, of about even width, cut after punctuation or a space when one is near,
 * otherwise where no Latin word is cut and no part starts with punctuation, otherwise at the even share.
 */
export function splitCueText(text: string, maxWidth: number = DRAMA_EPISODE_EDIT.subtitles.line_width): string[] {
  const chars = [...text.trim()], parts: string[] = [];
  const width = (from: number, to: number) => dramaCueWidth(chars.slice(from, to).join("").trim());
  let from = 0;
  while (from < chars.length && width(from, chars.length) > maxWidth) {
    const count = Math.ceil(width(from, chars.length) / maxWidth), share = width(from, chars.length) / count;
    // `limit`: the furthest cut that still fits one line; `ideal`: the furthest cut within an even share of what is left.
    let limit = from + 1, ideal = from + 1;
    while (limit < chars.length && width(from, limit + 1) <= maxWidth) limit++;
    while (ideal < limit && width(from, ideal + 1) <= share) ideal++;
    const slack = Math.max(1, Math.floor((limit - from) / 4));
    const near = (test: (cut: number) => boolean): number | null => {
      for (let d = 0; d <= slack; d++) for (const cut of [ideal - d, ideal + d]) if (cut > from && cut <= limit && test(cut)) return cut;
      return null;
    };
    const cut = near(cut => BREAK.test(chars[cut - 1]!))
      ?? near(cut => !(LATIN.test(chars[cut - 1]!) && LATIN.test(chars[cut] ?? "")) && !LEADING_PUNCTUATION.test(chars[cut] ?? ""))
      ?? ideal;
    const part = chars.slice(from, cut).join("").trim();
    if (part) parts.push(part);
    from = cut;
  }
  const last = chars.slice(from).join("").trim();
  if (last) parts.push(last);
  return parts;
}

const quarter = (frames: number): number => Math.floor(frames / 4);

/** The transitions, fades and dialogue cues of one episode; `segments` are in delivery order with the frames E1 takes from each. */
export function planDramaEpisodeEdit(segments: readonly DramaEditSegment[], fps: number): DramaEpisodeEditPlan {
  if (!segments.length) throw new Error("DRAMA_EDIT_NO_SEGMENTS");
  if (!Number.isFinite(fps) || fps <= 0) throw new Error("DRAMA_EDIT_FPS_INVALID");
  if (segments.some(segment => !Number.isInteger(segment.frames) || segment.frames < 1)) throw new Error("DRAMA_EDIT_FRAMES_INVALID");
  const offsets: number[] = [];
  let total = 0;
  for (const segment of segments) { offsets.push(total); total += segment.frames; }
  const fades = segments.map(segment => ({ segment_id: segment.id, fade_in_frames: 0, fade_out_frames: 0 }));
  const transitions: DramaEpisodeEditTransition[] = segments.slice(1).map((segment, k) => {
    const before = segments[k]!, change = before.scene_id !== segment.scene_id;
    const frames = change ? Math.min(DRAMA_EPISODE_EDIT.scene_fade_frames, quarter(before.frames), quarter(segment.frames)) : 0;
    if (frames > 0) { fades[k]!.fade_out_frames = frames; fades[k + 1]!.fade_in_frames = frames; }
    return { before_segment_id: before.id, after_segment_id: segment.id, at_frame: offsets[k + 1]!, kind: frames > 0 ? "fade_black" : "cut", fade_frames: frames,
      reason: !change ? "same_scene" : frames > 0 ? "scene_change" : "segment_too_short" };
  });
  const open = Math.min(DRAMA_EPISODE_EDIT.open_fade_frames, quarter(segments[0]!.frames));
  const close = Math.min(DRAMA_EPISODE_EDIT.close_fade_frames, quarter(segments.at(-1)!.frames));
  fades[0]!.fade_in_frames = open;
  fades.at(-1)!.fade_out_frames = close;

  const cues: DramaEpisodeEditCue[] = [];
  segments.forEach((segment, i) => {
    const first = offsets[i]!, last = first + segment.frames;
    for (const line of segment.dialogue) {
      const text = typeof line.text === "string" ? dramaSubtitleText(line.text) : "";
      if (!text || !Number.isFinite(line.start_sec) || !Number.isFinite(line.end_sec)) continue;
      const start = Math.min(Math.max(first + Math.round(line.start_sec * fps), first), last), end = Math.min(last, first + Math.round(line.end_sec * fps));
      if (end <= start) continue;
      const speaker = String(line.speaker ?? "").trim().slice(0, 100) || "-";
      const pieces = splitCueText(text), weights = pieces.map(piece => [...piece].length), sum = weights.reduce((a, b) => a + b, 0);
      let at = start, seen = 0;
      pieces.forEach((piece, k) => {
        seen += weights[k]!;
        const to = k === pieces.length - 1 ? end : start + Math.round(((end - start) * seen) / sum);
        if (to > at) cues.push({ segment_id: segment.id, speaker, text: piece.slice(0, 200), start_frame: at, end_frame: to });
        at = Math.max(at, to);
      });
    }
  });
  // One line at a time, never on frame 0 (the subtitle renderer's rule): an overlapping line ends where the next begins, a line left with nothing is dropped,
  // and a short line is held up to cue_min_frames when the next line and the episode leave room.
  cues.sort((a, b) => a.start_frame - b.start_frame || a.end_frame - b.end_frame);
  for (const cue of cues) cue.start_frame = Math.max(cue.start_frame, 1);
  cues.forEach((cue, k) => { const next = cues[k + 1]; if (next && cue.end_frame > next.start_frame) cue.end_frame = next.start_frame; });
  const shown = cues.filter(cue => cue.end_frame > cue.start_frame);
  shown.forEach((cue, k) => {
    const limit = Math.min(shown[k + 1]?.start_frame ?? total, total);
    if (cue.end_frame - cue.start_frame < DRAMA_EPISODE_EDIT.cue_min_frames) cue.end_frame = Math.max(cue.end_frame, Math.min(cue.start_frame + DRAMA_EPISODE_EDIT.cue_min_frames, limit));
  });
  return { fps, delivery_frames: total, open_fade_frames: open, close_fade_frames: close, transitions, segment_fades: fades, cues: shown };
}
