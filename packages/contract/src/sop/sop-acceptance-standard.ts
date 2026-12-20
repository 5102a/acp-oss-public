import { z } from 'zod';
const Id=z.string().min(1).max(180),Sha=z.string().regex(/^[a-f0-9]{64}$/);
export const SopAcceptanceStandardSetRequest=z.object({expected_revision:z.number().int().nonnegative(),idempotency_key:Id,authorization_id:Id,standard:z.literal('coherent_episode_major_defects_only_v1')}).strict();
export type SopAcceptanceStandardSetRequest=z.infer<typeof SopAcceptanceStandardSetRequest>;
export const SopAcceptanceStandard=z.object({schema:z.literal('sop-acceptance-standard-v1'),standard_sha256:Sha,project_id:Id,run_id:Id,standard:z.literal('coherent_episode_major_defects_only_v1'),stages:z.tuple([z.literal('V1'),z.literal('C1'),z.literal('E1')]),source_revision:z.number().int().nonnegative(),operator_id:Id,operator_authorization_id:Id,user_authorization_id:Id,created_at:z.string().datetime()}).strict();
export type SopAcceptanceStandard=z.infer<typeof SopAcceptanceStandard>;
export const SopAcceptanceStandardQuery=z.object({standard_sha256:Sha.optional()}).strict();
