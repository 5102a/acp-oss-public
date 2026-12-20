import { createRuntimeFetch, createRuntimeRequests, parseRuntimeInput } from '@acp/sdk/http-transport';
import { createVideoWorkspaceApi } from '@acp/sdk/video/workspace';
import { RUNTIME_API_BASE } from '../../runtime-api.ts';
import { fetchRuntimePage } from '../../runtime-page-fetch.ts';

const { requestSchema } = createRuntimeRequests(RUNTIME_API_BASE, createRuntimeFetch(fetchRuntimePage));
export const videoApi = createVideoWorkspaceApi(requestSchema, parseRuntimeInput);
