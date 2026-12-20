import { responseContract } from "../../api/response-validation.ts";
import type { FastifyInstance } from "fastify";
import { ExecutionProfile, SchedulerStateResponse } from "@acp/contract";
import type { RuntimeService } from "../../store.ts";

/** Execution profiles and scheduler state, split from the former runtime-ops routes. */
export function registerRuntimeProfileRoutes(app: FastifyInstance, svc: RuntimeService): void {
  app.get("/profiles", async () => responseContract(ExecutionProfile.array(), svc.listProfiles()));
  app.get("/profiles/:id", async (req) => responseContract(ExecutionProfile, svc.getProfile((req.params as { id: string }).id)));
  app.get("/scheduler/state", async () => responseContract(SchedulerStateResponse, svc.getSchedulerState()));
}
