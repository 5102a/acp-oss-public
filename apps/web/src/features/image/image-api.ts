import { createMaterialReadApi } from '@acp/sdk/assets/material-read';
import { createMaterialLibraryApi } from '@acp/sdk/assets/material-library';
import { createRuntimeFetch, createRuntimeRequests, parseRuntimeInput } from '@acp/sdk/http-transport';
import { createImageApi } from '@acp/sdk/image';
import { RUNTIME_API_BASE } from '../../runtime-api.ts';

const { requestSchema } = createRuntimeRequests(RUNTIME_API_BASE, createRuntimeFetch(globalThis.fetch.bind(globalThis)));
export const imageApi = createImageApi(requestSchema, parseRuntimeInput);
export const imageReferenceApi = { ...createMaterialReadApi(requestSchema, parseRuntimeInput), assets: createMaterialLibraryApi(requestSchema, parseRuntimeInput) };
