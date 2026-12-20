import { responseContract } from "../../api/response-validation.ts";
import type { FastifyInstance } from "fastify";
import { PlatformError, ResolutionSnapshot, RunEvent, TaskView, RuntimeReconcileResponse, EventSinceQuery, HttpEmptyInput } from "@acp/contract";
import type { RuntimeService } from "../../store.ts";
import { coerce, parseBody } from "../../api/validation.ts";

export function registerRuntimeTaskRoutes(app: FastifyInstance, svc: RuntimeService): void {
  app.get("/status/:handle", async (req) => responseContract(TaskView, svc.status((req.params as { handle: string }).handle)));
  app.get("/events/:handle", async (req) => {
    const { handle } = req.params as { handle: string };
    const raw = coerce(EventSinceQuery, req.query as Record<string, unknown>).since;
    const since = raw === undefined ? 0 : Number(raw);
    if (!Number.isSafeInteger(since) || since < 0) throw new PlatformError("VALIDATION_FAILED", "since must be a non-negative integer", "Use the last received event sequence number.", 400);
    return responseContract(RunEvent.array(), svc.events(handle, since));
  });
  app.post("/cancel/:handle", async (req) => responseContract(TaskView, svc.cancel((req.params as { handle: string }).handle)));
  app.post("/reconcile", async (req) => {
    coerce(HttpEmptyInput, req.body === undefined ? {} : parseBody(req.body));
    return responseContract(RuntimeReconcileResponse, svc.reconcile());
  });
  app.get("/inspect/:runId", async (req) => responseContract(ResolutionSnapshot, svc.inspect((req.params as { runId: string }).runId)));
  app.get("/tasks", async () => responseContract(TaskView.array(), svc.listTasks()));

}
