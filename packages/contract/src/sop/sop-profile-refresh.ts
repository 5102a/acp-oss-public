import { z } from "zod";
import { DramaSopStage } from "./drama-sop.ts";
const Id = z.string().min(1).max(300), Sha = z.string().regex(/^[a-f0-9]{64}$/);
export const SopProfileRefreshRequest = z.object({ project_id: Id, run_id: Id, expected_revision: z.number().int().nonnegative(), profile_id: Id }).strict();
export type SopProfileRefreshRequest = z.infer<typeof SopProfileRefreshRequest>;
export const SopProfileRefreshResult = z.object({ project_id: Id, run_id: Id, stage: DramaSopStage, profile_id: Id,
  profile_sha256: Sha, configuration_sha256: Sha, registered: z.literal(true), operator_id: Id }).strict();
export type SopProfileRefreshResult = z.infer<typeof SopProfileRefreshResult>;
export const SopProfileOperator = z.object({ schema: z.literal("sop-profile-operator-v1"), operators: z.array(z.object({
  operator_id: Id, token_sha256: Sha, allowed_projects: z.array(Id).min(1), expires_at: z.string().datetime().nullable().optional(), revoked: z.boolean().default(false),
}).strict()).min(1).max(100) }).strict();
export type SopProfileOperator = z.infer<typeof SopProfileOperator>;
