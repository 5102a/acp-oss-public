/** `acp music-eval lyrics-align` core (user decision 2026-10-18): a lyrics timeline (LRC/SRT) for a human-finalized master, verified by dual-model consensus.
 *
 *  1. Alignment: local Whisper word times (scripts/music_publisher/lyrics_align_asr.py, reusing scripts/align_engine.py) are aligned to the SUNG sequence
 *     (authored lines plus the structural repeats the v3 lyrics report heard) over tone-numbered pinyin syllables, then kept monotonic, non-overlapping and
 *     snapped into vocal-active regions of the (lineage-verified) vocal stem.
 *  2. Verification: every line's exact master clip [start-0.25 s, end+0.25 s] (FLAC, sample-exact) is BLIND-transcribed by reviewer-primary and
 *     reviewer-secondary in parallel (no expected text in any request). A line passes for a model when its transcript matches the line under the v3 syllable
 *     scoring (line ceiling 0.34) and contains no full neighbouring line. Items `line:<index>` go through the dual-model consensus core: common fail ->
 *     boundary adjustment (bounded +-1.5 s, re-derived from Whisper word times and vocal-activity edges) and a fresh dual verification (<= 3 rounds = LYRICS_ALIGN_LIMITS.max_rounds; user rule 2026-10-23);
 *     one-sided -> both models transcribe the same clip again (neutral, fresh) -> resolveDual; disputed -> the user, never auto-verified.
 *     Only known, closed outcomes lead to a new request: a line whose blind outcome on either side is not `completed` (unknown, invalid, failed) is never rechecked
 *     and goes straight to the user as disputed `recheck_unavailable` (so is a line whose recheck outcome on either side is not completed).
 *  Every model request is journaled before submission; an unknown outcome is never resubmitted automatically. */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DUAL_REVIEW_MODELS, GEMINI_REQUEST_MODEL, LYRICS_PRONUNCIATION_MATCH_V1, LyricsDocument, PlatformError, type DualConsensusRecord, type DualRecheckQuestion, type DualResolvedItem, type DualReviewItem, type DualAlignedItem } from "@acp/contract";
import { alignDual, buildDualConsensusRecord, resolveDual } from "../review/dual-model-consensus.ts";
import { compareLyricsSyllables, syllableUnits } from "./lyrics-syllables.ts";
import { uncertaintyMarkers } from "./lyrics-fidelity-service.ts";
import { OMNI_AUDIO_ACCEPTED_RETURNED_MODELS, type OmniGatewayReviewer } from "../media/omni-gateway-reviewer.ts";

export const LYRICS_ALIGN_EVIDENCE_SCHEMA = "acp-lyrics-alignment-dual-v1" as const;
export const LYRICS_ALIGN_METHOD = "whisper_align_dual_model_clip_verified_v1" as const;
export const LYRICS_ALIGN_DRAFT_METHOD = "whisper_align_draft_v1" as const;
export const LYRICS_ALIGNER_VERSION = "lyrics-align-dual-v1" as const;
export const LYRICS_ALIGN_LIMITS = { clip_pad_sec: 0.25, max_adjust_sec: 1.5, max_rounds: 3, max_in_flight_per_model: 4, line_ceiling: 0.34, min_line_sec: 0.3, adjust_step_sec: 0.5, min_adjust_move_sec: 0.05 } as const;
/** The ONLY text either model receives with a clip (blind: no expected lyrics, no other model's output, no line number). Identical for the blind pass and the recheck. */
export const LYRICS_CLIP_INSTRUCTION = "你是歌词听写员。附带的是一首歌中的一小段音频（几秒钟）。只依据这段音频，逐字忠实写出其中实际唱出的全部歌词，包括片段开头或结尾处不完整的词句；不根据常见句子、歌曲风格或上下文补全或猜测。听不清的音节写[听不清]，不得强行选择同音字。没有人声演唱时heard_lyrics为空字符串。无法处理音频时audio_supported=false。仅输出JSON：{\"heard_lyrics\":\"实际听到的文字\",\"audio_supported\":true,\"uncertain\":false}。这只是听写，不是评审。";

const sha = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");
const round3 = (value: number) => Math.round(value * 1000) / 1000;
const round6 = (value: number) => Math.round(value * 1e6) / 1e6;
function fail(message: string): never { throw new PlatformError("VALIDATION_FAILED", message, "保留原始证据；歌词时间轴只对真人定稿母带、v3歌词报告与实际 Whisper 观察生成，不手写时间或结论。", 422); }

// ---- sung sequence ------------------------------------------------------------------------------------------------------------------------------------------
export type SungLine = { line_index: number; text: string; section_id: string; line_id: string; repeat: boolean };
type DocLine = { section_id: string; line_id: string; text: string };
/** The SUNG sequence: the authored lines (those with syllables, exactly the v3 expected lines) expanded by the structural repeats the certain v3 observations
 *  of the master recorded, each placed at the line boundary where it was heard. Every certain observation must imply the same sequence; nothing is invented.
 *  A pronunciation report (lyrics-pronunciation-match-v1) contributes its DECISIVE side's observation only (the higher certain match of the two models). */
export function buildSungLines(lyrics: LyricsDocument, report?: any): { lines: SungLine[]; evidence: Array<{ material_id: string; sha256: string }>; repeats: unknown[] } {
  const doc = LyricsDocument.parse(lyrics);
  const docLines: DocLine[] = doc.sections.flatMap(section => section.lines.map(line => ({ section_id: section.section_id, line_id: line.line_id, text: line.text }))).filter(line => syllableUnits(line.text).length > 0);
  if (!docLines.length) fail('没有可对齐的冻结歌词行');
  // Without an optional observation, authored lines are a draft sequence; structural repeats are not invented.
  if (!report) return { lines: docLines.map((line, line_index) => ({ ...line, line_index, repeat: false })), evidence: [], repeats: [] };
  const pronunciation = report?.rule_version === LYRICS_PRONUNCIATION_MATCH_V1;
  if (!pronunciation && (typeof report?.rule_version !== "string" || !report.rule_version.startsWith("lyrics-intelligibility-v3"))) fail("歌词报告不是 lyrics-intelligibility-v3 系列或读音匹配规则：无法得到演唱顺序（结构性重复）");
  const certain = new Set<string>((pronunciation
    ? (report.pronunciation?.sides ?? []).filter((side: any) => side?.certain === true && side.model === report.pronunciation.decisive_model).slice(0, 1)
    : (report.intelligibility?.scores ?? []).filter((score: any) => score?.certain === true)).map((entry: any) => String(entry.evidence?.sha256)));
  const observations = (Array.isArray(report.observations) ? report.observations : []).filter((o: any) => o?.syllables && certain.has(String(o.evidence?.sha256)));
  if (!observations.length) fail(pronunciation ? "读音匹配报告没有决定模型的可信音节观察" : "歌词报告没有可信的 v3 音节观察");
  let chosen: Omit<SungLine, "line_index">[] | null = null;
  const repeats: unknown[] = [];
  for (const observation of observations) {
    const lines = observation.syllables.lines as Array<{ section_id: string; line_id: string; observed_syllables: string[] }>;
    if (lines.length !== docLines.length || lines.some((line: any, index) => line.line_id !== docLines[index]!.line_id || line.section_id !== docLines[index]!.section_id || line.expected_text !== docLines[index]!.text)) fail("歌词报告的行与定稿版本歌词不一致");
    const blocks = [...(observation.syllables.structural_repeats ?? [])].sort((a: any, b: any) => a.observed_start - b.observed_start);
    const out: Omit<SungLine, "line_index">[] = [];
    let position = 0, next = 0;
    const flush = () => {
      while (next < blocks.length && blocks[next].observed_start <= position) {
        const block = blocks[next++];
        for (const entry of block.lines) {
          const source = docLines.find(line => line.line_id === entry.line_id && line.section_id === entry.section_id);
          if (!source) fail(`结构重复引用了不存在的歌词行 ${entry.line_id}`);
          out.push({ ...source, repeat: true });
        }
        position += Number(block.syllable_count);
        repeats.push({ evidence: observation.evidence, ...block });
      }
    };
    lines.forEach((line, index) => { flush(); out.push({ ...docLines[index]!, repeat: false }); position += line.observed_syllables.length; });
    flush();
    if (next !== blocks.length) fail("结构重复的位置不在句间，无法确定演唱顺序");
    const key = (sequence: Omit<SungLine, "line_index">[]) => JSON.stringify(sequence.map(line => [line.line_id, line.repeat]));
    if (chosen && key(chosen) !== key(out)) fail("多份可信观察记录的结构重复不一致；演唱顺序须用户确认");
    chosen = out;
  }
  return { lines: chosen!.map((line, line_index) => ({ line_index, ...line })), evidence: observations.map((o: any) => ({ material_id: String(o.evidence.material_id), sha256: String(o.evidence.sha256) })), repeats };
}

