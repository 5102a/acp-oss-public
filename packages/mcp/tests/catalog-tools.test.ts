import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CLI_SCRIPT, REPO_ROOT, createAcpMcpServer } from '../src/server.ts';
import { isRefusedOnMcp, DISCOVERY_TOOLS, EXEC_TOOLS, GENERIC_TOOLS, MAX_MCP_TOOLS, ToolInputError, annotationsForEffect, buildCatalogArgs, buildGenericCall, buildHelpArgs, buildSchemaArgs, genericToolFor, loadCatalog, strictestEffect, toolCommandNames, type LoadedCatalog, type McpCommand } from '../src/catalog-tools.ts';

// The tool surface of the MCP server is generated from the command catalog the CLI prints. These tests walk it the way an agent does: list the tools, read the enums and
// annotations, call them. The catalog is read from the real CLI (acp commands --full); calls that must not need a Runtime go to a stand-in CLI that echoes what it was given.
const baseUrl = 'http://127.0.0.1:9';
const echo = resolve(import.meta.dirname, 'fixtures/echo-cli.mjs');
const catalog: LoadedCatalog = await loadCatalog({ script: CLI_SCRIPT, cwd: REPO_ROOT, baseUrl });
const byName = new Map(catalog.commands.map(command => [command.command, command]));
const commandNames = new Set(byName.keys());

async function connect(options: { cliScript?: string; catalog?: LoadedCatalog } = {}) {
  const server = createAcpMcpServer({ catalog: options.catalog ?? catalog, baseUrl, cliScript: options.cliScript ?? CLI_SCRIPT });
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair(), client = new Client({ name: 'catalog-tools-test', version: '1' });
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  return { client, tools: (await client.listTools()).tools };
}
type Tool = Awaited<ReturnType<typeof connect>>['tools'][number];
const enumOf = (tool: Tool) => (tool.inputSchema.properties!.command as { enum: string[] }).enum;
const textOf = (result: { content?: unknown }) => ((result.content as Array<{ type: string; text?: string }>).find(item => item.type === 'text')!.text)!;
const withEnv = async (values: Record<string, string>, run: () => Promise<void>) => {
  const before = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
  Object.assign(process.env, values);
  try { await run(); } finally { for (const [key, value] of Object.entries(before)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } }
};
const refused = (run: () => unknown, code: string, exitCode: number, message?: RegExp) => assert.throws(run, (error: unknown) => error instanceof ToolInputError && error.code === code && error.exitCode === exitCode && (message === undefined || message.test(`${error.message} ${error.fix}`)), `${code} ${message ?? ''}`);

test('the executing tools are generated from the catalog: every runnable command is in exactly one enum, human_only in none, and the tool count stays bounded', async () => {
  const { client, tools } = await connect();
  try {
    const names = tools.map(tool => tool.name);
    for (const name of GENERIC_TOOLS) assert.ok(names.includes(name), name);
    assert.deepEqual(names.sort(), [...GENERIC_TOOLS].sort());
    assert.ok(tools.length <= MAX_MCP_TOOLS, `${tools.length} tools, bound ${MAX_MCP_TOOLS}`);
    assert.ok(catalog.commands.length > 400, 'the whole catalog was read');
    assert.ok(tools.length < catalog.commands.length / 4, 'no tool per command');

    const reached = new Map<string, string[]>();
    for (const tool of EXEC_TOOLS) {
      const listed = enumOf(tools.find(item => item.name === tool)!);
      assert.deepEqual(listed, toolCommandNames(tool, catalog.commands), `${tool} enum is the catalog's`);
      for (const command of listed) reached.set(command, [...(reached.get(command) ?? []), tool]);
    }
    for (const command of catalog.commands) {
      const discovery = DISCOVERY_TOOLS.filter(tool => genericToolFor(command) === tool);
      const tools_ = [...(reached.get(command.command) ?? []), ...discovery];
      if (isRefusedOnMcp(command)) assert.deepEqual(tools_, [], `${command.command} (${command.mcpRefusal ?? 'human_only'}) runs through no MCP tool`);
      else assert.equal(tools_.length, 1, `${command.command} reachable through exactly one generic tool, got ${tools_.join(',')}`);
    }
    assert.ok(catalog.commands.some(command => command.effect === 'human_only'), 'the catalog has human_only commands to keep out');
    for (const command of catalog.commands.filter(item => item.effect === 'human_only')) for (const tool of tools) assert.ok(!(tool.inputSchema.properties?.command as { enum?: string[] } | undefined)?.enum?.includes(command.command), `${tool.name} offers ${command.command}`);
    // The commands that are only discovery are served by the discovery tools; the effect decides for the rest.
    assert.equal(genericToolFor(byName.get('commands')!), 'acp_catalog');
    assert.equal(genericToolFor(byName.get('help')!), 'acp_help');
    assert.equal(genericToolFor(byName.get('schema get')!), 'acp_schema');
    assert.equal(genericToolFor(byName.get('tasks list')!), 'acp_read');
    assert.equal(genericToolFor(byName.get('projects create')!), 'acp_write');
    assert.equal(genericToolFor(byName.get('submit')!), 'acp_spend');
    assert.match(client.getInstructions() ?? '', new RegExp(catalog.revision), 'the instructions name the catalog revision the tools were built from');
  } finally { await client.close(); }
});

