import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DEFAULT_MAX_OUTPUT_BYTES, DEFAULT_READ_TIMEOUT_MS, callCli, effectiveExitCode, exitCodeIsError, mcpMaxOutputBytes, mcpToolTimeoutMs, overflowResult, structuredResult } from '../src/cli-process.ts';
import { EXIT_CLASSES, exitClassOf } from '@acp/contract/system';

const root = resolve(import.meta.dirname, '../../..'), script = resolve(root, 'packages/cli/src/index.ts');
const baseUrl = 'http://127.0.0.1:9';

test('callCli returns the full CLI catalog byte for byte, with no U+FFFD where multi-byte characters straddle pipe chunks', { timeout: 60_000 }, async () => {
  const direct = spawnSync(process.execPath, ['--import', 'tsx', script, 'commands', '--full'], { cwd: root, env: { ...process.env, ACP_URL: baseUrl }, maxBuffer: 64 * 1024 * 1024, windowsHide: true });
  assert.equal(direct.status, 0, direct.stderr.toString('utf8'));
  assert.ok(direct.stdout.length > 256 * 1024, 'the catalog spans many pipe chunks');
  assert.ok(!direct.stdout.toString('utf8').includes('\uFFFD'), 'the CLI itself emits valid UTF-8');
  const viaMcp = await callCli(['commands', '--full'], undefined, { script, cwd: root, baseUrl });
  assert.equal(viaMcp.exitCode, 0);
  assert.ok(!viaMcp.stdout.includes('\uFFFD'), 'no replacement character in what MCP hands the agent');
  assert.ok(Buffer.from(viaMcp.stdout, 'utf8').equals(direct.stdout), 'identical to the direct CLI output');
});

test('MCP isError comes from the CLI exit-code classes: only the failure class is an error', { timeout: 60_000 }, async () => {
  // The table `acp help` prints is the CLI's own; every class in it must reach MCP the same way.
  const help = await callCli(['help'], undefined, { script, cwd: root, baseUrl });
  assert.equal(help.exitCode, 0);
  const table = JSON.parse(help.stdout).exit_codes as Record<string, { class: string; meaning: string }>;
  for (const [code, entry] of Object.entries(table)) {
    assert.equal(exitClassOf(Number(code)), entry.class, `exit ${code}`);
    assert.equal(exitCodeIsError(Number(code)), entry.class === 'failure', `exit ${code} (${entry.class})`);
  }
  assert.deepEqual([...new Set(Object.values(table).map(entry => entry.class))].sort(), [...EXIT_CLASSES].sort(), 'the table exercises every class');
  for (const code of [0, 21, 24, 25, 26, 27, 28, 29]) assert.equal(exitCodeIsError(code), false, `exit ${code}`);
  for (const code of [1, 2, 3, 4, 5, 6, 7, 10, 22, 23, 130, -1, 255]) assert.equal(exitCodeIsError(code), true, `exit ${code}`);
});

test('a process that dies after printing its result (a Windows crash code at exit) still reports the printed exit code in the protocol range', () => {
  const printed = JSON.stringify({ code: 'GRAPH_CONFLICT', exit_code: 6 });
  assert.equal(effectiveExitCode(6, printed), 6);
  assert.equal(effectiveExitCode(3221226505, printed), 6, 'the code the CLI printed, not the crash code');
  assert.equal(effectiveExitCode(3221226505, JSON.stringify({ exit_code: 24, state: 'in_progress' })), 24);
  assert.equal(effectiveExitCode(3221226505, ''), 10, 'nothing printed: an internal error');
  assert.equal(effectiveExitCode(-1, 'not json'), 10);
  const structured = structuredResult(6, printed, true, 3221226505)!;
  assert.equal(structured.exit_code, 6); assert.equal(structured.exit_class, 'failure'); assert.equal(structured.process_exit_code, 3221226505);
  assert.equal(structuredResult(0, JSON.stringify({ a: 1 }), true)!.process_exit_code, undefined);
  const odd = structuredResult(0, JSON.stringify({ a: 1, error: 'a plain string of the family' }), true)!;
  assert.deepEqual([odd.ok, odd.exit_code, odd.exit_class, odd.result], [true, 0, 'ok', { a: 1, error: 'a plain string of the family' }], 'a result that cannot sit under CliResultBase is wrapped, never rejected by the output schema');
});

const echo = resolve(import.meta.dirname, 'fixtures/echo-cli.mjs');
const callEcho = (argv: string[], body?: unknown, extra: Partial<Parameters<typeof callCli>[2]> = {}) => callCli(argv, body, { script: echo, cwd: root, baseUrl, ...extra });
const withEnv = async (values: Record<string, string>, run: () => Promise<void>) => {
  const before = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
  Object.assign(process.env, values);
  try { await run(); } finally { for (const [key, value] of Object.entries(before)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } }
};

