import * as Image from '@acp/contract/image';
import type { z } from 'zod';

/** Image routes reuse the HTTP client's validation and transport. */
export function createImageApi(
  requestSchema: <T>(schema: { parse(data: unknown): T }, method: string, path: string, body?: unknown) => Promise<T>,
  inputSchema: <T>(schema: { parse(data: unknown): T }, input: unknown) => T,
) {
  return {
    bindings: () => requestSchema(Image.ImageBindingCatalog, 'GET', '/workbench/images/bindings'),
    regionEditBindings: () => requestSchema(Image.ImageRegionEditBindingCatalog, 'GET', '/workbench/images/region-edit-bindings'),
    list: () => requestSchema(Image.ImageWorkspaceList, 'GET', '/workbench/images'),
    create: (input: z.input<typeof Image.CreateImageWorkspaceInput>) => requestSchema(Image.ImageWorkspaceView, 'POST', '/workbench/images', inputSchema(Image.CreateImageWorkspaceInput, input)),
    get: (projectId: string) => requestSchema(Image.ImageWorkspaceView, 'GET', `/workbench/images/${encodeURIComponent(projectId)}`),
    enhancePrompt: (projectId: string, input: z.input<typeof Image.EnhanceImagePromptInput>) => requestSchema(Image.EnhancedImagePrompt, 'POST', `/workbench/images/${encodeURIComponent(projectId)}/enhance-prompt`, inputSchema(Image.EnhanceImagePromptInput, input)),
    /**
     * `aspect` (9:16 / 16:9 / 1:1) is required at runtime: the input is parsed with the strict contract before anything is sent, and a missing frame fails with the
     * product message. Its TypeScript type stays optional here only so the web page (changed in a later batch) still compiles; agents must always pass it.
     */
    prepare: (projectId: string, input: Omit<Image.PrepareImageCandidateInput, 'aspect'> & { aspect?: Image.PrepareImageCandidateInput['aspect'] }) => requestSchema(Image.PreparedImageCandidate, 'POST', `/workbench/images/${encodeURIComponent(projectId)}/candidates`, inputSchema(Image.PrepareImageCandidateInput, input)),
    regionEdit: (projectId: string, input: Image.PrepareImageRegionEditInput) => requestSchema(Image.PreparedImageCandidate, 'POST', `/workbench/images/${encodeURIComponent(projectId)}/region-edits`, inputSchema(Image.PrepareImageRegionEditInput, input)),
    select: (projectId: string, input: z.input<typeof Image.SelectImageCandidateInput>) => requestSchema(Image.ImageWorkspaceView, 'POST', `/workbench/images/${encodeURIComponent(projectId)}/selection`, inputSchema(Image.SelectImageCandidateInput, input)),
  };
}

export type ImageApi = ReturnType<typeof createImageApi>;
