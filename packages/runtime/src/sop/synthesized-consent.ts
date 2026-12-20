import type { SopPaidConsent } from "@acp/contract";

/**
 * What the SOP paid-consent gate and the RunningHub budget ledger take from the autopilot (docs/plans/production-autopilot-20261111.md section 7.3, point 4).
 * The operator's `sop/paid-consent.json` is the consent of a SOP project; for a project that an autopilot production drives, and that the file does not list, the user's start
 * confirmation on the page stands in for it. The shapes live here so that `sop/` and `bootstrap/` never import the autopilot: the autopilot implements them (features/autopilot/grants.ts).
 */
export type SopConsentRecord = SopPaidConsent["projects"][number];

export interface SopConsentFallback {
  /**
   * A consent built from the user's confirmation, or null when there is none. `sopRunId`: undefined = any run of the project (display, the project-level check); a run id = only that run of the
   * production (the user confirmed the production's own run); null = a call that no SOP run owns, which no confirmation covers.
   */
  consentFor(projectId: string, sopRunId?: string | null): SopConsentRecord | null;
}

/** The user's raise of a production's coin ceiling reaches the ledger account in the same transaction as the raise grant. */
export interface SopBudgetCeilingPort {
  /** Moves the ceiling of the project's existing budget account up to the consent now in force. Never changes whose consent the account holds. */
  raiseAutopilotCeiling(projectId: string): void;
  /**
   * Read only (no reconcile, no write): what the project's budget account has spent and has left, in RH coins. The page shows `spent` (review2 finding 5) and a cloud stage compares
   * `available` with the stage's upper estimate before it submits anything (review2 finding 2). null when there is no readable account yet.
   */
  budgetOf?(projectId: string): SopBudgetSnapshot | null;
}

export interface SopBudgetSnapshot { ceiling_rh_coins: number; spent_rh_coins: number; available_rh_coins: number }
