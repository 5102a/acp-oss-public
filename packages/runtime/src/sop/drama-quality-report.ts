import { SopSegmentsDocument, dramaSubtitleText } from "@acp/contract/sop";
import { checkP1DramaQuality, spokenCharacterCount } from "../features/autopilot/drama/p1-shape.ts";

/**
 * The delivery-side evidence of one qualified short drama (schema `drama-quality-report-v1`): a deterministic read of the accepted P1 (the segments the whole episode was generated
 * from), not a second review. It states the cut's shape (segments, length, frame, cast, lines), the pace its dialogue actually asks for, and the same quality problems the P1 gate
 * holds (`checkP1DramaQuality`), so a delivered episode carries why it counts as qualified — or exactly what still does not — next to the bytes.
 *
 * `formatDramaSrt` writes the same dialogue as a standard UTF-8 SRT: one cue per planned line, numbered from 1 across the whole episode, its window placed on the episode's
 * cumulative timeline (each segment starts where the previous one ended). Both are pure: no I/O, no clock, no model, and the input document is never modified. The D1 producer
 * (stage-producer.ts) attaches the report and the SRT's sha256 to the delivery manifest, so a reader holding the P1 bytes can reproduce both exactly.
 */
export const DRAMA_QUALITY_REPORT_SCHEMA = "drama-quality-report-v1" as const;

/** The frame a report names: the render config frozen into the graph (`SopStageProducerConfig.render_config`), or a segment's own delivery when none is passed. */
export interface DramaQualityReportRenderConfig { delivery: SopSegmentsDocument["segments"][number]["delivery"] }

export interface DramaQualityReport {
  schema: typeof DRAMA_QUALITY_REPORT_SCHEMA;
  segment_count: number;
  /** Planned length of the cut (the P1 grid's own durations), rounded to the millisecond. */
  total_duration_sec: number;
  fps: number;
  width: number;
  height: number;
  /** The delivery frame as its ratio; `custom` for a size that is neither 9:16 nor 16:9. */
  aspect: "16:9" | "9:16" | "custom";
  /** Distinct characters across the cut (an id in two segments counts once). */
  character_count: number;
  /** Planned lines, not cues: every `dialogue` entry of every segment. */
  dialogue_line_count: number;
  /** Fastest line in the cut, in spoken characters per second (empty = 0). */
  max_chars_per_sec: number;
  /** Spoken characters over the time the lines occupy, in spoken characters per second (empty = 0). */
  avg_chars_per_sec: number;
  /** The P1 quality gate's problems, unchanged (`checkP1DramaQuality`): empty = qualified. */
  p1_quality_issues: string[];
  qualified: boolean;
}

const round2 = (value: number): number => Math.round(value * 100) / 100;
const round3 = (value: number): number => Math.round(value * 1000) / 1000;

/** The ratio of a delivery size; `custom` for anything that is not the drama's 9:16 or 16:9 frame. */
export function dramaAspectOf(width: number, height: number): DramaQualityReport["aspect"] {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return "custom";
  if (width * 16 === height * 9) return "9:16";
  if (width * 9 === height * 16) return "16:9";
  return "custom";
}

/** One planned line's pace: spoken characters (tags and punctuation take no time) over its own window; null when the window is not a positive, finite interval. */
function linePace(line: { text: string; start_sec: number; end_sec: number }): { chars: number; window: number } | null {
  const start = Number(line.start_sec), end = Number(line.end_sec), window = end - start;
  if (!Number.isFinite(window) || window <= 0) return null;
  return { chars: spokenCharacterCount(String(line.text ?? "")), window };
}

/**
 * The quality report of an accepted P1 (`drama-quality-report-v1`). Pure and deterministic: the same document (and render config) always gives the same object, byte for byte.
 * `renderConfig` is the frame the graph froze; without it the document's own first segment names the frame (every segment of one P1 carries the same frozen config).
 */
