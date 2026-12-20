import {
  AutopilotEstimate, AutopilotEventPage, AutopilotEventsQuery, AutopilotList, AutopilotListQuery, AutopilotProductionView, AutopilotRevisionInput, CreateAutopilotProductionInput,
  CreateAutopilotProductionResult, DriveAutopilotResult, EndAutopilotInput, EstimateAutopilotInput,
} from '@acp/contract/autopilot';

/**
 * The production autopilot (docs/plans/production-autopilot-20261111.md section 6): estimate a brief, create a production, read it, wake its driver, pause, resume, end.
 * The user's confirmation of the start (确认费用并开工, 加预算, 再来一轮) is a human-only route that only the web page sends, so it has no method here.
 * Phase 0 Runtimes answer every route with 501 AUTOPILOT_NOT_AVAILABLE; a Runtime older than that answers 404.
 * Every path is written out in its method: the CLI coverage check reads the request of each method from the source (scripts/check-general-cli-coverage.mjs).
 */
export function createAutopilotApi(
  requestSchema: <T>(schema: { parse(data: unknown): T }, method: string, path: string, body?: unknown) => Promise<T>,
) {
  return {
    /** POST /autopilot/estimates: what a brief would cost and the caps its start confirmation grants. Read only; an estimate, never a quote. */
    estimate(input: EstimateAutopilotInput): Promise<AutopilotEstimate> {
      return requestSchema(AutopilotEstimate, 'POST', '/autopilot/estimates', EstimateAutopilotInput.parse(input));
    },
    /** POST /autopilot/productions: a draft production. The same idempotency key and request return the same production (`reused`); only the user starts it, on the page. */
    create(input: CreateAutopilotProductionInput): Promise<CreateAutopilotProductionResult> {
      return requestSchema(CreateAutopilotProductionResult, 'POST', '/autopilot/productions', CreateAutopilotProductionInput.parse(input));
    },
    list(query: AutopilotListQuery = {}): Promise<AutopilotList> {
      const parsed = AutopilotListQuery.parse(query), params = new URLSearchParams();
      for (const [key, value] of Object.entries(parsed)) if (value !== undefined) params.set(key, String(value));
      return requestSchema(AutopilotList, 'GET', `/autopilot/productions${params.size ? `?${params}` : ''}`);
    },
    get(productionId: string): Promise<AutopilotProductionView> {
      return requestSchema(AutopilotProductionView, 'GET', `/autopilot/productions/${encodeURIComponent(productionId)}`);
    },
    /** The journal of a production after the last `seq` the caller saw. */
    events(productionId: string, query: AutopilotEventsQuery = {}): Promise<AutopilotEventPage> {
      const parsed = AutopilotEventsQuery.parse(query), params = new URLSearchParams();
      for (const [key, value] of Object.entries(parsed)) if (value !== undefined) params.set(key, String(value));
      return requestSchema(AutopilotEventPage, 'GET', `/autopilot/productions/${encodeURIComponent(productionId)}/events${params.size ? `?${params}` : ''}`);
    },
    /** Only wakes the driver of the production; it starts nothing the planner would not start anyway. */
    drive(productionId: string): Promise<DriveAutopilotResult> {
      return requestSchema(DriveAutopilotResult, 'POST', `/autopilot/productions/${encodeURIComponent(productionId)}/drive`, {});
    },
    pause(productionId: string, input: AutopilotRevisionInput): Promise<AutopilotProductionView> {
      return requestSchema(AutopilotProductionView, 'POST', `/autopilot/productions/${encodeURIComponent(productionId)}/pause`, AutopilotRevisionInput.parse(input));
    },
    resume(productionId: string, input: AutopilotRevisionInput): Promise<AutopilotProductionView> {
      return requestSchema(AutopilotProductionView, 'POST', `/autopilot/productions/${encodeURIComponent(productionId)}/resume`, AutopilotRevisionInput.parse(input));
    },
    /** Ends the production as failed(user_ended); needs the user's own words (the precedent is `mv close`). */
    end(productionId: string, input: EndAutopilotInput): Promise<AutopilotProductionView> {
      return requestSchema(AutopilotProductionView, 'POST', `/autopilot/productions/${encodeURIComponent(productionId)}/end`, EndAutopilotInput.parse(input));
    },
  };
}

export type AutopilotApi = ReturnType<typeof createAutopilotApi>;
