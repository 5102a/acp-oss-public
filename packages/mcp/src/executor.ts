import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { machineNetwork } from '@acp/contract/system';
import { callCli, mcpMarkerEnv, mcpMaxOutputBytes, mcpToolTimeoutMs, protocolResult, timeoutCliResult, type CliCallResult, type TimeoutKind } from './cli-process.ts';
import { commandKeyOfArgv, isLongCall, type McpCommand } from './catalog-tools.ts';

/**
 * How the MCP server runs one `acp` command: in a new `node --import tsx` process (callCli, the original way) or inside this process (runCli of the CLI's run-cli.ts).
 * A process costs a tsx cold start and a fresh load of the whole CLI on every call (seconds); a call inside this process costs the command itself (milliseconds).
 * What decides, per call, from the catalog entry of the command (decide below):
 *   in-process  a command that only reads (effect read), answers at once (mode sync, not resumable, not a poll mode), goes through the Runtime's HTTP API (locality remote_ok), and does not
 *               report on the process it runs in (doctor, whoami). A timeout cannot kill in-process work, which is acceptable exactly here: a read has written nothing, so the call reports
 *               retry_later (26) the same way a killed child does and the work is dropped.
 *   subprocess  everything else: job and resumable commands, poll modes (--watch, --until-change), every write, paid and external-model command, the commands that work on this machine
 *               (runtime_host: they spawn ffmpeg, python and other heavy children), and anything that could end the process or print on its own.
 * ACP_MCP_EXECUTOR = subprocess | inprocess | auto (default) overrides it for diagnosis: `subprocess` never runs in-process; `inprocess` runs the same commands in-process but refuses to fall
 * back when the in-process route is unavailable (the call then fails with INTERNAL_ERROR instead of silently being slow); `auto` falls back to the subprocess and says why once on stderr.
 */
export type ExecutorMode = 'auto' | 'inprocess' | 'subprocess';
export const EXECUTOR_MODES: readonly ExecutorMode[] = ['auto', 'inprocess', 'subprocess'];

/** ACP_MCP_EXECUTOR: auto when unset; anything but the three modes is refused. */
export function executorModeFromEnv(env: NodeJS.ProcessEnv = process.env): ExecutorMode {
  const raw = env.ACP_MCP_EXECUTOR?.trim().toLowerCase();
  if (raw === undefined || raw === '') return 'auto';
  const mode = EXECUTOR_MODES.find(candidate => candidate === raw);
  if (!mode) throw new Error(`ACP_MCP_EXECUTOR must be one of ${EXECUTOR_MODES.join(' | ')} (got ${JSON.stringify(env.ACP_MCP_EXECUTOR)})`);
  return mode;
}

/** Commands that report on the process they run in (its credentials, its launcher, its node): their answer would describe the MCP server, not what `acp` says, so they stay on the subprocess. */
export const PROCESS_BOUND_COMMANDS: ReadonlySet<string> = new Set(['doctor', 'whoami']);

/** The part of the CLI's `CliIo` (run-cli.ts) the executor fills in; this package never imports the CLI's source, so the shape is repeated here and run-cli.ts is loaded by path. */
export interface RunCliIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  setExitCode: (code: number) => void;
  readStdin: () => string;
  stdinIsTTY: boolean;
  env: NodeJS.ProcessEnv;
  hosted: boolean;
}
export type RunCliFunction = (argv: readonly string[], io: RunCliIo) => Promise<void>;

export interface ExecRequest {
  argv: string[];
  /** The JSON body: handed to the command as `--input-file -` on stdin. */
  body?: unknown;
  /** 'read': a read command that is not a poll mode: it has the read time limit. */
  kind: TimeoutKind;
}
export type ExecutedIn = 'inprocess' | 'subprocess';
export interface ExecRoute { where: ExecutedIn; reason: string }
export interface ExecResult extends CliCallResult { executedIn: ExecutedIn }

export interface CliExecutor {
  readonly mode: ExecutorMode;
  /** Where a call would run, and why. Pure apart from reading the process (cwd, environment). */
  decide(request: ExecRequest): ExecRoute;
  run(request: ExecRequest): Promise<ExecResult>;
  /** Loads the in-process runner ahead of the first call (the first load of the CLI's modules is the slow part); never throws. */
  warm(): Promise<void>;
}

