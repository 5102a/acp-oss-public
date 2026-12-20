import { responseContract } from "../../api/response-validation.ts";
import type { FastifyInstance } from "fastify";
import { CanvasWorkflowReadResult, CanvasWorkflowSaveResult, CanvasWorkflowWriteInput, PlatformError, WorkflowLibraryRevisionQuery } from "@acp/contract";
import type { CanvasWorkflowService } from "../canvas-workflow-service.ts";
import { coerce, parseBody } from "../../api/validation.ts";

export function registerCanvasWorkflowRoutes(app: FastifyInstance, workflow: CanvasWorkflowService): void {
  app.get("/projects/:id/canvas-workflow", async (req) => {
    const { id } = req.params as { id: string };
    const query = coerce(WorkflowLibraryRevisionQuery, req.query as Record<string, unknown>);
    const revision = query.revision === undefined ? undefined : Number(query.revision);
    if (revision !== undefined && !Number.isSafeInteger(revision)) throw new PlatformError("VALIDATION_FAILED", "revision 必须是安全正整数", "选择有效的工作流修订。", 400);
    return responseContract(CanvasWorkflowReadResult, workflow.read(id, revision));
  });
  app.put("/projects/:id/canvas-workflow", async (req) => {
    const { id } = req.params as { id: string };
    return responseContract(CanvasWorkflowSaveResult, workflow.save(id, coerce(CanvasWorkflowWriteInput, parseBody(req.body))));
  });
}
