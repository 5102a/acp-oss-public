/**
 * The result protocol (docs/cli-operations.md, "结果协议"): every command's final JSON passes through `finalizeResult`, called from the one emit function in index.ts.
 * It adds what a generic agent needs to read ANY command the same way, and changes nothing else:
 *   - `ok`, `exit_code`, `exit_class` at the top level (the class comes from the single exit-code table in @acp/contract, exit-classes.ts);
 *   - `error` {code, message, fix, fix_code, request_id?, details?} for a failure or a refusal that carries a code, `fix_code` from a small table;
 *   - `next` {actor, action, command, argv, detail} normalised: `argv` is `command` split for spawn, `actor` is agent | user | system (the original in `actor_raw` when it differs),
 *     and a result that waits or failed but names no next move gets one.
 * An existing field is never removed or renamed; a value the protocol has to replace (mv's `cli` / `none` actor, a null exit_code) stays in `<field>_raw`.
 * Only objects are decorated: an array (a list result) is printed as it always was, and its exit code is the process exit code.
 */
import { EXIT_CLASS_MEANING, exitClassOf, fixCodeOf, type CliFixCode, type ExitClass } from '@acp/contract/system';

export interface EmitOptions {
  /** The process exit code, when the result does not carry it as `exit_code` (a verdict that is not a pass, a validation that failed). Wins over the result's own `exit_code`. */
  exitCode?: number;
  /** Print the value as it is: it is a document, not a command result (`schema get` prints a JSON Schema, and a schema validator rejects the extra keywords). The exit code is the only signal. */
  raw?: boolean;
}
export type Emit = (value: unknown, options?: EmitOptions) => void;

export interface FinalizeContext {
  exitCode?: number;
  /** The arguments this process was started with (without `acp`): the "same command" of a result that says to run it again. */
  argv?: readonly string[];
  /** `group sub` of the command, when it is a registered command: a rejected input points at its help. */
  helpTarget?: string;
  /** The MCP surface in audit mode (ACP_MCP_PATH_POLICY): the path arguments that enforce would refuse, as path-policy.ts found them. Added to an object result as `path_policy_warnings`; absent or empty adds nothing. */
  pathPolicyWarnings?: readonly object[];
}
export interface Finalized { value: unknown; exitCode: number | undefined }

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
const text = (value: unknown): string | undefined => typeof value === 'string' && value.length > 0 ? value : undefined;

// ---- command line <-> argv ----------------------------------------------------------------------------------------------------------------------

/** The ways a command line may start; the first words are the launcher, the rest is what `acp` receives. */
const LAUNCHERS: readonly (readonly string[])[] = [
  ['acp'], ['acp.cmd'], ['./acp'], ['./acp.cmd'], ['./acp.ps1'], [String.raw`.\acp.cmd`], [String.raw`.\acp.ps1`],
  ['node', 'bin/acp.mjs'], ['node', '--import', 'tsx', 'packages/cli/src/index.ts'], ['pnpm', 'cli'],
];
const SHELL_OPERATORS = new Set(['&&', '||', '|', ';', '>', '>>', '<', '&', '2>&1']);

/**
 * Splits a command line into words the way the commands the CLI prints are written: words separated by spaces, "double quotes" (a backslash escapes only a backslash or a quote,
 * so JSON.stringify output and raw Windows paths both read back as written) and 'single quotes' (literal). Outside quotes a backslash is an ordinary character.
 * Null when the line is not one plain command: an unbalanced quote or a shell operator outside quotes.
 */
export function splitCommandLine(line: string): string[] | null {
  const words: string[] = [];
  let word = '', started = false, quote: '"' | "'" | null = null, quotedWord = false;
  const flush = (): boolean => {
    if (!started) return true;
    if (!quotedWord && SHELL_OPERATORS.has(word)) return false;
    words.push(word); word = ''; started = false; quotedWord = false; return true;
  };
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quote === '"') {
      if (ch === '\\' && (line[i + 1] === '\\' || line[i + 1] === '"')) { word += line[++i]; continue; }
      if (ch === '"') { quote = null; continue; }
      word += ch; continue;
    }
    if (quote === "'") { if (ch === "'") quote = null; else word += ch; continue; }
    if (ch === '"' || ch === "'") { quote = ch; started = true; quotedWord = true; continue; }
    if (/\s/.test(ch)) { if (!flush()) return null; continue; }
    word += ch; started = true;
  }
  if (quote !== null) return null;
  return flush() ? words : null;
}

