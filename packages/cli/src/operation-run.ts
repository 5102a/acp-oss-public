/** Operation runs (docs/cli-operations.md, "操作运行"): the one place that records the long `acp` operations in the Runtime, so any agent, shell or machine can see what is running or how it ended.
 * Every command whose spec says `mode: job` (and is not a read, a dry run or a `service` command) starts a run before it executes, sends a heartbeat every 30 seconds while it runs, and
 * finishes the run with the final result the command printed (exit code and class, error code, next move, a small summary). index.ts calls `beginOperationRun` once and the emit function
 * calls `finish`; no command knows about it. The lease id of a drive lease the process takes (music-workspace auto, mv auto) is attached through drive-lease.ts's observer.
 * Recording is best effort and must never change a command: it never throws, never retries, never writes to stdout, and every request has a short deadline. A Runtime that is unreachable or
 * lacks the routes (an older version) means the command runs as it always did and one line on stderr says it is not recorded. ACP_OPERATION_RUNS=0 turns recording off. */
import { hostname } from 'node:os';
import { randomUUID } from 'node:crypto';
import { ZodError } from 'zod';
import { CLI_FIX_CODES, PlatformError, exitClassOf, redactOperationArgv, redactOperationCommandLine, redactOperationResult, redactOperationText, type FinishOperationRunInput, type HeartbeatOperationRunInput, type OperationRun, type OperationRunNext, type StartOperationRunInput } from '@acp/contract';
import type { CommandSpec } from './command-spec.ts';
import { driveHolder, observeDriveLeases } from './drive-lease.ts';
import { failFastRuntimeApi } from './runtime-client.ts';
import { isNetworkError } from './runtime-retry.ts';

/** The SDK methods recording needs (`api.system`). Anything that lacks them (a stand-in client, an older SDK) counts as "no recording". */
export interface OperationRunApi {
  startOperationRun(input: StartOperationRunInput): Promise<OperationRun>;
  heartbeatOperationRun(runId: string, input?: HeartbeatOperationRunInput): Promise<OperationRun>;
  finishOperationRun(runId: string, input: FinishOperationRunInput): Promise<OperationRun>;
}
export const OPERATION_RUN_HEARTBEAT_MS = 30_000;
/** The deadline of every recording request: a Runtime that does not answer in this time is treated as not recording. */
export const OPERATION_RUN_TIMEOUT_MS = 1500;
/** Commands of these groups are never recorded: `service` manages the Runtime itself (it may be down, draining or restarting while the command runs). */
const UNRECORDED_GROUPS: ReadonlySet<string> = new Set(['service']);

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
const cap = (text: string, chars: number): string => (text.length > chars ? `${text.slice(0, chars - 1)}…` : text);

/** ACP_OPERATION_RUNS=0 (also off, false, no) turns recording off; anything else, or unset, leaves it on. */
export const operationRunsEnabled = (env: NodeJS.ProcessEnv = process.env): boolean => !/^(0|off|false|no)$/i.test((env.ACP_OPERATION_RUNS ?? '').trim());

export interface OperationRunInvocation {
  /** `group sub` of the command. */
  key: string;
  spec: Pick<CommandSpec, 'mode' | 'effect'> | undefined;
  /** The arguments the process was started with (without `acp`); they are redacted before they leave. */
  argv: readonly string[];
  positional: readonly string[];
  flags: Readonly<Record<string, string | boolean>>;
  baseUrl: string;
}

/** Whether a command is recorded: a `job` command that does something (not a read: a poll is not an operation), is not a dry run and is not a `service` command. */
export function operationRunWanted(invocation: Pick<OperationRunInvocation, 'key' | 'spec' | 'flags'>, env: NodeJS.ProcessEnv = process.env): boolean {
  const { spec, key, flags } = invocation;
  if (!operationRunsEnabled(env) || !spec || spec.mode !== 'job' || spec.effect === 'read' || flags['dry-run'] === true) return false;
  return !UNRECORDED_GROUPS.has(key.split(' ')[0] ?? '');
}