test('time limits: a read has a default, everything else has none unless ACP_MCP_TOOL_TIMEOUT_MS says so, and a bad value is refused', () => {
  assert.equal(mcpToolTimeoutMs({}, 'long'), null, 'job / resumable / write commands legitimately run for minutes');
  assert.equal(mcpToolTimeoutMs({}, 'read'), DEFAULT_READ_TIMEOUT_MS);
  assert.equal(mcpToolTimeoutMs({ ACP_MCP_TOOL_TIMEOUT_MS: '5000' }, 'long'), 5000);
  assert.equal(mcpToolTimeoutMs({ ACP_MCP_TOOL_TIMEOUT_MS: '5000' }, 'read'), 5000);
  assert.equal(mcpToolTimeoutMs({ ACP_MCP_TOOL_TIMEOUT_MS: '5000', ACP_MCP_READ_TIMEOUT_MS: '700' }, 'read'), 700, 'the read variable is the more specific one');
  assert.equal(mcpToolTimeoutMs({ ACP_MCP_TOOL_TIMEOUT_MS: '5000', ACP_MCP_READ_TIMEOUT_MS: '700' }, 'long'), 5000);
  assert.equal(mcpToolTimeoutMs({ ACP_MCP_READ_TIMEOUT_MS: 'off' }, 'read'), null);
  assert.equal(mcpToolTimeoutMs({ ACP_MCP_READ_TIMEOUT_MS: '0' }, 'read'), null);
  assert.throws(() => mcpToolTimeoutMs({ ACP_MCP_READ_TIMEOUT_MS: 'abc' }, 'read'), /ACP_MCP_READ_TIMEOUT_MS/);
  assert.throws(() => mcpToolTimeoutMs({ ACP_MCP_TOOL_TIMEOUT_MS: '0' }, 'long'), /ACP_MCP_TOOL_TIMEOUT_MS/);
  assert.equal(mcpMaxOutputBytes({}), DEFAULT_MAX_OUTPUT_BYTES);
  assert.equal(mcpMaxOutputBytes({ ACP_MCP_MAX_OUTPUT_BYTES: '4096' }), 4096);
  assert.throws(() => mcpMaxOutputBytes({ ACP_MCP_MAX_OUTPUT_BYTES: '10' }), /ACP_MCP_MAX_OUTPUT_BYTES/);
});

test('a read that outlives its limit is retry_later (nothing was written, run it again); any other call that outlives one is unknown (reconcile, never resubmit)', { timeout: 60_000 }, async () => {
  await withEnv({ ACP_ECHO_SLEEP_MS: '5000' }, async () => {
    const read = await callEcho(['tasks', 'list'], undefined, { kind: 'read', timeoutMs: 400 });
    assert.equal(read.exitCode, 26);
    const readResult = JSON.parse(read.stdout);
    assert.deepEqual([readResult.exit_class, readResult.state, readResult.error.code, readResult.ok], ['retry_later', 'retry_later', 'MCP_READ_TIMEOUT', true]);
    assert.equal(readResult.error.fix_code, 'RERUN_SAME_COMMAND');
    const other = await callEcho(['graph', 'job-submit'], undefined, { kind: 'long', timeoutMs: 400 });
    assert.equal(other.exitCode, 25);
    const otherResult = JSON.parse(other.stdout);
    assert.deepEqual([otherResult.exit_class, otherResult.state, otherResult.error.code], ['unknown', 'unknown', 'MCP_TOOL_TIMEOUT']);
  });
});

test('a call without a limit waits for its answer (the default of a long call)', { timeout: 60_000 }, async () => {
  await withEnv({ ACP_ECHO_SLEEP_MS: '1500' }, async () => {
    const waited = await callEcho(['music-workspace', 'auto'], undefined, { kind: 'long', timeoutMs: null });
    assert.equal(waited.exitCode, 0);
    assert.equal(JSON.parse(waited.stdout).ok, true);
  });
});

test('stdout past the cap goes to a file with its exact bytes, sha256 and size, and the result says so instead of carrying megabytes', { timeout: 60_000 }, async () => {
  await withEnv({ ACP_ECHO_BYTES: '200000' }, async () => {
    const whole = await callEcho(['x'], undefined, { maxOutputBytes: 1_000_000 });
    assert.equal(whole.overflow, undefined);
    const padding = (JSON.parse(whole.stdout) as { padding: string }).padding;
    const spilled = await callEcho(['x'], undefined, { maxOutputBytes: 4096 });
    assert.ok(spilled.overflow, 'past the cap');
    assert.equal(spilled.stdout, '', 'nothing large stays in the answer');
    const bytes = readFileSync(spilled.overflow.file);
    assert.equal(bytes.length, spilled.overflow.bytes);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), spilled.overflow.sha256);
    assert.equal(bytes.toString('utf8').trim(), whole.stdout.trim(), 'the file is the same output a larger cap would have returned');
    assert.equal((JSON.parse(bytes.toString('utf8')) as { padding: string }).padding, padding, 'no U+FFFD where a multi-byte character straddles a chunk');
    const result = overflowResult(0, spilled.overflow, 4096);
    assert.deepEqual([result.ok, result.exit_code, result.exit_class, result.output_truncated, result.output_file, result.output_sha256, result.output_bytes],
      [true, 0, 'ok', true, spilled.overflow.file, spilled.overflow.sha256, spilled.overflow.bytes]);
    assert.match(String(result.note), /ACP_MCP_MAX_OUTPUT_BYTES/);
    assert.ok(JSON.stringify(result).length < 2000);
    assert.equal(overflowResult(2, spilled.overflow, 4096).ok, false, 'a failure exit stays a failure');
    rmSync(dirname(spilled.overflow.file), { recursive: true, force: true });
  });
});

test('a command never receives the human or operator credential of the MCP process, always aims at the configured Runtime, and gets the body on stdin after --input-file -', { timeout: 60_000 }, async () => {
  await withEnv({ ACP_SOP_HUMAN_TOKEN: 'human-secret', ACP_SOP_OPERATOR_TOKEN: 'operator-secret', ACP_URL: 'http://127.0.0.1:1' }, async () => {
    const result = await callEcho(['projects', 'create'], { name: 'x' });
    const echoed = JSON.parse(result.stdout).echo;
    assert.equal(echoed.human, ''); assert.equal(echoed.operator, '');
    assert.equal(echoed.url, baseUrl);
    assert.deepEqual(echoed.argv, ['projects', 'create', '--input-file', '-']);
    assert.deepEqual(JSON.parse(echoed.stdin), { name: 'x' });
  });
});
