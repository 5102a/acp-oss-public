import { z } from "zod";
import { AvsTemplateId, AvsTemplateParams } from "./avs-contract-v1.ts";
import { MvOutlineStructure } from "./mv-outline.ts";

const Time = z.number().finite().nonnegative();
const Identity = z.object({ material_id: z.string().min(1), sha256: z.string().regex(/^[a-f0-9]{64}$/), duration_seconds: Time.positive() }).strict();
const Engine = z.enum(["narrative", "performance", "concept", "atmosphere"]);

export const MVDirectionPlan = z.object({
  schema_version: z.literal(1), timing_status: z.enum(["verified", "provisional"]),
  source_audio: Identity.nullable(), brief: z.string().min(1), director_premise: z.string().min(1),
  primary_engine: Engine,
  creative_sections: z.array(z.object({
    id: z.string().min(1), start_seconds: Time.nullable(), end_seconds: Time.nullable(),
    sound_basis: z.string().min(1), visual_function: z.string().min(1),
    audiovisual_relation: z.enum(["sync", "parallel", "counterpoint", "silence", "bridge"]),
    visual_development: z.string().min(1),
  }).strict()).min(1),
  production_constraints: z.object({
    workflow_id: z.string().min(1), workflow_revision: z.string().min(1),
    min_seconds: Time.positive(), max_seconds: Time.positive(),
    time_quantum_seconds: Time.positive().nullable(),
    storyboard_panels: z.number().int().positive().nullable(),
  }).strict().nullable(),
  production_segments: z.array(z.object({
    id: z.string().min(1), section_ids: z.array(z.string().min(1)).min(1),
    start_seconds: Time, end_seconds: Time.positive(),
    performance: z.enum(["sing", "emotion", "dance", "visual"]),
    action: z.string().min(1), camera_motivation: z.string().min(1),
    start_state: z.string().min(1), end_state: z.string().min(1),
    local_cues_seconds: z.array(Time),
    references: z.array(z.object({ material_id: z.string().min(1), sha256: z.string().regex(/^[a-f0-9]{64}$/), role: z.string().min(1) }).strict()),
    creative_freedom: z.string().min(1), prohibited_misreadings: z.array(z.string().min(1)),
  }).strict()),
  motifs: z.array(z.object({ name: z.string().min(1), establish: z.string().min(1), develop: z.string().min(1), resolve: z.string().min(1) }).strict()),
  optional_elements: z.array(z.object({ name: z.string().min(1), trigger: z.string().min(1), purpose: z.string().min(1), scope: z.string().min(1), stop_condition: z.string().min(1) }).strict()),
  continuity: z.array(z.string().min(1)), unknowns: z.array(z.string().min(1)),
}).strict().superRefine((data, ctx) => {
  const error = (message: string, path: (string | number)[] = []) => ctx.addIssue({ code: z.ZodIssueCode.custom, message, path });
  if (data.timing_status === "provisional") {
    if (data.production_segments.length || data.source_audio || data.creative_sections.some(section => section.start_seconds !== null || section.end_seconds !== null)) error("未试听/校准方案只交付无时码创作结构，不产生可执行时间轴");
  } else if (!data.source_audio || !data.production_constraints || !data.production_segments.length) error("实测制作方案须有冻结原音、实际工作流约束和生产段");
  const sections = new Map(data.creative_sections.map(section => [section.id, section]));
  if (sections.size !== data.creative_sections.length) error("创作段ID不可重复", ["creative_sections"]);
  let creativeEnd = 0;
  for (const [index, section] of data.creative_sections.entries()) if (data.timing_status === "verified") {
    if (section.start_seconds === null || section.end_seconds === null || section.end_seconds <= section.start_seconds || Math.abs(section.start_seconds - creativeEnd) > 1e-8) error("创作段须连续覆盖已冻结原曲", ["creative_sections", index]);
    if (section.end_seconds !== null) creativeEnd = section.end_seconds;
  }
  const limits = data.production_constraints;
  if (limits && limits.min_seconds > limits.max_seconds) error("工作流最小时长不可大于最大时长", ["production_constraints"]);
  let end = 0;
  const ids = new Set<string>();
  for (const [index, segment] of data.production_segments.entries()) {
    const path = ["production_segments", index], duration = segment.end_seconds - segment.start_seconds;
    if (ids.has(segment.id)) error("生产段ID不可重复", path); ids.add(segment.id);
    if (duration <= 0 || Math.abs(segment.start_seconds - end) > 1e-8) error("生产段须连续且无重叠/遗漏", path);
    if (limits && (duration < limits.min_seconds - 1e-8 || duration > limits.max_seconds + 1e-8)) error("生产段超出实际工作流净交付窗口", path);
    if (limits?.time_quantum_seconds && Math.abs(duration / limits.time_quantum_seconds - Math.round(duration / limits.time_quantum_seconds)) > 1e-7) error("生产时长不符合已声明工作流网格；保留原音尾部，生成容器与交付裁切需另行核验", path);
    for (const id of segment.section_ids) {
      const section = sections.get(id);
      if (!section || section.start_seconds !== null && section.end_seconds !== null && (section.end_seconds <= segment.start_seconds || section.start_seconds >= segment.end_seconds)) error("创作段映射不存在或未与生产段相交", [...path, "section_ids"]);
    }
    const intersecting = data.creative_sections.filter(section => section.start_seconds !== null && section.end_seconds !== null && section.end_seconds > segment.start_seconds && section.start_seconds < segment.end_seconds).map(section => section.id);
    if (intersecting.some(id => !segment.section_ids.includes(id))) error("生产段遗漏相交创作段", [...path, "section_ids"]);
    let previousCue = -1;
    for (const cue of segment.local_cues_seconds) { if (cue >= duration || cue <= previousCue) error("镜头触发点须递增且处于本段局部时间内", [...path, "local_cues_seconds"]); previousCue = cue; }
    end = segment.end_seconds;
  }
  if (data.source_audio && (Math.abs(end - data.source_audio.duration_seconds) > 1e-8 || Math.abs(creativeEnd - data.source_audio.duration_seconds) > 1e-8)) error("创作与生产时间轴均须覆盖完整原曲，不默认舍弃不足一秒尾部");
});
export type MVDirectionPlan = z.infer<typeof MVDirectionPlan>;