export interface ExecutorConfig {
  script: string; cwd: string; baseUrl: string;
  commands: readonly McpCommand[];
  mode?: ExecutorMode;
  /** Environment the mode is read from and the guards look at (default process.env). */
  env?: NodeJS.ProcessEnv;
  /** Where run-cli.ts is loaded from (default: next to `script`; none there, none in-process). Tests replace it. */
  loadRunCli?: () => Promise<RunCliFunction>;
  /** Explicit read limit in ms (null: none); default ACP_MCP_TOOL_TIMEOUT_MS / ACP_MCP_READ_TIMEOUT_MS / 120 s. */
  readTimeoutMs?: number | null;
  /** Cap on the stdout one call keeps in memory; default ACP_MCP_MAX_OUTPUT_BYTES or 8 MB. */
  maxOutputBytes?: number;
  log?: (line: string) => void;
}

// ---- what a call inside this process may print or set ---------------------------------------------------------------------------------------

interface Capture { stdout: string[]; stderr: string[]; exitCode: number | undefined }
const captures = new AsyncLocalStorage<Capture>();
let guardInstalled = false;

/**
 * The CLI's own code goes through `io`, but a handler deep in it may still write process.stdout / process.stderr (the process entry never minded). In the MCP server stdout is the
 * protocol channel, so a stray byte there would corrupt it. While a call runs in-process (captures.getStore()), both go to the call's own capture instead, which is exactly where a
 * subprocess's output ends up; outside a call they behave as before. Installed once, on the first in-process call. (process.exitCode cannot be diverted, it is not configurable:
 * runInProcess notices a changed value after the call and takes it back.)
 */
function installProcessGuard(): void {
  if (guardInstalled) return;
  guardInstalled = true;
  const divert = (stream: NodeJS.WriteStream, pick: (capture: Capture) => string[]): void => {
    const original = stream.write.bind(stream) as (...args: unknown[]) => boolean;
    stream.write = ((chunk: unknown, encodingOrCallback?: unknown, callback?: unknown): boolean => {
      const capture = captures.getStore();
      if (!capture) return original(chunk, encodingOrCallback, callback);
      pick(capture).push(typeof chunk === 'string' ? chunk : Buffer.from(chunk as Uint8Array).toString('utf8'));
      const done = typeof encodingOrCallback === 'function' ? encodingOrCallback : typeof callback === 'function' ? callback : undefined;
      if (done) process.nextTick(done as () => void);
      return true;
    }) as typeof stream.write;
  };
  divert(process.stdout, capture => capture.stdout);
  divert(process.stderr, capture => capture.stderr);
}

const samePath = (a: string, b: string): boolean => process.platform === 'win32' ? resolve(a).toLowerCase() === resolve(b).toLowerCase() : resolve(a) === resolve(b);
const MAX_STDERR_BYTES = 1024 * 1024;

/** Why the environment of this process is not the one a subprocess would run in, or undefined when it is: the CLI reads cwd, ACP_URL and the human / operator tokens from the process. */
export function inProcessEnvironmentBlocker(config: { baseUrl: string; cwd: string }, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (!samePath(process.cwd(), config.cwd)) return `the working directory of this process (${process.cwd()}) is not the CLI's (${config.cwd}): relative paths would resolve differently`;
  if (env.ACP_SOP_HUMAN_TOKEN?.trim() || env.ACP_SOP_OPERATOR_TOKEN?.trim()) return 'ACP_SOP_HUMAN_TOKEN or ACP_SOP_OPERATOR_TOKEN is set in this process, and a tool call never carries them (the stdio entry clears them)';
  try {
    const registryHost = { resolve, readFile: (path: string) => readFileSync(path, 'utf8'), platform: process.platform };
    if (machineNetwork(env, { host: registryHost }).runtimeUrl !== machineNetwork({ ...env, ACP_PORT: undefined, ACP_URL: config.baseUrl }, { host: registryHost }).runtimeUrl) return `the Runtime this server targets (${config.baseUrl}) is not the ACP_URL of its environment, which deeper parts of the CLI read`;
  } catch (error) { return `the environment is not a valid machine configuration (${error instanceof Error ? error.message : String(error)})`; }
  return undefined;
}

