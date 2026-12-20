import type { FastifyInstance, FastifyRequest } from "fastify";
import { AgentBinding, AgentBindingsResponse, AgentDecisionRecord, AgentRunView, AgentSession, AgentStepInput, PlatformError, StartAgentRunInput, UpdateAgentBindingsInput } from "@acp/contract";
import { AgentCreateSessionInput, AgentHttpStepResponse, AgentNodeStatesResponse, AgentSessionMessagesResponse } from "@acp/contract";
import type { EventEmitter } from "node:events";
import type { AgentService } from "../agent-service.ts";
import { coerce, parseBody } from "../../api/validation.ts";
import { responseContract } from "../../api/response-validation.ts";

type IdParams = { id: string };

/** Agent runs and conversation sessions share one service, but not graph route state. */
export function registerAgentRoutes(app: FastifyInstance, agent: AgentService, bus: EventEmitter): void {
  app.post("/agents/start", async (req) => {
    const input = coerce(StartAgentRunInput, parseBody(req.body));
    const view = responseContract(AgentRunView, agent.startRun(input));
    bus.emit("acp", { project_id: view.project_id, type: "agent.run.updated", agent_run_id: view.agent_run_id, phase: view.phase, status: view.status });
    return view;
  });
  app.get("/agents/:id", async (req) => responseContract(AgentRunView, agent.getRun((req.params as IdParams).id)));
  app.get("/agents/:id/decisions", async (req) => responseContract(AgentDecisionRecord.array(), agent.listDecisions((req.params as IdParams).id)));
  app.get("/agents/:id/node-states", async (req) => responseContract(AgentNodeStatesResponse, agent.nodeStates((req.params as IdParams).id)));
  app.get("/projects/:id/agents", async (req) => responseContract(AgentRunView.array(), agent.listRuns((req.params as IdParams).id)));

  const createSession = async (req: FastifyRequest) => {
    const body = coerce(AgentCreateSessionInput, parseBody(req.body));
    const projectId = body.project_id;
    const session = responseContract(AgentSession, await agent.createSession(projectId, body.title));
    bus.emit("acp", { project_id: projectId, type: "agent.session.created", session_id: session.session_id });
    return session;
  };

  const stepSession = async (req: FastifyRequest) => {
    const { id } = req.params as IdParams;
    const body = parseBody(req.body);
    const input = coerce(AgentStepInput, body);
    const text = input.text ?? input.content ?? "";
    if (!text.trim()) {
      throw new PlatformError("VALIDATION_FAILED", "text or content is required", "Send text prompt to the agent.", 400);
    }
    const result = responseContract(AgentHttpStepResponse, await agent.stepSession(id, { text, role: input.role, refs: input.refs, context: input.context, read_only: input.read_only }));
    bus.emit("acp", { project_id: result.project_id, type: "agent.session.stepped", session_id: id, updated_graph_revision: result.updated_graph_revision });
    return result;
  };

  const getSession = (id: string) => {
    const session = agent.getSession(id);
    if (!session) throw new PlatformError("AGENT_NOT_FOUND", `Agent session '${id}' not found`, "Provide an existing session id.", 404);
    return responseContract(AgentSession, session);
  };
  const getMessages = async (req: FastifyRequest) => {
    const session = getSession((req.params as IdParams).id);
    return responseContract(AgentSessionMessagesResponse, { messages: (session.messages ?? []).map((message) => ({
      id: message.message_id,
      message_id: message.message_id,
      role: message.role,
      agent_role: message.agent_role,
      instance_id: message.instance_id,
      text: message.content,
      content: message.content,
      refs: message.refs ?? [],
      metadata: message.metadata ?? {},
      created_at: message.created_at,
    })) });
  };

  const getSessionRoute = async (req: FastifyRequest) => getSession((req.params as IdParams).id);
  const getBindings = async () => responseContract(AgentBindingsResponse, { bindings: agent.getBindings() });
  const updateBindings = async (req: FastifyRequest) => {
    const raw = req.body;
    const list = Array.isArray(raw) ? coerce(UpdateAgentBindingsInput, { bindings: raw }).bindings : coerce(UpdateAgentBindingsInput, parseBody(raw)).bindings;
    if (!Array.isArray(list)) {
      throw new PlatformError("VALIDATION_FAILED", "bindings must be an array", "Send a bindings array.", 400);
    }
    const bindings = list.map((item) => coerce(AgentBinding, item as Record<string, unknown>));
    return responseContract(AgentBindingsResponse, { bindings: agent.updateBindings(bindings) });
  };
  app.post("/agents/sessions", createSession);
  app.post("/api/agents/sessions", createSession);
  app.post("/agents/sessions/:id/step", stepSession);
  app.post("/api/agents/sessions/:id/step", stepSession);
  app.get("/agents/sessions/:id/messages", getMessages);
  app.get("/api/agents/sessions/:id/messages", getMessages);
  app.get("/agents/sessions/:id", getSessionRoute);
  app.get("/api/agents/sessions/:id", getSessionRoute);
  app.get("/agents/bindings", getBindings);
  app.get("/api/agents/bindings", getBindings);
  app.put("/agents/bindings", updateBindings);
  app.put("/api/agents/bindings", updateBindings);
}
