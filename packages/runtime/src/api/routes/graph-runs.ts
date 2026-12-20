import type { FastifyInstance } from "fastify";
import { PlatformError, GraphNodeRunSnapshot } from "@acp/contract";
import type { GraphNodeExecutor } from "../../graph-node-executor.ts";
import { coerce, parseBody } from "../validation.ts";
import { responseContract } from "../response-validation.ts";
import { GraphRunInput, GraphRunResult, GraphRunRecordResponse, GraphRunLatestResponse, GraphRunHistoryResponse,
  GraphNodeRunChoicesResponse, GateResolveInput, GateResolveResponse, StylistApplyInput, StylistApplyResponse,
  WriterPreviewInput, WriterPreviewResponse, WriterApplyInput, WriterApplyResponse, DirectorApplyInput,
  DirectorPreviewResponse, DirectorApplyResponse, GraphDeliveryPreflightResponse, EmptyGraphCommandInput } from "@acp/contract";

/** Node runs and proposals are separate from graph editing and revision APIs. */
export function registerGraphRunRoutes(app: FastifyInstance, executor?: GraphNodeExecutor): void {
  app.get("/projects/:id/graph/nodes/:nodeId/run-snapshot", async req => {
    if (!executor) throw new PlatformError("ADAPTER_UNAVAILABLE", "节点执行器未启动", "检查 Runtime 服务配置。", 503);
    const {id,nodeId}=req.params as {id:string;nodeId:string};
    return responseContract(GraphNodeRunSnapshot,executor.snapshotRunInput(id,nodeId));
  });
  const requireExecutor = (): GraphNodeExecutor => {
    if (!executor) throw new PlatformError("ADAPTER_UNAVAILABLE", "节点执行器未启动", "检查 Runtime 服务配置。", 503);
    return executor;
  };
  app.post("/projects/:id/graph/nodes/:nodeId/run", async (req) => {
    const { id, nodeId } = req.params as { id: string; nodeId: string };
    const worker = requireExecutor();
    const body = coerce(GraphRunInput, parseBody(req.body));
    // A synchronous run has no graph job and so no paid authorization: enforce refuses a paid RunningHub node here (use graph job-submit).
    worker.assertPaidSyncRunAllowed(id, nodeId);
    return responseContract(GraphRunResult, await worker.run(id, nodeId, body));
  });
  app.post("/projects/:id/graph/nodes/:nodeId/delivery/preflight", async (req) => {
    const { id, nodeId } = req.params as { id: string; nodeId: string };
    coerce(EmptyGraphCommandInput, req.body === undefined ? {} : parseBody(req.body));
    return responseContract(GraphDeliveryPreflightResponse, await requireExecutor().preflightDistribution(id, nodeId));
  });
  app.post("/projects/:id/graph/nodes/:nodeId/gate/resolve", async (req) => {
    const { id, nodeId } = req.params as { id: string; nodeId: string };
    return responseContract(GateResolveResponse, requireExecutor().resolveGate(id, nodeId, coerce(GateResolveInput, parseBody(req.body))));
  });
  app.post("/projects/:id/graph/nodes/:nodeId/stylist/apply", async (req) => {
    const { id, nodeId } = req.params as { id: string; nodeId: string };
    return responseContract(StylistApplyResponse, requireExecutor().applyStylistChoice(id, nodeId, coerce(StylistApplyInput, parseBody(req.body))));
  });
  app.post("/projects/:id/graph/nodes/:nodeId/director-proposals/preview", async (req) => {
    const { id, nodeId } = req.params as { id: string; nodeId: string };
    coerce(EmptyGraphCommandInput, req.body === undefined ? {} : parseBody(req.body));
    return responseContract(DirectorPreviewResponse, requireExecutor().previewDirectorProposal(id, nodeId));
  });
  app.post("/projects/:id/graph/nodes/:nodeId/director-proposals/apply", async (req) => {
    const { id, nodeId } = req.params as { id: string; nodeId: string };
    return responseContract(DirectorApplyResponse, requireExecutor().applyDirectorProposal(id, nodeId, coerce(DirectorApplyInput, parseBody(req.body))));
  });
  app.get("/graph/node-runs/:nodeRunId", async (req) => {
    const { nodeRunId } = req.params as { nodeRunId: string };
    return responseContract(GraphRunRecordResponse, requireExecutor().getRun(nodeRunId));
  });
  app.get("/projects/:id/graph/node-runs", async (req) => {
    const { id } = req.params as { id: string };
    return responseContract(GraphRunHistoryResponse, { runs: requireExecutor().listProjectNodeRuns(id) });
  });
  app.post("/projects/:id/graph/nodes/:nodeId/writer-proposals/preview", async (req) => {
    const { id, nodeId } = req.params as { id: string; nodeId: string };
    const worker = requireExecutor();
    const { target } = coerce(WriterPreviewInput, parseBody(req.body));
    return responseContract(WriterPreviewResponse, worker.previewWriterProposal(id, nodeId, target));
  });
  app.post("/projects/:id/graph/nodes/:nodeId/writer-proposals/apply", async (req) => {
    const { id, nodeId } = req.params as { id: string; nodeId: string };
    return responseContract(WriterApplyResponse, requireExecutor().applyWriterProposal(id, nodeId, coerce(WriterApplyInput, parseBody(req.body))));
  });
  app.get("/projects/:id/graph/nodes/:nodeId/runs/latest", async (req) => {
    const { id, nodeId } = req.params as { id: string; nodeId: string };
    return responseContract(GraphRunLatestResponse, requireExecutor().getLatestRun(id, nodeId));
  });
  app.get("/projects/:id/graph/nodes/:nodeId/runs", async (req) => {
    const { id, nodeId } = req.params as { id: string; nodeId: string };
    return responseContract(GraphNodeRunChoicesResponse, { runs: requireExecutor().listNodeRuns(id, nodeId) });
  });
}
