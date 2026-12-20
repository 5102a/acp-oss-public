import * as Contract from '@acp/contract/system/screenwriting';
import type { z } from 'zod';
type Request = <T>(schema: { parse(data: unknown): T }, method: string, path: string, body?: unknown) => Promise<T>;
export function createScreenwritingApi(request: Request) {
  return {
    list: () => request(Contract.ScreenwritingList, 'GET', '/screenwriting'),
    create: (input: z.input<typeof Contract.CreateScreenwritingInput>) => request(Contract.ScreenwritingWorkspace, 'POST', '/screenwriting', Contract.CreateScreenwritingInput.parse(input)),
    get: (id: string) => request(Contract.ScreenwritingWorkspace, 'GET', `/screenwriting/${encodeURIComponent(id)}`),
    calls: (id: string) => request(Contract.ScreenwritingCalls, 'GET', `/screenwriting/${encodeURIComponent(id)}/calls`),
    read: (id: string, input: z.input<typeof Contract.ScreenwritingReadInput>) => {
      const query = Contract.ScreenwritingReadInput.parse(input), params = new URLSearchParams({ document_id: query.document_id });
      if (query.version) params.set('version', String(query.version));
      return request(Contract.ScreenwritingRead, 'GET', `/screenwriting/${encodeURIComponent(id)}/document?${params}`);
    },
    save: (id: string, input: z.input<typeof Contract.SaveScreenwritingInput>) => request(Contract.ScreenwritingWorkspace, 'POST', `/screenwriting/${encodeURIComponent(id)}/save`, Contract.SaveScreenwritingInput.parse(input)),
    importSource: (id: string, input: z.input<typeof Contract.ImportScreenwritingInput>) => request(Contract.ScreenwritingWorkspace, 'POST', `/screenwriting/${encodeURIComponent(id)}/import`, Contract.ImportScreenwritingInput.parse(input)),
    generate: (id: string, input: z.input<typeof Contract.GenerateScreenwritingInput>) => request(Contract.ScreenwritingWorkspace, 'POST', `/screenwriting/${encodeURIComponent(id)}/generate`, Contract.GenerateScreenwritingInput.parse(input)),
    review: (id: string, input: z.input<typeof Contract.ReviewScreenwritingInput>) => request(Contract.ScreenwritingWorkspace, 'POST', `/screenwriting/${encodeURIComponent(id)}/review`, Contract.ReviewScreenwritingInput.parse(input)),
    reuse: (id: string, input: z.input<typeof Contract.ReuseScreenwritingInput>) => request(Contract.ScreenwritingReuse, 'POST', `/screenwriting/${encodeURIComponent(id)}/reuse`, Contract.ReuseScreenwritingInput.parse(input)),
  };
}
