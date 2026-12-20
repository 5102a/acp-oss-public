import * as Assets from '@acp/contract/assets/material-library';
import { MediaInfoBatch, MediaInfoQuery } from '@acp/contract/assets/media-info';
import type { z } from 'zod';
import type { createRuntimeRequests, HttpRequestOptions, parseRuntimeInput } from '../http-transport.ts';

type RequestSchema = ReturnType<typeof createRuntimeRequests>['requestSchema'];
type InputSchema = typeof parseRuntimeInput;

export function createMaterialLibraryApi(requestSchema: RequestSchema, inputSchema: InputSchema) {
  const libraryQuery = (query: Assets.MaterialLibraryQuery) => new URLSearchParams(Object.entries(inputSchema(Assets.MaterialLibraryQuery, query)).filter(([, value]) => value !== undefined).map(([key, value]): [string, string] => [key, String(value)])).toString();
  return {
    listAssetCatalog(query: Assets.AssetCatalogQuery = {}, options?: HttpRequestOptions) { return requestSchema(Assets.AssetCatalogPage, 'GET', `/material-library/catalog?${new URLSearchParams(Object.entries(inputSchema(Assets.AssetCatalogQuery, query)).filter(([, value]) => value !== undefined).map(([key, value]): [string, string] => [key, String(value)])).toString()}`, undefined, undefined, options); },
    listMaterialLibrary(query: Assets.MaterialLibraryQuery = {}, includeMediaMetadata = true, options?: HttpRequestOptions) {
      return requestSchema(Assets.MaterialLibraryPage, 'GET', `/material-library?${libraryQuery(query)}`, undefined, includeMediaMetadata ? undefined : { 'x-acp-material-metadata': 'text-only' }, options);
    },
    listMaterialPacks(query: Assets.MaterialLibraryQuery = {}, options?: HttpRequestOptions) { return requestSchema(Assets.MaterialPackPage, 'GET', `/material-library/packs?${libraryQuery(query)}`, undefined, undefined, options); },
    materialGallery(query: Assets.MaterialLibraryQuery = {}, options?: HttpRequestOptions) { return requestSchema(Assets.MaterialGallery, 'GET', `/material-library/gallery?${libraryQuery(query)}`, undefined, undefined, options); },
    setMaterialAssets(input: z.input<typeof Assets.SetMaterialAssetsInput>) { return requestSchema(Assets.MaterialLibraryMutation, 'PUT', '/material-library/assets', inputSchema(Assets.SetMaterialAssetsInput, input)); },
    createMaterialPack(input: z.input<typeof Assets.CreateMaterialPackInput>) { return requestSchema(Assets.MaterialPack, 'POST', '/material-library/packs', inputSchema(Assets.CreateMaterialPackInput, input)); },
    setLibraryDeleted(input: z.input<typeof Assets.SetLibraryDeletedInput>) { return requestSchema(Assets.MaterialLibraryMutation, 'PUT', '/material-library/trash', inputSchema(Assets.SetLibraryDeletedInput, input)); },
  };
}

export function getMaterialMediaInfo(requestSchema: RequestSchema, inputSchema: InputSchema, ids: readonly string[]): Promise<MediaInfoBatch> {
  const query = inputSchema(MediaInfoQuery, { ids: [...ids] });
  return requestSchema(MediaInfoBatch, 'GET', `/materials-v2/media-info?ids=${query.ids.map(encodeURIComponent).join(',')}`);
}
