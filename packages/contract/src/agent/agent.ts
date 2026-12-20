import { AgentBinding } from './bindings.ts';
import { z } from "zod";
import { GraphPatch } from "../schemas/graph.ts";

/**
 * v0.3 Increment B — constrained single-Agent orchestrator contracts.
 *
 * ONE Agent, four phases: Plan -> Execute -> Review -> Recover -> Done.
 * The Agent may ONLY change the project graph through a typed GraphPatch
 * (never free SQL, shell, node numbers, or model paths). Every decision is
 * persisted as a structured AgentDecisionRecord so the run is auditable.
 */

// ---------------------------------------------------------------------------
// Multi-agent roles & Phase / status vocabulary
// ---------------------------------------------------------------------------
export const AgentRole = z.enum([
  "director",
  "storyboarder",
  "stylist",
  "dispatcher",
  "reviewer",
  "custom",
]);
export type AgentRole = z.infer<typeof AgentRole>;

export const AgentPhase = z.enum(["plan", "execute", "review", "recover", "done", "blocked"]);
export type AgentPhase = z.infer<typeof AgentPhase>;

export const AgentStatus = z.enum(["running", "succeeded", "failed", "paused_human"]);
export type AgentStatus = z.infer<typeof AgentStatus>;
/** Why the orchestrator paused and asks for a human. Stable, machine-readable. */
export const PauseReason = z.enum([
  "none",
  "unrecoverable_error",
  "budget_exceeded",
  "missing_required_material",
  "locked_baseline_change_needed",
  "human_review_gate",
  "PAUSE_BUDGET_EXCEEDED",
  "PAUSE_MISSING_MATERIAL",
  "PAUSE_BASELINE_LOCKED",
]);
export type PauseReason = z.infer<typeof PauseReason>;

// ---------------------------------------------------------------------------
// Plan / Review / Recovery decision records
// ---------------------------------------------------------------------------

/** A typed GraphPatch the Agent proposes during Plan (not yet applied). */
export const AgentPlan = z
  .object({
    goal: z.string().min(1),
    proposed_patch: GraphPatch,
    rationale: z.string().min(1),
    expected_node_ids: z.array(z.string()).default([]),
    budget_estimate: z
      .object({ max_cost: z.number().nonnegative().default(10), max_egress_mb: z.number().nonnegative().default(2048) })
      .default({ max_cost: 10, max_egress_mb: 2048 }),
  })
  .strict();
export type AgentPlan = z.infer<typeof AgentPlan>;

export const ReviewDecision = z
  .object({
    node_id: z.string().min(1),
    decision: z.enum(["accept", "retry_node", "block"]),
    reason: z.string().min(1),
    note: z.string().optional(),
  })
  .strict();
export type ReviewDecision = z.infer<typeof ReviewDecision>;

/**
 * A controlled recovery action: exactly ONE GraphPatch + the node set it
 * invalidates (to be locally recomputed) and the set that may be reused.
 */
export const RecoveryPatch = z
  .object({
    node_id: z.string().min(1),
    error_code: z.string().min(1),
    proposed_patch: GraphPatch,
    affected_node_ids: z.array(z.string()).default([]),
    local_recompute_ids: z.array(z.string()).default([]),
  })
  .strict();
export type RecoveryPatch = z.infer<typeof RecoveryPatch>;

/**
 * Immutable, auditable record of one Agent decision. Captures input facts,
 * the chosen strategy, the GraphPatch (if any), budget impact, affected nodes,
 * and the outcome — never raw provider credentials or model paths.
 */
export const AgentDecisionRecord = z
  .object({
    decision_id: z.string().min(1),
    agent_run_id: z.string().min(1),
    project_id: z.string().min(1),
    agent_role: AgentRole.optional(),
    instance_id: z.string().optional(),
    phase: AgentPhase,
    input_facts: z.record(z.string(), z.unknown()).default({}),
    chosen_strategy: z.string().min(1),
    patch: GraphPatch.nullable().default(null),
    budget_impact: z
      .object({ cost_delta: z.number().default(0), egress_mb_delta: z.number().default(0) })
      .default({ cost_delta: 0, egress_mb_delta: 0 }),
    affected_node_ids: z.array(z.string()).default([]),
    result: z.record(z.string(), z.unknown()).default({}),
    created_at: z.string().min(1),
  })
  .strict();
export type AgentDecisionRecord = z.infer<typeof AgentDecisionRecord>;

// ---------------------------------------------------------------------------
// Agent run view
// ---------------------------------------------------------------------------
export const AgentRunView = z
  .object({
    agent_run_id: z.string().min(1),
    project_id: z.string().min(1),
    goal: z.string().min(1),
    phase: AgentPhase,
    status: AgentStatus,
    budget_used_cost: z.number().nonnegative().default(0),
    budget_limit_cost: z.number().nonnegative().default(10),
    paused_reason: PauseReason.default("none"),
    pause_detail: z.string().nullable().default(null),
    current_snapshot_id: z.string().nullable().default(null),
    created_at: z.string().min(1),
    updated_at: z.string().min(1),
  })
  .strict();
export type AgentRunView = z.infer<typeof AgentRunView>;

/** Request body to (re)start an Agent run for a project. */
export const StartAgentRunInput = z
  .object({
    project_id: z.string().min(1),
    goal: z.string().min(1),
    /** One-time auto-mode confirmation; afterwards stage gates auto-advance. */
    auto_mode_confirm: z.boolean().default(false),
    /** Optional seed failure node id to force a recoverable failure (tests only). */
    force_fail_node_id: z.string().nullable().optional(),
    idempotency_key: z.string().min(1),
  })
  .strict();
