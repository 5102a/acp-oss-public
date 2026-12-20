import test from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

// The registered entry (docs/mcp.md): an MCP client starts `node <repo>/packages/mcp/bin/acp-mcp.mjs` from whatever directory it happens to be in.
test('the cross-platform entry starts from any working directory, builds its tools from the CLI catalog and answers offline discovery', { timeout: 120_000 }, async () => {
  const bin = resolve(import.meta.dirname, '../bin/acp-mcp.mjs');
  const client = new Client({ name: 'entry-test', version: '1' });
  const env = { ...process.env, ACP_URL: 'http://127.0.0.1:9' } as Record<string, string>;
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [bin], cwd: tmpdir(), env, stderr: 'pipe' }));
    const { tools } = await client.listTools();
    for (const name of ['acp_catalog', 'acp_help', 'acp_schema', 'acp_read', 'acp_write', 'acp_spend']) assert.ok(tools.some(tool => tool.name === name), name);
    const revision = /catalog_revision ([0-9a-f]{16})/.exec(client.getInstructions() ?? '')?.[1];
    assert.ok(revision, 'the instructions name the catalog revision the tools were built from');
    const help = await client.callTool({ name: 'acp_help', arguments: { command: 'mv status' } });
    assert.equal(help.isError ?? false, false);
    const parsed = JSON.parse((help.content as Array<{ type: string; text: string }>).find(item => item.type === 'text')!.text);
    assert.deepEqual([parsed.view, parsed.catalog_revision], ['command', revision], 'the CLI the tools call is the CLI they were built from');
  } finally { await client.close(); }
});

// The same entry, now for the executor: whatever directory and environment the client starts it with, a short read is answered in-process (the entry moves to the repository root and
// blanks the human / operator tokens first), several at once come back each with its own result, and ACP_MCP_EXECUTOR=subprocess brings back a process per call.
test('the entry answers short reads in-process from any working directory and with credentials in its environment; ACP_MCP_EXECUTOR=subprocess overrides', { timeout: 120_000 }, async () => {
  const bin = resolve(import.meta.dirname, '../bin/acp-mcp.mjs');
  const text = (result: { content?: unknown }) => (result.content as Array<{ type: string; text: string }>).find(item => item.type === 'text')!.text;
  const start = async (extra: Record<string, string>) => {
    const client = new Client({ name: 'entry-executor-test', version: '1' });
    const env = { ...process.env, ACP_URL: 'http://127.0.0.1:9', ACP_SOP_HUMAN_TOKEN: 'must-not-reach-a-command', ACP_SOP_OPERATOR_TOKEN: 'nor-this', ...extra } as Record<string, string>;
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [bin], cwd: tmpdir(), env, stderr: 'pipe' }));
    return client;
  };
  const inProcess = await start({});
  try {
    const calls = await Promise.all([
      inProcess.callTool({ name: 'acp_read', arguments: { command: 'tasks list' } }),
      inProcess.callTool({ name: 'acp_read', arguments: { command: 'projects get', positional: ['p1'] } }),
      inProcess.callTool({ name: 'acp_read', arguments: { command: 'tasks list', flags: { bogus: true } } }),
      inProcess.callTool({ name: 'acp_help', arguments: { command: 'mv status' } }),
    ]);
    for (const call of calls.filter((_, index) => index !== 2)) assert.equal((call._meta as Record<string, unknown> | undefined)?.['acp/executor'], 'inprocess');
    assert.deepEqual(calls.slice(0, 2).map(call => JSON.parse(text(call)).exit_code), [6, 6], 'the Runtime address is dead: a failure of the command, not of the server');
    assert.match(text(calls[2]!), /no flag --bogus/, 'refused by the adapter before any command ran');
    assert.equal(JSON.parse(text(calls[3]!)).view, 'command');
    const doctor = await inProcess.callTool({ name: 'acp_read', arguments: { command: 'doctor', flags: { offline: true } } });
    assert.equal((doctor._meta as Record<string, unknown>)['acp/executor'], 'subprocess', 'doctor describes its own process');
    assert.equal(JSON.parse(text(doctor)).checks.find((check: { id: string }) => check.id === 'credentials').detail.includes('ACP_SOP_HUMAN_TOKEN 未设置'), true, 'a command never sees the credential of the server\'s environment');
  } finally { await inProcess.close(); }
  const viaProcess = await start({ ACP_MCP_EXECUTOR: 'subprocess' });
  try {
    const call = await viaProcess.callTool({ name: 'acp_read', arguments: { command: 'tasks list' } });
    assert.equal((call._meta as Record<string, unknown>)['acp/executor'], 'subprocess');
    assert.equal(JSON.parse(text(call)).exit_code, 6);
  } finally { await viaProcess.close(); }
});
