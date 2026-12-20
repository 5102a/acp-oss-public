import { z } from "zod";
import { AutopilotId } from "./common.ts";

/**
 * What the user fills in when creating a production. Every field is the user's to choose (docs/product-spec.md 11.2 / 11.3); v1 limits are in the schemas so the Runtime, the CLI and the page
 * refuse the same things. Options that are not supported yet are not in the enums: the page shows them greyed out with "下一期支持".
 */
export const AutopilotAspect = z.enum(["9:16", "16:9"]);
export type AutopilotAspect = z.infer<typeof AutopilotAspect>;

/** A style preset the user picked (the library of style presets, docs/product-spec.md section 8): id for the Runtime, name for the page. */
export const StylePresetRef = z.object({ id: AutopilotId, name: z.string().min(1).max(80) }).strict();
export type StylePresetRef = z.infer<typeof StylePresetRef>;

/** auto: the director picks among the singers whose image is confirmed, by voice (decision 8); fixed: this singer; scene_only: no singer in the MV. */
export const MvSingerChoice = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("auto") }).strict(),
  z.object({ mode: z.literal("fixed"), subject_id: AutopilotId }).strict(),
  z.object({ mode: z.literal("scene_only") }).strict(),
]);
export type MvSingerChoice = z.infer<typeof MvSingerChoice>;

export const LegacyMvBrief = z.object({
  kind: z.literal("mv"),
  flow_version: z.undefined().optional(),
  song_id: AutopilotId,
  /** dance is not open yet (MV_SUPPORTED_TYPES). */
  type: z.enum(["story", "singing"]),
  aspect: AutopilotAspect,
  /** The short version automatically recommends a window; full covers the complete song. */
  length: z.enum(["short", "full"]),
  singer: MvSingerChoice,
  styles: z.array(StylePresetRef).max(4),
  notes: z.string().max(1000).default(""),
}).strict();
export type LegacyMvBrief = z.infer<typeof LegacyMvBrief>;
export const ScriptFirstMvBrief = z.object({
  kind: z.literal("mv"), flow_version: z.literal("script_first"), song_id: AutopilotId, aspect: AutopilotAspect,
  styles: z.array(StylePresetRef).max(4).default([]), notes: z.string().max(1000).default(""),
  preflight_policy: z.literal("v1").optional(),
  lip_sync_ratio: z.number().min(0).max(1).optional(),
}).strict();
export const MvBrief = z.union([ScriptFirstMvBrief, LegacyMvBrief]);
export type MvBrief = z.infer<typeof MvBrief>;
export type MvBriefInput = z.input<typeof MvBrief>;

/** Largest idea the Runtime accepts; the page's one-sentence field stops earlier (IDEA_MAX 200 in the wizard model). */
export const DRAMA_IDEA_MAX_CHARS = 4000;
export const DramaBrief = z.object({
  kind: z.literal("drama"),
  title: z.string().trim().min(1).max(40),
  /** The user's synopsis; the seed text of the script stage. The page requires it non-empty (dramaIdeaProblem). */
  idea: z.string().trim().min(1).max(DRAMA_IDEA_MAX_CHARS),
  /** The episode length the grid is solved for (drama-grid.ts: 60, 90, 120 or 180 seconds at 24 fps). */
  episode_seconds: z.union([z.literal(60), z.literal(90), z.literal(120), z.literal(180)]),
  /** v1: a single episode. */
  episodes: z.literal(1),
  /** Portrait 9:16 or landscape 16:9 (the same two frames an MV takes). */
  aspect: AutopilotAspect,
  styles: z.array(StylePresetRef).max(4),
  site: z.enum(["auto", "international", "cn"]),
  /** The RunningHub coin ceiling of this episode; the start confirmation covers it (decision 7 of the plan, section 7.2). */
  budget_coins: z.number().int().min(1).max(1_000_000),
  /** Decision 10: an optional stop to look at the storyboard before the most expensive step; off by default. */
  storyboard_review_stop: z.boolean().default(false),
  /** Human-agent collaborative gate policy: when true (or omitted on agent-created productions), authorized agent inspection approves A1/E1 checkpoints after technical validation passes. */
  auto_approve_gates: z.boolean().optional(),
  /** Shot pacing grid: "standard" (6x10s for 60s) or "short" (16x3.75s for 60s, bypassing long-clip model drift via cut-based transitions). */
  shot_pacing: z.enum(["standard", "short"]).optional(),
}).strict();
export type DramaBrief = z.infer<typeof DramaBrief>;
export type DramaBriefInput = z.input<typeof DramaBrief>;

export const AutopilotBrief = z.union([MvBrief, DramaBrief]);
export type AutopilotBrief = z.infer<typeof AutopilotBrief>;
export type AutopilotBriefInput = z.input<typeof AutopilotBrief>;
