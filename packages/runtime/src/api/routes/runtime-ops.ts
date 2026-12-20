import { responseContract } from "../response-validation.ts";
import type { FastifyInstance } from "fastify";
import { DescribeResult, Estimate, PipelineId, PlanResult, PlatformError, SubmitResult, ValidationResult } from "@acp/contract";
import type { RuntimeService } from "../../store.ts";
import { coerceSubmit, parseBody } from "../validation.ts";

/** Legacy pipeline endpoints retained for CLI and MCP callers. */
export function registerRuntimeOpsRoutes(app: FastifyInstance, svc: RuntimeService): void {
  app.get("/describe/:pipeline", async (req) => {
    const raw = (req.params as { pipeline: string }).pipeline;
    const parsed = PipelineId.safeParse(raw);
    if (!parsed.success) throw new PlatformError("VALIDATION_FAILED", `Unknown pipeline '${raw}'`, "Choose a pipeline returned by the Runtime catalogue.", 400);
    return responseContract(DescribeResult, svc.describe(parsed.data));
  });
  app.post("/validate", async (req) => responseContract(ValidationResult, svc.validate(coerceSubmit(parseBody(req.body)))));
  app.post("/estimate", async (req) => responseContract(Estimate, svc.estimate(coerceSubmit(parseBody(req.body)))));
  app.post("/plan", async (req) => responseContract(PlanResult, svc.plan(coerceSubmit(parseBody(req.body)))));
  app.post("/submit", async (req) => responseContract(SubmitResult, svc.submit(coerceSubmit(parseBody(req.body)))));
}
