import { callCommand, commandNames } from "./command-client.ts";
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { MusicWorkspaceRunResult, RunMusicWorkspaceInput, type GraphJob } from '@acp/contract';
// These tests assert that resuming a known Job sends only reads to a stand-in Runtime; the operation-run recording of the CLI process (its own start / finish requests, covered by tests/operation-run-cli-real.test.ts) is off for them.
process.env.ACP_OPERATION_RUNS = '0';

test('standard MCP keeps an existing music run in progress and an unknown outcome as results (isError false) with the CLI text and exit code intact', async t => {
  const project = 'project-fixture', node = 'music-fixture', id = randomUUID(), root = resolve(import.meta.dirname, '../../..');
  const job: GraphJob = { job_id: 'job_' + randomUUID(), project_id: project, node_id: node, status: 'running', run_ids: [], outputs: {}, error: null,
    created_at: new Date().toISOString(), updated_at: new Date().toISOString(), finished_at: null };
  const methods: string[] = [];
  const app = createServer((req, res) => { methods.push(req.method!); res.setHeader('content-type', 'application/json');
    if (req.url === `/graph/jobs/${job.job_id}`) return void res.end(JSON.stringify(job));
    res.statusCode = 503; res.end(JSON.stringify({ code: 'ADAPTER_UNAVAILABLE', message: 'fixture observation unavailable', fix: 'Keep the original task' })); });
  await new Promise<void>(done => app.listen(0, '127.0.0.1', done));
  const base = `http://127.0.0.1:${(app.address() as { port: number }).port}`, receipts = mkdtempSync(join(tmpdir(), 'acp-mcp-music-run-')), dir = join(receipts, 'music-runs'), file = resolve(dir, id + '.json');
  const request = { project_id: project, input: RunMusicWorkspaceInput.parse({ binding_id: 'fixture-binding', brief: { title: '站台还亮着', theme: '普通候选', language: 'zh', style: 'warm acoustic folk' }, lyrics: '[Verse]\n站台还亮着', seed: 0 }) };
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, JSON.stringify({ task_id: id, runtime_url: base, request,
    request_sha256: createHash('sha256').update(JSON.stringify({ runtime_url: base, request })).digest('hex'),
    project_id: project, song_id: 'song-fixture', node_id: node, job_id: job.job_id, submission_started: true }), { flag: 'wx' });
  t.after(() => rmSync(receipts, { recursive: true, force: true }));
  const client = new Client({ name: 'music-run-mcp-regression', version: '1' });
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath, args: ['--import', 'tsx', 'packages/mcp/src/index.ts'], cwd: root,
      env: { ...process.env, ACP_URL: base, ACP_RUN_RECEIPTS_DIR: receipts } as Record<string, string>, stderr: 'pipe' }));
    const call = () => callCommand(client, { command: 'music-workspace run', positional: [project], flags: { resume: id, 'max-minutes': '0' } });
    const running = await call(); assert.equal(running.isError, false, JSON.stringify(running));
    const content = running.content as Array<{ type: string; text?: string }>;
    const result = JSON.parse(content.find(x => x.type === 'text')!.text!);
    assert.equal(result.task_id, id); assert.equal(result.state, 'in_progress'); assert.equal(result.exit_code, 24);
    assert.equal(result.project_id, project); assert.equal(result.job_id, job.job_id); assert.equal(result.song_id, 'song-fixture');
    assert.equal(result.creative_review, 'not_reviewed'); assert.match(result.next.command, new RegExp(`music-workspace run ${project} --resume ${id}`));
    assert.equal(result.site, null, 'a historical receipt without site still validates');
    const { site: _site, ...legacy } = result;
    assert.equal(MusicWorkspaceRunResult.parse(legacy).site, null);
    const site = { region: 'international', binding_id: 'fixture-binding', reason: '国际站优先' };
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')), site }));
    const withSite = await call(); assert.equal(withSite.isError, false, JSON.stringify(withSite));
    const routed = JSON.parse((withSite.content as any[]).find(x => x.type === 'text').text);
    assert.deepEqual(MusicWorkspaceRunResult.parse(routed).site, site);
    assert.equal(MusicWorkspaceRunResult.safeParse({ ...routed, site: { ...site, unexpected: true } }).success, false, 'site validation stays strict');
    job.status = 'failed'; const unknown = await call(); assert.equal(unknown.isError, false, 'exit 25 is a state to reconcile read-only, never a failure that invites a resubmit');
    const failure = JSON.parse((unknown.content as any[]).find(x => x.type === 'text').text);
    assert.equal(failure.state, 'unknown'); assert.equal(failure.exit_code, 25); assert.equal(failure.job_id, job.job_id);
    assert.equal(failure.task_id, id); assert.equal(failure.song_id, 'song-fixture');
    assert.deepEqual(failure.site, site);
    assert(methods.every(method => method === 'GET'), 'resuming a known Job never submits or mutates');
  } finally { await client.close(); await new Promise<void>(done => app.close(() => done())); }
});
