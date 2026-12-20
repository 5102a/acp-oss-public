import * as Distribution from '@acp/contract/distribution';

/** Distribution history reads use the existing HTTP client's transport. */
export function createDistributionApi(
  requestSchema: <T>(schema: { parse(data: unknown): T }, method: string, path: string) => Promise<T>,
  inputSchema: <T>(schema: { parse(data: unknown): T }, input: unknown) => T,
) {
  return {
    listDistributionRuns(input: Distribution.DistributionRunsQuery = {}): Promise<Distribution.DistributionRunsResponse> {
      const query = inputSchema(Distribution.DistributionRunsQuery, input);
      const suffix = query.delivery_id === undefined ? '' : `?delivery_id=${encodeURIComponent(query.delivery_id)}`;
      return requestSchema(Distribution.DistributionRunsResponse, 'GET', `/distribution/runs${suffix}`);
    },
    getDistributionRunSpecs(runId: string) {
      return requestSchema(Distribution.DistributionRunSpecsResponse, 'GET', `/distribution/runs/${encodeURIComponent(runId)}/specs`);
    },
  };
}

export type DistributionApi = ReturnType<typeof createDistributionApi>;
