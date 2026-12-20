import { OPERATION_EFFECT_ORDER, type OperationEffect } from '@acp/contract';
import { callCli, parseCliJson } from './cli-process.ts';

/**
 * The MCP tool surface derived from the command catalog (the one `acp commands` prints): no second hand-written list of commands.
 *   acp_catalog / acp_help / acp_schema  discovery (offline): the compact index, one command's help, a contract's JSON Schema;
 *   acp_read / acp_write / acp_spend     run one catalog command, by effect class; the `command` enum of each is built from the catalog;
 *   human_only commands are in no enum: they are the user's decisions on the web page.
 * The catalog is read from the CLI as a process (`acp commands --full`, loadCatalog): this package never imports the CLI's source (executor.ts only loads the CLI's run-cli.ts by path at run time, to run short reads in-process). Everything else here is a pure function of that
 * catalog; the server (server.ts), the tests and scripts/check-mcp-parity.mjs all use this module.
 */
export type Effect = OperationEffect;
export const EXEC_TOOLS = ['acp_read', 'acp_write', 'acp_spend'] as const;
export const DISCOVERY_TOOLS = ['acp_catalog', 'acp_help', 'acp_schema'] as const;
export const GENERIC_TOOLS = [...DISCOVERY_TOOLS, ...EXEC_TOOLS] as const;
export type ExecTool = (typeof EXEC_TOOLS)[number];
export type GenericTool = (typeof GENERIC_TOOLS)[number];

/** Which effects each executing tool runs; the strictest effect of a command decides (command-spec.ts EFFECT_ORDER). */
export const TOOL_EFFECTS: Readonly<Record<ExecTool, readonly Effect[]>> = {
  acp_read: ['read'],
  acp_write: ['local_write', 'runtime_write'],
  acp_spend: ['paid', 'external_model'],
};

/** The public surface has exactly six generic tools. */
export const MAX_MCP_TOOLS = GENERIC_TOOLS.length;

export interface McpCommand {
  command: string;
  effect: Effect | undefined;
  usage: string;
  /** Flag name -> declared type. 'unknown' for a command without a CommandSpec (the names then come from its usage line). */
  flags: Record<string, 'string' | 'bool' | 'int' | 'unknown'>;
  /** Alias -> canonical flag name, for the flags a spec renamed (the old spelling still works on the command line). Absent when the command declares none. */
  aliases?: Record<string, string>;
  /** Whether the flags above are the command's declared spec (true) or read from the usage line of a command that has none (false). */
  declared: boolean;
  positional: { min: number; max: number; names: string[] } | null;
  /** mode job or resumable: the command legitimately runs for minutes (no default timeout). */
  long: boolean;
  /** The platform operation the command projects (PLATFORM_OPERATIONS), when it has one. */
  operationId?: string;
  /** The catalog's `mode` (sync | job): a job command runs for minutes and may not be cut off. Absent in a catalog that does not say. */
  mode?: string;
  /** The catalog's `locality`: remote_ok (everything goes through the Runtime's HTTP API) or runtime_host (the command also works on files and tools of this machine). Absent in a catalog that does not say. */
  locality?: string;
  /** The catalog's `mcp_access` (allowed when absent): refused commands are in no executing tool's enum; elevated ones only in the full access profile (plan A3). */
  mcpAccess?: McpAccessKind;
  /** Why a refused command is refused (the catalog's `mcp_refusal`). */
  mcpRefusal?: McpRefusalKind;
}

/** command-metadata.ts McpAccess / McpRefusal of the CLI, repeated here (this package never imports the CLI's source). */
export type McpAccessKind = 'allowed' | 'elevated' | 'refused';
export type McpRefusalKind = 'human_only' | 'user_credential' | 'operator_credential' | 'operator_operation';
const MCP_REFUSAL_KINDS: readonly McpRefusalKind[] = ['human_only', 'user_credential', 'operator_credential', 'operator_operation'];

/** One entry of `acp commands --full` (the fields this adapter reads). */
export interface CatalogEntry { command: string; usage?: string; effect?: string; flags?: Record<string, { type: string; aliases?: string[] }>; positional?: { min: number; max: number; names: string[] }; mode?: string; resumable?: boolean; operation_id?: string; locality?: string; mcp_access?: string; mcp_refusal?: string }

/** Never settable from a tool call: the target Runtime is ACP_URL of the MCP server, the JSON body goes in `input`, help is acp_help. */
export const FORBIDDEN_FLAGS: ReadonlySet<string> = new Set(['base-url', 'input-file', 'help']);