/** Why this call cannot run in-process because of the command itself, or undefined when it can. */
export function inProcessCommandBlocker(request: ExecRequest, commands: readonly McpCommand[], names: ReadonlySet<string> = new Set(commands.map(command => command.command))): string | undefined {
  const key = commandKeyOfArgv(request.argv, names), entry = key === undefined ? undefined : commands.find(command => command.command === key);
  if (!entry) return 'the command is not in the catalog';
  if (entry.effect !== 'read') return `effect ${entry.effect ?? 'unknown'} (only a read can be abandoned by a timeout)`;
  if (PROCESS_BOUND_COMMANDS.has(entry.command)) return 'it reports on the process it runs in';
  if (entry.mode !== 'sync') return `mode ${entry.mode ?? 'unknown'}`;
  if (entry.long) return 'it is resumable';
  if (isLongCall(entry, request.argv)) return 'it is a poll mode';
  if (entry.locality !== 'remote_ok') return `locality ${entry.locality ?? 'unknown'} (it works on this machine's files and tools)`;
  if (request.kind !== 'read') return 'it does not have the read time limit';
  return undefined;
}

/** The import path of the CLI's run-cli.ts, next to the entry script, when there is one. */
export function runCliModulePath(script: string): string | undefined {
  const path = resolve(dirname(script), 'run-cli.ts');
  return existsSync(path) ? path : undefined;
}

const unavailable = (reason: string): CliCallResult => ({
  exitCode: 10, stderr: '',
  stdout: JSON.stringify(protocolResult(10, { code: 'INTERNAL_ERROR', message: `The in-process executor is not available: ${reason}`, fix: 'ACP_MCP_EXECUTOR=inprocess does not fall back to a subprocess; unset it (auto) or set it to subprocess.' })),
});