/** A word that quotes cleanly when it holds anything but plain characters (the inverse of splitCommandLine). */
const quoteWord = (word: string): string => word !== '' && /^[A-Za-z0-9_@%+=:,./\\-]+$/.test(word) ? word : JSON.stringify(word);
export const commandLineOf = (argv: readonly string[]): string => ['acp', ...argv.map(quoteWord)].join(' ');

/** The canonical `acp ...` form of a command and its argv; argv is null when the command is not an acp command, is not one plain command line, or still holds a <placeholder>. */
export function parseCommand(command: string): { command: string; argv: string[] | null } {
  const words = splitCommandLine(command.trim());
  if (!words) return { command, argv: null };
  const launcher = LAUNCHERS.find(prefix => prefix.every((word, index) => words[index] === word));
  if (!launcher) return { command, argv: null };
  const argv = words.slice(launcher.length);
  if (argv.some(word => /<[^<>\s]+>/.test(word))) return { command, argv: null };
  return { command: launcher.length === 1 && launcher[0] === 'acp' ? command : commandLineOf(argv), argv };
}

// ---- next --------------------------------------------------------------------------------------------------------------------------------------

const ACTORS: Readonly<Record<string, 'agent' | 'user' | 'system'>> = { agent: 'agent', user: 'user', system: 'system', cli: 'agent', none: 'system', human: 'user' };

/** The move a result names by its fix code: one vocabulary for `error.fix_code` and the `next.action` of a result that did not name its own. */
const actionOf = (fixCode: CliFixCode | undefined): string => fixCode ? fixCode.toLowerCase() : 'none';

function normalizeNext(raw: Json, fixCode: CliFixCode | undefined): Json {
  const rawActor = text(raw.actor) ?? text(raw.owner);
  const mapped = rawActor !== undefined ? ACTORS[rawActor] : undefined;
  const actor = mapped ?? (fixCode === 'WAIT_FOR_USER' ? 'user' : 'agent');
  const rawCommand = text(raw.command);
  const parsed = rawCommand !== undefined ? parseCommand(rawCommand) : { command: null, argv: null };
  const detail = typeof raw.detail === 'string' ? raw.detail : raw.detail === null ? null : text(raw.why) ?? null;
  const rest = Object.fromEntries(Object.entries(raw).filter(([key]) => !['actor', 'action', 'command', 'argv', 'detail', 'actor_raw'].includes(key)));
  const keepRaw = rawActor !== undefined && rawActor !== actor ? { actor_raw: rawActor } : text(raw.actor_raw) ? { actor_raw: raw.actor_raw } : {};
  return { actor, action: text(raw.action) ?? (parsed.command ? 'run_command' : actionOf(fixCode)), command: parsed.command, argv: parsed.argv, detail, ...keepRaw, ...rest };
}

/** The next move of a result that waits or failed and names none: what the class says to do, with the command to run again when "again" is the move. */
function defaultNext(exitClass: ExitClass, fixCode: CliFixCode | undefined, error: Json | undefined, context: FinalizeContext): Json {
  const readsStdin = (context.argv ?? []).some((word, index, all) => word === '--input-file=-' || (word === '-' && all[index - 1] === '--input-file'));
  const rerun = fixCode === 'RERUN_SAME_COMMAND' && context.argv && !readsStdin ? commandLineOf(context.argv) : null;
  const help = fixCode === 'FIX_INPUT' && context.helpTarget ? commandLineOf(['help', ...context.helpTarget.split(' ')]) : null;
  const command = rerun ?? help;
  const parsed = command ? parseCommand(command) : { command: null, argv: null };
  // "run next.command" is no instruction when there is none (the input came from stdin, so there is no argv to hand back): say to run the same command with the same input.
  const meaning = fixCode === 'RERUN_SAME_COMMAND' && !command ? EXIT_CLASS_MEANING[exitClass].replace('运行 next.command 续跑', '用同样的参数和输入再运行这条命令续跑') : EXIT_CLASS_MEANING[exitClass];
  return { actor: fixCode === 'WAIT_FOR_USER' ? 'user' : 'agent', action: actionOf(fixCode), command: parsed.command, argv: parsed.argv, detail: text(error?.fix) ?? meaning };
}

// ---- error -------------------------------------------------------------------------------------------------------------------------------------

