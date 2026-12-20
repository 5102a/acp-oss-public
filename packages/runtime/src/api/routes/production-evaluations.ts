import type { FastifyInstance } from "fastify";
import { ProductionEvaluationRequest, ProductionEvaluationResult } from "@acp/contract";
import type { ProductionEvaluationService } from "../../evaluation/service.ts";
import { coerce, parseBody } from "../validation.ts";
import { responseContract } from "../response-validation.ts";

/** Locator-only API: no caller scores, passed flags, certificates or approvals. */
export function registerProductionEvaluationRoutes(app: FastifyInstance, evaluations: ProductionEvaluationService): void {
  app.post("/production/evaluations", async req => responseContract(ProductionEvaluationResult, await evaluations.run(coerce(ProductionEvaluationRequest, parseBody(req.body)))));
  app.get("/projects/:projectId/production/evaluations/:runId", async req => {
    const { projectId, runId } = req.params as { projectId: string; runId: string };
    return responseContract(ProductionEvaluationResult, evaluations.inspect(projectId, runId));
  });
}