export function createCliExecutor(config: ExecutorConfig): CliExecutor {
  const env = config.env ?? process.env, mode = config.mode ?? executorModeFromEnv(env);
  const names = new Set(config.commands.map(command => command.command));
  const modulePath = config.loadRunCli ? undefined : runCliModulePath(config.script);
  const log = config.log ?? ((line: string) => { console.error(line); });
  const said = new Set<string>();
  const sayOnce = (reason: string): void => { if (said.has(reason)) return; said.add(reason); log(`[acp-mcp] in-process executor not used: ${reason}`); };

  let loading: Promise<RunCliFunction> | undefined;
  const load = (): Promise<RunCliFunction> => loading ??= (config.loadRunCli ? config.loadRunCli() : modulePath
    // A path computed at run time, like the script the subprocess starts: the CLI is located, not linked (the layer rules allow no import of @acp/cli from this package).
    ? import(pathToFileURL(modulePath).href).then(module => {
      if (typeof (module as { runCli?: unknown }).runCli !== 'function') throw new Error(`${modulePath} does not export runCli`);
      return (module as { runCli: RunCliFunction }).runCli;
    })
    : Promise.reject(new Error(`no run-cli.ts next to ${config.script}`)));

  /** Why the in-process route cannot be used right now, regardless of the command (undefined: it can). */
  const routeBlocker = (): string | undefined => {
    if (!config.loadRunCli && !modulePath) return `no run-cli.ts next to ${config.script}`;
    return inProcessEnvironmentBlocker(config, env);
  };

  /**
   * The route of a call and, for a call that should run in-process but cannot, why not: inprocess mode fails the call with it (`unavailable`), auto mode takes the subprocess and says
   * it once on stderr (`notice`; not when there is simply no run-cli.ts beside the script, which is a stand-in CLI that never had an in-process route).
   */
  const plan = (request: ExecRequest): { route: ExecRoute; unavailable?: string; notice?: string } => {
    if (mode === 'subprocess') return { route: { where: 'subprocess', reason: 'ACP_MCP_EXECUTOR=subprocess' } };
    const command = inProcessCommandBlocker(request, config.commands, names);
    if (command !== undefined) return { route: { where: 'subprocess', reason: command } };
    const blocker = routeBlocker();
    if (blocker === undefined) return { route: { where: 'inprocess', reason: 'a read command that answers at once' } };
    if (mode === 'inprocess') return { route: { where: 'inprocess', reason: blocker }, unavailable: blocker };
    return { route: { where: 'subprocess', reason: blocker }, ...(!config.loadRunCli && !modulePath ? {} : { notice: blocker }) };
  };
  const decide = (request: ExecRequest): ExecRoute => plan(request).route;

  async function runSubprocess(request: ExecRequest): Promise<ExecResult> {
    const result = await callCli(request.argv, request.body, { script: config.script, cwd: config.cwd, baseUrl: config.baseUrl, kind: request.kind,
      ...(config.readTimeoutMs !== undefined && request.kind === 'read' ? { timeoutMs: config.readTimeoutMs } : {}), ...(config.maxOutputBytes !== undefined ? { maxOutputBytes: config.maxOutputBytes } : {}) });
    return { ...result, executedIn: 'subprocess' };
  }

  async function runInProcess(request: ExecRequest): Promise<ExecResult> {
    const timeoutMs = config.readTimeoutMs === undefined ? mcpToolTimeoutMs(env, 'read') : config.readTimeoutMs;
    const maxBytes = config.maxOutputBytes ?? mcpMaxOutputBytes(env);
    let runCli: RunCliFunction;
    try { runCli = await load(); } catch (error) {
      loading = undefined;
      const reason = `cannot load the CLI (${error instanceof Error ? error.message : String(error)})`;
      if (mode === 'inprocess') return { ...unavailable(reason), executedIn: 'inprocess' };
      sayOnce(reason);
      return runSubprocess(request);
    }
    installProcessGuard();
    const capture: Capture = { stdout: [], stderr: [], exitCode: undefined };
    // What callCli hands the child: the same argument list, the body on stdin, the Runtime target, no human or operator credential.
    const argv = [...request.argv, ...(request.body === undefined ? [] : ['--input-file', '-'])];
    const stdin = request.body === undefined ? '' : JSON.stringify(request.body);
    const io: RunCliIo = {
      stdout: text => { capture.stdout.push(text); },
      stderr: text => { capture.stderr.push(text); },
      setExitCode: code => { capture.exitCode = code; },
      readStdin: () => stdin, stdinIsTTY: false, hosted: true,
      env: { ...env, ACP_URL: config.baseUrl, ACP_SOP_HUMAN_TOKEN: '', ACP_SOP_OPERATOR_TOKEN: '', ...mcpMarkerEnv() },
    };
    const stderrText = (): string => Buffer.from(capture.stderr.join(''), 'utf8').subarray(0, MAX_STDERR_BYTES).toString('utf8');
    // A command that throws instead of printing ends a subprocess with exit 1 and the error on stderr: same here.
    const exitCodeBefore = process.exitCode;
    const work = captures.run(capture, () => runCli(argv, io)).then(() => undefined, (error: unknown) => {
      capture.stderr.push(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
      if (capture.exitCode === undefined) capture.exitCode = 1;
    });
    let timer: NodeJS.Timeout | undefined;
    const limit = timeoutMs === null ? undefined : new Promise<'timeout'>(done => { timer = setTimeout(() => done('timeout'), timeoutMs); });
    const outcome = limit ? await Promise.race([work.then(() => 'done' as const), limit]) : await work.then(() => 'done' as const);
    clearTimeout(timer);
    // A handler that assigned process.exitCode itself (the process entry never minded) would end this server with that code: take it back, and read it as the call's exit code.
    if (process.exitCode !== exitCodeBefore) {
      const stray = process.exitCode;
      process.exitCode = exitCodeBefore;
      if (capture.exitCode === undefined && typeof stray === 'number') capture.exitCode = stray;
    }
    // The work cannot be stopped; its output is dropped. This is only reached for a read, which has written nothing.
    if (outcome === 'timeout') return { ...timeoutCliResult('read', timeoutMs, stderrText()), executedIn: 'inprocess' };
    // Through bytes, the way a pipe delivers it: a lone surrogate becomes U+FFFD, and the cap and the hash are over the bytes.
    const bytes = Buffer.from(capture.stdout.join(''), 'utf8'), exitCode = capture.exitCode ?? 0;
    if (bytes.length > maxBytes) {
      const file = join(mkdtempSync(join(tmpdir(), 'acp-mcp-')), 'stdout.txt');
      writeFileSync(file, bytes);
      return { exitCode, stdout: '', stderr: stderrText(), overflow: { file, sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length }, executedIn: 'inprocess' };
    }
    return { exitCode, stdout: bytes.toString('utf8'), stderr: stderrText(), executedIn: 'inprocess' };
  }

  return {
    mode, decide,
    async run(request) {
      const { route, unavailable: refusal, notice } = plan(request);
      if (refusal !== undefined) return { ...unavailable(refusal), executedIn: 'inprocess' };
      if (notice !== undefined) sayOnce(notice);
      return route.where === 'inprocess' ? runInProcess(request) : runSubprocess(request);
    },
    async warm() { if (mode === 'subprocess' || routeBlocker() !== undefined) return; try { await load(); } catch (error) { loading = undefined; sayOnce(`cannot load the CLI (${error instanceof Error ? error.message : String(error)})`); } },
  };
}