function buildError(payload: Json, exitClass: ExitClass, exitCode: number, next: Json | undefined): Json | undefined {
  // Done: nothing went wrong. An `error` or a `code` the payload carries on a successful result is data of its own and stays as it is.
  if (exitClass === 'ok') return undefined;
  // An `error` that is not a {code, message} object (a string, null, a differently shaped record) is the family's own: it stays as it is.
  if (payload.error !== undefined && payload.error !== null && !(isObject(payload.error) && text(payload.error.code) && text(payload.error.message))) return undefined;
  const existing = isObject(payload.error) ? payload.error : undefined;
  const topLevel = !existing && text(payload.code) && text(payload.message) ? payload : undefined;
  const source = existing ?? topLevel;
  if (!source && exitClass !== 'failure') return undefined;
  const code = text(source?.code) ?? 'COMMAND_FAILED';
  const fixCode = fixCodeOf({ exitClass, exitCode, code });
  const message = text(source?.message) ?? `命令以退出码 ${exitCode} 结束，没有达成：原因在本结果的其它字段里`;
  const fix = typeof source?.fix === 'string' ? source.fix : text(payload.fix) ?? text(next?.detail) ?? (source ? '' : '读本结果里的报告字段（state、findings 等）后修正再运行；先查状态，不要原样重试写命令');
  const requestId = text(source?.request_id) ?? text(payload.request_id);
  const details = source?.details !== undefined ? source.details : payload.details;
  return { ...(existing ?? {}), code, message, fix, ...(text(existing?.fix_code) || !fixCode ? {} : { fix_code: fixCode }), ...(requestId ? { request_id: requestId } : {}), ...(details !== undefined ? { details } : {}) };
}

// ---- finalize ----------------------------------------------------------------------------------------------------------------------------------

/** The exit code a result carries: `exit_code` when it is an integer a process can return. */
const carriedExitCode = (payload: Json): number | undefined => Number.isInteger(payload.exit_code) && (payload.exit_code as number) >= 0 && (payload.exit_code as number) <= 255 ? payload.exit_code as number : undefined;

export function finalizeResult(value: unknown, context: FinalizeContext = {}): Finalized {
  if (!isObject(value)) return { value, exitCode: context.exitCode };
  const exitCode = context.exitCode ?? carriedExitCode(value);
  const code = exitCode ?? 0;
  const exitClass = exitClassOf(code);
  const errorCode = text(isObject(value.error) ? value.error.code : undefined) ?? text(value.code);
  const fixCode = fixCodeOf({ exitClass, exitCode: code, code: errorCode });
  // The protocol's own fields come first; a payload value the protocol replaces is kept as <field>_raw.
  const out: Json = { ok: null, exit_code: code, exit_class: exitClass, ...value };
  out.ok = typeof value.ok === 'boolean' ? value.ok : exitClass !== 'failure';
  out.exit_code = code;
  out.exit_class = exitClass;
  if (value.exit_code !== undefined && value.exit_code !== code) out.exit_code_raw = value.exit_code;
  const rawNext = value.next;
  if (isObject(rawNext)) out.next = normalizeNext(rawNext, fixCode);
  const error = buildError(value, exitClass, code, isObject(out.next) ? out.next : undefined);
  if (error) out.error = error;
  if (rawNext === undefined && exitClass !== 'ok') out.next = defaultNext(exitClass, fixCode, error, context);
  // Only added, never over a field the command printed itself.
  if (context.pathPolicyWarnings && context.pathPolicyWarnings.length > 0 && out.path_policy_warnings === undefined) out.path_policy_warnings = [...context.pathPolicyWarnings];
  return { value: out, exitCode };
}

/**
 * The emit function of one CLI process: finalizes the result, writes it, and sets the process exit code. index.ts creates the one used by every command; tests create their own with a capturing `write`.
 * `context` is read at every call (index.ts fills it in once the arguments are parsed). `onResult` is told what was printed and the exit code, after it was printed.
 */
export function createEmit(io: { write: (text: string) => void; setExitCode: (code: number) => void; context: FinalizeContext; onResult?: (result: unknown, exitCode: number | undefined) => void }): Emit {
  return (value, options = {}) => {
    const { value: result, exitCode } = options.raw ? { value, exitCode: options.exitCode } : finalizeResult(value, { ...io.context, exitCode: options.exitCode });
    io.write(renderResult(result));
    if (exitCode !== undefined) io.setExitCode(exitCode);
    // The observer of the printed result (operation-run.ts finishes the run with it) sees what was printed and can change nothing.
    try { io.onResult?.(result, exitCode); } catch { /* an observer must not matter */ }
  };
}

/** The text a result is printed as: two-space JSON, or one compact line for a result that says it is `streaming` (the last line of a poll). */
export const renderResult = (value: unknown): string => (isObject(value) && value.streaming === true ? JSON.stringify(value) : JSON.stringify(value, null, 2)) + '\n';
