import { createRuntimeFetch, createRuntimeRequests, parseRuntimeInput } from '@acp/sdk/http-transport';
import { createWorkbenchReadApi } from '@acp/sdk/tasks/workbench';
import { createRunningHubReadApi } from '@acp/sdk/system/runninghub';
import { RUNTIME_API_BASE } from './runtime-api.ts';
import { fetchRuntimePage } from './runtime-page-fetch.ts';

const { requestSchema } = createRuntimeRequests(RUNTIME_API_BASE, createRuntimeFetch(fetchRuntimePage));

export const workbenchApi = createWorkbenchReadApi(requestSchema, parseRuntimeInput);
export const runningHubApi = createRunningHubReadApi(requestSchema);
