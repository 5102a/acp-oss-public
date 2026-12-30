import { z } from "zod";
import {
  AVS_BEAT_CUT_SYNC_THRESHOLD_MS,
  AVS_DEFAULT_FPS,
  AVS_RESOLUTION_BY_ASPECT,
  AvsAspectPreset,
  AvsFps,
  AvsHexColor,
  AvsReworkReason,
  AvsSafeId,
  AvsSectionLabel,
  AvsTemplateId,
  HybridRenderJobV1,
  type AvsLyricOverlayMode,
  type AvsRenderMode,
  type AvsTemplateParams,
  type HybridRenderAssetEntryV1,
  type HybridRenderLyricsOverlayV1,
  type HybridRenderQaPolicyV1,
  type MusicTimelineV1,
  type RenderReworkShotItemV1,
} from "./avs-contract-v1.ts";
import { AVS_DEFAULT_QA_POLICY, buildHybridRenderJobFromTimeline } from "./mv-director.ts";
import type { MvRenderStrategy, SeedanceClip } from "./seedance.ts";

/**
 * Pure zero-paid MV matrix variant contracts and differentiated job planner (W1-P2 / W1-P3).
 * Browser-safe leaf module: depends only on `zod` and sibling contract modules (zero `node:*` imports).
 * Never alters frozen `hybrid_render_job.v1.schema.json`: `3:4` delivery is modeled as matrix metadata
 * paired with a schema-valid `9:16` AVS render job plus vertical safe-margin & centered crop mapping.
 */

export const MV_MATRIX_DELIVERY_ASPECTS = ["16:9", "9:16", "3:4"] as const;
export const MvMatrixDeliveryAspect = z.enum(MV_MATRIX_DELIVERY_ASPECTS);
export type MvMatrixDeliveryAspect = z.infer<typeof MvMatrixDeliveryAspect>;

export const MV_MATRIX_PROFILE_CODES = ["H", "V", "P"] as const;
export const MvMatrixProfileCode = z.enum(MV_MATRIX_PROFILE_CODES);
export type MvMatrixProfileCode = z.infer<typeof MvMatrixProfileCode>;

export const MV_MATRIX_PRESET_IDS = [
  "B1_spectrum_rhythm",
  "B2_dynamic_lyrics",
  "B3_geometric_atmos",
  "C1_offline_hybrid",
] as const;
export const MvMatrixPresetId = z.enum(MV_MATRIX_PRESET_IDS);
export type MvMatrixPresetId = z.infer<typeof MvMatrixPresetId>;

export const MV_MATRIX_TRACK_PALETTE_IDS = [
  "track_01_city_night",
  "track_02_warm_folk",
  "track_03_midnight_bounce",
  "drama_01_fixed_room",
] as const;
export const MvMatrixTrackPaletteId = z.enum(MV_MATRIX_TRACK_PALETTE_IDS);
export type MvMatrixTrackPaletteId = z.infer<typeof MvMatrixTrackPaletteId>;

export const MV_MATRIX_TRACK_PALETTES: Readonly<Record<MvMatrixTrackPaletteId, readonly [string, string, string]>> = {
  track_01_city_night: ["#13263B", "#E6E0D3", "#EE873F"],
  track_02_warm_folk: ["#384746", "#DFB762", "#F2E8D2"],
  track_03_midnight_bounce: ["#274D54", "#EFE7D5", "#B94432"],
  drama_01_fixed_room: ["#1C2430", "#6C7D8E", "#E2B46D"],
};

const PixelBox = z.tuple([
  z.number().int().nonnegative(),
  z.number().int().nonnegative(),
  z.number().int().positive(),
  z.number().int().positive(),
]);

export const MvMatrixCropMapping = z.object({
  x: z.number().int().nonnegative(),
  y: z.number().int().nonnegative(),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  mode: z.enum(["center_vertical_crop", "none"]),
}).strict();
export type MvMatrixCropMapping = z.infer<typeof MvMatrixCropMapping>;

