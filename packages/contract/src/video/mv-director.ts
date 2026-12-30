import { mvVocalCastIssue } from "./mv-vocal-cast.ts";
import { SeedanceClip, type MvRenderStrategy } from "./seedance.ts";
import { z } from "zod";
import {
  AVS_DEFAULT_FPS,
  AVS_BEAT_CUT_SYNC_THRESHOLD_MS,
  type AvsRenderMode,
  AVS_HYBRID_RENDER_JOB_SCHEMA,
  AVS_RESOLUTION_BY_ASPECT,
  AVS_SAMPLE_RATE_HZ,
  AVS_TEMPLATE_VERSION_DEFAULT,
  HybridRenderJobV1,
  type AvsAspectPreset,
  type AvsFps,
  type AvsLyricOverlayMode,
  type AvsSectionLabel,
  type AvsTemplateId,
  type AvsTemplateParams,
  type HybridRenderAssetEntryV1,
  type HybridRenderLyricsOverlayV1,
  type HybridRenderQaPolicyV1,
  type MusicTimelineV1,
} from "./avs-contract-v1.ts";
import { MV_OUTLINE_SEGMENT_FIELDS, mvOutlineClaims, mvOutlineHiddenMouth, mvOutlineSegmentChanges, mvOutlineSegmentFrames, mvOutlineTimeline, type MvOutlineSegmentChange, type MvOutlineStructure } from "./mv-outline.ts";
import { MVDirectionPlanV2, MvOutline, MvProductionPreparation, MvVisualAssetRef, MvShotConnection, type MvShotAssets, MV_FPS, MV_H3_GRID, MV_SAMPLES_PER_FRAME, MV_SING_MIN_VOCAL_COVERAGE, checkMVDirectionContext, planH3GenerationWindow } from "./mv-direction.ts";
import { checkMVLipSyncShots, mvLipSyncShotWarnings, mvStoryboardShots, type MvType } from "./mv-production.ts";

/**
 * The MV director of the autopilot (docs/plans/production-autopilot-20261111.md sections 5 and 8.2). The language model writes only the creative part (`MvDirectorDraft`: the concept, the
 * shots in seconds, what each shows and how it moves); the frame numbers, the generation windows with their margins, the drive audio, the lyric claims, the identity pack and the
 * singer's references are computed here from `MvDirectorFacts` by `compileMvDirectorDraft`, so a draft can never hold a frame number that the H3 grid or the plan contract refuses.
 * Compiling runs in two passes: first with placeholder key frames (before any money is spent on key frames), then `bindMvKeyframes` fills in the real material identities.
 * Pure data and pure functions only: the Runtime reads the files, this file decides.
 */

const Id = z.string().trim().min(1).max(200);
const Sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const Frame = z.number().int().nonnegative();
const Stem = z.object({ material_id: Id, sha256: Sha256, samples: z.number().int().safe().positive() }).strict();

export const MV_DIRECTOR_MAX_SHOTS = 12;
export const MV_DIRECTOR_FULL_MAX_SHOTS = 99;
/** Longest shot the H3 grid allows once the 12-frame margin is added (350 delivered frames). */
export const MV_DIRECTOR_MAX_SHOT_FRAMES = MV_H3_GRID.max_frames - 12;
/** Boundaries the draft writes in seconds may be this far (frames) from each other before the compiler calls it a gap or an overlap; smaller differences snap to the next shot's start. */
export const MV_DIRECTOR_SNAP_FRAMES = 12;
export const MV_DIRECTOR_ZERO_SHA256 = "0".repeat(64);
/** Findings the repair pass (the closest of three tries, decision 4) can put right on its own; every other blocking finding leaves the try unusable. */
export const MV_DIRECTOR_REPAIRABLE: ReadonlySet<string> = new Set(["shot_order", "shot_gap", "shot_overlap", "shot_empty", "window_start_not_covered", "window_end_not_covered", "shot_too_short",
  "singer_not_allowed", "singer_unknown", "singer_mismatch", "singer_reason_missing", "singer_missing", "scene_only_has_sing", "scene_only_singer_edit", "lip_sync_without_singer"]);
/** A key frame that does not exist yet: `pending:keyframe:<shot id>`. */
export const mvPendingKeyframeId = (shotId: string): string => `pending:keyframe:${shotId}`;

export const MvDirectorSinger = z.object({
  subject_id: Id, name: z.string().max(200), voice_tags: z.array(z.string().max(60)).max(12),
  card_summary: z.string().max(2000), card_version: z.number().int().positive(),
  portrait: z.object({ material_id: Id, sha256: Sha256 }).strict(),
  /** The character card's references (front portrait first), pinned by SHA: the plan's identity pack and the sing shots' references are these. */
  references: z.array(z.object({ material_id: Id, sha256: Sha256, role: z.string().min(1).max(40) }).strict()).min(1).max(16),
}).strict();
export type MvDirectorSinger = z.infer<typeof MvDirectorSinger>;

const SecRange = { start_sec: z.number().finite().nonnegative(), end_sec: z.number().finite().positive() };
export const MvDirectorFacts = z.object({
  schema: z.literal("mv-director-facts-v1"),
  preparation: MvProductionPreparation.extend({ outline: MvOutline, assets: z.array(MvVisualAssetRef.extend({ kind: z.enum(["person", "scene"]), description: z.string() }).strict()).max(40),
    /** A structured outline's people and scenes (`P1`, `C1`) → the confirmed asset each maps to (the asset whose outline description is the derived text). */
    outline_assets: z.record(z.string(), Id).optional() }).strict().optional(),
  song: z.object({ song_id: Id, version_id: Id, title: z.string().max(200), bpm: z.number().finite().positive().nullable(), duration_sec: z.number().finite().positive(), style: z.string().optional(), theme: z.string().optional() }).strict(),
  /** The frozen identities of the run (source-lock.json): what the plan's `source` must name exactly. */
  source: z.object({ master: Stem, vocal: Stem, instrumental: Stem, srt: z.object({ sha256: Sha256, aligned_master_sha256: Sha256 }).strict() }).strict(),
  window: z.object({
    start_frame: Frame, end_frame: Frame, ...SecRange, scope: z.enum(["excerpt", "full"]),
    /** Every SRT cue intersecting the window, with the SRT's own index and text (the plan claims lyrics by these). */
    lyric_lines: z.array(z.object({ srt_index: z.number().int().positive(), start_frame: Frame, end_frame: Frame, ...SecRange, text: z.string().max(200) }).strict()).max(2000),
  }).strict(),
  /** Measured vocal activity of the vocal stem (measureVocalEnvelope), in absolute song frames; `sung` runs are the plan's vocal segments. */
  // Up to 400 measured vocal runs plus their 401 gaps; never truncate the end of a full song.
  vocal_envelope: z.array(z.object({ start_frame: Frame, end_frame: Frame, ...SecRange, kind: z.enum(["sung", "instrumental"]) }).strict()).max(801),
  aspect: z.enum(["9:16", "16:9"]), type: z.enum(["story", "singing"]),
  /** auto: the director picks among `singers`; fixed: exactly one singer; scene_only: no singer in the MV (decision 8). */
  singer_mode: z.enum(["auto", "fixed", "scene_only"]),
  singers: z.array(MvDirectorSinger).max(12),
  styles: z.array(z.object({ id: Id, name: z.string().max(80), prompt_lines: z.array(z.string().max(300)).max(12) }).strict()).max(4),
  notes: z.string().max(1000),
  limits: z.object({ max_shots: z.number().int().min(3).max(MV_DIRECTOR_FULL_MAX_SHOTS), min_shot_sec: z.number().positive(), max_shot_sec: z.number().positive() }).strict(),
}).strict();
export type MvDirectorFacts = z.infer<typeof MvDirectorFacts>;

export const MvDirectorShotDraft = z.object({
  id: z.string().regex(/^S\d{2}$/),
  connection: MvShotConnection.optional(),
  scene_asset_id: Id.optional(), person_asset_id: Id.nullable().optional(), video_revision: z.number().int().nonnegative().optional(),
  supporting_person_asset_ids: z.array(Id).max(2).optional(),
  /** Seconds on the song clock, inside the window; the compiler snaps them to frames and lays the shots end to end. */
  start_sec: z.number().finite().nonnegative(), end_sec: z.number().finite().positive(),
  /** lip_sync: the singer sings to camera in this shot; act: acting, scenery, props (no mouth to follow). */
  kind: z.enum(["lip_sync", "act"]),
  lyric: z.string().max(200).nullable(),
  /** t2i: a new picture (Krea 2); singer_edit: the confirmed portrait edited into the scene (Qwen Image 2.1), so the singer is on screen. */
  keyframe: z.object({ route: z.enum(["t2i", "singer_edit"]), prompt: z.string().min(20).max(1200) }).strict(),
  /** What happens in the shot, in English prose (action beats, light); `mvH3PromptText` wraps it into the H3 prompt layout. */
  motion_prompt: z.string().min(20).max(1500),
  /** The camera move in a few English words ("slow push in", "locked off"). */
  camera: z.string().max(200),
  /** One sentence the user reads on the storyboard page: what this shot is for (goal only, never a description of a finished picture). */
  goal: z.string().min(4).max(200),
  rationale: z.string().max(200).optional(),
  start_state: z.string().trim().min(4).max(300).optional(), end_state: z.string().trim().min(4).max(300).optional(),
}).strict();
export type MvDirectorShotDraft = z.infer<typeof MvDirectorShotDraft>;

export const MvDirectorDraft = z.object({
  schema: z.literal("mv-director-draft-v1"),
  concept: z.string().min(2).max(600),
  singer_choice: z.object({ subject_id: Id.nullable(), reason: z.string().max(300) }).strict(),
  /** One key frame per shot; excerpt and full-song limits are enforced by the compiler. */
  shots: z.array(MvDirectorShotDraft).min(3).max(MV_DIRECTOR_FULL_MAX_SHOTS),
}).strict();
export type MvDirectorDraft = z.infer<typeof MvDirectorDraft>;

