import { callCommand, commandNames } from "./command-client.ts";
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { RunVideoWorkspaceInput, type GraphJob } from '@acp/contract';
// These tests assert that resuming a known Job sends only reads to a stand-in Runtime; the operation-run recording of the CLI process (its own start / finish requests, covered by tests/operation-run-cli-real.test.ts) is off for them.
process.env.ACP_OPERATION_RUNS = '0';

test('standard MCP keeps an existing video run in progress and an unknown outcome as results (isError false) that are never resubmitted', async t => {
  const project = 'project-fixture', node = 'video-fixture', id = randomUUID(), root = resolve(import.meta.dirname, '../../..');
  const job: GraphJob = { job_id: 'job_' + randomUUID(), project_id: project, node_id: node, status: 'running', run_ids: [], outputs: {}, error: null,
    created_at: new Date().toISOString(), updated_at: new Date().toISOString(), finished_at: null };
  const methods: string[] = [];
  const app = createServer((req, res) => { methods.push(req.method!); res.setHeader('content-type', 'application/json');
    if (req.url === `/graph/jobs/${job.job_id}`) return void res.end(JSON.stringify(job));
    res.statusCode = 503; res.end(JSON.stringify({ code: 'ADAPTER_UNAVAILABLE', message: 'fixture observation unavailable', fix: 'Keep the original task' })); });
  await new Promise<void>(done => app.listen(0, '127.0.0.1', done));
  const base = `http://127.0.0.1:${(app.address() as { port: number }).port}`, receipts = mkdtempSync(join(tmpdir(), 'acp-mcp-video-run-')), dir = join(receipts, 'video-runs'), file = resolve(dir, id + '.json');
  const request = { project_id: project, input: RunVideoWorkspaceInput.parse({ binding_id: 'fixture-binding', prompt: 'fixture-only', input_mode: 'text', shot_id: 'shot-fixture', shot_title: '单镜', seed: 0, duration_seconds: 5 }) };
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, JSON.stringify({ task_id: id, runtime_url: base, request,
    request_sha256: createHash('sha256').update(JSON.stringify({ runtime_url: base, request })).digest('hex'),
    project_id: project, node_id: node, job_id: job.job_id, submission_started: true }), { flag: 'wx' });
  t.after(() => rmSync(receipts, { recursive: true, force: true }));
  const client = new Client({ name: 'video-run-mcp-regression', version: '1' });
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath, args: ['--import', 'tsx', 'packages/mcp/src/index.ts'], cwd: root,
      env: { ...process.env, ACP_URL: base, ACP_RUN_RECEIPTS_DIR: receipts } as Record<string, string>, stderr: 'pipe' }));
    const call = () => callCommand(client, { command: 'video-workspace run', flags: { resume: id, 'max-minutes': '0' } });
    const running = await call(); assert.equal(running.isError, false, JSON.stringify(running));
    const content = running.content as Array<{ type: string; text?: string }>;
    const result = JSON.parse(content.find(x => x.type === 'text')!.text!);
    assert.equal(result.task_id, id); assert.equal(result.state, 'in_progress'); assert.equal(result.exit_code, 24);
    assert.equal(result.generation_input.seed, 0); assert.equal(result.generation_input.shot_title, '单镜');
    job.status = 'failed'; const unknown = await call(); assert.equal(unknown.isError, false, 'exit 25 is read-only reconcile territory, not a failure');
    const failure = JSON.parse((unknown.content as any[]).find(x => x.type === 'text').text);
    assert.equal(failure.state, 'unknown'); assert.equal(failure.exit_code, 25); assert.equal(failure.job_id, job.job_id);
    assert(methods.every(method => method === 'GET'), 'resuming a known Job never submits or mutates');
  } finally { await client.close(); await new Promise<void>(done => app.close(() => done())); }
});
