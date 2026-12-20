/** YuE2 diction lint (2026-10-18): advisory warnings for the sung-line patterns that the two 《拓片》 renders proved costly (Skill reference
 *  lyrics-craft-and-yue2-format.md §2.5). Readings come from the frozen lyrics-intelligibility-v3 converter, so the lint and the gate hear the
 *  same syllables. Only the mechanically checkable patterns are covered, calibrated on the 《拓片》 v1 lyrics (every line misheard or swallowed in
 *  the first render is flagged; its final lyrics flag no line-final word):
 *  - long_line: at a slow tempo (BPM <= 80) a line over 8 sung syllables gets compressed into its neighbour or dropped. Skipped without a BPM.
 *  - isolated_closed_final: a line ending in a one-syllable word with a closed vowel (i/u/ü) right after 的/得/地/之 is swallowed (「刻得最深的字」).
 *  Similar-initial density, unusual collocations and near initials (扑/抚) are left to the reviewer: the §2.5 initial groups did not flag any of
 *  the misheard 《拓片》 lines, so no mechanical rule is claimed for them. Warnings never block a render; they are not an audio measurement. */
import { syllableUnits } from "./lyrics-syllables.ts";

export const LYRICS_DICTION_SCHEMA = "yue2-lyrics-diction-lint-v1";
export const SLOW_BPM = 80, SLOW_MAX_SYLLABLES = 8;
const INITIAL = /^(zh|ch|sh|[bpmfdtnlgkhjqxrzcsyw])?([a-zêü]+)([0-4])$/u, CLOSED = new Set(["i", "u", "ü", "v"]), PARTICLES = new Set(["的", "得", "地", "之"]);
const LABEL = /^\[([^\[\]]+)\]$/u;

export type DictionWarning = { rule: "long_line" | "isolated_closed_final"; line: number; section: string | null; text: string; detail: string };
export type DictionReport = {
  schema: typeof LYRICS_DICTION_SCHEMA; bpm: number | null; bpm_source: "input" | "style" | null;
  checks: { long_line: "checked" | "skipped_not_slow" | "skipped_no_bpm"; isolated_closed_final: "checked" };
  sung_line_count: number; warnings: DictionWarning[]; blocking: false; audio_measurement: false;
};

/** The first "<n> BPM" / "BPM <n>" in a style prompt, when it is a plausible tempo. */
export function bpmFromStyle(style: string): number | null {
  const match = /(\d{2,3}(?:\.\d+)?)\s*bpm\b|\bbpm\s*[:：=]?\s*(\d{2,3}(?:\.\d+)?)/iu.exec(style);
  const bpm = match ? Number(match[1] ?? match[2]) : NaN;
  return Number.isFinite(bpm) && bpm >= 30 && bpm <= 260 ? bpm : null;
}

export function lintLyricsDiction(lyrics: string, options: { bpm?: number | null; style?: string } = {}): DictionReport {
  const given = typeof options.bpm === "number" && Number.isFinite(options.bpm) && options.bpm > 0 ? options.bpm : null;
  const fromStyle = given === null && options.style ? bpmFromStyle(options.style) : null;
  const bpm = given ?? fromStyle, slow = bpm !== null && bpm <= SLOW_BPM;
  const warnings: DictionWarning[] = [];
  let section: string | null = null, sung = 0;
  lyrics.replace(/^\uFEFF/u, "").split(/\r?\n/u).forEach((raw, index) => {
    const text = raw.trim(), number = index + 1;
    if (!text) return;
    const label = LABEL.exec(text);
    if (label) { section = label[1]!; return; }
    const units = syllableUnits(text);
    if (!units.length) return;
    sung++;
    if (slow && units.length > SLOW_MAX_SYLLABLES)
      warnings.push({ rule: "long_line", line: number, section, text, detail: `${units.length} 个音节，超过 ${bpm} BPM 慢板建议的 ${SLOW_MAX_SYLLABLES} 个；易被并进相邻句或整句丢失，可拆句或删字，并在段落末句前留气口` });
    const last = units[units.length - 1]!, previous = units[units.length - 2];
    const reading = INITIAL.exec(last.unit);
    if (reading && CLOSED.has(reading[2]!) && previous && PARTICLES.has(previous.text))
      warnings.push({ rule: "isolated_closed_final", line: number, section, text, detail: `句尾「${previous.text}${last.text}」的「${last.text}」(${last.unit}) 是孤立的闭元音单字，易被吞；改用双音节词（如「名字」）或开口元音收尾` });
  });
  return { schema: LYRICS_DICTION_SCHEMA, bpm, bpm_source: given !== null ? "input" : fromStyle !== null ? "style" : null,
    checks: { long_line: bpm === null ? "skipped_no_bpm" : slow ? "checked" : "skipped_not_slow", isolated_closed_final: "checked" },
    sung_line_count: sung, warnings, blocking: false, audio_measurement: false };
}