// ---------------------------------------------------------------------------------------------------------------------
// MVDirectionPlan v2 (P5-B). v1 above is unchanged and stays parseable; v2 is selected only by `schema_version: 2`.
// Every time in a v2 plan is an absolute song frame ("song_frame_24": 24 fps, 1 frame = 2000 samples at 48 kHz) or an
// absolute song sample. Frames are integers, so no rounding can drift between shots.
// ---------------------------------------------------------------------------------------------------------------------

export const MV_FPS = 24 as const;
export const MV_SAMPLE_RATE = 48000 as const;
export const MV_SAMPLES_PER_FRAME = 2000 as const;
/** H3 native sampling grid: L = 17k + 5, 22 <= L <= 362 (adapter-comfyui h3-singing; video-stage runtime). */
export const MV_H3_GRID = { base: 5, step: 17, min_frames: 22, max_frames: 362, max_deliver_frames: 360 } as const;
/** Head+tail margin the director asks for when it plans a generation window (prototype plan.py: min_extra=12). */
export const MV_DEFAULT_MIN_HANDLE_FRAMES = 12 as const;
/** An excerpt MV is 20-35 s; a full MV may cover the whole song. */
export const MV_EXCERPT_FRAMES = { min: 20 * MV_FPS, max: 35 * MV_FPS } as const;
/** A sing shot must overlap measured vocal activity for at least this share of its delivered frames. */
export const MV_SING_MIN_VOCAL_COVERAGE = 0.5 as const;
/** Longest dissolve/fade, in frames. */
export const MV_MAX_TRANSITION_FRAMES = 48 as const;

export function isH3SamplingLength(frames: number): boolean {
  return Number.isInteger(frames) && frames >= MV_H3_GRID.min_frames && frames <= MV_H3_GRID.max_frames && (frames - MV_H3_GRID.base) % MV_H3_GRID.step === 0;
}
/**
 * Smallest legal generation length L that leaves at least `minHandleFrames` of margin around `deliverFrames`,
 * split head/tail (head takes the floor). Regression: 126 delivered frames -> L=141 (head 7, tail 8).
 */
export function planH3GenerationWindow(deliverFrames: number, minHandleFrames: number = MV_DEFAULT_MIN_HANDLE_FRAMES): { sampling_frames: number; head_frames: number; tail_frames: number } {
  if (!Number.isInteger(deliverFrames) || deliverFrames < 1 || deliverFrames > MV_H3_GRID.max_deliver_frames) throw new RangeError(`交付帧数必须是 1..${MV_H3_GRID.max_deliver_frames} 的整数：${deliverFrames}`);
  if (!Number.isInteger(minHandleFrames) || minHandleFrames < 0) throw new RangeError("最小余量必须是非负整数");
  let length: number = MV_H3_GRID.min_frames;
  while (length < deliverFrames + minHandleFrames) length += MV_H3_GRID.step;
  if (length > MV_H3_GRID.max_frames) throw new RangeError(`交付 ${deliverFrames} 帧加余量 ${minHandleFrames} 帧超过 H3 单镜上限 ${MV_H3_GRID.max_frames}`);
  const head = Math.floor((length - deliverFrames) / 2);
  return { sampling_frames: length, head_frames: head, tail_frames: length - deliverFrames - head };
}
/**
 * A dissolve/fade of `duration` frames is centred on the cut: `before` frames lie before the cut (the incoming shot's
 * head handles are shown there) and `after` frames lie after it (the outgoing shot's tail handles). Total length is unchanged.
 */
