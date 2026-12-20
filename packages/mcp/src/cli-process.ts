import { execFile, spawn } from 'node:child_process';
import { createHash, randomBytes, type Hash } from 'node:crypto';
import { createWriteStream, mkdtempSync, type WriteStream } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CliResultBase, exitClassIsError, exitClassOf, fixCodeOf } from '@acp/contract/system';

/**
 * One id per MCP server process (`<pid>-<8 hex>`). It names the process's sandbox folder `<dataDir>/mcp-io/<instance>/` (packages/cli/src/mcp-sandbox.ts) and, with the owner pid,
 * tells a later sweep whether that folder still has a live owner.
 */
export const MCP_INSTANCE_ID = `${process.pid}-${randomBytes(4).toString('hex')}`;

/**
 * What marks a command line as coming through MCP: both execution paths (callCli's child and the in-process runCli of executor.ts) add exactly these variables to the environment they give
 * the CLI, after everything else, so a caller's own environment cannot unset or change them. Every MCP-only rule (path confinement, the service group's limits) is enforced by the CLI when
 * it sees the marker; a command typed in a shell has none and behaves as before.
 */
export function mcpMarkerEnv(): Record<string, string> {
  return { ACP_SURFACE: 'mcp', ACP_MCP_INSTANCE: MCP_INSTANCE_ID, ACP_MCP_OWNER_PID: String(process.pid) };
}

/** Default limit of a read command that is not a poll mode (ACP_MCP_READ_TIMEOUT_MS changes it); the others have none unless ACP_MCP_TOOL_TIMEOUT_MS sets one. */
export const DEFAULT_READ_TIMEOUT_MS = 120_000;
/** Default cap on the stdout one call keeps in memory (ACP_MCP_MAX_OUTPUT_BYTES changes it); beyond it the output goes to a file. */
export const DEFAULT_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;
/** What is kept of a child's stderr (it is only logged). */
const MAX_STDERR_BYTES = 1024 * 1024;

export type TimeoutKind = 'read' | 'long';

function envMilliseconds(env: NodeJS.ProcessEnv, name: string, allowOff: boolean): number | null | undefined {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') return undefined;
  if (allowOff && ['0', 'off'].includes(raw.trim().toLowerCase())) return null;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0 || value > 2_147_483_647) throw new Error(`${name} must be an integer from 1 to 2147483647${allowOff ? ' (or 0 / off for no limit)' : ''}`);
  return value;
}

/**
 * The time limit of one call, or null (no limit).
 * 'long' (job / resumable commands, poll modes, everything that writes): run/auto/mv/omp commands legitimately run for minutes and end with their own resumable exit codes, so there is
 *   no limit unless ACP_MCP_TOOL_TIMEOUT_MS sets one.
 * 'read' (a read command that is not a poll mode): ACP_MCP_READ_TIMEOUT_MS, else ACP_MCP_TOOL_TIMEOUT_MS, else DEFAULT_READ_TIMEOUT_MS; 0 or off lifts it.
 */
export function mcpToolTimeoutMs(env: NodeJS.ProcessEnv = process.env, kind: TimeoutKind = 'long'): number | null {
  const general = envMilliseconds(env, 'ACP_MCP_TOOL_TIMEOUT_MS', false);
  if (kind === 'long') return general ?? null;
  const read = envMilliseconds(env, 'ACP_MCP_READ_TIMEOUT_MS', true);
  return read !== undefined ? read : general !== undefined ? general : DEFAULT_READ_TIMEOUT_MS;
}

/** ACP_MCP_MAX_OUTPUT_BYTES, else DEFAULT_MAX_OUTPUT_BYTES. */
export function mcpMaxOutputBytes(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.ACP_MCP_MAX_OUTPUT_BYTES;
  if (raw === undefined || raw.trim() === '') return DEFAULT_MAX_OUTPUT_BYTES;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1024) throw new Error('ACP_MCP_MAX_OUTPUT_BYTES must be an integer of at least 1024');
  return value;
}

/**
 * MCP `isError` of one CLI exit, from the CLI's own exit-code classes (@acp/contract exit-classes, the table `acp help` prints): only `failure` is an error.
 * Success and every waiting state (21 waiting for the user, 24 in progress, 25 outcome unknown, 26 retry later, 27-29 paid gate) are results to act on:
 * an MCP client that sees isError may retry or abandon the call, which is exactly wrong for those.
 */
export function exitCodeIsError(exitCode: number): boolean {
  return exitClassIsError(exitClassOf(exitCode));
}

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);

/** The JSON a CLI call printed: the whole of stdout, else its last line (a poll mode prints NDJSON and ends with the result). Undefined when it is not JSON. */
export function parseCliJson(stdout: string): unknown {
  const text = stdout.trim();
  if (!text) return undefined;
  try { return JSON.parse(text); } catch { /* maybe NDJSON */ }
  const last = text.split('\n').filter(line => line.trim()).at(-1);
  try { return last === undefined ? undefined : JSON.parse(last); } catch { return undefined; }
}

