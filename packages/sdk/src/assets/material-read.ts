import { ListMaterialsV2Query, MaterialDescriptor } from '@acp/contract/assets/material-v2';
import type { createRuntimeRequests, parseRuntimeInput } from '../http-transport.ts';

export function listMaterialsV2(requestSchema: ReturnType<typeof createRuntimeRequests>['requestSchema'], inputSchema: typeof parseRuntimeInput, projectId?: string, typeId?: string, options: Omit<ListMaterialsV2Query, 'project_id' | 'type_id'> = {}): Promise<MaterialDescriptor[]> {
  const params = new URLSearchParams();
  const query = inputSchema(ListMaterialsV2Query, { ...options, project_id: projectId, type_id: typeId });
  for (const [key, value] of Object.entries(query)) if (value !== undefined) params.set(key, String(value));
  const q = params.toString();
  return requestSchema(MaterialDescriptor.array(), 'GET', `/materials-v2${q ? `?${q}` : ''}`);
}

export function createMaterialReadApi(requestSchema: ReturnType<typeof createRuntimeRequests>['requestSchema'], inputSchema: typeof parseRuntimeInput) {
  return { listMaterialsV2: (projectId?: string, typeId?: string, options: Omit<ListMaterialsV2Query, 'project_id' | 'type_id'> = {}) => listMaterialsV2(requestSchema, inputSchema, projectId, typeId, options) };
}
