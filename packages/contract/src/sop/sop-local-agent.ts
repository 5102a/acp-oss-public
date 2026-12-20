import {z} from 'zod';
export const SopLocalAgentOperator=z.object({schema:z.literal('acp-sop-local-agent-v1'),backend:z.literal('codex_subscription'),
 cli_path:z.string().min(1),cli_sha256:z.string().regex(/^[a-f0-9]{64}$/),node_path:z.string().min(1),codex_home:z.string().min(1),
 model:z.string().min(1),reasoning_effort:z.enum(['low','medium','high']),
 allowed_projects:z.array(z.string().min(1)).min(1),authorization_id:z.string().min(1),expires_at:z.string().datetime().nullable().optional(),
 extra_llm_api_allowed:z.literal(false),runninghub_llm_allowed:z.literal(false),
}).strict();
export type SopLocalAgentOperator=z.infer<typeof SopLocalAgentOperator>;
