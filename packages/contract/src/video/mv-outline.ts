import { z } from "zod";

/**
 * The structured MV outline (docs/product-spec.md, MV item 3; schema `mv-outline-v2`): the setting of the whole film plus a table of segments, where one segment is one independently generated
 * shot (the single-shot route, 1.5–14 s). Cuts happen only between segments. Leaf module: it depends on zod only, so `mv-direction.ts` (MvOutline.structure) and `mv-director.ts` (the
 * compile-time hidden-mouth rule) import it without a cycle. The checks and the normalization live in `mv-outline-lint.ts`.
 * Time base: the song clock at 24 frames per second (MV_FPS of mv-direction.ts; tests pin the two equal).
 */
export const MV_OUTLINE_SCHEMA = "mv-outline-v2" as const;
export const MV_OUTLINE_FPS = 24;
/** Boundaries this close (frames) snap together; the director compiler uses the same tolerance (MV_DIRECTOR_SNAP_FRAMES). */
export const MV_OUTLINE_SNAP_FRAMES = 12;
/** The single-shot route: 1.5–14 s per shot; at most 12 shots for an excerpt and 99 for a full song (facts-run.ts builds the director's limits from these). */
export const MV_SHOT_LIMITS = { min_shot_sec: 1.5, max_shot_sec: 14, excerpt_max_shots: 12, full_max_shots: 99 } as const;
/** A same-scene run (consecutive segments in one scene) is at most this long (user decision U2, 2026-11-14). */
export const MV_OUTLINE_SCENE_RUN = { segments: 4, frames: 56 * 24 } as const;
/** A sing segment needs measured vocals over at least this share of its frames (the same share as MV_SING_MIN_VOCAL_COVERAGE). */
export const MV_OUTLINE_SING_COVERAGE = 0.5;
/** An act segment whose frames overlap measured vocals by at least this much is one where the lead singer must not show the mouth. */
export const MV_OUTLINE_HIDDEN_MOUTH_FRAMES = 12;

export const MV_OUTLINE_MUSIC = ["intro", "verse", "pre_chorus", "chorus", "bridge", "interlude", "outro"] as const;
export type MvOutlineMusic = (typeof MV_OUTLINE_MUSIC)[number];
export const MV_OUTLINE_MUSIC_LABELS: Readonly<Record<MvOutlineMusic, string>> = { intro: "前奏", verse: "主歌", pre_chorus: "导歌", chorus: "副歌", bridge: "桥段", interlude: "间奏", outro: "尾奏" };
/** What changes from the previous segment. `scene` and `subject` are derived by the normalization; the writer declares only `time` and `angle`. */
export const MV_OUTLINE_CHANGES = ["scene", "subject", "time", "angle"] as const;
export type MvOutlineChange = (typeof MV_OUTLINE_CHANGES)[number];

// Lenient shape: types, required fields and generous caps only. Lengths that matter downstream are checks (text_limit, soft_length), so a long field is a finding the editor can fix, not an
// answer that does not parse.
const Text = (max: number) => z.string().trim().max(max);
const Ref = Text(40).min(1);

export const MvOutlineCharacter = z.object({
  id: Ref,
  /** lead_singer: sings on camera; actor: only acts. */
  role: z.enum(["lead_singer", "actor"]),
  /** 18–25 岁、男性或女性、外貌、发型、服装、随身道具；全片锁定。 */
  description: Text(400).min(1),
});
export type MvOutlineCharacter = z.infer<typeof MvOutlineCharacter>;

/** One place in one light. The same place at another time of day is another scene. */
export const MvOutlineScene = z.object({ id: Ref, name: Text(32).min(1), look: Text(240).min(1), layout: Text(280).min(1) });
export type MvOutlineScene = z.infer<typeof MvOutlineScene>;

export const MvOutlineLink = z.object({
  kind: z.enum(["opening", "cut"]).optional(),
  change: z.array(z.enum(MV_OUTLINE_CHANGES)).max(4).optional(),
  reason: Text(300).optional(),
});
export type MvOutlineLink = z.infer<typeof MvOutlineLink>;

