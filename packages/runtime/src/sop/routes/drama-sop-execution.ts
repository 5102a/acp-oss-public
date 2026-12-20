import type { FastifyInstance } from "fastify";
import { SopExecuteRequest, SopStageExecution, HttpEmptyInput } from "@acp/contract";
import type { DramaSopExecutionBridge } from "../../sop/execution-bridge.ts";
import { coerce, parseBody } from "../../api/validation.ts";
import { responseContract } from "../../api/response-validation.ts";
import {SopP1RecoverRequest,SopPreProviderRecoverRequest,SopProviderRecoverRequest} from '@acp/contract/sop';
import { assertRunNotOwnedByAutopilot, type OwnershipSource } from "./autopilot-ownership.ts";

/** Operator profiles are deliberately not registered over HTTP. Execution never advances the SOP. */
export function registerDramaSopExecutionRoutes(app: FastifyInstance, bridge: DramaSopExecutionBridge, ownership?: OwnershipSource): void {
  // A run an unfinished autopilot production drives is written by the driver only (plan section 3.7); an execution that does not exist is left to the handler to refuse.
  const guard = (projectId: string, executionId: string) => {
    if (!ownership) return;
    let runId: string;
    try { runId = bridge.get(projectId, executionId).sop_run_id; } catch { return; }
    assertRunNotOwnedByAutopilot(ownership, projectId, runId);
  };
  for(const action of ['recover-provider','continue-provider'] as const)app.post(`/projects/:projectId/sop-executions/:executionId/${action}`,async req=>{const {projectId,executionId}=req.params as{projectId:string;executionId:string};guard(projectId,executionId);const input=coerce(SopProviderRecoverRequest,parseBody(req.body));return responseContract(SopStageExecution,await (action==='recover-provider'?bridge.recoverProvider(projectId,executionId,input):bridge.continueProvider(projectId,executionId,input)));});
  app.post('/projects/:projectId/sop-executions/:executionId/recover-pre-provider',async req=>{
    const {projectId,executionId}=req.params as{projectId:string;executionId:string};
    guard(projectId,executionId);
    return responseContract(SopStageExecution,await bridge.recoverPreProvider(projectId,executionId,coerce(SopPreProviderRecoverRequest,parseBody(req.body))));
  });
  app.post('/projects/:projectId/sop-executions/:executionId/recover-text',async req=>{
    const {projectId,executionId}=req.params as{projectId:string;executionId:string};
    guard(projectId,executionId);
    return responseContract(SopStageExecution,await bridge.recoverText(projectId,executionId,coerce(SopP1RecoverRequest,parseBody(req.body))));
  });
  app.post("/projects/:projectId/sop-runs/:runId/execute", async req => {
    const { projectId, runId } = req.params as { projectId: string; runId: string };
    assertRunNotOwnedByAutopilot(ownership, projectId, runId);
    return responseContract(SopStageExecution, await bridge.execute(projectId, runId, coerce(SopExecuteRequest, parseBody(req.body))));
  });
  app.get("/projects/:projectId/sop-executions/:executionId", async req => {
    const { projectId, executionId } = req.params as { projectId: string; executionId: string };
    return responseContract(SopStageExecution, bridge.get(projectId, executionId));
  });
  app.post("/projects/:projectId/sop-executions/:executionId/reconcile", async req => {
    coerce(HttpEmptyInput, req.body === undefined ? {} : parseBody(req.body));
    const { projectId, executionId } = req.params as { projectId: string; executionId: string };
    guard(projectId, executionId);
    return responseContract(SopStageExecution, await bridge.reconcile(projectId, executionId));
  });
}
