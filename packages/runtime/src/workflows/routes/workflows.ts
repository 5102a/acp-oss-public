import { responseContract } from "../../api/response-validation.ts";
import type { FastifyInstance } from "fastify";
import { CreateWorkflowDocumentInput, CreateWorkflowDocumentResult, ImportLibraryWorkflowInput, ImportLibraryWorkflowResult, PlatformError, UpdateWorkflowDocumentInput, UpdateWorkflowDocumentResult, WorkflowLibraryDetail, WorkflowLibraryList, WorkflowLibraryRevisionQuery, WorkflowLibrarySources, WorkflowLibrarySourcesInput } from "@acp/contract";
import type { WorkflowService } from "../workflow-service.ts";
import { coerce, parseBody } from "../../api/validation.ts";
import { CloudWorkflowReadbackInput, CloudWorkflowReadback } from "@acp/contract";

export function registerWorkflowRoutes(app: FastifyInstance, workflow: WorkflowService): void {
  app.post('/workflows/cloud-readback', async (req, reply) => {
    reply.header('cache-control', 'no-store');
    return responseContract(CloudWorkflowReadback, await workflow.readCloudWorkflow(coerce(CloudWorkflowReadbackInput, parseBody(req.body))));
  });
  app.get("/projects/:id/workflows", async (req) => {
    const { id } = req.params as { id: string };
    return responseContract(WorkflowLibraryList, workflow.listWorkflows(id));
  });
  app.post("/projects/:id/workflows", async (req) => {
    const { id } = req.params as { id: string };
    const body = coerce(CreateWorkflowDocumentInput, parseBody(req.body));
    const docObj = { ...body.doc };
    if (Array.isArray(body.case_images)) docObj.case_images = body.case_images;
    if (Array.isArray(body.preview_nodes)) docObj.preview_nodes = body.preview_nodes;
    return responseContract(CreateWorkflowDocumentResult, workflow.createWorkflow(id, { name: body.name, doc: docObj, io_schema: body.io_schema }));
  });
  app.post("/workflows/library-sources", async (req) => {
    const body = coerce(WorkflowLibrarySourcesInput, parseBody(req.body));
    return responseContract(WorkflowLibrarySources, workflow.findLibrarySources(body.workflow_id, body.revision));
  });
  app.post("/projects/:id/workflows/import-library", async (req) => {
    const { id } = req.params as { id: string };
    const body = coerce(ImportLibraryWorkflowInput, parseBody(req.body));
    return responseContract(ImportLibraryWorkflowResult, workflow.importLibraryWorkflow(id, body));
  });
  app.get("/projects/:id/workflows/:wid", async (req) => {
    const { id, wid } = req.params as { id: string; wid: string };
    const query = coerce(WorkflowLibraryRevisionQuery, req.query as Record<string, unknown>);
    const revision = query.revision === undefined ? undefined : Number(query.revision);
    if (revision !== undefined && !Number.isSafeInteger(revision)) throw new PlatformError("VALIDATION_FAILED", "revision 必须是安全正整数", "选择有效的工作流修订。", 400);
    return responseContract(WorkflowLibraryDetail, workflow.getWorkflow(id, wid, revision));
  });
  app.put("/projects/:id/workflows/:wid", async (req) => {
    const { id, wid } = req.params as { id: string; wid: string };
    const body = coerce(UpdateWorkflowDocumentInput, parseBody(req.body));
    const patch: { name?: string; doc?: Record<string, unknown>; io_schema?: typeof body.io_schema; expected_revision?: number } = {};
    if (body.expected_revision !== undefined) patch.expected_revision = body.expected_revision;
    if (body.name !== undefined) patch.name = body.name;
    if (body.doc !== undefined) {
      const docObj = { ...body.doc };
      if (Array.isArray(body.case_images)) docObj.case_images = body.case_images;
      if (Array.isArray(body.preview_nodes)) docObj.preview_nodes = body.preview_nodes;
      patch.doc = docObj;
    } else if (Array.isArray(body.case_images) || Array.isArray(body.preview_nodes)) {
      const docObj = { ...workflow.getWorkflow(id, wid).doc };
      if (Array.isArray(body.case_images)) docObj.case_images = body.case_images;
      if (Array.isArray(body.preview_nodes)) docObj.preview_nodes = body.preview_nodes;
      patch.doc = docObj;
    }
    if (body.io_schema !== undefined) patch.io_schema = body.io_schema;
    return responseContract(UpdateWorkflowDocumentResult, workflow.updateWorkflow(id, wid, patch));
  });
}