export const MvOutlineSegment = z.object({
  id: Text(40).optional(),
  /** Song clock seconds, inside the window; segments meet end to end. */
  start_sec: z.number().finite().nonnegative(),
  end_sec: z.number().finite().nonnegative(),
  music: z.enum(MV_OUTLINE_MUSIC),
  /** sing: the lead singer sings every line of the segment on camera; act: acting over the song. */
  performance: z.enum(["sing", "act"]),
  scene: Ref,
  /** At most three; the first is the segment's main person (in a sing segment, the lead singer). */
  people: z.array(Ref).max(6),
  beat: Text(200),
  action: Text(400),
  start_state: Text(300),
  end_state: Text(300),
  camera: Text(240),
  link: MvOutlineLink.default({}),
  emotion: Text(160).optional(),
});
export type MvOutlineSegment = z.infer<typeof MvOutlineSegment>;

export const MvOutlineStructure = z.object({
  schema: z.literal(MV_OUTLINE_SCHEMA).default(MV_OUTLINE_SCHEMA),
  logline: Text(600).min(1),
  characters: z.array(MvOutlineCharacter).max(20),
  scenes: z.array(MvOutlineScene).min(1).max(20),
  segments: z.array(MvOutlineSegment).min(1).max(99),
});
export type MvOutlineStructure = z.infer<typeof MvOutlineStructure>;
export type MvOutlineStructureInput = z.input<typeof MvOutlineStructure>;

// ---- frames ---------------------------------------------------------------------------------------------------------------------------------------------

export interface MvOutlineFrames { start_frame: number; end_frame: number }
export const mvOutlineFrame = (seconds: number): number => Math.round(seconds * MV_OUTLINE_FPS);
/** Seconds of a frame, to the millisecond: `mvOutlineFrame(mvOutlineSeconds(f)) === f` for every frame. */
export const mvOutlineSeconds = (frame: number): number => Math.round((frame / MV_OUTLINE_FPS) * 1000) / 1000;
export const mvOutlineSegmentFrames = (segment: Pick<MvOutlineSegment, "start_sec" | "end_sec">): MvOutlineFrames => ({ start_frame: mvOutlineFrame(segment.start_sec), end_frame: mvOutlineFrame(segment.end_sec) });
export const mvOutlineOverlap = (a: MvOutlineFrames, b: MvOutlineFrames): number => Math.max(0, Math.min(a.end_frame, b.end_frame) - Math.max(a.start_frame, b.start_frame));
export const mvOutlineVocalFrames = (sung: readonly MvOutlineFrames[], range: MvOutlineFrames): number => sung.reduce((sum, run) => sum + mvOutlineOverlap(run, range), 0);
/**
 * `0:05`, `1:12.5`, `0:17.75`: minutes and seconds, with up to two decimals when the time is not a whole second. Every place that shows an outline time uses it (the boundary drop-downs
 * offer quarter seconds, so a note that says where a boundary moved names the same point the drop-down shows).
 */
export function mvOutlineClock(seconds: number): string {
  const hundredths = Math.round(seconds * 100), minutes = Math.floor(hundredths / 6000), rest = (hundredths - minutes * 6000) / 100;
  return `${minutes}:${rest < 10 ? "0" : ""}${rest.toFixed(2).replace(/\.?0+$/u, "")}`;
}

// ---- timeline -------------------------------------------------------------------------------------------------------------------------------------------

export interface MvOutlineTimelineInput {
  window: { start_frame: number; end_frame: number; lyric_lines: ReadonlyArray<{ srt_index: number; start_frame: number; end_frame: number; text: string }> };
  vocal_envelope: ReadonlyArray<{ start_frame: number; end_frame: number; kind: "sung" | "instrumental" }>;
}
export interface MvOutlineLine {
  srt_index: number; text: string;
  /** The SRT cue. */
  start_frame: number; end_frame: number;
  /** First to last measured sung frame inside the cue (breaths included); the end is exclusive. The cue itself when no vocal is measured in it. */
  sung_start_frame: number; sung_end_frame: number;
  measured: boolean;
  /** How many lines of the window have the same words (a hint for repeated chorus lines). */
  repeats: number;
}
export interface MvOutlineTimeline {
  window: MvOutlineFrames;
  /** Measured sung runs, merged and clipped to the window. */
  sung: MvOutlineFrames[];
  /** Lines whose SRT start lies in the window, in order; a segment claims the lines whose SRT start it contains. */
  lines: MvOutlineLine[];
  /** Where a boundary touching a sing segment may fall (both ends inclusive; an inverted interval is empty and left out). */
  cut_intervals: MvOutlineFrames[];
  /** Stretches of at least 2 s without vocals inside the window. */
  instrumental_gaps: MvOutlineFrames[];
}

