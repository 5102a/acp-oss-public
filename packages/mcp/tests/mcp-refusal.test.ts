import test from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CLI_SCRIPT, REPO_ROOT, createAcpMcpServer } from '../src/server.ts';
import { EXEC_TOOLS, ToolInputError, buildGenericCall, isRefusedOnMcp, loadCatalog, type LoadedCatalog } from '../src/catalog-tools.ts';

// docs/plans/mcp-capability-boundary-plan-20261107.md item A2, from the MCP side: a command the catalog marks mcp_access refused (a user / operator credential, a production operation)
// is in no executing tool's enum, like a human_only one, and an agent that asks for it learns why and what to do instead.
const baseUrl = 'http://127.0.0.1:9';
const catalog: LoadedCatalog = await loadCatalog({ script: CLI_SCRIPT, cwd: REPO_ROOT, baseUrl });
const byName = new Map(catalog.commands.map(command => [command.command, command]));

async function connect() {
  const skipped: string[] = [];
  const server = createAcpMcpServer({ catalog, baseUrl });
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair(), client = new Client({ name: 'mcp-refusal-test', version: '1' });
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  return { client, skipped, tools: (await client.listTools()).tools };
}
const textOf = (result: { content?: unknown }) => ((result.content as Array<{ type: string; text?: string }>).find(item => item.type === 'text')!.text)!;

test('the catalog marks the refused commands, and none of them is in an executing tool\'s enum', async () => {
  for (const [name, refusal] of [['service drain', 'operator_operation'], ['ops sop-operator', 'operator_operation'], ['sop budget-set', 'operator_credential'], ['music-workspace human-record', 'user_credential']] as const) {
    const entry = byName.get(name)!;
    assert.equal(entry.mcpAccess, 'refused', name);
    assert.equal(entry.mcpRefusal, refusal, name);
  }
  assert.equal(byName.get('paid release')!.mcpAccess, 'elevated');
  assert.equal(byName.get('tasks list')!.mcpAccess, undefined);
  const { client, skipped, tools } = await connect();
  try {
    assert.deepEqual(skipped, [], 'no named tool maps to a refused command');
    const refused = new Set(catalog.commands.filter(isRefusedOnMcp).map(command => command.command));
    for (const tool of tools.filter(tool => (EXEC_TOOLS as readonly string[]).includes(tool.name))) {
      const options = (tool.inputSchema.properties!.command as { enum: string[] }).enum;
      assert.deepEqual(options.filter(name => refused.has(name)), [], `${tool.name} offers a refused command`);
    }
    // The elevated commands are still offered (the default profile is full).
    const write = tools.find(tool => tool.name === 'acp_write')!;
    assert.ok((write.inputSchema.properties!.command as { enum: string[] }).enum.includes('paid release'));
  } finally { await client.close(); }
});

test('asking a tool for a refused command says which kind of refusal it is and what to do instead; nothing runs', async () => {
  const { client } = await connect();
  try {
    const drain = await client.callTool({ name: 'acp_write', arguments: { command: 'service drain', flags: { reason: 'x' } } });
    assert.equal(drain.isError, true);
    assert.match(textOf(drain), /production operation/);
    assert.match(textOf(drain), /asks the user to run it/);
    const credential = await client.callTool({ name: 'acp_write', arguments: { command: 'sop budget-set', positional: ['p', 'r'] } });
    assert.equal(credential.isError, true);
    assert.match(textOf(credential), /operator's credential/);
    const unknown = await client.callTool({ name: 'acp_write', arguments: { command: 'no such command' } });
    assert.match(textOf(unknown), /Not a command acp_write runs/);
  } finally { await client.close(); }
});

test('buildGenericCall refuses a refused command by kind (the acp_common route), before any argv is built', () => {
  const check = (command: string, code: string, exitCode: number, pattern: RegExp) => assert.throws(() => buildGenericCall(null, { command }, catalog.commands),
    (error: unknown) => error instanceof ToolInputError && error.code === code && error.exitCode === exitCode && pattern.test(`${error.message} ${error.fix}`), command);
  check('service restart', 'AGENT_POLICY_VIOLATION', 22, /production operation/);
  check('music-eval human-record', 'CREDENTIAL_REQUIRED', 2, /user's own credential/);
  check('media-review configure', 'CREDENTIAL_REQUIRED', 2, /operator's credential/);
  check('projects purge', 'AGENT_POLICY_VIOLATION', 22, /human_only/);
  assert.doesNotThrow(() => buildGenericCall(null, { command: 'service runtime-start', flags: { 'dry-run': true } }, catalog.commands));
});
