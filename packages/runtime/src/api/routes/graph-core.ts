import type { FastifyInstance } from "fastify";
import { CanvasPositionWriteInput, CanvasViewPositionsSaveResult, CanvasViewReadResult, CanvasViewSaveResult, CanvasViewWriteInput, GraphPatch,
  ProjectGraph, GraphRevisionListResponse, GraphValidationResult, GraphCompileInput, GraphImpactInput, ExecutionSnapshot, ImpactAnalysis, HttpEmptyInput } from "@acp/contract";
import type { GraphService } from "../../graph-service.ts";
import { coerce, parseBody } from "../validation.ts";
import { responseContract } from "../response-validation.ts";

export function registerGraphCoreRoutes(app: FastifyInstance, graph: GraphService): void {
  app.get("/projects/:id/graph", async (req) => {
    const { id } = req.params as { id: string };
    return responseContract(ProjectGraph, graph.getGraph(id));
  });
  app.get("/projects/:id/graph/revisions", async (req) => {
    const { id } = req.params as { id: string };
    return responseContract(GraphRevisionListResponse, graph.listRevisions(id));
  });
  app.post("/projects/:id/graph/patch", async (req) => {
    const { id } = req.params as { id: string };
    return responseContract(ProjectGraph, graph.applyGraphPatch(id, coerce(GraphPatch, parseBody(req.body))));
  });
  app.post("/projects/:id/graph/validate", async (req) => {
    const { id } = req.params as { id: string };
    coerce(HttpEmptyInput, req.body === undefined ? {} : parseBody(req.body));
    return responseContract(GraphValidationResult, graph.validateGraphNow(id));
  });
  app.post("/projects/:id/graph/compile", async (req) => {
    const { id } = req.params as { id: string };
    const body = coerce(GraphCompileInput, parseBody(req.body));
    return responseContract(ExecutionSnapshot, graph.compileGraph(id, body.revision));
  });
  app.get("/graph/snapshots/:snapshotId", async (req) => {
    const { snapshotId } = req.params as { snapshotId: string };
    return responseContract(ExecutionSnapshot, graph.inspectSnapshot(snapshotId));
  });
  app.post("/projects/:id/graph/impact", async (req) => {
    const { id } = req.params as { id: string };
    const body = coerce(GraphImpactInput, parseBody(req.body));
    return responseContract(ImpactAnalysis, graph.analyzeImpact(id, body.changed_node_ids));
  });
  app.get("/projects/:id/graph/canvas", async (req) => {
    const { id } = req.params as { id: string };
    return responseContract(CanvasViewReadResult, graph.getCanvasDoc(id));
  });
  app.put("/projects/:id/graph/canvas", async (req) => {
    const { id } = req.params as { id: string };
    return responseContract(CanvasViewSaveResult, graph.saveCanvasDoc(id, coerce(CanvasViewWriteInput, parseBody(req.body))));
  });
  app.post("/projects/:id/graph/canvas", async (req) => {
    const { id } = req.params as { id: string };
    const body = coerce(CanvasPositionWriteInput, parseBody(req.body));
    return responseContract(CanvasViewPositionsSaveResult, graph.saveCanvasPositions(id, body.positions, body.expected_view_revision));
  });
}