// ---- Whisper words -> timed syllables -> line timing -------------------------------------------------------------------------------------------------------------
export type AsrWord = { word: string; start: number; end: number };
export type TimedUnit = { unit: string; text: string; start: number; end: number };
export type Region = [number, number];
export type LineTiming = { start: number; end: number };
/** One syllable unit per heard character (pinyin of the word, context-aware), the word's span split evenly over its units, as align_engine maps words to characters. */
export function asrTimedUnits(words: AsrWord[]): TimedUnit[] {
  const out: TimedUnit[] = [];
  for (const word of words) {
    if (!Number.isFinite(word.start) || !Number.isFinite(word.end)) continue;
    const units = syllableUnits(String(word.word ?? "")).filter(unit => !/^w:[^\p{L}\p{N}]/u.test(unit.unit));
    if (!units.length) continue;
    const start = word.start, end = Math.max(word.start, word.end), step = (end - start) / units.length;
    units.forEach((unit, k) => out.push({ unit: unit.unit, text: unit.text, start: start + k * step, end: start + (k + 1) * step }));
  }
  return out.sort((a, b) => a.start - b.start);
}
const toneless = (unit: string) => unit.replace(/[0-4]$/, "");
const substitution = (a: string, b: string) => a === b ? 0 : /[0-4]$/.test(a) && /[0-4]$/.test(b) && toneless(a) === toneless(b) ? 0.5 : 1;
export type LineAnchor = { line_index: number; units: number; strong: number; start: number | null; end: number | null };
/** Semi-global syllable alignment of the whole sung sequence against the heard units (free leading/trailing ASR text: intro/outro hallucinations).
 *  A line is anchored by its diagonal steps (exact or toneless matches are "strong"); its span is the first to the last diagonal step, kept within 2 s of the strong ones. */
export function anchorLines(lines: SungLine[], heard: TimedUnit[]): LineAnchor[] {
  const expected = lines.flatMap(line => syllableUnits(line.text).map(unit => ({ unit: unit.unit, owner: line.line_index })));
  const n = expected.length, m = heard.length, w = m + 1, d = new Float64Array((n + 1) * w);
  for (let i = 1; i <= n; i++) {
    d[i * w] = i;
    for (let j = 1; j <= m; j++) d[i * w + j] = Math.min(d[(i - 1) * w + j - 1]! + substitution(expected[i - 1]!.unit, heard[j - 1]!.unit), d[(i - 1) * w + j]! + 1, d[i * w + j - 1]! + 1);
  }
  let j = 0;
  for (let k = 1; k <= m; k++) if (d[n * w + k]! < d[n * w + j]!) j = k;
  const steps = new Map<number, Array<{ j: number; cost: number }>>();
  let i = n;
  while (i > 0) {
    const here = d[i * w + j]!;
    if (j > 0 && Math.abs(here - (d[(i - 1) * w + j - 1]! + substitution(expected[i - 1]!.unit, heard[j - 1]!.unit))) < 1e-9) {
      const owner = expected[i - 1]!.owner;
      steps.set(owner, [{ j: j - 1, cost: substitution(expected[i - 1]!.unit, heard[j - 1]!.unit) }, ...(steps.get(owner) ?? [])]); i--; j--;
    } else if (Math.abs(here - (d[(i - 1) * w + j]! + 1)) < 1e-9) i--;
    else j--;
  }
  return lines.map(line => {
    const units = syllableUnits(line.text).length, own = steps.get(line.line_index) ?? [], strong = own.filter(step => step.cost < 1);
    if (strong.length < Math.max(1, Math.ceil(units * 0.3))) return { line_index: line.line_index, units, strong: strong.length, start: null, end: null };
    const firstStrong = heard[strong[0]!.j]!.start, lastStrong = heard[strong.at(-1)!.j]!.end;
    const starts = own.map(step => heard[step.j]!.start).filter(t => t >= firstStrong - 2), ends = own.map(step => heard[step.j]!.end).filter(t => t <= lastStrong + 2);
    return { line_index: line.line_index, units, strong: strong.length, start: Math.min(...starts), end: Math.max(...ends) };
  });
}

/** Vocal-active regions from a short-term RMS envelope (dBFS): above max(p95 - 24 dB, -60 dB), gaps < 0.25 s merged, regions < 0.1 s dropped. */
export function vocalActivityRegions(db: number[], hopSec: number): { regions: Region[]; threshold_db: number } {
  if (!db.length || !(hopSec > 0)) return { regions: [], threshold_db: 0 };
  const sorted = [...db].sort((a, b) => a - b), p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))]!, threshold = Math.max(p95 - 24, -60);
  const raw: Region[] = [];
  let open: number | null = null;
  db.forEach((value, index) => {
    if (value >= threshold && open === null) open = index;
    if (value < threshold && open !== null) { raw.push([open * hopSec, index * hopSec]); open = null; }
  });
  if (open !== null) raw.push([open * hopSec, db.length * hopSec]);
  const merged: Region[] = [];
  for (const region of raw) { const last = merged.at(-1); if (last && region[0] - last[1] < 0.25) last[1] = region[1]; else merged.push([region[0], region[1]]); }
  return { regions: merged.filter(([s, e]) => e - s >= 0.1).map(([s, e]) => [round3(s), round3(e)] as Region), threshold_db: round3(threshold) };
}
const TOLERANCE = 0.03;
const regionAt = (regions: Region[], t: number) => regions.find(([s, e]) => s - TOLERANCE <= t && t <= e + TOLERANCE) ?? null;
export const insideActivity = (regions: Region[], timing: LineTiming) => ({ start: regionAt(regions, timing.start) !== null, end: regionAt(regions, timing.end) !== null });
/** Edges into vocal activity: an edge in silence moves inward to the nearest region edge; an edge inside a region extends to that region's edge when the region
 *  does not reach into the neighbouring line (onset within 0.6 s, release within 1.5 s: sung onsets and held notes that Whisper word times cut short). */