/** Every catalog command, as the adapter sees it. */
export function commandsFromCatalog(entries: readonly CatalogEntry[]): McpCommand[] {
  return entries.map(entry => {
    const usage = entry.usage ?? entry.command;
    const declared = entry.flags !== undefined;
    const flags: McpCommand['flags'] = declared ? Object.fromEntries(Object.entries(entry.flags!).map(([name, flag]) => [name, flag.type === 'bool' || flag.type === 'int' ? flag.type : 'string']))
      : Object.fromEntries([...usage.matchAll(/--([a-z][a-z0-9-]*)/g)].map(match => [match[1]!, 'unknown' as const]).filter(([name]) => !FORBIDDEN_FLAGS.has(name!)));
    const aliases: Record<string, string> = declared ? Object.fromEntries(Object.entries(entry.flags!).flatMap(([name, flag]) => (flag.aliases ?? []).map(alias => [alias, name] as const))) : {};
    return { command: entry.command, effect: entry.effect as Effect | undefined, usage, flags, ...(Object.keys(aliases).length ? { aliases } : {}), declared, positional: entry.positional ?? null, long: entry.mode === 'job' || entry.resumable === true, ...(entry.operation_id ? { operationId: entry.operation_id } : {}), ...(entry.mode ? { mode: entry.mode } : {}), ...(entry.locality ? { locality: entry.locality } : {}),
      ...(entry.mcp_access === 'elevated' || entry.mcp_access === 'refused' ? { mcpAccess: entry.mcp_access as McpAccessKind } : {}),
      ...(entry.mcp_refusal && (MCP_REFUSAL_KINDS as readonly string[]).includes(entry.mcp_refusal) ? { mcpRefusal: entry.mcp_refusal as McpRefusalKind } : {}) };
  });
}

export interface LoadedCatalog { commands: McpCommand[]; revision: string }

/** The catalog of the CLI this server will run: one `acp commands --full` call (offline, about a second), read once at server start. */
export async function loadCatalog(config: { script: string; cwd: string; baseUrl: string }): Promise<LoadedCatalog> {
  const result = await callCli(['commands', '--full'], undefined, { ...config, timeoutMs: 120_000, maxOutputBytes: 64 * 1024 * 1024 });
  const parsed = result.overflow ? undefined : parseCliJson(result.stdout) as { commands?: CatalogEntry[]; catalog_revision?: string } | undefined;
  if (result.exitCode !== 0 || !parsed || !Array.isArray(parsed.commands) || typeof parsed.catalog_revision !== 'string') {
    throw new Error(`cannot read the command catalog (acp commands --full exited ${result.exitCode}): ${result.stderr.trim() || result.stdout.slice(0, 300)}`);
  }
  return { commands: commandsFromCatalog(parsed.commands), revision: parsed.catalog_revision };
}

/** The catalog command an argv starts with: the first two words when they name one, else the first word. */
export function commandKeyOfArgv(argv: readonly string[], names: ReadonlySet<string>): string | undefined {
  const two = argv.slice(0, 2).join(' ');
  return names.has(two) ? two : names.has(argv[0] ?? '') ? argv[0] : undefined;
}

// ---- which generic tool reaches which command ---------------------------------------------------------------------------------------------

/** Is this command refused on MCP: human_only, or marked refused in the catalog (a credential only the user / operator has, or a production operation). */
export const isRefusedOnMcp = (command: McpCommand): boolean => command.effect === 'human_only' || command.mcpAccess === 'refused';

/** Why a refused command is not run through MCP and what to do instead: the refusal a tool call gets, and the explanation of an enum miss on it. */
export function mcpRefusalText(command: McpCommand): { message: string; fix: string; code: string; exitCode: number } {
  const kind: McpRefusalKind = command.effect === 'human_only' ? 'human_only' : command.mcpRefusal ?? 'operator_operation';
  const shell = `A session with a shell runs it with the CLI directly (acp ${command.command} ...; acp help ${command.command}); an agent that only has MCP asks the user to run it.`;
  switch (kind) {
    case 'human_only': return { code: 'AGENT_POLICY_VIOLATION', exitCode: 22, message: `acp ${command.command} is a human_only command: the user decides it on the web page, and no MCP tool runs it`,
      fix: 'Nothing was sent. Read the state with a read command (acp_help {"command": "' + command.command + '"} names the page and the read-only alternative) and tell the user what to click.' };
    case 'user_credential': return { code: 'CREDENTIAL_REQUIRED', exitCode: 2, message: `acp ${command.command} needs the user's own credential (ACP_SOP_HUMAN_TOKEN), which the MCP server never hands to a command`,
      fix: `Nothing was sent. Only the user can do this: ask the user to run it in their own terminal, or to do it on the web page. ${shell}` };
    case 'operator_credential': return { code: 'CREDENTIAL_REQUIRED', exitCode: 2, message: `acp ${command.command} needs the operator's credential (ACP_SOP_OPERATOR_TOKEN), which the MCP server never hands to a command`,
      fix: `Nothing was sent. Only the user or the operator can do this, in their own terminal. ${shell}` };
    case 'operator_operation': return { code: 'AGENT_POLICY_VIOLATION', exitCode: 22, message: `acp ${command.command} is a production operation (drain, restart, migration, operator scripts, host resource tooling) and is not run through MCP`,
      fix: `Nothing was sent. ${shell}` };
  }
}

