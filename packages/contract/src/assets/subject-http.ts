import { z } from "zod";
import { SubjectKind } from "./subjects.ts";
export const SubjectListQuery = z.object({ kind: SubjectKind.optional() }).strict();
export const SubjectVersionsResponse = z.object({ versions: z.array(z.object({
  version: z.number().int().positive(), created_at: z.string().min(1),
}).strict()) }).strict();
export const SubjectDeleteResponse = z.object({ ok: z.literal(true), deleted: z.string().min(1) }).strict();
export const SubjectRestoreResponse = z.object({ ok: z.literal(true), restored: z.string().min(1) }).strict();
