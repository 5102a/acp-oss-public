import {
  MV_OUTLINE_MUSIC_LABELS, MV_OUTLINE_SCENE_RUN, MV_OUTLINE_SCHEMA, MV_OUTLINE_SING_COVERAGE, MV_OUTLINE_SNAP_FRAMES, MV_SHOT_LIMITS, MvOutlineStructure,
  mvOutlineClaims, mvOutlineClock, mvOutlineFrame, mvOutlineHiddenMouth, mvOutlineInCut, mvOutlineSceneText, mvOutlineSeconds, mvOutlineSegmentFrames, mvOutlineTimeline, mvOutlineVocalFrames,
  type MvOutlineChange, type MvOutlineFrames, type MvOutlineLine, type MvOutlineSegment, type MvOutlineTimeline,
} from "./mv-outline.ts";
import { mvVocalCastIssue, mvVocalDuet, mvVocalPresentation } from "./mv-vocal-cast.ts";
import { mvPersonAgeProblem } from "./mv-preflight.ts";

/**
 * Normalization and checks of the structured MV outline (`mv-outline-v2`, docs/product-spec.md MV item 3). The page (live, before it submits), the check job after every write and the
 * confirmation run the same functions, so what the user sees is what the Runtime accepts:
 * - `normalizeMvOutline` puts right what needs no creative decision (ids, frame snapping, boundaries a few frames off a lyric gap, the lip-sync ratio) and lists each change as advice;
 * - `lintMvOutline` finds what blocks (the director could not compile it, or a rule of the user's says no) and what is only advice.
 * An outline that passes the checks, with every referenced person and scene confirmed as an asset, always assembles into a director draft that compiles (mv-director.ts).
 */

export interface MvOutlineContext {
  window: { start_frame: number; end_frame: number; scope: "excerpt" | "full"; lyric_lines: ReadonlyArray<{ srt_index: number; start_frame: number; end_frame: number; text: string }> };
  vocal_envelope: ReadonlyArray<{ start_frame: number; end_frame: number; kind: "sung" | "instrumental" }>;
  /** The director's limits (facts.limits); the route's own limits when absent. */
  limits?: { max_shots: number; min_shot_sec: number; max_shot_sec: number };
  /** The song brief's style (原曲演唱与编曲设定): the only evidence of the vocal presentation. */
  song_style?: string;
  /** Share of the window's frames that is lip-synced, when the brief sets one. */
  lip_sync_ratio?: number;
}
export interface MvOutlineFinding { code: string; severity: "blocking" | "advice"; segment_id: string | null; message: string }
export interface MvOutlineNormalized { structure: MvOutlineStructure | null; findings: MvOutlineFinding[] }
export interface MvOutlineNormalizeOptions {
  /**
   * Boundary frames the user has just set on the page. Normalization leaves a boundary at one of these frames where it is: snapping, the length fixes and the lip-sync ratio work with the
   * other boundaries, and what they cannot make up stays a finding. The Runtime never pins: an outline without blocking findings is already a fixed point of the plain normalization.
   */
  pinned_frames?: readonly number[];
}
export interface MvOutlineLegacy { theme: string; sections: string[]; characters: string[]; scenes: string[] }

/** The editor cannot fix these (it adds no segment, person or scene): the message says so. */
const REGENERATE = "请重新生成大纲";
/** Longest delivered shot the H3 grid takes with the 12-frame margin (MV_DIRECTOR_MAX_SHOT_FRAMES). */
const GRID_MAX_SHOT_FRAMES = 350;

const finding = (code: string, segment_id: string | null, message: string, severity: "blocking" | "advice" = "blocking"): MvOutlineFinding => ({ code, severity, segment_id, message: message.slice(0, 400) });
const seconds = (frames: number): string => (frames / 24).toFixed(1).replace(/\.0$/u, "");
const at = (frame: number): string => mvOutlineClock(mvOutlineSeconds(frame));
const repeats = (values: readonly string[]): string[] => [...new Set(values.filter((value, index) => values.indexOf(value) !== index))];
const segmentId = (index: number): string => `G${String(index + 1).padStart(2, "0")}`;

/** Shot length bounds in frames and the shot count limit of the window. */
export function mvOutlineBounds(ctx: Pick<MvOutlineContext, "window" | "limits">): { max_shots: number; min_frames: number; max_frames: number } {
  const full = ctx.window.scope === "full", limits = ctx.limits ?? { max_shots: full ? MV_SHOT_LIMITS.full_max_shots : MV_SHOT_LIMITS.excerpt_max_shots, min_shot_sec: MV_SHOT_LIMITS.min_shot_sec, max_shot_sec: MV_SHOT_LIMITS.max_shot_sec };
  return { max_shots: Math.min(limits.max_shots, full ? MV_SHOT_LIMITS.full_max_shots : MV_SHOT_LIMITS.excerpt_max_shots), min_frames: Math.ceil(limits.min_shot_sec * 24), max_frames: Math.min(Math.floor(limits.max_shot_sec * 24), GRID_MAX_SHOT_FRAMES) };
}

// ---- normalization --------------------------------------------------------------------------------------------------------------------------------------

interface Work { seg: MvOutlineSegment & { id: string }; start: number; end: number }

/** The structure of a reply: the object itself, or the `structure` inside it. Its `schema` is whatever this function reads, so a writer's variant spelling ("mv-outline-v2.0") costs nothing. */
function unwrap(raw: unknown): unknown {
  const isObject = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);
  const inner = isObject(raw) && isObject(raw.structure) ? raw.structure : raw;
  return isObject(inner) ? { ...inner, schema: MV_OUTLINE_SCHEMA } : inner;
}

const singBoundary = (work: readonly Work[], index: number): boolean => work[index]!.seg.performance === "sing" || work[index + 1]!.seg.performance === "sing";
const contiguous = (work: readonly Work[], index: number): boolean => work[index]!.end === work[index + 1]!.start;
const lengthOf = (item: Pick<Work, "start" | "end">): number => item.end - item.start;

/** Same-scene runs as [first, last] indexes. */
function sceneRuns(scenes: readonly string[]): Array<[number, number]> {
  const runs: Array<[number, number]> = [];
  scenes.forEach((scene, index) => { const last = runs.at(-1); if (last && scenes[last[1]] === scene) last[1] = index; else runs.push([index, index]); });
  return runs;
}
const runFrames = (work: readonly Work[], run: [number, number]): number => work[run[1]]!.end - work[run[0]]!.start;

