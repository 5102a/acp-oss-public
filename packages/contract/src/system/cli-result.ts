import { z } from 'zod';
import { EXIT_CLASSES, type ExitClass } from './exit-classes.ts';

/**
 * The result protocol every `acp` command shares (docs/cli-operations.md, "结果协议"): the fields a generic agent reads to learn whether the command is done,
 * waiting for the user, still running, in an unknown state, to be retried later, stopped at the paid gate, or failed - and what to run next.
 *
 * The CLI adds these fields to the JSON of every command in one place (packages/cli/src/result-protocol.ts); the family-specific fields stay as they were,
 * so the schema is open (passthrough). The class comes from the one exit-code table (exit-classes.ts): `exit_class === exitClassOf(exit_code)`.
 * `ok` is false only for the `failure` class (the MCP isError rule); done is `exit_class === 'ok'`.
 */

/** What to do about an error, in one word an agent can switch on. */
export const CLI_FIX_CODES = ['RERUN_SAME_COMMAND', 'CHECK_STATE_FIRST', 'FIX_INPUT', 'WAIT_FOR_USER', 'RECONCILE_READ_ONLY', 'CONTACT_OPERATOR'] as const;
export const CliFixCode = z.enum(CLI_FIX_CODES);
export type CliFixCode = z.infer<typeof CliFixCode>;

/** Who moves next. mv's older `cli` (run the command) and `none` (nothing left) are mapped to agent and system by the CLI; the original stays in `actor_raw`. */
export const CLI_ACTORS = ['agent', 'user', 'system'] as const;
export const CliActor = z.enum(CLI_ACTORS);
export type CliActor = z.infer<typeof CliActor>;

export const CliNext = z.object({
  actor: CliActor,
  /** A short name of the move (`wait_for_user`, `rerun_same_command`, `mv_prepare`, ...). */
  action: z.string(),
  /** The command to run, in the canonical `acp ...` form, or null when the move is not a command. */
  command: z.string().nullable(),
  /** `command` split into an argument array, without the `acp` word, ready for spawn; null when there is no command or it still holds a <placeholder>. */
  argv: z.array(z.string()).nullable(),
  detail: z.string().nullable(),
}).passthrough();
export type CliNext = z.infer<typeof CliNext>;

export const CliError = z.object({
  code: z.string(),
  message: z.string(),
  fix: z.string(),
  fix_code: CliFixCode.optional(),
  /** The Runtime request id of the failed call, when the error came from the Runtime. */
  request_id: z.string().optional(),
  /** Machine-readable detail of the error (for a rejected input: the fields and why). */
  details: z.unknown().optional(),
}).passthrough();
export type CliError = z.infer<typeof CliError>;

export const CliResultBase = z.object({
  ok: z.boolean(),
  exit_code: z.number().int().min(0).max(255),
  exit_class: z.enum(EXIT_CLASSES),
  state: z.string().optional(),
  error: CliError.nullable().optional(),
  /** An object for every command that returns one; a few read commands (music-create review-status, ...) keep their older plain-text `next`, which is advice, not a command. */
  next: z.union([CliNext, z.string()]).nullable().optional(),
}).passthrough();
export type CliResultBase = z.infer<typeof CliResultBase>;

/**
 * What the CLI adds to a command's own result. A family result schema that is `.strict()` (the run results of music / image / video workspaces) lists these so that its
 * `acp schema get` document still describes what the command prints: `ok` and `exit_class` at the top, `fix_code` / `request_id` / `details` in `error`, `action` / `argv` in `next`.
 * All optional: the same object is also what the command builds before the CLI decorates it.
 */
export const CliProtocolFields = { ok: z.boolean().optional(), exit_class: z.enum(EXIT_CLASSES).optional() } as const;
export const CliErrorProtocolFields = { fix_code: CliFixCode.optional(), request_id: z.string().optional(), details: z.unknown().optional() } as const;
export const CliNextProtocolFields = { action: z.string().optional(), argv: z.array(z.string()).nullable().optional(), actor_raw: z.string().optional() } as const;

/** The recovery of the error codes that are not decided by the exit code alone; every other `failure` falls back on it (2 fix the input, 10 contact the operator, 22 hand it to the user, anything else check the state first).
 * COMMAND_FAILED is the CLI's own code for a report that did not pass and carries no error of its own: the report says what is wrong. */
const FIX_CODE_BY_ERROR: Readonly<Record<string, CliFixCode>> = {
  VALIDATION_FAILED: 'FIX_INPUT', CREATIVE_NOT_FROZEN: 'FIX_INPUT', CREATIVE_MISMATCH: 'FIX_INPUT', GRAPH_INVALID: 'FIX_INPUT', PAUSE_MISSING_MATERIAL: 'FIX_INPUT', GRAPH_NOT_FOUND: 'FIX_INPUT', GRAPH_NODE_NOT_FOUND: 'FIX_INPUT',
  // A missing out-of-band credential is not a wrong input the agent can fix: only the user (or the operator) can provide it.
  HUMAN_ONLY: 'WAIT_FOR_USER', AGENT_POLICY_VIOLATION: 'WAIT_FOR_USER', CREDENTIAL_REQUIRED: 'WAIT_FOR_USER', AGENT_BLOCKED_HUMAN: 'WAIT_FOR_USER', PAUSE_BUDGET_EXCEEDED: 'WAIT_FOR_USER', PAUSE_BASELINE_LOCKED: 'WAIT_FOR_USER',
  INTERNAL_ERROR: 'CONTACT_OPERATOR', GENERATION_DISABLED_BY_POLICY: 'CONTACT_OPERATOR', COMFY_GEN_DISABLED: 'CONTACT_OPERATOR', AGENT_BUDGET_EXCEEDED: 'CONTACT_OPERATOR',
  COMMAND_FAILED: 'CHECK_STATE_FIRST', ADAPTER_UNAVAILABLE: 'CHECK_STATE_FIRST', RUNTIME_BUSY: 'CHECK_STATE_FIRST', TASK_NOT_FOUND: 'CHECK_STATE_FIRST', TASK_NOT_RUNNABLE: 'CHECK_STATE_FIRST', IDEMPOTENCY_CONFLICT: 'CHECK_STATE_FIRST', GRAPH_CONFLICT: 'CHECK_STATE_FIRST',
};

/**
 * The recovery class of a result, from its exit class (and, for a plain failure, the error code or exit code). Undefined for `ok`: nothing to recover from.
 * paid_gate: 27 waits for the user's confirmation of the quote; 28 and 29 (cap reached, safety stop) are read with `acp paid caps` first.
 */
export function fixCodeOf(input: { exitClass: ExitClass; exitCode?: number; code?: string }): CliFixCode | undefined {
  switch (input.exitClass) {
    case 'ok': return undefined;
    case 'waiting_user': return 'WAIT_FOR_USER';
    case 'in_progress': case 'retry_later': return 'RERUN_SAME_COMMAND';
    case 'unknown': return 'RECONCILE_READ_ONLY';
    case 'paid_gate': return input.exitCode === 27 ? 'WAIT_FOR_USER' : 'CHECK_STATE_FIRST';
    case 'failure': {
      const byCode = input.code !== undefined && Object.hasOwn(FIX_CODE_BY_ERROR, input.code) ? FIX_CODE_BY_ERROR[input.code] : undefined;
      if (byCode) return byCode;
      if (input.exitCode === 2) return 'FIX_INPUT';
      if (input.exitCode === 10) return 'CONTACT_OPERATOR';
      if (input.exitCode === 22) return 'WAIT_FOR_USER';
      return 'CHECK_STATE_FIRST';
    }
  }
}
