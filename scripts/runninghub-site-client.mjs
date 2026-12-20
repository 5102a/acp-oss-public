/** Explicit regional credentials for tools that talk to RunningHub.
 * Credentials are read only from environment variables; nothing is written
 * to disk or logged.
 */
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { RunningHubClient } from "../packages/adapter-runninghub/src/client.ts";

export function runningHubSiteConfiguration(site, credentialKind = "member") {
  assert(["cn", "international"].includes(site), "An explicit RunningHub site is required");
  assert(["member", "enterprise-shared"].includes(credentialKind), "An explicit supported credential kind is required");
  const enterprise = credentialKind === "enterprise-shared";
  return {
    region: site,
    credentialKind,
    baseUrl: site === "cn" ? "https://www.runninghub.cn" : "https://www.runninghub.ai",
    environmentName: (site === "cn" ? "RUNNINGHUB_CN" : "RUNNINGHUB_INTERNATIONAL") + (enterprise ? "_ENTERPRISE_SHARED_API_KEY" : "_API_KEY"),
    dataDir: resolve(process.env.ACP_DATA_DIR ?? "acp-data"),
  };
}

export function createRunningHubSiteClient(site, { fetchFn, credentialKind = "member" } = {}) {
  const configuration = runningHubSiteConfiguration(site, credentialKind);
  const apiKey = process.env[configuration.environmentName];
  assert(apiKey, `Set ${configuration.environmentName} to use the ${site} RunningHub API`);
  return new RunningHubClient({ region: site, apiKey, baseUrl: configuration.baseUrl, ...(fetchFn ? { fetchFn } : {}) });
}
