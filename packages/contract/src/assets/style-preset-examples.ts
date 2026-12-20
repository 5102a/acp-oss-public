import { z } from 'zod';
import { AssetCategory } from './library.ts';

/**
 * 风格示例图 (user 2026-11-08): every style preset shows one example picture in the generation wizard, made on one common baseline picture (same person, same seed)
 * with only this preset added, so presets compare side by side; the baseline itself is kept beside it for the before/after view.
 *
 * The example and the baseline are copied into durable materials of their own when they are set: the source pictures may be debug outputs that expire after 7 days,
 * the copies never expire and are neither assets nor packs. Setting an example is a plain runtime write (it decides nothing and costs nothing); making the pictures is a
 * paid generation that goes through the paid gate on its own.
 */
const Id = z.string().min(1).max(160);

export const StylePresetExample = z.object({
  preset_id: Id,
  /** The style of a rotating preset this picture shows; null = the preset as a whole. */
  variant_id: z.string().min(1).max(80).nullable(),
  category: AssetCategory,
  /** The durable copy shown as the example. */
  material_id: Id,
  /** The durable copy of the common baseline (same subject and seed, no preset); null when none was given. */
  baseline_material_id: Id.nullable(),
  /** The preset revision the picture was made with; null when unknown. */
  preset_revision: z.number().int().positive().nullable(),
  /** The model that made the picture, as shown to the user ("Krea 2", "Krea 2 + 千问编辑"). */
  model: z.string().min(1).max(60),
  width: z.number().int().positive().nullable(),
  height: z.number().int().positive().nullable(),
  note: z.string().max(200).nullable(),
  /** The pictures the copies were made from (trial outputs); kept as provenance only. */
  source_material_id: Id,
  source_baseline_material_id: Id.nullable(),
  updated_at: z.string(),
}).strict();
export type StylePresetExample = z.infer<typeof StylePresetExample>;

export const StylePresetExampleQuery = z.object({ category: AssetCategory.optional(), preset_id: Id.optional() }).strict();
export type StylePresetExampleQuery = z.input<typeof StylePresetExampleQuery>;

export const StylePresetExampleList = z.object({ examples: z.array(StylePresetExample) }).strict();
export type StylePresetExampleList = z.infer<typeof StylePresetExampleList>;

export const SetStylePresetExampleInput = z.object({
  category: AssetCategory,
  variant_id: z.string().min(1).max(80).nullable().default(null),
  /** An image material (any project, debug outputs included, not expired) to copy as the example. */
  material_id: Id,
  /** The common baseline picture to copy beside it (optional). */
  baseline_material_id: Id.nullable().default(null),
  preset_revision: z.number().int().positive().nullable().default(null),
  model: z.string().min(1).max(60).default('Krea 2'),
  width: z.number().int().positive().nullable().default(null),
  height: z.number().int().positive().nullable().default(null),
  note: z.string().max(200).nullable().default(null),
}).strict();
export type SetStylePresetExampleInput = z.input<typeof SetStylePresetExampleInput>;
