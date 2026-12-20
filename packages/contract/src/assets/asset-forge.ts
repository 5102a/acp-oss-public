import { z } from "zod";

const id = z.string().min(1).max(160);
const sha = z.string().regex(/^[a-f0-9]{64}$/);
export const ForgeAssetKind = z.enum(["person", "outfit", "hairstyle", "accessory", "scene", "landscape", "composition"]);
export const ForgeSelectionAspect = z.enum(["candidate", "identity", "outfit", "hairstyle", "scene", "composition"]);
export const ForgeAsset = z.object({
  candidate_id: id,
  kind: ForgeAssetKind,
  name: z.string().min(1),
  path: z.string().min(1),
  sha256: sha,
  size_bytes: z.number().int().positive(),
  mime_type: z.enum(["image/png", "image/jpeg", "image/webp"]),
  source_id: z.string().optional(),
  dataset_id: z.string().optional(),
  score: z.number().min(0).max(1).optional(),
  label_origin: z.string().optional(),
  manual_keep: z.boolean().default(false),
  category: z.string().default(""),
  style: z.string().default(""),
  tags: z.array(z.string().min(1)).default([]),
  requires_tags: z.array(z.string().min(1)).default([]),
  excludes_tags: z.array(z.string().min(1)).default([]),
  framing: z.string().default("unknown"),
  material_id: id.optional(),
  provenance: z.record(z.string(), z.unknown()).default({}),
}).strict();
export type ForgeAsset = z.infer<typeof ForgeAsset>;

export const ForgeSelection = z.object({
  candidate_id: id,
  asset_sha256: sha,
  aspect: ForgeSelectionAspect,
  decision: z.enum(["shortlist", "exclude", "hold"]),
  note: z.string().default(""),
  // A reference to a conversation/selection event, never an authenticated SOP approval.
  evidence_ref: z.string().min(1),
  recorded_at: z.string().datetime(),
}).strict();
export const ForgeCatalog = z.object({
  schema: z.literal("asset-forge-catalog-v1"),
  batch_id: id,
  revision: z.number().int().positive(),
  created_at: z.string().datetime(),
  criteria: z.record(z.string(), z.unknown()),
  sources: z.array(z.object({ path: z.string(), sha256: sha }).strict()),
  assets: z.array(ForgeAsset),
  selections: z.array(ForgeSelection),
}).strict().superRefine((v, ctx) => {
  if (new Set(v.assets.map(a => a.candidate_id)).size !== v.assets.length)
    ctx.addIssue({ code: "custom", message: "重复 candidate_id" });
  if (new Set(v.assets.map(a => a.sha256)).size !== v.assets.length)
    ctx.addIssue({ code: "custom", message: "重复图片字节；同图的多种用途请使用选择 aspect" });
  const assets = new Map(v.assets.map(a => [a.candidate_id, a]));
  for (const s of v.selections) if (assets.get(s.candidate_id)?.sha256 !== s.asset_sha256)
    ctx.addIssue({ code: "custom", message: "选择记录没有绑定当前候选及 SHA" });
});
export type ForgeCatalog = z.infer<typeof ForgeCatalog>;

export const ForgeScanInput = z.object({
  batch_id: id,
  dataset_root: z.string().min(1),
  metadata_file: z.string().default("metadata.jsonl"),
  manual_labels_file: z.string().min(1).optional(),
  review_state_file: z.string().min(1).optional(),
  min_score: z.number().min(0).max(1).optional(),
  manual_only: z.boolean().default(false),
  categories: z.array(z.string()).default([]),
  source_ids: z.array(z.string()).default([]),
  limit: z.number().int().positive().optional(),
}).strict();
export const ForgeImportInput = z.object({
  batch_id: id,
  assets: z.array(z.object({
    candidate_id: id, kind: ForgeAssetKind, name: z.string().min(1), path: z.string().min(1),
    style: z.string().default(""), tags: z.array(z.string().min(1)).default([]),
    requires_tags: z.array(z.string().min(1)).default([]), excludes_tags: z.array(z.string().min(1)).default([]),
    framing: z.string().default("unknown"),
  }).strict()).min(1),
}).strict();
export const ForgeSelectInput = z.object({
  expected_revision: z.number().int().positive(),
  evidence_ref: z.string().min(1),
  choices: z.array(z.object({
    candidate_id: id, aspect: ForgeSelectionAspect.default("candidate"),
    decision: z.enum(["shortlist", "exclude", "hold"]), note: z.string().default(""),
  }).strict()).min(1),
}).strict();
export const ForgeAnnotateInput = z.object({
  expected_revision: z.number().int().positive(),
  annotations: z.array(z.object({
    candidate_id: id, name: z.string().min(1).optional(), style: z.string().optional(),
    framing: z.string().optional(), tags: z.array(z.string().min(1)).optional(),
    requires_tags: z.array(z.string().min(1)).optional(), excludes_tags: z.array(z.string().min(1)).optional(),
  }).strict()).min(1),
}).strict();
export const ForgeExtractInput = z.object({ candidate_ids: z.array(id).min(1) }).strict();
export const ForgePlanInput = z.object({
  seed: z.string().min(1),
  count: z.number().int().min(1).max(100),
  // Pools may refer to multiple catalogs. Locks must be members of the corresponding pool.
  pools: z.object({ person: z.array(id).min(1), outfit: z.array(id).optional(), hairstyle: z.array(id).optional(),
    accessory: z.array(id).optional(), scene: z.array(id).optional() }).strict(),
  locks: z.object({ person: id.optional(), outfit: id.optional(), hairstyle: id.optional(),
    accessory: id.optional(), scene: id.optional() }).strict().default({}),
  context_tags: z.array(z.string().min(1)).default([]),
  excluded_recipe_ids: z.array(z.string()).default([]),
  require_shortlisted: z.boolean().default(true),
}).strict();
export const ForgeRegisterInput = z.object({
  candidate_ids: z.array(id).min(1),
  // Optional: create ONE identity only from explicitly specified person references.
  subject: z.object({ name: z.string().min(1), person_candidate_ids: z.array(id).min(1),
    description: z.string().default("") }).strict().optional(),
}).strict();
