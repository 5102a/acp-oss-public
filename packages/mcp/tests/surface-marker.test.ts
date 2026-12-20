import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CLI_SCRIPT, REPO_ROOT } from '../src/server.ts';
import { MCP_INSTANCE_ID, callCli, mcpMarkerEnv } from '../src/cli-process.ts';
import { loadCatalog } from '../src/catalog-tools.ts';
import { createCliExecutor, type RunCliFunction } from '../src/executor.ts';

// Everything the CLI does for the MCP surface (host-path confinement, the service group's limits) is keyed on three variables that both execution paths give it, after everything else, so a
// caller's own environment cannot unset or change them: ACP_SURFACE=mcp, ACP_MCP_INSTANCE (one id per MCP server process) and ACP_MCP_OWNER_PID (this process).
const deadUrl = 'http://127.0.0.1:9';
const forged = { ACP_SURFACE: 'cli', ACP_MCP_INSTANCE: 'forged-instance', ACP_MCP_OWNER_PID: '1' };
const MARKER_KEYS = ['ACP_SURFACE', 'ACP_MCP_INSTANCE', 'ACP_MCP_OWNER_PID'] as const;

test('mcpMarkerEnv: surface mcp, one instance id per process (<pid>-<8 hex>), the owner pid is this process', () => {
  const marker = mcpMarkerEnv();
  assert.deepEqual(Object.keys(marker).sort(), [...MARKER_KEYS].sort());
  assert.equal(marker.ACP_SURFACE, 'mcp');
  assert.equal(marker.ACP_MCP_INSTANCE, MCP_INSTANCE_ID);
  assert.match(MCP_INSTANCE_ID, new RegExp(`^${process.pid}-[0-9a-f]{8}$`));
  assert.equal(marker.ACP_MCP_OWNER_PID, String(process.pid));
  assert.deepEqual(mcpMarkerEnv(), marker, 'stable for the life of the process');
});

test('the subprocess route: the child env carries the marker, even over a caller env that sets the same names; the rest of the env and the policy mode pass through', { timeout: 60_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'acp-mcp-marker-'));
  try {
    // A stand-in CLI that prints the environment it was started with.
    const script = join(dir, 'print-env.mjs');
    writeFileSync(script, "const keys = ['ACP_SURFACE', 'ACP_MCP_INSTANCE', 'ACP_MCP_OWNER_PID', 'ACP_MCP_PATH_POLICY', 'ACP_URL', 'ACP_SOP_HUMAN_TOKEN'];\nprocess.stdout.write(JSON.stringify(Object.fromEntries(keys.map(key => [key, process.env[key]]))));\n", 'utf8');
    const result = await callCli(['tasks', 'list'], undefined, { script, cwd: REPO_ROOT, baseUrl: deadUrl, env: { ...process.env, ...forged, ACP_MCP_PATH_POLICY: 'enforce', ACP_SOP_HUMAN_TOKEN: 'secret' } });
    assert.equal(result.exitCode, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), {
      ACP_SURFACE: 'mcp', ACP_MCP_INSTANCE: MCP_INSTANCE_ID, ACP_MCP_OWNER_PID: String(process.pid), ACP_MCP_PATH_POLICY: 'enforce', ACP_URL: deadUrl, ACP_SOP_HUMAN_TOKEN: '',
    });
    // Without any caller env the child still gets the marker.
    const plain = await callCli(['tasks', 'list'], undefined, { script, cwd: REPO_ROOT, baseUrl: deadUrl });
    const seen = JSON.parse(plain.stdout) as Record<string, string | undefined>;
    assert.deepEqual([seen.ACP_SURFACE, seen.ACP_MCP_INSTANCE, seen.ACP_MCP_OWNER_PID], ['mcp', MCP_INSTANCE_ID, String(process.pid)]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the in-process route: io.env carries the same marker, and process.env itself never gets it', { timeout: 60_000 }, async () => {
  process.chdir(REPO_ROOT);
  const catalog = await loadCatalog({ script: CLI_SCRIPT, cwd: REPO_ROOT, baseUrl: deadUrl });
  const seen: Array<Record<string, string | undefined>> = [];
  const fake: RunCliFunction = async (_argv, io) => {
    seen.push(Object.fromEntries([...MARKER_KEYS, 'ACP_MCP_PATH_POLICY', 'ACP_URL'].map(key => [key, io.env[key]])));
    io.stdout('{}\n'); io.setExitCode(0);
  };
  const before = Object.fromEntries(MARKER_KEYS.map(key => [key, process.env[key]]));
  const executor = createCliExecutor({
    script: CLI_SCRIPT, cwd: REPO_ROOT, baseUrl: deadUrl, commands: catalog.commands, mode: 'inprocess', log: () => undefined, loadRunCli: async () => fake,
    env: { ...process.env, ...forged, ACP_URL: deadUrl, ACP_SOP_HUMAN_TOKEN: undefined, ACP_SOP_OPERATOR_TOKEN: undefined, ACP_MCP_PATH_POLICY: 'enforce' },
  });
  const result = await executor.run({ argv: ['tasks', 'list'], kind: 'read' });
  assert.deepEqual([result.executedIn, result.exitCode], ['inprocess', 0]);
  assert.deepEqual(seen, [{ ACP_SURFACE: 'mcp', ACP_MCP_INSTANCE: MCP_INSTANCE_ID, ACP_MCP_OWNER_PID: String(process.pid), ACP_MCP_PATH_POLICY: 'enforce', ACP_URL: deadUrl }]);
  assert.deepEqual(Object.fromEntries(MARKER_KEYS.map(key => [key, process.env[key]])), before, 'the marker lives in the env of the call, not in this process');
});

test('through the real CLI in a child process: the marker makes the CLI confine a path argument (enforce), and a shell-typed command line without it is not confined', { timeout: 120_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'acp-mcp-marker-cli-'));
  try {
    const data = join(dir, 'repo', 'runtime-data', 'canvas-node-v2-real'), target = join(dir, 'outside', 'rubric.json');
    const env = { ...process.env, ACP_REPO_ROOT: join(dir, 'repo'), ACP_DATA_DIR: data, ACP_MCP_PATH_POLICY: 'enforce', ACP_OPERATION_RUNS: '0' };
    const refused = await callCli(['media-review', 'rubric', '--out', target], undefined, { script: CLI_SCRIPT, cwd: REPO_ROOT, baseUrl: deadUrl, env });
    assert.equal(refused.exitCode, 2, refused.stdout);
    const parsed = JSON.parse(refused.stdout) as { error?: { code?: string; fix?: string } };
    assert.equal(parsed.error?.code, 'PATH_NOT_ALLOWED');
    assert.ok(String(parsed.error?.fix).includes(join(data, 'mcp-io')), 'the fix names the sandbox of this MCP instance');
    assert.ok(String(parsed.error?.fix).includes(MCP_INSTANCE_ID));
    assert.equal(existsSync(target), false);
    // The same argv typed in a shell (no marker, same environment): not confined, the file is written where it was asked for.
    mkdirSync(join(dir, 'outside'), { recursive: true });
    const shell = spawnSync(process.execPath, ['--import', 'tsx', CLI_SCRIPT, 'media-review', 'rubric', '--out', target], { cwd: REPO_ROOT, env: { ...env, ACP_URL: deadUrl }, windowsHide: true, encoding: 'utf8' });
    assert.equal(shell.status, 0, shell.stderr);
    assert.equal(existsSync(target), true);
    assert.equal(JSON.parse(shell.stdout).path_policy_warnings, undefined);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
