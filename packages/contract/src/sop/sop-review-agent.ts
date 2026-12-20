import { z } from 'zod';
/** Authorized review routes may cover every project with the literal "all"
 * (user decision 2026-10-17); "all" only opens native_av dual review, see
 * reviewAgentAllowsProject. Pending routes keep an explicit project list. */
const ReviewProjectScope=z.union([z.literal('all'),z.array(z.string().min(1)).min(1)]);
const SopDefaultReviewAgentOperator=z.object({
 schema:z.literal('acp-sop-review-agent-v1'),status:z.literal('authorized'),backend:z.literal('omp_native_cli'),
 cli_path:z.string().min(1),cli_sha256:z.string().regex(/^[a-f0-9]{64}$/),agent_dir:z.string().min(1),
 provider:z.literal('configured-review-provider'),model:z.literal('reviewer-primary'),reasoning_effort:z.literal('high'),
 route:z.object({kind:z.literal('explicit_env_route'),api:z.literal('openai-completions'),baseUrl:z.string().url()}).strict(),
 allowed_projects:ReviewProjectScope,authorization_id:z.string().min(1),expires_at:z.string().datetime().nullable().optional(),
 extra_llm_api_allowed:z.literal(false),runninghub_llm_allowed:z.literal(false),
}).strict();
export const SopAuthorizedReviewAgentOperator=SopDefaultReviewAgentOperator;
export type SopAuthorizedReviewAgentOperator=z.infer<typeof SopAuthorizedReviewAgentOperator>;
export const SopPendingReviewAgentOperator=z.object({
 schema:z.literal('acp-sop-review-agent-v1'),status:z.literal('pending'),backend:z.literal('omp_native_cli'),
 cli_path:z.string().min(1),cli_sha256:z.string().regex(/^[a-f0-9]{64}$/),agent_dir:z.string().min(1),
 requested_route:z.literal('configured-review-provider/reviewer-primary:high'),
 provider:z.null(),model:z.null(),credential_id:z.null(),billing_scope:z.literal('unverified'),
 allowed_projects:z.array(z.string().min(1)).min(1),authorization_id:z.null(),expires_at:z.string().datetime().nullable().optional(),
 superseded_authorization_id:z.string().min(1),pending_reason:z.string().min(1),
 extra_llm_api_allowed:z.literal(false),runninghub_llm_allowed:z.literal(false),
}).strict();
export const SopReviewAgentOperator=z.union([SopAuthorizedReviewAgentOperator,SopPendingReviewAgentOperator]);
export type SopReviewAgentOperator=z.infer<typeof SopReviewAgentOperator>;
/** An explicit project list allows every review use for its projects. The
 * literal "all" only allows native_av dual review; every other use (normal
 * judge routing, SOP producer admission, SOP proof providers) treats "all" as
 * not listed and keeps its existing reject/fallback behavior. */
export function reviewAgentAllowsProject(config:{allowed_projects:'all'|readonly string[]}|null|undefined,projectId:string,mode?:'native_av'):boolean{
 if(!config)return false;
 return config.allowed_projects==='all'?mode==='native_av':config.allowed_projects.includes(projectId);
}
