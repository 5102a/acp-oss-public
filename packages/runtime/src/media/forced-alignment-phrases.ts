/** Actual token intervals may contain zero-duration words. Preserve that defect
 * in the ledger and group by recognized punctuation; never assign word times. */
export function groupRawAlignmentPhrases(input: { timestamps_tsv: string; recognized_text: string; duration_sec: number }) {
  const compact = (s: string) => s.normalize("NFKC").replace(/[\p{P}\s]/gu, "");
  if (!Number.isFinite(input.duration_sec) || input.duration_sec <= 0 || !compact(input.recognized_text) || input.timestamps_tsv.length > 4 * 1024 * 1024) throw new Error("Invalid phrase alignment input");
  const rows = input.timestamps_tsv.replace(/\r\n/g, "\n").replace(/\n$/u, "").split("\n").map((line, index) => {
    const p = line.split("\t");
    if (p.length !== 3 || !p[0]?.trim() || /[\x00-\x1f\x7f]/u.test(p[0]) || !/^\d+(?:\.\d+)?$/u.test(p[1]!) || !/^\d+(?:\.\d+)?$/u.test(p[2]!)) throw new Error("Invalid raw alignment row");
    const start = Number(p[1]), end = Number(p[2]);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end < start || end > input.duration_sec + 0.0005) throw new Error("Raw alignment bounds invalid");
    return { text: p[0]!.trim(), start_sec: start, end_sec: end, original_word_index: index, zero_duration: end === start };
  });
  if (compact(rows.map(r => r.text).join("")) !== compact(input.recognized_text)) throw new Error("Raw alignment does not cover actual recognized text");
  for (let i = 1; i < rows.length; i++) if (rows[i]!.start_sec < rows[i - 1]!.end_sec) throw new Error("Raw alignment intervals overlap");
  const punctuation = new Map<number, string>(); let units = 0;
  for (const char of input.recognized_text) { if (/\p{P}/u.test(char)) punctuation.set(units, (punctuation.get(units) ?? "") + char); else units += [...compact(char)].length; }
  const phrases: Array<{ text: string; start_sec: number; end_sec: number; first_word_index: number; last_word_index: number }> = [];
  let text = "", first = 0, position = 0;
  for (const [index, row] of rows.entries()) {
    text += row.text; position += [...compact(row.text)].length;
    const mark = punctuation.get(position) ?? ""; if (mark && !/\p{P}$/u.test(text)) text += mark;
    if (/[。！？!?；;，,：:]/u.test(mark) || index === rows.length - 1) {
      const start = rows[first]!.start_sec, end = row.end_sec;
      if (end <= start || Math.round(end * 1000) <= Math.round(start * 1000)) throw new Error("Entire recognized phrase has zero duration");
      phrases.push({ text, start_sec: start, end_sec: end, first_word_index: first, last_word_index: index }); first = index + 1; text = "";
    }
  }
  return { timestamps_tsv: phrases.map(p => `${p.text}\t${p.start_sec.toFixed(6)}\t${p.end_sec.toFixed(6)}`).join("\n"), phrases, raw_words: rows, zero_duration_word_indices: rows.filter(r => r.zero_duration).map(r => r.original_word_index), timing_precision: "phrase_grouped" as const, requires_review: true as const, strict_word_alignment_passed: !rows.some(r => r.zero_duration) };
}
