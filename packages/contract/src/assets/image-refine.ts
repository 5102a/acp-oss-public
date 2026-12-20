import { z } from 'zod';

/**
 * Image refinement (user 2026-11-08/09): every generated image can be upscaled once with VOSR2 (an image that is itself an upscale cannot be upscaled again),
 * and an image below 2K can be generated again at 2K with exactly its original prompt and seed. Both are paid, go through the Runtime paid gate, and are started
 * by the user from the preview. The Runtime decides availability from the material's own record; the page only shows the answer and asks for confirmation.
 */

/** 2K sizes of a fresh Krea 2 generation, by aspect (docs/product-spec.md 4.1: the same numbers as the local 2K default). */
export const IMAGE_2K_SIZES = {
  '9:16': { width: 1440, height: 2560 },
  '16:9': { width: 2560, height: 1440 },
  '1:1': { width: 2048, height: 2048 },
} as const;
/** An image is "2K" when it has at least 2560×1440 pixels (3% tolerance). 1080×1920 and 1440×1440 are below; upscales and 2K generations are at or above. */
export const IMAGE_2K_MIN_PIXELS = Math.floor(2560 * 1440 * 0.97);
export const isImage2K = (width: number, height: number): boolean => width * height >= IMAGE_2K_MIN_PIXELS;

export const ImageRefineAction = z.enum(['upscale', 'regenerate_2k']);
export type ImageRefineAction = z.infer<typeof ImageRefineAction>;

const id = z.string().trim().min(1).max(240);
const size = z.object({ width: z.number().int().positive(), height: z.number().int().positive() }).strict();

/** Why an action is not offered, as a code the page can test and a Chinese sentence it can show. */
export const ImageRefineUnavailable = z.enum([
  'NOT_IMAGE',          // the material is not an image (or unknown / expired)
  'ALREADY_UPSCALED',   // upscale: the image is itself a VOSR2 upscale
  'ALREADY_2K',         // regenerate_2k: the image is already 2K or larger
  'NOT_GENERATED',      // regenerate_2k: not a text-to-image output (uploaded, edited, upscaled, reference-image batch, post-pass edit)
  'NO_SEED',            // regenerate_2k: the generation recorded no seed, so it cannot be repeated exactly
  'NO_BINDING',         // no ready binding for the action (no VOSR2 binding; no Krea 2 binding with size ports)
  'SIZE_UNKNOWN',       // the pixel size of the image could not be read
]);
export type ImageRefineUnavailable = z.infer<typeof ImageRefineUnavailable>;

export const ImageRefineOption = z.object({
  action: ImageRefineAction,
  available: z.boolean(),
  reason_code: ImageRefineUnavailable.nullable(),
  reason: z.string().nullable(),
  /** Output size: source × factor for an upscale, IMAGE_2K_SIZES[aspect] for a 2K generation; null when unknown. */
  output_size: size.nullable(),
  /** Median coins of recent successful runs of the binding that would run (not a quote); null when unknown. */
  estimate_coins: z.number().nonnegative().nullable(),
  binding_id: z.string().nullable(),
  model_label: z.string().nullable(),
}).strict();
export type ImageRefineOption = z.infer<typeof ImageRefineOption>;

export const ImageRefineState = z.enum(['submitted', 'running', 'succeeded', 'failed', 'unknown']);
export type ImageRefineState = z.infer<typeof ImageRefineState>;

/** One refinement started from a source image. `output_material_id` is set once it succeeded. */
export const ImageRefinement = z.object({
  refinement_id: id,
  source_material_id: id,
  action: ImageRefineAction,
  state: ImageRefineState,
  output_material_id: z.string().nullable(),
  output_size: size.nullable(),
  error: z.string().nullable(),
  project_id: z.string().nullable(),
  job_id: z.string().nullable(),
  created_at: z.string(),
  updated_at: z.string(),
}).strict();
export type ImageRefinement = z.infer<typeof ImageRefinement>;

/** GET /materials-v2/:id/refine: what can be done with this image now, and every refinement already started from it (newest first). */
export const ImageRefineView = z.object({
  material_id: id,
  source_size: size.nullable(),
  upscaled: z.boolean(),
  is_2k: z.boolean(),
  options: ImageRefineOption.array(),
  refinements: ImageRefinement.array(),
}).strict();
export type ImageRefineView = z.infer<typeof ImageRefineView>;

/**
 * POST /materials-v2/:id/refine. The same idempotency_key returns the same refinement (no second paid run). A refused action answers 422 with the reason code
 * in error.details.reason_code and sends nothing.
 */
export const StartImageRefineInput = z.object({
  action: ImageRefineAction,
  idempotency_key: z.string().trim().min(8).max(200),
}).strict();
export type StartImageRefineInput = z.infer<typeof StartImageRefineInput>;