/** Would moving the boundary after `index` to `frame` break a hard rule that holds now (shot length, vocal coverage of a sing side, the same-scene run)? */
function moveBreaks(work: readonly Work[], index: number, frame: number, timeline: MvOutlineTimeline, bounds: { min_frames: number; max_frames: number }): boolean {
  const a = work[index]!, b = work[index + 1]!, next = [{ start: a.start, end: frame }, { start: frame, end: b.end }];
  if (next.some(item => lengthOf(item) < bounds.min_frames || lengthOf(item) > bounds.max_frames)) return true;
  for (const [side, item] of [[a, next[0]!], [b, next[1]!]] as const) {
    if (side.seg.performance !== "sing") continue;
    const before = mvOutlineVocalFrames(timeline.sung, { start_frame: side.start, end_frame: side.end }) / Math.max(1, lengthOf(side));
    const after = mvOutlineVocalFrames(timeline.sung, { start_frame: item.start, end_frame: item.end }) / Math.max(1, lengthOf(item));
    if (after < MV_OUTLINE_SING_COVERAGE && after < before) return true;
  }
  const moved = work.map((item, at) => at === index ? { ...item, end: frame } : at === index + 1 ? { ...item, start: frame } : item);
  for (const run of sceneRuns(work.map(item => item.seg.scene))) {
    if (run[0] > index + 1 || run[1] < index) continue;
    const before = runFrames(work, run), after = runFrames(moved, run);
    if (after > MV_OUTLINE_SCENE_RUN.frames && after > before) return true;
  }
  return false;
}

/**
 * Puts right what needs no creative decision (section 3 of the plan), idempotent: normalizing the result again changes nothing. The changes the writer or the user would want to know about
 * are listed as advice (`normalized`); a reply without a usable structure is the blocking `structure_missing`.
 */
