import { z } from 'zod';
import { SopExecutionProfile } from '../sop/sop-execution.ts';
import { DramaSopStage } from '../sop/drama-sop.ts';

const text = z.string().min(1), sha = z.string().regex(/^[a-f0-9]{64}$/);
export const ConfigureNativeReviewInput = z.object({ data_root: text, source_data_root: text, project_id: text, authorization_id: text }).strict();
export type ConfigureNativeReviewInput = z.infer<typeof ConfigureNativeReviewInput>;
export const ConfigureNativeReviewResult = z.union([
  z.object({ status: z.literal('configured'), project_id: text, path: text, provider: z.literal('configured-review-provider'), model: text, restart_required: z.literal(true), media_approved: z.literal(false) }).strict(),
  z.object({ status: z.literal('already_configured'), project_id: text, path: text, restart_required: z.literal(true), media_approved: z.literal(false) }).strict(),
]);
export type ConfigureNativeReviewResult = z.infer<typeof ConfigureNativeReviewResult>;
export const RegisterSopExecutionProfileInput = z.object({ data_root: text, project_id: text, run_id: text, expected_revision: z.number().int().nonnegative(), profile: SopExecutionProfile }).strict();
export type RegisterSopExecutionProfileInput = z.infer<typeof RegisterSopExecutionProfileInput>;
export const RegisterSopExecutionProfileResult = z.object({ project_id: text, run_id: text, stage: DramaSopStage, profile_id: text, profile_sha256: sha,
  registered: z.literal(true), operator_id: text, restart_required: z.literal(false) }).strict();
export type RegisterSopExecutionProfileResult = z.infer<typeof RegisterSopExecutionProfileResult>;
export const ConfigureSyncNetInput = z.object({ data_root: text }).strict();
export type ConfigureSyncNetInput = z.infer<typeof ConfigureSyncNetInput>;
export const ConfigureSyncNetResult = z.object({ status: z.enum(['configured', 'already_configured']), path: text, sha256: sha, restart_required: z.literal(false) }).strict();
export type ConfigureSyncNetResult = z.infer<typeof ConfigureSyncNetResult>;
