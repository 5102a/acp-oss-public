import { z } from "zod";

/**
 * Material Registry v2 (Increment A).
 *
 * Content-addressed storage: bytes are stored under their SHA-256, so identical
 * bytes share a storage object. Each registration keeps a distinct material_id
 * and provenance descriptor, including identical outputs from different runs.
 * `storage_object_id` is deliberately decoupled from the public `material_id`.
 * Lineage records how a material was derived (from which
 * inputs, by which run), and Bindings attach a material to a Project under a
 * semantic role.
 */

export const MaterialTypeId = z.enum([
  "image",
  "video",
  "audio",
  "subtitle",
  "latent",
  "structured-data",
]);
export type MaterialTypeId = z.infer<typeof MaterialTypeId>;

export const RetentionClass = z.enum([
  "durable",
  "project",
  "cache",
  "ephemeral",
  "quarantine",
]);
export type RetentionClass = z.infer<typeof RetentionClass>;

export const MaterialType = z
  .object({
    type_id: MaterialTypeId,
    schema_version: z.number().int().positive(),
    metadata_schema: z.record(z.string(), z.unknown()),
  })
  .strict();
export type MaterialType = z.infer<typeof MaterialType>;

export const MaterialDescriptor = z
  .object({
    material_id: z.string().min(1),
    type_id: MaterialTypeId,
    sha256: z.string().min(1),
    size_bytes: z.number().int().nonnegative(),
    mime_type: z.string().min(1),
    /** Internal storage key, decoupled from the public material_id. */
    storage_object_id: z.string().min(1),
    metadata_json: z.record(z.string(), z.unknown()),
    project_id: z.string().min(1).nullable(),
    retention_class: RetentionClass,
    created_at: z.string().min(1),
  })
  .strict();
export type MaterialDescriptor = z.infer<typeof MaterialDescriptor>;

export const Lineage = z
  .object({
    lineage_id: z.string().min(1),
    material_id: z.string().min(1),
    derived_from: z.array(z.string().min(1)),
    /** Run that produced this material, or null for externally registered blobs. */
    produced_by: z.string().min(1).nullable(),
    /** Semantic input bindings, e.g. { first_frame: "mat_x", storyboard: "mat_y" }. */
    input_bindings: z.record(z.string(), z.unknown()),
  })
  .strict();
export type Lineage = z.infer<typeof Lineage>;

export const MaterialRole = z.enum([
  "first_frame",
  "storyboard",
  "subject_reference",
  "drivingAudio",
  "reference_image",
  "output",
]);
export type MaterialRole = z.infer<typeof MaterialRole>;

export const MaterialBinding = z
  .object({
    binding_id: z.string().min(1),
    project_id: z.string().min(1),
    material_id: z.string().min(1),
    role: MaterialRole,
    label: z.string().min(1),
    created_at: z.string().min(1),
  })
  .strict();
export type MaterialBinding = z.infer<typeof MaterialBinding>;

/** Input shape for registering bytes (or a precomputed digest). */
export const RegisterMaterialInput = z
  .object({
    type_id: MaterialTypeId,
    mime_type: z.string().min(1),
    /** Raw bytes encoded as base64. */
    bytes_base64: z.string().min(1),
    retention_class: RetentionClass.default("project"),
    project_id: z.string().min(1).nullable().default(null),
    metadata_json: z.record(z.string(), z.unknown()).default({}),
  })
  .strict();
export type RegisterMaterialInput = z.infer<typeof RegisterMaterialInput>;

/** Metadata for a raw binary upload; the body is streamed rather than base64 JSON. */
export const RegisterBinaryMaterialQuery = z
  .object({
    type_id: MaterialTypeId,
    mime_type: z.string().min(1),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    size_bytes: z.coerce.number().int().positive().max(2 * 1024 * 1024 * 1024),
    retention_class: RetentionClass.default("project"),
    project_id: z.string().min(1).nullable().default(null),
    name: z.string().min(1).max(255).optional(),
    source: z.string().min(1).max(80).optional(),
  })
  .strict();
export type RegisterBinaryMaterialQuery = z.infer<typeof RegisterBinaryMaterialQuery>;

export const ResumableUploadStatus = z.object({
  upload_id: z.string().regex(/^upload_[0-9a-f-]{36}$/i),
  offset: z.number().int().nonnegative(),
  size_bytes: z.number().int().positive(),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  project_id: z.string().nullable(),
  type_id: MaterialTypeId,
  mime_type: z.string().min(1),
  retention_class: RetentionClass,
  name: z.string().nullable(),
  source: z.string().nullable(),
  complete: z.boolean(),
  material_id: z.string().nullable(),
}).strict();
export type ResumableUploadStatus = z.infer<typeof ResumableUploadStatus>;

export const MaterialRoleLabel = z
  .object({
    role: MaterialRole,
    label: z.string().min(1),
  })
  .strict();
export type MaterialRoleLabel = z.infer<typeof MaterialRoleLabel>;

export const BindMaterialInput = z
  .object({
    material_id: z.string().min(1),
    role: MaterialRole.default("reference_image"),
    label: z.string().min(1).optional(),
  })
  .strict();
export type BindMaterialInput = z.infer<typeof BindMaterialInput>;

export const ListMaterialsV2Query = z
  .object({
    project_id: z.string().min(1).optional(),
    type_id: MaterialTypeId.optional(),
    scope: z.literal('public').optional(),
    limit: z.preprocess(value => typeof value === 'string' && /^[1-9]\d*$/.test(value) ? Number(value) : value, z.number().int().min(1).max(1000)).optional(),
    before_created_at: z.string().min(1).max(100).optional(),
    before_id: z.string().min(1).max(200).optional(),
  })
  .strict().superRefine((value, context) => {
    if (value.scope && value.project_id) context.addIssue({ code: 'custom', path: ['scope'], message: '公共范围不能同时指定项目' });
    if (Boolean(value.before_created_at) !== Boolean(value.before_id)) context.addIssue({ code: 'custom', path: ['before_id'], message: '分页须同时提供上一页最后一项的created_at和material_id' });
  });
export type ListMaterialsV2Query = z.infer<typeof ListMaterialsV2Query>;