export type StartAgentRunInput = z.infer<typeof StartAgentRunInput>;

// ---------------------------------------------------------------------------
// Multi-agent conversation session & dispatch contracts
// ---------------------------------------------------------------------------

export const AgentMentionRef = z.discriminatedUnion("ref_type", [
  z
    .object({
      ref_type: z.literal("node"),
      surface: z.enum(["graph", "workflow"]),
      workflow_id: z.string().nullable(),
      node_id: z.string(),
      label: z.string(),
      kind: z.string(),
    })
    .strict(),
  z
    .object({
      ref_type: z.literal("material"),
      material_id: z.string(),
      label: z.string(),
      kind: z.string(),
    })
    .strict(),
  z
    .object({
      ref_type: z.literal("agent"),
      role: z.string(),
      label: z.string(),
      blurb: z.string(),
    })
    .strict(),
  z
    .object({
      ref_type: z.literal("subject"),
      subject_id: z.string(),
      label: z.string(),
      kind: z.string(),
    })
    .strict(),
]);
export type AgentMentionRef = z.infer<typeof AgentMentionRef>;

export const AgentMessage = z
  .object({
    message_id: z.string().min(1),
    role: z.enum(["user", "assistant", "system"]),
    agent_role: AgentRole.optional(),
    instance_id: z.string().optional(),
    content: z.string(),
    refs: z.array(AgentMentionRef).default([]),
    metadata: z.record(z.string(), z.unknown()).default({}),
    created_at: z.string().min(1),
  })
  .strict();
export type AgentMessage = z.infer<typeof AgentMessage>;

export const AgentStepInput = z
  .object({
    text: z.string().optional(),
    content: z.string().optional(),
    role: z.enum(["user", "system"]).default("user"),
    refs: z.array(AgentMentionRef).default([]),
    context: z.record(z.string(), z.unknown()).default({}),
    read_only: z.boolean().optional(),
  })
  .strict();
export type AgentStepInput = z.infer<typeof AgentStepInput>;

export const AgentSession = z
  .object({
    session_id: z.string().min(1),
    project_id: z.string().min(1),
    title: z.string().default("Agent Session"),
    active_role: AgentRole.default("director"),
    execution_mode: z.enum(["deterministic_preview", "delegated", "real_model"]).default("deterministic_preview"),
    messages: z.array(AgentMessage).default([]),
    current_graph_revision: z.number().int().nonnegative().optional(),
    created_at: z.string().min(1),
    updated_at: z.string().min(1),
  })
  .strict();
export type AgentSession = z.infer<typeof AgentSession>;

export const SubAgentDispatchTask = z
  .object({
    task_id: z.string().min(1),
    target_role: AgentRole,
    omp_agent: z.string().optional(),
    instruction: z.string().min(1),
    context: z.record(z.string(), z.unknown()).default({}),
    status: z.enum(["pending", "in_progress", "completed", "failed"]).default("pending"),
    output: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();
export type SubAgentDispatchTask = z.infer<typeof SubAgentDispatchTask>;

export const AgentStepResponse = z
  .object({
    session_id: z.string().min(1),
    reply_text: z.string(),
    proposed_patches: z.array(GraphPatch).default([]),
    dispatched_tasks: z.array(SubAgentDispatchTask).default([]),
    decisions: z.array(AgentDecisionRecord).default([]),
    updated_graph_revision: z.number().int().nonnegative().optional(),
    status: AgentStatus.default("running"),
  })
  .strict();
export type AgentStepResponse = z.infer<typeof AgentStepResponse>;

// ---------------------------------------------------------------------------
// Agent-to-OMP Binding contracts
// ---------------------------------------------------------------------------

export { AgentBinding, UpdateAgentBindingsInput, AgentBindingsResponse } from './bindings.ts';

export const DEFAULT_AGENT_BINDINGS: AgentBinding[] = [
  {
    role: "director",
    omp_agent: "acp-director",
    label: "总导演",
    blurb: "意图理解、全局统筹、审核进度、向用户汇报与拆分子智能体任务",
    tools: ["acp_session_step", "acp_dispatch_subagent", "acp_graph_get", "acp_graph_patch"],
  },
  {
    role: "storyboarder",
    omp_agent: "acp-storyboarder",
    label: "分镜编剧",
    blurb: "镜头切分、运镜与动作描述、台词对齐、构造 GraphPatch 节点",
    tools: ["acp_graph_patch", "acp_recipe_validate", "acp_describe_pipeline"],
  },
  {
    role: "stylist",
    omp_agent: "acp-stylist",
    label: "资产造型总监",
    blurb: "角色设定、无面服装人台/发模去污染、参考图提取与材质一致性",
    tools: ["acp_material_register", "acp_material_inspect", "acp_graph_patch"],
  },
  {
    role: "dispatcher",
    omp_agent: "acp-dispatcher",
    label: "算力调度工程师",
    blurb: "感知本地 GPU 显存和云端 RunningHub 积分，选择 preferred_backend (comfyui / runninghub)",
    tools: ["acp_backend_inspect", "acp_account_balance", "acp_graph_patch"],
  },
  {
    role: "reviewer",
    omp_agent: "acp-reviewer",
    label: "媒体质检师",
    blurb: "质检规格、音画对齐与不可变成片确认",
    tools: ["acp_media_inspect", "acp_node_review", "acp_gate_approve"],
  },
];
