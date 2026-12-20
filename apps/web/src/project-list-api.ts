import { createRuntimeFetch, createRuntimeRequests } from '@acp/sdk/http-transport';
import { listProjects as readProjects } from '@acp/sdk/projects';
import { RUNTIME_API_BASE } from './runtime-api.ts';
import { fetchRuntimePage } from './runtime-page-fetch.ts';

const { requestSchema } = createRuntimeRequests(RUNTIME_API_BASE, createRuntimeFetch(fetchRuntimePage));
export const listProjects = () => readProjects(requestSchema);
