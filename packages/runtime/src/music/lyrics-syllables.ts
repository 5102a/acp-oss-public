/** Rule lyrics-intelligibility-v3 (user decision 2026-10-17): lyrics intelligibility is scored on what a listener hears, not on orthography.
 *  Both texts become tone-numbered pinyin syllables (pinyin-pro, dictionary based, offline, exact pinned version): same syllable + same tone
 *  matches (它/他 ta1), a different syllable or tone is an error (蘸 zhan4 / 沾 zhan1). Normalisation, marker handling, alignment and line
 *  mapping are those of v2 (lyrics-fidelity.ts), over syllable units. v1/v2 code is untouched: stored v1/v2 reports keep verifying with it.
 *
 *  Structural repeats (same rule): a heard run that repeats one complete expected line, or consecutive complete lines, within the line ceiling
 *  beyond the lyrics' own occurrences (an extra chorus pass) is an arrangement deviation. The alignment may skip such a run at no cost; it is
 *  excluded from the error rate and reported separately. Fragments over the ceiling, unknown or invented text stay insertions; omitted lines stay
 *  deletions. Ties prefer the ordinary edit, so a run is a repeat only where the minimal alignment needs it. */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pinyin } from "pinyin-pro";
import { LyricsDocument, PlatformError, type LyricsPinyinFreeze, type LyricsPronunciationPinyin, type LyricsStructuralRepeat, type LyricsSyllableComparison, type LyricsUnclearLine } from "@acp/contract";

/** Frozen with the rule: changing the converter or its version needs a new rule version (stored v3 reports re-verify byte for byte). */
export const PINYIN_PRO_VERSION = "3.29.4";
const OPTIONS = { toneType: "num", type: "array", toneSandhi: false } as const;
/** A dictionary reading: lower-case pinyin letters plus a tone digit (0 = neutral tone). */
const READING = /^[a-zêü]+[0-4]$/u, HAN = /\p{Script=Han}/u, WORD = /[\p{L}\p{N}\p{M}]/u, SEPARATOR = /[\p{P}\p{Z}\s]/u;