export function buildDramaQualityReport(planning: SopSegmentsDocument, renderConfig?: DramaQualityReportRenderConfig): DramaQualityReport {
  const segments = planning.segments, delivery = renderConfig?.delivery ?? segments[0]?.delivery;
  if (!delivery) throw new Error("DRAMA_QUALITY_REPORT_FRAME_MISSING");
  const paces = segments.flatMap(segment => segment.dialogue).map(linePace).filter((pace): pace is { chars: number; window: number } => pace !== null);
  const spoken = paces.filter(pace => pace.chars > 0), spokenChars = spoken.reduce((sum, pace) => sum + pace.chars, 0), spokenWindow = spoken.reduce((sum, pace) => sum + pace.window, 0);
  const issues = checkP1DramaQuality(segments.map(segment => ({ id: segment.id, duration_sec: segment.duration_sec, dialogue: segment.dialogue })));
  return {
    schema: DRAMA_QUALITY_REPORT_SCHEMA,
    segment_count: segments.length,
    total_duration_sec: round3(segments.reduce((sum, segment) => sum + (Number.isFinite(segment.duration_sec) ? segment.duration_sec : 0), 0)),
    fps: delivery.fps, width: delivery.output_width, height: delivery.output_height, aspect: dramaAspectOf(delivery.output_width, delivery.output_height),
    character_count: new Set(segments.flatMap(segment => segment.characters)).size,
    dialogue_line_count: segments.reduce((sum, segment) => sum + segment.dialogue.length, 0),
    max_chars_per_sec: round2(spoken.reduce((max, pace) => Math.max(max, pace.chars / pace.window), 0)),
    avg_chars_per_sec: round2(spokenWindow > 0 ? spokenChars / spokenWindow : 0),
    p1_quality_issues: issues,
    qualified: issues.length === 0,
  };
}

/** `HH:MM:SS,mmm`, the SRT time stamp. */
export function dramaSrtTime(milliseconds: number): string {
  const total = Math.max(0, Math.round(milliseconds));
  const hours = Math.floor(total / 3_600_000), afterHours = total - hours * 3_600_000;
  const minutes = Math.floor(afterHours / 60_000), afterMinutes = afterHours - minutes * 60_000;
  const seconds = Math.floor(afterMinutes / 1000), millis = afterMinutes - seconds * 1000;
  return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")},${String(millis).padStart(3, "0")}`;
}

/**
 * The planned dialogue of an accepted P1 as a standard UTF-8 SRT: one cue per line, numbered from 1 across the episode, its window on the cumulative timeline (a segment's
 * line times start where the previous segment ended) and its text as it is shown (no `<d>` tags, no language marker). Cues come out in timeline order (a document that is not
 * sorted still gives a readable subtitle), a line with no spoken text or no positive window is not a cue, and a window that runs into the next cue's start is cut there rather
 * than letting two lines be shown at once. Empty when the cut has no lines. Pure.
 */
export function formatDramaSrt(planning: SopSegmentsDocument): string {
  const cues: Array<{ start: number; end: number; text: string }> = [];
  let offsetMs = 0;
  for (const segment of planning.segments) {
    for (const line of segment.dialogue) {
      const text = dramaSubtitleText(String(line.text ?? ""));
      const start = Number(line.start_sec), end = Number(line.end_sec);
      if (!text || !Number.isFinite(start) || !Number.isFinite(end)) continue;
      const from = offsetMs + Math.round(start * 1000), to = offsetMs + Math.round(end * 1000);
      if (!(to > from)) continue;
      cues.push({ start: Math.max(0, from), end: to, text });
    }
    if (Number.isFinite(segment.duration_sec) && segment.duration_sec > 0) offsetMs += Math.round(segment.duration_sec * 1000);
  }
  cues.sort((left, right) => left.start - right.start || left.end - right.end);
  const blocks: string[] = [];
  for (const [index, cue] of cues.entries()) {
    const next = cues[index + 1], end = next && next.start > cue.start ? Math.min(cue.end, next.start) : cue.end;
    if (!(end > cue.start)) continue;
    blocks.push(`${index + 1}\n${dramaSrtTime(cue.start)} --> ${dramaSrtTime(end)}\n${cue.text}`);
  }
  return blocks.length ? `${blocks.join("\n\n")}\n` : "";
}

/** How many cues an SRT text holds (the blank-line separated blocks); 0 for no text. */
export function countDramaSrtCues(srt: string): number {
  return srt.split(/\r?\n\s*\r?\n/).filter(block => block.trim()).length;
}