const ID_LIKE = /^[A-Za-z0-9][A-Za-z0-9._:@#-]{0,199}$/;
/** What the command works on: the `--song` / `--run-id` / `--project` flag, else the first positional, when it is an id (a path or free text is never kept). */
export function operationRunSubject(positional: readonly string[], flags: Readonly<Record<string, string | boolean>>): string | null {
  for (const name of ['song', 'song-id', 'run-id', 'project', 'project-id']) { const value = flags[name]; if (typeof value === 'string' && ID_LIKE.test(value)) return value; }
  const first = positional[0];
  return first !== undefined && ID_LIKE.test(first) ? first : null;
}

const scalar = (value: unknown): value is string | number | boolean | null => value === null || ['string', 'number', 'boolean'].includes(typeof value);
const RESULT_SKIP: ReadonlySet<string> = new Set(['ok', 'exit_code', 'exit_code_raw', 'exit_class', 'next', 'error', 'streaming']);
const scalars = (source: Json, limit: number): Json => {
  const out: Json = {};
  for (const [key, value] of Object.entries(source)) {
    if (Object.keys(out).length >= limit) break;
    if (scalar(value)) out[key] = typeof value === 'string' ? cap(redactOperationText(value), 200) : value;
  }
  return out;
};

/** The small summary a run keeps of the final result: its scalar top-level fields (state, schema, message, ...), the scalar fields of a `summary` object, and the error message; never lists, paths of files or bodies. At most ~3500 characters. */
export function summarizeOperationResult(result: unknown): Json | null {
  if (!isObject(result)) return null;
  const out: Json = scalars(Object.fromEntries(Object.entries(result).filter(([key]) => !RESULT_SKIP.has(key))), 20);
  if (isObject(result.summary)) { const inner = scalars(result.summary, 20); if (Object.keys(inner).length) out.summary = inner; }
  if (isObject(result.error) && typeof result.error.message === 'string') out.error_message = cap(redactOperationText(result.error.message), 300);
  for (const key of Object.keys(out).reverse()) { if (JSON.stringify(out).length <= 3500) break; delete out[key]; }
  return Object.keys(out).length ? redactOperationResult(out) : null;
}

const ACTORS: ReadonlySet<string> = new Set(['agent', 'user', 'system']);
function nextOf(result: Json): OperationRunNext | null {
  const next = result.next;
  if (typeof next === 'string') return { actor: null, action: null, command: null, detail: cap(redactOperationCommandLine(next), 500) };
  if (!isObject(next)) return null;
  const text = (value: unknown, chars: number): string | null => typeof value === 'string' && value ? cap(redactOperationCommandLine(value), chars) : null;
  return { actor: typeof next.actor === 'string' && ACTORS.has(next.actor) ? next.actor as OperationRunNext['actor'] : null, action: text(next.action, 120), command: text(next.command, 2000), detail: text(next.detail, 500) };
}

/** The finish request of a result printed by the emit function (a result the protocol has finalized); a value that is not a result object only has its exit code. */
export function finishInputOf(result: unknown, exitCode: number | undefined, leaseId: string | null, processExitCode: number | string | null | undefined = process.exitCode): FinishOperationRunInput {
  const object = isObject(result) ? result : undefined;
  const candidates = [object?.exit_code, exitCode, processExitCode, 0];
  const code = candidates.find((value): value is number => Number.isInteger(value) && (value as number) >= 0 && (value as number) <= 255) ?? 0;
  const error = object && isObject(object.error) ? object.error : undefined;
  const errorCode = error && typeof error.code === 'string' && error.code ? cap(error.code, 120) : null;
  const fixCode = error && typeof error.fix_code === 'string' && (CLI_FIX_CODES as readonly string[]).includes(error.fix_code) ? error.fix_code as FinishOperationRunInput['fix_code'] : null;
  return { exit_code: code, exit_class: exitClassOf(code), error_code: errorCode, fix_code: fixCode, next: object ? nextOf(object) : null, result: summarizeOperationResult(result), ...(leaseId ? { lease_id: leaseId } : {}) };
}

/** The Runtime answers an unknown route with 404 (an older Runtime), or says the table is missing (a database before migration 73). */
export const operationRunsUnsupported = (error: unknown): boolean => error instanceof PlatformError && (error.httpStatus === 404 || (error.code === 'ADAPTER_UNAVAILABLE' && /operation_runs/.test(error.message)));

export interface OperationRunRecorder {
  readonly runId: string;
  /** Finishes the run with what the command printed. Once only (the first call wins); never throws. */
  finish(result: unknown, exitCode?: number): Promise<void>;
  readonly finished: boolean;
}
export interface OperationRunOptions {
  env?: NodeJS.ProcessEnv;
  api?: Partial<OperationRunApi>;
  timeoutMs?: number;
  heartbeatMs?: number;
  /** One line to stderr by default. */
  warn?: (line: Record<string, unknown>) => void;
  holder?: string; host?: string; pid?: number; newRunId?: () => string;
  /** The process-end safety net: runs `handler` when the process has nothing left to do and the run was never finished (a command that printed no result). Default: process `beforeExit`. Returns the remover. */
  onProcessEnd?: (handler: () => void) => () => void;
}

const defaultProcessEnd = (handler: () => void): (() => void) => { process.once('beforeExit', handler); return () => { process.removeListener('beforeExit', handler); }; };

/**
 * Starts the run of a command (when it is recorded) and returns its recorder, or null: not recorded, recording off, no Runtime to take it. Never throws and never prints to stdout.
 * Waits for the start request, at most `timeoutMs`: the run exists before the command executes.
 */
export async function beginOperationRun(invocation: OperationRunInvocation, options: OperationRunOptions = {}): Promise<OperationRunRecorder | null> {
  try {
    const env = options.env ?? process.env;
    if (!operationRunWanted(invocation, env)) return null;
    const timeoutMs = options.timeoutMs ?? OPERATION_RUN_TIMEOUT_MS;
    const api = (options.api ?? failFastRuntimeApi(invocation.baseUrl, timeoutMs).system) as Partial<OperationRunApi>;
    if (typeof api.startOperationRun !== 'function' || typeof api.heartbeatOperationRun !== 'function' || typeof api.finishOperationRun !== 'function') return null;
    const client = api as OperationRunApi;
    const warn = options.warn ?? ((line: Record<string, unknown>) => { process.stderr.write(JSON.stringify(line) + '\n'); });
    let warned = false;
    const say = (reason: string, warning: string): void => { if (warned) return; warned = true; try { warn({ operation_run: 'not_recorded', reason, warning }); } catch { /* a warning must not matter */ } };
    const unsupported = (): void => say('unsupported', 'Runtime 没有操作运行记录路由（旧版本）：这次运行不会出现在 acp runs 里；命令照常执行。');
    const failed = (error: unknown): void => { if (operationRunsUnsupported(error)) unsupported(); else say(isNetworkError(error) ? 'unreachable' : 'failed', `记录这次运行失败（${cap(error instanceof Error ? error.message : String(error), 120)}）：命令照常执行，这次运行不会出现在 acp runs 里；ACP_OPERATION_RUNS=0 关闭记录。`); };

    const runId = (options.newRunId ?? (() => `oprun_${randomUUID()}`))();
    const holder = options.holder ?? driveHolder(env);
    const argv = redactOperationArgv(invocation.argv);
    try {
      await client.startOperationRun({ run_id: runId, command: invocation.key, argv, subject: operationRunSubject(invocation.positional, invocation.flags), holder, host: cap(options.host ?? hostname(), 200), pid: options.pid ?? process.pid });
    } catch (error) { failed(error); return null; }

    let leaseId: string | null = null, done = false, beating = false;
    // A timer callback must never throw: a heartbeat that cannot be built or sent is skipped, the next one tries again.
    const beat = (): void => {
      if (done || beating) return;
      beating = true;
      try { Promise.resolve(client.heartbeatOperationRun(runId, leaseId ? { lease_id: leaseId } : {})).catch(() => undefined).finally(() => { beating = false; }); } catch { beating = false; }
    };
    const timer = setInterval(beat, options.heartbeatMs ?? OPERATION_RUN_HEARTBEAT_MS);
    timer.unref();
    // The lease a driver takes after the run started: attach it at once, so `acp runs get` shows it while the command runs.
    const unobserve = observeDriveLeases(lease => { leaseId = lease.lease_id; beat(); });
    let removeProcessEnd = (): void => undefined;
    const recorder: OperationRunRecorder = {
      runId,
      get finished() { return done; },
      async finish(result, exitCode) {
        if (done) return;
        done = true; clearInterval(timer); unobserve(); removeProcessEnd();
        try {
          const input = finishInputOf(result, exitCode, leaseId);
          try { await client.finishOperationRun(runId, input); }
          // A summary or next move the contract refuses (here or in the Runtime) must not leave the run without its exit code: send the exit code and class alone. This is not a retry of a request that failed to arrive.
          catch (error) {
            if (!(error instanceof ZodError) && !(error instanceof PlatformError && error.code === 'VALIDATION_FAILED')) throw error;
            await client.finishOperationRun(runId, { exit_code: input.exit_code, exit_class: input.exit_class, ...(leaseId ? { lease_id: leaseId } : {}) });
          }
        } catch (error) { failed(error); }
      },
    };
    removeProcessEnd = (options.onProcessEnd ?? defaultProcessEnd)(() => { void recorder.finish(undefined, undefined); });
    return recorder;
  } catch { return null; }
}
