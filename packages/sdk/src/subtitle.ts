import type { DialogueLine } from "@acp/contract";

/**
 * v0.3 Increment C — pure subtitle timing + SRT/ASS rendering.
 *
 * Timing is AUTHORITATIVE from the produced TTS audio durations and the script
 * dialogue order. We never run ASR: each segment's real rendered duration is
 * placed end-to-end (with a small inter-line gap) to derive start/end.
 */

export interface TimedSegment {
  speaker: string;
  text: string;
  voice_profile: string;
  /** Real rendered duration of this line's TTS audio, in seconds. */
  duration_sec: number;
}

const GAP = 0.12; // seconds between consecutive spoken lines

/** Lay dialogue lines on a shared timeline from their real audio durations. */
export function layoutDialogueTimings(segments: TimedSegment[]): DialogueLine[] {
  let cursor = 0;
  return segments.map((s) => {
    const start = cursor;
    const end = start + s.duration_sec;
    cursor = end + GAP;
    return {
      speaker: s.speaker,
      text: s.text,
      voice_profile: s.voice_profile,
      start_sec: round2(start),
      end_sec: round2(end),
    };
  });
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function srtTime(t: number): string {
  const ms = Math.round(t * 1000);
  const hh = Math.floor(ms / 3_600_000);
  const mm = Math.floor((ms % 3_600_000) / 60_000);
  const ss = Math.floor((ms % 60_000) / 1000);
  const mmm = ms % 1000;
  return `${pad(hh, 2)}:${pad(mm, 2)}:${pad(ss, 2)},${pad(mmm, 3)}`;
}

function assTime(t: number): string {
  const ms = Math.round(t * 1000);
  const hh = Math.floor(ms / 3_600_000);
  const mm = Math.floor((ms % 3_600_000) / 60_000);
  const ss = Math.floor((ms % 60_000) / 1000);
  const cs = Math.floor((ms % 1000) / 10);
  return `${pad(hh, 1)}:${pad(mm, 2)}:${pad(ss, 2)}.${pad(cs, 2)}`;
}

function pad(n: number, w: number): string {
  return String(n).padStart(w, "0");
}

export function toSrt(lines: DialogueLine[]): string {
  return lines
    .map((l, i) => `${i + 1}\n${srtTime(l.start_sec)} --> ${srtTime(l.end_sec)}\n${l.text}\n`)
    .join("\n");
}

export function toAss(lines: DialogueLine[], opts: { width: number; height: number; safeAreaFraction?: number }): string {
  const marginV = Math.round(opts.height * (opts.safeAreaFraction ?? 0.08));
  const header = [
    "[Script Info]",
    "ScriptType: v4.00+",
    `PlayResX: ${opts.width}`,
    `PlayResY: ${opts.height}`,
    "",
    "[V4+ Styles]",
    "Format: Name, Fontname, Fontsize, PrimaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
    `Style: Default,Arial,48,&H00FFFFFF,&H00000000,&H64000000,0,0,0,0,100,100,0,0,1,2,0,2,40,40,${marginV},1`,
    "",
    "[Events]",
    "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
  ].join("\n");
  const body = lines
    .map((l) => `Dialogue: 0,${assTime(l.start_sec)},${assTime(l.end_sec)},Default,${l.speaker},0,0,0,,${l.text}`)
    .join("\n");
  return `${header}\n${body}\n`;
}