/** The one generic tool that runs a catalog command, or null for a command refused on MCP (human_only, a user / operator credential, a production operation) or one without an effect. */
export function genericToolFor(command: McpCommand): GenericTool | null {
  if (command.command === 'commands') return 'acp_catalog';
  if (command.command === 'help') return 'acp_help';
  if (command.command.startsWith('schema ')) return 'acp_schema';
  if (command.effect === undefined || isRefusedOnMcp(command)) return null;
  return EXEC_TOOLS.find(tool => TOOL_EFFECTS[tool].includes(command.effect!)) ?? null;
}

/** The `command` enum of an executing tool: its commands in catalog order. */
export function toolCommandNames(tool: ExecTool, commands: readonly McpCommand[]): string[] {
  return commands.filter(command => genericToolFor(command) === tool).map(command => command.command);
}

// ---- annotations --------------------------------------------------------------------------------------------------------------------------

export interface ToolAnnotations { title?: string; readOnlyHint: boolean; destructiveHint: boolean; idempotentHint: boolean; openWorldHint: boolean }
const EFFECT_RANK: readonly string[] = OPERATION_EFFECT_ORDER;

/** The strictest of several effects (read < local_write < runtime_write < external_model < paid < human_only). */
export function strictestEffect(effects: readonly Effect[]): Effect {
  return effects.reduce((worst, effect) => EFFECT_RANK.indexOf(effect) > EFFECT_RANK.indexOf(worst) ? effect : worst, effects[0] ?? 'read');
}

/**
 * MCP annotations of a command of this effect. read: readOnly. local_write / runtime_write: writes, but never destructive and not open-world.
 * paid / external_model: destructive (it may cost money and cannot be undone) and open-world (it calls external models and providers); a client may ask the user first.
 * Hints only: the Runtime paid gate and the human_only boundary are what actually enforce.
 */
