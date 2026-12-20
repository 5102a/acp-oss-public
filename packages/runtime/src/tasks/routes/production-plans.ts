import type { FastifyInstance } from "fastify";
import { CreateProductionPlan, HttpEmptyInput, ProductionPlan, ProductionPlanPageReview, ProductionReviewCard } from "@acp/contract";
import { ProductionPlanService } from "../production-plan-service.ts";
import { responseContract } from "../../api/response-validation.ts";
import { coerce, parseBody } from "../../api/validation.ts";
export function registerProductionPlanRoutes(app: FastifyInstance, plans: ProductionPlanService) {
  app.post("/projects/:projectId/production-plans", async (req) => { const { projectId } = req.params as { projectId: string }; return responseContract(ProductionPlan, plans.create(projectId, coerce(CreateProductionPlan, parseBody(req.body)))); });
  app.get("/projects/:projectId/production-plans", async (req) => { const { projectId } = req.params as { projectId: string }; return { plans: plans.list(projectId) }; });
  app.get("/production-plans/:planId", async (req) => { const { planId } = req.params as { planId: string }; return responseContract(ProductionPlan, plans.get(planId)); });
  app.post("/production-plans/:planId/advance", async (req) => { coerce(HttpEmptyInput, req.body === undefined ? {} : parseBody(req.body)); const { planId } = req.params as { planId: string }; return responseContract(ProductionPlan, await plans.advance(planId)); });
  app.post("/production-plans/:planId/cancel", async (req) => { coerce(HttpEmptyInput, req.body === undefined ? {} : parseBody(req.body)); const { planId } = req.params as { planId: string }; return responseContract(ProductionPlan, await plans.cancel(planId)); });
  // The user's decision (docs/product-spec.md 6.3): web credential only (api/human-only.ts). The body is just the decision; the Runtime writes who decided and the evidence.
  app.post("/production-plans/:planId/stages/:stageId/review", async (req) => { const { planId, stageId } = req.params as { planId: string; stageId: string }; return responseContract(ProductionPlan, await plans.reviewFromPage(planId, stageId, coerce(ProductionPlanPageReview, parseBody(req.body)))); });
  // What the user approves: the stage's content, what runs after approval, whether it costs money. Agents read it too.
  app.get("/production-plans/:planId/stages/:stageId/review-card", async (req) => { const { planId, stageId } = req.params as { planId: string; stageId: string }; return responseContract(ProductionReviewCard, plans.reviewCard(planId, stageId)); });
  app.post("/production-plans/:planId/stages/:stageId/invalidate", async (req) => { coerce(HttpEmptyInput, req.body === undefined ? {} : parseBody(req.body)); const { planId, stageId } = req.params as { planId: string; stageId: string }; return responseContract(ProductionPlan, plans.invalidate(planId, stageId)); });
  app.get("/production-plans/:planId/events", async (req) => { const { planId } = req.params as { planId: string }; return { events: plans.events(planId) }; });
  app.addHook("onReady", async () => { plans.start(); }); app.addHook("onClose", async () => { plans.stop(); });
}
