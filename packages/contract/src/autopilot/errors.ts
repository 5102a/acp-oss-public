/**
 * Error codes of the autopilot (PlatformError.code; the CLI keeps an unmapped server code as it is and exits 10, a code with an entry in EXIT_CODE gets its own exit code).
 * Section 10 and 11 of docs/plans/production-autopilot-20261111.md name where each one is raised. Phase 0 raises only AUTOPILOT_NOT_AVAILABLE.
 */
export const AUTOPILOT_ERROR_CODES = {
  /** Phase 0: the routes exist but the autopilot is not live yet (HTTP 501). */
  NOT_AVAILABLE: "AUTOPILOT_NOT_AVAILABLE",
  /** The same idempotency key came with a different request (409). */
  IDEMPOTENCY_CONFLICT: "AUTOPILOT_IDEMPOTENCY_CONFLICT",
  /** expected_revision is not the production's current revision (409). */
  REVISION_CONFLICT: "AUTOPILOT_REVISION_CONFLICT",
  /** The brief or the rate card changed between showing the estimate and confirming it (409). */
  ESTIMATE_CHANGED: "AUTOPILOT_ESTIMATE_CHANGED",
  /** The song already has an unfinished MV run of the same aspect (409); the fix points at the existing run. */
  MV_RUN_EXISTS: "AUTOPILOT_MV_RUN_EXISTS",
  /** A drama run is driven by an autopilot production: the SOP write routes refuse other callers (exit 24, next.command is `acp autopilot get <id>`). */
  OWNS_RUN: "AUTOPILOT_OWNS_RUN",
  /** The production is completed or failed: it never changes again (409). */
  PRODUCTION_FINAL: "AUTOPILOT_PRODUCTION_FINAL",
  /** The production does not exist (404). */
  NOT_FOUND: "AUTOPILOT_NOT_FOUND",
  /** No kind module (MV or drama) is installed for this brief (503). */
  KIND_UNAVAILABLE: "AUTOPILOT_KIND_UNAVAILABLE",
  /** The operation does not fit the production's state, e.g. pausing a draft, or a retry_round when nothing waits for one (409). */
  BAD_STATE: "AUTOPILOT_BAD_STATE",
  /** A raise may only raise: a total that is lower than the one in force is refused (422). */
  CAPS_CANNOT_SHRINK: "AUTOPILOT_CAPS_CANNOT_SHRINK",
  /** A raise whose totals equal the ones in force: nothing would change (409). */
  CAPS_UNCHANGED: "AUTOPILOT_CAPS_UNCHANGED",
  /** A raise or retry_round before the user confirmed the start (409). */
  NO_START_GRANT: "AUTOPILOT_NO_START_GRANT",
} as const;
export type AutopilotErrorCode = (typeof AUTOPILOT_ERROR_CODES)[keyof typeof AUTOPILOT_ERROR_CODES];
