import { z } from "zod";
import { CliActor, CliFixCode } from "./cli-result.ts";
import { EXIT_CLASSES, exitClassOf, type ExitClass } from "./exit-classes.ts";
import { DriveLeaseHolder } from "./leases.ts";

/**
 * Operation runs: which long-running `acp` operation is running right now, or how it ended (exit code and class, the next move), kept by the Runtime so any agent, shell or machine can read it
 * instead of each driver keeping only a local receipt. The CLI records one run for every command whose spec says `mode: "job"` (packages/cli/src/operation-run.ts): start before the command
 * executes, a heartbeat every 30 seconds while it runs, finish with the final result. Recording is best effort and never changes a command's result or exit code.
 * A run says what ran and how it ended; who may drive a flow is the drive lease's job (leases.ts), and a run records the lease id its process held.
 * Cooperative, like the leases: the Runtime is a single-user local service and any caller may write a run; the record is for reading what happened, not a security boundary.
 */
export const OPERATION_RUN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,95}$/;
export const OPERATION_RUN_MIN_TTL_SECONDS = 10;
export const OPERATION_RUN_MAX_TTL_SECONDS = 3600;
/**
 * A running run whose last heartbeat is older than its ttl is shown as `abandoned` (the Runtime's clock decides; the process died, was killed or lost its machine).
 * The CLI beats every 30 seconds; the default ttl is 300 because some commands block their process for minutes at a time (a local ffmpeg or Python step of up to 180 seconds holds the event loop,
 * so no beat leaves). A late heartbeat revives a run that already shows as abandoned.
 */
export const OPERATION_RUN_DEFAULT_TTL_SECONDS = 300;
export const OPERATION_RUN_LIST_DEFAULT_LIMIT = 50;
export const OPERATION_RUN_LIST_MAX_LIMIT = 200;
/** What one run keeps: argv words, the length of a word, the serialized size of the result summary. The Runtime enforces them, so every client is held to the same caps. */
export const OPERATION_RUN_MAX_ARGV_WORDS = 64;
export const OPERATION_RUN_MAX_ARGV_WORD_CHARS = 300;
export const OPERATION_RUN_MAX_RESULT_CHARS = 4000;

/** Terminal statuses of a run are the exit classes of the result protocol (`ok` is reported as `succeeded`, `failure` as `failed`); `running` is the live state; `abandoned` is computed on read. */
export const OPERATION_RUN_FINISHED_STATUSES = ["succeeded", "failed", "waiting_user", "in_progress", "unknown", "retry_later", "paid_gate"] as const;
export const OPERATION_RUN_STATUSES = ["running", "abandoned", ...OPERATION_RUN_FINISHED_STATUSES] as const;
export const OperationRunStatus = z.enum(OPERATION_RUN_STATUSES);
export type OperationRunStatus = z.infer<typeof OperationRunStatus>;
export type OperationRunFinishedStatus = (typeof OPERATION_RUN_FINISHED_STATUSES)[number];

export function operationRunStatusOf(exitClass: ExitClass): OperationRunFinishedStatus {
  return exitClass === "ok" ? "succeeded" : exitClass === "failure" ? "failed" : exitClass;
}

// ---- redaction ------------------------------------------------------------------------------------------------------------------------------------

/** Flags whose value must never be kept: tokens, secrets, credentials, cookies, passwords, keys, and the paid gate's confirm token. */
const SENSITIVE_WORDS = "token|secret|credential|cookie|passw(?:or)?d|authorization|bearer|api[-_]?key|private[-_]?key";
const SENSITIVE_NAME = new RegExp(`(?:${SENSITIVE_WORDS})|^confirm$`, "i");
const REDACTED = "<redacted>";
const FLAG = /^(--?)([A-Za-z][\w-]*)(?:=([\s\S]*))?$/;

const QUERY_PARAM = new RegExp("([?&;])((?:[A-Za-z0-9_.-]*(?:" + SENSITIVE_WORDS + ")[A-Za-z0-9_.-]*)|confirm)=[^&\\s\"']*", "gi");

/** URL userinfo (`//user:pass@`) and sensitive query parameters inside any text. */
export function redactOperationText(text: string): string {
  return text
    .replace(/(\/\/)[^\s/@]+:[^\s/@]*@/g, `$1${REDACTED}@`)
    .replace(QUERY_PARAM, `$1$2=${REDACTED}`);
}

const cap = (text: string, chars: number): string => (text.length > chars ? `${text.slice(0, chars - 1)}…` : text);