export function normalizeMvOutline(raw: unknown, ctx: MvOutlineContext, options: MvOutlineNormalizeOptions = {}): MvOutlineNormalized {
  const parsed = MvOutlineStructure.safeParse(unwrap(raw));
  if (!parsed.success) {
    const detail = parsed.error.issues.slice(0, 4).map(issue => `${issue.path.join(".") || "根"}：${issue.message}`).join("；");
    return { structure: null, findings: [finding("structure_missing", null, `回答里没有可用的段落表（${detail}）。${REGENERATE}`)] };
  }
  const input = parsed.data, notes: MvOutlineFinding[] = [], note = (segment: string | null, message: string) => notes.push(finding("normalized", segment, message, "advice"));
  const bounds = mvOutlineBounds(ctx), timeline = mvOutlineTimeline(ctx), windowStart = ctx.window.start_frame, windowEnd = ctx.window.end_frame;

  // 1. ids are checked before renumbering (a repeated id leaves the references as written; lint reports id_repeated); unknown references are marked so a new id never captures them
  const repeated = repeats(input.characters.map(item => item.id)).length > 0 || repeats(input.scenes.map(item => item.id)).length > 0;
  const characterIds = new Map(input.characters.map((item, index) => [item.id, `P${index + 1}`])), sceneIds = new Map(input.scenes.map((item, index) => [item.id, `C${index + 1}`]));
  const ref = (ids: Map<string, string>, id: string): string => repeated ? id : ids.get(id) ?? (id.startsWith("?") ? id : `?${id}`);
  const characters = input.characters.map((item, index) => ({ id: repeated ? item.id : `P${index + 1}`, role: item.role, description: item.description }));
  const scenes = input.scenes.map((item, index) => ({ id: repeated ? item.id : `C${index + 1}`, name: item.name, look: item.look, layout: item.layout }));
  const work: Work[] = input.segments.map((segment, order) => ({ segment, order })).sort((a, b) => (a.segment.start_sec - b.segment.start_sec) || (a.order - b.order))
    .map(({ segment }, index) => ({ seg: { ...segment, id: segmentId(index), scene: ref(sceneIds, segment.scene), people: segment.people.map(person => ref(characterIds, person)), link: { ...segment.link } },
      start: mvOutlineFrame(segment.start_sec), end: mvOutlineFrame(segment.end_sec) }));
  const pinned = new Set(options.pinned_frames ?? []);
  /** The boundary after `index` is one the user has just set: it does not move. */
  const fixed = (index: number): boolean => index >= 0 && index + 1 < work.length && contiguous(work, index) && pinned.has(work[index]!.end);

  // 2. frames: the window edges and boundaries a few frames apart snap (the later segment's start wins)
  if (work.length) {
    const first = work[0]!, last = work.at(-1)!;
    if (first.start !== windowStart && Math.abs(first.start - windowStart) <= MV_OUTLINE_SNAP_FRAMES) { note(first.seg.id, `${first.seg.id} 的起点对齐到窗口起点 ${at(windowStart)}`); first.start = windowStart; }
    if (last.end !== windowEnd && Math.abs(last.end - windowEnd) <= MV_OUTLINE_SNAP_FRAMES) { note(last.seg.id, `${last.seg.id} 的终点对齐到窗口终点 ${at(windowEnd)}`); last.end = windowEnd; }
    for (let index = 1; index < work.length; index++) {
      const prev = work[index - 1]!, item = work[index]!;
      if (prev.end !== item.start && Math.abs(item.start - prev.end) <= MV_OUTLINE_SNAP_FRAMES) { note(item.seg.id, `${prev.seg.id} 的终点 ${at(prev.end)} 对齐到 ${item.seg.id} 的起点 ${at(item.start)}`); prev.end = item.start; }
    }
  }

  // 3. a boundary touching a sing segment that misses a lyric gap by at most 12 frames moves into it (preferring the side that leaves both segments long enough)
  for (let index = 0; index + 1 < work.length; index++) {
    if (!contiguous(work, index) || !singBoundary(work, index) || fixed(index)) continue;
    const a = work[index]!, b = work[index + 1]!, frame = a.end;
    if (mvOutlineInCut(timeline, frame)) continue;
    const left = timeline.cut_intervals.filter(item => item.end_frame < frame).at(-1)?.end_frame, right = timeline.cut_intervals.find(item => item.start_frame > frame)?.start_frame;
    const options = [left, right].filter((value): value is number => value !== undefined && Math.abs(value - frame) <= MV_OUTLINE_SNAP_FRAMES && value > a.start && value < b.end);
    const roomy = (value: number): boolean => value - a.start >= bounds.min_frames && b.end - value >= bounds.min_frames;
    const best = options.sort((x, y) => (Number(roomy(y)) - Number(roomy(x))) || (Math.abs(x - frame) - Math.abs(y - frame)) || (x - y))[0];
    if (best === undefined) continue;
    note(b.seg.id, `${a.seg.id} 和 ${b.seg.id} 的分界从 ${at(frame)} 挪到 ${at(best)}，落在两句歌词之间`);
    a.end = best; b.start = best;
  }

  // 3b. a segment at most 12 frames too short or too long takes the difference from (or gives it to) a neighbour that stays valid
  const fillLengths = (): boolean => {
    let changed = false;
    for (let index = 0; index < work.length; index++) {
      const item = work[index]!, short = bounds.min_frames - lengthOf(item), long = lengthOf(item) - bounds.max_frames;
      const need = short > 0 && short <= MV_OUTLINE_SNAP_FRAMES ? short : long > 0 && long <= MV_OUTLINE_SNAP_FRAMES ? -long : 0;
      if (!need) continue;
      // growing: the boundary after the segment moves later, the one before moves earlier; shrinking: the other way round (never further than 12 frames past the needed point)
      const range = (from: number, step: number): number[] => Array.from({ length: MV_OUTLINE_SNAP_FRAMES + 1 }, (_, k) => from + step * k);
      const moves: Array<{ boundary: number; frames: number[]; neighbour: Work }> = [];
      if (index + 1 < work.length && contiguous(work, index) && !fixed(index)) moves.push({ boundary: index, frames: range(item.end + need, need > 0 ? 1 : -1), neighbour: work[index + 1]! });
      if (index > 0 && contiguous(work, index - 1) && !fixed(index - 1)) moves.push({ boundary: index - 1, frames: range(item.start - need, need > 0 ? -1 : 1), neighbour: work[index - 1]! });
      moves.sort((x, y) => need > 0 ? lengthOf(y.neighbour) - lengthOf(x.neighbour) : lengthOf(x.neighbour) - lengthOf(y.neighbour));
      for (const move of moves) {
        const frame = move.frames.find(value => (!singBoundary(work, move.boundary) || mvOutlineInCut(timeline, value)) && !moveBreaks(work, move.boundary, value, timeline, bounds));
        if (frame === undefined) continue;
        const a = work[move.boundary]!, b = work[move.boundary + 1]!;
        note(item.seg.id, `${item.seg.id} ${need > 0 ? "太短" : "太长"}，${a.seg.id} 和 ${b.seg.id} 的分界从 ${at(a.end)} 挪到 ${at(frame)}`);
        a.end = frame; b.start = frame; changed = true;
        break;
      }
    }
    return changed;
  };

  // 4. the lip-sync ratio: only boundaries between a sing and an act segment move, inside their lyric gap, in order, and never past a hard rule
  const target = ctx.lip_sync_ratio === undefined ? null : Math.round((windowEnd - windowStart) * ctx.lip_sync_ratio);
  const sung = (): number => work.reduce((sum, item) => sum + (item.seg.performance === "sing" ? lengthOf(item) : 0), 0);
  /** Where each boundary the ratio moved was before the first move and is now (the note names them). */
  const ratioMoves = new Map<number, { from: number; to: number }>();
  const fitRatio = (): boolean => {
    let moved = false;
    for (let index = 0; target !== null && index + 1 < work.length && Math.abs(target - sung()) > 1; index++) {
      const a = work[index]!, b = work[index + 1]!;
      if (!contiguous(work, index) || fixed(index) || (a.seg.performance === "sing") === (b.seg.performance === "sing")) continue;
      const frame = a.end, gap = timeline.cut_intervals.find(item => item.start_frame <= frame && frame <= item.end_frame);
      if (!gap) continue;
      const diff = target - sung(), direction = (diff > 0) === (a.seg.performance === "sing") ? 1 : -1;
      let step = Math.min(Math.abs(diff), direction > 0 ? gap.end_frame - frame : frame - gap.start_frame);
      while (step > 0 && moveBreaks(work, index, frame + direction * step, timeline, bounds)) step--;
      if (step <= 0) continue;
      a.end = frame + direction * step; b.start = a.end; moved = true;
      ratioMoves.set(index, { from: ratioMoves.get(index)?.from ?? frame, to: a.end });
    }
    return moved;
  };
  // repeated until nothing moves, so normalizing the result again changes nothing (a move of one step can make room for the other)
  const sungBefore = sung();
  for (let pass = 0; pass < 2 * work.length + 2; pass++) { const filled = fillLengths(), fitted = fitRatio(); if (!filled && !fitted) break; }
  if (target !== null && sung() !== sungBefore) {
    const moves = [...ratioMoves].sort(([x], [y]) => x - y).filter(([, move]) => move.from !== move.to)
      .map(([index, move]) => `${work[index]!.seg.id} 和 ${work[index + 1]!.seg.id} 的分界从 ${at(move.from)} 挪到 ${at(move.to)}`);
    note(null, `按对口型占比微调了唱段与演段的分界：${moves.length ? `${moves.join("；")}，` : ""}唱段共 ${sungBefore} 帧 → ${sung()} 帧（目标 ${target} 帧）`);
  }

  // 5. the lead singer comes first in a sing segment; 6. links: the first segment opens, the rest cut; scene and subject changes are derived, time and angle stay as declared
  const roles = new Map(characters.map(item => [item.id, item.role]));
  const segments: MvOutlineSegment[] = work.map((item, index) => {
    let people = [...item.seg.people];
    if (item.seg.performance === "sing") { const lead = people.findIndex(person => roles.get(person) === "lead_singer"); if (lead > 0) people = [people[lead]!, ...people.filter((_, k) => k !== lead)]; }
    const prev = index > 0 ? work[index - 1]!.seg : null, declared = item.seg.link.change ?? [], reason = (item.seg.link.reason ?? "").trim();
    const change: MvOutlineChange[] = !prev ? [] : [
      ...(item.seg.scene !== prev.scene ? ["scene" as const] : []),
      ...(people[0] && !prev.people.includes(people[0]) ? ["subject" as const] : []),
      ...(["time", "angle"] as const).filter(kind => declared.includes(kind)),
    ];
    const emotion = item.seg.emotion?.trim();
    return { id: item.seg.id, start_sec: mvOutlineSeconds(item.start), end_sec: mvOutlineSeconds(item.end), music: item.seg.music, performance: item.seg.performance, scene: item.seg.scene, people,
      beat: item.seg.beat, action: item.seg.action, start_state: item.seg.start_state, end_state: item.seg.end_state, camera: item.seg.camera,
      link: { kind: prev ? "cut" : "opening", change, reason: prev ? reason : reason || "首段建立人物、空间与时间" }, ...(emotion ? { emotion } : {}) };
  });
  return { structure: { schema: MV_OUTLINE_SCHEMA, logline: input.logline, characters, scenes, segments }, findings: notes };
}