/** The comparable words of a lyric line (no spaces, punctuation or symbols; lower case): two lines with the same key are the same line sung again. */
export const mvOutlineLineKey = (text: string): string => text.replace(/[\s\p{P}\p{S}]+/gu, "").toLowerCase();
const lineKey = mvOutlineLineKey;
/**
 * How often each line is sung (by `mvOutlineLineKey`), over the lines given. Over the whole song's SRT this is the chorus hint of the outline prompt (`repeats`): an excerpt's window holds
 * only some of a chorus's repeats, so the planner counts the run's whole `source/lyrics.srt` (facts-run.ts) instead of `window.lyric_lines`.
 */
export function mvOutlineLineCounts(lines: ReadonlyArray<{ text: string }>): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const line of lines) { const key = lineKey(line.text); if (key) counts[key] = (counts[key] ?? 0) + 1; }
  return counts;
}

/** The sung runs of an envelope as ordered, disjoint ranges (touching or overlapping runs are merged). */
export function mvOutlineSungRuns(envelope: MvOutlineTimelineInput["vocal_envelope"]): MvOutlineFrames[] {
  const runs = envelope.filter(item => item.kind === "sung" && item.end_frame > item.start_frame).map(item => ({ start_frame: item.start_frame, end_frame: item.end_frame }))
    .sort((a, b) => a.start_frame - b.start_frame), merged: MvOutlineFrames[] = [];
  for (const run of runs) {
    const last = merged.at(-1);
    if (last && run.start_frame <= last.end_frame) last.end_frame = Math.max(last.end_frame, run.end_frame); else merged.push({ ...run });
  }
  return merged;
}

/** The song as the outline sees it (section 4.1 of the plan): shared by the prompt, the page, the checks and the director. */
export function mvOutlineTimeline(input: MvOutlineTimelineInput): MvOutlineTimeline {
  const start = input.window.start_frame, end = input.window.end_frame, runs = mvOutlineSungRuns(input.vocal_envelope);
  const sung = runs.map(run => ({ start_frame: Math.max(run.start_frame, start), end_frame: Math.min(run.end_frame, end) })).filter(run => run.end_frame > run.start_frame);
  const counts = new Map<string, number>();
  for (const line of input.window.lyric_lines) { const key = lineKey(line.text); if (key) counts.set(key, (counts.get(key) ?? 0) + 1); }
  const lines = input.window.lyric_lines
    .filter(line => line.start_frame >= start && line.start_frame < end && line.end_frame > line.start_frame && line.text.trim())
    .map((line, order) => ({ line, order })).sort((a, b) => (a.line.start_frame - b.line.start_frame) || (a.order - b.order))
    .map(({ line }): MvOutlineLine => {
      const inside = runs.filter(run => run.end_frame > line.start_frame && run.start_frame < line.end_frame);
      return { srt_index: line.srt_index, text: line.text.trim(), start_frame: line.start_frame, end_frame: line.end_frame,
        sung_start_frame: inside.length ? Math.max(line.start_frame, inside[0]!.start_frame) : line.start_frame,
        sung_end_frame: inside.length ? Math.min(line.end_frame, inside.at(-1)!.end_frame) : line.end_frame,
        measured: inside.length > 0, repeats: counts.get(lineKey(line.text)) ?? 1 };
    });
  const raw: MvOutlineFrames[] = lines.length ? [
    { start_frame: start, end_frame: lines[0]!.start_frame },
    ...lines.slice(1).map((line, index) => ({ start_frame: lines[index]!.sung_end_frame, end_frame: line.start_frame })),
    { start_frame: lines.at(-1)!.sung_end_frame, end_frame: end },
  ] : [{ start_frame: start, end_frame: end }];
  const cut_intervals = raw.map(item => ({ start_frame: Math.max(start, item.start_frame), end_frame: Math.min(end, item.end_frame) })).filter(item => item.start_frame <= item.end_frame);
  const instrumental_gaps: MvOutlineFrames[] = [];
  let cursor = start;
  for (const run of [...sung, { start_frame: end, end_frame: end }]) {
    if (run.start_frame - cursor >= 2 * MV_OUTLINE_FPS) instrumental_gaps.push({ start_frame: cursor, end_frame: run.start_frame });
    cursor = Math.max(cursor, run.end_frame);
  }
  return { window: { start_frame: start, end_frame: end }, sung, lines, cut_intervals, instrumental_gaps };
}