/**
 * The argv of a run as it is kept: the value of every token / secret / credential / cookie / password / key / confirm flag is replaced by `<redacted>` (`--flag value` and `--flag=value`), URL userinfo
 * and sensitive query parameters are masked, a word is cut at 300 characters and at most 64 words are kept (the rest is counted in a last word `…(+N)`). Pure: the same function runs in the CLI
 * before a start is sent and in the Runtime before it is stored.
 */
export function redactOperationArgv(argv: readonly string[]): string[] {
  const out: string[] = [];
  for (let index = 0; index < argv.length; index++) {
    const word = argv[index]!;
    const flag = FLAG.exec(word);
    if (flag && SENSITIVE_NAME.test(flag[2]!)) {
      if (flag[3] !== undefined) { out.push(`${flag[1]}${flag[2]}=${REDACTED}`); continue; }
      out.push(word);
      const next = argv[index + 1];
      if (next !== undefined && !next.startsWith("-")) { out.push(REDACTED); index++; }
      continue;
    }
    out.push(redactOperationText(word));
  }
  const kept = out.slice(0, OPERATION_RUN_MAX_ARGV_WORDS).map(word => cap(word, OPERATION_RUN_MAX_ARGV_WORD_CHARS));
  if (out.length > OPERATION_RUN_MAX_ARGV_WORDS) kept[OPERATION_RUN_MAX_ARGV_WORDS - 1] = `…(+${out.length - OPERATION_RUN_MAX_ARGV_WORDS + 1})`;
  return kept;
}

/** `--flag value`, `--flag=value` and `--flag "quoted value"` inside a command line. */
const COMMAND_FLAG = /(--?[A-Za-z][\w-]*)(=|\s+)("(?:[^"\\]|\\.)*"|'[^']*'|\S+)/g;
/** A command line as the result protocol prints it (`acp mv auto ... --confirm "<token>"`): the value of every sensitive flag is replaced, as redactOperationArgv does for an argv. */
export function redactOperationCommandLine(command: string): string {
  return redactOperationText(command).replace(COMMAND_FLAG, (whole: string, flag: string, glue: string) => (SENSITIVE_NAME.test(flag.replace(/^--?/, "")) ? `${flag}${glue.includes("=") ? "=" : " "}${REDACTED}` : whole));
}

/** The keys whose value a result summary never keeps (`confirm_token`, `access_token`, `cookie`, ...). */
const SENSITIVE_KEY = new RegExp("(?:" + SENSITIVE_WORDS + ")|^confirm(?:[_-]|$)", "i");
/** A result summary as it is kept: the value under a sensitive key is replaced and every string passes redactOperationCommandLine (URL credentials, token query parameters, sensitive flag values). Returns a new object. */
export function redactOperationResult(result: Record<string, unknown>): Record<string, unknown> {
  const walk = (value: unknown): unknown => {
    if (typeof value === "string") return redactOperationCommandLine(value);
    if (Array.isArray(value)) return value.map(walk);
    if (value !== null && typeof value === "object") {
      return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, inner]) => [key, SENSITIVE_KEY.test(key) && inner !== null && inner !== undefined ? REDACTED : walk(inner)]));
    }
    return value;
  };
  return walk(result) as Record<string, unknown>;
}

// ---- shapes ---------------------------------------------------------------------------------------------------------------------------------------

const iso = z.string().min(1);
const ttl = z.number().int().min(OPERATION_RUN_MIN_TTL_SECONDS).max(OPERATION_RUN_MAX_TTL_SECONDS);
const runId = z.string().regex(OPERATION_RUN_ID_PATTERN, "run_id 为 8-96 位字母、数字或 . _ : -，以字母或数字开头");
const text = (max: number) => z.string().trim().min(1).max(max);
const exitCode = z.number().int().min(0).max(255);
/** A small summary of the result: scalar fields only, serialized at most 4000 characters. */
const summary = z.record(z.string(), z.unknown()).refine(value => JSON.stringify(value).length <= OPERATION_RUN_MAX_RESULT_CHARS, `result 序列化后不超过 ${OPERATION_RUN_MAX_RESULT_CHARS} 字符`);

/** The move a finished run names (the result protocol's `next`, without the argv). */
export const OperationRunNext = z.object({
  actor: CliActor.nullable(), action: z.string().max(120).nullable(), command: z.string().max(2000).nullable(), detail: z.string().max(500).nullable(),
}).strict();
export type OperationRunNext = z.infer<typeof OperationRunNext>;