export function mvTransitionSpan(duration: number): { before: number; after: number } {
  const before = Math.floor(duration / 2);
  return { before, after: duration - before };
}

const Sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const NonEmpty = z.string().trim().min(1);
const FrameNumber = z.number().int().nonnegative();
const SampleNumber = z.number().int().safe().nonnegative();
const V2FrameRange = z.object({ start_frame: FrameNumber, end_frame: FrameNumber }).strict()
  .refine(range => range.end_frame > range.start_frame, "帧区间终点必须晚于起点");
const V2Stem = z.object({ material_id: NonEmpty, sha256: Sha256, samples: z.number().int().safe().positive() }).strict();
const V2Reference = z.object({ material_id: NonEmpty, sha256: Sha256, role: NonEmpty }).strict();
export const MVShotId = z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,31}$/, "镜头 ID 以字母开头，仅含字母数字下划线连字符，最长 32");
export const MVAspectRatio = z.enum(["16:9", "9:16"]);
export type MVAspectRatio = z.infer<typeof MVAspectRatio>;

export const MVDirectionSourceV2 = z.object({
  song_id: NonEmpty, version_id: NonEmpty,
  master: V2Stem, vocal: V2Stem, instrumental: V2Stem,
  srt: z.object({ sha256: Sha256, aligned_master_sha256: Sha256 }).strict(),
}).strict();

export const MV_SHOT_ROUTES = ["h3_singing_single", "avs_code_motion", "seedance_video"] as const;
export const MVShotRoute = z.enum(MV_SHOT_ROUTES);
export type MVShotRoute = z.infer<typeof MVShotRoute>;

export const MVLipDriveTrack = z.enum(["song_mix", "song_vocal", "dialogue", "none"]);
export const MVEditIntent = z.enum(["match_action", "match_eyeline", "graphic_match", "light_match", "sound_bridge", "plain"]);
export const MvOutline = z.object({
  theme: z.string().trim().min(1).max(1000), sections: z.array(z.string().trim().min(1).max(1000)).min(1).max(99),
  characters: z.array(z.string().trim().min(1).max(300)).max(20), scenes: z.array(z.string().trim().min(1).max(300)).min(1).max(20),
  /** The structured outline (mv-outline-v2): the four fields above are derived from it (mvOutlineLegacyFields). Absent on outlines written before it. */
  structure: MvOutlineStructure.optional(),
}).strict();
export type MvOutline = z.infer<typeof MvOutline>;
export const MvProductionPreparation = z.object({ production_id: NonEmpty, outline_version_id: NonEmpty, assets_digest: Sha256,
  preflight_policy: z.literal("v1").optional(), lip_sync_ratio: z.number().min(0).max(1).optional(),
}).strict();
export const MvVisualAssetRef = z.object({ asset_id: NonEmpty, asset_version_id: NonEmpty, material_id: NonEmpty, sha256: Sha256 }).strict();
export const MvShotAssets = z.object({ scene: MvVisualAssetRef, person: MvVisualAssetRef.nullable(), supporting_people: z.array(MvVisualAssetRef).max(2).optional() }).strict().superRefine((assets, ctx) => {
  const ids = [assets.person?.asset_id, ...(assets.supporting_people ?? []).map(person => person.asset_id)].filter(Boolean);
  if ((!assets.person && ids.length) || new Set(ids).size !== ids.length) ctx.addIssue({ code: "custom", path: ["supporting_people"], message: "配角必须与主角一同引用，人物不可重复" });
});
export type MvShotAssets = z.infer<typeof MvShotAssets>;
export const MvShotConnection = z.object({
  mode: z.enum(["opening", "coverage", "time_change", "space_change", "continuation"]),
  reason: z.string().trim().min(4).max(300),
}).strict();
export const MVShotV2 = z.object({
  /** Cannot be renamed, removed or added once any shot has been paid for (see mv-run.ts checkShotLockAfterPayment). */
  id: MVShotId,
  video_revision: z.number().int().nonnegative().optional(),
  connection: MvShotConnection.optional(),
  picture: z.enum(["scene", "studio", "insert_shot"]),
  performance: z.enum(["sing", "act", "speak"]),
  audio_mode: z.enum(["sing", "act", "dialogue"]),
  on_screen: z.array(z.object({ subject_id: NonEmpty, face_visible: z.array(V2FrameRange) }).strict()).max(3),
  singing_subject_id: NonEmpty.optional(),
  lyrics: z.array(z.object({ srt_index: z.number().int().positive(), text: NonEmpty }).strict()),
  deliver: V2FrameRange,
  handles: z.object({ head_frames: FrameNumber, tail_frames: FrameNumber }).strict(),
  /**
   * The audio fed to H3 for this shot, always the slice [deliver.start - head, deliver.end + tail) of the song clock
   * (L frames). song_mix/song_vocal: that slice of the master mix / vocal stem. dialogue: the dubbed line placed on the
   * same clock. none: the instrumental stem slice (an act shot has no lip target).
   */
  lip_drive: z.object({ track: MVLipDriveTrack, start_sample: SampleNumber, duration_samples: z.number().int().safe().positive() }).strict(),
  route: MVShotRoute,
  /** Deterministic AVS template settings used when `route === "avs_code_motion"`. */
  template_id: AvsTemplateId.optional(),
  template_params: AvsTemplateParams.optional(),
  seed: z.number().int().nonnegative().optional(),
  /** The first frame is always a registered material (made in the image workspace). The qwen21_t2i route is removed: Qwen Image 2.1 only edits (user 2026-11-07). */
  keyframe: z.discriminatedUnion("route", [
    z.object({ route: z.literal("supplied"), ref: z.object({ material_id: NonEmpty, sha256: Sha256 }).strict() }).strict(),
  ]),
  references: z.array(V2Reference),
  assets: MvShotAssets.optional(),
  h3_prompt: z.object({ path: NonEmpty, sha256: Sha256 }).strict(),
  /** How this shot is entered from the previous one. Edit intent is a note; `render` is what the assembler does. */
  cut_in: z.object({ edit_intent: MVEditIntent, render: z.enum(["cut", "dissolve", "fade"]), duration_frames: FrameNumber }).strict(),
  start_state: z.string().trim().min(4).max(300).optional(), end_state: z.string().trim().min(4).max(300).optional(),
  /** Goal only. It becomes the review criteria text, so it must never describe the candidate's actual content. */
  goal_text: NonEmpty,
  choice_rationale: NonEmpty,
  creative_freedom: NonEmpty,
  prohibited_misreadings: z.array(NonEmpty),
}).strict();
export type MVShotV2 = z.infer<typeof MVShotV2>;

