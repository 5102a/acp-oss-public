import { z } from "zod";
import { AgentPhase, AgentStatus } from "../agent/agent.ts";
import { RecipeNodeStatus, RecipeStage, RecipeRunRecord } from "../sop/production.ts";
const id = z.string().min(1);
export const PlatformStreamEvent = z.discriminatedUnion("type", [
  z.object({ type: z.literal('workbench.changed'), domain: z.enum(['music', 'image', 'video']), project_id: id.optional(), song_id: id.optional(), operation: id }).strict(),
  z.object({ type: z.literal('graph.job.updated'), project_id: id, task_id: id, status: z.enum(['queued', 'running', 'reconciling', 'succeeded', 'failed', 'canceled']) }).strict(),
  z.object({ type: z.literal("agent.run.updated"), project_id: id, agent_run_id: id, phase: AgentPhase, status: AgentStatus }).strict(),
  z.object({ type: z.literal("agent.session.created"), project_id: id, session_id: id }).strict(),
  z.object({ type: z.literal("agent.session.stepped"), project_id: id.optional(), session_id: id, updated_graph_revision: z.number().int().nonnegative().optional() }).strict(),
  z.object({ type: z.literal("production.node.updated"), project_id: id, task_id: id, node_id: id,
    stage: RecipeStage, status: RecipeNodeStatus, attempt: z.number().int().nonnegative(), error: z.string().nullable() }).strict(),
  ...["production.resumed", "production.completed", "production.failed", "production.node.canceled"].map((type) =>
    z.object({ type: z.literal(type), project_id: id, task_id: id, status: RecipeRunRecord.shape.status }).strict()),
  // Existing task.updated emitters carry application-specific fields. Preserve
  // that explicit extension event while validating its routing envelope.
  z.object({ type: z.literal("task.updated"), project_id: id.optional(), task_id: id.optional() }).passthrough(),
]);
