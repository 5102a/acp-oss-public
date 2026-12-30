import { PlatformError } from "@acp/contract";
import { RunningHubClient } from "@acp/adapter-runninghub";
import { assertZeroPaidAllowed } from "./zero-paid-guard.ts";

export type RunningHubSite = "cn" | "international" | "legacy";
export type RunningHubClientResolver = (site: RunningHubSite) => RunningHubClient;
export interface RunningHubSiteBinding { region: RunningHubSite; origin: string; upload_origin: string }

/** Missing region preserves the historic .ai + generic-key route. Never borrow a regional key. */
export function runningHubSite(value: unknown): RunningHubSite {
  if (value === undefined) return "legacy";
  if (value === "cn" || value === "international") return value;
  throw new PlatformError("GRAPH_INVALID", "RunningHub 站点必须是 cn 或 international", "在工作流实例中明确 runninghub_region。", 422);
}

export function defaultRunningHubClient(site: RunningHubSite): RunningHubClient {
  assertZeroPaidAllowed("cloud_task_submit", `defaultRunningHubClient(${site})`);
  return site === "legacy" ? new RunningHubClient() : new RunningHubClient({ region: site });
}

export function runningHubBinding(site: RunningHubSite, client: RunningHubClient): RunningHubSiteBinding {
  const origin = new URL(client.baseUrl).origin, upload_origin = new URL(client.uploadBaseUrl).origin;
  if (origin !== upload_origin) throw new PlatformError("GRAPH_CONFLICT", "RunningHub 上传与任务站点不一致", "使用同站执行绑定。", 409);
  return { region: site, origin, upload_origin };
}

export function parseRunningHubBinding(value: unknown): RunningHubSiteBinding {
  const binding = value as Partial<RunningHubSiteBinding> | null;
  if (!binding || !["cn", "international", "legacy"].includes(String(binding.region)) || typeof binding.origin !== "string" ||
    typeof binding.upload_origin !== "string" || binding.origin !== binding.upload_origin) {
    throw new PlatformError("GRAPH_CONFLICT", "RunningHub 原站点回执无效", "核对原执行绑定，不允许换站恢复。", 409);
  }
  try {
    if (new URL(binding.origin).origin !== binding.origin) throw new Error();
  } catch { throw new PlatformError("GRAPH_CONFLICT", "RunningHub 原站点 origin 无效", "保留原任务并核对执行绑定。", 409); }
  return binding as RunningHubSiteBinding;
}
