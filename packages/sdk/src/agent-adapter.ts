import type {
  AgentMessage,
  AgentMentionRef,
  AgentRole,
  AgentSession,
  AgentStepResponse,
  SubAgentDispatchTask,
} from "@acp/contract";

export interface AgentStepContext {
  sessionId: string;
  projectId: string;
  input: {
    text: string;
    role?: "user" | "system";
    refs?: AgentMentionRef[];
    context?: Record<string, unknown>;
    read_only?: boolean;
    /** Private in-process admission; never accepted from JSON or persisted. */
    trusted_native_checkpoint?:object;
    /** Ephemeral selected media; never persisted in session JSON. */
    attachments?: Array<{ material_id: string; mime: string; bytes_base64: string; sha256: string; source_sha256?: string; representation?: string; time_seconds?: number }>;
  };
  currentGraphRevision?: number;
}

/**
 * Pluggable Agent Adapter Interface.
 *
 * Defines the contract for external Agent frameworks (e.g. OMP multi-instance,
 * LangGraph, custom assistants) to orchestrate ACP projects through natural language.
 */
export interface AgentAdapter {
  readonly id: string;
  readonly supportedRoles: readonly AgentRole[];
  canObserveCheckpointNative?(stage:'A1'|'E1'):boolean;

  /** Initialize a conversation session bound to a project. */
  createSession(projectId: string, title?: string): Promise<AgentSession>;

  /** Execute one turn of conversation/planning with the lead or active Agent. */
  step(ctx: AgentStepContext): Promise<AgentStepResponse>;

  /** Optional delegation hook to spawn specialized sub-agents. */
  dispatchSubAgent?(sessionId: string, task: SubAgentDispatchTask): Promise<SubAgentDispatchTask>;
}