let verifiedVersion: string | null = null;
/** The installed pinyin-pro must be exactly the frozen version, otherwise no v3 comparison is made. */
function assertConverter(): void {
  if (verifiedVersion === PINYIN_PRO_VERSION) return;
  let installed: string | null = null;
  try {
    let dir = dirname(createRequire(import.meta.url).resolve("pinyin-pro"));
    for (let depth = 0; depth < 4 && installed === null; depth++, dir = dirname(dir)) {
      try { const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")); if (manifest?.name === "pinyin-pro") installed = String(manifest.version); } catch { /* keep walking up */ }
    }
  } catch { installed = null; }
  if (installed !== PINYIN_PRO_VERSION) throw new PlatformError("GRAPH_CONFLICT", `拼音转换库 pinyin-pro 版本 ${installed ?? "未安装"} 与冻结规则 lyrics-intelligibility-v3 的 ${PINYIN_PRO_VERSION} 不一致`,
    "按 packages/runtime/package.json 的精确版本重新安装依赖；更换转换库版本必须新开规则版本。", 409);
  verifiedVersion = installed;
}

export type SyllableUnit = { unit: string; text: string };
/** v2 normalisation (NFKC; punctuation, separators and whitespace removed), then one unit per Han character (its context-aware reading, or
 *  "h:<char>" without one), one per run of other letters/digits (lower-cased "w:<run>") and one per remaining symbol ("w:<char>").
 *  Separators split runs, so polyphones are resolved inside each run (长大 zhang3 / 长度 chang2).
 *  `toneless` (pronunciation rule): the same reading without its tone digit ("ta"), so homophones of any tone match. */
export function syllableUnits(text: string, toneless = false): SyllableUnit[] {
  assertConverter();
  const units: SyllableUnit[] = [];
  let han: string[] = [], word = "";
  const flushHan = () => {
    if (!han.length) return;
    const readings = pinyin(han.join(""), OPTIONS) as string[], aligned = readings.length === han.length;
    han.forEach((char, index) => {
      const reading = aligned ? readings[index]! : String((pinyin(char, OPTIONS) as string[])[0] ?? "");
      units.push({ unit: READING.test(reading) ? (toneless ? reading.slice(0, -1) : reading) : `h:${char}`, text: char });
    });
    han = [];
  };
  const flushWord = () => { if (word) units.push({ unit: `w:${word.toLowerCase()}`, text: word }); word = ""; };
  for (const char of text.normalize("NFKC")) {
    if (SEPARATOR.test(char)) { flushHan(); flushWord(); }
    else if (HAN.test(char)) { flushWord(); han.push(char); }
    else if (WORD.test(char)) { flushHan(); word += char; }
    else { flushHan(); flushWord(); units.push({ unit: `w:${char}`, text: char }); }
  }
  flushHan(); flushWord();
  return units;
}

export const syllableSequenceSha = (units: readonly SyllableUnit[]): string => createHash("sha256").update(JSON.stringify(units.map(unit => unit.unit))).digest("hex");

type ExpectedLine = { section_id: string; line_id: string; expected_text: string; units: SyllableUnit[] };
function expectedLines(document: LyricsDocument, toneless = false): ExpectedLine[] {
  return LyricsDocument.parse(document).sections.flatMap(section => section.lines.map(line => ({ section_id: section.section_id, line_id: line.line_id, expected_text: line.text, units: syllableUnits(line.text, toneless) })))
    .filter(line => line.units.length > 0);
}

/** The report's frozen converter block: library, exact version, options and the sha256 of the expected syllable sequence. */
export function lyricsPinyinFreeze(document: LyricsDocument): LyricsPinyinFreeze {
  return { library: "pinyin-pro", version: PINYIN_PRO_VERSION, tone_type: "num", tone_sandhi: false, expected_sha256: syllableSequenceSha(expectedLines(document).flatMap(line => line.units)) };
}
/** The pronunciation rule's frozen converter block: same library and version, tone digits dropped. */
export function lyricsPronunciationPinyin(document: LyricsDocument): LyricsPronunciationPinyin {
  return { library: "pinyin-pro", version: PINYIN_PRO_VERSION, tone_type: "none", tone_sandhi: false, expected_sha256: syllableSequenceSha(expectedLines(document, true).flatMap(line => line.units)) };
}

const round = (value: number) => Math.round(value * 1e6) / 1e6;
type Step = { kind: "match" | "replace" | "delete" | "insert" | "repeat"; expected_index: number; observed_index: number; owner: number };
type RepeatSegment = { start: number; end: number; line: number; group: number; distance: number };

/** v3 comparison of one heard text. `markers` is the caller's marker grammar (uncertaintyMarkers): marker tokens are removed (they also split runs)
 *  and their positions are located through the syllable alignment exactly like v2. `maxLineCer` is the acceptance's line ceiling (repeat tolerance).
 *  `toneless`: the pronunciation rule's comparison (same alignment over toneless units, unit "toneless_pinyin_syllable"). */
export function compareLyricsSyllables(document: LyricsDocument, observed: string, markers: RegExp, maxLineCer: number, toneless = false): { comparison: LyricsSyllableComparison; unclear_lines: LyricsUnclearLine[] } {
  const lines = expectedLines(document, toneless);
  const expected = lines.flatMap((line, owner) => line.units.map(unit => ({ ...unit, owner })));
  const global = new RegExp(markers.source, markers.flags.includes("g") ? markers.flags : `${markers.flags}g`);
  const actual: SyllableUnit[] = [], boundaries: number[] = [];
  let last = 0;
  for (const match of observed.matchAll(global)) { actual.push(...syllableUnits(observed.slice(last, match.index), toneless)); boundaries.push(actual.length); last = match.index + match[0].length; }
  actual.push(...syllableUnits(observed.slice(last), toneless));
  if (expected.length > 8000 || actual.length > 8000 || (expected.length + 1) * (actual.length + 1) > 16_000_000) throw new PlatformError("VALIDATION_FAILED", "歌词对齐超过可验证长度", "分段建立明确歌词文档，不截断观察文本。", 422);
  const heard = actual.map(unit => unit.unit);

  // Repeat candidates: heard runs [start, end) equal to one complete expected line within the line ceiling (identical lines form one group, checked once).
  const groups = new Map<string, number[]>();
  lines.forEach((line, index) => { const key = JSON.stringify(line.units.map(unit => unit.unit)); groups.set(key, [...(groups.get(key) ?? []), index]); });
  const members = [...groups.values()], endsAt: RepeatSegment[][] = Array.from({ length: actual.length + 1 }, () => []);
  members.forEach((group, groupIndex) => {
    const target = lines[group[0]!]!.units.map(unit => unit.unit), length = target.length;
    let tolerance = 0; while (tolerance + 1 <= length && round((tolerance + 1) / length) <= maxLineCer) tolerance++;
    for (let start = 0; start < actual.length; start++) {
      // One edit-distance table of the line against the heard window gives every run length at once.
      const window = Math.min(length + tolerance, actual.length - start);
      let previous = Array.from({ length: window + 1 }, (_, k) => k);
      for (let a = 1; a <= length; a++) {
        const current = [a];
        for (let b = 1; b <= window; b++) current[b] = Math.min(previous[b - 1]! + Number(target[a - 1] !== heard[start + b - 1]), previous[b]! + 1, current[b - 1]! + 1);
        previous = current;
      }
      for (let size = Math.max(1, length - tolerance); size <= window; size++) {
        const distance = previous[size]!;
        if (round(distance / length) <= maxLineCer) group.forEach(line => endsAt[start + size]!.push({ start, end: start + size, line, group: groupIndex, distance }));
      }
    }
  });
  /** A repeat is skipped only BETWEEN expected lines (before the first, after the last, or where one line ends and the next begins): a whole-line
   *  repeat, never a fragment inserted inside a line. */
  const boundary = (i: number) => i === 0 || i === expected.length || expected[i - 1]!.owner !== expected[i]!.owner;
  const width = actual.length + 1, distances = new Uint16Array((expected.length + 1) * width);

  /** v2 alignment over syllable units, plus a zero-cost skip of an allowed repeat candidate (heard side only) at a line boundary. */
  const align = (forbidden: ReadonlySet<number>) => {
    const startsAt = endsAt.map(segments => [...new Set(segments.filter(segment => !forbidden.has(segment.group)).map(segment => segment.start))]);
    for (let i = 0; i <= expected.length; i++) {
      const skip = boundary(i);
      distances[i * width] = i;
      for (let j = 1; j <= actual.length; j++) {
        let best = distances[i * width + j - 1]! + 1;
        if (i) best = Math.min(best, distances[(i - 1) * width + j - 1]! + Number(expected[i - 1]!.unit !== heard[j - 1]), distances[(i - 1) * width + j]! + 1);
        if (skip) for (const start of startsAt[j]!) best = Math.min(best, distances[i * width + start]!);
        distances[i * width + j] = best;
      }
    }
    const steps: Step[] = [], repeats: RepeatSegment[] = [];
    let i = expected.length, j = actual.length;
    while (i || j) {
      const owner = expected[Math.max(0, Math.min(i - 1, expected.length - 1))]?.owner ?? 0, here = distances[i * width + j]!;
      if (i && j && here === distances[(i - 1) * width + j - 1]! + Number(expected[i - 1]!.unit !== heard[j - 1])) { steps.push({ kind: expected[i - 1]!.unit === heard[j - 1] ? "match" : "replace", expected_index: i - 1, observed_index: j - 1, owner }); i--; j--; }
      else if (i && here === distances[(i - 1) * width + j]! + 1) { steps.push({ kind: "delete", expected_index: i - 1, observed_index: j, owner }); i--; }
      else if (j && here === distances[i * width + j - 1]! + 1) { steps.push({ kind: "insert", expected_index: i, observed_index: j - 1, owner }); j--; }
      else {
        // Only a repeat skip is left: the closest match first, then the longest run, then (for the report) the occurrence of that line nearest to the boundary.
        const gap = (line: number) => Math.abs(line - owner - 0.5);
        const segment = boundary(i) ? endsAt[j]!.filter(item => !forbidden.has(item.group) && distances[i * width + item.start] === here)
          .sort((a, b) => a.distance - b.distance || a.start - b.start || gap(a.line) - gap(b.line) || a.line - b.line)[0] : undefined;
        if (!segment) throw new PlatformError("INTERNAL_ERROR", "歌词音节对齐回溯失败", "这是规则实现错误；保留证据并修复代码。", 500);
        repeats.push(segment);
        for (let k = segment.end - 1; k >= segment.start; k--) steps.push({ kind: "repeat", expected_index: i, observed_index: k, owner: segment.line });
        j = segment.start;
      }
    }
    return { steps: steps.reverse(), repeats: repeats.reverse(), total: distances[expected.length * width + actual.length]! };
  };
  // "Beyond the expected occurrences": a repeat of a line is admissible only when one of that line's own occurrences is aligned within the line ceiling.
  // Otherwise the skip would have taken the real rendition and left the line to be matched against other text; that line content is then never a
  // repeat and the alignment is redone (each pass forbids at least one more group, so this ends).
  const forbidden = new Set<number>();
  let aligned = align(forbidden);
  for (;;) {
    const errors = lines.map(() => 0);
    aligned.steps.forEach(step => { if (step.kind !== "match" && step.kind !== "repeat") errors[step.owner]!++; });
    const within = (line: number) => round(errors[line]! / lines[line]!.units.length) <= maxLineCer;
    const violating = [...new Set(aligned.repeats.map(segment => segment.group))].filter(group => !members[group]!.some(within));
    if (!violating.length) break;
    violating.forEach(group => forbidden.add(group));
    aligned = align(forbidden);
  }
  const { steps, repeats } = aligned;

  const lineState = lines.map(line => ({ section_id: line.section_id, line_id: line.line_id, expected_text: line.expected_text, observed_text: "", expected_syllables: line.units.map(unit => unit.unit), observed_syllables: [] as string[], matched_syllables: 0, exact: false }));
  const edits = steps.flatMap(step => {
    if (step.kind === "repeat") return [];
    const line = lineState[step.owner]; if (!line) return [];
    const heardUnit = step.kind === "delete" ? null : actual[step.observed_index]!, expectedUnit = step.kind === "insert" ? null : expected[step.expected_index]!;
    if (heardUnit) { line.observed_text += heardUnit.text; line.observed_syllables.push(heardUnit.unit); }
    if (step.kind === "match") { line.matched_syllables++; return []; }
    return [{ kind: step.kind, expected: expectedUnit?.unit ?? "", observed: heardUnit?.unit ?? "", expected_text: expectedUnit?.text ?? "", observed_text: heardUnit?.text ?? "",
      expected_index: step.expected_index, observed_index: step.observed_index, section_id: line.section_id, line_id: line.line_id }];
  });
  lineState.forEach(line => { line.exact = line.matched_syllables === line.expected_syllables.length && line.observed_syllables.length === line.expected_syllables.length; });

  // Consecutive repeat runs form one block (e.g. a whole extra chorus).
  const blocks: LyricsStructuralRepeat[] = [];
  for (const segment of repeats) {
    const line = lines[segment.line]!, text = actual.slice(segment.start, segment.end).map(unit => unit.text).join("");
    const entry = { section_id: line.section_id, line_id: line.line_id, expected_text: line.expected_text, heard_text: text, edit_distance: segment.distance };
    const previous = blocks.at(-1);
    if (previous && previous.observed_end === segment.start) { previous.lines.push(entry); previous.heard_text += text; previous.syllable_count += segment.end - segment.start; previous.observed_end = segment.end; }
    else blocks.push({ lines: [entry], heard_text: text, syllable_count: segment.end - segment.start, observed_start: segment.start, observed_end: segment.end });
  }

  // Marker positions, located exactly like v2: the lines owning the deletions at the boundary, else the line of the nearest aligned heard unit.
  const flagged = new Set<number>();
  for (const boundary of boundaries) {
    let owners = steps.filter(step => step.kind === "delete" && step.observed_index === boundary).map(step => step.owner);
    if (!owners.length) {
      const near = steps.find(step => step.kind !== "delete" && step.observed_index === boundary - 1) ?? steps.find(step => step.kind !== "delete" && step.observed_index === boundary);
      if (near) owners = [near.owner];
    }
    owners.forEach(owner => flagged.add(owner));
  }
  const unclear_lines = [...flagged].sort((a, b) => a - b).flatMap(owner => { const line = lineState[owner]; return line ? [{ line_id: line.line_id, section_id: line.section_id, expected_text: line.expected_text, observed_text: line.observed_text }] : []; });
  const editDistanceTotal = aligned.total;
  return { unclear_lines, comparison: { unit: toneless ? "toneless_pinyin_syllable" : "tone_pinyin_syllable", observed_sha256: syllableSequenceSha(actual), normalized_observed: heard.join(" "),
    exact: expected.length > 0 && editDistanceTotal === 0 && !repeats.length && expected.length === actual.length, edit_distance: editDistanceTotal, edits, lines: lineState, structural_repeats: blocks } };
}