/**
 * The first director pass of a structured outline (mv-outline-v2): one entry per outline segment (G01 → S01) with the creative fields only. Cut points, lengths, who is on screen, lip sync
 * and the links between shots are the outline's; `assembleMvDirectorDraft` builds the draft from both.
 */
const MvDirectorCreativeShot = z.object({
  id: z.string().regex(/^S\d{2}$/),
  keyframe_prompt: z.string().min(20).max(1200),
  motion_prompt: z.string().min(20).max(1500),
  camera: z.string().max(200),
}).strict();
export const MvDirectorCreative = z.object({
  schema: z.literal("mv-director-creative-v1"),
  shots: z.array(MvDirectorCreativeShot).min(3).max(MV_DIRECTOR_FULL_MAX_SHOTS),
}).strict();
export type MvDirectorCreative = z.infer<typeof MvDirectorCreative>;
/** The director's answer after the user edited a confirmed outline: the creative fields of only the shots whose segment changed (`rebaseMvDirectorDraft`), in the first pass's format. */
export const MvDirectorCreativePatch = z.object({
  schema: z.literal("mv-director-creative-v1"),
  shots: z.array(MvDirectorCreativeShot).min(1).max(MV_DIRECTOR_FULL_MAX_SHOTS),
}).strict();
export type MvDirectorCreativePatch = z.infer<typeof MvDirectorCreativePatch>;

/** blocking: the downstream (mv plan, the storyboard page, mv prepare) refuses or cannot use the result; advice: a technical remark the production goes on with (decision 4 lists it in the job's issues). */
export const MvDirectorFinding = z.object({
  shot_id: z.string().nullable(), code: z.string().min(1).max(60), message: z.string().max(400),
  severity: z.enum(["blocking", "advice"]).default("blocking"),
}).strict();
export type MvDirectorFinding = z.infer<typeof MvDirectorFinding>;
export const isBlockingFinding = (finding: Pick<MvDirectorFinding, "severity">): boolean => finding.severity !== "advice";

export interface MvDirectorKeyframeSpec { route: "t2i" | "singer_edit"; prompt: string; singer_subject_id: string | null; assets?: MvShotAssets }
export interface MvDirectorCompiled {
  /** The plan with placeholder key frames (`pending:keyframe:<id>`), or null when the shots could not be laid out at all. */
  skeleton: MVDirectionPlanV2 | null;
  /** The H3 prompt text of each shot (prompts/<id>.txt next to the plan); the skeleton's h3_prompt.sha256 is a placeholder until `bindMvKeyframes` is given the SHAs. */
  prompts: Record<string, string>;
  keyframes: Record<string, MvDirectorKeyframeSpec>;
  findings: MvDirectorFinding[];
  /** Present when compiled in `render_mode: "code_motion"` with an AVS `music_timeline.v1`. */
  code_motion_shots?: Array<{
    shot_id: string;
    start_ms: number;
    end_ms: number;
    start_frame: number;
    end_frame: number;
    section_label: AvsSectionLabel;
    template_id: AvsTemplateId;
    template_params: AvsTemplateParams;
    seed: number;
    goal_text: string;
    lyrics: string[];
  }>;
}

const SECTION_TEMPLATE_POOL: Readonly<Record<AvsSectionLabel, readonly AvsTemplateId[]>> = {
  intro: ["atmos.horizon_mist", "typo.kinetic_title", "atmos.soft_organic_gradient"],
  verse: ["atmos.starfield_drift", "atmos.rain_glass_bokeh", "atmos.soft_organic_gradient", "atmos.ink_wash_flow"],
  pre_chorus: ["rhythm.pulse_rings", "atmos.soft_organic_gradient", "typo.lyric_focus"],
  chorus: ["rhythm.spectrum_bars", "rhythm.particle_burst", "rhythm.geometric_tunnel", "rhythm.synthwave_grid"],
  bridge: ["typo.lyric_focus", "atmos.ink_wash_flow", "atmos.rain_glass_bokeh"],
  interlude: ["rhythm.glitch_beat", "rhythm.synthwave_grid", "rhythm.pulse_rings"],
  outro: ["atmos.horizon_mist", "atmos.starfield_drift", "typo.kinetic_title"],
};

const SECTION_PALETTES: Readonly<Record<AvsSectionLabel, string[]>> = {
  intro: ["#101830", "#2A4B8D", "#7BDFF2"],
  verse: ["#141D35", "#355C7D", "#A8DADC"],
  pre_chorus: ["#1B1F3B", "#5E60CE", "#64DFDF"],
  chorus: ["#141A33", "#3D5AFE", "#00E5FF"],
  bridge: ["#1E232B", "#5C6B73", "#D2E4FF"],
  interlude: ["#121024", "#7209B7", "#4CC9F0"],
  outro: ["#0E1525", "#2B3A67", "#8ECAE6"],
};

function deterministicSeed(tag: string): number {
  let h = 2166136261;
  for (let i = 0; i < tag.length; i++) {
    h ^= tag.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) % 2147483647;
}

/** Deterministic section-aware template selector strictly constrained to the 14 whitelisted AVS templates. */
export function selectAvsTemplateForSection(input: {
  label: AvsSectionLabel;
  index: number;
  mean_energy?: number | undefined;
  hasLyrics?: boolean;
}): { template_id: AvsTemplateId; template_params: AvsTemplateParams; seed: number } {
  const pool = SECTION_PALETTES[input.label] ? SECTION_TEMPLATE_POOL[input.label] : SECTION_TEMPLATE_POOL.verse;
  let templateId = pool[input.index % pool.length]!;
  if (input.hasLyrics && input.label === "bridge") templateId = "typo.lyric_focus";
  const energy = input.mean_energy !== undefined
    ? Math.max(0, Math.min(1, Number(input.mean_energy.toFixed(3))))
    : input.label === "chorus" ? 0.85 : input.label === "intro" || input.label === "outro" ? 0.3 : 0.55;
  const seed = deterministicSeed(`${input.label}:${input.index}:${templateId}`);
  const palette = [...SECTION_PALETTES[input.label]];
  return {
    template_id: templateId,
    template_params: {
      palette,
      seed,
      grain: 0.0,
      motion_intensity: Number((0.4 + energy * 1.1).toFixed(3)),
    },
    seed,
  };
}

/** Default strict QA policy matching frozen hybrid_render_job.v1.schema.json defaults. */
export const AVS_DEFAULT_QA_POLICY: Readonly<HybridRenderQaPolicyV1> = {
  max_cut_beat_offset_ms: 80,
  black_frame_luma_max: 16.0,
  max_consecutive_black_frames: 12,
  freeze_frame_mad_max: 0.5,
  max_freeze_ms: 2500,
  silence_db_threshold: -60.0,
  max_silence_ms: 3000,
  flash_step_mad: 32.0,
  require_lyric_safe_margin: true,
  disk_budget_mb: 256,
  cleanup_temp_cache: true,
};

