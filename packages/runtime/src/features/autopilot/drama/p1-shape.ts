import type { AutopilotJobRow, Decision, Facts } from "../types.ts";
import { DRAMA_JOB, DRAMA_SETUP_ATTEMPTS, isPassed, jobsOf, resultOf, type DramaKindFacts, type GridResult } from "./model.ts";
import { DRAMA_RETRY_COOLDOWN_MS, finishedMs, intent, lastMessage, waiting } from "./planner-util.ts";
import type { DramaStepContext } from "./planner-step-context.ts";
import { v1TemplateOf } from "./plans/v1.ts";

/**
 * The two-hander shape of an accepted P1 (plan section 9.3 step 3, decision 7: v1 is one episode with at most two main characters). The storyboard and shot templates of v1 take two people
 * and one scene per segment, so a P1 outside that shape cannot be drawn. Checked by the planner after P1 is accepted and before the roles and scenes are made: a P1 that does not fit counts as
 * one failed P1 attempt, the run is sent back to P1 and it is written again (the existing P1 rule: three attempts per round).
 *
 * What the platform already enforces before this point, so that this check is the planner's explicit gate and not a second copy: the Bible draft allows at most two characters
 * (`DramaBibleDraft`) and the P1 validator wants the segments to name exactly the Bible's characters, so more than two main characters cannot pass P1 today; the segment contract
 * (`SopPlannedSegment`) wants every speaker and every line's speaker among the segment's characters; the P1 producer refuses segment ids other than the frozen grid's. The check reads
 * the accepted document again because a run made under other rules (an older Bible, a page rollback) can reach this point too, and because a segment with more than two of the (at most two)
 * characters is the one rule nothing else states.
 */
export const DRAMA_MAX_MAIN_CHARACTERS = 2;
export const DRAMA_MAX_CHARACTERS_PER_SEGMENT = 2;
/** The runtime job that records a P1 attempt the shape check refused and sends the run back to P1 (executed by storyboard-jobs.ts). */
export const P1_SHAPE_JOB = "breakdown.p1_shape" as const;

/** One accepted P1 segment as the shape check reads it: the people in frame and everyone who speaks in it (declared speakers and the speakers of its lines). */
export interface P1ShapeSegment { id: string; characters: string[]; speakers: string[] }
/** The accepted P1 the facts read: its SOP attempt, its segments, and the same segments as the quality gate reads them (lengths and dialogue windows). */
export interface P1ShapeFacts { attempt: number; segments: P1ShapeSegment[]; quality: P1QualitySegment[] }
/** What a shape job leaves behind. `revised` = the run was sent back to P1 (the normal end of the job); false = it could not be. */
export interface P1ShapeResult { p1_attempt: number; p1_job_id: string | null; problems: string[]; revised: boolean }

/** The problems of a P1 against the two-hander shape and the frozen grid (empty = it fits). Pure. */
export function checkP1Shape(segments: readonly P1ShapeSegment[], gridIds: readonly string[]): string[] {
  const problems: string[] = [];
  const main = [...new Set(segments.flatMap(s => s.characters))];
  if (main.length > DRAMA_MAX_MAIN_CHARACTERS) problems.push(`主要角色有 ${main.length} 个（${main.join("、")}），这一期最多 ${DRAMA_MAX_MAIN_CHARACTERS} 个`);
  for (const s of segments) if (s.characters.length > DRAMA_MAX_CHARACTERS_PER_SEGMENT) problems.push(`${s.id} 同框 ${s.characters.length} 人，最多 ${DRAMA_MAX_CHARACTERS_PER_SEGMENT} 人`);
  for (const s of segments) {
    const outside = s.speakers.filter(id => !s.characters.includes(id));
    if (outside.length) problems.push(`${s.id} 的说话人 ${[...new Set(outside)].join("、")} 不在该段角色里`);
  }
  // The shot-video graphs (plans/v1.ts) take only some shapes; a segment none takes would stop the production at V1, after the paid roles and storyboards.
  for (const s of segments) if (s.characters.length <= DRAMA_MAX_CHARACTERS_PER_SEGMENT && !v1TemplateOf({ characters: s.characters.length, speakers: new Set(s.speakers).size }))
    problems.push(`${s.id} 是 ${s.characters.length} 人同框、${new Set(s.speakers).size} 人说话，没有对应的镜头视频模板：每段要两位主角同框，其中一到两人说话`);
  const ids = segments.map(s => s.id);
  if (ids.length !== gridIds.length || ids.some((id, i) => id !== gridIds[i])) problems.push(`分镜有 ${ids.length} 段，冻结网格是 ${gridIds.length} 段（${gridIds.join("、")}）`);
  return problems;
}

