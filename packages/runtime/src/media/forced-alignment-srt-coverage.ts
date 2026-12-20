import { forcedAlignmentToSrt, type ForcedAlignmentSubtitle } from "./forced-alignment-srt.ts";

/** Merge actual model alignment over contiguous native PCM windows. Full source
 * coverage is distinct from lyric accuracy; the result still requires review. */
export function coveredForcedAlignmentsToSrt(input: {
  total_samples: number;
  sample_rate: number;
  segments: Array<{
    source_start_sample: number;
    source_end_sample_exclusive: number;
    timestamps_tsv: string;
    recognized_text: string;
  }>;
}): ForcedAlignmentSubtitle & { source_sample_coverage: "complete_contiguous" } {
  if (!Number.isSafeInteger(input.total_samples) || input.total_samples <= 0 ||
      !Number.isSafeInteger(input.sample_rate) || input.sample_rate < 8000 || input.sample_rate > 192000 ||
      !Array.isArray(input.segments) || !input.segments.length || input.segments.length > 1000) throw new Error("Invalid native audio coverage");
  let endSample = 0;
  const globalRows: string[] = [];
  const texts: string[] = [];
  for (const segment of input.segments) {
    const start = segment.source_start_sample, end = segment.source_end_sample_exclusive;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start !== endSample || end <= start || end > input.total_samples) throw new Error("Audio windows contain gap, overlap or invalid bounds");
    const actual = forcedAlignmentToSrt({ timestamps_tsv: segment.timestamps_tsv, recognized_text: segment.recognized_text, duration_sec: (end - start) / input.sample_rate });
    const offset = start / input.sample_rate;
    // Restore punctuation only at existing model token boundaries. Never divide
    // a token interval to manufacture a new lyric sentence boundary.
    const punctuation = new Map<number, string>();
    let recognizedUnits = 0;
    for (const character of segment.recognized_text) {
      if (/\p{P}/u.test(character)) punctuation.set(recognizedUnits, (punctuation.get(recognizedUnits) ?? "") + character);
      else recognizedUnits += [...character.normalize("NFKC").replace(/[\p{P}\s]/gu, "")].length;
    }
    let modelUnits = 0;
    for (const word of actual.words) {
      modelUnits += [...word.text.normalize("NFKC").replace(/[\p{P}\s]/gu, "")].length;
      const suffix = /\p{P}$/u.test(word.text) ? "" : (punctuation.get(modelUnits) ?? "");
      globalRows.push(`${word.text}${suffix}\t${(offset + word.start_sec).toFixed(6)}\t${(offset + word.end_sec).toFixed(6)}`);
    }
    texts.push(segment.recognized_text);
    endSample = end;
  }
  if (endSample !== input.total_samples) throw new Error("Audio source tail was not covered");
  return { ...forcedAlignmentToSrt({ timestamps_tsv: globalRows.join("\n"), recognized_text: texts.join("\n"), duration_sec: input.total_samples / input.sample_rate }), source_sample_coverage: "complete_contiguous" };
}
