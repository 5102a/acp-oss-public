import { z } from "zod";
const ColorHex=z.string().regex(/^#[0-9a-fA-F]{6}$/);
export const ProductionVisualStyle=z.object({schema:z.literal('production-visual-style-v1'),medium:z.enum(['3d_cg','2d_animation','illustration','photoreal']),rendering:z.enum(['semi_realistic','realistic','stylized','painterly']),era:z.enum(['historical','modern','futuristic','timeless']),palette:z.object({primary:ColorHex,secondary:ColorHex,accent:ColorHex.optional()}).strict(),surface:z.enum(['painterly','smooth','natural'])}).strict();
export type ProductionVisualStyle=z.infer<typeof ProductionVisualStyle>;
export const ProductionCharacterVisualState=z.object({state_id:z.string().min(1),traits:z.object({hair_color:ColorHex,hair_length:z.enum(['bald','short','medium','long']),clothing_colors:z.array(ColorHex).min(1).max(6),silhouette:z.enum(['slim','average','athletic','broad']),marks:z.array(z.enum(['none','left_brow_scar','right_brow_scar','freckles','mole'])).max(6).optional()}).strict()}).strict();

/**
 * v0.3 Increment D — comic-short-production@1 controlled Recipe.
 *
 * This is a fixed, controlled pipeline (NOT a generic arbitrary DAG language).
 * It binds a locked Production Bible + Graph baseline, then walks a fixed stage
 * sequence. Every shot explicitly carries a first frame and an aggregated
 * storyboard reference set; downstream nodes reference them by material id.
 */

export const ProductionBible = z
  .object({
    project_id: z.string().min(1),
    title: z.string().min(1),
    style: z.string().min(1),
    visual_style:ProductionVisualStyle.optional(),
    characters: z.array(z.object({ name: z.string(), voice_profile: z.string(), voice_instruct: z.string().optional(),gender:z.enum(['female','male','nonbinary']).optional(),age_years:z.number().int().min(0).max(130).optional(),visual_states:z.array(ProductionCharacterVisualState).min(1).max(30).optional() }).strict()).min(1),
    locked_graph_revision: z.number().int().nonnegative(),
    locked_snapshot_id: z.string().min(1),
  })
  .strict();
export type ProductionBible = z.infer<typeof ProductionBible>;
/** Historical Bible remains readable. New SOP preparation requires explicit
 * structured visual facts; no name/voice inference or narrative style parsing. */
export const StructuredProductionBible=ProductionBible.superRefine((b,ctx)=>{
 if(!b.visual_style||new Set(b.characters.map(c=>c.name)).size!==b.characters.length||b.characters.some(c=>!c.gender||c.age_years===undefined||!c.visual_states?.length||new Set(c.visual_states.map(s=>s.state_id)).size!==c.visual_states.length))ctx.addIssue({code:'custom',message:'新SOP必须有结构化visual_style及唯一人物gender/age_years/visual_states'});
});

export const RecipeShot = z
  .object({
    shot_id: z.string().min(1),
    description: z.string().min(1),
    /** First-frame material. Empty means the Runtime production hooks must generate it. */
    first_frame_material_id: z.string().default(""),
    /** Aggregated storyboard reference images for this shot. */
    storyboard_ref_material_ids: z.array(z.string()).default([]),
    reference_audio_material_ids: z.array(z.string().min(1)).max(3).optional(),
    /** Spoken line for this shot (empty = silent shot). */
    dialogue: z.string().default(""),
    speaker: z.string().default("narrator"),
    voice_profile: z.string().default("default"),
    /** Shot video material. Empty means the Runtime production hooks must generate it. */
    video_material_id: z.string().default(""),
    dialogue_events: z.array(z.object({
      speaker: z.string().min(1), text: z.string().min(1),
      start_sec: z.number().nonnegative(), end_sec: z.number().positive(),
    }).strict().refine((event) => event.end_sec > event.start_sec, "invalid dialogue time window")).optional(),
  })
  .strict();
export type RecipeShot = z.infer<typeof RecipeShot>;

export const ComicShortRecipeInput = z
  .object({
    bible: ProductionBible,
    shots: z.array(RecipeShot).min(3),
    bgm_material_id: z.string().nullable().default(null),
    sfx_material_ids: z.array(z.string()).default([]),
    width: z.number().int().positive().default(1024),
    height: z.number().int().positive().default(576),
    fps: z.number().positive().default(24),
    subtitle_mode: z.enum(["burn_in", "sidecar", "none"]).default("burn_in"),
    idempotency_key: z.string().min(1),
    /** Absence preserves the historical recipe; v2 requires trusted semantic gates. */
    recipe_version: z.enum(["legacy", "v2"]).optional(),
    production_profile: z.string().min(1).optional(),
    audio_mode: z.enum(["post_dub", "h3_native", "silent"]).optional(),
    quality_plan_id: z.string().min(1).optional(),
    generation_config: z.object({
      first_frame: z.record(z.string(), z.unknown()),
      video: z.record(z.string(), z.unknown()),
      resource_revision: z.string().min(1),
    }).strict().optional(),
  })
  .strict()
  .superRefine((input, ctx) => {
    if (input.recipe_version !== "v2") return;
    for (const field of ["production_profile", "audio_mode", "quality_plan_id", "generation_config"] as const) {
      if (!input[field]) ctx.addIssue({ code: "custom", path: [field], message: `v2 requires explicit ${field}` });
    }
    if (new Set(input.shots.map((s) => s.shot_id)).size !== input.shots.length) {
      ctx.addIssue({ code: "custom", path: ["shots"], message: "shot_id must be unique" });
    }
  });
export type ComicShortRecipeInput = z.infer<typeof ComicShortRecipeInput>;

export const RecipeStage = z.enum([
  "generate_first_frames",
  "generate_shot_videos",
  "inspect_first_frames",
  "inspect_shots",
  "synthesize_dialogue",
  "build_subtitles",
  "mix_audio",
  "assemble_video",
  "final_inspect",
  "deliver",
]);
export type RecipeStage = z.infer<typeof RecipeStage>;

export const RecipeNodeStatus = z.enum(["pending", "running", "submission_unknown", "succeeded", "failed", "invalidated", "canceled", "cached"]);
export type RecipeNodeStatus = z.infer<typeof RecipeNodeStatus>;

/** One node's result, including cache key and attempt count (D03 verifiability). */
export const RecipeNodeRecord = z
  .object({
    node_id: z.string().min(1),
    stage: RecipeStage,
    status: RecipeNodeStatus,
    /** input-content hash used for cache reuse. */
    input_hash: z.string().min(1),
    attempt: z.number().int().nonnegative(),
    output_material_id: z.string().nullable().default(null),
    error: z.string().nullable().default(null),
    output_sha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    quality_receipt_id: z.string().min(1).optional(),
    quality_artifact_material_id: z.string().min(1).optional(),
    quality_artifact_sha256: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    quality_plan_id: z.string().min(1).optional(),
    generated_output: z.boolean().optional(),
  })
  .strict();
export type RecipeNodeRecord = z.infer<typeof RecipeNodeRecord>;

export const RecipeRunRecord = z
  .object({
    run_id: z.string().min(1),
    project_id: z.string().min(1),
    bible: ProductionBible,
    nodes: z.array(RecipeNodeRecord),
    status: z.enum(["running", "succeeded", "paused_human", "failed", "canceled"]),
    pause_reason: z.string().nullable().default(null),
    delivery_id: z.string().nullable().default(null),
    created_at: z.string().min(1),
    updated_at: z.string().min(1),
    validation_mode: z.enum(["legacy_technical_only", "v2_semantic_gates"]).optional(),
  })
  .strict();
export type RecipeRunRecord = z.infer<typeof RecipeRunRecord>;