function snapToActivity(timing: LineTiming, previousEnd: number, nextStart: number, regions: Region[]): LineTiming {
  let { start, end } = timing;
  const atStart = regionAt(regions, start);
  if (!atStart) { const following = regions.find(([s]) => s >= start && s < end); if (following) start = following[0]; }
  else if (atStart[0] >= previousEnd && start - atStart[0] <= 0.6) start = Math.min(start, atStart[0]);
  const atEnd = regionAt(regions, end);
  if (!atEnd) { const preceding = [...regions].reverse().find(([, e]) => e <= end && e > start); if (preceding) end = preceding[1]; }
  else if (atEnd[1] <= nextStart && atEnd[1] - end <= 1.5) end = Math.max(end, atEnd[1]);
  return { start, end };
}
/** Initial timeline: anchored spans, overlaps split at their midpoint, unanchored runs spread over the vocal activity of their gap (by syllable count),
 *  then edges snapped into vocal activity. Monotonic, non-overlapping and inside [0, duration] by construction; times in milliseconds. */
export function initialTimeline(lines: SungLine[], anchors: LineAnchor[], regions: Region[], durationSec: number): { timing: LineTiming[]; origin: Array<"asr_anchored" | "interpolated_in_vocal_activity"> } {
  const timing: Array<LineTiming | null> = anchors.map(a => a.start === null || a.end === null ? null : { start: Math.max(0, a.start), end: Math.min(durationSec, Math.max(a.start, a.end)) });
  let last = -Infinity;
  timing.forEach((t, index) => { if (!t) return; if (t.start < last - 1e-9 && t.end <= last) timing[index] = null; else last = Math.max(last, t.end); });
  for (let index = 1; index < timing.length; index++) {
    const a = timing[index - 1], b = timing[index];
    if (a && b && b.start < a.end) { const mid = (a.end + b.start) / 2; a.end = Math.max(a.start, mid); b.start = Math.min(b.end, mid); }
  }
  const origin = timing.map(t => t ? "asr_anchored" as const : "interpolated_in_vocal_activity" as const);
  for (let index = 0; index < timing.length;) {
    if (timing[index]) { index++; continue; }
    let stop = index; while (stop < timing.length && !timing[stop]) stop++;
    const gapStart = index > 0 ? timing[index - 1]!.end : (regions[0]?.[0] ?? 0), gapEnd = stop < timing.length ? timing[stop]!.start : (regions.at(-1)?.[1] ?? durationSec);
    // Regions wholly inside the gap first (a region running into the gap from a neighbour is that neighbour's), then partial ones, then the raw gap.
    const whole = regions.filter(([s, e]) => s >= gapStart && e <= gapEnd), active = regions.map(([s, e]) => [Math.max(s, gapStart), Math.min(e, gapEnd)] as Region).filter(([s, e]) => e > s);
    const spans: Region[] = whole.length ? whole : active.length ? active : [[gapStart, Math.max(gapStart, gapEnd)]];
    const total = spans.reduce((sum, [s, e]) => sum + e - s, 0), weights = anchors.slice(index, stop).map(a => Math.max(1, a.units)), weightSum = weights.reduce((a, b) => a + b, 0);
    const at = (offset: number) => { let rest = offset; for (const [s, e] of spans) { if (rest <= e - s + 1e-9) return s + rest; rest -= e - s; } return spans.at(-1)![1]; };
    let cursor = 0;
    for (let k = index; k < stop; k++) { const length = total * weights[k - index]! / weightSum; timing[k] = { start: at(cursor), end: at(cursor + length) }; cursor += length; }
    index = stop;
  }
  const done = timing as LineTiming[];
  for (let index = 0; index < done.length; index++) {
    const previousEnd = index > 0 ? done[index - 1]!.end : 0, nextStart = index + 1 < done.length ? done[index + 1]!.start : durationSec;
    const snapped = snapToActivity(done[index]!, previousEnd, nextStart, regions);
    done[index] = { start: round3(Math.max(previousEnd, snapped.start)), end: round3(Math.min(nextStart, Math.max(snapped.start, snapped.end))) };
  }
  return { timing: done, origin };
}
/** Per-line confidence of the automatic (ASR draft) alignment, product spec 1.10: the page lists the lines below `low_below` so the user can listen to them on the side. */
export const LYRICS_CONFIDENCE_SCHEMA = "acp-lyrics-align-confidence-v1" as const;
export const LYRICS_CONFIDENCE_LOW_BELOW = 0.6;
export const LYRICS_CONFIDENCE_BASIS = "anchored line = strong syllable anchors / expected syllables; interpolated line (no anchor) = 0.2; minus 0.1 per window edge outside vocal activity; minus 0.15 for a window under 0.4 s; clamped to 0..1" as const;
export const lyricsConfidencePolicy = () => ({ schema: LYRICS_CONFIDENCE_SCHEMA, low_below: LYRICS_CONFIDENCE_LOW_BELOW, basis: LYRICS_CONFIDENCE_BASIS });
export function lineConfidence(anchor: LineAnchor, origin: "asr_anchored" | "interpolated_in_vocal_activity", timing: LineTiming, active: { start: boolean; end: boolean }): number {
  let value = origin === "asr_anchored" && anchor.units > 0 ? Math.min(1, anchor.strong / anchor.units) : 0.2;
  if (!active.start) value -= 0.1;
  if (!active.end) value -= 0.1;
  if (timing.end - timing.start < 0.4) value -= 0.15;
  return round3(Math.min(1, Math.max(0, value)));
}
export function assertTimeline(timing: LineTiming[], durationSec: number): void {
  timing.forEach((t, index) => {
    if (!(Number.isFinite(t.start) && Number.isFinite(t.end) && t.start >= 0 && t.end <= durationSec + 1e-9 && t.end >= t.start)) fail(`第${index + 1}句时间不在歌曲范围内`);
    if (index > 0 && t.start < timing[index - 1]!.end - 1e-9) fail(`第${index + 1}句与上一句重叠或倒序`);
  });
}

// ---- clips --------------------------------------------------------------------------------------------------------------------------------------------------------
export type ClipRange = { start_sample: number; end_sample: number };
/** [start - 0.25 s, end + 0.25 s] of the master, clipped to the song, in samples. */
export function clipRange(timing: LineTiming, sampleRate: number, totalFrames: number, pad: number = LYRICS_ALIGN_LIMITS.clip_pad_sec): ClipRange {
  const start_sample = Math.max(0, Math.round((timing.start - pad) * sampleRate)), end_sample = Math.min(totalFrames, Math.round((timing.end + pad) * sampleRate));
  if (!(end_sample > start_sample)) fail("片段长度为零");
  return { start_sample, end_sample };
}
export type ClipRef = { path: string; sha256: string; pcm_sha256: string; start_sample: number; end_sample: number; start_sec: number; end_sec: number; bytes: number };

// ---- v3 clip scoring ----------------------------------------------------------------------------------------------------------------------------------------------
export type ClipScore = { tier: "ok" | "major"; rate: number; errors: number; expected_syllables: number; extra_neighbour: "prev" | "next" | null; head_deleted: number; tail_deleted: number;
  prev_matched: number; next_matched: number; unclear: boolean; observed_text: string };
