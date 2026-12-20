import { CreateNativeAudioReview, NativeAudioReview, NativeAudioReviews } from "@acp/contract/music";
import { createRuntimeFetch, readRuntimeResponse, type HttpRequestOptions } from '../http-transport.ts';
/** Executes a Runtime-owned observation; accepts neither transcripts nor uploaded reports. */
export function createNativeAudioReviewApi(baseUrl: string, fetchImpl: typeof fetch = globalThis.fetch.bind(globalThis), options: HttpRequestOptions = {}) {
  const part = encodeURIComponent;
  const transport = createRuntimeFetch(fetchImpl, options);
  const prefix = (songId: string, versionId: string) => `/songs/${part(songId)}/versions/${part(versionId)}/native-audio-reviews`;
  async function request<T>(path: string, schema: { parse(value: unknown): T }, body?: unknown): Promise<T> {
    const response = await transport(`${baseUrl.replace(/\/$/, "")}${path}`, { method: body === undefined ? "GET" : "POST", ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }) });
    const value = await readRuntimeResponse(body === undefined ? 'GET' : 'POST', path, response);
    return schema.parse(value);
  }
  return {
    create: (songId: string, versionId: string, input: CreateNativeAudioReview) => request(prefix(songId, versionId), NativeAudioReview, CreateNativeAudioReview.parse(input)),
    get: (songId: string, versionId: string, reviewId: string) => request(`${prefix(songId, versionId)}/${part(reviewId)}`, NativeAudioReview),
    list: (songId: string, versionId: string) => request(prefix(songId, versionId), NativeAudioReviews),
  };
}
export type NativeAudioReviewApi = ReturnType<typeof createNativeAudioReviewApi>;