// ---- derived fields -------------------------------------------------------------------------------------------------------------------------------------

const sceneText = mvOutlineSceneText;

/** The four fields every older reader knows (the assets sync by these texts, the read-only pages show them), derived from the structure and trimmed. */
export function mvOutlineLegacyFields(structure: Pick<MvOutlineStructure, "logline" | "characters" | "scenes" | "segments">): MvOutlineLegacy {
  return {
    theme: structure.logline.trim().slice(0, 1000),
    sections: structure.segments.map((segment, index) => `${segment.id ?? segmentId(index)} ${mvOutlineClock(segment.start_sec)}–${mvOutlineClock(segment.end_sec)} ${MV_OUTLINE_MUSIC_LABELS[segment.music]}｜${segment.beat.trim()}`.slice(0, 1000).trim()),
    characters: structure.characters.map(item => item.description.trim().slice(0, 300).trim()),
    scenes: structure.scenes.map(item => sceneText(item).slice(0, 300).trim()),
  };
}

// ---- checks ---------------------------------------------------------------------------------------------------------------------------------------------

const RISKY_TERMS = ["镜子", "镜面", "倒影", "反光", "玻璃", "手机屏幕", "屏幕", "按钮", "按键", "打字", "文字", "招牌", "字幕", "人群", "路人", "甩镜", "快速", "旋转", "天黑", "天亮", "下雨", "雨停", "消失", "突然出现", "多门", "狭小", "电梯"];
const OFF_FRAME_TERMS = ["窗外的城市", "远处", "远方", "散景", "对面楼"];
const FACE_TERMS = ["正脸", "面向镜头", "看向镜头", "直视", "面部特写", "嘴"];
/** The terms a text contains; a term inside a longer one that matched is left out (屏幕 inside 手机屏幕). */
const termsIn = (text: string, terms: readonly string[]): string[] => {
  const found = terms.filter(term => text.includes(term));
  return found.filter(term => !found.some(other => other !== term && other.includes(term)));
};
const quoted = (terms: readonly string[]): string => terms.map(term => `「${term}」`).join("");
const distance = (gap: MvOutlineFrames, frame: number): number => frame < gap.start_frame ? gap.start_frame - frame : frame > gap.end_frame ? frame - gap.end_frame : 0;
const percent = (ratio: number): string => `${Math.round(ratio * 1000) / 10}%`;

/**
 * Could some legal sing segment hold this line (both ends on a lyric gap or a window edge, a legal length, vocals over at least half)? A small search, nearest gaps first. A line sung past the
 * window's end can end its segment on that edge.
 */
function singFits(line: MvOutlineLine, timeline: MvOutlineTimeline, bounds: { min_frames: number; max_frames: number }): boolean {
  const edge = (frame: number): MvOutlineFrames => ({ start_frame: frame, end_frame: frame });
  const points = [edge(timeline.window.start_frame), ...timeline.cut_intervals, edge(timeline.window.end_frame)], sungEnd = Math.min(line.sung_end_frame, timeline.window.end_frame);
  const heads = points.filter(point => point.start_frame <= line.start_frame).reverse(), tails = points.filter(point => point.end_frame >= sungEnd);
  for (const head of heads) {
    const s0 = Math.min(head.end_frame, line.start_frame);
    for (const tail of tails) {
      let start = s0, end = Math.max(tail.start_frame, sungEnd);
      if (end - start > bounds.max_frames) break;
      if (end - start < bounds.min_frames) {
        const extra = bounds.min_frames - (end - start), grow = Math.min(extra, tail.end_frame - end);
        end += grow; start -= Math.min(extra - grow, start - head.start_frame);
      }
      if (end - start < bounds.min_frames || end - start > bounds.max_frames) continue;
      if (mvOutlineVocalFrames(timeline.sung, { start_frame: start, end_frame: end }) >= MV_OUTLINE_SING_COVERAGE * (end - start)) return true;
    }
  }
  return false;
}

const SOFT_LENGTH: Record<string, readonly [string, number, number]> = {
  logline: ["主线", 8, 120], description: ["描述", 10, 200], name: ["名称", 2, 16], look: ["外观与光线", 10, 120], layout: ["空间布局", 10, 140],
  beat: ["节拍", 4, 80], action: ["动作", 10, 200], start_state: ["起始状态", 6, 140], end_state: ["结束状态", 6, 140], camera: ["机位", 6, 120], reason: ["关系理由", 4, 120], emotion: ["情绪", 0, 80],
};

/**
 * The checks of a normalized outline (section 4.2 of the plan). Blocking: the director could not compile it, the page would show what cannot be made, or a rule of the user's says no.
 * Advice: listed for the writer and the user, never a stop.
 */
