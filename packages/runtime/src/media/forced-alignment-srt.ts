/** Deterministic formatting of model-produced timings. This does not perform ASR,
 * prove source ownership, or certify lyric accuracy; callers must retain those receipts. */
export interface AlignedWord {
  text: string;
  start_sec: number;
  end_sec: number;
}

export interface AlignedCue extends AlignedWord {
  first_word_index: number;
  last_word_index: number;
}

export interface ForcedAlignmentSubtitle {
  words: AlignedWord[];
  cues: AlignedCue[];
  srt: string;
  timing_precision: "model_forced_alignment";
  requires_review: true;
}

const compact = (value: string) => value.normalize("NFKC").replace(/[\p{P}\s]/gu, "");
const invalidText = /[\x00-\x1f\x7f]/u;
const decimal = /^\d+(?:\.\d+)?$/u;
const punctuationEnd = /[。！？!?；;，,：:]$/u;

function joinWords(left: string, right: string): string {
  return left + (/[\p{Script=Latin}\d]$/u.test(left) && /^[\p{Script=Latin}\d]/u.test(right) ? " " : "") + right;
}

function timestamp(seconds: number): string {
  const ms = Math.round(seconds * 1000);
  return [Math.floor(ms / 3_600_000), Math.floor(ms / 60_000) % 60, Math.floor(ms / 1000) % 60]
    .map(value => String(value).padStart(2, "0")).join(":") + "," + String(ms % 1000).padStart(3, "0");
}

/** Qwen3ForcedAlign timestamps are text<TAB>start<TAB>end, in seconds.
 * Reject malformed/partial timing data instead of interpolating or repairing it. */
export function forcedAlignmentToSrt(input: {
  timestamps_tsv: string;
  recognized_text: string;
  duration_sec: number;
  max_chars?: number;
  split_gap_sec?: number;
}): ForcedAlignmentSubtitle {
  const maxChars = input.max_chars ?? 16;
  const splitGap = input.split_gap_sec ?? 0.75;
  if (!Number.isFinite(input.duration_sec) || input.duration_sec <= 0 || input.duration_sec >= 360_000) throw new Error("Invalid source duration");
  if (!Number.isInteger(maxChars) || maxChars < 4 || maxChars > 80 || !Number.isFinite(splitGap) || splitGap < 0 || splitGap > 10) throw new Error("Invalid subtitle grouping options");
  if (typeof input.recognized_text !== "string" || !compact(input.recognized_text) || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(input.recognized_text)) throw new Error("Missing or invalid recognized text");
  if (typeof input.timestamps_tsv !== "string" || input.timestamps_tsv.length > 4 * 1024 * 1024) throw new Error("Invalid timing document");
  const lines = input.timestamps_tsv.replace(/\r\n/g, "\n").replace(/\n$/u, "").split("\n");
  if (lines.length > 100_000) throw new Error("Too many alignment rows");
  const words: AlignedWord[] = [];
  for (const [index, line] of lines.entries()) {
    const parts = line.split("\t");
    if (parts.length !== 3 || !parts[0]?.trim() || invalidText.test(parts[0]) || !decimal.test(parts[1]!) || !decimal.test(parts[2]!)) throw new Error(`Invalid alignment row ${index + 1}`);
    let start = Number(parts[1]);
    const end = Number(parts[2]);
    // Independent millisecond rounding can overlap adjacent tokens by 1 ms.
    const previousEnd = words.at(-1)?.end_sec;
    if (previousEnd !== undefined && start < previousEnd && previousEnd - start <= 0.001 + Number.EPSILON * Math.max(1, previousEnd)) start = previousEnd;
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start || Math.round(end * 1000) <= Math.round(start * 1000)) throw new Error(`Invalid alignment interval ${index + 1}`);
    // The upstream node rounds times to three decimals; tolerate only that rounding.
    if (end > input.duration_sec + 0.0005 || (words.length && start < words.at(-1)!.end_sec)) throw new Error(`Out-of-range or overlapping alignment row ${index + 1}`);
    words.push({ text: parts[0].trim(), start_sec: start, end_sec: end });
  }
  if (!words.length || compact(words.map(word => word.text).join("")) !== compact(input.recognized_text)) throw new Error("Alignment does not cover the actual recognized text");

  const cues: AlignedCue[] = [];
  for (const [index, word] of words.entries()) {
    const previous = cues.at(-1);
    const joined = previous ? joinWords(previous.text, word.text) : word.text;
    if (!previous || word.start_sec - previous.end_sec > splitGap || punctuationEnd.test(previous.text) || [...joined].length > maxChars) {
      cues.push({ ...word, first_word_index: index, last_word_index: index });
    } else {
      previous.text = joined;
      previous.end_sec = word.end_sec;
      previous.last_word_index = index;
    }
  }
  const srt = cues.map((cue, index) => `${index + 1}\n${timestamp(cue.start_sec)} --> ${timestamp(cue.end_sec)}\n${cue.text}\n`).join("\n");
  return { words, cues, srt, timing_precision: "model_forced_alignment", requires_review: true };
}
