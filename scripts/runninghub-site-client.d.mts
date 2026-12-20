import type { RunningHubClient } from "../packages/adapter-runninghub/src/client.ts";

export function runningHubSiteConfiguration(
  site: "cn" | "international",
  credentialKind?: "member" | "enterprise-shared",
): { region: "cn" | "international"; credentialKind: "member" | "enterprise-shared"; baseUrl: string; environmentName: string; dataDir: string };

export function createRunningHubSiteClient(
  site: "cn" | "international",
  options?: { fetchFn?: typeof fetch; credentialKind?: "member" | "enterprise-shared" },
): RunningHubClient;