export function lintMvOutline(structure: MvOutlineStructure, ctx: MvOutlineContext): MvOutlineFinding[] {
  const out: MvOutlineFinding[] = [];
  const add = (code: string, segment: string | null, message: string, severity: "blocking" | "advice" = "blocking"): void => { out.push(finding(code, segment, message, severity)); };
  const bounds = mvOutlineBounds(ctx), timeline = mvOutlineTimeline(ctx), windowStart = ctx.window.start_frame, windowEnd = ctx.window.end_frame;
  const segments = structure.segments, frames = segments.map(mvOutlineSegmentFrames), ids = segments.map((segment, index) => segment.id ?? segmentId(index));
  const lengths = frames.map(range => range.end_frame - range.start_frame);
  const characters = new Map(structure.characters.map(item => [item.id, item])), scenes = new Map(structure.scenes.map(item => [item.id, item]));
  const legacy = mvOutlineLegacyFields(structure), sceneName = (id: string): string => scenes.get(id)?.name ?? id.replace(/^\?/u, "");

  // ids, references and counts
  const repeatedIds = [...repeats(structure.characters.map(item => item.id)), ...repeats(structure.scenes.map(item => item.id))];
  if (repeatedIds.length) add("id_repeated", null, `人物或场景编号重复（${repeatedIds.join("、")}），段落分不清引用的是谁。${REGENERATE}`);
  if (repeats(legacy.characters).length) add("description_repeated", null, "有两个人物的描述完全相同：每个人物的描述要能区分（外貌、发型或服装写出差别）");
  if (repeats(legacy.scenes).length) add("description_repeated", null, "有两个场景的名称、外观和布局完全相同：每个场景要能区分，或者合并成一个");
  if (!structure.scenes.length || structure.characters.length > 20 || structure.scenes.length > 20) add("scene_required", null, `至少要有 1 个场景，人物和场景各不超过 20 个。${REGENERATE}`);
  if (segments.length < 3 || segments.length > bounds.max_shots) add("segment_count", null, `段落要有 3–${bounds.max_shots} 段，现在是 ${segments.length} 段。${REGENERATE}`);

  // the timeline
  for (let index = 0; index < segments.length; index++) {
    const id = ids[index]!, range = frames[index]!, length = lengths[index]!;
    if (index > 0) {
      const prev = frames[index - 1]!;
      if (range.start_frame === prev.start_frame) add("timeline_order", id, `${ids[index - 1]} 和 ${id} 的起点相同（${at(range.start_frame)}）：每段从上一段的终点开始`);
      else if (range.start_frame < prev.end_frame) add("timeline_overlap", id, `${ids[index - 1]} 和 ${id} 重叠了 ${seconds(prev.end_frame - range.start_frame)} 秒：段落要首尾相接`);
      else if (range.start_frame > prev.end_frame) add("timeline_gap", id, `${ids[index - 1]} 和 ${id} 之间空了 ${seconds(range.start_frame - prev.end_frame)} 秒：段落要首尾相接`);
    }
    if (length < bounds.min_frames) add("segment_too_short", id, `${id} 只有 ${seconds(Math.max(0, length))} 秒，每段至少 ${seconds(bounds.min_frames)} 秒：挪动分界，让相邻段分一点时间给它`);
    else if (length > bounds.max_frames) {
      const room = (index > 0 ? Math.max(0, bounds.max_frames - lengths[index - 1]!) : 0) + (index + 1 < segments.length ? Math.max(0, bounds.max_frames - lengths[index + 1]!) : 0);
      add("segment_too_long", id, `${id} 有 ${seconds(length)} 秒，每段最长 ${seconds(bounds.max_frames)} 秒：${room >= length - bounds.max_frames ? "挪动分界，把多出的时间分给相邻段" : `相邻段也装不下多出的时间，${REGENERATE}`}`);
    }
  }
  if (segments.length && (frames[0]!.start_frame !== windowStart || frames.at(-1)!.end_frame !== windowEnd))
    add("window_not_covered", null, `段落要从 ${at(windowStart)} 连续覆盖到 ${at(windowEnd)}，现在是 ${at(frames[0]!.start_frame)}–${at(frames.at(-1)!.end_frame)}`);

  // people
  segments.forEach((segment, index) => {
    const id = ids[index]!, unknown = segment.people.filter(person => !characters.has(person));
    if (!scenes.has(segment.scene)) add("ref_unknown", id, `${id} 的场景 ${segment.scene.replace(/^\?/u, "")} 不在场景表里`);
    if (unknown.length) add("ref_unknown", id, `${id} 的人物 ${unknown.map(person => person.replace(/^\?/u, "")).join("、")} 不在人物表里`);
    if (segment.people.length > 3) add("people_limit", id, `${id} 有 ${segment.people.length} 个人物，每段最多 3 人`);
    if (new Set(segment.people).size !== segment.people.length) add("people_repeated", id, `${id} 里同一个人物写了两次`);
  });

  // singing
  const style = ctx.song_style ?? "", vocal = mvVocalPresentation(style), singing = segments.some(segment => segment.performance === "sing");
  if (singing && !vocal) add("vocal_unknown", null, mvVocalDuet(style) ? "原曲是男女对唱，本期不安排对口型：把唱段都改成演" : "原曲的演唱设定里看不出是女声还是男声，不能安排对口型：把唱段都改成演");
  const casts = new Map<string, string[]>();
  segments.forEach((segment, index) => {
    if (segment.performance !== "sing") return;
    const id = ids[index]!, range = frames[index]!, length = lengths[index]!, lead = segment.people[0] ? characters.get(segment.people[0]) : undefined;
    if (!lead || lead.role !== "lead_singer") add("sing_needs_lead", id, `${id} 是唱段，要有主唱（role 为 lead_singer 的人物）出镜；actor 只演不唱`);
    else casts.set(lead.id, [...(casts.get(lead.id) ?? []), id]);
    const vocalFrames = mvOutlineVocalFrames(timeline.sung, range);
    if (length > 0 && vocalFrames < MV_OUTLINE_SING_COVERAGE * length) add("sing_without_vocal", id, `${id}（${at(range.start_frame)}–${at(range.end_frame)}）只有 ${Math.round((vocalFrames / length) * 100)}% 的时间有人声，唱段至少要一半：改成演，或挪到有人声的地方`);
    if (length > 0 && !mvOutlineClaims(timeline, range).length) add("sing_without_line", id, `${id} 里没有一句歌词从这里开始：唱段要包含整句歌词，否则改成演`);
  });
  if (vocal) for (const [person, used] of casts) {
    const issue = mvVocalCastIssue(style, characters.get(person)!.description);
    if (issue) add("vocal_cast", used[0]!, `主唱 ${person}（${used.join("、")}）：${issue}。在人物描述里写明${vocal === "female" ? "女性" : "男性"}`);
  }
  for (let index = 0; index + 1 < segments.length; index++) {
    const a = frames[index]!, b = frames[index + 1]!;
    if (a.end_frame !== b.start_frame || (segments[index]!.performance !== "sing" && segments[index + 1]!.performance !== "sing")) continue;
    const frame = a.end_frame;
    if (mvOutlineInCut(timeline, frame)) continue;
    const line = timeline.lines.find(item => item.start_frame < frame && frame < Math.max(item.sung_end_frame, item.start_frame + 1));
    const near = [...timeline.cut_intervals].sort((x, y) => distance(x, frame) - distance(y, frame))[0];
    add("sung_line_split", segments[index]!.performance === "sing" ? ids[index]! : ids[index + 1]!,
      `${ids[index]} 和 ${ids[index + 1]} 的分界 ${at(frame)} 切在${line ? `「${line.text}」` : "一句歌词"}中间：碰到唱段的分界要落在两句之间的空隙里${near ? `（最近的空隙在 ${at(near.start_frame)}–${at(near.end_frame)}）` : ""}`);
  }

  // every chorus group's last line is sung on camera (user decision U1), when the film sings at all
  if (singing) {
    for (let index = 0; index < segments.length; index++) {
      if (segments[index]!.music !== "chorus") continue;
      let last = index;
      while (segments[last + 1]?.music === "chorus") last++;
      const group = ids.slice(index, last + 1), label = group.length > 1 ? `${group[0]}–${group.at(-1)}` : group[0]!;
      const claimed = frames.slice(index, last + 1).flatMap((range, k) => mvOutlineClaims(timeline, range).map(line => ({ line, at: index + k })));
      index = last;
      if (!claimed.length) { add("chorus_last_line_offscreen", group[0]!, `副歌 ${label} 里没有归属的歌词，这一条只作提醒`, "advice"); continue; }
      const final = claimed.reduce((x, y) => y.line.start_frame >= x.line.start_frame ? y : x);
      if (segments[final.at]!.performance === "sing") continue;
      const text = `副歌 ${label} 的最后一句「${final.line.text}」落在演段 ${ids[final.at]} 里`;
      if (ctx.lip_sync_ratio !== undefined) add("chorus_last_line_offscreen", ids[final.at]!, `${text}。本次设了对口型占比，以占比为准，这一条只作提醒`, "advice");
      else if (!singFits(final.line, timeline, bounds)) add("chorus_last_line_offscreen", ids[final.at]!, `${text}。这一句前后找不到长度合适、人声够一半的唱段，这一条只作提醒`, "advice");
      else add("chorus_last_line_offscreen", ids[final.at]!, `${text}：每组副歌的最后一句要在镜头前唱出来。把这一段改成唱（主唱出镜），分界落在这句前后的空隙里`);
    }
  }

  // scenes: a hard cut inside one scene needs a big change; a run is capped (user decision U2); coming back to a scene is a time jump
  const seen = new Set<string>();
  segments.forEach((segment, index) => {
    const id = ids[index]!, prev = segments[index - 1], change = segment.link.change ?? [];
    if (prev && prev.scene === segment.scene && !change.some(kind => kind === "subject" || kind === "time" || kind === "angle"))
      add("same_scene_cut", id, `${ids[index - 1]} 和 ${id} 都在「${sceneName(segment.scene)}」，主角、时间和机位都没变就硬切：换主角，或声明 time（时间跳跃）或 angle（大幅换位并换轴或景别），或换一个场景`);
    if (prev && prev.scene !== segment.scene && seen.has(segment.scene) && !change.includes("time"))
      add("scene_reentry", id, `${id} 回到了前面用过的「${sceneName(segment.scene)}」：回到用过的场景要声明 time（时间跳跃），或换一个场景`);
    seen.add(segment.scene);
  });
  for (const [first, last] of sceneRuns(segments.map(segment => segment.scene))) {
    const count = last - first + 1, duration = frames[last]!.end_frame - frames[first]!.start_frame;
    if (count > MV_OUTLINE_SCENE_RUN.segments || duration > MV_OUTLINE_SCENE_RUN.frames)
      add("same_scene_run", ids[first]!, `${ids[first]}–${ids[last]} 连续 ${count} 段、${seconds(duration)} 秒都在「${sceneName(segments[first]!.scene)}」：同一场景最多连续 ${MV_OUTLINE_SCENE_RUN.segments} 段、${MV_OUTLINE_SCENE_RUN.frames / 24} 秒，中间换到别的场景`);
  }

  // people's age, and the lengths the downstream accepts
  for (const person of structure.characters) { const problem = mvPersonAgeProblem(person.description); if (problem) add("person_age", null, `人物 ${person.id}：${problem}`); }
  const hard = (label: string, segment: string | null, text: string, min: number, max: number): void => { if (text.length < min || text.length > max) add("text_limit", segment, `${label}要 ${min}–${max} 字，现在是 ${text.length} 字`); };
  hard("主线", null, structure.logline, 2, 600);
  for (const person of structure.characters) hard(`人物 ${person.id} 的描述`, null, person.description, 1, 300);
  for (const scene of structure.scenes) hard(`场景 ${scene.id} 的名称、外观与布局合起来`, null, sceneText(scene), 1, 300);
  segments.forEach((segment, index) => {
    const id = ids[index]!;
    hard(`${id} 的节拍`, id, segment.beat, 4, 200);
    hard(`${id} 的动作`, id, segment.action, 4, 400);
    hard(`${id} 的起始状态`, id, segment.start_state, 4, 300);
    hard(`${id} 的结束状态`, id, segment.end_state, 4, 300);
    hard(`${id} 与上一段的关系理由`, id, segment.link.reason ?? "", 4, 300);
  });

  if (ctx.lip_sync_ratio !== undefined) {
    const ratio = ctx.lip_sync_ratio, target = Math.round((windowEnd - windowStart) * ratio);
    const actual = segments.reduce((sum, segment, index) => sum + (segment.performance === "sing" ? Math.max(0, lengths[index]!) : 0), 0);
    if (Math.abs(actual - target) > 1) add("lip_sync_ratio", null, actual < target
      ? `对口型要占 ${percent(ratio)}（${target} 帧），唱段现在共 ${actual} 帧，还差 ${target - actual} 帧（约 ${seconds(target - actual)} 秒）：把一段有歌词、有人声的演段改成唱，或延长唱段`
      : `对口型要占 ${percent(ratio)}（${target} 帧），唱段现在共 ${actual} 帧，多了 ${actual - target} 帧（约 ${seconds(actual - target)} 秒）：把一段唱段改成演，或缩短唱段`);
  }

  // advice
  const actions = new Map<string, string>();
  segments.forEach((segment, index) => {
    const id = ids[index]!, length = lengths[index]!, text = [segment.action, segment.start_state, segment.end_state, segment.camera].join(" ");
    if (length > 300) add("render_slow", id, `${id} 有 ${seconds(length)} 秒：超过 12.5 秒的镜头云端生成更慢、更容易出错，能拆短更稳`, "advice");
    if (segment.people.length >= 2) add("multi_person", id, `${id} 同框 ${segment.people.length} 人：人越多越容易串脸、串嘴，能少就少`, "advice");
    const key = segment.action.replace(/[\s\p{P}\p{S}]+/gu, "");
    if (key && actions.has(key)) add("action_repeated", id, `${id} 的动作和 ${actions.get(key)} 完全相同：重复的段落也要有看得见的发展`, "advice"); else if (key) actions.set(key, id);
    const risky = termsIn(text, RISKY_TERMS), off = termsIn(text, OFF_FRAME_TERMS);
    if (risky.length || off.length) add("risky_terms", id, `${id} 写到了${quoted([...risky, ...off])}：${[risky.length ? "这些画面生成时容易出错" : "", off.length ? "画面外的东西模型会切镜或拉远去拍" : ""].filter(Boolean).join("；")}，能换就换`, "advice");
    const lead = segment.people.some(person => characters.get(person)?.role === "lead_singer");
    if (mvOutlineHiddenMouth({ performance: segment.performance, has_lead_singer: lead, frames: frames[index]!, sung: timeline.sung })) {
      const face = termsIn(text, FACE_TERMS);
      if (face.length) add("hidden_mouth_conflict", id, `${id} 有人声而主唱不唱，主唱只能以背影、侧背或远景出现，这里却写了${quoted(face)}`, "advice");
    }
  });
  for (const scene of structure.scenes) {
    const risky = termsIn(`${scene.look} ${scene.layout}`, [...RISKY_TERMS, ...OFF_FRAME_TERMS]);
    if (risky.length) add("risky_terms", null, `场景 ${scene.id}「${scene.name}」写到了${quoted(risky)}：这些东西生成时容易出错，能换就换`, "advice");
  }
  if (structure.characters.length > 4) add("many_characters", null, `人物有 ${structure.characters.length} 个：人越多，越难保持每个人前后一致`, "advice");
  const sceneCap = ctx.window.scope === "full" ? 6 : 3;
  if (structure.scenes.length > sceneCap) add("many_scenes", null, `场景有 ${structure.scenes.length} 个，${ctx.window.scope === "full" ? "整首歌" : "短版"}建议不超过 ${sceneCap} 个`, "advice");
  const soft = (owner: string, segment: string | null, fields: Record<string, string | undefined>): void => {
    const off = Object.entries(fields).flatMap(([key, text]) => {
      const [label, min, max] = SOFT_LENGTH[key]!, length = (text ?? "").length;
      return length > max || (length > 0 && length < min) ? [`${label}建议 ${min ? `${min}–` : "不超过 "}${max} 字（现在 ${length} 字）`] : [];
    });
    if (off.length) add("soft_length", segment, `${owner}：${off.join("；")}`, "advice");
  };
  soft("主线", null, { logline: structure.logline });
  for (const person of structure.characters) soft(`人物 ${person.id}`, null, { description: person.description });
  for (const scene of structure.scenes) soft(`场景 ${scene.id}`, null, { name: scene.name, look: scene.look, layout: scene.layout });
  segments.forEach((segment, index) => soft(ids[index]!, ids[index]!, { beat: segment.beat, action: segment.action, start_state: segment.start_state, end_state: segment.end_state, camera: segment.camera, reason: segment.link.reason, emotion: segment.emotion }));
  return out;
}