export const mvOutlineInCut = (timeline: Pick<MvOutlineTimeline, "cut_intervals">, frame: number): boolean => timeline.cut_intervals.some(item => item.start_frame <= frame && frame <= item.end_frame);
/** The lines a segment claims: those whose SRT start it contains (the director compiler claims lyrics the same way). */
export const mvOutlineClaims = (timeline: Pick<MvOutlineTimeline, "lines">, range: MvOutlineFrames): MvOutlineLine[] => timeline.lines.filter(line => line.start_frame >= range.start_frame && line.start_frame < range.end_frame);

// ---- the hidden mouth -----------------------------------------------------------------------------------------------------------------------------------

/**
 * An act segment that shows the lead singer while the song's vocals play: the audience would read a closed or moving mouth as lip sync that does not match, so the lead singer is seen only
 * from behind, in rear three-quarter view or at a distance. One rule for the check (advice), the outline prompt and the director compiler (which injects the constraint into the prompts).
 */
export function mvOutlineHiddenMouth(input: { performance: "sing" | "act"; has_lead_singer: boolean; frames: MvOutlineFrames; sung: readonly MvOutlineFrames[] }): boolean {
  return input.performance === "act" && input.has_lead_singer && mvOutlineVocalFrames(input.sung, input.frames) >= MV_OUTLINE_HIDDEN_MOUTH_FRAMES;
}

// ---- what changed between two outlines (the replan of an edited outline: only the affected segments are redone) ------------------------------------------------

/** The text a scene's asset is made from and synced by (`名称：外观。空间：布局`); the older `scenes` field is this text cut to 300 characters. */
export const mvOutlineSceneText = (scene: Pick<MvOutlineScene, "name" | "look" | "layout">): string => `${scene.name.trim()}：${scene.look.trim().replace(/[。．.；;，,、\s]+$/u, "")}。空间：${scene.layout.trim()}`;

/** What of a segment can change; a change of any of them changes the shot the segment becomes, so its creative fields and its first frame are made again. */
export const MV_OUTLINE_SEGMENT_FIELDS = ["time", "performance", "scene", "people", "beat", "action", "states", "camera", "link", "emotion"] as const;
export type MvOutlineSegmentField = (typeof MV_OUTLINE_SEGMENT_FIELDS)[number];
export const MV_OUTLINE_SEGMENT_FIELD_LABELS: Readonly<Record<MvOutlineSegmentField, string>> = {
  time: "时间", performance: "唱／演", scene: "场景", people: "人物", beat: "节拍", action: "动作", states: "起止状态", camera: "机位", link: "与上一段的关系", emotion: "情绪",
};
export interface MvOutlineSegmentChange { index: number; id: string; fields: MvOutlineSegmentField[] }
type Compared = Pick<MvOutlineStructure, "characters" | "scenes" | "segments">;

/**
 * Segment by segment (G0i against G0i), what changed from the outline a storyboard was made from to a newer one; null when the two have a different number of segments (every shot is new
 * then). Scene and people are compared by what they are, so an edited scene or person changes every segment that uses it: the scene by its asset text, the people in order (the first is the
 * main person) by role and the text their asset is made from (the first 300 characters of the description, like the asset sync). The link compares its kind, its changes (declared and
 * derived) and its reason, so a segment whose previous segment now changes scene or subject has changed too. The logline and the music section change no shot. The page (which shots a
 * confirmation would redo) and the Runtime (which shots it redoes) both call this.
 */