export const MVAudioEventV2 = z.object({
  id: MVShotId,
  type: z.enum(["dialogue", "diegetic", "song_pause"]),
  speaker: NonEmpty.nullable(), text: NonEmpty.nullable(),
  delivery: z.enum(["on_screen", "voiceover"]).nullable(),
  /** Final-timeline (window-relative) 48 kHz samples; 0 is the first sample of the window. */
  start_sample: SampleNumber, end_sample: SampleNumber,
  /** Measured length of the dubbed line; the picture is generated to this length (dub first, then picture). */
  measured_samples: z.number().int().safe().positive().nullable(),
  duck_db: z.number().finite().min(-60).max(0).nullable(),
  attack_ms: z.number().int().min(0).max(5000).nullable(),
  release_ms: z.number().int().min(0).max(5000).nullable(),
  source: z.object({ kind: z.enum(["supplied", "recorded", "external_tts"]), material_id: NonEmpty, sha256: Sha256 }).strict().nullable(),
}).strict();
export type MVAudioEventV2 = z.infer<typeof MVAudioEventV2>;

const CurveValue = z.number().min(0).max(1).optional();
export const MVDirectionPlanV2 = z.object({
  schema_version: z.literal(2),
  preparation: MvProductionPreparation.optional(),
  /** Required, no default: the CLI refuses to continue without an aspect choice and compares this to aspect-choice.json. */
  aspect_ratio: MVAspectRatio,
  output_fps: z.literal(MV_FPS),
  audio_sample_rate: z.literal(MV_SAMPLE_RATE),
  time_base: z.literal("song_frame_24"),
  source: MVDirectionSourceV2,
  window: z.object({ start_frame: FrameNumber, end_frame: FrameNumber, scope: z.enum(["excerpt", "full"]) }).strict(),
  /** Optional. Phrase-level vocal activity from the vocal stem (absolute song frames); enables the sing-in-vocal checks. */
  vocal_segments: z.array(V2FrameRange).optional(),
  identity_pack: z.array(z.object({ subject_id: NonEmpty, label: NonEmpty, description: NonEmpty, references: z.array(V2Reference).min(1) }).strict()),
  /** The singer this song is matched to (singer library, docs/product-spec.md 3.2): every sing shot shows this singer and only this singer. Required when any shot sings. */
  singer: z.object({ subject_id: NonEmpty, card_version: z.number().int().positive(), match_reason: NonEmpty }).strict().optional(),
  brief: NonEmpty, premise: NonEmpty, engine: Engine,
  motifs: z.array(z.object({ name: NonEmpty, establish: NonEmpty, develop: NonEmpty, resolve: NonEmpty }).strict()),
  continuity: z.array(NonEmpty), unknowns: z.array(NonEmpty),
  /** Optional whole-song director curve: N/P/D/K/S/A/L intensities in 0..1 over a frame range. */
  director_curve: z.array(z.object({ start_frame: FrameNumber, end_frame: FrameNumber, N: CurveValue, P: CurveValue, D: CurveValue, K: CurveValue, S: CurveValue, A: CurveValue, L: CurveValue }).strict()).optional(),
  shots: z.array(MVShotV2).min(1),
  audio_events: z.array(MVAudioEventV2),
  subtitles: z.object({ style_id: NonEmpty, font: z.object({ family: NonEmpty, file_sha256: Sha256 }).strict() }).strict().nullable(),
}).strict().superRefine((plan, ctx) => {
  const error = (message: string, path: (string | number)[] = []) => ctx.addIssue({ code: z.ZodIssueCode.custom, message, path });
  const F = MV_SAMPLES_PER_FRAME, masterSamples = plan.source.master.samples, songFrames = Math.ceil(masterSamples / F);
  type Range = { start_frame: number; end_frame: number };
  const orderedDisjoint = (ranges: Range[]) => ranges.every((range, index) => index === 0 || range.start_frame >= ranges[index - 1]!.end_frame);
  const covers = (ranges: Range[], start: number, end: number): boolean => {
    let cursor = start;
    for (const range of [...ranges].sort((a, b) => a.start_frame - b.start_frame)) { if (range.start_frame <= cursor && range.end_frame > cursor) cursor = range.end_frame; if (cursor >= end) return true; }
    return cursor >= end;
  };
  const overlapFrames = (ranges: Range[], start: number, end: number): number => ranges.reduce((sum, range) => sum + Math.max(0, Math.min(end, range.end_frame) - Math.max(start, range.start_frame)), 0);

  // --- source ---
  if (plan.source.vocal.samples !== masterSamples || plan.source.instrumental.samples !== masterSamples) error("人声、伴奏分轨的样本数必须与母带一致", ["source"]);
  if (plan.source.srt.aligned_master_sha256 !== plan.source.master.sha256) error("SRT 必须绑定本母带 SHA", ["source", "srt"]);

  // --- window ---
  const { start_frame: windowStart, end_frame: windowEnd, scope } = plan.window;
  if (windowEnd <= windowStart) error("窗口终点必须晚于起点", ["window"]);
  else if (scope === "excerpt") {
    if (windowEnd * F > masterSamples) error("片段窗口越出母带", ["window"]);
    const frames = windowEnd - windowStart;
    if (frames < MV_EXCERPT_FRAMES.min || frames > MV_EXCERPT_FRAMES.max) error(`片段窗口必须是 20–35 秒（${MV_EXCERPT_FRAMES.min}–${MV_EXCERPT_FRAMES.max} 帧）`, ["window"]);
  } else if (windowStart !== 0 || windowEnd !== songFrames) error("整曲窗口必须从第 0 帧覆盖到母带末帧（末帧不足 2000 样本时向上取整）", ["window"]);

  // --- vocal segments ---
  const vocal = plan.vocal_segments;
  if (vocal) {
    if (!orderedDisjoint(vocal)) error("人声段须按时间递增且不重叠", ["vocal_segments"]);
    for (const [index, segment] of vocal.entries()) if (segment.end_frame > songFrames) error("人声段越出母带", ["vocal_segments", index]);
  }

  // --- identity ---
  const subjects = new Set<string>();
  for (const [index, subject] of plan.identity_pack.entries()) { if (subjects.has(subject.subject_id)) error("身份包 subject_id 不可重复", ["identity_pack", index]); subjects.add(subject.subject_id); }

  // --- audio events ---
  const eventIds = new Set<string>();
  for (const [index, event] of plan.audio_events.entries()) {
    const path = ["audio_events", index];
    if (eventIds.has(event.id.toLowerCase())) error("声音事件 ID 不可重复", path); eventIds.add(event.id.toLowerCase());
    if (event.end_sample <= event.start_sample) error("声音事件终点必须晚于起点", path);
    else if (event.end_sample > (windowEnd - windowStart) * F) error("声音事件必须落在窗口内（窗口相对样本）", path);
    if (event.measured_samples !== null && event.measured_samples !== event.end_sample - event.start_sample) error("台词实测样本数必须等于事件区间长度（先配音定长，再生成画面）", path);
    if (event.type === "dialogue") {
      if (!event.speaker || !event.text || !event.delivery) error("对白须写明说话人、文本和出镜方式", path);
      if (event.duck_db === null || event.duck_db >= 0 || event.attack_ms === null || event.release_ms === null) error("对白必须带音乐压低设置：duck_db < 0 与 attack_ms、release_ms", path);
      if (event.measured_samples === null) error("对白必须先配音定长：写入 measured_samples", path);
    } else if (event.speaker !== null || event.text !== null || event.delivery !== null) error("只有对白可以带说话人、文本和出镜方式", path);
  }
  // Window-relative samples -> absolute song frames (floor start, ceil end).
  const eventFrames = (event: MVAudioEventV2): Range => ({ start_frame: windowStart + Math.floor(event.start_sample / F), end_frame: windowStart + Math.ceil(event.end_sample / F) });
  const onScreenDialogue = plan.audio_events.filter(event => event.type === "dialogue" && event.delivery === "on_screen");
  const intersect = (ranges: Range[], start: number, end: number): Range[] => ranges.map(range => ({ start_frame: Math.max(start, range.start_frame), end_frame: Math.min(end, range.end_frame) })).filter(range => range.end_frame > range.start_frame);
  /** Where the mouth must follow the drive audio: sung frames of a sing shot, the line of a speak shot. */
  const lipIntervals = (shot: MVShotV2): Range[] => shot.performance === "sing" ? (vocal ? intersect(vocal, shot.deliver.start_frame, shot.deliver.end_frame) : [shot.deliver])
    : shot.performance === "speak" ? intersect(onScreenDialogue.map(eventFrames), shot.deliver.start_frame, shot.deliver.end_frame) : [];

  // --- shots ---
  const shotIds = new Set<string>();
  let cursor = windowStart;
  for (const [index, shot] of plan.shots.entries()) {
    const path = ["shots", index], start = shot.deliver.start_frame, end = shot.deliver.end_frame, deliver = end - start;
    if (shotIds.has(shot.id.toLowerCase())) error("镜头 ID 不可重复（Windows 大小写不敏感）", [...path, "id"]); shotIds.add(shot.id.toLowerCase());
    if (start !== cursor) error(start < cursor ? "镜头重叠" : "镜头之间有缺口：须连续覆盖整个窗口", [...path, "deliver"]);
    cursor = Math.max(cursor, end);

    const { head_frames: head, tail_frames: tail } = shot.handles, length = deliver + head + tail;
    if (shot.route === "h3_singing_single") {
      if (deliver > MV_H3_GRID.max_deliver_frames) error(`交付帧数不可超过 ${MV_H3_GRID.max_deliver_frames}`, [...path, "deliver"]);
      if (!isH3SamplingLength(length)) error(`生成帧数 L=${length}（交付+头尾余量）必须满足 22 ≤ L ≤ 362 且 (L−5)%17==0`, [...path, "handles"]);
    } else if (shot.route === "avs_code_motion") {
      if (shot.lip_drive.track !== "none") error("avs_code_motion 镜头免口型，lip_drive.track 必须是 none", [...path, "lip_drive", "track"]);
      if (shot.performance !== "act") error("avs_code_motion 镜头仅支持 performance=act", [...path, "performance"]);
    }
    if (start - head < 0 || end + tail > songFrames) error("生成窗口（含头尾余量）越出母带", [...path, "handles"]);

    // performance / audio mode / drive
    const drive = shot.lip_drive;
    const tracks = shot.performance === "sing" ? ["song_mix", "song_vocal"] : shot.performance === "speak" ? ["dialogue"] : ["none"];
    if (!tracks.includes(drive.track)) error(`${shot.performance} 镜头的驱动音轨必须是 ${tracks.join("/")}`, [...path, "lip_drive", "track"]);
    const modes = shot.performance === "sing" ? ["sing"] : shot.performance === "speak" ? ["dialogue"] : ["act", "dialogue"];
    if (!modes.includes(shot.audio_mode)) error(`${shot.performance} 镜头的 audio_mode 必须是 ${modes.join("/")}`, [...path, "audio_mode"]);
    if (drive.duration_samples !== length * F) error("驱动音时长必须等于 L 帧（L×2000 样本）", [...path, "lip_drive", "duration_samples"]);
    if (drive.start_sample !== (start - head) * F) error("驱动音须从生成窗口起点（交付起点减头部余量）按帧对齐取样", [...path, "lip_drive", "start_sample"]);

    if (shot.picture === "insert_shot" && (shot.on_screen.length || shot.performance !== "act")) error("空镜与物件特写不出现人物，只能是 act", [...path, "picture"]);
    if (shot.performance === "sing") {
      const singer = shot.singing_subject_id ?? (shot.on_screen.length === 1 ? shot.on_screen[0]?.subject_id : undefined);
      if (!singer || !shot.on_screen.some(person => person.subject_id === singer)) error("演唱镜头必须明确实际主唱，且主唱必须出镜", [...path, "singing_subject_id"]);
      if (shot.assets?.person && singer !== shot.assets.person.asset_id) error("实际主唱必须是本镜已确认的主角人物，配角不得代唱", [...path, "singing_subject_id"]);
      if (!shot.lyrics.length) error("演唱镜头必须写明唱词", [...path, "lyrics"]);
      if (vocal && overlapFrames(vocal, start, end) < MV_SING_MIN_VOCAL_COVERAGE * deliver) error(`演唱镜头必须落在人声段内：交付区间至少 ${MV_SING_MIN_VOCAL_COVERAGE * 100}% 的帧要有人声`, [...path, "deliver"]);
    }
    if (shot.performance === "speak") {
      const spoken = onScreenDialogue.map(eventFrames).filter(range => range.start_frame < end && range.end_frame > start);
      if (!spoken.length) error("台词镜头的交付区间内必须有一条 on_screen 对白事件", [...path, "performance"]);
      for (const range of spoken) if (range.start_frame < start || range.end_frame > end) error("on_screen 对白事件须完整落在其台词镜头的交付区间内", [...path, "performance"]);
    }
    if (shot.performance === "act" && shot.audio_mode === "dialogue" && !plan.audio_events.some(event => event.type === "dialogue" && eventFrames(event).start_frame < end && eventFrames(event).end_frame > start)) error("audio_mode=dialogue 的镜头交付区间内必须有对白事件", [...path, "audio_mode"]);
    // The mouth must be visible whenever it has to move: every lip interval sits inside one person's face_visible.
    for (const interval of lipIntervals(shot)) {
      if (!shot.on_screen.some(person => (shot.performance !== "sing" || person.subject_id === (shot.singing_subject_id ?? shot.on_screen[0]?.subject_id)) && covers(person.face_visible, interval.start_frame, interval.end_frame))) error("口型区间必须完整落在实际演唱或说话人物的 face_visible 内（参考图露脸不算数，生成后还要复检）", [...path, "on_screen"]);
    }
    const onScreenIds = new Set<string>();
    for (const [personIndex, person] of shot.on_screen.entries()) {
      const personPath = [...path, "on_screen", personIndex];
      if (!subjects.has(person.subject_id)) error("出镜人物不在身份包内", personPath);
      if (onScreenIds.has(person.subject_id)) error("同一人物在同一镜头只写一次", personPath); onScreenIds.add(person.subject_id);
      if (!orderedDisjoint(person.face_visible)) error("face_visible 须递增且不重叠", [...personPath, "face_visible"]);
      for (const interval of person.face_visible) if (interval.start_frame < start || interval.end_frame > end) error("face_visible 须落在交付区间内", [...personPath, "face_visible"]);
    }

    // transition into this shot
    if (shot.connection?.mode === "opening" && index !== 0) error("只有首镜可以声明 opening", [...path, "connection"]);
    if (shot.connection && shot.connection.mode !== "opening" && index === 0) error("首镜必须声明 opening", [...path, "connection"]);
    // shortcut: MV currently executes independent shots; connect the latent provenance and delivered-frame clock before enabling continuation.
    if (shot.connection?.mode === "continuation") error("连续动作必须走真实产物续接；当前 MV 单镜路线不能独立生成冒充续接，请改为明确的时空跳转或覆盖镜头", [...path, "connection"]);
    const transition = shot.cut_in;
    if (transition.render === "cut") { if (transition.duration_frames !== 0) error("cut 的 duration_frames 必须为 0", [...path, "cut_in"]); }
    else if (index === 0) error("第一个镜头只能 cut 进入", [...path, "cut_in", "render"]);
    else if (transition.duration_frames < 1 || transition.duration_frames > MV_MAX_TRANSITION_FRAMES) error(`转场时长须为 1–${MV_MAX_TRANSITION_FRAMES} 帧`, [...path, "cut_in", "duration_frames"]);
    else {
      const previous = plan.shots[index - 1]!, d = transition.duration_frames;
      if (previous.handles.tail_frames < d || head < d) error("dissolve/fade 只消耗头尾余量：前镜尾部余量和本镜头部余量都必须 ≥ 转场时长", [...path, "cut_in"]);
      const span = mvTransitionSpan(d), zone: Range = { start_frame: start - span.before, end_frame: start + span.after };
      for (const side of [previous, shot]) for (const interval of lipIntervals(side)) if (interval.start_frame < zone.end_frame && interval.end_frame > zone.start_frame) error("转场区间不得覆盖嘴部正在发声的帧：口型镜头两侧默认硬切；确需叠化时转场必须落在无声帧上", [...path, "cut_in"]);
    }
  }
  if (cursor !== windowEnd) error("镜头必须连续覆盖到窗口终点", ["shots"]);

  // --- every on-screen line belongs to a speaking shot ---
  for (const [index, event] of plan.audio_events.entries()) {
    if (event.type !== "dialogue" || event.delivery !== "on_screen") continue;
    const lineFrames = eventFrames(event);
    if (!plan.shots.some(shot => shot.performance === "speak" && lineFrames.start_frame < shot.deliver.end_frame && lineFrames.end_frame > shot.deliver.start_frame)) error("on_screen 对白必须由一个台词口型镜头承载（performance=speak）", ["audio_events", index]);
  }

  // --- paused song vs lip shots ---
  for (const [index, event] of plan.audio_events.entries()) {
    if (event.type !== "song_pause") continue;
    const paused = eventFrames(event);
    for (const shot of plan.shots) if ((shot.lip_drive.track === "song_mix" || shot.lip_drive.track === "song_vocal") && shot.deliver.start_frame < paused.end_frame && shot.deliver.end_frame > paused.start_frame) error("原曲暂停段内不得出现对原曲口型的镜头", ["audio_events", index]);
  }
  for (const [index, curve] of (plan.director_curve ?? []).entries()) if (curve.end_frame <= curve.start_frame || curve.start_frame < windowStart || curve.end_frame > windowEnd) error("导演曲线区间须落在窗口内", ["director_curve", index]);
});
export type MVDirectionPlanV2 = z.infer<typeof MVDirectionPlanV2>;