export interface MvOutlineCheck {
  /** The normalized structure, or null when the reply had none. */
  structure: MvOutlineStructure | null;
  /** The outline as stored: the derived older fields plus the structure. */
  outline: (MvOutlineLegacy & { structure: MvOutlineStructure }) | null;
  /** Blocking findings first, then the normalization's changes, then the advice. */
  findings: MvOutlineFinding[];
  blocking: number;
}

/** Normalize, then check: the one call of the check job, the confirmation and the page (which alone passes the boundary it has just set as pinned). */
export function checkMvOutline(raw: unknown, ctx: MvOutlineContext, options: MvOutlineNormalizeOptions = {}): MvOutlineCheck {
  const normalized = normalizeMvOutline(raw, ctx, options), count = (items: readonly MvOutlineFinding[]): number => items.filter(item => item.severity === "blocking").length;
  if (!normalized.structure) return { structure: null, outline: null, findings: normalized.findings, blocking: count(normalized.findings) };
  const lint = lintMvOutline(normalized.structure, ctx);
  const findings = [...lint.filter(item => item.severity === "blocking"), ...normalized.findings, ...lint.filter(item => item.severity === "advice")];
  return { structure: normalized.structure, outline: { ...mvOutlineLegacyFields(normalized.structure), structure: normalized.structure }, findings, blocking: count(findings) };
}

