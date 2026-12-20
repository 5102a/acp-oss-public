/** Display-only derivation. Recognition text and real timing evidence stay intact. */
export function prepareSubtitleDisplay(source: string) {
  if (typeof source !== "string" || !source.trim() || source.length > 4 * 1024 * 1024) throw new Error("Invalid SRT source");
  const blocks = source.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").trim().split(/\n{2,}/);
  let previousEnd = -1;
  const time = (v: string) => {
    const m = /^(\d{2}):(\d{2}):(\d{2}),(\d{3})$/.exec(v);
    if (!m || Number(m[2]) > 59 || Number(m[3]) > 59) throw new Error("Invalid SRT timecode");
    return Number(m[1]) * 3600000 + Number(m[2]) * 60000 + Number(m[3]) * 1000 + Number(m[4]);
  };
  const cues = blocks.map((block, i) => {
    const [index, timeline, ...lines] = block.split("\n");
    if (index !== String(i + 1) || !timeline || !lines.length) throw new Error("Invalid SRT cue");
    const match = /^(\d{2}:\d{2}:\d{2},\d{3}) --> (\d{2}:\d{2}:\d{2},\d{3})$/.exec(timeline);
    if (!match) throw new Error("Invalid SRT timecode");
    const start = time(match[1]!), end = time(match[2]!);
    if (end <= start || start < previousEnd) throw new Error("Overlapping or zero-length SRT cue");
    previousEnd = end;
    const original = lines.join("\n").trimEnd();
    // The final punctuation of the cue is omitted. Punctuation within the
    // sentence, including before an internal line break, remains unchanged.
    const display = original.replace(/[，。！？；：、,.!?;:…]+$/u, "");
    if (!display.trim()) throw new Error("Empty displayed subtitle");
    return { index: i + 1, timeline, start_ms: start, end_ms: end, source_text: original, display_text: display };
  });
  return { srt: cues.map(c => `${c.index}\n${c.timeline}\n${c.display_text}\n`).join("\n") + "\n", cues,
    transformation: "omit_cue_ending_sentence_punctuation" as const, timestamps_changed: false as const, recognition_text_changed: false as const };
}
