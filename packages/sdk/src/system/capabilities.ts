import { CapabilityCatalogResponse } from '@acp/contract/workflows/capability-routing';
import { ExecutionBindingEvidenceList } from '@acp/contract/workflows';
import type { createRuntimeRequests } from '../http-transport.ts';

export function createCapabilitiesReadApi(requestSchema: ReturnType<typeof createRuntimeRequests>['requestSchema']) {
  return {
    getCapabilities(): Promise<CapabilityCatalogResponse> {
      return requestSchema(CapabilityCatalogResponse, 'GET', '/capabilities');
    },
    getExecutionBindingEvidence(): Promise<ExecutionBindingEvidenceList> {
      return requestSchema(ExecutionBindingEvidenceList, 'GET', '/capabilities/bindings');
    },
  };
}
