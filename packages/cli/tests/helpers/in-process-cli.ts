/**
 * The CLI as a function, for tests that only check the result protocol (exit code, JSON, help text, flag parsing): `runCliInProcess(argv, options)` runs `runCli` (src/run-cli.ts)
 * in the test process instead of starting `node --import tsx packages/cli/src/index.ts` (about 0.7 s each; a call here takes a few milliseconds). Cases that need a real process
 * (the real exit status, a clean stdout, stdin from a pipe, plain-node start) keep spawning one: see process-smoke.test.ts.
 *
 * What one call is isolated from: the environment (the variables of `options.env` are laid over process.env for the call and put back afterwards, because several modules read
 * process.env themselves instead of io.env), the working directory (the repository root unless `cwd` is given, put back afterwards) and process.exitCode. stdout, stderr, the exit code,
 * stdin and the hard-exit request all go through `runCli`'s `io`, so a call leaves nothing on the process streams (run-cli.test.ts checks that against the real streams; they are not
 * intercepted here, because the test runner itself reports over them). Calls run one after the other, because env, cwd and exitCode are process-wide: two calls that overlap would
 * see each other's environment.
 */
import { resolve } from 'node:path';
import { runCli } from '../../src/run-cli.ts';

export interface CliCall {
  /** The exit code the command set (0 when it set none), like a child's exit status. */
  status: number;
  /** Everything the command printed through io.stdout. */
  stdout: string;
  /** Everything the command printed through io.stderr. */
  stderr: string;
  /** Whether the command asked the process entry for its delayed hard exit (a failure does; a success does not). */
  hardExit: boolean;
  /** stdout parsed as one JSON document; null when it is not one (NDJSON, empty). */
  out: any;
  /** The non-empty lines of stdout parsed as JSON (the NDJSON of a poll mode); an unparsable line is undefined. */
  lines: any[];
}
export interface CliCallOptions {
  /** Variables of the command's environment, laid over the test process's own; `undefined` removes one. */
  env?: Record<string, string | undefined>;
  /** The whole stdin text. Default: empty (stdin is not a terminal, like the pipe of a spawned child). */
  stdin?: string;
  /** The working directory. Default: the repository root, where the spawned CLIs of these tests run. */
  cwd?: string;
}

const repoRoot = resolve(import.meta.dirname, '../../../..');
let queue: Promise<unknown> = Promise.resolve();

/** Runs one command line (the arguments after `acp`) in this process; resolves with what a spawned CLI would have left on its pipes and in its exit status. */
export function runCliInProcess(argv: readonly string[], options: CliCallOptions = {}): Promise<CliCall> {
  const call = queue.then(() => once(argv, options));
  queue = call.catch(() => undefined);
  return call;
}

const parse = (text: string): any => { try { return JSON.parse(text); } catch { return undefined; } };

async function once(argv: readonly string[], options: CliCallOptions): Promise<CliCall> {
  const result = { status: 0, stdout: '', stderr: '', hardExit: false, out: null, lines: [] } as CliCall;
  const cwd = process.cwd(), exitCode = process.exitCode, was = new Map<string, string | undefined>();
  let exitSet: number | undefined;
  for (const [key, value] of Object.entries(options.env ?? {})) { was.set(key, process.env[key]); if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  const wanted = options.cwd ?? repoRoot;
  if (resolve(cwd) !== resolve(wanted)) process.chdir(wanted);
  process.exitCode = undefined;
  try {
    await runCli(argv, {
      stdout: text => { result.stdout += text; },
      stderr: text => { result.stderr += text; },
      setExitCode: code => { exitSet = code; },
      scheduleHardExit: () => { result.hardExit = true; },
      readStdin: () => options.stdin ?? '',
      stdinIsTTY: false,
      env: { ...process.env },
      // The host mode a process-less caller (the MCP server) uses: a recorded operation run ends when the call returns, and no process-end listener is left behind.
      hosted: true,
    });
    result.status = exitSet ?? (typeof process.exitCode === 'number' ? process.exitCode : 0);
  } finally {
    process.exitCode = exitCode;
    if (resolve(process.cwd()) !== resolve(cwd)) process.chdir(cwd);
    for (const [key, value] of was) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  }
  result.out = parse(result.stdout) ?? null;
  result.lines = result.stdout.split('\n').filter(Boolean).map(parse);
  return result;
}
