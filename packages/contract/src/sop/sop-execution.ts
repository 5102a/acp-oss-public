import { z } from "zod";
import { DramaSopStage, DramaSopOutput } from "./drama-sop.ts";
import { SopCloudPlan } from "./sop-producer.ts";

const Id = z.string().min(1).max(180);
const Sha = z.string().regex(/^[a-f0-9]{64}$/);
export const SopP1RecoverRequest=z.object({expected_revision:z.number().int().nonnegative(),idempotency_key:Id,graph_job_id:Id,session_id:Id,request_sha256:Sha,stdout_sha256:Sha}).strict();
export type SopP1RecoverRequest=z.infer<typeof SopP1RecoverRequest>;
export const SopPreProviderRecoverRequest=z.object({expected_revision:z.number().int().nonnegative(),idempotency_key:Id,graph_job_id:Id,child_run_id:Id,request_sha256:Sha}).strict();
export type SopPreProviderRecoverRequest=z.infer<typeof SopPreProviderRecoverRequest>;
/** Query/download only the exact already-submitted original provider task. */
export const SopProviderRecoverRequest=z.object({expected_revision:z.number().int().nonnegative(),idempotency_key:Id,graph_job_id:Id,child_run_id:Id,request_sha256:Sha,provider_request_sha256:Sha,external_task_id:Id}).strict();
export type SopProviderRecoverRequest=z.infer<typeof SopProviderRecoverRequest>;
export const SopExecutionProfile = z.object({
  schema: z.literal("drama-sop-execution-profile-v1"), profile_id: Id, project_id: Id, stage: DramaSopStage,
  baseline_sha256: Sha, graph_revision: z.number().int().nonnegative(), graph_sha256: Sha,
  cloud_plan: SopCloudPlan.optional(),
  nodes: z.array(z.object({ node_id: Id, snapshot_sha256: Sha }).strict()).min(1).max(32),
  outputs: z.array(z.object({ slot: Id, node_id: Id, port: Id }).strict()).min(1),
}).strict().superRefine((profile, ctx) => {
  if (profile.cloud_plan && !["A1", "S1", "V1"].includes(profile.stage)) ctx.addIssue({ code: "custom", message: "cloud_plan仅可绑定A1/S1/V1执行profile" });
  if(profile.cloud_plan?.retained_storyboards&&profile.stage!=='S1'||profile.cloud_plan?.tasks.some(t=>t.storyboard_contract)&&profile.stage!=='S1')ctx.addIssue({code:'custom',message:'retained_storyboards和storyboard_contract仅用于S1'});
  if(profile.cloud_plan?.retained_videos&&profile.stage!=='V1')ctx.addIssue({code:'custom',message:'retained_videos仅用于V1'});
  if (profile.cloud_plan && profile.nodes.length !== 1) ctx.addIssue({ code: "custom", message: "一个cloud_plan只能由一个受管stage producer执行，避免重复提交整阶段子任务" });
  if (new Set(profile.nodes.map(n => n.node_id)).size !== profile.nodes.length || new Set(profile.outputs.map(o => o.slot)).size !== profile.outputs.length || profile.outputs.some(o => !profile.nodes.some(n => n.node_id === o.node_id))) {
    ctx.addIssue({ code: "custom", message: "Profile nodes/slots must be unique and every output must name a frozen node" });
  }
});
export type SopExecutionProfile = z.infer<typeof SopExecutionProfile>;
export const SopExecutionOperator = z.object({ schema: z.literal("acp-sop-execution-operators-v1"), profiles: z.array(SopExecutionProfile).max(1000) }).strict();
export type SopExecutionOperator = z.infer<typeof SopExecutionOperator>;
export const SopExecuteRequest = z.object({ profile_id: Id, expected_revision: z.number().int().nonnegative(), idempotency_key: Id }).strict();
export type SopExecuteRequest = z.infer<typeof SopExecuteRequest>;
export const SopStageExecution = z.object({
  schema: z.literal("drama-sop-stage-execution-v1"), execution_id: Id, project_id: Id, sop_run_id: Id,
  stage: DramaSopStage, attempt: z.number().int().positive(), expected_revision: z.number().int().nonnegative(), profile: SopExecutionProfile,
  profile_sha256: Sha, command_key: Id, request_sha256: Sha, authorization_sha256: Sha, parent_seals: z.array(Sha),
  jobs: z.array(z.object({ node_id: Id, idempotency_key: z.string().min(1).max(200), snapshot: z.record(z.string(), z.unknown()), job_id: Id.nullable(), submission_intent: z.boolean() }).strict()).min(1),
  status: z.enum(["prepared", "submitted", "submission_unknown", "awaiting_validation", "validated", "failed", "blocked"]),
  outputs: z.array(DramaSopOutput), validation_revision: z.number().int().nonnegative().nullable(), error: z.string().nullable(),
  validation_state: z.object({ status: z.enum(["passed", "failed", "cannot_judge"]).nullable(), sop_status: z.enum(["ready", "awaiting_outputs", "blocked", "awaiting_human", "completed", "canceled"]), stage_status: z.enum(["pending", "awaiting_outputs", "blocked", "awaiting_human", "accepted", "invalidated", "canceled"]) }).strict().nullable().default(null),
  created_at: z.string().datetime(), updated_at: z.string().datetime(),
  cancellation_receipts: z.array(z.object({ node_id: Id, job_id: Id.nullable(),
    status: z.enum(["queued_canceled", "canceled", "already_terminal", "unknown", "not_submitted"]), graph_job_status: z.string().nullable(),
    backend_confirmation: z.enum(["no_provider_submitted", "existing_graph_cancel_path", "not_observed"]), error: z.string().nullable(), at: z.string().datetime(),
  }).strict()).optional(),
  provider_recovery:z.object({child_run_id:Id,external_task_id:Id,status:z.enum(['recovered','awaiting_provider']),command_key:Id}).strict().optional(),
}).strict();
export type SopStageExecution = z.infer<typeof SopStageExecution>;
