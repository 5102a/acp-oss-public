import { createAgentBindingsApi } from './bindings.ts';
import * as Agent from '@acp/contract/agent';
import { HttpOkResponse, SkillRouteContext, SkillRouteResult } from '@acp/contract';
import type { z } from 'zod';
import { createSkillsListApi } from './skills-list.ts';

/** Skills and bindings reuse the existing HTTP transport. */
export function createAgentApi(
  requestSchema: <T>(schema: { parse(data: unknown): T }, method: string, path: string, body?: unknown) => Promise<T>,
  inputSchema: <T>(schema: { parse(data: unknown): T }, input: unknown) => T,
) {
  return {
    ...createAgentBindingsApi(requestSchema, inputSchema),
    ...createSkillsListApi(requestSchema),
    getSkillInstructions(skillId: string, input: Agent.SkillInstructionsInput = {}): Promise<Agent.SkillInstructionsResponse> {
      return requestSchema(Agent.SkillInstructionsResponse, "POST", `/skills/${encodeURIComponent(skillId)}/instructions`, inputSchema(Agent.SkillInstructionsInput, input));
    },
    getSkillOperations(skillId: string): Promise<Agent.SkillOperationLinks> {
      return requestSchema(Agent.SkillOperationLinks,'GET',`/skills/${encodeURIComponent(skillId)}/operations`);
    },
    previewSkillRoute(skillId: string, context: z.input<typeof SkillRouteContext>): Promise<SkillRouteResult> {
      return requestSchema(SkillRouteResult, "POST", `/skills/${encodeURIComponent(skillId)}/route`, inputSchema(SkillRouteContext, context));
    },
    getSkill(skillId: string) {
      return requestSchema(Agent.SkillResponse, "GET", `/skills/${encodeURIComponent(skillId)}`);
    },
    createSkill(input: Omit<Agent.CreativeSkill, "updated_at">) {
      return requestSchema(Agent.SkillResponse, "POST", "/skills", inputSchema(Agent.CreativeSkill.omit({ updated_at: true }), input));
    },
    updateSkill(skillId: string, input: Partial<Agent.CreativeSkill>) {
      return requestSchema(Agent.SkillResponse, "PUT", `/skills/${encodeURIComponent(skillId)}`, inputSchema(Agent.CreativeSkill.partial(), input));
    },
    /** Deletes a custom skill or a copy (a built-in refuses with the way to copy it). */
    deleteSkill(skillId: string) {
      return requestSchema(HttpOkResponse, "DELETE", `/skills/${encodeURIComponent(skillId)}`);
    },
    /** Saves a custom copy of a skill (built-ins can only be enabled or disabled; the copy is what the user rewrites). */
    copySkill(skillId: string, input: Agent.SkillCopyInput = {}) {
      return requestSchema(Agent.SkillResponse, "POST", `/skills/${encodeURIComponent(skillId)}/copy`, inputSchema(Agent.SkillCopyInput, input));
    },
    /** Puts a built-in back to the definition the platform ships (keeps its enabled flag). */
    restoreSkillDefault(skillId: string) {
      return requestSchema(Agent.SkillResponse, "POST", `/skills/${encodeURIComponent(skillId)}/restore-default`, {});
    },
    /** Enable or disable any skill, built-in included. */
    setSkillEnabled(skillId: string, enabled: boolean) {
      return requestSchema(Agent.SkillResponse, "PUT", `/skills/${encodeURIComponent(skillId)}`, inputSchema(Agent.CreativeSkill.pick({ enabled: true }), { enabled }));
    },
  };
}

export type AgentApi = ReturnType<typeof createAgentApi>;