export const MvMatrixDeliverySpec = z.object({
  delivery_aspect: MvMatrixDeliveryAspect,
  profile_code: MvMatrixProfileCode,
  avs_aspect_preset: AvsAspectPreset,
  render_width: z.number().int().positive(),
  render_height: z.number().int().positive(),
  target_width: z.number().int().positive(),
  target_height: z.number().int().positive(),
  crop: MvMatrixCropMapping.nullable(),
  safe_box: PixelBox,
  lyric_box: PixelBox,
  requires_post_crop: z.boolean(),
}).strict();
export type MvMatrixDeliverySpec = z.infer<typeof MvMatrixDeliverySpec>;

export function resolveMvMatrixDeliverySpec(aspect: MvMatrixDeliveryAspect): MvMatrixDeliverySpec {
  if (aspect === "16:9") {
    const res = AVS_RESOLUTION_BY_ASPECT["16:9"];
    return MvMatrixDeliverySpec.parse({
      delivery_aspect: "16:9",
      profile_code: "H",
      avs_aspect_preset: "16:9",
      render_width: res.width,
      render_height: res.height,
      target_width: 1920,
      target_height: 1080,
      crop: null,
      safe_box: [192, 162, 1728, 864],
      lyric_box: [288, 648, 1632, 810],
      requires_post_crop: false,
    });
  }
  if (aspect === "9:16") {
    const res = AVS_RESOLUTION_BY_ASPECT["9:16"];
    return MvMatrixDeliverySpec.parse({
      delivery_aspect: "9:16",
      profile_code: "V",
      avs_aspect_preset: "9:16",
      render_width: res.width,
      render_height: res.height,
      target_width: 1080,
      target_height: 1920,
      crop: null,
      safe_box: [108, 288, 810, 1344],
      lyric_box: [108, 960, 810, 1248],
      requires_post_crop: false,
    });
  }
  // 3:4 portrait graphic/cover compatibility without mutating frozen hybrid_render_job.v1.schema.json:
  // AVS renders valid 9:16 (1080x1920), keeping lyrics & action inside the centered 1080x1440 window.
  const res = AVS_RESOLUTION_BY_ASPECT["9:16"];
  return MvMatrixDeliverySpec.parse({
    delivery_aspect: "3:4",
    profile_code: "P",
    avs_aspect_preset: "9:16",
    render_width: res.width,
    render_height: res.height,
    target_width: 1080,
    target_height: 1440,
    crop: {
      x: 0,
      y: 240,
      width: 1080,
      height: 1440,
      mode: "center_vertical_crop",
    },
    safe_box: [108, 216, 918, 1152],
    lyric_box: [108, 720, 918, 1008],
    requires_post_crop: true,
  });
}

export interface MvMatrixPresetSpec {
  preset_id: MvMatrixPresetId;
  variant_key: string;
  direction_id: string;
  direction_label: string;
  eval_mode: "B" | "C";
  render_mode: Extract<AvsRenderMode, "code_motion" | "hybrid_composite">;
  default_palette: readonly [string, string, string];
  section_templates: Readonly<Record<AvsSectionLabel, AvsTemplateId>>;
  base_motion_scale: number;
  default_grain?: number;
  default_speed?: number;
  default_camera?: { motion: "static" | "push_in" | "pull_out" | "pan_left" | "pan_right" | "drift"; amount: number };
  default_audio_reactive?: { enabled: boolean; source?: "rms" | "onset" | "beat_pulse" | "low" | "mid" | "high"; gain?: number };
  lyric_overlay: {
    font_family: HybridRenderLyricsOverlayV1 extends { font_family?: infer F } ? NonNullable<F> : never;
    font_size_px: number;
    position: "bottom_center" | "lower_third" | "middle_center" | "top_center";
    animation: "none" | "fade" | "karaoke_fill" | "slide_up" | "word_pop" | "typewriter";
    safe_margin_ratio: { horizontal: number; vertical: number };
    primary_hex: string;
    secondary_hex: string;
    outline_hex: string;
    outline_width_px: number;
    shadow_opacity: number;
  };
}