// ---- the quality gate of an accepted P1 (decision: a "合格短剧" baseline) ------------------------------------------------------------------------------------------

/**
 * The deterministic quality gate of an accepted P1 (p1-shape.ts). Where checkP1Shape asks whether the segments can be drawn, this asks whether they can be *heard*: every line has a
 * real speaking window, the window holds what the line says at a human pace, and the segment leaves room to breathe. It runs on the same accepted document, from the same facts, in the
 * same step: a P1 that fails is sent back to P1 exactly as a misfit shape is, so the writer rewrites it with the concrete problems in hand instead of paying for a cut nobody can follow.
 *
 * The numbers are delivery facts of Chinese speech, not taste: a short drama line read at a natural pace lands near 4 to 5 characters a second; over ~6.5 a line cannot be spoken in its
 * window without sounding rushed, and the native H3 audio then drifts off the lips. Below 1 a second the window is essentially silent. The segment is what is generated in one take, so
 * the lines have to leave head and tail room for an entrance and an exit.
 */
/** Characters per second a single line may ask for before it cannot be read in its window (above: 读不完). */
export const P1_MAX_CHARS_PER_SECOND = 6.5;
/** Characters per second below which a line's window is effectively silent (an empty, unmotivated beat in a 短剧). */
export const P1_MIN_CHARS_PER_SECOND = 1;
/** Head/tail room of a segment the dialogue must leave free for the entrance, the reaction and the cut (seconds). */
export const P1_DIALOGUE_HEADROOM_SEC = 0.3;
/** The largest share of a segment's length the dialogue windows may fill (the rest is breathing, action and the cut). */
export const P1_MAX_DIALOGUE_RATIO = 0.85;
/** How many characters a window needs per spoken second; used only to phrase the "shorten the line or widen the window" advice. */
const CHINESE_CHARS_PER_SECOND = 4.5;

/** The dialogue windows of one segment, as the quality gate reads them (the P1 segment's own `dialogue`, in document order). */
export interface P1QualityLine { speaker: string; text: string; start_sec: number; end_sec: number }
/** One P1 segment as the quality gate reads it: its id, its frozen length, and its lines. */
export interface P1QualitySegment { id: string; duration_sec: number; dialogue: readonly P1QualityLine[] }

/** Spoken length of a line: its Chinese characters and words, ignoring whitespace and punctuation (which take almost no time to say). */
export function spokenCharacterCount(text: string): number {
  const body = text.replace(/<d>|<\/d>/g, "").replace(/\[Chinese\]/g, "");
  return [...body.replace(/[\s\p{P}\p{S}]/gu, "")].length;
}

const round2 = (value: number): number => Math.round(value * 100) / 100;

/**
 * The quality problems of an accepted P1 (empty = it passes). Pure: no I/O, no clock, and it never throws on a segment it cannot read — an unreadable window is itself a problem.
 *
 * (a) every window is a real interval (end > start), inside [0, duration_sec], and the windows in a segment neither overlap nor run backwards;
 * (b) what each line says fits its window: over P1_MAX_CHARS_PER_SECOND it cannot be spoken in time (改名 or 加长窗口), under P1_MIN_CHARS_PER_SECOND the window is silent;
 * (c) the segment keeps room to breathe: the first window starts after the head room, the last ends before the tail room, and the windows do not fill the whole segment.
 *
 * Each message names the segment, the line and the fix, so the P1 rewrite has something to act on.
 */