const clipDoc = (lines: Array<{ line_id: string; text: string }>): LyricsDocument => LyricsDocument.parse({ document_id: "lyrics-align-clip", revision: 1, language: "zh-CN", origin: "authored", sections: [{ section_id: "clip", label: "clip", lines }], source_refs: [] });
const sameSyllables = (a: string, b: string) => JSON.stringify(syllableUnits(a).map(u => u.unit)) === JSON.stringify(syllableUnits(b).map(u => u.unit));
/** One transcript of one clip against its sung line under the v3 syllable scoring (lyrics-syllables.ts, unchanged): the line's error rate is its owned edits over its
 *  expected syllables (exactly the v3 per-line formula). Distinct neighbours are part of the comparison so fragments heard at the clip edges count for them, not
 *  as errors of the line; a neighbour heard completely (within the ceiling) means the clip is too wide. An identical neighbour is checked as two copies. */
export function scoreClipTranscript(lines: SungLine[], index: number, transcript: string, ceiling: number = LYRICS_ALIGN_LIMITS.line_ceiling): ClipScore {
  const cur = lines[index]; if (!cur) fail("没有该歌词行");
  const prev = lines[index - 1], next = lines[index + 1];
  const prevDistinct = !!prev && !sameSyllables(prev.text, cur.text), nextDistinct = !!next && !sameSyllables(next.text, cur.text);
  const docLines = [...(prevDistinct ? [{ line_id: "prev", text: prev!.text }] : []), { line_id: "cur", text: cur.text }, ...(nextDistinct ? [{ line_id: "next", text: next!.text }] : [])];
  const { comparison, unclear_lines } = compareLyricsSyllables(clipDoc(docLines), transcript, uncertaintyMarkers, ceiling);
  const lineOf = (id: string) => comparison.lines.find(line => line.line_id === id);
  const errorsOf = (id: string) => comparison.edits.filter(edit => edit.line_id === id).length;
  const rateOf = (id: string) => { const line = lineOf(id); return line ? round6(errorsOf(id) / line.expected_syllables.length) : 1; };
  const curLine = lineOf("cur")!, offset = prevDistinct ? lineOf("prev")!.expected_syllables.length : 0, length = curLine.expected_syllables.length;
  const deleted = new Set(comparison.edits.filter(edit => edit.line_id === "cur" && edit.kind === "delete").map(edit => edit.expected_index - offset));
  let head = 0; while (head < length && deleted.has(head)) head++;
  let tail = 0; while (tail < length - head && deleted.has(length - 1 - tail)) tail++;
  let extra: ClipScore["extra_neighbour"] = null;
  if (prevDistinct && rateOf("prev") <= ceiling) extra = "prev";
  else if (nextDistinct && rateOf("next") <= ceiling) extra = "next";
  else if ((prev && !prevDistinct) || (next && !nextDistinct)) {
    const twice = compareLyricsSyllables(clipDoc([{ line_id: "a", text: cur.text }, { line_id: "b", text: cur.text }]), transcript, uncertaintyMarkers, ceiling).comparison;
    const rate = (id: string) => round6(twice.edits.filter(edit => edit.line_id === id).length / twice.lines.find(line => line.line_id === id)!.expected_syllables.length);
    if (rate("a") <= ceiling && rate("b") <= ceiling) extra = prev && !prevDistinct ? "prev" : "next";
  }
  const rate = rateOf("cur"), errors = errorsOf("cur");
  return { tier: rate <= ceiling && !extra ? "ok" : "major", rate, errors, expected_syllables: length, extra_neighbour: extra, head_deleted: head, tail_deleted: tail,
    prev_matched: prevDistinct ? lineOf("prev")!.matched_syllables : 0, next_matched: nextDistinct ? lineOf("next")!.matched_syllables : 0,
    unclear: unclear_lines.some(line => line.line_id === "cur"), observed_text: curLine.observed_text };
}

// ---- boundary adjustment -----------------------------------------------------------------------------------------------------------------------------------------
export type Adjustment = { start: number; end: number; reason: string };
/** One deterministic boundary move for a line both models failed. Per side: missing leading/trailing syllables extend that edge, a neighbour heard in the clip
 *  (completely, or 3+ of its syllables) shrinks it; conflicting signals leave the edge. Moves aim at +-0.5 s and land on the nearest Whisper unit edge or
 *  vocal-activity edge; without any edge signal the line is re-located on the Whisper units of its window, else widened. Every edge stays within +-1.5 s of
 *  the round-1 boundary, between the neighbours and inside vocal activity, and the line keeps >= 0.3 s. Null when no edge can move by 50 ms or more. */