export const MV_MATRIX_PRESETS: Readonly<Record<MvMatrixPresetId, MvMatrixPresetSpec>> = {
  B1_spectrum_rhythm: {
    preset_id: "B1_spectrum_rhythm",
    variant_key: "b1_spectrum_rhythm",
    direction_id: "B1",
    direction_label: "频谱律动",
    eval_mode: "B",
    render_mode: "code_motion",
    default_palette: ["#13263B", "#2A5C8A", "#EE873F"],
    section_templates: {
      intro: "atmos.horizon_mist",
      verse: "atmos.ink_wash_flow",
      pre_chorus: "atmos.soft_organic_gradient",
      chorus: "atmos.ink_wash_flow",
      bridge: "atmos.horizon_mist",
      interlude: "atmos.ink_wash_flow",
      outro: "atmos.horizon_mist",
    },
    base_motion_scale: 0.65,
    default_grain: 0.05,
    default_speed: 0.7,
    default_camera: { motion: "drift", amount: 0.10 },
    default_audio_reactive: { enabled: true, source: "rms", gain: 0.25 },
    lyric_overlay: {
      font_family: "PingFang SC",
      font_size_px: 44,
      position: "bottom_center",
      animation: "none",
      safe_margin_ratio: { horizontal: 0.09, vertical: 0.16 },
      primary_hex: "#FFFFFF",
      secondary_hex: "#F4C28C",
      outline_hex: "#0A1420",
      outline_width_px: 3.0,
      shadow_opacity: 0.65,
    },
  },
  B2_dynamic_lyrics: {
    preset_id: "B2_dynamic_lyrics",
    variant_key: "b2_dynamic_lyrics",
    direction_id: "B2",
    direction_label: "动态歌词",
    eval_mode: "B",
    render_mode: "code_motion",
    default_palette: ["#384746", "#DFB762", "#F2E8D2"],
    section_templates: {
      intro: "atmos.horizon_mist",
      verse: "atmos.horizon_mist",
      pre_chorus: "atmos.soft_organic_gradient",
      chorus: "atmos.horizon_mist",
      bridge: "atmos.horizon_mist",
      interlude: "atmos.horizon_mist",
      outro: "atmos.horizon_mist",
    },
    base_motion_scale: 0.72,
    default_grain: 0.05,
    default_speed: 0.9,
    default_camera: { motion: "drift", amount: 0.10 },
    default_audio_reactive: { enabled: true, source: "rms", gain: 0.20 },
    lyric_overlay: {
      font_family: "Songti SC",
      font_size_px: 48,
      position: "top_center",
      animation: "none",
      safe_margin_ratio: { horizontal: 0.10, vertical: 0.14 },
      primary_hex: "#FFFDF7",
      secondary_hex: "#DFB762",
      outline_hex: "#1A2221",
      outline_width_px: 3.5,
      shadow_opacity: 0.72,
    },
  },
  B3_geometric_atmos: {
    preset_id: "B3_geometric_atmos",
    variant_key: "b3_geometric_atmos",
    direction_id: "B3",
    direction_label: "律动几何与氛围叙事",
    eval_mode: "B",
    render_mode: "code_motion",
    default_palette: ["#274D54", "#EFE7D5", "#B94432"],
    section_templates: {
      intro: "atmos.horizon_mist",
      verse: "atmos.ink_wash_flow",
      pre_chorus: "atmos.soft_organic_gradient",
      chorus: "atmos.ink_wash_flow",
      bridge: "atmos.horizon_mist",
      interlude: "atmos.ink_wash_flow",
      outro: "atmos.horizon_mist",
    },
    base_motion_scale: 0.78,
    default_grain: 0.05,
    default_speed: 1.35,
    default_camera: { motion: "drift", amount: 0.12 },
    default_audio_reactive: { enabled: true, source: "rms", gain: 0.25 },
    lyric_overlay: {
      font_family: "Noto Serif CJK SC",
      font_size_px: 42,
      position: "lower_third",
      animation: "none",
      safe_margin_ratio: { horizontal: 0.10, vertical: 0.14 },
      primary_hex: "#F5F0E4",
      secondary_hex: "#E2A699",
      outline_hex: "#132528",
      outline_width_px: 3.0,
      shadow_opacity: 0.68,
    },
  },
  C1_offline_hybrid: {
    preset_id: "C1_offline_hybrid",
    variant_key: "c1_offline_hybrid",
    direction_id: "C1",
    direction_label: "离线混搭",
    eval_mode: "C",
    render_mode: "hybrid_composite",
    default_palette: ["#1B2432", "#475B74", "#E6B86A"],
    section_templates: {
      intro: "atmos.horizon_mist",
      verse: "atmos.ink_wash_flow",
      pre_chorus: "atmos.soft_organic_gradient",
      chorus: "atmos.ink_wash_flow",
      bridge: "atmos.horizon_mist",
      interlude: "atmos.soft_organic_gradient",
      outro: "atmos.horizon_mist",
    },
    base_motion_scale: 0.82,
    default_grain: 0.05,
    default_speed: 0.9,
    default_camera: { motion: "drift", amount: 0.10 },
    default_audio_reactive: { enabled: true, source: "rms", gain: 0.25 },
    lyric_overlay: {
      font_family: "Noto Sans CJK SC",
      font_size_px: 46,
      position: "bottom_center",
      animation: "none",
      safe_margin_ratio: { horizontal: 0.09, vertical: 0.16 },
      primary_hex: "#FFFFFF",
      secondary_hex: "#E6B86A",
      outline_hex: "#101620",
      outline_width_px: 3.2,
      shadow_opacity: 0.70,
    },
  },
};

