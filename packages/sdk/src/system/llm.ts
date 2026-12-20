import * as Contract from '@acp/contract/system/llm';
import type { createRuntimeRequests } from '../http-transport.ts';

export function createLlmSettingsApi(requestSchema: ReturnType<typeof createRuntimeRequests>['requestSchema']) {
  return {
    getLlmSettings(): Promise<Contract.LlmSettings> {
      return requestSchema(Contract.LlmSettings, 'GET', '/runtime/llm');
    },
    saveLlmSettings(input: Contract.SaveLlmSettings): Promise<Contract.LlmSettings> {
      return requestSchema(Contract.LlmSettings, 'PUT', '/runtime/llm', Contract.SaveLlmSettings.parse(input));
    },
    testLlm(): Promise<Contract.LlmTestResult> {
      return requestSchema(Contract.LlmTestResult, 'POST', '/runtime/llm/test', {});
    },
  };
}
