import { SkillsResponse } from '@acp/contract/agent';
import type { createRuntimeRequests } from '../http-transport.ts';

export function createSkillsListApi(requestSchema: ReturnType<typeof createRuntimeRequests>['requestSchema']) {
  return {
    getSkills(): Promise<SkillsResponse> {
      return requestSchema(SkillsResponse, 'GET', '/skills');
    },
  };
}