/**
 * The exit code of a CLI call as the protocol states it (an integer from 0 to 255). A process that died abnormally after it printed its result (a Windows crash code such as
 * 0xC0000409 at exit, or no code at all after a signal) is read by the result it printed; with nothing usable printed it is an internal error (10).
 */
export function effectiveExitCode(processExitCode: number, stdout: string): number {
  const inRange = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 0 && (value as number) <= 255;
  if (inRange(processExitCode)) return processExitCode;
  const printed = parseCliJson(stdout);
  return isObject(printed) && inRange(printed.exit_code) ? printed.exit_code : 10;
}

/** A result in the protocol's shape for something the MCP adapter itself reports (a timeout, a CLI that printed nothing, a spawn error): the fields the CLI puts on every result. */
export function protocolResult(exitCode: number, error: { code: string; message: string; fix: string }, extra: Json = {}): Json {
  const exitClass = exitClassOf(exitCode), fixCode = fixCodeOf({ exitClass, exitCode, code: error.code });
  return { ok: exitClass !== 'failure', exit_code: exitCode, exit_class: exitClass, ...extra, code: error.code, message: error.message, fix: error.fix, error: { ...error, ...(fixCode ? { fix_code: fixCode } : {}) } };
}

/**
 * MCP `structuredContent` of one CLI call (docs/cli-operations.md, "结果协议"): the protocol fields every `acp` result carries, from the process exit code and the printed JSON.
 * An object result gives {ok, exit_code, exit_class, state?, error?, next?}; with `full` (a tool that registers the CliResultBase output schema) it is the whole object, since a client may read only this.
 * Anything else (a list, text) is {ok, exit_code, exit_class, result} with `full`, and nothing without it (the text content is the answer).
 */
export function structuredResult(exitCode: number, stdout: string, full = false, processExitCode: number = exitCode): Json | undefined {
  const exitClass = exitClassOf(exitCode), parsed = parseCliJson(stdout);
  // The raw code of a process that ended abnormally stays visible next to the protocol's own.
  const base = { ok: exitClass !== 'failure', exit_code: exitCode, exit_class: exitClass, ...(processExitCode !== exitCode ? { process_exit_code: processExitCode } : {}) };
  if (!isObject(parsed)) return full ? { ...base, result: parsed ?? null } : undefined;
  const protocol: Json = { ...base, ...(typeof parsed.ok === 'boolean' ? { ok: parsed.ok } : {}),
    ...(typeof parsed.state === 'string' ? { state: parsed.state } : {}),
    ...(isObject(parsed.error) ? { error: parsed.error } : {}), ...(parsed.next !== undefined && parsed.next !== null ? { next: parsed.next } : {}) };
  if (!full) return protocol;
  // A result of the family whose own `error` / `state` / `next` has another shape cannot sit at the top of a CliResultBase document: the protocol fields stay on top and the whole result moves under `result`.
  const merged = { ...parsed, ...protocol };
  return CliResultBase.safeParse(merged).success ? merged : { ...base, result: parsed };
}

/**
 * The result of a call whose stdout went past the cap (callCli wrote all of it to a file): the protocol fields from the process exit code, where the full output is and its hash.
 * The caller reads the file in slices instead of taking megabytes into its context.
 */
export function overflowResult(exitCode: number, overflow: { file: string; sha256: string; bytes: number }, maxBytes: number): Json {
  const exitClass = exitClassOf(exitCode);
  return { ok: exitClass !== 'failure', exit_code: exitCode, exit_class: exitClass, output_truncated: true, output_file: overflow.file, output_sha256: overflow.sha256, output_bytes: overflow.bytes,
    note: `The command printed ${overflow.bytes} bytes of stdout, more than the ${maxBytes}-byte limit (ACP_MCP_MAX_OUTPUT_BYTES), so the full output is in output_file (sha256 above) and is not repeated here. Read it in slices or with a JSON tool; or run the command again with narrower filters or --out. The exit code above is the CLI's own.` };
}

export interface CliCallConfig {
  script: string; cwd: string; baseUrl: string;
  /** Explicit limit in ms (null: none); otherwise the limit of `kind` from the environment. */
  timeoutMs?: number | null;
  /** 'read': a read command that is not a poll mode: default limit, and a timeout is a retry_later (nothing was written). Default 'long'. */
  kind?: TimeoutKind;
  /** Cap on the stdout kept in memory; default ACP_MCP_MAX_OUTPUT_BYTES or 8 MB. */
  maxOutputBytes?: number;
  /** Base environment of the child (default process.env); ACP_URL is set and the human / operator tokens are cleared on top of it. */
  env?: NodeJS.ProcessEnv;
}
export interface CliCallResult {
  exitCode: number; stdout: string; stderr: string;
  /** Set when stdout went past the cap: `stdout` is then empty and the whole output is this file. */
  overflow?: { file: string; sha256: string; bytes: number };
}

/**
 * What a call that outlived its limit returns, whichever executor ran it. A read (nothing was written) is retry_later (26): run it again. Anything else is unknown (25): the work may
 * have taken effect, so the caller reconciles read-only and never resubmits.
 */
