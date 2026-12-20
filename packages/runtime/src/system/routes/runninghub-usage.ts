import type { FastifyInstance } from "fastify";
import { RunningHubUsage, RunningHubUsageQuery } from "@acp/contract";
import { coerce } from "../../api/validation.ts";
import { responseContract } from "../../api/response-validation.ts";
import type { RunningHubUsageService } from "../runninghub-usage-service.ts";

/** GET /runninghub/usage?days=30 (docs/product-spec.md 5.4): RunningHub spend, the rate card and its check, and the tiers in priority order. Read only; days=0 = all receipts. */
export function registerRunningHubUsageRoutes(app: FastifyInstance, service: RunningHubUsageService): void {
  app.get("/runninghub/usage", async (req, reply) => {
    const query = coerce(RunningHubUsageQuery, (req.query ?? {}) as Record<string, unknown>);
    reply.header("cache-control", "no-store");
    return responseContract(RunningHubUsage, service.get(query.days === 0 ? null : query.days ?? 30, query.project_id));
  });
}