/** The findings as at most `max` lines, one per rule (a job's issues, the page's summary): the first message and where else the rule fired. */
export function mvOutlineIssueLines(findings: readonly MvOutlineFinding[], max = 20): string[] {
  const groups = new Map<string, MvOutlineFinding[]>();
  for (const item of findings) { const key = `${item.severity}:${item.code}`; groups.set(key, [...(groups.get(key) ?? []), item]); }
  return [...groups.values()].sort((a, b) => Number(a[0]!.severity === "advice") - Number(b[0]!.severity === "advice")).slice(0, max).map(group => {
    const where = [...new Set(group.slice(1).map(item => item.segment_id).filter((id): id is string => Boolean(id)))];
    return `${group[0]!.message}${group.length > 1 ? `（同类还有 ${group.length - 1} 处${where.length ? `：${where.slice(0, 8).join("、")}` : ""}）` : ""}`.slice(0, 400);
  });
}

// ---- the page's editor ----------------------------------------------------------------------------------------------------------------------------------

export interface MvOutlineBoundaryOption { frame: number; seconds: number; label: string; disabled: boolean; reason: string | null; current: boolean }

/**
 * Where the boundary after segment `index` may go (the editor's drop-down), on the normalized timeline: a boundary that touches a sing segment only inside a lyric gap, one between two act
 * segments in 12-frame steps (and on the gaps' ends); both sides 1.5–14 s. A point that would leave a sing side with vocals under half, or make a same-scene run longer than 56 s, is listed
 * but disabled, with the reason.
 */
