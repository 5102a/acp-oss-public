import { z } from "zod";

export const SubjectKind = z.enum(["person", "animal", "object"]);
export type SubjectKind = z.infer<typeof SubjectKind>;

/**
 * Subject represents a global identity/character/prop definition
 * with decoupled reference materials and visual traits.
 */
export const Subject = z
  .object({
    subject_id: z.string().min(1),
    name: z.string().min(1),
    kind: SubjectKind,
    description: z.string().default(""),
    cover_material_id: z.string().nullable().default(null),
    material_ids: z.array(z.string()).default([]),
    traits: z.array(z.string()).default([]),
    voice_material_id: z.string().nullable().default(null),
    version: z.number().int().positive().default(1),
    created_at: z.string().min(1),
    updated_at: z.string().min(1),
    /** Roles a subject plays (today only `singer`); kept beside the subject, not in its versions. */
    roles: z.array(z.string()).default([]),
    /** Soft delete: a deleted subject is hidden from lists and can be restored (docs/product-spec.md 7.5). */
    deleted_at: z.string().nullable().default(null),
  })
  .strict();
export type Subject = z.infer<typeof Subject>;

export const CreateSubjectInput = z
  .object({
    name: z.string().min(1),
    kind: SubjectKind,
    description: z.string().default(""),
    cover_material_id: z.string().nullable().optional().default(null),
    material_ids: z.array(z.string()).default([]),
    traits: z.array(z.string()).default([]),
    voice_material_id: z.string().nullable().optional().default(null),
  })
  .strict();
export type CreateSubjectInput = z.infer<typeof CreateSubjectInput>;

export const UpdateSubjectInput = z
  .object({
    name: z.string().min(1).optional(),
    kind: SubjectKind.optional(),
    description: z.string().optional(),
    cover_material_id: z.string().nullable().optional(),
    material_ids: z.array(z.string()).optional(),
    traits: z.array(z.string()).optional(),
    voice_material_id: z.string().nullable().optional(),
  })
  .strict();
export type UpdateSubjectInput = z.infer<typeof UpdateSubjectInput>;

export const SubjectListResponse = z
  .object({
    subjects: z.array(Subject),
  })
  .strict();
export type SubjectListResponse = z.infer<typeof SubjectListResponse>;
