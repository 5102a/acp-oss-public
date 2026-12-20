import { responseContract } from "../../api/response-validation.ts";
import type { FastifyInstance } from "fastify";
import { Attempt, CreateWorkItemInput, PlatformError, RunEvent, WorkItem, WorkItemRecoveryResult } from "@acp/contract";
import type { RuntimeService } from "../../store.ts";
import { coerce, parseBody } from "../../api/validation.ts";

export function registerWorkItemRoutes(app: FastifyInstance, svc: RuntimeService): void {
  const id = (value: unknown): string => {
    if (typeof value !== "string" || !value.trim()) {
      throw new PlatformError("VALIDATION_FAILED", "id must be a non-empty string", "Use the ID returned by the API.", 400);
    }
    return value;
  };
  app.post("/workitems", async (req) => responseContract(WorkItem, svc.createWorkItem(coerce(CreateWorkItemInput, parseBody(req.body)))));
  app.get("/workitems", async (req) => {
    const query = req.query as Record<string, unknown>;
    if (Object.keys(query).some((key) => key !== "project_id") || (query.project_id !== undefined && (typeof query.project_id !== "string" || !query.project_id.trim()))) {
      throw new PlatformError("VALIDATION_FAILED", "project_id must be one non-empty string", "Use ?project_id=<project ID> or omit the query.", 400);
    }
    return responseContract(WorkItem.array(), svc.listWorkItems(query.project_id as string | undefined));
  });
  app.get("/workitems/:id", async (req) => {
    return responseContract(WorkItem, svc.getWorkItem(id((req.params as { id: unknown }).id)));
  });
  app.get("/workitems/:id/events", async (req) => {
    const query = req.query as Record<string, unknown>;
    if (Object.keys(query).some((key) => key !== "since")) throw new PlatformError("VALIDATION_FAILED", "Unknown event query field", "Use only ?since=<last sequence>.", 400);
    const since = query.since === undefined ? 0 : Number(query.since);
    return responseContract(RunEvent.array(), svc.listWorkItemEvents(id((req.params as { id: unknown }).id), since));
  });
  app.post("/workitems/:id/cancel", async (req) => {
    const body = req.body === undefined ? {} : parseBody(req.body);
    if (Object.keys(body).length) throw new PlatformError("VALIDATION_FAILED", "cancel does not accept fields", "Send an empty JSON body.", 400);
    return responseContract(WorkItem, svc.cancelWorkItem(id((req.params as { id: unknown }).id)));
  });
  app.post("/workitems/:id/retry", async (req) => {
    const body = parseBody(req.body);
    const raw = body.from_attempt_id;
    if (Object.keys(body).some((key) => key !== "from_attempt_id") || (raw !== undefined && raw !== null && (typeof raw !== "string" || !raw.trim()))) {
      throw new PlatformError("VALIDATION_FAILED", "from_attempt_id must be a non-empty string or null", "Use an attempt ID from this WorkItem, or omit the field.", 400);
    }
    return responseContract(WorkItem, svc.retryWorkItem(id((req.params as { id: unknown }).id), typeof raw === "string" ? raw : undefined));
  });
  app.post("/workitems/:id/reconcile", async (req) => {
    const body = parseBody(req.body);
    if (Object.keys(body).length) throw new PlatformError("VALIDATION_FAILED", "reconcile does not accept fields", "Send an empty JSON body.", 400);
    return responseContract(WorkItemRecoveryResult, await svc.reconcileWorkItem(id((req.params as { id: unknown }).id)));
  });
  app.get("/workitems/:id/attempts", async (req) => {
    return responseContract(Attempt.array(), svc.listAttempts(id((req.params as { id: unknown }).id)));
  });
  app.get("/attempts/:id", async (req) => {
    return responseContract(Attempt, svc.getAttempt(id((req.params as { id: unknown }).id)));
  });
}