export const MV_MATRIX_DEFAULT_PRESETS: readonly MvMatrixPresetId[] = [
  "B1_spectrum_rhythm",
  "B2_dynamic_lyrics",
  "B3_geometric_atmos",
  "C1_offline_hybrid",
];

const LOW_FLASH_SAFE_TEMPLATES: readonly AvsTemplateId[] = [
  "atmos.soft_organic_gradient",
  "atmos.horizon_mist",
  "typo.lyric_focus",
];

function fnv1aSeed(tag: string): number {
  let h = 2166136261;
  for (let i = 0; i < tag.length; i++) {
    h ^= tag.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) % 2147483647;
}

/**
 * Determines which shot IDs use offline `prerendered_clip` in `C1_offline_hybrid`.
 * Guarantees both `template` and `prerendered_clip` shots exist whenever the timeline has >= 2 sections.
 */
export function resolveHybridCompositeClipShotIds(
  timeline: MusicTimelineV1,
  explicitShotIds?: readonly string[],
): string[] {
  const sections = timeline.sections;
  if (sections.length < 2) {
    throw new RangeError("离线混搭（hybrid_composite）至少需要 2 个乐段以同时包含模板和本地片段");
  }
  const allShotIds = sections.map((_, index) => `S${String(index + 1).padStart(2, "0")}`);
  if (explicitShotIds && explicitShotIds.length > 0) {
    const valid = explicitShotIds.filter(id => allShotIds.includes(id));
    if (valid.length >= 1 && valid.length < allShotIds.length) return [...new Set(valid)];
  }
  const chorusShots = sections
    .map((sec, index) => ({ label: sec.label, shotId: allShotIds[index]! }))
    .filter(item => item.label === "chorus")
    .map(item => item.shotId);
  if (chorusShots.length >= 1 && chorusShots.length < allShotIds.length) {
    return chorusShots;
  }
  // Fallback: pick the single highest-energy non-opening section so opening stays template-driven.
  let bestIndex = 1;
  let bestEnergy = -1;
  for (let i = 1; i < sections.length; i++) {
    const energy = sections[i]!.mean_energy ?? 0.5;
    if (energy > bestEnergy) {
      bestEnergy = energy;
      bestIndex = i;
    }
  }
  return [allShotIds[bestIndex]!];
}

