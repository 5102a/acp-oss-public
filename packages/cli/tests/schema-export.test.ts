import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { resolve } from 'node:path';
import * as Contract from '@acp/contract';
import { z } from 'zod';

const repo = resolve(import.meta.dirname, '../../..');
const entry = resolve(repo, 'bin/acp.mjs');

interface Ran { status: number | null; stdout: string; stderr: string; out: any }
function run(args: string[]): Promise<Ran> {
  return new Promise((done, reject) => {
    const child = spawn(process.execPath, [entry, ...args], { cwd: repo, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ACP_URL: 'http://127.0.0.1:9' } });
    let stdout = '', stderr = '';
    child.stdout.setEncoding('utf8').on('data', d => stdout += d);
    child.stderr.setEncoding('utf8').on('data', d => stderr += d);
    child.on('error', reject);
    child.on('close', status => { let out: any = null; try { out = JSON.parse(stdout); } catch { /* not JSON */ } done({ status, stdout, stderr, out }); });
  });
}

// The contract namespace is large; read it by key instead of spreading it (spreading the namespace has crashed Node under load).
const table = Contract as unknown as Record<string, unknown>;
const exportedSchemas = (): Array<[string, z.ZodTypeAny]> =>
  Object.keys(table)
    .filter(name => table[name] instanceof z.ZodType)
    .map(name => [name, table[name] as z.ZodTypeAny]);

test('every exported contract schema exports as JSON Schema without throwing', () => {
  const schemas = exportedSchemas();
  assert.ok(schemas.length > 1000, `expected the whole public contract surface, saw ${schemas.length}`);
  const failed = schemas.filter(([name, schema]) => {
    try { Contract.exportJsonSchema(schema, { name }); return false; } catch { return true; }
  }).map(([name]) => name);
  assert.deepEqual(failed, [], 'no public contract may crash `acp schema get` / `acp schema example` / `acp help --schema`');
});

test('a field that may only be absent stays in the schema as "no JSON value satisfies it"', () => {
  // LegacyMvBrief declares `flow_version: z.undefined().optional()`; JSON has no undefined, so it must be kept as `{ not: {} }`
  // (nothing dropped, not widened to `{}` = anything goes) and stay out of `required`.
  const document = Contract.exportJsonSchema(Contract.LegacyMvBrief, { name: 'LegacyMvBrief' }) as any;
  const body = document.definitions.LegacyMvBrief;
  assert.deepEqual(body.properties.flow_version, { not: {} });
  assert.ok(!body.required.includes('flow_version'), 'an optional field is not required');
  assert.equal(body.additionalProperties, false);
});

test('a type JSON Schema cannot carry still fails loudly instead of exporting a lossy schema', () => {
  assert.throws(() => Contract.exportJsonSchema(z.object({ n: z.bigint() }), { name: 'Probe' }), /cannot be represented in JSON Schema/);
});

test('the public CLI schema paths stay working for the Autopilot / MvBrief contracts', async () => {
  for (const args of [['schema', 'get', 'CreateAutopilotProductionInput'], ['schema', 'get', 'MvBrief'], ['help', 'autopilot', 'create', '--schema'], ['schema', 'example', 'CreateAutopilotProductionInput']]) {
    const ran = await run(args);
    assert.equal(ran.status, 0, `acp ${args.join(' ')}: ${ran.stdout}${ran.stderr}`);
    assert.ok(ran.out !== null, `acp ${args.join(' ')} printed JSON`);
  }
});

test('schema example --optional leaves out a field that no JSON value can satisfy', async () => {
  const optional = await run(['schema', 'example', 'LegacyMvBrief', '--optional']);
  assert.equal(optional.status, 0, `${optional.stdout}${optional.stderr}`);
  assert.ok(optional.out !== null, 'schema example printed JSON');
  assert.ok(!('flow_version' in optional.out), `flow_version must not appear in a skeleton: ${JSON.stringify(optional.out)}`);
  assert.ok('notes' in optional.out, '--optional still includes the other optional fields');
  const plain = await run(['schema', 'example', 'LegacyMvBrief']);
  assert.equal(plain.status, 0, `${plain.stdout}${plain.stderr}`);
  assert.ok(!('flow_version' in plain.out) && !('notes' in plain.out), 'the default skeleton still shows required fields only');
});

test('each export gets its own undefined-field schema, so editing one document cannot leak into the next', () => {
  const first = Contract.exportJsonSchema(Contract.LegacyMvBrief, { name: 'LegacyMvBrief' }) as any;
  const second = Contract.exportJsonSchema(Contract.LegacyMvBrief, { name: 'LegacyMvBrief' }) as any;
  first.definitions.LegacyMvBrief.properties.flow_version.not.leaked = true;
  assert.deepEqual(second.definitions.LegacyMvBrief.properties.flow_version, { not: {} });
});

test('an unaffected contract still exports, so the fix did not change the common path', async () => {
  const ran = await run(['schema', 'get', 'WorkbenchTaskListQuery']);
  assert.equal(ran.status, 0, `${ran.stdout}${ran.stderr}`);
  assert.equal(ran.out.$ref, '#/definitions/WorkbenchTaskListQuery');
  assert.equal(ran.out.definitions.WorkbenchTaskListQuery.type, 'object');
});
