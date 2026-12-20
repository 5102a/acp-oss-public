/**
 * The page's calls of the production autopilot (docs/plans/production-autopilot-20261111.md sections 6, 7.1 and 12): the estimate shown next to 「确认费用并开工」, creating the draft, the
 * user's own confirmation (the one human-only route: the dev server's /api proxy adds the human token to a request that comes from this page's own origin, so the page never holds or
 * forges it), reading a production, and waking its driver. Every answer is checked with the contract's schema like the other wizard reads.
 */
import {
  AutopilotEstimate, AutopilotList, AutopilotProductionView, ConfirmAutopilotResult, CreateAutopilotProductionResult, DriveAutopilotResult,
  type AutopilotBriefInput, type AutopilotCaps, type MvPreparationDecision,
} from "@acp/contract/autopilot";
import { SopWizardClient } from "../sop-wizard-client.ts";

export const ESTIMATE_CHANGED_CODE = "AUTOPILOT_ESTIMATE_CHANGED";
export const REVISION_CONFLICT_CODE = "AUTOPILOT_REVISION_CONFLICT";

const path = (id: string, tail = ""): string => `/autopilot/productions/${encodeURIComponent(id)}${tail}`;

export class AutopilotClient extends SopWizardClient {
  decideMvPreparation(productionId: string, input: MvPreparationDecision): Promise<AutopilotProductionView> {
    return this.request(AutopilotProductionView, path(productionId, "/mv-preparation-decisions"), input);
  }
  /** What the brief would cost and which caps its start confirmation grants. Read only: an estimate, never a quote. */
  estimate(brief: AutopilotBriefInput, signal?: AbortSignal): Promise<AutopilotEstimate> {
    return this.request(AutopilotEstimate, "/autopilot/estimates", { brief }, signal);
  }
  /** A draft production; the same idempotency key with the same brief returns the same production, so a double click or a retry makes one. */
  create(brief: AutopilotBriefInput, idempotencyKey: string, signal?: AbortSignal): Promise<CreateAutopilotProductionResult> {
    return this.request(CreateAutopilotProductionResult, "/autopilot/productions", { brief, idempotency_key: idempotencyKey, created_via: "page" }, signal);
  }
  /** 确认费用并开工: binds the estimate digest the user saw and the revision the page read (a changed estimate answers 409 AUTOPILOT_ESTIMATE_CHANGED). */
  confirmStart(productionId: string, estimateDigest: string, expectedRevision: number): Promise<ConfirmAutopilotResult> {
    return this.request(ConfirmAutopilotResult, path(productionId, "/confirmations"), { kind: "start", estimate_digest: estimateDigest, expected_revision: expectedRevision });
  }
  /** 加预算: the new totals, only up. */
  confirmRaise(productionId: string, estimateDigest: string, expectedRevision: number, caps: AutopilotCaps): Promise<ConfirmAutopilotResult> {
    return this.request(ConfirmAutopilotResult, path(productionId, "/confirmations"), { kind: "raise", estimate_digest: estimateDigest, expected_revision: expectedRevision, caps });
  }
  /** 再来一轮: one more round of one step. */
  confirmRetryRound(productionId: string, estimateDigest: string, expectedRevision: number, step: string): Promise<ConfirmAutopilotResult> {
    return this.request(ConfirmAutopilotResult, path(productionId, "/confirmations"), { kind: "retry_round", estimate_digest: estimateDigest, expected_revision: expectedRevision, step });
  }
  get(productionId: string, signal?: AbortSignal): Promise<AutopilotProductionView> {
    return this.request(AutopilotProductionView, path(productionId), undefined, signal);
  }
  list(signal?: AbortSignal): Promise<AutopilotList> {
    return this.request(AutopilotList, "/autopilot/productions?limit=200", undefined, signal);
  }
  /** 暂停: the driver stops starting new work; what is already running finishes. */
  pause(productionId: string, expectedRevision: number): Promise<AutopilotProductionView> {
    return this.request(AutopilotProductionView, path(productionId, "/pause"), { expected_revision: expectedRevision });
  }
  resume(productionId: string, expectedRevision: number): Promise<AutopilotProductionView> {
    return this.request(AutopilotProductionView, path(productionId, "/resume"), { expected_revision: expectedRevision });
  }
  /** 结束: the user's own words are required (the precedent is `mv close`). */
  end(productionId: string, userWords: string, expectedRevision: number): Promise<AutopilotProductionView> {
    return this.request(AutopilotProductionView, path(productionId, "/end"), { reason: "user_ended", user_words: userWords, expected_revision: expectedRevision });
  }
  /** 继续处理: only wakes the driver; it starts nothing the planner would not start anyway. */
  drive(productionId: string): Promise<DriveAutopilotResult> {
    return this.request(DriveAutopilotResult, path(productionId, "/drive"), {});
  }
}

export const defaultAutopilotClient = new AutopilotClient();
