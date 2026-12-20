import { machineNetwork, CliResultBase } from '@acp/contract/system';
import { effectiveExitCode, exitCodeIsError, mcpMaxOutputBytes, overflowResult, protocolResult, structuredResult } from './cli-process.ts';
import { createCliExecutor, type CliExecutor } from './executor.ts';
import { ToolInputError, TOOL_EFFECTS, annotationsForEffect, buildCatalogArgs, buildGenericCall, buildHelpArgs, buildSchemaArgs, commandKeyOfArgv, genericToolFor, isLongCall, isRefusedOnMcp, mcpRefusalText, strictestEffect, toolCommandNames, type ExecTool, type LoadedCatalog, type McpCommand } from './catalog-tools.ts';
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { readFileSync } from 'node:fs';

/**
 * Agent-facing MCP adapter. The server uses the official MCP SDK and keeps the
 * deliberate Agent -> MCP -> CLI machine-protocol boundary. It never parses
 * human-formatted terminal output and never talks to a provider directly.
 *
 * The tool surface is generated from the command catalog the CLI prints (catalog-tools.ts): acp_catalog / acp_help / acp_schema discover, acp_read / acp_write / acp_spend
 * run one catalog command by effect class, and no human_only command is runnable.
 */

const __dirname = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(__dirname, "..", "..", "..");
export const CLI_SCRIPT = resolve(REPO_ROOT, "packages", "cli", "src", "index.ts");
const MCP_VERSION: string = JSON.parse(readFileSync(resolve(__dirname, '..', 'package.json'), 'utf8')).version;

const INSTRUCTIONS = (revision: string) => [
  "ACP MCP: a thin adapter over the `acp` CLI. Every tool runs one CLI command against the Runtime (the target is ACP_URL of this server, default the production Runtime http://127.0.0.1:8789) and returns the CLI's JSON unchanged. Product rules are in docs/product-spec.md; the command surface is the CLI's own help.",
  `Discover progressively, never dump the catalog: acp_catalog with no arguments is a compact index (command, effect, mode, resumable, dry_run, first sentence); narrow it with group, effect (comma lists) and grep, project full entries with fields (for example command,flags,exit_codes). acp_help {command: "mv status"} is one command's complete help (flags, positional, inputs, outputs, examples, recovery; schema:true expands large schemas); acp_schema {name} is a contract's JSON Schema. catalog_revision is in every answer: the same value means what you read is still current. This server built its tools from catalog_revision ${revision}; if acp_catalog shows another one, the CLI changed under it - restart the MCP server. From a shell, \`acp help\`, \`acp help <group>\` and \`acp help <group> <command>\` give the same views.`,
  "Run a command with acp_read (effect read), acp_write (local_write, runtime_write) or acp_spend (paid, external_model), each {command, positional, flags, input}: command is one of that tool's enum, positional are the command's positional arguments in order, flags are the command's declared flags by name without the leading -- (a switch is true or false), input is the JSON body. A flag the command does not declare, --base-url, --input-file and --help are refused before anything runs.",
  "Every result is JSON with the same protocol fields at the top: ok, exit_code, exit_class, state, error {code, message, fix, fix_code, request_id, details}, next {actor, action, command, argv, detail}. structuredContent repeats them (acp_read, acp_write and acp_spend return the whole result there; a list result is {ok, exit_code, exit_class, result}). Switch on exit_class and run next.argv with the acp launcher.",
  "Read the result by exit code and next.command. Each code has a class (the exit_codes table of acp_catalog / acp help): ok 0; failure 2, 3, 4, 5, 6, 10, 22 and the other codes - fix the input (error.fix says how), or for 22 only the user may do this; waiting_user 21 - tell the user what to click; in_progress 24 - run next.command to continue, do not start over; unknown 25 - read the original task or receipt with a read-only command and never resubmit; retry_later 26 - Runtime draining, run the same command again later; paid_gate 27 awaiting the user's paid confirmation, 28 and 29 cap reached or safety stop (acp paid caps).",
  "Only the failure class is returned with isError true. Every other nonzero exit (waiting_user, in_progress, unknown, retry_later, paid_gate) is a state to act on, not a failure: isError is false and the CLI's own JSON says what to do.",
  "human_only decisions (confirming a storyboard, sample, song or release, accepting a stage or baseline proposal, purging a project) are made by the user on the web page; the CLI refuses them with exit 22 and no MCP tool runs them. Read the state with a read command and tell the user what to click. Two more kinds of command run through no MCP tool (they are in no enum; acp_catalog marks them mcp_access refused with mcp_refusal saying why): commands that need the user's or the operator's own credential, which this server never hands over, and production operations (drain, resume, restart, migrations, operator scripts, host resource tooling). A session with a shell runs those with the CLI directly; an agent that only has MCP asks the user. Commands marked mcp_access elevated (rewriting the skill registry or agent bindings, lifting a paid safety stop, starting or stopping the local ComfyUI service) are for trusted clients only.",
  "acp_spend commands (paid, external_model) may cost money or call external models. They go through the Runtime paid gate: they quote first, need the user's authorization where the gate asks for it, and carry an idempotency key or task id - resume with that key, never with a fresh one. Call them only for work the user asked for.",
  "Limits: a read command that is not a poll mode stops after 120 s (ACP_MCP_READ_TIMEOUT_MS); commands that run or wait (job, resumable, writes) have no default limit (ACP_MCP_TOOL_TIMEOUT_MS sets one). Output past 8 MB (ACP_MCP_MAX_OUTPUT_BYTES) is written to a file: the result then carries output_file, output_sha256 and output_bytes instead of the text. Short read commands run inside this server (milliseconds), everything else in a CLI process (about a second of start-up); `_meta[\"acp/executor\"]` of a result says which, and ACP_MCP_EXECUTOR=subprocess turns the in-process route off.",
].join("\n");