/** Compiles an AVS `music_timeline.v1` directly into a validated zero-paid `hybrid_render_job.v1`. */
export function buildHybridRenderJobFromTimeline(input: {
  job_id: string;
  project_id?: string;
  idempotency_key: string;
  timeline: MusicTimelineV1;
  timeline_relpath: string;
  timeline_sha256: string;
  aspect_preset: AvsAspectPreset;
  fps?: AvsFps;
  final_output_relpath: string;
  clean_output_relpath?: string;
  preview_thumbnail_relpath?: string;
  preview_sheet_relpath?: string;
  assets?: HybridRenderAssetEntryV1[];
  render_mode?: AvsRenderMode;
  clips?: readonly SeedanceClip[];
  clip_source_tag?: string;
  snap_cuts_to_beats?: boolean;
  crf?: number;
  audio_bitrate_kbps?: number;
  section_strategies?: Partial<Record<AvsSectionLabel, MvRenderStrategy>>;
  shot_overrides?: Readonly<Record<string, {
    render_strategy?: MvRenderStrategy;
    template_id?: AvsTemplateId;
    template_version?: string;
    params?: AvsTemplateParams;
    seed?: number;
    plate_asset_id?: string | null;
  }>>;
  lyrics_overlay_mode?: AvsLyricOverlayMode;
  lyrics_overlay_enabled?: boolean;
  lyrics_overlay?: HybridRenderLyricsOverlayV1;
  qa_policy?: Partial<HybridRenderQaPolicyV1>;
}): HybridRenderJobV1 {
  const { fps: timelineFps, total_frames: totalFrames } = input.timeline.timing;
  const fps = input.fps ?? (timelineFps === 30 ? 30 : AVS_DEFAULT_FPS);
  if (fps !== timelineFps) throw new RangeError(`fps_mismatch: output_spec.fps=${fps}, timeline.timing.fps=${timelineFps}`);
  const resolution = AVS_RESOLUTION_BY_ASPECT[input.aspect_preset];
  const mode = input.render_mode ?? "code_motion";
  const assets = [...input.assets ?? []];
  const clips = new Map<string, SeedanceClip>();
  for (const raw of input.clips ?? []) {
    const clip = SeedanceClip.parse(raw);
    if (clips.has(clip.shot_id)) throw new RangeError("重复的镜头片段 " + clip.shot_id);
    clips.set(clip.shot_id, clip);
  }
  const sections = input.timeline.sections;
  const tolerance = input.qa_policy?.max_cut_beat_offset_ms ?? AVS_BEAT_CUT_SYNC_THRESHOLD_MS;
  if (mode !== "code_motion" && tolerance > AVS_BEAT_CUT_SYNC_THRESHOLD_MS) throw new RangeError("切点容差不得超过 80ms");
  // Use the output grid for all cuts. Keep an in-tolerance cut, otherwise snap to the
  // closest representable beat without collapsing the previous or the next shot.
  let boundary = 0;
  const shots = sections.map((section, index) => {
    const shotId = `S${String(index + 1).padStart(2, "0")}`;
    const startFrame = boundary;
    const last = index === sections.length - 1;
    let endFrame = last ? totalFrames : section.end_frame;
    if (!last && (mode !== "code_motion" || input.snap_cuts_to_beats)) {
      const cut = endFrame * 1000 / fps;
      const beat = input.timeline.beats.reduce<number | undefined>((best, b) =>
        best == null || Math.abs(b.time_ms - cut) < Math.abs(best - cut) ? b.time_ms : best, undefined);
      if (beat === undefined) throw new RangeError("缺少对齐切点的拍点");
      if (Math.abs(beat - cut) > tolerance) endFrame = Math.round(beat * fps / 1000);
      if (Math.abs(beat - endFrame * 1000 / fps) > tolerance) throw new RangeError("无法在目标帧率内对齐拍点");
    }
    if (endFrame <= startFrame || (!last && endFrame >= totalFrames)) throw new RangeError("乐段无法形成连续镜头");
    boundary = endFrame;
    const startMs = Math.round((startFrame * 1000) / fps);
    const endMs = index === sections.length - 1 ? input.timeline.audio.duration_ms : Math.max(startMs + 1, Math.round((endFrame * 1000) / fps));
    const hasLyrics = input.timeline.lyrics.lines.some(line => line.start_ms < endMs && line.end_ms > startMs);
    const auto = selectAvsTemplateForSection({ label: section.label, index, mean_energy: section.mean_energy, hasLyrics });
    const override = input.shot_overrides?.[shotId];
    const configured = override?.render_strategy ?? input.section_strategies?.[section.label];
    const strategy = configured ?? (mode === "hybrid_composite" ? (section.label === "chorus" ? "ai_video" : "code_motion") : mode);
    if (mode !== "hybrid_composite" && strategy !== mode) throw new RangeError("渲染模式与镜头策略不符 " + shotId);
    if (strategy === "ai_video") {
      const clip = clips.get(shotId);
      if (!clip) throw new RangeError("缺少本地片段 " + shotId);
      // AVS applies trims after CFR conversion. Leave the end open and allow one frame of rounding loss.
      const availableFrames = clip.fps === fps ? clip.frames : Math.max(0, Math.floor(clip.frames * fps / clip.fps) - 1);
      assets.push({ kind: "video", asset_id: clip.asset_id, relpath: clip.relpath, sha256: clip.sha256, source_tag: input.clip_source_tag ?? "offline_mock" });
      return {
        shot_id: shotId, kind: "prerendered_clip" as const, asset_id: clip.asset_id,
        timing: { mode: "frames" as const, start_frame: startFrame, end_frame: endFrame },
        fit: "cover" as const, in_frame: 0, out_frame: null, speed: 1, mute_source_audio: true,
        loop_policy: availableFrames < endFrame - startFrame ? "loop" as const : "once" as const,
        transition_in: { kind: "cut" as const, frames: 0 },
      };
    }
    const seed = override?.seed ?? override?.params?.seed ?? auto.seed;
    const baseParams: AvsTemplateParams = override?.params
      ? { ...override.params, grain: override.params.grain ?? 0.0, seed }
      : {
          ...auto.template_params,
          seed,
          grain: 0.0,
          ...(override?.plate_asset_id !== undefined ? { plate_asset_id: override.plate_asset_id } : {}),
        };
    return {
      shot_id: shotId,
      kind: "template" as const,
      timing: {
        mode: "frames" as const,
        start_frame: startFrame,
        end_frame: endFrame,
      },
      template_id: override?.template_id ?? auto.template_id,
      template_version: override?.template_version ?? AVS_TEMPLATE_VERSION_DEFAULT,
      params: baseParams,
      transition_in: { kind: "cut" as const, frames: 0 },
    };
  });

  if (new Set(assets.map(a => a.asset_id)).size !== assets.length) throw new RangeError("重复的资产 ID");
  if (mode === "hybrid_composite" && new Set(shots.map(shot => shot.kind)).size !== 2) {
    throw new RangeError("混合模式须同时包含模板和本地片段");
  }

  const hasLyricsTrack = input.timeline.lyrics.source_format !== "none";
  const overlayEnabled = input.lyrics_overlay_enabled ?? hasLyricsTrack;
  const overlayMode: AvsLyricOverlayMode = input.lyrics_overlay_mode ?? (overlayEnabled ? "overlay_layer" : "none");
  const lyricsOverlay: HybridRenderLyricsOverlayV1 = input.lyrics_overlay
    ? input.lyrics_overlay
    : overlayMode === "none"
      ? { mode: "none" }
      : {
          mode: overlayMode,
          font_family: "PingFang SC",
          font_asset_id: null,
          font_size_px: 46,
          safe_margin_ratio: { horizontal: 0.08, vertical: 0.08 },
          position: "bottom_center",
          colors: {
            primary_hex: "#FFFFFF",
            secondary_hex: "#D2E4FF",
            outline_hex: "#0B1020",
            outline_width_px: 3.0,
            shadow_opacity: 0.65,
          },
          animation: "fade",
          bilingual_layout: "stacked_below",
          translation_scale: 0.72,
        };

  return HybridRenderJobV1.parse({
    schema_version: AVS_HYBRID_RENDER_JOB_SCHEMA,
    job_id: input.job_id,
    project_id: input.project_id ?? "acp_avs_project",
    idempotency_key: input.idempotency_key,
    render_mode: mode,
    paid: false,
    inputs: {
      audio: {
        relpath: input.timeline.audio.normalized_relpath,
        sha256: input.timeline.audio.normalized_sha256,
      },
      music_timeline: {
        relpath: input.timeline_relpath,
        sha256: input.timeline_sha256,
      },
    },
    output_spec: {
      aspect_preset: input.aspect_preset,
      width: resolution.width,
      height: resolution.height,
      fps,
      color_space: "bt709",
      pixel_format: "yuv420p",
      video_codec: "libx264",
      crf: input.crf ?? 12,
      audio_codec: "aac",
      audio_sample_rate_hz: AVS_SAMPLE_RATE_HZ,
      audio_bitrate_kbps: input.audio_bitrate_kbps ?? 256,
      output_relpath: input.final_output_relpath,
      ...(input.clean_output_relpath ? { clean_output_relpath: input.clean_output_relpath } : {}),
      ...(input.preview_thumbnail_relpath ? { preview_thumbnail_relpath: input.preview_thumbnail_relpath } : {}),
      ...(input.preview_sheet_relpath ? { preview_sheet_relpath: input.preview_sheet_relpath } : {}),
    },
    assets,
    shots,
    lyrics_overlay: lyricsOverlay,
    qa_policy: {
      ...AVS_DEFAULT_QA_POLICY,
      ...(input.qa_policy ?? {}),
    },
  });
}

// ---- assembly of a structured outline's first pass ----------------------------------------------------------------------------------------------------

/**
 * The draft of a structured outline's first director pass (section 6.2 of the outline plan): segment G0i becomes shot S0i with the outline's (normalized) time, sing or act, people and scene
 * (through `preparation.outline_assets`), states, beat and link, and the director's key frame prompt, motion prompt and camera. Every finding is blocking and none is repairable: a draft that
 * does not assemble is a platform or outline defect, never something a repair pass may guess at.
 */
export function assembleMvDirectorDraft(creative: MvDirectorCreative, facts: MvDirectorFacts): { draft: MvDirectorDraft | null; findings: MvDirectorFinding[] } {
  const blocking = (code: string, message: string, shot_id: string | null = null): MvDirectorFinding => ({ shot_id, code, message: message.slice(0, 400), severity: "blocking" });
  const structure = facts.preparation?.outline.structure, assets = facts.preparation?.outline_assets ?? {};
  if (!structure) return { draft: null, findings: [blocking("outline_structure_missing", "本次大纲没有段落表，不能按段落拼分镜")] };
  const expected = structure.segments.map((_, index) => `S${String(index + 1).padStart(2, "0")}`), written = creative.shots.map(shot => shot.id);
  const missing = expected.filter(id => !written.includes(id)), extra = written.filter(id => !expected.includes(id)), twice = written.filter((id, index) => written.indexOf(id) !== index);
  const findings: MvDirectorFinding[] = [];
  if (missing.length) findings.push(blocking("creative_shot_missing", `缺少镜头 ${missing.join("、")}：每个大纲段落对应一个镜头（G01 → S01），共 ${expected.length} 个`));
  if (extra.length) findings.push(blocking("creative_shot_extra", `多出镜头 ${extra.join("、")}：镜头数要与大纲段落数相同（${expected.length} 个）`));
  if (twice.length) findings.push(blocking("creative_shot_repeated", `镜头 ${[...new Set(twice)].join("、")} 写了两次`));
  if (findings.length) return { draft: null, findings };
  const timeline = mvOutlineTimeline({ window: facts.window, vocal_envelope: facts.vocal_envelope });
  const shots = structure.segments.map((segment, index) => {
    const id = expected[index]!, written = creative.shots.find(shot => shot.id === id)!, scene = assets[segment.scene], people = segment.people.map(person => assets[person]);
    if (!scene || people.some(person => !person)) { findings.push(blocking("outline_asset_missing", `${id}：大纲段落 ${segment.id ?? id} 引用的人物或场景没有已确认的资产`, id)); return null; }
    const change = segment.link.change ?? [], reason = (segment.link.reason ?? "").trim();
    const mode = index === 0 ? "opening" as const : change.includes("scene") ? "space_change" as const : change.includes("time") ? "time_change" as const : "coverage" as const;
    const line = mvOutlineClaims(timeline, mvOutlineSegmentFrames(segment))[0];
    return {
      id, connection: { mode, reason }, scene_asset_id: scene, person_asset_id: people[0] ?? null, ...(people.length > 1 ? { supporting_person_asset_ids: people.slice(1) as string[] } : {}),
      start_sec: segment.start_sec, end_sec: segment.end_sec, kind: segment.performance === "sing" ? "lip_sync" as const : "act" as const, lyric: line ? line.text.slice(0, 200) : null,
      keyframe: { route: people.length ? "singer_edit" as const : "t2i" as const, prompt: written.keyframe_prompt },
      motion_prompt: written.motion_prompt, camera: written.camera, goal: segment.beat.trim(), start_state: segment.start_state, end_state: segment.end_state,
    };
  });
  if (findings.length) return { draft: null, findings };
  const parsed = MvDirectorDraft.safeParse({ schema: "mv-director-draft-v1", concept: structure.logline.slice(0, 600), singer_choice: { subject_id: null, reason: "按大纲逐段选人" }, shots });
  if (!parsed.success) return { draft: null, findings: parsed.error.issues.slice(0, 8).map(issue => blocking("draft_assembly_invalid", `按大纲拼出的分镜草稿不合规（${issue.path.join(".") || "根"}）：${issue.message}`, typeof issue.path[1] === "number" ? expected[issue.path[1]] ?? null : null)) };
  return { draft: parsed.data, findings: [] };
}

