import { z } from "zod";

/**
 * Stable, machine-readable error codes. The public surface MUST keep these
 * codes stable across versions; pairs with a human-readable `fix` hint so an
 * Agent can self-correct without human intervention.
 */
export const ErrorCode = z.enum([
  "VALIDATION_FAILED",
  "IDEMPOTENCY_CONFLICT",
  "TASK_NOT_FOUND",
  "TASK_NOT_RUNNABLE",
  "ADAPTER_UNAVAILABLE",
  "RUNTIME_BUSY",
  "GENERATION_DISABLED_BY_POLICY",
  "COMFY_GEN_DISABLED",
  "COMFY_UNAVAILABLE",
  "H3_OUTPUT_LATENT",
  "TTS_GPU_FAILED",
  "PAUSE_BUDGET_EXCEEDED",
  "PAUSE_MISSING_MATERIAL",
  "PAUSE_BASELINE_LOCKED",
  "GRAPH_CONFLICT",
  "GRAPH_INVALID",
  "GRAPH_NOT_FOUND",
  "GRAPH_NODE_NOT_FOUND",
  "SUBJECT_NOT_FOUND",
  "AGENT_BUDGET_EXCEEDED",
  "AGENT_BLOCKED_HUMAN",
  "AGENT_POLICY_VIOLATION",
  "AGENT_NOT_FOUND",
  "INTERNAL_ERROR",
  // Runtime drain mode refuses new work (HTTP 503); clients wait and retry.
  "RUNTIME_MAINTENANCE",
  // A cloud task whose automatic observation budget ran out: the original task is kept, nothing was resubmitted, a human-requested read-only reconcile may query it again.
  "PROVIDER_OBSERVATION_EXHAUSTED",
  // Song production (§1): the round already has its 3 successful renders, or a version of it is handed to the user; only a user reject opens a new round.
  "SONG_ROUND_RENDER_CAP",
  "SONG_ROUND_HANDED_OVER",
  // A render must use the song's latest creative freeze (reviewed and frozen brief + lyrics).
  "CREATIVE_NOT_FROZEN",
  "CREATIVE_MISMATCH",
  // A decision only the user can make on the web page (web-only credential missing or wrong).
  "HUMAN_ONLY",
  // The command needs a credential the caller does not have (ACP_SOP_OPERATOR_TOKEN or ACP_SOP_HUMAN_TOKEN is not set): the CLI refuses before any request; the fix says who can provide it.
  "CREDENTIAL_REQUIRED",
  // A command that was retired (`acp commands --full` lists them under `retired`): the fix names the replacement.
  "RETIRED_COMMAND",
  // The MCP surface only: a host path argument (or a path-like value in the request body) outside the places a caller may read or write, or one that is never a legitimate path (the CLI refuses before any request; exit 2, fix the input).
  "PATH_NOT_ALLOWED",
  // Image work (§4.1, §5.1): the work already has 12 successful images (counting those in flight); a hard limit, independent of the paid gate's audit/enforce mode (HTTP 409).
  "IMAGE_WORK_CAP",
  // Server-side paid submission gate (P2): no usable authorization, per-target cap reached, or a failure/unresolved-submission safety stop (HTTP 409).
  "PAID_AUTHORIZATION_REQUIRED",
  "PAID_CAP_EXCEEDED",
  "PAID_SAFETY_STOP",
  // Runtime-owned MV sidecar delivery keeps the established CLI refusal identity over HTTP/SDK.
  "MV_ATTACH_PATH",
  "MV_ATTACH_EXISTS",
  "MV_ATTACH_REQUEST",
  "MV_ATTACH_PROJECT",
  "MV_ATTACH_VERSION",
  "MV_ATTACH_PROPOSAL",
  "MV_ATTACH_ROOT",
  "MV_ATTACH_SLUG",
  "MV_ATTACH_COPY",
  "MV_ASSEMBLY_CHANGED",
  "MV_SONG_NOT_FINALIZED",
  "MV_RELEASE_NOT_FOUND",
  "MV_RELEASE_SONG_MISMATCH",
  "MV_RELEASE_CHANGED",
  // MV storyboard (docs/product-spec.md 3.3): the user's page edits are pending, the storyboard still has lip-sync warnings, or the agent's new storyboard did not apply the edits (HTTP 409).
  "MV_STORYBOARD_EDITS_PENDING",
  "MV_STORYBOARD_WARNINGS",
  "MV_STORYBOARD_EDITS_NOT_APPLIED",
]);
export type ErrorCode = z.infer<typeof ErrorCode>;

export const ErrorEnvelope = z.object({
  // Clients preserve codes introduced by a newer Runtime; producers may still validate with ErrorCode.
  code: z.string().min(1),
  message: z.string(),
  fix: z.string(),
  details: z.unknown().optional(),
  request_id: z.string().optional(),
});
export type ErrorEnvelope = z.infer<typeof ErrorEnvelope>;

export class PlatformError extends Error {
  readonly code: string;
  readonly fix: string;
  readonly httpStatus: number;
  /** The Runtime's `details` and `request_id` of the envelope this error was built from (see fromEnvelope); `declare` keeps them off errors that never had them. */
  declare readonly details?: unknown;
  declare readonly requestId?: string;

  constructor(code: string, message: string, fix: string, httpStatus = 400) {
    super(message);
    this.name = "PlatformError";
    this.code = code;
    this.fix = fix;
    this.httpStatus = httpStatus;
  }

  /** An error carrying the whole envelope a Runtime answered with: code, message and fix as always, plus `details` (which fields were rejected and why) and `request_id`. */
  static fromEnvelope(envelope: ErrorEnvelope, httpStatus: number): PlatformError {
    const error = new PlatformError(envelope.code, envelope.message, envelope.fix, httpStatus);
    if (envelope.details !== undefined) Object.defineProperty(error, "details", { value: envelope.details, enumerable: false, writable: true, configurable: true });
    if (envelope.request_id !== undefined) Object.defineProperty(error, "requestId", { value: envelope.request_id, enumerable: false, writable: true, configurable: true });
    return error;
  }

  toEnvelope(): ErrorEnvelope {
    return { code: this.code, message: this.message, fix: this.fix, ...(this.details !== undefined ? { details: this.details } : {}), ...(this.requestId !== undefined ? { request_id: this.requestId } : {}) };
  }
}
