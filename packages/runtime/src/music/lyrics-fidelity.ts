import { LyricsDocument, PlatformError } from "@acp/contract";

export const normalizeLyricsText = (text: string): string => text.normalize("NFKC").replace(/[\p{P}\p{Z}\s]/gu, "");

/** Rule v2: removes "[听不清]"-style marker tokens (the caller's marker grammar) from an observation so the characters the recognizer could
 *  not hear stay unmatched in the diff. `boundaries[i]` is the count of normalized characters before the i-th marker in the stripped text. */
export function stripUnclearMarkers(text: string, pattern: RegExp): { text: string; boundaries: number[] } {
  const global = new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`);
  const boundaries: number[] = [];
  let kept = "", last = 0, count = 0;
  for (const match of text.matchAll(global)) {
    const segment = text.slice(last, match.index);
    kept += segment; count += Array.from(normalizeLyricsText(segment)).length; boundaries.push(count); last = match.index + match[0].length;
  }
  return { text: kept + text.slice(last), boundaries };
}

/** The v1 comparison, unchanged: same keys and values as before the v2 rule existed. */
export function compareLyrics(document: LyricsDocument, observed: string) {
  const { unclear_lines: _unclear, ...result } = compareLyricsDetailed(document, observed);
  return result;
}

/** Ordered Unicode character alignment. Punctuation/spacing alone may match; no word or homophone substitutions.
 *  `unclearBoundaries` (positions of removed markers, see stripUnclearMarkers) are located through the alignment: the lines owning the deletions
 *  (unheard expected characters) at that boundary, else the line of the nearest aligned observed character. */
export function compareLyricsDetailed(document: LyricsDocument, observed: string, unclearBoundaries: readonly number[] = []) {
  const parsed = LyricsDocument.parse(document);
  const lines = parsed.sections.flatMap(section => section.lines.map(line => ({ section_id: section.section_id, line_id: line.line_id,
    expected_text: line.text, normalized_expected: normalizeLyricsText(line.text), observed_text: "", matched_characters: 0,
    expected_characters: Array.from(normalizeLyricsText(line.text)).length, coverage: 0, exact: false }))).filter(line => line.expected_characters > 0);
  const expected = lines.flatMap((line, owner) => Array.from(line.normalized_expected).map(char => ({ char, owner }))), actual = Array.from(normalizeLyricsText(observed));
  if (expected.length > 8000 || actual.length > 8000 || (expected.length + 1) * (actual.length + 1) > 16_000_000) throw new PlatformError("VALIDATION_FAILED", "歌词对齐超过可验证长度", "分段建立明确歌词文档，不截断观察文本。", 422);
  const width = actual.length + 1, distances = new Uint16Array((expected.length + 1) * width);
  for (let i = 0; i <= expected.length; i++) distances[i * width] = i;
  for (let j = 0; j <= actual.length; j++) distances[j] = j;
  for (let i = 1; i <= expected.length; i++) for (let j = 1; j <= actual.length; j++) distances[i * width + j] = Math.min(distances[(i - 1) * width + j - 1]! + Number(expected[i - 1]!.char !== actual[j - 1]), distances[(i - 1) * width + j]! + 1, distances[i * width + j - 1]! + 1);
  const alignment: { kind: "match" | "replace" | "delete" | "insert"; expected: string; observed: string; expected_index: number; observed_index: number; owner: number }[] = [];
  let i = expected.length, j = actual.length;
  while (i || j) {
    const owner = expected[Math.max(0, Math.min(i - 1, expected.length - 1))]?.owner ?? 0;
    if (i && j && distances[i * width + j] === distances[(i - 1) * width + j - 1]! + Number(expected[i - 1]!.char !== actual[j - 1])) { alignment.push({ kind: expected[i - 1]!.char === actual[j - 1] ? "match" : "replace", expected: expected[i - 1]!.char, observed: actual[j - 1]!, expected_index: i - 1, observed_index: j - 1, owner }); i--; j--; }
    else if (i && distances[i * width + j] === distances[(i - 1) * width + j]! + 1) { alignment.push({ kind: "delete", expected: expected[i - 1]!.char, observed: "", expected_index: i - 1, observed_index: j, owner }); i--; }
    else { alignment.push({ kind: "insert", expected: "", observed: actual[j - 1]!, expected_index: i, observed_index: j - 1, owner }); j--; }
  }
  const edits = alignment.reverse().flatMap(item => {
    const line = lines[item.owner]; if (!line) return [];
    line.observed_text += item.observed; if (item.kind === "match") line.matched_characters++;
    return item.kind === "match" ? [] : [{ kind: item.kind, expected: item.expected, observed: item.observed, expected_index: item.expected_index, observed_index: item.observed_index, section_id: line.section_id, line_id: line.line_id }];
  });
  lines.forEach(line => { line.coverage = line.matched_characters / line.expected_characters; line.exact = line.normalized_expected === line.observed_text; });
  const flagged = new Set<number>();
  for (const boundary of unclearBoundaries) {
    let owners = alignment.filter(step => step.kind === "delete" && step.observed_index === boundary).map(step => step.owner);
    if (!owners.length) {
      const near = alignment.find(step => step.kind !== "delete" && step.observed_index === boundary - 1) ?? alignment.find(step => step.kind !== "delete" && step.observed_index === boundary);
      if (near) owners = [near.owner];
    }
    owners.forEach(owner => flagged.add(owner));
  }
  const unclear_lines = [...flagged].sort((a, b) => a - b).flatMap(owner => { const line = lines[owner]; return line ? [{ line_id: line.line_id, section_id: line.section_id, expected_text: line.expected_text, observed_text: line.observed_text }] : []; });
  return { normalized_observed: actual.join(""), exact: expected.length > 0 && expected.length === actual.length && distances[expected.length * width + actual.length] === 0,
    edit_distance: distances[expected.length * width + actual.length]!, edits, lines, unclear_lines };
}