export function timeoutCliResult(kind: TimeoutKind, timeoutMs: number | null, stderr: string): CliCallResult {
  return kind === 'read'
    ? { exitCode: 26, stdout: JSON.stringify(protocolResult(26, { code: 'MCP_READ_TIMEOUT', message: `Read command exceeded ${timeoutMs} ms`, fix: 'The command only reads: nothing was written. Run it again, or narrow it (filters, --out). ACP_MCP_READ_TIMEOUT_MS changes this limit (0 or off lifts it).' },
      { state: 'retry_later', next: { actor: 'agent', action: 'rerun_same_command', command: null, argv: null, detail: 'Run the same read command again.' } })), stderr }
    : { exitCode: 25, stdout: JSON.stringify(protocolResult(25, { code: 'MCP_TOOL_TIMEOUT', message: `CLI call exceeded ${timeoutMs} ms`, fix: 'Do not resubmit generation. Read the original task or receipt (acp workbench tasks, status/get) before resuming with its original idempotency key. ACP_MCP_TOOL_TIMEOUT_MS changes this wait limit.' },
      { state: 'unknown', next: { actor: 'agent', action: 'reconcile_read_only', command: 'acp workbench tasks', argv: ['workbench', 'tasks'], detail: 'Read the original task or receipt; do not resubmit.' } })), stderr };
}

export function callCli(argv: string[], body: unknown, config: CliCallConfig): Promise<CliCallResult> {
  const kind = config.kind ?? 'long';
  const timeoutMs = config.timeoutMs === undefined ? mcpToolTimeoutMs(process.env, kind) : config.timeoutMs;
  const maxBytes = config.maxOutputBytes ?? mcpMaxOutputBytes();
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', 'tsx', config.script, ...argv, ...(body === undefined ? [] : ['--input-file', '-'])], {
      cwd: config.cwd,
      // The MCP process never hands its own human or operator credential to a command: those decisions are the user's.
      env: { ...(config.env ?? process.env), ACP_URL: config.baseUrl, ACP_SOP_HUMAN_TOKEN: '', ACP_SOP_OPERATOR_TOKEN: '', ...mcpMarkerEnv() },
      stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32',
    });
    // Bytes are collected and decoded once at the end: a multi-byte character split across two chunks must not become U+FFFD, and a spilled output keeps its exact bytes.
    const out: Buffer[] = [], err: Buffer[] = [];
    let outBytes = 0, errBytes = 0, timedOut = false, spill: { file: string; stream: WriteStream; hash: Hash } | undefined;
    const stderrText = () => Buffer.concat(err).toString('utf8');
    const timeoutResult = (): CliCallResult => timeoutCliResult(kind, timeoutMs, stderrText());
    const finishTimeout = () => {
      child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy(); spill?.stream.destroy();
      resolve(timeoutResult());
    };
    const timer = timeoutMs === null ? undefined : setTimeout(() => {
      timedOut = true;
      if (!child.pid) { finishTimeout(); return; }
      // Stop only this MCP call's process tree; a Runtime/provider task may still be running.
      if (process.platform === 'win32') {
        // shortcut: Windows cannot address descendants after their root exits; use a job object if CLI commands intentionally detach workers.
        if (child.exitCode !== null || child.signalCode !== null) { finishTimeout(); return; }
        execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 5_000 }, () => { child.kill('SIGKILL'); finishTimeout(); });
      } else {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
        finishTimeout();
      }
    }, timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => {
      outBytes += chunk.length;
      if (spill) { spill.hash.update(chunk); spill.stream.write(chunk); return; }
      out.push(chunk);
      if (outBytes <= maxBytes) return;
      // Past the cap: everything so far and everything still to come goes to a file (path and sha256 are reported), and the memory is released.
      const file = join(mkdtempSync(join(tmpdir(), 'acp-mcp-')), 'stdout.txt'), stream = createWriteStream(file), hash = createHash('sha256');
      stream.on('error', error => { clearTimeout(timer); reject(error); });
      for (const held of out) { hash.update(held); stream.write(held); }
      out.length = 0; spill = { file, stream, hash };
    });
    child.stderr.on('data', (chunk: Buffer) => { if (errBytes < MAX_STDERR_BYTES) { err.push(chunk); errBytes += chunk.length; } });
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('close', exitCode => {
      clearTimeout(timer);
      if (timedOut) { resolve(timeoutResult()); return; }
      if (spill) {
        const { file, stream, hash } = spill;
        stream.end(() => resolve({ exitCode: exitCode ?? -1, stdout: '', stderr: stderrText(), overflow: { file, sha256: hash.digest('hex'), bytes: outBytes } }));
        return;
      }
      resolve({ exitCode: exitCode ?? -1, stdout: Buffer.concat(out).toString('utf8'), stderr: stderrText() });
    });
    child.stdin.on('error', error => { if (!timedOut && (error as NodeJS.ErrnoException).code !== 'EPIPE') reject(error); });
    child.stdin.end(body === undefined ? undefined : JSON.stringify(body));
  });
}
