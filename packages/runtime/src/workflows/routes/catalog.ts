import type { FastifyInstance, FastifyRequest } from "fastify";
import { PlatformError, WorkflowsResponse, WorkflowCatalogQuery, CapabilitiesResponse, CAPABILITY_CATALOG, WORKFLOW_IMPLEMENTATIONS, EXECUTION_BINDINGS, DEPRECATED_WORKFLOW_IDS, WorkflowExecutionContext, WorkflowExecutionResult, resolveWorkflowExecutionBindings, imageEditCapabilityForWorkflow } from "@acp/contract";
import type { Store } from "../../db.ts";
import { coerce, parseBody } from "../../api/validation.ts";
import { responseContract } from "../../api/response-validation.ts";

type IdParams = { id: string };

export function registerWorkflowCatalogRoutes(app: FastifyInstance, store: Store): void {
  // Unified capability/workflow directory. This endpoint performs no generation.
  const listCapabilities = async () => responseContract(CapabilitiesResponse, {
    categories: CAPABILITY_CATALOG,
    implementations: WORKFLOW_IMPLEMENTATIONS,
    execution_bindings: EXECUTION_BINDINGS,
  });
  app.get("/capabilities", listCapabilities);
  app.get("/api/capabilities", listCapabilities);

  // Execution options describe only the bindings of the already chosen workflow.
  const previewExecutionOptions = async (req: FastifyRequest) => {
    const { id } = req.params as IdParams;
    const parsedContext = coerce(WorkflowExecutionContext, parseBody(req.body));
    const result = resolveWorkflowExecutionBindings(id, parsedContext);
    if (result.errors.length) throw new PlatformError("VALIDATION_FAILED", result.errors.join("; "), "Choose a known logical workflow and an execution binding belonging to it.", 400);
    return responseContract(WorkflowExecutionResult, result);
  };
  app.post("/capabilities/workflows/:id/execution-options", previewExecutionOptions);
  app.post("/api/capabilities/workflows/:id/execution-options", previewExecutionOptions);

  // GET /workflows & /api/workflows
  const listWorkflows = async (req: FastifyRequest) => {
    const query = coerce(WorkflowCatalogQuery, req.query as Record<string, unknown>);
    const task_type = query.task_type;
    const edit_scene = query.edit_scene;
    // Retired catalogue rows stay in storage for historical work, but cannot advertise new generation.
    const entries = store.listWorkflows().filter(entry => !DEPRECATED_WORKFLOW_IDS.includes(entry.workflow_id)).map(entry => {
      const capability = entry.capability_id ?? imageEditCapabilityForWorkflow(entry);
      return capability ? { ...entry, capability_id: capability } : entry;
    });
    const workflows = entries.filter(entry => (!task_type || entry.task_types.includes(task_type)) && (!edit_scene || entry.edit_scenes.includes(edit_scene)) &&
      (!query.model || entry.model === query.model) && (!query.capability_id || entry.capability_id === query.capability_id));
    return responseContract(WorkflowsResponse, { workflows });
  };
  app.get("/workflows", listWorkflows);
  app.get("/api/workflows", listWorkflows);
}