/** Dispatches on `schema_version`; v1 plans are never upgraded implicitly. */
export function parseMVDirectionPlan(input: unknown): { version: 1; plan: MVDirectionPlan } | { version: 2; plan: MVDirectionPlanV2 } {
  const version = typeof input === "object" && input !== null ? (input as { schema_version?: unknown }).schema_version : undefined;
  if (version === 2) return { version: 2, plan: MVDirectionPlanV2.parse(input) };
  return { version: 1, plan: MVDirectionPlan.parse(input) };
}

export type MVPlanContext = {
  /** From aspect-choice.json. */
  aspect_ratio?: MVAspectRatio;
  /** From source-lock.json: the plan must name exactly the locked song, version and stem identities. */
  source_lock?: { song_id: string; version_id: string; master: { material_id: string; sha256: string; samples: number }; vocal: { material_id: string; sha256: string; samples: number }; instrumental: { material_id: string; sha256: string; samples: number }; srt: { sha256: string; aligned_master_sha256: string } };
  /** Aligned SRT cues in song frames (rounded), for lyric coverage. */
  srt_cues?: { index: number; text: string; start_frame: number; end_frame: number }[];
  /** Measured vocal activity; stricter than the plan's own optional vocal_segments. */
  vocal_segments?: { start_frame: number; end_frame: number }[];
};
/**
 * Cross-file checks that the plan alone cannot prove. Returns one message per violation (empty = consistent).
 * `mv plan` calls this with the aspect choice, source lock and SRT of the run.
 */