export interface AcpMcpServerOptions {
  /** Runtime the CLI calls (default ACP_URL, else the production Runtime). */
  baseUrl?: string;
  /** CLI entry and working directory (default this repository). */
  cliScript?: string;
  cwd?: string;
  /** The catalog the tools are built from: what the CLI prints (loadCatalog reads it with `acp commands --full`). */
  catalog: LoadedCatalog;
  /** How commands are run: in-process for short reads, in a CLI subprocess for the rest (executor.ts). Default: one built from the options above and ACP_MCP_EXECUTOR. */
  executor?: CliExecutor;
}

type Prepared = { argv: string[]; body?: unknown };

/**
 * The answer to a command outside a tool's enum: short (zod would list every name), and it says where the command belongs. A command that is refused on MCP (human_only, a user or
 * operator credential, a production operation) is in no enum at all: the MCP SDK rejects it while validating the arguments, before any handler runs, so this text is all the caller
 * learns, and it names the refusal and what to do instead.
 */
const unknownCommand = (tool: string, byName: ReadonlyMap<string, McpCommand>) => (issue: { code?: string; input?: unknown }) => {
  if (issue.code !== 'invalid_value') return undefined;
  const entry = typeof issue.input === 'string' ? byName.get(issue.input) : undefined;
  if (entry && isRefusedOnMcp(entry)) { const refusal = mcpRefusalText(entry); return { message: `${refusal.message}. ${refusal.fix}` }; }
  return { message: `Not a command ${tool} runs. acp_read runs read commands, acp_write local_write and runtime_write, acp_spend paid and external_model; human_only commands, commands that need the user's or the operator's credential, and production operations run through no MCP tool. Find the command and its effect with acp_catalog (grep / effect).` };
};