export function annotationsForEffect(effect: Effect, title?: string): ToolAnnotations {
  const base = effect === 'read' ? { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
    : effect === 'paid' || effect === 'external_model' ? { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }
    : { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
  return title === undefined ? base : { title, ...base };
}

// ---- input checks -------------------------------------------------------------------------------------------------------------------------

/** An input the adapter refuses before any process starts: the result is the CLI's own shape (VALIDATION_FAILED, exit 2; a human_only command is exit 22). */
export class ToolInputError extends Error {
  readonly code: string;
  readonly fix: string;
  readonly exitCode: number;
  constructor(message: string, fix: string, code = 'VALIDATION_FAILED', exitCode = 2) {
    super(message);
    this.name = 'ToolInputError';
    this.code = code; this.fix = fix; this.exitCode = exitCode;
  }
}

/** Accepted by every CLI command and does nothing (stdout is JSON anyway); allowed without being declared. */
const UNDECLARED_OK = new Set(['json']);

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

function closeNames(word: string, commands: readonly McpCommand[]): string {
  const lower = word.toLowerCase(), close = commands.filter(c => c.command.includes(lower) || (lower.length > 3 && lower.includes(c.command))).slice(0, 5).map(c => c.command);
  return close.length ? ` Closest: ${close.join(', ')}.` : '';
}

export interface GenericCallArgs { command: string; positional?: unknown; flags?: unknown; input?: unknown }
export interface PreparedCall { argv: string[]; body?: Record<string, unknown>; entry: McpCommand }

/**
 * The argv and JSON body of one acp_read / acp_write / acp_spend call, after the checks the adapter owns: the command is in the catalog and in this tool's effect class,
 * it is not human_only, positional words are not flags, every flag is declared by the command (never --base-url / --input-file / --help) and has the declared kind of value.
 * Everything else (required flags, the counts, the body's contract) is checked by the CLI itself before it sends anything, and its answer is returned unchanged.
 * `tool` null: the legacy acp_common alias, which runs a command through whichever executing tool its effect belongs to.
 */
export function buildGenericCall(tool: ExecTool | null, args: GenericCallArgs, commands: readonly McpCommand[]): PreparedCall {
  const entry = commands.find(command => command.command === args.command);
  if (!entry) throw new ToolInputError(`Unknown command ${JSON.stringify(args.command)}`, `Find it with acp_catalog (group / effect / grep).${closeNames(String(args.command), commands)}`);
  if (isRefusedOnMcp(entry)) {
    const refusal = mcpRefusalText(entry);
    throw new ToolInputError(refusal.message, refusal.fix, refusal.code, refusal.exitCode);
  }
  const owner = genericToolFor(entry);
  if (owner === null || !(EXEC_TOOLS as readonly string[]).includes(owner)) {
    throw new ToolInputError(`acp ${entry.command} is not run through the executing tools`, owner === null ? 'Find a runnable command with acp_catalog.' : `Use ${owner}.`);
  }
  if (tool !== null && owner !== tool) {
    throw new ToolInputError(`acp ${entry.command} is a ${entry.effect} command: ${tool} does not run it`, `Use ${owner} (acp_read runs read commands, acp_write local_write and runtime_write, acp_spend paid and external_model).`);
  }

  const positional = args.positional ?? [];
  if (!Array.isArray(positional) || positional.some(word => typeof word !== 'string')) throw new ToolInputError('positional must be a list of strings', 'Pass the command\'s positional arguments in order, for example ["<project_id>"].');
  for (const word of positional as string[]) {
    if (word.startsWith('-')) throw new ToolInputError(`positional argument ${JSON.stringify(word)} starts with "-"`, 'Positional values cannot look like flags; pass flags in `flags`.');
  }
  if (entry.positional && ((positional as string[]).length < entry.positional.min || (positional as string[]).length > entry.positional.max)) {
    const { min, max, names } = entry.positional;
    throw new ToolInputError(`acp ${entry.command} takes ${min === max ? min : `${min}..${max}`} positional argument(s), got ${(positional as string[]).length}`, names.length ? `Positional: ${names.map(name => `<${name}>`).join(' ')}. Usage: ${entry.usage}` : `This command takes no positional arguments. Usage: ${entry.usage}`);
  }

  const flagArgs: string[] = [], given = new Map<string, string>();
  if (args.flags !== undefined && !isRecord(args.flags)) throw new ToolInputError('flags must be an object of flag name -> value', 'For example {"max-minutes": 5, "dry-run": true}; flag names are written without the leading --.');
  for (const [written, value] of Object.entries(args.flags ?? {})) {
    // (An alias is the old spelling and may be written any way the old CLI accepted, for example with an underscore.)
    if (!/^[a-z][a-z0-9-]*$/.test(written) && !(entry.aliases && Object.hasOwn(entry.aliases, written))) throw new ToolInputError(`flag name ${JSON.stringify(written)} is not a valid flag`, 'Flag names are lower-case words joined with "-", written without the leading --.');
    // A renamed flag keeps working under its old spelling (the CLI maps it too); the call is made with the canonical name, so no alias note is raised and "both spellings" is caught here.
    const name = !Object.hasOwn(entry.flags, written) && entry.aliases && Object.hasOwn(entry.aliases, written) ? entry.aliases[written]! : written;
    if (given.has(name)) throw new ToolInputError(`--${name} is given twice (as --${given.get(name)} and --${written})`, `--${written} is an alias of --${name}; pass one of them.`);
    given.set(name, written);
    if (FORBIDDEN_FLAGS.has(name)) {
      throw new ToolInputError(`--${name} cannot be set through MCP`, name === 'base-url' ? 'The Runtime target is ACP_URL of the MCP server.' : name === 'input-file' ? 'Pass the JSON body in `input`.' : 'Read a command\'s help with acp_help.');
    }
    const type = Object.hasOwn(entry.flags, name) ? entry.flags[name]! : undefined;
    if (type === undefined && !UNDECLARED_OK.has(name)) {
      throw new ToolInputError(`acp ${entry.command} has no flag --${name}`, `Declared flags: ${Object.keys(entry.flags).map(flag => `--${flag}${Object.entries(entry.aliases ?? {}).filter(([, canonical]) => canonical === flag).map(([alias]) => ` (alias --${alias})`).join('')}`).join(' ') || '(none)'}. Usage: ${entry.usage}`);
    }
    if (type === 'bool' || type === undefined) {
      const on = value === true || value === 'true', off = value === false || value === 'false';
      if (!on && !off) throw new ToolInputError(`--${name} is a switch: pass true or false`, `For example {"${name}": true}.`);
      if (on) flagArgs.push(`--${name}`);
      continue;
    }
    if (typeof value === 'boolean' && type === 'unknown') { if (value) flagArgs.push(`--${name}`); continue; }
    if (typeof value === 'number' ? !Number.isFinite(value) : typeof value !== 'string') throw new ToolInputError(`--${name} needs a value (a string or a number)`, `For example {"${name}": "<value>"}.`);
    // `--name=value` keeps a value that starts with "--" or is empty exactly as given.
    flagArgs.push(`--${name}=${String(value)}`);
  }

  if (args.input !== undefined && !isRecord(args.input)) throw new ToolInputError('input must be a JSON object', 'The JSON body of the command (see acp_help <command> for its contract and acp_schema).');
  return { argv: [...entry.command.split(' '), ...(positional as string[]), ...flagArgs], ...(args.input === undefined ? {} : { body: args.input }), entry };
}

/** Does this call run for minutes by design (a poll mode)? Those, and job / resumable commands, get no default timeout. */
export function isLongCall(entry: McpCommand, argv: readonly string[]): boolean {
  return entry.long || argv.some(word => word === '--watch' || word === '--until-change' || word.startsWith('--watch=') || word.startsWith('--until-change='));
}

// ---- discovery tools ----------------------------------------------------------------------------------------------------------------------

const word = (value: unknown, label: string): string => {
  const text = Array.isArray(value) ? value.join(',') : String(value);
  if (!/^[A-Za-z0-9_,.:\- ]+$/.test(text) || text.startsWith('-')) throw new ToolInputError(`Invalid ${label}`, `${label} is a name or a comma-separated list of names.`);
  return text;
};

/** `acp commands`: the compact index, narrowed by group / effect / grep, or projected onto fields. `full` is the whole catalog (acp_commands only). */
export function buildCatalogArgs(args: { group?: unknown; effect?: unknown; grep?: unknown; fields?: unknown; full?: unknown }): string[] {
  const argv = ['commands'];
  for (const key of ['group', 'effect', 'fields'] as const) if (args[key] !== undefined) argv.push(`--${key}`, word(args[key], key));
  if (args.grep !== undefined) {
    const grep = String(args.grep);
    if (grep.startsWith('-') || !grep.trim()) throw new ToolInputError('Invalid grep', 'grep is text in the command name or description, not starting with "-".');
    argv.push('--grep', grep);
  }
  if (args.full === true) argv.push('--full');
  return argv;
}

/** `acp help [group [sub]]`: the overview, a group, or one command's complete help. */
export function buildHelpArgs(args: { command?: unknown; schema?: unknown; full?: unknown }): string[] {
  const words = args.command === undefined ? [] : String(args.command).trim().split(/\s+/);
  if (words.length > 2 || words.some(item => !item || item.startsWith('-'))) throw new ToolInputError('command is "<group>" or "<group> <sub>"', 'For example "mv status"; omit it for the overview of all groups.');
  return ['help', ...words, ...(args.schema === true ? ['--schema'] : []), ...(args.full === true ? ['--full'] : [])];
}

/** `acp schema get <name>` / `acp schema list` / `acp schema example <name>` (when the catalog has it). */
export function buildSchemaArgs(args: { name?: unknown; example?: unknown }, commands: readonly McpCommand[]): string[] {
  if (args.name === undefined) {
    if (args.example === true) throw new ToolInputError('example needs a contract name', 'Pass name, for example "SubmitRequest"; acp_schema without name lists the contract names.');
    return ['schema', 'list'];
  }
  const name = String(args.name);
  if (!/^[A-Za-z0-9_.-]+$/.test(name) || name.startsWith('-')) throw new ToolInputError(`Invalid contract name ${JSON.stringify(name)}`, 'Contract names come from acp_schema without a name.');
  if (args.example === true) {
    if (!commands.some(command => command.command === 'schema example')) throw new ToolInputError('This acp version has no `schema example`', 'Read the JSON Schema with acp_schema and name only, then write the required fields.');
    return ['schema', 'example', name];
  }
  return ['schema', 'get', name];
}