// ---- a replan after an edited outline: only the shots whose segment changed are redone ---------------------------------------------------------------

export interface MvDirectorRebase {
  /** The draft for the new outline: the redone shots updated where their segment changed (their creative fields are the old ones until the director rewrites them), every other shot as it stood. */
  draft: MvDirectorDraft;
  /** The shots to redo, in order. */
  redo: string[];
  /** Shot by shot, what changed: the segment's fields (`mvOutlineSegmentChanges`), and `people` or `scene` when a person or scene the shot shows looks different or is gone. */
  changes: MvOutlineSegmentChange[];
}

/**
 * The storyboard's draft carried over to a newer confirmed outline (the user edited the outline after a storyboard was pushed). A shot is redone when its segment changed (any field of
 * `mvOutlineSegmentChanges`), when a person or scene it shows is no longer among the confirmed assets, or when `shown` says one of them looks different now (the caller compares the asset
 * descriptions the storyboard's frames were made with); its old creative fields stay only as placeholders for the director's rewrite. A redone shot takes from its new segment only what
 * changed: time (and its lyric), sing or act, the scene or the people when the segment names others (or, for a shot that showed the outline's, when they look different), beat, states,
 * link; whatever else was set on the storyboard page stays, and the director's rewrite prompt shows the shot as the draft has it. A person or scene that is gone is pointed at the outline's
 * asset. Every other shot stays exactly as it stands on the storyboard, page edits included, so its first frame and its video are kept.
 * Null when the shots cannot be carried over (a different number of segments, a draft whose shots are not S01… in order, or an outline whose assets are missing): planned afresh then.
 */
export function rebaseMvDirectorDraft(input: { draft: MvDirectorDraft; previous: Pick<MvOutlineStructure, "characters" | "scenes" | "segments">; facts: MvDirectorFacts; shown?: Readonly<Record<string, ReadonlyArray<"people" | "scene">>>;
  /** Shot by shot, whether its first frame showed the scene and the people its segment named (false: chosen on the storyboard page); the caller reads it from the frames' asset versions. */
  followed?: Readonly<Record<string, { scene: boolean; people: boolean }>> }): MvDirectorRebase | null {
  const preparation = input.facts.preparation, structure = preparation?.outline.structure;
  if (!preparation || !structure) return null;
  const outlineChanges = mvOutlineSegmentChanges(input.previous, structure);
  const ids = structure.segments.map((_, index) => `S${String(index + 1).padStart(2, "0")}`);
  if (!outlineChanges || input.draft.shots.length !== ids.length || input.draft.shots.some((shot, index) => shot.id !== ids[index])) return null;
  const creative = { schema: "mv-director-creative-v1" as const, shots: input.draft.shots.map(shot => ({ id: shot.id, keyframe_prompt: shot.keyframe.prompt, motion_prompt: shot.motion_prompt, camera: shot.camera })) };
  const assembled = assembleMvDirectorDraft(creative, input.facts).draft;
  if (!assembled) return null;
  const confirmed = new Set(preparation.assets.map(asset => asset.asset_id)), gone = (id: string | null | undefined): boolean => typeof id === "string" && !confirmed.has(id);
  const changes: MvOutlineSegmentChange[] = [];
  const shots = input.draft.shots.map((shot, index): MvDirectorShotDraft => {
    const fresh = assembled.shots[index]!, before = input.previous.segments[index]!, after = structure.segments[index]!, fields = new Set(outlineChanges[index]!.fields), follows = input.followed?.[shot.id];
    // The outline's asset when the segment names another scene or other people, when the shot's asset is gone, or when the segment's scene or people look different and the shot showed
    // the outline's (an edit may move a text to another id, and the id to another asset). A scene or people chosen on the storyboard page stay; unknown counts as the outline's.
    const newScene = before.scene !== after.scene || gone(shot.scene_asset_id) || (fields.has("scene") && follows?.scene !== false);
    const newPeople = JSON.stringify(before.people) !== JSON.stringify(after.people) || gone(shot.person_asset_id) || (shot.supporting_person_asset_ids ?? []).some(gone) || (fields.has("people") && follows?.people !== false);
    const { supporting_person_asset_ids: _supporting, ...rest } = shot;
    const next: MvDirectorShotDraft = {
      ...(newPeople ? rest : shot),
      ...(fields.has("time") ? { start_sec: fresh.start_sec, end_sec: fresh.end_sec, lyric: fresh.lyric } : {}),
      ...(fields.has("performance") ? { kind: fresh.kind } : {}),
      ...(newScene ? { scene_asset_id: fresh.scene_asset_id } : {}),
      ...(newPeople ? { person_asset_id: fresh.person_asset_id ?? null, ...(fresh.supporting_person_asset_ids ? { supporting_person_asset_ids: fresh.supporting_person_asset_ids } : {}), keyframe: { ...shot.keyframe, route: fresh.keyframe.route } } : {}),
      ...(fields.has("beat") ? { goal: fresh.goal } : {}),
      ...(fields.has("states") ? { start_state: fresh.start_state, end_state: fresh.end_state } : {}),
      ...(fields.has("link") ? { connection: fresh.connection } : {}),
    };
    if (newScene) fields.add("scene");
    if (newPeople) fields.add("people");
    for (const field of input.shown?.[shot.id] ?? []) fields.add(field);
    changes.push({ ...outlineChanges[index]!, fields: MV_OUTLINE_SEGMENT_FIELDS.filter(field => fields.has(field)) });
    return fields.size ? next : shot;
  });
  const parsed = MvDirectorDraft.safeParse({ ...input.draft, concept: assembled.concept, shots });
  return parsed.success ? { draft: parsed.data, redo: changes.filter(change => change.fields.length).map(change => ids[change.index]!), changes } : null;
}

/**
 * The director's rewrite of the shots to redo (`MvDirectorCreativePatch`) put into the rebased draft: each target shot takes the new key frame prompt, motion prompt and camera, everything
 * else of the draft stays. A target shot missing from the answer, an unknown shot and a shot written twice are blocking; a shot that was not to be rewritten is ignored (advice).
 */
export function applyMvDirectorCreative(base: MvDirectorDraft, patch: MvDirectorCreativePatch, targets: readonly string[]): { draft: MvDirectorDraft | null; findings: MvDirectorFinding[] } {
  const blocking = (code: string, message: string): MvDirectorFinding => ({ shot_id: null, code, message: message.slice(0, 400), severity: "blocking" });
  const wanted = new Set(targets), known = new Set(base.shots.map(shot => shot.id)), written = patch.shots.map(shot => shot.id), list = targets.join("、");
  const missing = targets.filter(id => !written.includes(id)), unknown = written.filter(id => !known.has(id)), twice = [...new Set(written.filter((id, index) => written.indexOf(id) !== index))];
  const findings: MvDirectorFinding[] = [];
  if (missing.length) findings.push(blocking("creative_shot_missing", `缺少要重写的镜头 ${missing.join("、")}：这次只重写 ${list}`));
  if (unknown.length) findings.push(blocking("creative_shot_extra", `没有镜头 ${unknown.join("、")}：这次只重写 ${list}`));
  if (twice.length) findings.push(blocking("creative_shot_repeated", `镜头 ${twice.join("、")} 写了两次`));
  if (findings.length) return { draft: null, findings };
  const ignored = written.filter(id => !wanted.has(id));
  const shots = base.shots.map(shot => {
    const rewrite = wanted.has(shot.id) ? patch.shots.find(item => item.id === shot.id) : undefined;
    return rewrite ? { ...shot, keyframe: { ...shot.keyframe, prompt: rewrite.keyframe_prompt }, motion_prompt: rewrite.motion_prompt, camera: rewrite.camera } : shot;
  });
  return { draft: { ...base, shots }, findings: ignored.length ? [{ shot_id: null, code: "creative_shot_not_target", message: `镜头 ${ignored.join("、")} 这次不用重写，已按原稿保留`, severity: "advice" }] : [] };
}

/**
 * The hidden-mouth constraint, in the words of the first frame (Chinese) and of the H3 prompt (English); positions only, never "singer", and no brackets. Both name the same people: the main
 * person, or a supporting person by their place in the list ("first" or "second" when there are two), so a supporting person who does not sing keeps their face.
 */