export const MvMatrixReworkAdjustment = z.object({
  revision: z.number().int().min(1).max(3),
  seed_offset: z.number().int().nonnegative().default(0),
  clip_seed_offset: z.number().int().nonnegative().default(0),
  max_cut_beat_offset_ms: z.number().int().min(10).max(AVS_BEAT_CUT_SYNC_THRESHOLD_MS).optional(),
  flash_step_mad: z.number().finite().min(10).max(32).optional(),
  motion_intensity_cap: z.number().finite().min(0.25).max(1.5).optional(),
  lyric_margin_boost: z.number().finite().min(0).max(0.15).default(0),
  lyric_font_size_delta: z.number().int().min(-16).max(0).default(0),
  force_low_flash_shots: z.array(AvsSafeId).default([]),
  template_overrides: z.record(AvsSafeId, AvsTemplateId).default({}),
  renormalize_audio: z.boolean().default(false),
  target_lufs: z.number().finite().min(-24).max(-9).optional(),
  target_true_peak_dbtp: z.number().finite().min(-6).max(-1).optional(),
  applied_actions: z.array(z.string().min(1).max(160)).default([]),
}).strict();
export type MvMatrixReworkAdjustment = z.infer<typeof MvMatrixReworkAdjustment>;

export function planMvMatrixReworkAdjustment(input: {
  presetId: MvMatrixPresetId;
  nextRevision: number;
  previous?: MvMatrixReworkAdjustment | null;
  qaReworkShots?: readonly RenderReworkShotItemV1[];
  failedCheckIds?: readonly string[];
  errorCodes?: readonly string[];
  attributionRefs?: readonly string[];
  timeline: MusicTimelineV1;
}): MvMatrixReworkAdjustment {
  const prev = input.previous;
  const rev = Math.max(2, Math.min(3, input.nextRevision));
  const reasons = new Set<string>();
  const targetedShots = new Set<string>(prev?.force_low_flash_shots ?? []);

  for (const item of input.qaReworkShots ?? []) {
    for (const reason of item.reasons) reasons.add(reason);
    targetedShots.add(item.shot_id);
  }
  for (const checkId of input.failedCheckIds ?? []) reasons.add(checkId);
  for (const code of input.errorCodes ?? []) reasons.add(code);
  for (const ref of input.attributionRefs ?? []) reasons.add(ref);

  const actions: string[] = [];
  let maxCutBeatOffsetMs = prev?.max_cut_beat_offset_ms;
  let flashStepMad = prev?.flash_step_mad;
  let motionCap = prev?.motion_intensity_cap;
  let lyricMarginBoost = prev?.lyric_margin_boost ?? 0;
  let lyricFontDelta = prev?.lyric_font_size_delta ?? 0;
  const templateOverrides: Record<string, AvsTemplateId> = { ...(prev?.template_overrides ?? {}) };

  const hasBeatSync =
    reasons.has("G01") ||
    reasons.has("beat_sync_exceeded") ||
    reasons.has("E_CUT_80") ||
    reasons.has("E_CUT_MISS") ||
    reasons.has("E_CUT_SYSTEM") ||
    reasons.has("E_MOTION_80") ||
    reasons.has("A01");
  const hasFlashOrDefect =
    reasons.has("G03") ||
    reasons.has("G04") ||
    reasons.has("flash_frame") ||
    reasons.has("black_frame") ||
    reasons.has("freeze_frame") ||
    reasons.has("E_FLASH_RISK") ||
    reasons.has("E_FLASH_GLITCH") ||
    reasons.has("E_BLACK") ||
    reasons.has("E_FREEZE");
  const hasLyricOverflow =
    reasons.has("G06") ||
    reasons.has("lyric_overflow") ||
    reasons.has("E_LYR_BOUNDS") ||
    reasons.has("E_LYR_OVERLAP") ||
    reasons.has("E_LYR_OCCLUDE") ||
    reasons.has("TXT02");
  const hasLoudnessFailure =
    reasons.has("G07") ||
    reasons.has("E_LUFS_I") ||
    reasons.has("E_LUFS_S") ||
    reasons.has("E_TRUE_PEAK") ||
    reasons.has("E_AUDIO_MASTER") ||
    reasons.has("loudness_out_of_range");
  let renormalizeAudio = prev?.renormalize_audio ?? false;
  let targetLufs = prev?.target_lufs;
  let targetTruePeakDbtp = prev?.target_true_peak_dbtp;

  if (hasBeatSync) {
    maxCutBeatOffsetMs = rev === 2 ? 45 : 30;
    actions.push(`tighten_beat_cut_offset:${maxCutBeatOffsetMs}ms`);
  }

  if (hasFlashOrDefect) {
    flashStepMad = rev === 2 ? 24.0 : 18.0;
    motionCap = rev === 2 ? 0.65 : 0.45;
    const allShotIds = input.timeline.sections.map((_, idx) => `S${String(idx + 1).padStart(2, "0")}`);
    const shotsToCalm = targetedShots.size > 0 ? [...targetedShots] : allShotIds;
    for (let i = 0; i < shotsToCalm.length; i++) {
      const shotId = shotsToCalm[i]!;
      targetedShots.add(shotId);
      templateOverrides[shotId] = LOW_FLASH_SAFE_TEMPLATES[(i + rev) % LOW_FLASH_SAFE_TEMPLATES.length]!;
    }
    actions.push(`calm_low_flash_templates:${shotsToCalm.join(",")}`);
  }

  if (hasLyricOverflow) {
    lyricMarginBoost = Number(Math.min(0.14, lyricMarginBoost + 0.03).toFixed(3));
    lyricFontDelta = Math.max(-12, lyricFontDelta - 4);
    actions.push(`expand_lyric_safe_margin:+${lyricMarginBoost}`);
  }

  if (hasLoudnessFailure) {
    renormalizeAudio = true;
    targetLufs = -14.0;
    targetTruePeakDbtp = -2.5;
    actions.push(`normalize_audio_loudness:${targetLufs.toFixed(1)}LUFS/${targetTruePeakDbtp.toFixed(1)}dBTP`);
  }

  const seedOffset = (prev?.seed_offset ?? 0) + rev * 1009;
  const clipSeedOffset = (prev?.clip_seed_offset ?? 0) + (input.presetId === "C1_offline_hybrid" ? rev * 37 : 0);
  if (input.presetId === "C1_offline_hybrid") {
    actions.push(`reseed_offline_hybrid_clips:+${clipSeedOffset}`);
  }
  if (actions.length === 0) {
    motionCap = rev === 2 ? 0.72 : 0.55;
    actions.push(`deterministic_reseed_rev_${rev}`);
  }

  return MvMatrixReworkAdjustment.parse({
    revision: rev,
    seed_offset: seedOffset,
    clip_seed_offset: clipSeedOffset,
    ...(maxCutBeatOffsetMs !== undefined ? { max_cut_beat_offset_ms: maxCutBeatOffsetMs } : {}),
    ...(flashStepMad !== undefined ? { flash_step_mad: flashStepMad } : {}),
    ...(motionCap !== undefined ? { motion_intensity_cap: motionCap } : {}),
    lyric_margin_boost: lyricMarginBoost,
    lyric_font_size_delta: lyricFontDelta,
    force_low_flash_shots: [...targetedShots],
    template_overrides: templateOverrides,
    renormalize_audio: renormalizeAudio,
    ...(targetLufs !== undefined ? { target_lufs: targetLufs } : {}),
    ...(targetTruePeakDbtp !== undefined ? { target_true_peak_dbtp: targetTruePeakDbtp } : {}),
    applied_actions: actions,
  });
}