export function checkP1DramaQuality(segments: readonly P1QualitySegment[]): string[] {
  const problems: string[] = [];
  for (const segment of segments) {
    const at = segment.id || "(无 id 的段)", duration = Number(segment.duration_sec);
    if (!Number.isFinite(duration) || duration <= 0) { problems.push(`${at} 的 duration_sec 不是正数，没法核对对白时间窗`); continue; }
    const lines = segment.dialogue ?? [];
    let previousEnd = -Infinity;
    for (const [index, line] of lines.entries()) {
      const label = `${at} 第 ${index + 1} 句（${line.speaker || "未写说话人"}「${line.text.length > 12 ? `${line.text.slice(0, 12)}…` : line.text}」）`;
      const start = Number(line.start_sec), end = Number(line.end_sec), window = end - start;
      if (!Number.isFinite(start) || !Number.isFinite(end) || !(end > start)) { problems.push(`${label}：end_sec 必须大于 start_sec（现在是 ${line.start_sec}→${line.end_sec}）`); continue; }
      if (start < 0 || end > duration) { problems.push(`${label}：时间窗 ${round2(start)}–${round2(end)} 秒超出本段 0–${round2(duration)} 秒，把它挪回段内`); continue; }
      if (start < previousEnd) { problems.push(`${label}：从 ${round2(start)} 秒开始，和上一句结束的 ${round2(previousEnd)} 秒重叠；两句要对齐成前一句说完后一句才开口`); }
      previousEnd = Math.max(previousEnd, end);
      const chars = spokenCharacterCount(line.text);
      const rate = chars / window;
      if (rate > P1_MAX_CHARS_PER_SECOND) {
        const needed = round2(chars / CHINESE_CHARS_PER_SECOND);
        problems.push(`${label}：${window.toFixed(2)} 秒要说 ${chars} 个字（约 ${rate.toFixed(1)} 字/秒），超过 ${P1_MAX_CHARS_PER_SECOND} 字/秒读不完；把台词删短到 ${Math.max(1, Math.floor(window * P1_MAX_CHARS_PER_SECOND))} 字以内，或把时间窗加长到约 ${needed} 秒`);
      } else if (chars > 0 && rate < P1_MIN_CHARS_PER_SECOND) {
        problems.push(`${label}：${window.toFixed(2)} 秒只说 ${chars} 个字（约 ${rate.toFixed(1)} 字/秒），这一段几乎没声音；把时间窗收紧到约 ${round2(chars / CHINESE_CHARS_PER_SECOND)} 秒，或把台词写满这一步的情绪`);
      }
      if (chars === 0) problems.push(`${label}：台词是空的，删掉这句，或者写出这句要说什么`);
    }
    if (!lines.length) continue;
    const ordered = [...lines].filter(line => Number.isFinite(Number(line.start_sec)) && Number.isFinite(Number(line.end_sec)) && Number(line.end_sec) > Number(line.start_sec));
    if (!ordered.length) continue;
    const first = Math.min(...ordered.map(line => Number(line.start_sec))), last = Math.max(...ordered.map(line => Number(line.end_sec)));
    if (first < P1_DIALOGUE_HEADROOM_SEC) problems.push(`${at}：第一句在 ${round2(first)} 秒就开口，本段开头要留至少 ${P1_DIALOGUE_HEADROOM_SEC} 秒给人物入画和动作，把第一句往后挪`);
    if (duration - last < P1_DIALOGUE_HEADROOM_SEC) problems.push(`${at}：最后一句到 ${round2(last)} 秒，本段结尾要留至少 ${P1_DIALOGUE_HEADROOM_SEC} 秒给反应和切点，把最后一句提前或删短`);
    const spoken = ordered.reduce((sum, line) => sum + (Number(line.end_sec) - Number(line.start_sec)), 0), ratio = spoken / duration;
    if (ratio > P1_MAX_DIALOGUE_RATIO) problems.push(`${at}：对白占了 ${Math.round(ratio * 100)}% 的时长（上限 ${Math.round(P1_MAX_DIALOGUE_RATIO * 100)}%），这一段没有呼吸；删掉一两句或缩短时间窗，留出动作与停顿`);
  }
  return problems;
}

