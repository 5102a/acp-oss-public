import type { FastifyInstance } from "fastify";
import { DramaSopRevisePreview, DramaSopRevisePreviewRequest, DramaSopWizardView, SopWizardIndex } from "@acp/contract";
import type { DramaSopService } from "../service.ts";
import { coerce, parseBody } from "../../api/validation.ts";
import { responseContract } from "../../api/response-validation.ts";

/**
 * Read-only routes of the unified SOP pages (docs/product-spec.md section 11). None of them writes, calls a provider, reconciles the budget or recomputes a
 * checkpoint; revise-preview is a POST only because it takes a body, and it says so (`read_only: true`). The rollback itself stays the human-only decide rework.
 */
export function registerSopWizardRoutes(app: FastifyInstance, service: DramaSopService): void {
  const ids = (params: unknown) => params as { projectId: string; runId: string };
  app.get("/projects/:projectId/sop-runs/:runId/wizard-view", async req => { const { projectId, runId } = ids(req.params); return responseContract(DramaSopWizardView, service.wizardView(projectId, runId)); });
  app.post("/projects/:projectId/sop-runs/:runId/revise-preview", async req => {
    const { projectId, runId } = ids(req.params);
    return responseContract(DramaSopRevisePreview, service.revisePreview(projectId, runId, coerce(DramaSopRevisePreviewRequest, parseBody(req.body))));
  });
  app.get("/sop-wizard/index", async () => responseContract(SopWizardIndex, service.wizardIndex()));
}
