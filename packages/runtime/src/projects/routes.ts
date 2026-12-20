import { responseContract } from "../api/response-validation.ts";
import type { FastifyInstance } from "fastify";
import { BaselineChangeProposal, CreateProjectInput, CreateBaselineInput, PlatformError, Project, ProjectBaseline, ProjectPurgePlan, ProjectPurgePlanList, ProjectPurgeResult } from "@acp/contract";
import type { RuntimeService } from "../store.ts";
import { coerce, parseBody } from "../api/validation.ts";
import { ProjectRetentionService } from "./retention.ts";

/** Project and baseline operations share the RuntimeService but not the server bootstrap. */
export function registerProjectRoutes(app: FastifyInstance, svc: RuntimeService, retention: ProjectRetentionService = new ProjectRetentionService(svc)): void {
  const id = (value: unknown): string => {
    if (typeof value !== "string" || !value.trim()) {
      throw new PlatformError("VALIDATION_FAILED", "id must be a non-empty string", "Use an ID returned by the API.", 400);
    }
    return value;
  };
  app.post("/projects", async (req) => responseContract(Project, svc.createProject(coerce(CreateProjectInput, parseBody(req.body)))));
  app.get("/projects", async () => responseContract(Project.array(), svc.listProjects({ includeNodeCount: true })));
  app.get("/projects/:id", async (req) => {
    return responseContract(Project, svc.getProject(id((req.params as { id: unknown }).id)));
  });
  app.post("/projects/:id/archive", async (req) => {
    return responseContract(Project, svc.archiveProject(id((req.params as { id: unknown }).id)));
  });
  app.post("/projects/:id/trash", async (req) => {
    return responseContract(Project, svc.trashProject(id((req.params as { id: unknown }).id)));
  });
  // Restores a project from the recycle bin or from the archive (docs/product-spec.md 7.5).
  app.post("/projects/:id/restore", async (req) => {
    return responseContract(Project, svc.restoreProject(id((req.params as { id: unknown }).id)));
  });
  // What the automatic removal looks at: every project in the recycle bin with its removal date, protection and what would go (agents read this).
  // One reference sweep answers the whole list (the bin page reads the list once, not one plan per card).
  app.get("/projects/purge-plan", async () => responseContract(ProjectPurgePlanList, await retention.planAll()));
  app.get("/projects/:id/purge-plan", async (req) => responseContract(ProjectPurgePlan, await retention.plan(id((req.params as { id: unknown }).id))));
  // 彻底删除: the user's page button only (web credential, api/human-only.ts). Refused for a project that holds a released work.
  app.post("/projects/:id/purge", async (req) => responseContract(ProjectPurgeResult, await retention.purgeManual(id((req.params as { id: unknown }).id))));
  app.post("/projects/:id/baselines", async (req) => {
    return responseContract(ProjectBaseline, svc.createBaseline(id((req.params as { id: unknown }).id), coerce(CreateBaselineInput, parseBody(req.body))));
  });
  app.post("/projects/:id/baselines/lock", async (req) => {
    const projectId = id((req.params as { id: unknown }).id);
    const body = parseBody(req.body);
    const baselineId = body.baseline_id;
    if (Object.keys(body).some((key) => key !== "baseline_id") || (baselineId !== undefined && baselineId !== null && (typeof baselineId !== "string" || !baselineId.trim()))) {
      throw new PlatformError("VALIDATION_FAILED", "baseline_id must be a non-empty string or null", "Use the current baseline ID for this project, or omit the field.", 400);
    }
    const current = svc.getCurrentBaseline(projectId);
    if (typeof baselineId === "string" && baselineId !== current.baseline_id) {
      throw new PlatformError("TASK_NOT_RUNNABLE", "baseline_id is not the current baseline for this project", "Use the current baseline ID returned by the project API.", 409);
    }
    return responseContract(ProjectBaseline, svc.lockBaseline(current.baseline_id));
  });
  app.post("/projects/:id/baselines/propose-change", async (req) => {
    const projectId = id((req.params as { id: unknown }).id);
    const body = parseBody(req.body);
    const wrapped = Object.hasOwn(body, "changes");
    if (wrapped && Object.keys(body).some((key) => key !== "changes")) {
      throw new PlatformError("VALIDATION_FAILED", "changes must be the only wrapper field", "Send {changes: {...}} or the baseline fields directly.", 400);
    }
    const raw = wrapped ? body.changes : body;
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
      throw new PlatformError("VALIDATION_FAILED", "changes must be a JSON object", "Send only baseline fields inside changes.", 400);
    }
    const changes = coerce(CreateBaselineInput.partial(), raw as Record<string, unknown>);
    if (!Object.keys(changes).length) {
      throw new PlatformError("VALIDATION_FAILED", "changes must contain at least one baseline field", "Choose a baseline field to change.", 400);
    }
    return responseContract(BaselineChangeProposal, svc.proposeBaselineChange(projectId, changes));
  });
  app.get("/projects/:id/baseline-proposals", async (req) => {
    return responseContract(BaselineChangeProposal.array(), svc.listBaselineProposals(id((req.params as { id: unknown }).id)));
  });
  app.get("/baseline-proposals/:id", async (req) => {
    return responseContract(BaselineChangeProposal, svc.getBaselineProposal(id((req.params as { id: unknown }).id)));
  });
  app.post("/baseline-proposals/:id/accept", async (req) => {
    return responseContract(BaselineChangeProposal, svc.decideBaselineProposal(id((req.params as { id: unknown }).id), "accepted"));
  });
  app.post("/baseline-proposals/:id/reject", async (req) => {
    return responseContract(BaselineChangeProposal, svc.decideBaselineProposal(id((req.params as { id: unknown }).id), "rejected"));
  });
  app.get("/projects/:id/baselines/current", async (req) => {
    return responseContract(ProjectBaseline, svc.getCurrentBaseline(id((req.params as { id: unknown }).id)));
  });
}