export function checkMVDirectionContext(plan: MVDirectionPlanV2, ctx: MVPlanContext): string[] {
  const issues: string[] = [];
  if (ctx.aspect_ratio && plan.aspect_ratio !== ctx.aspect_ratio) issues.push(`方案画幅 ${plan.aspect_ratio} 与画幅选择记录 ${ctx.aspect_ratio} 不一致`);
  const lock = ctx.source_lock;
  if (lock) {
    if (plan.source.song_id !== lock.song_id || plan.source.version_id !== lock.version_id) issues.push("方案的歌曲或版本与 source-lock 不一致");
    for (const stem of ["master", "vocal", "instrumental"] as const) {
      const a = plan.source[stem], b = lock[stem];
      if (a.material_id !== b.material_id || a.sha256 !== b.sha256 || a.samples !== b.samples) issues.push(`方案的 ${stem} 与 source-lock 不一致`);
    }
    if (plan.source.srt.sha256 !== lock.srt.sha256 || plan.source.srt.aligned_master_sha256 !== lock.srt.aligned_master_sha256) issues.push("方案的 SRT 与 source-lock 不一致");
  }
  if (ctx.vocal_segments) for (const shot of plan.shots) {
    if (shot.performance !== "sing") continue;
    const covered = ctx.vocal_segments.reduce((sum, range) => sum + Math.max(0, Math.min(shot.deliver.end_frame, range.end_frame) - Math.max(shot.deliver.start_frame, range.start_frame)), 0);
    if (covered < MV_SING_MIN_VOCAL_COVERAGE * (shot.deliver.end_frame - shot.deliver.start_frame)) issues.push(`演唱镜头 ${shot.id} 未落在实测人声段内`);
  }
  if (ctx.srt_cues) {
    const cues = new Map(ctx.srt_cues.map(cue => [cue.index, cue]));
    const claimed = new Map<number, string>();
    for (const shot of plan.shots) for (const lyric of shot.lyrics) {
      const cue = cues.get(lyric.srt_index);
      if (!cue) { issues.push(`镜头 ${shot.id} 引用了不存在的 SRT 句 #${lyric.srt_index}`); continue; }
      if (cue.text !== lyric.text) issues.push(`镜头 ${shot.id} 的歌词与 SRT #${lyric.srt_index} 不一致`);
      if (cue.start_frame < shot.deliver.start_frame || cue.start_frame >= shot.deliver.end_frame) issues.push(`SRT #${lyric.srt_index} 的起点不在镜头 ${shot.id} 的交付区间内`);
      if (claimed.has(lyric.srt_index)) issues.push(`SRT #${lyric.srt_index} 被镜头 ${claimed.get(lyric.srt_index)} 和 ${shot.id} 同时认领`); claimed.set(lyric.srt_index, shot.id);
    }
    for (const cue of ctx.srt_cues) if (cue.start_frame >= plan.window.start_frame && cue.end_frame <= plan.window.end_frame && !claimed.has(cue.index)) issues.push(`窗口内的 SRT #${cue.index} 没有被任何镜头认领`);
  }
  return issues;
}
