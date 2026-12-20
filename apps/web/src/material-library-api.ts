import { createRuntimeFetch, createRuntimeRequests, parseRuntimeInput } from '@acp/sdk/http-transport';
import { createMaterialLibraryApi, getMaterialMediaInfo } from '@acp/sdk/assets/material-library';
import { RUNTIME_API_BASE } from './runtime-api.ts';
import { fetchRuntimePage } from './runtime-page-fetch.ts';

const { requestSchema } = createRuntimeRequests(RUNTIME_API_BASE, createRuntimeFetch(fetchRuntimePage));

export const materialLibraryApi = createMaterialLibraryApi(requestSchema, parseRuntimeInput);
export const readMaterialMediaInfo = (ids: readonly string[]) => getMaterialMediaInfo(requestSchema, parseRuntimeInput, ids);
