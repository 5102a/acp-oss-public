import type { HttpCreativePlatformApi } from '@acp/sdk/client';
import type { GraphJobsApi } from '@acp/sdk';

/** The prepared nodes and submission keys survive partial failures; another click collects the same jobs. */
export async function submitGenerationCopies(sdk: Pick<HttpCreativePlatformApi, 'prepareGenerationCopies'> & Pick<GraphJobsApi, 'submitGraphJob'>, projectId: string, nodeId: string, count: number, key: string) {
  const batch = await sdk.prepareGenerationCopies(projectId, nodeId, { count, idempotency_key: key });
  const jobs = [];
  for (const copy of batch.copies) jobs.push(await sdk.submitGraphJob(projectId, copy.node_id, { idempotency_key: 'generation-copy:' + copy.node_id }));
  return jobs;
}