function hiddenMouthLines(main: boolean, supporting: readonly boolean[]): { frame: string; motion: string } {
  const frame = [...(main ? ["主角只以背影、侧背或远景出现，嘴部不入画。"] : []), ...supporting.flatMap((lead, index) => lead ? [`${index === 0 ? "第一" : "第二"}配角只以背影、侧背或远景出现，嘴部不入画。`] : [])];
  const motion = [...(main ? ["The main person is seen only from behind, in rear three-quarter view or at a distance; the mouth stays out of view."] : []),
    ...supporting.flatMap((lead, index) => lead ? [`The ${supporting.length > 1 ? `${index === 0 ? "first" : "second"} ` : ""}supporting actor is seen only from behind, in rear three-quarter view or at a distance; the mouth stays out of view.`] : [])];
  return { frame: frame.join(""), motion: motion.join(" ") };
}

// ---- compile: pass 1 (placeholder key frames) -------------------------------------------------------------------------------------------------------------

const secondsToFrames = (seconds: number): number => Math.round(seconds * MV_FPS);
const KEYFRAME_PROMPT_MAX = 1200;
/** What the director's picture description always keeps of a key frame prompt, whatever the style presets need (all of it when it is shorter): the look never replaces what the shot shows. */
const KEYFRAME_DESCRIPTION_FLOOR = 600;
/** The even cap the style lines are cut back to never goes under this many characters; when it would have to, the presets' later lines are left out instead. */
const STYLE_LINE_MIN = 40;
const STYLE_LEAD = "。画面风格：", STYLE_JOIN = "；";
/** A style text in clauses, each with the break in front of it ("国风水墨，留白" → "国风水墨", "，留白"): a cut or a repeat is decided between clauses, never inside one. */
const clausesOf = (text: string): string[] => text.split(/(?=[，,、；;。！!？?\n])/u).filter(Boolean);
const LEADING_BREAKS = /^[，,、；;。！!？?\s]+/u;
/** The longest run of whole clauses from the start of `text` within `max` characters; a plain cut at `max` when even the first clause is longer. `text` must open with words, not breaks. */
function clipAtClause(text: string, max: number): string {
  const limit = Math.max(0, max);
  if (text.length <= limit) return text;
  let end = 0;
  for (const piece of clausesOf(text)) { if (end + piece.length > limit) break; end += piece.length; }
  return text.slice(0, end || limit);
}
type StyleLine = { text: string; style: number };
const styleSuffix = (texts: readonly string[]): string => texts.length ? `${STYLE_LEAD}${texts.join(STYLE_JOIN)}` : "";
/** The lines without the clauses an earlier line (or an earlier clause of the same line) already says, and without bare punctuation (a closing 。, doubled breaks); a line with nothing of its own left goes. */
function withoutRepeats(texts: readonly string[]): string[] {
  const seen = new Set<string>();
  return texts.map(text => clausesOf(text).filter(piece => {
    const key = piece.replace(LEADING_BREAKS, "").trim().toLowerCase();
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  }).join("").replace(LEADING_BREAKS, "")).filter(Boolean);
}
/**
 * The style lines shortened until their suffix fits in `room` characters: repeated clauses go first, then every line is cut back at a clause break to one even cap (lines shorter than the cap
 * stay whole), and when that cap would fall under STYLE_LINE_MIN the presets' later lines are left out: each preset's lines are ranked in the order they come here, and every preset's first
 * one is the last to go. Breaks a line opens with are dropped before the cut, so the cut starts at words; repeats are taken out of what the cut keeps, so a clause dropped as a repeat is
 * always still said by the line it repeats.
 */
function fitStyleLines(lines: readonly StyleLine[], room: number): string[] {
  const counted = new Map<number, number>();
  const ranked = lines.map(line => ({ ...line, text: line.text.replace(LEADING_BREAKS, "") })).filter(line => line.text).map(line => {
    const rank = counted.get(line.style) ?? 0;
    counted.set(line.style, rank + 1);
    return { ...line, rank };
  });
  if (!ranked.length) return [];
  const priority = [...ranked].sort((a, b) => a.rank - b.rank || a.style - b.style);
  /** The lines of the `count` first in priority, at the highest even cap that fits; null when that cap is under STYLE_LINE_MIN (one line always fits). */
  const attempt = (count: number): string[] | null => {
    const kept = new Set(priority.slice(0, count)), texts = ranked.filter(line => kept.has(line)).map(line => line.text), longest = Math.max(...texts.map(text => text.length));
    const cut = (cap: number): string[] => withoutRepeats(texts.map(text => clipAtClause(text, cap))), fits = (cap: number): boolean => styleSuffix(cut(cap)).length <= room;
    if (fits(longest)) return cut(longest);
    let low = 0, high = longest;
    while (low < high) { const mid = Math.ceil((low + high) / 2); if (fits(mid)) low = mid; else high = mid - 1; }
    return low >= Math.min(STYLE_LINE_MIN, longest) || count === 1 ? cut(low) : null;
  };
  let low = 1, high = priority.length;
  while (low < high) { const mid = Math.ceil((low + high) / 2); if (attempt(mid)) low = mid; else high = mid - 1; }
  return attempt(low) ?? [];
}
/**
 * The style presets the user picked, in the words of the library, added to a key frame prompt that does not already carry them (the picture follows the chosen styles whatever the director wrote),
 * within `budget` characters. A replan reuses a key frame only when its prompt is unchanged, so every case the old composition got right stays byte for byte: while the whole suffix fits beside
 * KEYFRAME_DESCRIPTION_FLOOR characters of the description, the prompt is the description (its end cut only when the two do not fit together) plus the whole suffix. Only a suffix that would
 * leave the description less than its floor gives way itself (`fitStyleLines`). A style line the description carried only in the part that had to go is put back with the other style lines.
 */