export function adjustLineBoundary(o: { index: number; timing: LineTiming[]; initial: LineTiming; durationSec: number; scores: ClipScore[]; lineText: string; units: TimedUnit[]; regions: Region[] }): Adjustment | null {
  const { step, bound, minLen } = { step: LYRICS_ALIGN_LIMITS.adjust_step_sec, bound: LYRICS_ALIGN_LIMITS.max_adjust_sec, minLen: LYRICS_ALIGN_LIMITS.min_line_sec };
  const cur = o.timing[o.index]!, prevEnd = o.index > 0 ? o.timing[o.index - 1]!.end : 0, nextStart = o.index + 1 < o.timing.length ? o.timing[o.index + 1]!.start : o.durationSec;
  const sLo = Math.max(prevEnd, o.initial.start - bound, 0), sHi = o.initial.start + bound, eLo = o.initial.end - bound, eHi = Math.min(nextStart, o.initial.end + bound, o.durationSec);
  const any = (test: (score: ClipScore) => boolean) => o.scores.some(test);
  const head = any(s => s.head_deleted > 0), tail = any(s => s.tail_deleted > 0);
  const prevIn = any(s => s.extra_neighbour === "prev" || s.prev_matched >= 3), nextIn = any(s => s.extra_neighbour === "next" || s.next_matched >= 3);
  const onsets = [...o.units.map(u => u.start), ...o.regions.map(r => r[0])], releases = [...o.units.map(u => u.end), ...o.regions.map(r => r[1])];
  const nearest = (candidates: number[], lo: number, hi: number, target: number) => {
    const inside = candidates.filter(t => t >= lo - 1e-9 && t <= hi + 1e-9).sort((a, b) => Math.abs(a - target) - Math.abs(b - target) || a - b);
    return inside[0] ?? Math.min(hi, Math.max(lo, target));
  };
  let start = cur.start, end = cur.end;
  const reasons: string[] = [], signalled = head || tail || prevIn || nextIn;
  const move = (candidates: number[], lo: number, hi: number, target: number, reason: string, set: (value: number) => void) => { if (hi - lo > 1e-6) { set(nearest(candidates, lo, hi, target)); reasons.push(reason); } };
  if (head && !prevIn) move(onsets, sLo, Math.min(sHi, cur.start - 0.05), cur.start - step, "extend_start_missing_leading_syllables", v => { start = v; });
  else if (prevIn && !head) move(onsets, Math.max(sLo, cur.start + 0.05), Math.min(sHi, cur.end - minLen), cur.start + step, "shrink_start_previous_line_in_clip", v => { start = v; });
  if (tail && !nextIn) move(releases, Math.max(eLo, cur.end + 0.05), eHi, cur.end + step, "extend_end_missing_trailing_syllables", v => { end = v; });
  else if (nextIn && !tail) move(releases, Math.max(eLo, start + minLen), Math.min(eHi, cur.end - 0.05), cur.end - step, "shrink_end_next_line_in_clip", v => { end = v; });
  if (signalled && !reasons.length) return null;
  if (!reasons.length) {
    // No edge signal: re-locate the line on the Whisper units of its allowed window, else widen both edges.
    const window = o.units.filter(u => u.start >= sLo - 1e-9 && u.end <= eHi + 1e-9), target = syllableUnits(o.lineText).map(u => u.unit);
    const located = locate(target, window);
    if (located && (Math.abs(located.start - cur.start) > 0.05 || Math.abs(located.end - cur.end) > 0.05)) { start = located.start; end = located.end; reasons.push("relocate_on_whisper_units"); }
    else { start = cur.start - step; end = cur.end + step; reasons.push("widen_both_edges"); }
  }
  // Neighbours win over the +-1.5 s band: the line never overlaps them.
  start = Math.max(Math.min(start, sHi), sLo); end = Math.min(Math.max(end, eLo), eHi);
  // Edges stay inside vocal activity: an edge that landed in silence moves inward to the nearest region edge (a timeline edge in silence is not a timing fix).
  if (o.regions.length) {
    if (!regionAt(o.regions, start)) { const following = o.regions.find(([s]) => s >= start && s < end); if (following && following[0] <= sHi) start = following[0]; }
    if (!regionAt(o.regions, end)) { const preceding = [...o.regions].reverse().find(([, e]) => e <= end && e > start); if (preceding && preceding[1] >= eLo) end = preceding[1]; }
  }
  if (end - start < minLen) return null;
  start = round3(start); end = round3(end);
  // A move under 50 ms is no new evidence: nothing left to adjust.
  if (Math.abs(start - cur.start) < LYRICS_ALIGN_LIMITS.min_adjust_move_sec && Math.abs(end - cur.end) < LYRICS_ALIGN_LIMITS.min_adjust_move_sec) return null;
  return { start, end, reason: reasons.join("+") };
}
/** Best substring of the window's units for the line (semi-global edit distance); null unless at least half of the line's syllables match. */
function locate(target: string[], window: TimedUnit[]): LineTiming | null {
  if (!target.length || !window.length) return null;
  const n = target.length, m = window.length, w = m + 1, d = new Float64Array((n + 1) * w), from = new Int32Array((n + 1) * w);
  for (let j = 0; j <= m; j++) from[j] = j;
  for (let i = 1; i <= n; i++) {
    d[i * w] = i; from[i * w] = 0;
    for (let j = 1; j <= m; j++) {
      const diag = d[(i - 1) * w + j - 1]! + substitution(target[i - 1]!, window[j - 1]!.unit), up = d[(i - 1) * w + j]! + 1, left = d[i * w + j - 1]! + 1;
      const best = Math.min(diag, up, left);
      d[i * w + j] = best; from[i * w + j] = best === diag ? from[(i - 1) * w + j - 1]! : best === up ? from[(i - 1) * w + j]! : from[i * w + j - 1]!;
    }
  }
  let end = 1; for (let j = 2; j <= m; j++) if (d[n * w + j]! < d[n * w + end]!) end = j;
  const begin = from[n * w + end]!;
  if (d[n * w + end]! > n / 2 || end <= begin) return null;
  return { start: window[begin]!.start, end: window[end - 1]!.end };
}

// ---- model transcription (journaled, blind) -----------------------------------------------------------------------------------------------------------------------
export type ModelSide = "gemini" | "qwen";
export type ClipJob = { id: string; round: number; phase: "blind" | "recheck"; line_index: number; clip: ClipRef; audio: Buffer };
export type ClipOutcome = { status: "completed" | "invalid" | "failed" | "unknown"; heard_lyrics: string | null; audio_supported: boolean | null; uncertain: boolean | null; reasons: string[];
  receipt_path: string; returned_model: string | null; response_id: string | null; reused: boolean };
export interface ClipTranscriber { readonly side: ModelSide; transcribe(job: ClipJob): Promise<ClipOutcome> }
/** Request receipts (one JSON per request id): `submitting` is durable before the outbound call, so a crash or transport error leaves `submitting`/`unknown`,
 *  which is never resubmitted; only `not_sent` (nothing left the process) may be retried by a later run of the same attempt. */
type Receipt = Record<string, any> & { status: "preparing" | "submitting" | "completed" | "invalid" | "failed" | "unknown" | "not_sent" };
const writeAtomic = (path: string, text: string) => { mkdirSync(dirname(path), { recursive: true }); const tmp = `${path}.${process.pid}.tmp`; writeFileSync(tmp, text); renameSync(tmp, path); };
const saveReceipt = (path: string, receipt: Receipt) => writeAtomic(path, JSON.stringify(receipt, null, 2) + "\n");
const stripFence = (content: string) => content.trim().replace(/^```(?:json)?\s*\n?([\s\S]*?)\n?```$/i, "$1").trim();
function readReceipt(path: string): Receipt | null { if (!existsSync(path)) return null; return JSON.parse(readFileSync(path, "utf8")) as Receipt; }
const outcomeOf = (receipt: Receipt, path: string, reused: boolean): ClipOutcome => {
  // not_sent: nothing left the process (known failure, the model was not asked); anything else unfinished may have been submitted.
  if (receipt.status === "not_sent") return { status: "failed", heard_lyrics: null, audio_supported: null, uncertain: null, reasons: ["request_not_sent"], receipt_path: path, returned_model: null, response_id: null, reused };
  const status = receipt.status === "completed" || receipt.status === "invalid" || receipt.status === "failed" ? receipt.status : "unknown";
  const observation = receipt.observation ?? null;
  return { status, heard_lyrics: observation?.heard_lyrics ?? null, audio_supported: observation?.audio_supported ?? null, uncertain: observation?.uncertain ?? null,
    reasons: [...(receipt.reasons ?? []), ...(status === "unknown" ? ["submission_unknown_not_resubmitted"] : [])], receipt_path: path,
    returned_model: receipt.returned_model ?? null, response_id: receipt.response_id ?? null, reused };
};
/** The model's JSON reply -> observation. Anything but {heard_lyrics: string, audio_supported: boolean} is invalid. */
function clipObservation(value: unknown): { heard_lyrics: string; audio_supported: boolean; uncertain: boolean } | null {
  const v = value as any;
  if (!v || typeof v !== "object" || typeof v.heard_lyrics !== "string" || typeof v.audio_supported !== "boolean") return null;
  return { heard_lyrics: v.heard_lyrics, audio_supported: v.audio_supported, uncertain: v.uncertain === true };
}
/** Exactly the request body the Gemini transport sends for a clip: the fixed instruction plus the clip, nothing else. */
export const geminiClipBody = (audio: Buffer) => ({ contents: [{ role: "user", parts: [{ text: LYRICS_CLIP_INSTRUCTION }, { inlineData: { mimeType: "audio/flac", data: audio.toString("base64") } }] }], generationConfig: { responseMimeType: "application/json" } });
export type GeminiTransport = (requestFile: string, model: string) => Promise<{ http_status: number; request_id: string | null; raw_body_base64: string }>;
/** Primary reviewer through the existing native transport (scripts/music-production-native-transport.py). Identity: `modelVersion` must be one of the exact
 *  ids the native audio review admits for that requested model; one candidate finished with STOP. */