/** One run as the read routes show it. */
export const OperationRun = z.object({
  run_id: z.string().min(1),
  /** `<group> <sub>` of the command, e.g. `music-workspace auto`. */
  command: z.string().min(1),
  /** The invocation, redacted and capped (see redactOperationArgv). */
  argv: z.array(z.string()),
  /** The song / run / project the command works on (the `--song` flag or the first positional id), when it names one. */
  subject: z.string().nullable(),
  /** Who runs it: ACP_LEASE_HOLDER, else `<user>@<host>#<pid>` (the label the drive lease uses). */
  holder: DriveLeaseHolder,
  host: z.string().min(1),
  pid: z.number().int().nullable(),
  /** The drive lease the process held while it ran (`acp leases get <scope>` says whether it still does); null when it took none. */
  lease_id: z.string().nullable(),
  status: OperationRunStatus,
  ttl_seconds: ttl,
  exit_code: exitCode.nullable(),
  exit_class: z.enum(EXIT_CLASSES).nullable(),
  error_code: z.string().nullable(),
  fix_code: CliFixCode.nullable(),
  next: OperationRunNext.nullable(),
  /** A small capped summary of the final result; null while it runs. */
  result: z.record(z.string(), z.unknown()).nullable(),
  started_at: iso, heartbeat_at: iso, finished_at: iso.nullable(),
}).strict();
export type OperationRun = z.infer<typeof OperationRun>;

/**
 * `POST /operation-runs`. `run_id` is chosen by the client: sending the same start again (a retry) answers the same row, never a second one; the same id with a different command, argv, holder or host is
 * IDEMPOTENCY_CONFLICT. Without a `run_id` the Runtime assigns one and every call is a new run.
 */
export const StartOperationRunInput = z.object({
  run_id: runId.optional(),
  command: text(200),
  argv: z.array(z.string().max(4000)).max(512).default([]),
  subject: text(200).nullable().optional(),
  holder: DriveLeaseHolder,
  host: text(200),
  pid: z.number().int().min(0).nullable().optional(),
  lease_id: text(200).nullable().optional(),
  ttl_seconds: ttl.default(OPERATION_RUN_DEFAULT_TTL_SECONDS),
}).strict();
export type StartOperationRunInput = z.input<typeof StartOperationRunInput>;

/** `POST /operation-runs/:id/heartbeat`: keeps the run `running` for another ttl; `lease_id` attaches the drive lease the process took after it started. A finished run is returned as it is. */
export const HeartbeatOperationRunInput = z.object({ lease_id: text(200).nullable().optional(), ttl_seconds: ttl.optional() }).strict();
export type HeartbeatOperationRunInput = z.infer<typeof HeartbeatOperationRunInput>;

/** `POST /operation-runs/:id/finish`: the final result of the command. `exit_class` must be the class of `exit_code` (exit-classes.ts). The first finish wins: finishing a finished run returns it unchanged. */
export const FinishOperationRunInput = z.object({
  exit_code: exitCode,
  exit_class: z.enum(EXIT_CLASSES),
  error_code: text(120).nullable().optional(),
  fix_code: CliFixCode.nullable().optional(),
  next: OperationRunNext.nullable().optional(),
  result: summary.nullable().optional(),
  lease_id: text(200).nullable().optional(),
}).strict().superRefine((value, ctx) => {
  if (exitClassOf(value.exit_code) !== value.exit_class) ctx.addIssue({ code: "custom", path: ["exit_class"], message: `退出码 ${value.exit_code} 的 class 是 ${exitClassOf(value.exit_code)}，不是 ${value.exit_class}` });
});
export type FinishOperationRunInput = z.input<typeof FinishOperationRunInput>;

/**
 * `GET /operation-runs`: newest first. `status=abandoned` and `status=running` split the runs that have no result yet by their heartbeat. `command` is one command (`music-workspace auto`) or a group
 * (`music-workspace`); `since` keeps the runs started at or after that instant.
 */
export const OperationRunListQuery = z.object({
  status: OperationRunStatus.optional(),
  command: text(200).optional(),
  subject: text(200).optional(),
  holder: text(160).optional(),
  since: z.string().trim().min(1).refine(value => !Number.isNaN(Date.parse(value)), "since 须是 ISO 时间").optional(),
  limit: z.coerce.number().int().min(1).max(OPERATION_RUN_LIST_MAX_LIMIT).optional(),
}).strict();
export type OperationRunListQuery = z.input<typeof OperationRunListQuery>;
export const OperationRunListResponse = z.object({ runs: z.array(OperationRun) }).strict();
export type OperationRunListResponse = z.infer<typeof OperationRunListResponse>;
