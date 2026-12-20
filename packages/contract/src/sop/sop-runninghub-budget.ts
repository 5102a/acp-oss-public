import { z } from 'zod';
export const SopBudgetSetRequest=z.object({expected_ceiling_rh_coins:z.number().finite().positive(),ceiling_rh_coins:z.number().finite().positive(),idempotency_key:z.string().min(1).max(180),amendment_authorization_id:z.string().min(1).max(180),reason:z.string().trim().min(1).max(1000)}).strict();
export type SopBudgetSetRequest=z.infer<typeof SopBudgetSetRequest>;
export const SopRunningHubBudgetSummary = z.object({
 schema: z.literal('sop-runninghub-budget-summary-v1'), project_id: z.string(),
 authorization_id: z.string().nullable(), quote_sha256: z.string().nullable(),
 ceiling_rh_coins: z.number(), spent_rh_coins: z.number(), reserved_rh_coins: z.number(),
 available_rh_coins: z.number(), overrun_rh_coins: z.number(), blocked: z.boolean(),
 issues: z.array(z.object({child_run_id:z.string(),reason:z.string()}).strict()),
 reservations: z.array(z.object({child_run_id:z.string(),task_type:z.enum(['image','voice','video']),reserved_rh_coins:z.number(),actual_rh_coins:z.number().nullable(),provider_task_key:z.string().nullable(),issue:z.string().nullable()}).strict()),
 /** rh-actual-spend-v2 (2026-11-07): no up-front reserve, the ceiling counts actual RH coins; conservative-rh-reserve-v1 rows (200/150/750 reserves) are history. */
 policy_id:z.enum(['rh-actual-spend-v2','conservative-rh-reserve-v1']),
 /** How spend is counted (RH coins on the receipt; a points-paid cn task at its rate x run seconds). */
 cost_basis:z.string().default(''), upstream_hard_limit:z.literal(false),
 amendments:z.array(z.object({idempotency_key:z.string(),amendment_authorization_id:z.string(),expected_ceiling_rh_coins:z.number(),ceiling_rh_coins:z.number(),status:z.enum(['prepared','applied']),reason:z.string(),operator_id:z.string(),created_at:z.string(),applied_at:z.string().nullable()}).strict()).default([]),
}).strict();
export type SopRunningHubBudgetSummary = z.infer<typeof SopRunningHubBudgetSummary>;

export const SopRhBudgetPolicyEntry=z.object({project_id:z.string().min(1),original_authorization_id:z.string().min(1),original_quote_sha256:z.string().regex(/^[a-f0-9]{64}$/),base_ceiling_micros:z.number().int().positive().safe(),ceiling_micros:z.number().int().positive().safe(),idempotency_key:z.string().min(1),request_sha256:z.string().regex(/^[a-f0-9]{64}$/),amendment_authorization_id:z.string().min(1)}).strict();
export type SopRhBudgetPolicyEntry=z.infer<typeof SopRhBudgetPolicyEntry>;
export const SopRhBudgetPolicy=z.object({schema:z.literal('acp-sop-rh-budget-policy-v1'),projects:z.array(SopRhBudgetPolicyEntry)}).strict();