export function geminiClipTranscriber(o: { transport: GeminiTransport; journalDir: string; identities: Readonly<Record<string, readonly string[]>>; beforeSubmit?: () => void }): ClipTranscriber {
  return {
    side: "gemini",
    async transcribe(job) {
      const path = join(o.journalDir, `${job.id}.json`), existing = readReceipt(path);
      if (existing && existing.status !== "not_sent" && existing.status !== "preparing") { if (existing.clip?.sha256 !== job.clip.sha256) fail(`请求 ${job.id} 的回执绑定了另一段音频`); return outcomeOf(existing, path, true); }
      o.beforeSubmit?.();
      const body = geminiClipBody(job.audio), bytes = Buffer.from(JSON.stringify(body)), requestFile = join(o.journalDir, `${job.id}.request.json`);
      const receipt: Receipt = { schema: "acp-lyrics-align-model-request-v1", side: "gemini", requested_model: GEMINI_REQUEST_MODEL, transport: "scripts/music-production-native-transport.py", id: job.id, round: job.round, phase: job.phase,
        line_index: job.line_index, clip: { path: job.clip.path, sha256: job.clip.sha256 }, instruction_sha256: sha(LYRICS_CLIP_INSTRUCTION), request_sha256: sha(bytes),
        request_skeleton: { ...body, contents: [{ role: "user", parts: [{ text: LYRICS_CLIP_INSTRUCTION }, { inlineData: { mimeType: "audio/flac", data: `<flac sha256=${job.clip.sha256}>` } }] }] },
        status: "submitting", submitted_at: new Date().toISOString(), previous: existing ? [existing] : [] };
      mkdirSync(o.journalDir, { recursive: true });
      writeFileSync(requestFile, bytes);
      saveReceipt(path, receipt);
      let response: Awaited<ReturnType<GeminiTransport>>;
      try { response = await o.transport(requestFile, GEMINI_REQUEST_MODEL); }
      catch { receipt.status = "unknown"; receipt.error_code = "native_transport_unknown"; saveReceipt(path, receipt); return outcomeOf(receipt, path, false); }
      finally { try { unlinkSync(requestFile); } catch { /* already gone */ } }
      const raw = Buffer.from(String(response.raw_body_base64 ?? ""), "base64");
      Object.assign(receipt, { http_status: response.http_status, request_id: response.request_id, response_sha256: sha(raw), raw_response: raw.toString("utf8"), responded_at: new Date().toISOString() });
      if (!Number.isInteger(response.http_status) || response.http_status < 200 || response.http_status >= 300) { receipt.status = "failed"; receipt.reasons = [`provider_http_${response.http_status}`]; saveReceipt(path, receipt); return outcomeOf(receipt, path, false); }
      const reasons: string[] = [];
      try {
        const provider = JSON.parse(raw.toString("utf8")), candidates = Array.isArray(provider?.candidates) ? provider.candidates : [];
        receipt.returned_model = typeof provider?.modelVersion === "string" ? provider.modelVersion : null; receipt.response_id = typeof provider?.responseId === "string" ? provider.responseId : null;
        const text = candidates.flatMap((c: any) => (c?.content?.parts ?? []).filter((p: any) => !p?.thought).map((p: any) => String(p?.text ?? ""))).join("\n");
        const observation = clipObservation(JSON.parse(stripFence(text)));
        if (!observation) reasons.push("observation_schema_invalid"); else receipt.observation = observation;
        if (!receipt.returned_model || !receipt.response_id) reasons.push("provider_identity_missing");
        else if (!(o.identities[GEMINI_REQUEST_MODEL] ?? []).includes(receipt.returned_model)) reasons.push("returned_model_identity_unverified");
        if (candidates.length !== 1 || candidates[0]?.finishReason !== "STOP") reasons.push("provider_response_not_complete");
      } catch { reasons.push("response_interpretation_failed"); }
      receipt.reasons = reasons; receipt.status = reasons.length ? "invalid" : "completed";
      saveReceipt(path, receipt);
      return outcomeOf(receipt, path, false);
    },
  };
}
/** Secondary reviewer through the local gateway reviewer (omni-gateway-reviewer.ts reviewAudio): the gateway audio proof binds the clip bytes; the returned model is checked there. */
export function qwenClipTranscriber(o: { reviewer: Pick<OmniGatewayReviewer, "reviewAudio">; journalDir: string; timeoutMs?: number; beforeSubmit?: () => void }): ClipTranscriber {
  return {
    side: "qwen",
    async transcribe(job) {
      const path = join(o.journalDir, `${job.id}.json`), existing = readReceipt(path);
      if (existing && existing.status !== "not_sent" && existing.status !== "preparing") { if (existing.clip?.sha256 !== job.clip.sha256) fail(`请求 ${job.id} 的回执绑定了另一段音频`); return outcomeOf(existing, path, true); }
      o.beforeSubmit?.();
      const receipt: Receipt = { schema: "acp-lyrics-align-model-request-v1", side: "qwen", requested_model: DUAL_REVIEW_MODELS.qwen, transport: "omni-gateway-reviewer.reviewAudio", id: job.id, round: job.round, phase: job.phase,
        line_index: job.line_index, clip: { path: job.clip.path, sha256: job.clip.sha256 }, instruction_sha256: sha(LYRICS_CLIP_INSTRUCTION), request_sha256s: [], responses: [], status: "preparing", previous: existing ? [existing] : [] };
      saveReceipt(path, receipt);
      try {
        const result = await o.reviewer.reviewAudio({ text: LYRICS_CLIP_INSTRUCTION, audio: job.audio, mime: "audio/flac", materialId: `lyrics-align-clip-${job.clip.sha256.slice(0, 24)}` }, {
          beforeUpload: () => { o.beforeSubmit?.(); receipt.upload_started = true; saveReceipt(path, receipt); },
          beforeRequest: info => { o.beforeSubmit?.(); receipt.status = "submitting"; receipt.request_sha256s.push(info.request_sha256); receipt.submitted_at = new Date().toISOString(); saveReceipt(path, receipt); },
          onResponse: info => { receipt.responses.push({ status: info.status, request_id: info.request_id, request_sha256: info.request_sha256, response_sha256: info.response_sha256, raw_response: info.raw_response }); saveReceipt(path, receipt); },
          retryDegenerate: () => true,
        }, { timeoutMs: o.timeoutMs ?? 300000 });
        receipt.gateway_proof = result.proof;
        const reasons: string[] = [], observation = clipObservation(result.value);
        if (!observation) reasons.push("observation_schema_invalid"); else receipt.observation = observation;
        let provider: any = null; try { provider = JSON.parse(String(receipt.responses.at(-1)?.raw_response ?? "")); } catch { /* the bounded receipt copy may be unparsable; identity then rests on the proof */ }
        receipt.returned_model = typeof provider?.model === "string" ? provider.model : (result.proof as any)?.returned_model ?? null;
        receipt.response_id = typeof provider?.id === "string" ? provider.id : null;
        if (!receipt.returned_model || !OMNI_AUDIO_ACCEPTED_RETURNED_MODELS.includes(receipt.returned_model) || (result.proof as any)?.returned_model !== receipt.returned_model) reasons.push("returned_model_identity_unverified");
        if (!receipt.response_id) reasons.push("provider_identity_missing");
        if (provider && (!Array.isArray(provider.choices) || provider.choices.length !== 1 || provider.choices[0]?.finish_reason !== "stop")) reasons.push("provider_response_not_complete");
        if ((result.proof as any)?.source_sha256 !== job.clip.sha256) reasons.push("gateway_proof_audio_mismatch");
        receipt.reasons = reasons; receipt.status = reasons.length ? "invalid" : "completed";
      } catch (error) {
        if (error instanceof PlatformError && error.code === 'RUNTIME_MAINTENANCE' && !receipt.request_sha256s.length) {
          receipt.status = 'not_sent'; saveReceipt(path, receipt); throw error;
        }
        const last = receipt.responses.at(-1);
        if (!last) { receipt.status = receipt.request_sha256s.length ? "unknown" : "not_sent"; receipt.error_code = receipt.request_sha256s.length ? "gateway_outcome_unknown" : "gateway_request_not_sent"; }
        else if (!Number.isInteger(last.status) || last.status < 200 || last.status >= 300) { receipt.status = "failed"; receipt.reasons = [`provider_http_${last.status}`]; }
        else { receipt.status = "invalid"; receipt.reasons = ["gateway_reply_refused"]; }
        receipt.error_message = String(error instanceof Error ? error.message : error).slice(0, 300);
      }
      saveReceipt(path, receipt);
      return outcomeOf(receipt, path, false);
    },
  };
}