export interface BuildMvMatrixVariantJobInput {
  job_id: string;
  project_id: string;
  idempotency_key: string;
  preset_id: MvMatrixPresetId;
  delivery_aspect: MvMatrixDeliveryAspect;
  timeline: MusicTimelineV1;
  timeline_relpath: string;
  timeline_sha256: string;
  fps?: AvsFps;
  final_output_relpath: string;
  clean_output_relpath?: string;
  preview_thumbnail_relpath?: string;
  preview_sheet_relpath?: string;
  assets?: HybridRenderAssetEntryV1[];
  clips?: readonly SeedanceClip[];
  clip_source_tag?: string;
  hybrid_clip_shot_ids?: readonly string[];
  crf?: number;
  audio_bitrate_kbps?: number;
  palette?: readonly [string, string, string];
  track_palette_id?: MvMatrixTrackPaletteId;
  lyrics_overlay_mode?: AvsLyricOverlayMode;
  lyrics_overlay_enabled?: boolean;
  rework?: MvMatrixReworkAdjustment | null;
  qa_policy?: Partial<HybridRenderQaPolicyV1>;
}

export interface BuiltMvMatrixVariantJob {
  job: HybridRenderJobV1;
  delivery_spec: MvMatrixDeliverySpec;
  preset: MvMatrixPresetSpec;
  clip_shot_ids: string[];
}