function withStyleLines(prompt: string, styles: ReadonlyArray<{ prompt_lines: readonly string[] }>, budget: number): string {
  const all: StyleLine[] = styles.flatMap((style, styleIndex) => style.prompt_lines.map(line => ({ text: line.trim(), style: styleIndex }))).filter(line => line.text);
  const room = budget - Math.min(prompt.length, KEYFRAME_DESCRIPTION_FLOOR);
  let lines = all.filter(line => !prompt.includes(line.text));
  for (;;) {
    const whole = styleSuffix(lines.map(line => line.text));
    const suffix = whole.length <= room ? whole : styleSuffix(fitStyleLines(lines, room)), kept = prompt.slice(0, Math.max(0, budget - suffix.length));
    const lost = all.filter(line => !lines.includes(line) && !kept.includes(line.text));
    if (!lost.length) return `${kept}${suffix}`;
    lines = all.filter(line => lines.includes(line) || lost.includes(line));
  }
}
/** Comparable form of a lyric line: no spaces, no punctuation, lower case. */
const lyricKey = (text: string): string => text.replace(/[\s,，.。!！?？、;；:："'“”‘’()（）\-—…]+/gu, "").toLowerCase();
const overlap = (a: { start_frame: number; end_frame: number }, b: { start_frame: number; end_frame: number }): number => Math.max(0, Math.min(a.end_frame, b.end_frame) - Math.max(a.start_frame, b.start_frame));

/** The sung runs of the envelope as ordered, disjoint frame ranges (touching or overlapping runs are merged). */
export function mvSungSegments(facts: Pick<MvDirectorFacts, "vocal_envelope" | "source">): Array<{ start_frame: number; end_frame: number }> {
  const songFrames = Math.ceil(facts.source.master.samples / MV_SAMPLES_PER_FRAME), merged: Array<{ start_frame: number; end_frame: number }> = [];
  const sung = facts.vocal_envelope.filter(item => item.kind === "sung" && item.end_frame > item.start_frame).map(item => ({ start_frame: item.start_frame, end_frame: Math.min(item.end_frame, songFrames) }))
    .filter(item => item.end_frame > item.start_frame).sort((a, b) => a.start_frame - b.start_frame);
  for (const item of sung) {
    const last = merged.at(-1);
    if (last && item.start_frame <= last.end_frame) last.end_frame = Math.max(last.end_frame, item.end_frame); else merged.push({ ...item });
  }
  return merged;
}

/**
 * The request `acp h3 check-prompt` gets for one shot's prompt: the same arguments as `mv prepare` (packages/cli/src/video/mv-prepare.ts runPromptCheck), so a prompt that passes here passes there.
 * `lengthFrames` is the generation length L = delivered frames + head + tail.
 */
export function mvPromptCheckRequest(shot: { performance: "sing" | "act" | "speak"; lyrics: ReadonlyArray<{ text: string }> }, text: string, lengthFrames: number): Record<string, unknown> {
  const hasCjk = (value: string): boolean => /[㐀-鿿]/u.test(value);
  const sourceDialogues = shot.performance === "act" ? [] : shot.lyrics.map(line => ({ language: hasCjk(line.text) ? "Chinese" : "English", content: /[.。!！?？]$/u.test(line.text) ? line.text : `${line.text}.` }));
  return { text, duration_seconds: lengthFrames / MV_FPS, reference_counts: { Picture: 2, Video: 0, Audio: 0 }, include_ast: false, ...(sourceDialogues.length ? { source_dialogues: sourceDialogues } : {}) };
}

/**
 * The two physical image slots have separate roles: the composed first frame and appearance only. Ref2VA states those roles instead of treating both images as shot frames.
 * `acp h3 check-prompt` (standard mode, the one `mv prepare` runs) passes by construction and the model only writes what happens. A lip-sync shot carries the lines it sings in `<d>` with
 * exactly the content `mvPromptCheckRequest` sends as source dialogues.
 */
export function mvH3PromptText(input: { body: string; camera: string; sing: boolean; lines: ReadonlyArray<string>; has_person?: boolean; supporting_people?: number }): string {
  const hasCjk = (value: string): boolean => /[㐀-鿿]/u.test(value);
  const person = input.has_person !== false;
  const sung = input.sing ? input.lines.map(line => `<Subject 1> (S1) sings: <d>[${hasCjk(line) ? "Chinese" : "English"}] ${/[.。!！?？]$/u.test(line) ? line : `${line}.`}</d>`) : [];
  const clean = (value: string): string => value.replace(/[<>[\]]/gu, " ").replace(/\s+/gu, " ").trim();
  const body = clean(input.body), camera = clean(input.camera);
  return [
    "subject_definitions:",
    "<Picture 1> is the composed first frame, including the setting, lighting, framing and starting poses.",
    person ? "<Subject 1> is the person already visible in <Picture 1>, whose facial identity, hairstyle and clothing are referenced from <Picture 2>." : "<Picture 2> is a duplicate reference of the empty setting in <Picture 1>, without any people.", "",
    "summary:", "[keyframe completion + reference generation] Animate the first frame as one continuous live-action shot in its original setting."
      + (input.supporting_people ? ` The ${input.supporting_people} other planned people in <Picture 1> are supporting actors. Preserve their appearances and positions from <Picture 1>. Only <Subject 1> performs the sung lines; supporting actors react naturally without lip-sync, speech or swapping identities.` : ""), "",
    "retention_analysis:",
    "<Picture 1> (appears in [Shot 1]): partially_preserved - retain its first frame, setting, framing and lighting while the action develops continuously.",
    person ? "<Subject 1> (appears in [Shot 1]): fully_preserved - facial identity, hairstyle and clothing only; do not copy the portrait's background, pose or composition." : "<Picture 2> (appears in [Shot 1]): weak_reference - the same empty setting; do not introduce any person or alternate view.", "",
    "detailed_description:", "Cinematic live-action with natural detail and the lighting of <Picture 1>.",
    `[Shot 1] The shot begins from <Picture 1>. ${body}${/[.。!！?？]$/u.test(body) ? "" : "."} Maintain one uninterrupted take in this setting through the final frame. Do not cut, dissolve, overlay or morph into a reference photograph.${camera ? ` Camera: ${camera}${/[.。!！?？]$/u.test(camera) ? "" : "."}` : ""}${sung.length ? ` ${sung.join(" ")}` : ""}`, "",
    "overall_soundscape:", input.sing ? "Follow the supplied song audio for lip articulation only. No added soundtrack, music, speech or ambience; the shot is delivered silent." : "Silent visual shot. No singing, speech, music or ambience. Keep the mouth relaxed without lip-sync.", "",
    "non_diegetic_music:", "N/A",
  ].join("\n");
}

/**
 * Pass 1: lays the draft's shots end to end over the window, computes every frame number, margin, drive slice, lyric claim and identity reference from the facts, and checks the result
 * against the plan contract and `checkMVDirectionContext`, all before a single key frame is paid for. Findings tell the model what to change in the next try (blocking) or what the production
 * goes on with (advice). A lip-sync shot over an instrumental gap is turned into an acting shot with an advice finding: there is no mouth to follow there.
 */
export function compileMvDirectorDraft(
  draft: MvDirectorDraft,
  facts: MvDirectorFacts,
  options: { repair?: boolean; render_mode?: "h3" | "code_motion"; music_timeline?: MusicTimelineV1 } = {},
): MvDirectorCompiled {
  const findings: MvDirectorFinding[] = [], prompts: Record<string, string> = {}, keyframes: Record<string, MvDirectorKeyframeSpec> = {}, repair = options.repair === true;
  const codeMotion = options.render_mode === "code_motion";
  const add = (shot_id: string | null, code: string, message: string, severity: "blocking" | "advice" = "blocking"): void => {
    // repair mode (decision 4, the closest of three tries): what can be put right without inventing creative content is put right and listed as advice
    const fixed = repair && severity === "blocking" && MV_DIRECTOR_REPAIRABLE.has(code);
    findings.push({ shot_id, code, message: (fixed ? `已自动修正：${message}` : message).slice(0, 400), severity: fixed ? "advice" : severity });
  };
  const codeMotionShots: NonNullable<MvDirectorCompiled["code_motion_shots"]> = [];
  const out = (skeleton: MVDirectionPlanV2 | null): MvDirectorCompiled => ({
    skeleton,
    prompts,
    keyframes,
    findings,
    ...(codeMotion ? { code_motion_shots: codeMotionShots } : {}),
  });
  const { start_frame: windowStart, end_frame: windowEnd } = facts.window, songFrames = Math.ceil(facts.source.master.samples / MV_SAMPLES_PER_FRAME);
  const preparation = facts.preparation;
  const sung = mvSungSegments(facts), scene = !preparation && facts.singer_mode === "scene_only", ids = new Set<string>();
  const structure = preparation?.outline.structure, outlineAssets = preparation?.outline_assets ?? {};
  const leadAssets = new Set(structure ? structure.characters.filter(item => item.role === "lead_singer").map(item => outlineAssets[item.id]).filter((id): id is string => Boolean(id)) : []);
  const secs = (frame: number): string => `${(frame / MV_FPS).toFixed(1)} 秒`;

  if (facts.window.scope === "excerpt" && (windowEnd - windowStart < 20 * MV_FPS || windowEnd - windowStart > 35 * MV_FPS)) add(null, "window_not_excerpt", `窗口 ${secs(windowStart)}–${secs(windowEnd)} 不是 20–35 秒的短版窗口`);
  if (facts.window.scope === "full" && (windowStart !== 0 || windowEnd !== songFrames)) add(null, "window_not_full", "整曲窗口必须从歌曲起点连续覆盖到末帧");
  const maxShots = Math.min(facts.limits.max_shots, facts.window.scope === "full" ? MV_DIRECTOR_FULL_MAX_SHOTS : MV_DIRECTOR_MAX_SHOTS);
  if (draft.shots.length > maxShots) add(null, "too_many_shots", `镜头最多 ${maxShots} 个，现在写了 ${draft.shots.length} 个：合并相近的镜头`);

  // ---- layout: sort, then every boundary is the next shot's start (small differences snap, larger ones are findings)
  const shots = [...draft.shots].sort((a, b) => a.start_sec - b.start_sec);
  if (shots.some((shot, index) => shot !== draft.shots[index])) add(null, "shot_order", "镜头要按时间先后排列");
  for (const shot of shots) { if (ids.has(shot.id)) add(shot.id, "shot_id_repeated", `镜头编号 ${shot.id} 重复`); ids.add(shot.id); }
  const starts = shots.map(shot => secondsToFrames(shot.start_sec)), ends = shots.map(shot => secondsToFrames(shot.end_sec));
  if (Math.abs(starts[0]! - windowStart) > MV_DIRECTOR_SNAP_FRAMES) add(shots[0]!.id, "window_start_not_covered", `第一个镜头要从窗口起点 ${secs(windowStart)} 开始，现在是 ${shots[0]!.start_sec} 秒`);
  if (Math.abs(ends.at(-1)! - windowEnd) > MV_DIRECTOR_SNAP_FRAMES) add(shots.at(-1)!.id, "window_end_not_covered", `最后一个镜头要在窗口终点 ${secs(windowEnd)} 结束，现在是 ${shots.at(-1)!.end_sec} 秒`);
  for (const [index, shot] of shots.entries()) {
    if (ends[index]! <= starts[index]!) add(shot.id, "shot_empty", `镜头 ${shot.id} 的结束时间要晚于开始时间`);
    if (index > 0) {
      const gap = starts[index]! - ends[index - 1]!;
      if (gap > MV_DIRECTOR_SNAP_FRAMES) add(shot.id, "shot_gap", `镜头 ${shots[index - 1]!.id} 和 ${shot.id} 之间空了 ${(gap / MV_FPS).toFixed(1)} 秒：镜头要首尾相接`);
      else if (gap < -MV_DIRECTOR_SNAP_FRAMES) add(shot.id, "shot_overlap", `镜头 ${shots[index - 1]!.id} 和 ${shot.id} 重叠了 ${(-gap / MV_FPS).toFixed(1)} 秒`);
    }
  }
  const bounds = [windowStart, ...starts.slice(1).map(frame => repair ? Math.min(Math.max(frame, windowStart + 1), windowEnd - 1) : frame), windowEnd];
  if (bounds.some((frame, index) => index > 0 && frame <= bounds[index - 1]!)) return out(null);

  // ---- the singer
  const choice = draft.singer_choice;
  let singer: MvDirectorSinger | null = null;
  if (codeMotion) {
    // Code-motion MV skips singer identity and lip-sync checks entirely.
    singer = null;
  } else if (preparation) { if (choice.subject_id) add(null, "singer_not_allowed", "本次按每镜选择已确认人物，不指定全片歌手"); }
  else if (scene) { if (choice.subject_id) add(null, "singer_not_allowed", "纯场景 MV 不出歌手：singer_choice.subject_id 写 null"); }
  else if (choice.subject_id) {
    singer = facts.singers.find(item => item.subject_id === choice.subject_id) ?? null;
    if (!singer) add(null, "singer_unknown", `歌手 ${choice.subject_id} 不在可选名单里：只能从事实里列出的歌手中选`);
    else if (facts.singer_mode === "fixed" && facts.singers[0] && singer.subject_id !== facts.singers[0].subject_id) add(null, "singer_mismatch", `用户指定的歌手是 ${facts.singers[0].subject_id}，不能换成 ${singer.subject_id}`);
    if (singer && !choice.reason.trim()) add(null, "singer_reason_missing", "要写一句为什么这位歌手配这首歌（声线与气质）");
  } else if (facts.type === "singing" && facts.singers.length) add(null, "singer_missing", "演唱 MV 要从可选歌手里选一位，写进 singer_choice");
  if (!codeMotion && repair && !preparation && !scene && facts.singers.length && (!singer || (facts.singer_mode === "fixed" && singer.subject_id !== facts.singers[0]!.subject_id))) singer = facts.singers[0]!;

  // ---- shots
  let buildable = true;
  const plannedShots: MVDirectionPlanV2["shots"] = [];
  for (const [index, shot] of shots.entries()) {
    const start = bounds[index]!, end = bounds[index + 1]!, deliver = end - start, range = { start_frame: start, end_frame: end };
    if (codeMotion) {
      const startMs = Math.round((start * 1000) / MV_FPS);
      const endMs = Math.round((end * 1000) / MV_FPS);
      const matchedSection = options.music_timeline?.sections.find(sec => sec.start_ms < endMs && sec.end_ms > startMs)
        ?? options.music_timeline?.sections[Math.min(index, Math.max(0, (options.music_timeline?.sections.length ?? 1) - 1))];
      const sectionLabel: AvsSectionLabel = matchedSection?.label ?? (index === 0 ? "intro" : index === shots.length - 1 ? "outro" : "verse");
      const claimed = facts.window.lyric_lines.filter(line => line.start_frame >= start && line.start_frame < end);
      const picked = selectAvsTemplateForSection({ label: sectionLabel, index, mean_energy: matchedSection?.mean_energy, hasLyrics: claimed.length > 0 });
      const specJson = JSON.stringify({ shot_id: shot.id, template_id: picked.template_id, template_params: picked.template_params, seed: picked.seed });
      prompts[shot.id] = specJson;
      keyframes[shot.id] = { route: "t2i", prompt: shot.goal.trim(), singer_subject_id: null };
      codeMotionShots.push({
        shot_id: shot.id,
        start_ms: startMs,
        end_ms: endMs,
        start_frame: start,
        end_frame: end,
        section_label: sectionLabel,
        template_id: picked.template_id,
        template_params: picked.template_params,
        seed: picked.seed,
        goal_text: shot.goal.trim(),
        lyrics: claimed.map(line => line.text),
      });
      plannedShots.push({
        id: shot.id,
        ...(shot.video_revision ? { video_revision: shot.video_revision } : {}),
        ...(shot.connection ? { connection: shot.connection } : {}),
        picture: "insert_shot",
        performance: "act",
        audio_mode: "act",
        on_screen: [],
        lyrics: claimed.map(line => ({ srt_index: line.srt_index, text: line.text })),
        deliver: { ...range },
        handles: { head_frames: 0, tail_frames: 0 },
        lip_drive: { track: "none", start_sample: start * MV_SAMPLES_PER_FRAME, duration_samples: deliver * MV_SAMPLES_PER_FRAME },
        route: "avs_code_motion",
        template_id: picked.template_id,
        template_params: picked.template_params,
        seed: picked.seed,
        keyframe: { route: "supplied", ref: { material_id: mvPendingKeyframeId(shot.id), sha256: MV_DIRECTOR_ZERO_SHA256 } },
        references: [{ material_id: mvPendingKeyframeId(shot.id), sha256: MV_DIRECTOR_ZERO_SHA256, role: "template" }],
        h3_prompt: { path: `avs/${shot.id}.json`, sha256: MV_DIRECTOR_ZERO_SHA256 },
        cut_in: { edit_intent: "plain", render: "cut", duration_frames: 0 },
        ...(shot.start_state ? { start_state: shot.start_state } : {}),
        ...(shot.end_state ? { end_state: shot.end_state } : {}),
        goal_text: shot.goal.trim(),
        choice_rationale: (shot.rationale ?? "").trim() || `AVS ${picked.template_id}：${shot.goal.trim()}`,
        creative_freedom: "确定性视觉模板参数可按乐段节奏与色彩板微调",
        prohibited_misreadings: [],
      });
      continue;
    }
    if (deliver < facts.limits.min_shot_sec * MV_FPS) add(shot.id, "shot_too_short", `镜头 ${shot.id} 只有 ${(deliver / MV_FPS).toFixed(1)} 秒，至少 ${facts.limits.min_shot_sec} 秒`);
    if (deliver > Math.min(facts.limits.max_shot_sec * MV_FPS, MV_DIRECTOR_MAX_SHOT_FRAMES)) add(shot.id, "shot_too_long", `镜头 ${shot.id} 有 ${(deliver / MV_FPS).toFixed(1)} 秒，最长 ${Math.min(facts.limits.max_shot_sec, Math.floor(MV_DIRECTOR_MAX_SHOT_FRAMES / MV_FPS))} 秒：拆成两个镜头`);
    const selectedScene = preparation?.assets.find(asset => asset.asset_id === shot.scene_asset_id && asset.kind === "scene");
    const selectedPerson = preparation?.assets.find(asset => asset.asset_id === shot.person_asset_id && asset.kind === "person");
    const supporting = (shot.supporting_person_asset_ids ?? []).map(id => preparation?.assets.find(asset => asset.asset_id === id && asset.kind === "person"));
    if (supporting.some(person => !person) || (supporting.length && !selectedPerson) || new Set([shot.person_asset_id, ...(shot.supporting_person_asset_ids ?? [])]).size !== supporting.length + 1) { add(shot.id, "supporting_people_invalid", "配角须选本次已确认人物，主角与配角不可重复；同镜最多三人"); buildable = false; continue; }
    if (preparation && !selectedScene) { add(shot.id, "scene_asset_required", `镜头 ${shot.id} 必须选择本次已确认的场景`); buildable = false; continue; }
    if (preparation && shot.person_asset_id && !selectedPerson) add(shot.id, "person_asset_unknown", `镜头 ${shot.id} 的人物不在本次已确认资产中`);
    let sing = shot.kind === "lip_sync", route = preparation ? selectedPerson ? "singer_edit" as const : "t2i" as const : shot.keyframe.route;
    if (preparation && sing && !selectedPerson) add(shot.id, "lip_sync_without_person", `镜头 ${shot.id} 没有人物，不能开启对口型`);
    if (scene && sing) { add(shot.id, "scene_only_has_sing", `纯场景 MV 没有口型镜头：镜头 ${shot.id} 改成 act`); if (repair) sing = false; }
    if (scene && route === "singer_edit") { add(shot.id, "scene_only_singer_edit", `纯场景 MV 不出歌手：镜头 ${shot.id} 的首帧用 t2i`); if (repair) route = "t2i"; }
    const showsSinger = sing || route === "singer_edit";
    if (showsSinger && !singer && !scene && !preparation) add(shot.id, "singer_required", `镜头 ${shot.id} 要歌手出镜，先在 singer_choice 里选定歌手`);
    if (sing && route !== "singer_edit") { add(shot.id, "lip_sync_without_singer", `镜头 ${shot.id} 对口型，首帧要用 singer_edit，让歌手在画面里`); if (repair) sing = false; }
    const claimed = facts.window.lyric_lines.filter(line => line.start_frame >= start && line.start_frame < end);
    if (sing && !scene && (!claimed.length || sung.reduce((sum, item) => sum + overlap(item, range), 0) < MV_SING_MIN_VOCAL_COVERAGE * deliver)) {
      add(shot.id, "lip_sync_demoted", `镜头 ${shot.id}（${secs(start)}–${secs(end)}）基本是间奏，没有人声可对，已按表演镜头处理`, "advice");
      sing = false;
    }
    if (sing && facts.song.style !== undefined) {
      const issue = mvVocalCastIssue(facts.song.style, selectedPerson?.description ?? singer?.card_summary ?? "");
      if (issue) { add(shot.id, "vocal_cast_mismatch", issue); buildable = false; }
    }
    if (shot.lyric && claimed.length) {
      const wanted = lyricKey(shot.lyric);
      if (wanted && !claimed.some(line => lyricKey(line.text).includes(wanted) || wanted.includes(lyricKey(line.text)))) add(shot.id, "lyric_hint_mismatch", `镜头 ${shot.id} 写的歌词「${shot.lyric}」不在它的时段里（那里是：${claimed.map(line => line.text).join(" / ")}）`, "advice");
    } else if (shot.lyric && !claimed.length) add(shot.id, "lyric_hint_mismatch", `镜头 ${shot.id} 的时段里没有歌词，写的「${shot.lyric}」没有对应`, "advice");

    let margin: ReturnType<typeof planH3GenerationWindow>;
    try { margin = planH3GenerationWindow(deliver, 12); } catch { buildable = false; continue; }
    let head = margin.head_frames, tail = margin.tail_frames;
    const handles = head + tail;
    if (start - head < 0) { head = Math.max(0, start); tail = handles - head; }
    if (end + tail > songFrames) { tail = Math.max(0, songFrames - end); head = handles - tail; }
    if (start - head < 0 || end + tail > songFrames) { add(shot.id, "handles_out_of_song", `镜头 ${shot.id} 的生成余量越出了歌曲首尾`); buildable = false; continue; }
    const length = deliver + head + tail, personId = preparation ? selectedPerson?.asset_id ?? null : showsSinger && singer !== null && !scene ? singer.subject_id : null;
    const person = personId !== null;
    const refOf = (asset: NonNullable<typeof selectedScene>) => ({ asset_id: asset.asset_id, asset_version_id: asset.asset_version_id, material_id: asset.material_id, sha256: asset.sha256 });
    const assets = selectedScene ? { scene: refOf(selectedScene), person: selectedPerson ? refOf(selectedPerson) : null, ...(supporting.length ? { supporting_people: supporting.map(person => refOf(person!)) } : {}) } : undefined;
    // A structured outline's act shot that shows the lead singer while the song's vocals play: the lead singer hides the mouth. Decided again on every compile (replans included) and put
    // in front of what the director and the prompt enhancement wrote, so neither can drop it; the description and the style lines share what is left of the key frame limit, so no cut reaches it.
    const leads = [selectedPerson, ...supporting].map(item => Boolean(item && leadAssets.has(item.asset_id)));
    const hidden = structure && mvOutlineHiddenMouth({ performance: sing ? "sing" : "act", has_lead_singer: leads.some(Boolean), frames: range, sung }) ? hiddenMouthLines(leads[0]!, leads.slice(1)) : null;
    const motion = preparation?.preflight_policy ? `Action start: ${shot.start_state}. Action end: ${shot.end_state}. ${shot.motion_prompt}` : shot.motion_prompt;
    const body = hidden ? `${hidden.motion} ${motion}` : motion;
    const framePrompt = preparation?.preflight_policy ? `动作起点：${shot.start_state}。${shot.keyframe.prompt}`.slice(0, KEYFRAME_PROMPT_MAX) : shot.keyframe.prompt.trim();
    const lead = hidden?.frame ?? "";
    prompts[shot.id] = mvH3PromptText({ body, camera: shot.camera, sing, has_person: person, supporting_people: supporting.length, lines: claimed.map(line => line.text) });
    keyframes[shot.id] = { route, prompt: `${lead}${withStyleLines(framePrompt, facts.styles, KEYFRAME_PROMPT_MAX - lead.length)}`, singer_subject_id: personId, ...(assets ? { assets } : {}) };
    plannedShots.push({
      id: shot.id, ...(shot.video_revision ? { video_revision: shot.video_revision } : {}), ...(shot.connection ? { connection: shot.connection } : {}), picture: "scene", performance: sing ? "sing" : "act", audio_mode: sing ? "sing" : "act",
      on_screen: person ? [{ subject_id: personId!, face_visible: sing ? [{ ...range }] : [] }, ...supporting.map(actor => ({ subject_id: actor!.asset_id, face_visible: [] }))] : [],
      ...(sing && person ? { singing_subject_id: personId! } : {}),
      lyrics: claimed.map(line => ({ srt_index: line.srt_index, text: line.text })),
      deliver: { ...range }, handles: { head_frames: head, tail_frames: tail },
      lip_drive: { track: sing ? "song_mix" : "none", start_sample: (start - head) * MV_SAMPLES_PER_FRAME, duration_samples: length * MV_SAMPLES_PER_FRAME },
      route: "h3_singing_single",
      keyframe: { route: "supplied", ref: { material_id: mvPendingKeyframeId(shot.id), sha256: MV_DIRECTOR_ZERO_SHA256 } },
      ...(assets ? { assets } : {}),
      references: assets ? [{ ...assets.scene, role: "scene" }, ...(assets.person ? [{ ...assets.person, role: "identity" }] : []), ...(assets.supporting_people ?? []).map(actor => ({ ...actor, role: "supporting_identity" }))].map(({ material_id, sha256, role }) => ({ material_id, sha256, role })) : person ? [{ material_id: singer!.references[0]!.material_id, sha256: singer!.references[0]!.sha256, role: "identity" }]
        : [{ material_id: mvPendingKeyframeId(shot.id), sha256: MV_DIRECTOR_ZERO_SHA256, role: "scene" }],
      h3_prompt: { path: `prompts/${shot.id}.txt`, sha256: MV_DIRECTOR_ZERO_SHA256 },
      cut_in: { edit_intent: "plain", render: "cut", duration_frames: 0 },
      ...(shot.start_state ? { start_state: shot.start_state } : {}), ...(shot.end_state ? { end_state: shot.end_state } : {}),
      goal_text: shot.goal.trim(), choice_rationale: (shot.rationale ?? "").trim() || `${shot.camera.trim() || "镜头"}：${shot.goal.trim()}`,
      creative_freedom: preparation?.preflight_policy ? "允许由情境、注意对象和动作触发的克制微表情、视线与重心变化；不机械循环眨眼或晃动，不改变动作起终点、人数、服装、道具位置与接触关系" : "手部、背景和道具的小动作可以自由发挥，不改变人物、服装和场景", prohibited_misreadings: person ? ["画面里不得出现未设计的人物"] : [],
    });
  }
  if (!buildable) return out(null);

  const withSinger = singer !== null && !scene && !preparation;
  const plan = {
    schema_version: 2, aspect_ratio: facts.aspect, output_fps: MV_FPS, audio_sample_rate: 48000, time_base: "song_frame_24",
    ...(preparation ? { preparation: { production_id: preparation.production_id, outline_version_id: preparation.outline_version_id, assets_digest: preparation.assets_digest, ...(preparation.preflight_policy ? { preflight_policy: preparation.preflight_policy } : {}), ...(preparation.lip_sync_ratio !== undefined ? { lip_sync_ratio: preparation.lip_sync_ratio } : {}) } } : {}),
    source: { song_id: facts.song.song_id, version_id: facts.song.version_id, master: facts.source.master, vocal: facts.source.vocal, instrumental: facts.source.instrumental, srt: facts.source.srt },
    window: { start_frame: windowStart, end_frame: windowEnd, scope: facts.window.scope }, ...(sung.length ? { vocal_segments: sung } : {}),
    identity_pack: preparation ? preparation.assets.filter(asset => asset.kind === "person" && plannedShots.some(shot => shot.on_screen.some(person => person.subject_id === asset.asset_id))).map(asset => ({ subject_id: asset.asset_id, label: asset.description, description: asset.description, references: [{ material_id: asset.material_id, sha256: asset.sha256, role: "identity" }] }))
      : withSinger ? [{ subject_id: singer!.subject_id, label: singer!.name.trim() || "歌手", description: singer!.card_summary.trim() || singer!.name.trim() || "歌手", references: singer!.references.map(item => ({ ...item })) }] : [],
    ...(withSinger ? { singer: { subject_id: singer!.subject_id, card_version: singer!.card_version, match_reason: choice.reason.trim() || "按声线与气质匹配" } } : {}),
    brief: (facts.notes.trim() || draft.concept).slice(0, 600), premise: draft.concept.trim(), engine: facts.type === "singing" ? "performance" : "narrative",
    motifs: [], continuity: withSinger ? ["同一位歌手，全片形象一致"] : [], unknowns: [], shots: plannedShots, audio_events: [], subtitles: null,
  };
  const parsed = MVDirectionPlanV2.safeParse(plan);
  if (!parsed.success) {
    for (const issue of parsed.error.issues.slice(0, 8)) {
      const at = issue.path[0] === "shots" && typeof issue.path[1] === "number" ? plannedShots[issue.path[1]]?.id ?? null : null;
      add(at, "plan_contract", `${issue.path.join(".") || "方案"}：${issue.message}`);
    }
    return out(null);
  }
  for (const message of checkMVDirectionContext(parsed.data, {
    aspect_ratio: facts.aspect, vocal_segments: sung,
    source_lock: { song_id: facts.song.song_id, version_id: facts.song.version_id, master: facts.source.master, vocal: facts.source.vocal, instrumental: facts.source.instrumental, srt: facts.source.srt },
    srt_cues: facts.window.lyric_lines.map(line => ({ index: line.srt_index, text: line.text, start_frame: line.start_frame, end_frame: line.end_frame })),
  })) add(null, "plan_context", message);
  if (facts.preparation?.preflight_policy) {
    for (const shot of draft.shots) if (!shot.start_state || !shot.end_state) add(shot.id, "action_states_missing", "首帧必须与明确的动作起点一致，并写出可见终点");
  }
  const targetRatio = facts.preparation?.lip_sync_ratio;
  if (targetRatio !== undefined) {
    const total = windowEnd - windowStart, wanted = Math.round(total * targetRatio);
    const actual = plannedShots.reduce((sum, shot) => sum + (shot.lip_drive.track !== "none" ? shot.deliver.end_frame - shot.deliver.start_frame : 0), 0);
    if (Math.abs(actual - wanted) > 1) add(null, "lip_sync_duration_ratio", `对口型按交付时长占比计算：目标${wanted}帧（${targetRatio * 100}%），实际${actual}帧；须在1帧误差内，不按镜头数量凑比例`);
  }
  if (!codeMotion) {
    for (const warning of mvLipSyncShotWarnings(mvStoryboardShots(parsed.data), sung)) add(warning.shot_id, "lip_sync_warning", warning.message);
    for (const warning of checkMVLipSyncShots(parsed.data, { mv_type: facts.type as MvType, has_vocals: sung.length > 0 }).warnings) add(null, "singing_no_lip_sync", warning, "advice");
  }
  return out(parsed.data);
}

// ---- compile: pass 2 (real key frames) --------------------------------------------------------------------------------------------------------------------

/**
 * Pass 2: puts the generated key frames' identities (and the SHA-256 of each shot's prompt file) into the skeleton, so the result is the plan `acp mv plan` freezes. A shot without
 * a key frame or without a prompt SHA is a caller error (RangeError), never a plan with a placeholder in it.
 */
export function bindMvKeyframes(skeleton: MVDirectionPlanV2, refs: Record<string, { material_id: string; sha256: string }>, promptSha256: Record<string, string>): MVDirectionPlanV2 {
  const missing = skeleton.shots.filter(shot => !refs[shot.id] || !/^[a-f0-9]{64}$/.test(promptSha256[shot.id] ?? "")).map(shot => shot.id);
  if (missing.length) throw new RangeError(`镜头 ${missing.join("、")} 缺少关键帧或提示词摘要`);
  const shots = skeleton.shots.map(shot => {
    const ref = refs[shot.id]!, pending = mvPendingKeyframeId(shot.id);
    return { ...shot, keyframe: { route: "supplied" as const, ref: { material_id: ref.material_id, sha256: ref.sha256 } },
      references: shot.references.map(item => item.material_id === pending ? { ...item, material_id: ref.material_id, sha256: ref.sha256 } : item),
      h3_prompt: { ...shot.h3_prompt, sha256: promptSha256[shot.id]! } };
  });
  return MVDirectionPlanV2.parse({ ...skeleton, shots });
}

/** A shot's generation length L (delivered frames plus both margins): the one definition the director and its tests read. */
export const mvShotGenerationFrames = (shot: Pick<MVDirectionPlanV2["shots"][number], "deliver" | "handles">): number => shot.deliver.end_frame - shot.deliver.start_frame + shot.handles.head_frames + shot.handles.tail_frames;