async function pool<T, R>(items: T[], limit: number, run: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => { for (;;) { const index = next++; if (index >= items.length) return; out[index] = await run(items[index]!); } };
  const settled = await Promise.allSettled(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  const failed = settled.find(result => result.status === 'rejected');
  if (failed?.status === 'rejected') throw failed.reason;
  return out;
}

// ---- dual verification rounds -------------------------------------------------------------------------------------------------------------------------------------
export type SideResult = { request_id: string; outcome: ClipOutcome; score: ClipScore | null; tier: "ok" | "major" | "cannot_judge" };
export type RoundLine = { line_index: number; start: number; end: number; clip: ClipRef };
export type RoundRecord = { round: number; lines: RoundLine[]; blind: Record<ModelSide, Record<string, SideResult>>; recheck: Record<ModelSide, Record<string, SideResult>>;
  aligned: DualAlignedItem[]; questions: DualRecheckQuestion[]; record: DualConsensusRecord; adjustments: Array<{ line_index: number; from: LineTiming; to: LineTiming; reason: string }> };
export type FinalLine = { line_index: number; status: "verified" | "failed" | "disputed"; start: number; end: number; round: number; resolved: DualResolvedItem; reason: string | null };
export type VerifyDeps = {
  workDir: string; lines: SungLine[]; initial: LineTiming[]; durationSec: number; sampleRate: number; totalFrames: number;
  /** Cuts (or re-verifies an existing) exact master clip; `path` must be inside workDir. */
  cutClip(range: ClipRange, path: string): ClipRef & { audio: Buffer };
  gemini: ClipTranscriber; qwen: ClipTranscriber; units: TimedUnit[]; regions: Region[]; maxRounds?: number; concurrency?: number;
};
const key = (index: number) => `line:${index}`;
const pad = (index: number) => String(index).padStart(3, "0");
function sideResult(lines: SungLine[], index: number, requestId: string, outcome: ClipOutcome): SideResult {
  if (outcome.status !== "completed" || outcome.audio_supported !== true || outcome.heard_lyrics === null) return { request_id: requestId, outcome, score: null, tier: "cannot_judge" };
  const score = scoreClipTranscript(lines, index, outcome.heard_lyrics);
  return { request_id: requestId, outcome, score, tier: score.tier };
}
const reviewItem = (index: number, result: SideResult, clip: ClipRef): DualReviewItem => ({ key: key(index), tier: result.tier, windows: [[clip.start_sec, clip.end_sec]],
  evidence: result.score ? `heard=${JSON.stringify((result.outcome.heard_lyrics ?? "").slice(0, 300))} rate=${result.score.rate} extra=${result.score.extra_neighbour ?? "none"}` : `cannot_judge: ${result.outcome.status} ${result.outcome.reasons.join(",")}` });
/** Runs the rounds. Round 1 verifies every line; a later round only the lines both models failed in the previous one, after a boundary adjustment.
 *  The round plan (times + clips) is persisted; a rerun of the same attempt must recompute it identically, and stored receipts answer instead of new calls. */
export async function verifyTimeline(deps: VerifyDeps): Promise<{ rounds: RoundRecord[]; final: FinalLine[]; timing: LineTiming[] }> {
  const maxRounds = deps.maxRounds ?? LYRICS_ALIGN_LIMITS.max_rounds, concurrency = Math.min(deps.concurrency ?? LYRICS_ALIGN_LIMITS.max_in_flight_per_model, LYRICS_ALIGN_LIMITS.max_in_flight_per_model);
  assertTimeline(deps.initial, deps.durationSec);
  const timing = deps.initial.map(t => ({ ...t })), rounds: RoundRecord[] = [], final = new Map<number, FinalLine>();
  // Boundaries already verified per line: an adjustment back to one of them is no new evidence (no oscillation between two spans).
  const tried = new Map<number, Set<string>>(deps.initial.map((t, i) => [i, new Set([`${t.start}|${t.end}`])]));
  let pending = deps.lines.map(line => line.line_index), adjustments: RoundRecord["adjustments"] = [];
  for (let round = 1; round <= maxRounds && pending.length; round++) {
    const roundLines: RoundLine[] = [], audio = new Map<number, Buffer>();
    for (const index of pending) {
      const range = clipRange(timing[index]!, deps.sampleRate, deps.totalFrames), clip = deps.cutClip(range, join(deps.workDir, "clips", `r${round}-line${pad(index)}-${range.start_sample}-${range.end_sample}.flac`));
      if (clip.start_sample !== range.start_sample || clip.end_sample !== range.end_sample) fail("片段样本范围与计划不符");
      const { audio: bytes, ...ref } = clip; audio.set(index, bytes);
      roundLines.push({ line_index: index, start: timing[index]!.start, end: timing[index]!.end, clip: ref });
    }
    const planPath = join(deps.workDir, "rounds", `round-${round}.plan.json`), plan = JSON.stringify({ round, lines: roundLines.map(l => ({ line_index: l.line_index, start: l.start, end: l.end, clip_sha256: l.clip.sha256, pcm_sha256: l.clip.pcm_sha256, start_sample: l.clip.start_sample, end_sample: l.clip.end_sample })), adjustments }, null, 2) + "\n";
    if (existsSync(planPath)) { if (readFileSync(planPath, "utf8") !== plan) fail(`第${round}轮的计划与已记录的不一致：同一尝试的重跑必须得到相同时间与片段（换 --attempt）`); }
    else writeAtomic(planPath, plan);
    const run = async (phase: "blind" | "recheck", indexes: number[]) => {
      const one = (t: ClipTranscriber) => pool(indexes, concurrency, async index => {
        const id = `r${round}-${phase}-line${pad(index)}`, line = roundLines.find(l => l.line_index === index)!;
        return [String(index), sideResult(deps.lines, index, id, await t.transcribe({ id, round, phase, line_index: index, clip: line.clip, audio: audio.get(index)! }))] as const;
      });
      const settled = await Promise.allSettled([one(deps.gemini), one(deps.qwen)]);
      const failed = settled.find(result => result.status === 'rejected');
      if (failed?.status === 'rejected') throw failed.reason;
      const [g, q] = settled.map(result => (result as PromiseFulfilledResult<Awaited<ReturnType<typeof one>>>).value);
      return { gemini: Object.fromEntries(g!), qwen: Object.fromEntries(q!) } as Record<ModelSide, Record<string, SideResult>>;
    };
    const blind = await run("blind", pending);
    const clipOf = (index: number) => roundLines.find(l => l.line_index === index)!.clip;
    const aligned = alignDual(pending.map(i => reviewItem(i, blind.gemini[String(i)]!, clipOf(i))), pending.map(i => reviewItem(i, blind.qwen[String(i)]!, clipOf(i))));
    // Only known, closed outcomes may lead to a new request: a line with a non-completed blind outcome on either side is not rechecked (user rule: unknown outcomes are
    // never resubmitted; a failed/invalid request is not silently replaced either) - it is disputed `recheck_unavailable`, for the user.
    const closed = (result: SideResult | undefined) => result?.outcome.status === "completed";
    const unavailable = new Set(pending.filter(i => !closed(blind.gemini[String(i)]) || !closed(blind.qwen[String(i)])));
    const toRecheck = aligned.filter(item => item.class === "non_common").map(item => Number(item.key.slice(5))).filter(i => !unavailable.has(i));
    const recheck = toRecheck.length ? await run("recheck", toRecheck) : { gemini: {}, qwen: {} } as Record<ModelSide, Record<string, SideResult>>;
    for (const i of toRecheck) if (!closed(recheck.gemini[String(i)]) || !closed(recheck.qwen[String(i)])) unavailable.add(i);
    const questions: DualRecheckQuestion[] = toRecheck.map(i => ({ key: key(i), question: LYRICS_CLIP_INSTRUCTION }));
    const resolved = resolveDual(aligned, { gemini: toRecheck.map(i => reviewItem(i, recheck.gemini[String(i)]!, clipOf(i))), qwen: toRecheck.map(i => reviewItem(i, recheck.qwen[String(i)]!, clipOf(i))) })
      .map((item): DualResolvedItem => unavailable.has(Number(item.key.slice(5))) ? { ...item, status: "disputed", final_tier: null, reason: "recheck_unavailable" } : item);
    const record = buildDualConsensusRecord(resolved, questions);
    const nextPending: number[] = [], nextAdjustments: RoundRecord["adjustments"] = [];
    for (const index of [...pending].sort((a, b) => a - b)) {
      const item = resolved.find(r => r.key === key(index))!, base = { line_index: index, start: timing[index]!.start, end: timing[index]!.end, round, resolved: item };
      if (item.status === "disputed") { final.set(index, { ...base, status: "disputed", reason: item.reason ?? "disputed" }); continue; }
      if (item.final_tier === "ok") { final.set(index, { ...base, status: "verified", reason: null }); continue; }
      if (round === maxRounds) { final.set(index, { ...base, status: "failed", reason: "both_models_fail_after_max_rounds" }); continue; }
      const latest = (side: ModelSide) => (recheck[side][String(index)] ?? blind[side][String(index)])?.score;
      const scores = [latest("gemini"), latest("qwen")].filter((s): s is ClipScore => !!s);
      const adjusted = adjustLineBoundary({ index, timing, initial: deps.initial[index]!, durationSec: deps.durationSec, scores, lineText: deps.lines[index]!.text, units: deps.units, regions: deps.regions });
      if (!adjusted || tried.get(index)!.has(`${adjusted.start}|${adjusted.end}`)) { final.set(index, { ...base, status: "failed", reason: "both_models_fail_boundary_adjustment_exhausted" }); continue; }
      tried.get(index)!.add(`${adjusted.start}|${adjusted.end}`);
      nextAdjustments.push({ line_index: index, from: { ...timing[index]! }, to: { start: adjusted.start, end: adjusted.end }, reason: adjusted.reason });
      timing[index] = { start: adjusted.start, end: adjusted.end };
      nextPending.push(index);
    }
    assertTimeline(timing, deps.durationSec);
    rounds.push({ round, lines: roundLines, blind, recheck, aligned, questions, record, adjustments });
    pending = nextPending; adjustments = nextAdjustments;
  }
  return { rounds, final: [...final.values()].sort((a, b) => a.line_index - b.line_index), timing };
}

/** What the run actually did with non-completed outcomes (recorded in the evidence protocol, never hardcoded):
 *  - non_completed_outcomes_rechecked: a recheck, or a later round, asked about a line whose previous outcome on either side was not completed;
 *  - unknown_outcomes_resubmitted: that, or a request receipt replaced an earlier one that may have reached the model (anything but not_sent / preparing). */
export function resubmissionAudit(rounds: RoundRecord[]): { unknown_outcomes_resubmitted: boolean; non_completed_outcomes_rechecked: boolean } {
  const sides: ModelSide[] = ["gemini", "qwen"], closed = (result: SideResult | undefined) => result?.outcome.status === "completed";
  let rechecked = false;
  rounds.forEach((round, n) => {
    for (const index of new Set([...Object.keys(round.recheck.gemini), ...Object.keys(round.recheck.qwen)])) if (!sides.every(side => closed(round.blind[side][index]))) rechecked = true;
    const previous = rounds[n - 1];
    if (previous) for (const line of round.lines) { const index = String(line.line_index); if (!sides.every(side => closed(previous.recheck[side][index] ?? previous.blind[side][index]))) rechecked = true; }
  });
  const replaced = rounds.some(round => sides.some(side => [...Object.values(round.blind[side]), ...Object.values(round.recheck[side])].some(result => {
    const path = result.outcome.receipt_path;
    if (!path || !existsSync(path)) return false;
    const receipt = JSON.parse(readFileSync(path, "utf8"));
    return (Array.isArray(receipt?.previous) ? receipt.previous : []).some((earlier: any) => earlier?.status !== "not_sent" && earlier?.status !== "preparing");
  })));
  return { unknown_outcomes_resubmitted: replaced || rechecked, non_completed_outcomes_rechecked: rechecked };
}

// ---- deliverables ---------------------------------------------------------------------------------------------------------------------------------------------------
const lrcTime = (sec: number) => { const cs = Math.max(0, Math.round(sec * 100)), m = Math.floor(cs / 6000), s = (cs % 6000) / 100; return `${String(m).padStart(2, "0")}:${s.toFixed(2).padStart(5, "0")}`; };
const srtTime = (sec: number) => { const ms = Math.max(0, Math.round(sec * 1000)), h = Math.floor(ms / 3600000), m = Math.floor(ms % 3600000 / 60000), s = Math.floor(ms % 60000 / 1000); return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")},${String(ms % 1000).padStart(3, "0")}`; };
export function renderLrc(lines: SungLine[], timing: LineTiming[], meta: { title: string; artist: string; durationSec: number }): string {
  const header = [`[ti:${meta.title}]`, ...(meta.artist.trim() ? [`[ar:${meta.artist}]`] : []), `[by:ACP lyrics-align ${LYRICS_ALIGNER_VERSION}]`, `[length:${lrcTime(meta.durationSec)}]`];
  return [...header, ...lines.map((line, index) => `[${lrcTime(timing[index]!.start)}]${line.text}`)].join("\n") + "\n";
}
export function renderSrt(lines: SungLine[], timing: LineTiming[]): string {
  return lines.map((line, index) => `${index + 1}\n${srtTime(timing[index]!.start)} --> ${srtTime(timing[index]!.end)}\n${line.text}\n`).join("\n");
}
