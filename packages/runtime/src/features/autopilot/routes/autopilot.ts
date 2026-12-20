import type { FastifyInstance, FastifyRequest } from "fastify";
import { PlatformError } from "@acp/contract";
import {
  AUTOPILOT_ERROR_CODES, AutopilotEstimate, AutopilotEventPage, AutopilotEventsQuery, AutopilotList, AutopilotListQuery, AutopilotProductionId, AutopilotProductionView, AutopilotRevisionInput,
  ConfirmAutopilotInput, ConfirmAutopilotResult, CreateAutopilotProductionInput, CreateAutopilotProductionResult, DriveAutopilotResult, EndAutopilotInput, EstimateAutopilotInput, MvPreparationDecision,
} from "@acp/contract/autopilot";
import type { AutopilotService } from "../types.ts";
import { coerce, parseBody } from "../../../api/validation.ts";
import { responseContract } from "../../../api/response-validation.ts";

/**
 * The autopilot routes (docs/plans/production-autopilot-20261111.md section 6): estimate a brief, create a production, the user's confirmation, read, events, drive, pause, resume, end.
 * Phase 0 (no service): every route checks its input against the contract, then answers 501 AUTOPILOT_NOT_AVAILABLE, so a wrong request is still a 400 and nothing is ever started.
 * With a service the routes only validate and delegate. The confirmation is the one human-only route (api/human-only.ts HUMAN_ONLY_ROUTES): the guard has verified the web credential
 * before the handler runs, and the handler passes on the facts of that check, never the credential.
 */
const notAvailable = (): PlatformError => new PlatformError(AUTOPILOT_ERROR_CODES.NOT_AVAILABLE, "自动制作还没有上线：这个版本只有接口骨架，不会执行任何制作。",
  "下一期上线。在此之前沿用现有流程：在「制作」页用「新建」给出的那句话交给 Agent，或直接用 acp mv、acp sop 命令。", 501);

function productionIdOf(req: FastifyRequest): string {
  const parsed = AutopilotProductionId.safeParse((req.params as { id?: unknown }).id);
  if (!parsed.success) throw new PlatformError("VALIDATION_FAILED", "制作 id 不合法", "id 形如 ap_<uuid>；acp autopilot list 查真实 id。", 400);
  return parsed.data;
}
const query = (req: FastifyRequest): Record<string, unknown> => (req.query ?? {}) as Record<string, unknown>;

export function registerAutopilotRoutes(app: FastifyInstance, service?: AutopilotService): void {
  app.post("/autopilot/estimates", async req => {
    const input = coerce(EstimateAutopilotInput, parseBody(req.body));
    if (!service) throw notAvailable();
    return responseContract(AutopilotEstimate, await service.estimate(input));
  });
  app.post("/autopilot/productions", async req => {
    const input = coerce(CreateAutopilotProductionInput, parseBody(req.body));
    if (!service) throw notAvailable();
    return responseContract(CreateAutopilotProductionResult, await service.create(input));
  });
  app.post("/autopilot/productions/:id/confirmations", async req => {
    const id = productionIdOf(req);
    const input = coerce(ConfirmAutopilotInput, parseBody(req.body));
    if (!service) throw notAvailable();
    return responseContract(ConfirmAutopilotResult, await service.confirm(id, input, { source: "web-human-token", request_id: req.id, verified_at: new Date().toISOString() }));
  });
  app.post("/autopilot/productions/:id/mv-preparation-decisions", async req => {
    const id = productionIdOf(req), input = coerce(MvPreparationDecision, parseBody(req.body));
    if (!service?.decideMvPreparation) throw notAvailable();
    return responseContract(AutopilotProductionView, await service.decideMvPreparation(id, input, { source: "web-human-token", request_id: req.id, verified_at: new Date().toISOString() }));
  });
  app.get("/autopilot/productions", async req => {
    const input = coerce(AutopilotListQuery, query(req));
    if (!service) throw notAvailable();
    return responseContract(AutopilotList, await service.list(input));
  });
  app.get("/autopilot/productions/:id", async req => {
    const id = productionIdOf(req);
    if (!service) throw notAvailable();
    return responseContract(AutopilotProductionView, await service.get(id));
  });
  app.get("/autopilot/productions/:id/events", async req => {
    const id = productionIdOf(req);
    const input = coerce(AutopilotEventsQuery, query(req));
    if (!service) throw notAvailable();
    return responseContract(AutopilotEventPage, await service.events(id, input));
  });
  app.post("/autopilot/productions/:id/drive", async req => {
    const id = productionIdOf(req);
    if (!service) throw notAvailable();
    return responseContract(DriveAutopilotResult, await service.drive(id));
  });
  app.post("/autopilot/productions/:id/pause", async req => {
    const id = productionIdOf(req);
    const input = coerce(AutopilotRevisionInput, parseBody(req.body));
    if (!service) throw notAvailable();
    return responseContract(AutopilotProductionView, await service.pause(id, input));
  });
  app.post("/autopilot/productions/:id/resume", async req => {
    const id = productionIdOf(req);
    const input = coerce(AutopilotRevisionInput, parseBody(req.body));
    if (!service) throw notAvailable();
    return responseContract(AutopilotProductionView, await service.resume(id, input));
  });
  app.post("/autopilot/productions/:id/end", async req => {
    const id = productionIdOf(req);
    const input = coerce(EndAutopilotInput, parseBody(req.body));
    if (!service) throw notAvailable();
    return responseContract(AutopilotProductionView, await service.end(id, input));
  });
}
