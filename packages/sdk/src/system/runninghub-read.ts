import { RunningHubBalance } from '@acp/contract/system/runninghub-balance';
import { RunningHubUsage, RunningHubUsageQuery } from '@acp/contract/system/runninghub-usage';
import type { createRuntimeRequests } from '../http-transport.ts';

export function createRunningHubReadApi(requestSchema: ReturnType<typeof createRuntimeRequests>['requestSchema']) {
  return {
    /** RunningHub balance per site (international first); the Runtime caches it for a minute, so it is cheap to read often. */
    getRunningHubBalance(): Promise<RunningHubBalance> {
      return requestSchema(RunningHubBalance, "GET", "/runninghub/balance");
    },
    /** RunningHub spend from the saved receipts (default the last 30 days, `days: 0` = all), the rate card and its check, and the tiers in priority order. Read only. */
    getRunningHubUsage(query: RunningHubUsageQuery = {}): Promise<RunningHubUsage> {
      const parsed = RunningHubUsageQuery.parse(query);
      const params = new URLSearchParams();
      if (parsed.days !== undefined) params.set("days", String(parsed.days));
      if (parsed.project_id !== undefined) params.set("project_id", parsed.project_id);
      return requestSchema(RunningHubUsage, "GET", `/runninghub/usage${params.size ? `?${params}` : ""}`);
    },
  };
}