export function mvOutlineSegmentChanges(before: Compared, after: Compared): MvOutlineSegmentChange[] | null {
  if (before.segments.length !== after.segments.length) return null;
  const text = (value: string | undefined): string => (value ?? "").trim();
  const sceneOf = (outline: Compared, ref: string): string => { const scene = outline.scenes.find(item => item.id === ref); return scene ? `scene:${mvOutlineSceneText(scene).slice(0, 300).trim()}` : `ref:${ref}`; };
  const peopleOf = (outline: Compared, refs: readonly string[]): string => JSON.stringify(refs.map(ref => { const person = outline.characters.find(item => item.id === ref); return person ? [person.role, text(person.description).slice(0, 300).trim()] : ["ref", ref]; }));
  const linkOf = (segment: MvOutlineSegment): string => JSON.stringify([segment.link.kind ?? null, [...(segment.link.change ?? [])].sort(), text(segment.link.reason)]);
  return after.segments.map((next, index) => {
    const prev = before.segments[index]!, fields: MvOutlineSegmentField[] = [];
    if (mvOutlineFrame(prev.start_sec) !== mvOutlineFrame(next.start_sec) || mvOutlineFrame(prev.end_sec) !== mvOutlineFrame(next.end_sec)) fields.push("time");
    if (prev.performance !== next.performance) fields.push("performance");
    if (sceneOf(before, prev.scene) !== sceneOf(after, next.scene)) fields.push("scene");
    if (peopleOf(before, prev.people) !== peopleOf(after, next.people)) fields.push("people");
    if (text(prev.beat) !== text(next.beat)) fields.push("beat");
    if (text(prev.action) !== text(next.action)) fields.push("action");
    if (text(prev.start_state) !== text(next.start_state) || text(prev.end_state) !== text(next.end_state)) fields.push("states");
    if (text(prev.camera) !== text(next.camera)) fields.push("camera");
    if (linkOf(prev) !== linkOf(next)) fields.push("link");
    if (text(prev.emotion) !== text(next.emotion)) fields.push("emotion");
    return { index, id: next.id ?? `G${String(index + 1).padStart(2, "0")}`, fields };
  });
}

// ---- preflight groups (user decision U3) ----------------------------------------------------------------------------------------------------------------

/** A short, stable digest of a text (not a security hash; it keys the page's evidence to the content it was written for). */
export function mvOutlineTextDigest(text: string): string {
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (let index = 0; index < text.length; index++) { const code = text.charCodeAt(index); h1 = Math.imul(h1 ^ code, 2654435761); h2 = Math.imul(h2 ^ code, 1597334677); }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return `${(h2 >>> 0).toString(16).padStart(8, "0")}${(h1 >>> 0).toString(16).padStart(8, "0")}`;
}

export interface MvOutlinePreflightGroup { id: string; label: string; digest: string; segment_ids: string[] }
/**
 * The outline's preflight items: consecutive segments of the same music section form one item (`section_<k>`). Both the confirmation (after the normalization) and the page use this, so the
 * ids always agree; the page keeps a group's evidence while its digest stays the same.
 */
export function mvOutlinePreflightGroups(structure: Pick<MvOutlineStructure, "segments">): MvOutlinePreflightGroup[] {
  const groups: MvOutlineSegment[][] = [];
  for (const segment of structure.segments) {
    const last = groups.at(-1);
    if (last && last[0]!.music === segment.music) last.push(segment); else groups.push([segment]);
  }
  return groups.map((group, index) => {
    const first = group[0]!, last = group.at(-1)!, ids = group.map((segment, at) => segment.id ?? `#${index + 1}.${at + 1}`);
    return { id: `section_${index + 1}`, segment_ids: ids,
      label: `${MV_OUTLINE_MUSIC_LABELS[first.music]}：${ids.length > 1 ? `${ids[0]}–${ids.at(-1)}` : ids[0]}（${mvOutlineClock(first.start_sec)}–${mvOutlineClock(last.end_sec)}）`,
      digest: mvOutlineTextDigest(JSON.stringify(group)) };
  });
}