export function createAcpMcpServer(options: AcpMcpServerOptions): McpServer {
  const baseUrl = options.baseUrl ?? machineNetwork(process.env, { host: { resolve, readFile: path => readFileSync(path, 'utf8'), platform: process.platform } }).runtimeUrl, script = options.cliScript ?? CLI_SCRIPT, cwd = options.cwd ?? REPO_ROOT;
  const commands = options.catalog.commands, byName = new Map(commands.map(command => [command.command, command])), commandNames = new Set(byName.keys());
  const executor = options.executor ?? createCliExecutor({ script, cwd, baseUrl, commands });

  /** A command that only reads and is not a poll mode gets the read timeout; everything else waits for its own result. */
  const timeoutKind = (argv: readonly string[]) => {
    const key = commandKeyOfArgv(argv, commandNames), entry = key === undefined ? undefined : byName.get(key);
    return entry?.effect === 'read' && !isLongCall(entry, argv) ? 'read' as const : 'long' as const;
  };

  /** One CLI call, whatever tool asked for it. `full`: the tool registers the CliResultBase output schema and always returns the whole result as structuredContent. */
  async function invoke(name: string, prepare: () => Prepared, full: boolean) {
    try {
      const { argv, body } = prepare();
      const result = await executor.run({ argv, body, kind: timeoutKind(argv) });
      if (result.stderr.trim()) console.error(`[acp-mcp:${name}] ${result.stderr.trim()}`);
      // A CLI that printed nothing is reported in the protocol's shape too (a clean exit with no output is an internal error).
      const silent = !result.overflow && !result.stdout.trim(), settled = effectiveExitCode(result.exitCode, result.stdout), exitCode = silent && settled === 0 ? 10 : settled;
      const text = result.overflow ? JSON.stringify(overflowResult(exitCode, result.overflow, mcpMaxOutputBytes()))
        : silent ? JSON.stringify(protocolResult(exitCode, { code: "INTERNAL_ERROR", message: result.stderr.trim() || `CLI exited ${result.exitCode} without output`, fix: "Inspect Runtime and CLI logs." })) : result.stdout.trim();
      // Waiting states (21 user, 24 in progress, 25 unknown, 26 retry later, 27 awaiting paid confirmation) are results to act on, not failures; the text is the CLI's own.
      const structuredContent = structuredResult(exitCode, text, full, result.exitCode);
      return { content: [{ type: "text" as const, text }], ...(structuredContent ? { structuredContent } : {}), isError: exitCodeIsError(exitCode), _meta: { 'acp/executor': result.executedIn } };
    } catch (error) {
      const refused = error instanceof ToolInputError;
      const message = error instanceof Error ? error.message : String(error);
      const failure = protocolResult(refused ? error.exitCode : 10, refused ? { code: error.code, message, fix: error.fix } : { code: "INTERNAL_ERROR", message, fix: "Inspect MCP and CLI configuration." });
      return { content: [{ type: "text" as const, text: JSON.stringify(failure) }], ...(full ? { structuredContent: failure } : { structuredContent: { ok: false, exit_code: failure.exit_code, exit_class: failure.exit_class, error: failure.error } }), isError: true };
    }
  }

  const server = new McpServer(
    { name: "acp-mcp", version: MCP_VERSION },
    { instructions: INSTRUCTIONS(options.catalog.revision) },
  );
  const nameList = z.union([z.string().min(1), z.array(z.string().min(1))]);

  // ---- discovery (offline, read-only) ----
  const discovery = annotationsForEffect('read');
  const catalogInput = {
    group: nameList.optional().describe('Only these command groups (see acp_help), string or list'),
    effect: nameList.optional().describe('Only these effects: read, local_write, runtime_write, external_model, paid, human_only'),
    grep: z.string().min(1).optional().describe('Text in the command name or description'),
    fields: nameList.optional().describe('Project full entries onto these keys, for example command,flags,exit_codes'),
  };
  server.registerTool('acp_catalog', {
    title: 'ACP command catalog',
    description: 'Discover the registered ACP CLI commands offline (no Runtime, no provider): the same catalog the tools below are generated from. Default: a compact index (command, effect, mode, resumable, dry_run, first sentence); narrow with group / effect / grep, project entries with fields. Commands with effect human_only are decisions only the user makes on the web page: no tool runs them, read their state with a read command and tell the user what to click. catalog_revision in the answer changes whenever the catalog does.',
    inputSchema: catalogInput, annotations: discovery,
  }, args => invoke('acp_catalog', () => ({ argv: buildCatalogArgs(args) }), false));
  server.registerTool('acp_help', {
    title: 'ACP command help',
    description: 'Complete help of one command ("mv status") or one group ("mv"): flags with types, positional arguments, input and output contracts, examples, exit codes and recovery. Without command, the overview of all groups. Offline, nothing is executed.',
    inputSchema: { command: z.string().min(1).optional().describe('"<group>" or "<group> <sub>", for example "mv status"'), schema: z.boolean().optional().describe('Expand JSON Schemas that are omitted for size') }, annotations: discovery,
  }, args => invoke('acp_help', () => ({ argv: buildHelpArgs(args) }), false));
  server.registerTool('acp_schema', {
    title: 'ACP contract schema',
    description: 'The JSON Schema of a public contract by name (the input_schema / output_schema names acp_help shows); with example:true a minimal skeleton of the required fields when this acp version offers `schema example`. Without name, the list of contract names. Offline.',
    inputSchema: { name: z.string().min(1).optional().describe('Contract name, for example SubmitRequest'), example: z.boolean().optional().describe('A skeleton with the required fields instead of the schema') }, annotations: discovery,
  }, args => invoke('acp_schema', () => ({ argv: buildSchemaArgs(args, commands) }), false));

  // ---- executing tools, one per effect class; the command enum is the catalog's ----
  const execInput = (tool: ExecTool) => ({
    command: z.enum(toolCommandNames(tool, commands) as [string, ...string[]], { error: unknownCommand(tool, byName) }).describe('The catalog command to run, for example "tasks list"; find it with acp_catalog'),
    positional: z.array(z.string()).default([]).describe('The command\'s positional arguments in order (acp_help shows them); a value cannot start with "-"'),
    flags: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).default({}).describe('Declared flags by name without the leading --; a switch is true or false'),
    input: z.record(z.string(), z.unknown()).optional().describe('The JSON body for a command that takes --input-file (see acp_help / acp_schema for its contract)'),
  });
  const execTool = (tool: ExecTool, title: string, description: string) => server.registerTool(tool, {
    title, description, inputSchema: execInput(tool),
    // The result protocol (docs/cli-operations.md): ok, exit_code, exit_class, state, error, next at the top, the command's own fields beside them; a list result is {ok, exit_code, exit_class, result}.
    outputSchema: CliResultBase,
    annotations: annotationsForEffect(strictestEffect([...TOOL_EFFECTS[tool]])),
  }, args => invoke(tool, () => buildGenericCall(tool, args, commands), true));
  execTool('acp_read', 'Run an ACP read command',
    'Run one `acp` command whose effect is read: status, lists, gets, previews, quotes, doctor. It changes nothing. command is one of the read commands of the catalog (acp_catalog lists them; acp_help shows flags, positional arguments and examples). Returns the CLI\'s JSON; exit_class says what to do next. A read stops after 120 s (ACP_MCP_READ_TIMEOUT_MS) unless it is a poll mode (--watch, --until-change).');
  execTool('acp_write', 'Run an ACP write command',
    'Run one `acp` command whose effect is local_write or runtime_write: it creates or changes files, projects, songs, graph nodes or other Runtime state. It never spends money or calls an external model (those are acp_spend). Same arguments as acp_read. Long-running commands wait for their own result: exit 24 means in progress (run next.command), 25 unknown (read the original task, never resubmit).');
  execTool('acp_spend', 'Run an ACP paid or external-model command',
    'Run one `acp` command whose effect is paid or external_model: generation, rendering, model reviews. It may cost money and call external models. The Runtime paid gate and the caps apply: the command quotes first, exit 27 awaits the user\'s confirmation, 28 and 29 are cap and safety stops; resume with the original idempotency key or task id, never a fresh one. Call it only for work the user asked for. Same arguments as acp_read.');

  return server;
}
