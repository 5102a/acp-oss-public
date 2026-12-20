import { createCapabilitiesReadApi } from '@acp/sdk/system/capabilities';
import { createRuntimeFetch, createRuntimeRequests } from '@acp/sdk/http-transport';
import { RUNTIME_API_BASE } from './runtime-api.ts';
import { fetchRuntimePage } from './runtime-page-fetch.ts';

const { requestSchema } = createRuntimeRequests(RUNTIME_API_BASE, createRuntimeFetch(fetchRuntimePage));
export const { getCapabilities, getExecutionBindingEvidence } = createCapabilitiesReadApi(requestSchema);
