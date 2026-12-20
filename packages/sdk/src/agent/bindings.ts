import * as Agent from '@acp/contract/agent/bindings';
import type { createRuntimeRequests } from '../http-transport.ts';

export function createAgentBindingsApi(
  requestSchema: ReturnType<typeof createRuntimeRequests>['requestSchema'],
  inputSchema: <T>(schema: { parse(data: unknown): T }, input: unknown) => T,
) {
  return {
    getAgentBindings(): Promise<Agent.AgentBindingsResponse> {
      return requestSchema(Agent.AgentBindingsResponse, 'GET', '/agents/bindings');
    },
    updateAgentBindings(bindings: Agent.AgentBinding[]): Promise<Agent.AgentBindingsResponse> {
      return requestSchema(Agent.AgentBindingsResponse, 'PUT', '/agents/bindings', inputSchema(Agent.UpdateAgentBindingsInput, { bindings }));
    },
  };
}
