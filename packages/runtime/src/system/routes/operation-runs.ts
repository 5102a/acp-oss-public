import type { FastifyInstance } from "fastify";
import { FinishOperationRunInput, HeartbeatOperationRunInput, OperationRun, OperationRunListQuery, OperationRunListResponse, StartOperationRunInput } from "@acp/contract";
import type { OperationRunService } from "../operation-run-service.ts";
import { coerce, parseBody } from "../../api/validation.ts";
import { responseContract } from "../../api/response-validation.ts";

/**
 * Operation runs (packages/contract/src/system/operation-runs.ts): which long `acp` operation is running, or how it ended. The CLI records every `mode: job` command here;
 * any caller may read. Start with a client-chosen run_id is idempotent; the first finish wins.
 */
export function registerOperationRunRoutes(app: FastifyInstance, runs: OperationRunService): void {
  app.post("/operation-runs", async req => responseContract(OperationRun, runs.start(coerce(StartOperationRunInput, parseBody(req.body)))));
  app.post("/operation-runs/:id/heartbeat", async req => {
    const input = coerce(HeartbeatOperationRunInput, req.body === undefined ? {} : parseBody(req.body));
    return responseContract(OperationRun, runs.heartbeat((req.params as { id: string }).id, input));
  });
  app.post("/operation-runs/:id/finish", async req => responseContract(OperationRun, runs.finish((req.params as { id: string }).id, coerce(FinishOperationRunInput, parseBody(req.body)))));
  app.get("/operation-runs", async req => responseContract(OperationRunListResponse, { runs: runs.list(coerce(OperationRunListQuery, (req.query ?? {}) as Record<string, unknown>)) }));
  app.get("/operation-runs/:id", async req => responseContract(OperationRun, runs.get((req.params as { id: string }).id)));
}
