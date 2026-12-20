import { WorkbenchCapabilities } from '@acp/contract/video/workbench-capabilities';
import type { createRuntimeRequests } from '../http-transport.ts';

export function createWorkbenchCapabilitiesApi(requestSchema: ReturnType<typeof createRuntimeRequests>['requestSchema']) {
  return { capabilities: () => requestSchema(WorkbenchCapabilities, 'GET', '/workbench/capabilities') };
}