test('annotations follow the effect: read is read-only, writes are not destructive, paid and external_model are destructive and open-world; every tool has them', async () => {
  const { client, tools } = await connect();
  try {
    const of = (name: string) => tools.find(tool => tool.name === name)!;
    assert.deepEqual(of('acp_read').annotations, annotationsForEffect('read'));
    assert.deepEqual(of('acp_write').annotations, annotationsForEffect('runtime_write'));
    assert.deepEqual(of('acp_spend').annotations, annotationsForEffect('paid'));
    assert.deepEqual([of('acp_read').annotations!.readOnlyHint, of('acp_read').annotations!.openWorldHint], [true, false]);
    assert.deepEqual([of('acp_write').annotations!.readOnlyHint, of('acp_write').annotations!.destructiveHint, of('acp_write').annotations!.openWorldHint], [false, false, false]);
    assert.deepEqual([of('acp_spend').annotations!.readOnlyHint, of('acp_spend').annotations!.destructiveHint, of('acp_spend').annotations!.openWorldHint], [false, true, true]);
    for (const name of DISCOVERY_TOOLS) assert.equal(of(name).annotations!.readOnlyHint, true, name);
    for (const tool of tools) {
      const annotations = tool.annotations!;
      assert.ok(annotations, `${tool.name} has annotations`);
      for (const key of ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint'] as const) assert.equal(typeof annotations[key], 'boolean', `${tool.name}.${key}`);
    }
    assert.match(of('acp_spend').description!, /money/i, 'the description says it may cost money');
    assert.match(of('acp_spend').description!, /paid gate/i);
    assert.match(of('acp_catalog').description!, /human_only/);
    assert.deepEqual(strictestEffect(['read', 'paid', 'local_write']), 'paid');
    assert.deepEqual(strictestEffect(['read']), 'read');
  } finally { await client.close(); }
});

test('the adapter refuses before anything runs: wrong effect class, human_only, undeclared or forbidden flags, flag-looking positionals, a wrong number of positionals', () => {
  const call = (tool: Parameters<typeof buildGenericCall>[0], args: Parameters<typeof buildGenericCall>[1]) => buildGenericCall(tool, args, catalog.commands);
  // effect class
  refused(() => call('acp_write', { command: 'tasks list' }), 'VALIDATION_FAILED', 2, /acp_read/);
  refused(() => call('acp_read', { command: 'projects create' }), 'VALIDATION_FAILED', 2, /acp_write/);
  refused(() => call('acp_write', { command: 'submit' }), 'VALIDATION_FAILED', 2, /acp_spend/);
  refused(() => call('acp_spend', { command: 'tasks list' }), 'VALIDATION_FAILED', 2, /acp_read/);
  refused(() => call('acp_read', { command: 'help' }), 'VALIDATION_FAILED', 2, /acp_help/);
  refused(() => call('acp_read', { command: 'no such command' }), 'VALIDATION_FAILED', 2, /acp_catalog/);
  // human_only: nobody runs it, through any tool and through the alias
  for (const command of catalog.commands.filter(item => item.effect === 'human_only')) for (const tool of [...EXEC_TOOLS, null] as const) refused(() => call(tool, { command: command.command }), 'AGENT_POLICY_VIOLATION', 22, /web page/);
  // flags: only the declared ones, never the Runtime target, the body file or help
  refused(() => call('acp_read', { command: 'tasks list', flags: { nope: true } }), 'VALIDATION_FAILED', 2, /no flag --nope/);
  refused(() => call('acp_read', { command: 'tasks list', flags: { 'base-url': 'http://127.0.0.1:1' } }), 'VALIDATION_FAILED', 2, /ACP_URL/);
  refused(() => call('acp_read', { command: 'tasks list', flags: { 'input-file': 'private.json' } }), 'VALIDATION_FAILED', 2, /input/);
  refused(() => call('acp_read', { command: 'tasks list', flags: { help: true } }), 'VALIDATION_FAILED', 2, /acp_help/);
  refused(() => call('acp_read', { command: 'tasks list', flags: { 'Bad Name': true } }), 'VALIDATION_FAILED', 2);
  refused(() => call('acp_read', { command: 'mv status', flags: { watch: 'yes' } }), 'VALIDATION_FAILED', 2, /switch/);
  refused(() => call('acp_read', { command: 'mv status', flags: { 'run-root': true } }), 'VALIDATION_FAILED', 2, /needs a value/);
  refused(() => call('acp_read', { command: 'mv status', flags: [] as never }), 'VALIDATION_FAILED', 2, /object/);
  // positionals
  refused(() => call('acp_read', { command: 'status', positional: ['--base-url'] }), 'VALIDATION_FAILED', 2, /starts with "-"/);
  refused(() => call('acp_read', { command: 'status' }), 'VALIDATION_FAILED', 2, /task_handle/);
  refused(() => call('acp_read', { command: 'tasks list', positional: ['x'] }), 'VALIDATION_FAILED', 2, /no positional/);
  refused(() => call('acp_read', { command: 'status', positional: [1 as never] }), 'VALIDATION_FAILED', 2, /strings/);
  // the body
  refused(() => call('acp_write', { command: 'projects create', input: [] as never }), 'VALIDATION_FAILED', 2, /object/);
});

test('what passes is the CLI argv: command words, positionals, declared flags as --name=value (a switch as --name, false omitted), the body separately', () => {
  const call = (tool: Parameters<typeof buildGenericCall>[0], args: Parameters<typeof buildGenericCall>[1]) => buildGenericCall(tool, args, catalog.commands);
  assert.deepEqual(call('acp_read', { command: 'status', positional: ['task_1'] }).argv, ['status', 'task_1']);
  assert.deepEqual(call('acp_read', { command: 'mv status', flags: { 'run-root': 'R', watch: true, 'until-change': false, interval: 5, 'data-dir': '--odd value' } }).argv,
    ['mv', 'status', '--run-root=R', '--watch', '--interval=5', '--data-dir=--odd value'], 'a number becomes its text, a false switch is left out, a value that looks like a flag stays a value');
  assert.deepEqual(call('acp_spend', { command: 'graph job-submit', positional: ['p', 'n'], flags: { 'dry-run': true, confirm: 'tok' }, input: { idempotency_key: 'k' } }).argv, ['graph', 'job-submit', 'p', 'n', '--dry-run', '--confirm=tok']);
  assert.deepEqual(call('acp_write', { command: 'projects create', input: { name: 'x' } }).body, { name: 'x' });
  assert.equal(call('acp_write', { command: 'projects create' }).body, undefined, 'no body unless input is given');
  assert.deepEqual(call('acp_read', { command: 'tasks list', flags: { json: true } }).argv, ['tasks', 'list', '--json'], 'the CLI-wide no-op --json is not an undeclared flag');
  // Every command now has a CommandSpec (phase 2); its declared flags are what the generic tools accept.
  const promo = byName.get('production-media promo-render')!;
  assert.equal(promo.declared, true);
  for (const flag of ['job-root', 'out']) assert.ok(Object.keys(promo.flags).includes(flag), flag);
  assert.deepEqual(call('acp_write', { command: 'production-media promo-render', flags: { 'job-root': 'J', out: 'out' } }).argv, ['production-media', 'promo-render', '--job-root=J', '--out=out']);
  refused(() => call('acp_write', { command: 'production-media promo-render', flags: { bogus: 'x' } }), 'VALIDATION_FAILED', 2, /no flag --bogus/);
  // A renamed flag keeps its old spelling (the catalog lists it as an alias): the call is made with the canonical name, as the CLI would map it, so the CLI raises no alias note.
  assert.deepEqual(promo.aliases, { output: 'out' });
  assert.deepEqual(call('acp_write', { command: 'production-media promo-render', flags: { 'job-root': 'J', output: 'out' } }).argv, ['production-media', 'promo-render', '--job-root=J', '--out=out']);
  refused(() => call('acp_write', { command: 'production-media promo-render', flags: { out: 'a', output: 'b' } }), 'VALIDATION_FAILED', 2, /--out is given twice \(as --out and --output\)/);
  refused(() => call('acp_write', { command: 'production-media promo-render', flags: { bogus: 'x' } }), 'VALIDATION_FAILED', 2, /--out \(alias --output\)/);
  const withAliases = catalog.commands.filter(command => command.aliases);
  assert.ok(withAliases.length >= 10, 'the catalog has renamed flags');
  for (const command of withAliases) for (const [alias, canonical] of Object.entries(command.aliases!)) {
    assert.ok(Object.hasOwn(command.flags, canonical) && !Object.hasOwn(command.flags, alias), `${command.command}: --${alias} is an alias of the declared --${canonical}`);
    const tool = genericToolFor(command);
    if (tool === 'acp_read' || tool === 'acp_write' || tool === 'acp_spend') {
      const prepared = call(tool, { command: command.command, positional: Array.from({ length: command.positional?.min ?? 0 }, () => 'x'), flags: { [alias]: command.flags[canonical] === 'bool' ? true : 'v' } });
      assert.ok(prepared.argv.some(word => word === `--${canonical}` || word === `--${canonical}=v`), `${command.command}: --${alias} -> --${canonical} in ${prepared.argv.join(' ')}`);
      assert.ok(!prepared.argv.some(word => word === `--${alias}` || word.startsWith(`--${alias}=`)), `${command.command}: the alias is not passed on`);
    }
  }
  // The alias runs the command through whichever tool its effect belongs to.
  assert.deepEqual(call(null, { command: 'submit', input: {} }).argv, ['submit']);
  assert.equal(call(null, { command: 'tasks list' }).entry.effect, 'read');
});

test('discovery tools build the CLI catalog, help and schema views', () => {
  assert.deepEqual(buildCatalogArgs({}), ['commands']);
  assert.deepEqual(buildCatalogArgs({ group: 'mv', effect: ['paid', 'human_only'], grep: 'status', fields: 'command,flags' }), ['commands', '--group', 'mv', '--effect', 'paid,human_only', '--fields', 'command,flags', '--grep', 'status']);
  assert.deepEqual(buildCatalogArgs({ full: true }), ['commands', '--full']);
  refused(() => buildCatalogArgs({ grep: '--full' }), 'VALIDATION_FAILED', 2);
  refused(() => buildCatalogArgs({ group: '--x' }), 'VALIDATION_FAILED', 2);
  assert.deepEqual(buildHelpArgs({}), ['help']);
  assert.deepEqual(buildHelpArgs({ command: 'mv status', schema: true }), ['help', 'mv', 'status', '--schema']);
  refused(() => buildHelpArgs({ command: 'mv status extra' }), 'VALIDATION_FAILED', 2);
  refused(() => buildHelpArgs({ command: '--full' }), 'VALIDATION_FAILED', 2);
  assert.deepEqual(buildSchemaArgs({}, catalog.commands), ['schema', 'list']);
  assert.deepEqual(buildSchemaArgs({ name: 'SubmitRequest' }, catalog.commands), ['schema', 'get', 'SubmitRequest']);
  refused(() => buildSchemaArgs({ name: '../x' }, catalog.commands), 'VALIDATION_FAILED', 2);
  refused(() => buildSchemaArgs({ example: true }, catalog.commands), 'VALIDATION_FAILED', 2);
  const withExample: McpCommand[] = [...catalog.commands, { ...byName.get('schema get')!, command: 'schema example' }];
  assert.deepEqual(buildSchemaArgs({ name: 'SubmitRequest', example: true }, withExample), ['schema', 'example', 'SubmitRequest'], 'example is offered when the CLI has it');
  refused(() => buildSchemaArgs({ name: 'SubmitRequest', example: true }, catalog.commands.filter(command => command.command !== 'schema example')), 'VALIDATION_FAILED', 2, /schema example/);
  assert.deepEqual(buildSchemaArgs({ name: 'SubmitRequest', example: true }, catalog.commands), ['schema', 'example', 'SubmitRequest'], 'this CLI has schema example');
});

test('through the real CLI: acp_catalog, acp_help, acp_schema and all six tools answer offline with the CLI\'s own JSON', { timeout: 120_000 }, async () => {
  const { client } = await connect();
  try {
    const index = await client.callTool({ name: 'acp_catalog', arguments: {} });
    assert.equal(index.isError ?? false, false);
    const parsed = JSON.parse(textOf(index));
    assert.deepEqual([parsed.view, parsed.catalog_revision, parsed.total], ['index', catalog.revision, catalog.commands.length], 'the tools were built from the catalog the CLI still prints');
    assert.ok(textOf(index).length < 100_000, 'the compact index, not the catalog');
    const narrowed = JSON.parse(textOf(await client.callTool({ name: 'acp_catalog', arguments: { group: 'mv', effect: ['paid', 'human_only'] } })));
    assert.ok(narrowed.commands.length > 0 && narrowed.commands.every((row: { command: string; effect: string }) => row.command.startsWith('mv ') && ['paid', 'human_only'].includes(row.effect)));
    const help = JSON.parse(textOf(await client.callTool({ name: 'acp_help', arguments: { command: 'mv status' } })));
    assert.equal(help.view, 'command'); assert.deepEqual(help.commands.map((row: { command: string }) => row.command), ['mv status']);
    // renamed flags: the help names the canonical flag and its aliases (the CLI's own JSON, passed through untouched)
    const renamed = JSON.parse(textOf(await client.callTool({ name: 'acp_help', arguments: { command: 'production-media promo-render' } })));
    assert.deepEqual(renamed.commands[0].flags.out.aliases, ['output']); assert.match(renamed.commands[0].flags.out.description, /别名：--output/);
    const list = await client.callTool({ name: 'acp_schema', arguments: {} });
    assert.equal(list.isError ?? false, false); assert.ok(JSON.parse(textOf(list)).schemas.includes('SubmitRequest'));
    const schema = await client.callTool({ name: 'acp_schema', arguments: { name: 'SubmitRequest' } });
    assert.equal(schema.isError ?? false, false); assert.equal(JSON.parse(textOf(schema)).$ref, '#/definitions/SubmitRequest');
    const example = await client.callTool({ name: 'acp_schema', arguments: { name: 'SubmitRequest', example: true } });
    assert.equal(example.isError ?? false, byName.has('schema example') ? false : true, 'example needs `schema example` in the CLI');
    const badGroup = await client.callTool({ name: 'acp_catalog', arguments: { group: 'no-such-group' } });
    assert.equal(badGroup.isError, true, 'an unknown group is a VALIDATION_FAILED failure');
    assert.equal((badGroup.structuredContent as { exit_code: number }).exit_code, 2);
  } finally { await client.close(); }
});

test('calls reach the CLI as the checked argv, with the body on stdin and without the process\'s human or operator credential; structuredContent is the whole result', { timeout: 120_000 }, async () => {
  await withEnv({ ACP_SOP_HUMAN_TOKEN: 'human-secret', ACP_SOP_OPERATOR_TOKEN: 'operator-secret' }, async () => {
    const { client, tools } = await connect({ cliScript: echo });
    try {
      const read = await client.callTool({ name: 'acp_read', arguments: { command: 'mv status', flags: { 'run-root': 'R', watch: true } } });
      assert.equal(read.isError ?? false, false);
      const readEcho = (read.structuredContent as { echo: { argv: string[]; human: string; operator: string; url: string }; exit_class: string }).echo;
      assert.deepEqual(readEcho.argv, ['mv', 'status', '--run-root=R', '--watch']);
      assert.deepEqual([readEcho.human, readEcho.operator, readEcho.url], ['', '', baseUrl]);
      assert.equal((read.structuredContent as { exit_class: string }).exit_class, 'ok');
      const write = await client.callTool({ name: 'acp_write', arguments: { command: 'projects create', input: { name: 'x' } } });
      const writeEcho = (write.structuredContent as { echo: { argv: string[]; stdin: string } }).echo;
      assert.deepEqual(writeEcho.argv, ['projects', 'create', '--input-file', '-']); assert.deepEqual(JSON.parse(writeEcho.stdin), { name: 'x' });
      // Refused inputs never start a process: the echo CLI would have answered ok.
      for (const [name, args, code] of [
        ['acp_read', { command: 'tasks list', flags: { 'base-url': 'http://127.0.0.1:1' } }, 'VALIDATION_FAILED'],
        ['acp_read', { command: 'tasks list', flags: { 'input-file': 'x.json' } }, 'VALIDATION_FAILED'],
        ['acp_read', { command: 'tasks list', flags: { nope: 'x' } }, 'VALIDATION_FAILED'],
        ['acp_read', { command: 'status', positional: ['--help'] }, 'VALIDATION_FAILED'],
      ] as const) {
        const result = await client.callTool({ name, arguments: args });
        assert.equal(result.isError, true, JSON.stringify(args));
        assert.equal(JSON.parse(textOf(result)).code, code); assert.equal((result.structuredContent as { exit_code: number }).exit_code, 2);
      }
      // A command outside the tool's enum is refused by the schema, with a short answer that names the right tool.
      const wrong = await client.callTool({ name: 'acp_write', arguments: { command: 'tasks list' } });
      assert.equal(wrong.isError, true); assert.match(textOf(wrong), /acp_read/); assert.ok(textOf(wrong).length < 600);
      const human = await client.callTool({ name: 'acp_write', arguments: { command: 'production-plan review', positional: ['p', 'final'] } });
      assert.equal(human.isError, true); assert.ok(!textOf(human).includes('"echo"'), 'no process ran');
      assert.ok(tools.length > 0);
    } finally { await client.close(); }
  });
});

test('a read has a time limit and a long call has none; a poll mode is long; output past the cap comes back as a file', { timeout: 120_000 }, async () => {
  await withEnv({ ACP_MCP_READ_TIMEOUT_MS: '400', ACP_ECHO_SLEEP_MS: '2500' }, async () => {
    const { client } = await connect({ cliScript: echo });
    try {
      const slowRead = await client.callTool({ name: 'acp_read', arguments: { command: 'tasks list' } });
      assert.equal(slowRead.isError, false, 'retry_later is a state, not a failure');
      assert.deepEqual([(slowRead.structuredContent as { exit_code: number }).exit_code, (slowRead.structuredContent as { exit_class: string }).exit_class], [26, 'retry_later']);
      const poll = await client.callTool({ name: 'acp_read', arguments: { command: 'mv status', flags: { 'run-root': 'R', 'until-change': true } } });
      assert.equal((poll.structuredContent as { exit_class: string }).exit_class, 'ok', 'a poll mode waits');
      const write = await client.callTool({ name: 'acp_write', arguments: { command: 'projects create', input: { name: 'x' } } });
      assert.equal((write.structuredContent as { exit_class: string }).exit_class, 'ok', 'a write has no default limit');
      // No read runs as a job since music-eval progress went with the old music routes (2026-11-07); executor.test.ts checks the mode rule on a stand-in entry.
    } finally { await client.close(); }
  });
  await withEnv({ ACP_MCP_MAX_OUTPUT_BYTES: '2048', ACP_ECHO_BYTES: '60000' }, async () => {
    const { client } = await connect({ cliScript: echo });
    try {
      const big = await client.callTool({ name: 'acp_read', arguments: { command: 'tasks list' } });
      assert.equal(big.isError ?? false, false);
      const wrapper = JSON.parse(textOf(big));
      assert.ok(textOf(big).length < 2000, 'the answer is small');
      assert.deepEqual([wrapper.output_truncated, wrapper.exit_class], [true, 'ok']);
      assert.equal(createHash('sha256').update(readFileSync(wrapper.output_file)).digest('hex'), wrapper.output_sha256);
      assert.equal(readFileSync(wrapper.output_file).length, wrapper.output_bytes);
      assert.deepEqual([(big.structuredContent as { output_truncated: boolean }).output_truncated, (big.structuredContent as { output_file: string }).output_file], [true, wrapper.output_file]);
      rmSync(dirname(wrapper.output_file), { recursive: true, force: true });
    } finally { await client.close(); }
  });
});