/**
 * The gates of an accepted P1 before the roles and scenes are made: the two-hander shape (checkP1Shape) and the quality of its sound (checkP1DramaQuality). One list of the
 * problems that send it back; empty = it goes on. Pure.
 */
export function checkP1Gate(shapeSegments: readonly P1ShapeSegment[], gridIds: readonly string[], qualitySegments: readonly P1QualitySegment[]): string[] {
  return [...checkP1Shape(shapeSegments, gridIds), ...checkP1DramaQuality(qualitySegments)];
}

const shapeRows = (jobs: readonly AutopilotJobRow[], round: number) => jobsOf(jobs, P1_SHAPE_JOB, round);
export function p1ShapeRejections(jobs: readonly AutopilotJobRow[], round: number): Map<string, string> {
  const rejected = new Map<string, string>();
  for (const row of shapeRows(jobs, round)) {
    const result = resultOf<P1ShapeResult>(row);
    if (result?.revised && result.p1_job_id) rejected.set(result.p1_job_id, `文字分镜不符合双人戏形状：${result.problems.join("；")}`);
  }
  return rejected;
}

/**
 * The shape step: null when the accepted P1 fits (or cannot be read: the cast step says so), or when the roles and scenes have started (rewriting P1 then would throw away paid or approved work;
 * the S1 plan check stops a segment it cannot draw instead). Otherwise the job that sends P1 back; a job that could not do it is tried a few times, then the production stops until the cooldown.
 */
export function p1ShapeStep(facts: Facts<DramaKindFacts>, ctx: DramaStepContext): Decision | null {
  const run = facts.kind_facts.run, a1 = run?.stages.A1, shape = facts.kind_facts.storyboard?.p1;
  if (!run?.stages.P1?.accepted || !shape || a1?.started || a1?.accepted || (a1?.outputs ?? 0) > 0) return null;
  const grid = resultOf<GridResult>([...facts.jobs].reverse().find(j => j.job_key === DRAMA_JOB.grid && isPassed(j)));
  const problems = checkP1Gate(shape.segments, grid?.segment_ids ?? shape.segments.map(s => s.id), shape.quality);
  if (!problems.length) return null;
  const round = facts.production.round, mine = shapeRows(facts.jobs, round).filter(row => (row.intent as { p1_attempt?: number }).p1_attempt === shape.attempt);
  const last = mine.at(-1), label = "文字分镜不符合双人戏形状，退回重写";
  if (mine.length >= DRAMA_SETUP_ATTEMPTS && facts.now_ms - finishedMs(last) < DRAMA_RETRY_COOLDOWN_MS)
    return { kind: "blocked", waiting: waiting("environment", `退回文字分镜没有成功：${lastMessage(last)}。修好后点「继续」或运行 acp autopilot drive。`), reason: `${P1_SHAPE_JOB} failed ${mine.length} times` };
  const p1Job = [...jobsOf(facts.jobs, DRAMA_JOB.p1, round)].reverse().find(isPassed) ?? [...facts.jobs].reverse().find(j => j.job_key === DRAMA_JOB.p1 && isPassed(j));
  return { kind: "run", intent: intent({ step: "breakdown", key: P1_SHAPE_JOB, label, capability: "runtime",
    payload: { project_id: ctx.project_id, run_id: ctx.run_id, p1_attempt: shape.attempt, p1_job_id: p1Job?.job_id ?? null, problems } }, mine.length + 1, Math.max(DRAMA_SETUP_ATTEMPTS, mine.length + 1)) };
}
