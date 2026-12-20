import { z } from "zod";

export const H3_MOTION_SOP_STAGES = ["S0","S1","S2","S3","S4","S5","S6"] as const;
export const H3MotionSopStage = z.enum(H3_MOTION_SOP_STAGES);
export type H3MotionSopStage = z.infer<typeof H3MotionSopStage>;
const Id = z.string().min(1).max(300);
const Sha = z.string().regex(/^[a-f0-9]{64}$/);
export const H3MotionSopEvidence = z.object({material_id:Id,revision:z.number().int().positive(),sha256:Sha}).strict();
export type H3MotionSopEvidence = z.infer<typeof H3MotionSopEvidence>;
export const H3MotionSopRecord = z.object({stage:H3MotionSopStage,status:z.enum(["pending","running","blocked","review_pending","passed","invalidated","canceled"]),attempt:z.number().int().nonnegative(),input_config_sha256:Sha,outputs:z.record(z.string(), z.unknown()),evidence:z.array(z.string()),reason:z.string(),review_artifacts:z.array(H3MotionSopEvidence)}).strict();
export const H3MotionSopRun = z.object({schema:z.literal("h3-rgb-motion-sop-run-v1"),run_id:Id,project_id:Id,job_root:z.string().min(1),inputs:z.record(z.string(), z.unknown()),config:z.record(z.string(), z.unknown()),input_config_sha256:Sha,revision:z.number().int().nonnegative(),current_stage:H3MotionSopStage,status:z.enum(["ready","running","blocked","review_pending","completed","canceled"]),stages:z.array(H3MotionSopRecord).length(7),created_at:z.string().datetime(),updated_at:z.string().datetime()}).strict();
export type H3MotionSopRun = z.infer<typeof H3MotionSopRun>;
export const H3MotionSopCreate = z.object({project_id:Id,job_root:z.string().min(1),inputs:z.record(z.string(), z.unknown()),config:z.record(z.string(), z.unknown()),idempotency_key:Id}).strict();
export const H3MotionSopAction = z.object({expected_revision:z.number().int().nonnegative(),idempotency_key:Id}).strict();
export const H3MotionSopReview = H3MotionSopAction.extend({evidence_artifact:H3MotionSopEvidence}).strict();
export const H3MotionSopRevise = H3MotionSopAction.extend({inputs:z.record(z.string(), z.unknown()),config:z.record(z.string(), z.unknown()),reason:z.string().min(1)}).strict();
export const H3MotionSopEvent = z.object({event_id:Id,run_id:Id,project_id:Id,revision:z.number().int().nonnegative(),stage:H3MotionSopStage,kind:Id,payload:z.record(z.string(), z.unknown()),created_at:z.string().datetime()}).strict();
export type H3MotionSopEvent = z.infer<typeof H3MotionSopEvent>;
