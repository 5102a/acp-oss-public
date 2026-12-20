import type { GraphJobsApi } from '@acp/sdk';

/** A candidate is one run intent. A lost response or browser restart must never create a second paid job for it. */
export function submitImageCandidate(sdk: GraphJobsApi, projectId: string, nodeId: string) {
  return sdk.submitGraphJob(projectId, nodeId, { idempotency_key: `image-candidate:${nodeId}` });
}