export function mvOutlineBoundaryOptions(structure: MvOutlineStructure, ctx: MvOutlineContext, index: number): MvOutlineBoundaryOption[] {
  const segments = structure.segments;
  if (index < 0 || index + 1 >= segments.length) return [];
  const bounds = mvOutlineBounds(ctx), timeline = mvOutlineTimeline(ctx), frames = segments.map(mvOutlineSegmentFrames);
  const a = frames[index]!, b = frames[index + 1]!, current = a.end_frame, ids = segments.map((segment, k) => segment.id ?? segmentId(k));
  const lo = Math.max(a.start_frame + bounds.min_frames, b.end_frame - bounds.max_frames), hi = Math.min(b.end_frame - bounds.min_frames, a.start_frame + bounds.max_frames);
  const sing = segments[index]!.performance === "sing" || segments[index + 1]!.performance === "sing";
  const points = new Set<number>();
  for (const gap of timeline.cut_intervals) { if (sing) for (let frame = gap.start_frame; frame < gap.end_frame; frame += 6) points.add(frame); points.add(gap.start_frame); points.add(gap.end_frame); }
  if (!sing) for (let frame = lo; frame <= hi; frame += 12) points.add(frame);
  const candidates = [...points].filter(frame => frame >= lo && frame <= hi);
  if (current > a.start_frame && current < b.end_frame && a.end_frame === b.start_frame) candidates.push(current);
  const runs = sceneRuns(segments.map(segment => segment.scene)).filter(run => run[0] <= index + 1 && run[1] >= index);
  return [...new Set(candidates)].sort((x, y) => x - y).map(frame => {
    let reason: string | null = null;
    const sides = [{ k: index, range: { start_frame: a.start_frame, end_frame: frame } }, { k: index + 1, range: { start_frame: frame, end_frame: b.end_frame } }];
    if (frame < lo || frame > hi) reason = "两边的段落都要在 1.5–14 秒内";
    else if (sing && !mvOutlineInCut(timeline, frame)) reason = "切在一句歌词中间";
    else {
      const thin = sides.find(side => segments[side.k]!.performance === "sing" && mvOutlineVocalFrames(timeline.sung, side.range) < MV_OUTLINE_SING_COVERAGE * (side.range.end_frame - side.range.start_frame));
      if (thin) reason = `${ids[thin.k]} 的人声会不到一半`;
      const long = runs.find(run => {
        const start = run[0] === index + 1 ? frame : frames[run[0]]!.start_frame, end = run[1] === index ? frame : frames[run[1]]!.end_frame;
        return end - start > MV_OUTLINE_SCENE_RUN.frames && end - start > frames[run[1]]!.end_frame - frames[run[0]]!.start_frame;
      });
      if (!reason && long) reason = `同一场景会连续超过 ${MV_OUTLINE_SCENE_RUN.frames / 24} 秒`;
    }
    return { frame, seconds: mvOutlineSeconds(frame), label: at(frame), disabled: reason !== null, reason, current: frame === current };
  });
}

/** The page's and the director's per-segment facts: frames, the lines the segment claims, and whether the lead singer must hide the mouth. */
export function mvOutlineSegmentFacts(structure: MvOutlineStructure, ctx: Pick<MvOutlineContext, "window" | "vocal_envelope">): Array<{ id: string; frames: MvOutlineFrames; lines: MvOutlineLine[]; hidden_mouth: boolean }> {
  const timeline = mvOutlineTimeline(ctx), roles = new Map(structure.characters.map(item => [item.id, item.role]));
  return structure.segments.map((segment, index) => {
    const frames = mvOutlineSegmentFrames(segment);
    return { id: segment.id ?? segmentId(index), frames, lines: mvOutlineClaims(timeline, frames),
      hidden_mouth: mvOutlineHiddenMouth({ performance: segment.performance, has_lead_singer: segment.people.some(person => roles.get(person) === "lead_singer"), frames, sung: timeline.sung }) };
  });
}

// ---- feasibility of the lip-sync ratio ------------------------------------------------------------------------------------------------------------------

export const MV_OUTLINE_RATIO_FIX = "占比开工后不能改。请结束本制作，重新创建时不设占比，或设为 0。";

/** Checked before the first write, only when the brief sets a ratio: a ratio no outline can meet stops the production with an explanation instead of three failed writes (section 5.4). */
export function mvOutlineFeasibility(ctx: MvOutlineContext): { code: "MV_LIP_SYNC_RATIO_INFEASIBLE"; message: string } | null {
  if (ctx.lip_sync_ratio === undefined) return null;
  const bounds = mvOutlineBounds(ctx), timeline = mvOutlineTimeline(ctx), total = ctx.window.end_frame - ctx.window.start_frame, target = Math.round(total * ctx.lip_sync_ratio);
  if (target === 0) return null;
  const stop = (reason: string) => ({ code: "MV_LIP_SYNC_RATIO_INFEASIBLE" as const, message: `${reason}${MV_OUTLINE_RATIO_FIX}` });
  if (target < bounds.min_frames) return stop(`对口型占比 ${percent(ctx.lip_sync_ratio)} 只有 ${seconds(target)} 秒，比最短的唱段（${seconds(bounds.min_frames)} 秒）还短，做不到。`);
  const style = ctx.song_style ?? "";
  if (!mvVocalPresentation(style)) return stop(`${mvVocalDuet(style) ? "原曲是男女对唱" : "原曲的演唱设定里看不出是女声还是男声"}，本期不能安排对口型，设了占比就做不到。`);
  const sung = mvOutlineVocalFrames(timeline.sung, timeline.window);
  if (target > 2 * sung) return stop(`对口型要 ${seconds(target)} 秒，这段音乐里只有 ${seconds(sung)} 秒有人声，唱段至少一半时间要有人声，做不到。`);
  return null;
}