export function buildMvMatrixVariantJob(input: BuildMvMatrixVariantJobInput): BuiltMvMatrixVariantJob {
  const presetId = MvMatrixPresetId.parse(input.preset_id);
  const preset = MV_MATRIX_PRESETS[presetId];
  const deliverySpec = resolveMvMatrixDeliverySpec(MvMatrixDeliveryAspect.parse(input.delivery_aspect));
  const fps = input.fps ?? (input.timeline.timing.fps === 30 ? 30 : AVS_DEFAULT_FPS);
  AvsFps.parse(fps);

  const paletteRaw = input.palette
    ?? (input.track_palette_id ? MV_MATRIX_TRACK_PALETTES[input.track_palette_id] : preset.default_palette);
  const palette = paletteRaw.map(hex => AvsHexColor.parse(hex));

  const clipShotIds = preset.render_mode === "hybrid_composite"
    ? resolveHybridCompositeClipShotIds(input.timeline, input.hybrid_clip_shot_ids)
    : [];
  const clipShotSet = new Set(clipShotIds);

  const rework = input.rework ? MvMatrixReworkAdjustment.parse(input.rework) : null;
  const seedOffset = rework?.seed_offset ?? 0;

  const shotOverrides: Record<string, {
    render_strategy?: MvRenderStrategy;
    template_id?: AvsTemplateId;
    params?: AvsTemplateParams;
    seed?: number;
  }> = {};

  input.timeline.sections.forEach((section, index) => {
    const shotId = `S${String(index + 1).padStart(2, "0")}`;
    if (preset.render_mode === "hybrid_composite" && clipShotSet.has(shotId)) {
      shotOverrides[shotId] = { render_strategy: "ai_video" };
      return;
    }
    const baseTemplate = preset.section_templates[section.label];
    const overrideTemplate = rework?.template_overrides[shotId];
    const templateId = overrideTemplate ?? baseTemplate;
    const rawEnergy = section.mean_energy !== undefined
      ? Math.max(0, Math.min(1, section.mean_energy))
      : section.label === "chorus" ? 0.85 : section.label === "intro" || section.label === "outro" ? 0.32 : 0.58;
    const scaledIntensity = (0.35 + rawEnergy * 0.95) * preset.base_motion_scale;
    const cappedIntensity = rework?.motion_intensity_cap !== undefined
      ? Math.min(scaledIntensity, rework.motion_intensity_cap)
      : scaledIntensity;
    const motionIntensity = Number(Math.max(0.15, Math.min(1.5, cappedIntensity)).toFixed(3));
    const seed = (fnv1aSeed(`${preset.preset_id}:${section.label}:${index}:${templateId}`) + seedOffset) % 2147483647;

    shotOverrides[shotId] = {
      render_strategy: "code_motion",
      template_id: templateId,
      seed,
      params: {
        palette: [...palette],
        seed,
        grain: preset.default_grain ?? 0.12,
        ...(preset.default_speed !== undefined ? { speed: preset.default_speed } : {}),
        ...(preset.default_camera ? { camera: { ...preset.default_camera } } : {}),
        ...(preset.default_audio_reactive ? { audio_reactive: { ...preset.default_audio_reactive } } : {}),
        motion_intensity: motionIntensity,
      },
    };
  });

  const hasLyricsTrack = input.timeline.lyrics.source_format !== "none";
  const overlayEnabled = input.lyrics_overlay_enabled ?? hasLyricsTrack;
  const overlayMode: AvsLyricOverlayMode = input.lyrics_overlay_mode ?? (overlayEnabled ? "overlay_layer" : "none");

  const baseVerticalMargin = deliverySpec.delivery_aspect === "3:4"
    ? Math.max(preset.lyric_overlay.safe_margin_ratio.vertical, 0.18)
    : preset.lyric_overlay.safe_margin_ratio.vertical;
  const horizontalMargin = Number(Math.min(0.24, preset.lyric_overlay.safe_margin_ratio.horizontal + (rework?.lyric_margin_boost ?? 0)).toFixed(3));
  const verticalMargin = Number(Math.min(0.24, baseVerticalMargin + (rework?.lyric_margin_boost ?? 0)).toFixed(3));
  const fontSizePx = Math.max(28, Math.min(120, preset.lyric_overlay.font_size_px + (rework?.lyric_font_size_delta ?? 0)));

  const lyricsOverlay: HybridRenderLyricsOverlayV1 = overlayMode === "none"
    ? { mode: "none" }
    : {
        mode: overlayMode,
        font_family: preset.lyric_overlay.font_family,
        font_asset_id: null,
        font_size_px: fontSizePx,
        safe_margin_ratio: {
          horizontal: horizontalMargin,
          vertical: verticalMargin,
        },
        position: preset.lyric_overlay.position,
        colors: {
          primary_hex: preset.lyric_overlay.primary_hex,
          secondary_hex: preset.lyric_overlay.secondary_hex,
          outline_hex: preset.lyric_overlay.outline_hex,
          outline_width_px: rework && rework.lyric_margin_boost > 0
            ? Number(Math.min(5.0, preset.lyric_overlay.outline_width_px + 0.5).toFixed(2))
            : preset.lyric_overlay.outline_width_px,
          shadow_opacity: preset.lyric_overlay.shadow_opacity,
        },
        animation: preset.lyric_overlay.animation,
        bilingual_layout: "stacked_below",
        translation_scale: 0.72,
      };

  const qaPolicy: Partial<HybridRenderQaPolicyV1> = {
    ...AVS_DEFAULT_QA_POLICY,
    ...(input.qa_policy ?? {}),
    ...(rework?.max_cut_beat_offset_ms !== undefined ? { max_cut_beat_offset_ms: rework.max_cut_beat_offset_ms } : {}),
    ...(rework?.flash_step_mad !== undefined ? { flash_step_mad: rework.flash_step_mad } : {}),
  };

  const job = buildHybridRenderJobFromTimeline({
    job_id: input.job_id,
    project_id: input.project_id,
    idempotency_key: input.idempotency_key,
    timeline: input.timeline,
    timeline_relpath: input.timeline_relpath,
    timeline_sha256: input.timeline_sha256,
    aspect_preset: deliverySpec.avs_aspect_preset,
    fps,
    final_output_relpath: input.final_output_relpath,
    ...(input.clean_output_relpath ? { clean_output_relpath: input.clean_output_relpath } : {}),
    ...(input.preview_thumbnail_relpath ? { preview_thumbnail_relpath: input.preview_thumbnail_relpath } : {}),
    ...(input.preview_sheet_relpath ? { preview_sheet_relpath: input.preview_sheet_relpath } : {}),
    ...(input.assets ? { assets: input.assets } : {}),
    render_mode: preset.render_mode,
    ...(input.clips ? { clips: input.clips } : {}),
    ...(input.clip_source_tag ? { clip_source_tag: input.clip_source_tag } : {}),
    snap_cuts_to_beats: true,
    crf: input.crf ?? 12,
    audio_bitrate_kbps: input.audio_bitrate_kbps ?? 256,
    shot_overrides: shotOverrides,
    lyrics_overlay: lyricsOverlay,
    qa_policy: qaPolicy,
  });

  return {
    job: HybridRenderJobV1.parse(job),
    delivery_spec: deliverySpec,
    preset,
    clip_shot_ids: clipShotIds,
  };
}

export { AvsReworkReason };
