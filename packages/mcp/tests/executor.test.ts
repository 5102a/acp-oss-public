import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { dirname, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CLI_SCRIPT, REPO_ROOT, createAcpMcpServer } from '../src/server.ts';
import { loadCatalog, type LoadedCatalog } from '../src/catalog-tools.ts';
import { createCliExecutor, executorModeFromEnv, inProcessCommandBlocker, type CliExecutor, type ExecRequest, type ExecutorMode, type RunCliFunction } from '../src/executor.ts';

// The MCP server runs a short read command inside its own process (runCli of packages/cli/src/run-cli.ts) and everything else in a `node --import tsx` subprocess. These tests walk both
// routes the way a tool call does: the same argument lists, the same Runtime (a dead address, or a stand-in HTTP server), and compare what comes back.
const deadUrl = 'http://127.0.0.1:9';
process.chdir(REPO_ROOT); // the CLI's working directory: the in-process route requires this process to have it too
const catalog: LoadedCatalog = await loadCatalog({ script: CLI_SCRIPT, cwd: REPO_ROOT, baseUrl: deadUrl });

const withEnv = async <T>(values: Record<string, string | undefined>, run: () => Promise<T>): Promise<T> => {
  const before = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
  for (const [key, value] of Object.entries(values)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  try { return await run(); } finally { for (const [key, value] of Object.entries(before)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } }
};
/** The environment every case here runs in: no credentials, the Runtime at `url`. */
const inEnv = <T>(url: string, run: () => Promise<T>) => withEnv({ ACP_URL: url, ACP_SOP_HUMAN_TOKEN: undefined, ACP_SOP_OPERATOR_TOKEN: undefined, ACP_MCP_EXECUTOR: undefined }, run);
const executorFor = (mode: ExecutorMode, url = deadUrl, extra: Partial<Parameters<typeof createCliExecutor>[0]> = {}): CliExecutor => createCliExecutor({ script: CLI_SCRIPT, cwd: REPO_ROOT, baseUrl: url, commands: catalog.commands, mode, log: () => undefined, ...extra });
const read = (argv: string[], body?: unknown): ExecRequest => ({ argv, kind: 'read', ...(body === undefined ? {} : { body }) });

/** A stand-in Runtime: `handle` answers by request path. */
async function standIn(handle: (path: string) => { status: number; body: unknown; delayMs?: number }): Promise<{ url: string; server: Server }> {
  const server = createServer((request, response) => {
    const answer = handle(request.url ?? '/');
    setTimeout(() => { response.writeHead(answer.status, { 'content-type': 'application/json' }); response.end(JSON.stringify(answer.body)); }, answer.delayMs ?? 0);
  });
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return { url: `http://127.0.0.1:${address.port}`, server };
}
const closeServer = (server: Server) => new Promise<void>(done => { server.close(() => done()); server.closeAllConnections(); });
const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;

test('ACP_MCP_EXECUTOR: auto when unset, subprocess | inprocess | auto in any case, anything else is refused', () => {
  assert.equal(executorModeFromEnv({}), 'auto');
  assert.equal(executorModeFromEnv({ ACP_MCP_EXECUTOR: '  ' }), 'auto');
  assert.equal(executorModeFromEnv({ ACP_MCP_EXECUTOR: 'SubProcess' }), 'subprocess');
  assert.equal(executorModeFromEnv({ ACP_MCP_EXECUTOR: 'inprocess' }), 'inprocess');
  assert.equal(executorModeFromEnv({ ACP_MCP_EXECUTOR: 'auto' }), 'auto');
  assert.throws(() => executorModeFromEnv({ ACP_MCP_EXECUTOR: 'thread' }), /ACP_MCP_EXECUTOR must be one of auto \| inprocess \| subprocess/);
});

test('which commands run where: short reads in-process; job, resumable, poll, write, paid, runtime_host and process-bound commands in a subprocess', async () => {
  await inEnv(deadUrl, async () => {
    const executor = executorFor('auto');
    const where = (argv: string[], kind: ExecRequest['kind'] = 'read') => executor.decide({ argv, kind });
    for (const argv of [['help'], ['help', 'mv', 'status'], ['commands', '--group', 'mv'], ['schema', 'get', 'SubmitRequest'], ['schema', 'list'], ['tasks', 'list'], ['workbench', 'tasks'], ['projects', 'get', 'p1']]) {
      assert.equal(where(argv).where, 'inprocess', argv.join(' '));
    }
    const expectations: Array<[string[], ExecRequest['kind'], RegExp]> = [
      [['mv', 'auto', 'song_1'], 'long', /effect paid/],
      [['music-workspace', 'run', 'p1'], 'long', /effect paid/],
      [['songs', 'observe', 'song_1'], 'long', /effect external_model/],
      [['submit'], 'long', /effect paid/],
      [['projects', 'create'], 'long', /effect runtime_write/],
      [['service', 'restart'], 'long', /effect runtime_write/],
      [['mv', 'status', '--run-root', 'x'], 'read', /locality runtime_host/],
      [['production-media', 'probe'], 'read', /locality runtime_host/],
      [['doctor'], 'read', /process it runs in/],
      [['whoami'], 'read', /process it runs in/],
      [['tasks', 'list'], 'long', /read time limit/],
      [['no-such-command'], 'read', /not in the catalog/],
    ];
    for (const [argv, kind, why] of expectations) {
      const route = where(argv, kind);
      assert.equal(route.where, 'subprocess', argv.join(' '));
      assert.match(route.reason, why, argv.join(' '));
    }
    // A read that runs as a job stays out of the process too. No command of the catalog is one since music-eval progress went with the old music
    // routes (2026-11-07), so the rule is checked on a stand-in entry.
    const readJob = { command: 'x watch', effect: 'read', usage: 'acp x watch', flags: {}, declared: [], positional: null, long: true, mode: 'job', locality: 'remote_ok' } as unknown as (typeof catalog.commands)[number];
    assert.match(inProcessCommandBlocker({ argv: ['x', 'watch'], kind: 'long' }, [readJob]) ?? '', /mode job/);
    // A read in a poll mode runs for minutes by design: never in-process, whatever else is true of it.
    assert.match(inProcessCommandBlocker({ argv: ['tasks', 'list', '--watch'], kind: 'long' }, catalog.commands) ?? '', /poll mode/);
    assert.match(inProcessCommandBlocker({ argv: ['tasks', 'list', '--until-change=3'], kind: 'long' }, catalog.commands) ?? '', /poll mode/);
    // The override: subprocess never goes in-process; the others go by the same rules.
    assert.deepEqual(executorFor('subprocess').decide(read(['tasks', 'list'])), { where: 'subprocess', reason: 'ACP_MCP_EXECUTOR=subprocess' });
    assert.equal(executorFor('inprocess').decide(read(['tasks', 'list'])).where, 'inprocess');
    assert.equal(executorFor('inprocess').decide({ argv: ['mv', 'auto', 'song_1'], kind: 'long' }).where, 'subprocess', 'a job is never in-process, whatever the mode');
    // Every read the catalog lists as in-process is one of the classes above: sync, not resumable, remote_ok, no write.
    const inProcess = catalog.commands.filter(command => inProcessCommandBlocker({ argv: command.command.split(' '), kind: 'read' }, catalog.commands) === undefined);
    assert.ok(inProcess.length > 150, `${inProcess.length} commands can run in-process`);
    for (const command of inProcess) assert.deepEqual([command.effect, command.mode, command.long, command.locality], ['read', 'sync', false, 'remote_ok'], command.command);
  });
});

test('in-process and subprocess give byte-identical results: stdout, stderr and exit code, for discovery, schema, validation errors, a dead Runtime and a body on stdin', { timeout: 120_000 }, async () => {
  await inEnv(deadUrl, async () => {
    const inProcess = executorFor('inprocess'), subprocess = executorFor('subprocess');
    const cases: ExecRequest[] = [
      read(['help']), read(['help', 'mv', 'status']), read(['help', 'tasks']), read(['commands']), read(['commands', '--group', 'mv', '--effect', 'read']), read(['commands', '--full']),
      read(['schema', 'list']), read(['schema', 'get', 'SubmitRequest']), read(['schema', 'example', 'SubmitRequest']),
      read(['tasks', 'list']), read(['projects', 'get', 'p1']), read(['workbench', 'tasks']),
      read(['tasks', 'list', '--bogus']), read(['projects', 'get']),
      read(['validate'], { not: 'a SubmitRequest' }), read(['estimate'], {}),
    ];
    for (const request of cases) {
      const a = await inProcess.run(request), b = await subprocess.run(request);
      assert.equal(a.executedIn, 'inprocess', request.argv.join(' '));
      assert.equal(b.executedIn, 'subprocess');
      assert.equal(a.exitCode, b.exitCode, `${request.argv.join(' ')}: exit code`);
      assert.ok(Buffer.from(a.stdout, 'utf8').equals(Buffer.from(b.stdout, 'utf8')), `${request.argv.join(' ')}: stdout`);
      assert.equal(a.stderr, b.stderr, `${request.argv.join(' ')}: stderr`);
      assert.ok(a.stdout.trim().length > 0, `${request.argv.join(' ')} printed a result`);
      assert.ok(!a.stdout.includes('�'));
    }
    const dead = await inProcess.run(read(['tasks', 'list']));
    assert.equal(dead.exitCode, 6);
    assert.equal(JSON.parse(dead.stdout).error.code, 'ADAPTER_UNAVAILABLE');
    const rejected = await inProcess.run(read(['tasks', 'list', '--bogus']));
    assert.equal(rejected.exitCode, 2);
    assert.deepEqual(JSON.parse(rejected.stdout).next.argv, ['help', 'tasks', 'list'], 'the invocation of this call, not another');
    assert.equal(process.exitCode, undefined, 'the MCP process does not take the exit code of a command');
  });
});

test('against a stand-in Runtime: a list result, a Runtime error and a maintenance refusal come back byte-identical from both routes', { timeout: 60_000 }, async () => {
  const runtime = await standIn(path => path.startsWith('/tasks') ? { status: 200, body: [] } : path.startsWith('/projects/') ? { status: 404, body: { code: 'PROJECT_NOT_FOUND', message: 'no such project', fix: 'acp projects list' } } : { status: 503, body: { code: 'RUNTIME_MAINTENANCE', message: 'draining', fix: 'later' } });
  try {
    await inEnv(runtime.url, async () => {
      const inProcess = executorFor('inprocess', runtime.url), subprocess = executorFor('subprocess', runtime.url);
      for (const argv of [['tasks', 'list'], ['projects', 'get', 'p1'], ['projects', 'list']]) {
        const a = await inProcess.run(read(argv)), b = await subprocess.run(read(argv));
        assert.equal(a.executedIn, 'inprocess');
        assert.equal(a.exitCode, b.exitCode, argv.join(' '));
        assert.equal(a.stdout, b.stdout, argv.join(' '));
      }
      assert.equal((await inProcess.run(read(['tasks', 'list']))).stdout, '[]\n');
      const refused = await inProcess.run(read(['projects', 'list']));
      assert.equal(refused.exitCode, 26);
      assert.deepEqual(JSON.parse(refused.stdout).next.argv, ['projects', 'list'], 'run again: the same command, no Runtime address in it');
    });
  } finally { await closeServer(runtime.server); }
});

test('two concurrent in-process calls never mix their invocation: each result points at its own command', { timeout: 60_000 }, async () => {
  // Every answer is a maintenance refusal, whose result tells the agent to run the same command again (next.argv): that is the per-call invocation. The first call is answered last,
  // so both are in flight together; with one shared invocation the late printer would name the other call's command.
  const runtime = await standIn(path => ({ status: 503, body: { code: 'RUNTIME_MAINTENANCE', message: 'draining', fix: 'later' }, delayMs: path.startsWith('/tasks') ? 300 : path.startsWith('/projects') ? 20 : 120 }));
  try {
    await inEnv(runtime.url, async () => {
      const executor = executorFor('inprocess', runtime.url);
      const calls = [['tasks', 'list'], ['projects', 'list'], ['profiles', 'list'], ['tasks', 'list'], ['projects', 'list'], ['profiles', 'list']];
      const results = await Promise.all(calls.map(argv => executor.run(read(argv))));
      results.forEach((result, index) => {
        assert.equal(result.executedIn, 'inprocess');
        assert.equal(result.exitCode, 26, calls[index]!.join(' '));
        assert.deepEqual(JSON.parse(result.stdout).next.argv, calls[index], `call ${index} names its own command`);
      });
      assert.equal(process.exitCode, undefined);
    });
  } finally { await closeServer(runtime.server); }
});

test('the in-process route has the subprocess contract: body on stdin after --input-file -, the configured Runtime, no credential, one capture per call', async () => {
  const seen: Array<{ argv: readonly string[]; stdin: string; env: Record<string, string | undefined>; tty: boolean; hosted: boolean }> = [];
  const fake: RunCliFunction = async (argv, io) => {
    seen.push({ argv, stdin: io.readStdin(), env: { ACP_URL: io.env.ACP_URL, ACP_SOP_HUMAN_TOKEN: io.env.ACP_SOP_HUMAN_TOKEN, ACP_SOP_OPERATOR_TOKEN: io.env.ACP_SOP_OPERATOR_TOKEN }, tty: io.stdinIsTTY, hosted: io.hosted });
    io.stdout('{"echo":"你好"}\n'); io.setExitCode(0);
  };
  await inEnv(deadUrl, async () => {
    const executor = executorFor('inprocess', deadUrl, { loadRunCli: async () => fake });
    const result = await executor.run(read(['tasks', 'list'], { a: 1, text: '你好' }));
    assert.deepEqual([result.executedIn, result.exitCode, result.stdout], ['inprocess', 0, '{"echo":"你好"}\n']);
    assert.deepEqual(seen[0], { argv: ['tasks', 'list', '--input-file', '-'], stdin: JSON.stringify({ a: 1, text: '你好' }), env: { ACP_URL: deadUrl, ACP_SOP_HUMAN_TOKEN: '', ACP_SOP_OPERATOR_TOKEN: '' }, tty: false, hosted: true });
    await executor.run(read(['tasks', 'list']));
    assert.deepEqual(seen[1]!.argv, ['tasks', 'list'], 'no body: no --input-file');
    assert.equal(seen[1]!.stdin, '');
  });
});

test('the in-process route is not used when this process is not what a subprocess would be: another working directory, a human token, another Runtime; inprocess mode says so, auto takes the subprocess', { timeout: 60_000 }, async () => {
  await inEnv(deadUrl, async () => {
    const lines: string[] = [];
    const elsewhere = { cwd: dirname(REPO_ROOT), log: (line: string) => { lines.push(line); } };
    const strict = executorFor('inprocess', deadUrl, elsewhere);
    const refusal = await strict.run(read(['tasks', 'list']));
    assert.equal(refusal.exitCode, 10);
    assert.match(JSON.parse(refusal.stdout).message, /in-process executor is not available: the working directory/);
    const auto = executorFor('auto', deadUrl, elsewhere);
    assert.equal(auto.decide(read(['tasks', 'list'])).where, 'subprocess');
    const fell = await auto.run(read(['tasks', 'list']));
    assert.equal(fell.executedIn, 'subprocess');
    await auto.run(read(['tasks', 'list']));
    assert.equal(lines.length, 1, 'said once');
    assert.match(lines[0]!, /in-process executor not used: the working directory/);

    const withToken = executorFor('auto', deadUrl, { env: { ...process.env, ACP_SOP_HUMAN_TOKEN: 'secret' } });
    assert.equal(withToken.decide(read(['tasks', 'list'])).where, 'subprocess');
    assert.match(withToken.decide(read(['tasks', 'list'])).reason, /ACP_SOP_HUMAN_TOKEN/);
    const otherRuntime = executorFor('auto', 'http://127.0.0.1:12345');
    assert.match(otherRuntime.decide(read(['tasks', 'list'])).reason, /not the ACP_URL of its environment/);
    // A stand-in CLI script that has no run-cli.ts beside it was never in-process; that is not worth a line on stderr.
    const silent: string[] = [];
    const stand = executorFor('auto', deadUrl, { script: resolve(import.meta.dirname, 'fixtures/echo-cli.mjs'), log: line => { silent.push(line); } });
    assert.equal(stand.decide(read(['tasks', 'list'])).where, 'subprocess');
    assert.deepEqual(silent, []);
  });
});

test('a timeout cannot stop in-process work, so only a read has one: it is retry_later (26) as for a killed child; output past the cap goes to a file with its sha256; UTF-8 survives', { timeout: 60_000 }, async () => {
  await inEnv(deadUrl, async () => {
    const slow: RunCliFunction = () => new Promise(() => undefined);
    const started = Date.now();
    const late = await executorFor('inprocess', deadUrl, { loadRunCli: async () => slow, readTimeoutMs: 200 }).run(read(['tasks', 'list']));
    assert.ok(Date.now() - started < 5000);
    assert.deepEqual([late.executedIn, late.exitCode], ['inprocess', 26]);
    const timeout = JSON.parse(late.stdout);
    assert.deepEqual([timeout.error.code, timeout.state, timeout.exit_class], ['MCP_READ_TIMEOUT', 'retry_later', 'retry_later']);
    // What a killed child answers is the same document.
    const child = await executorFor('subprocess', deadUrl, { readTimeoutMs: 1 }).run(read(['tasks', 'list']));
    assert.equal(child.stdout, late.stdout.replaceAll('exceeded 200 ms', 'exceeded 1 ms'));
    // A long call is a subprocess whatever it is: its timeout is "unknown", which in-process work could not honour.
    assert.equal(executorFor('inprocess').decide({ argv: ['tasks', 'list'], kind: 'long' }).where, 'subprocess');

    const big = 'x'.repeat(1500) + '你好\n';
    const noisy: RunCliFunction = async (_argv, io) => { for (let i = 0; i < 4; i++) io.stdout(big); io.setExitCode(0); };
    const over = await executorFor('inprocess', deadUrl, { loadRunCli: async () => noisy, maxOutputBytes: 2048 }).run(read(['tasks', 'list']));
    assert.ok(over.overflow, 'past the cap');
    try {
      assert.equal(over.stdout, '');
      const bytes = readFileSync(over.overflow!.file);
      assert.equal(bytes.length, over.overflow!.bytes);
      assert.equal(createHash('sha256').update(bytes).digest('hex'), over.overflow!.sha256);
      assert.equal(bytes.toString('utf8'), big.repeat(4));
    } finally { rmSync(dirname(over.overflow!.file), { recursive: true, force: true }); }

    const text: RunCliFunction = async (_argv, io) => { io.stdout('{"t":"你好，世界 \u{1F600}"} \uD800\n'); io.setExitCode(0); };
    const utf8 = await executorFor('inprocess', deadUrl, { loadRunCli: async () => text }).run(read(['tasks', 'list']));
    assert.equal(utf8.stdout, '{"t":"你好，世界 \u{1F600}"} �\n', 'a lone surrogate comes out as a pipe would deliver it');
  });
});

test('whatever a command does on its own inside the process is kept out of the MCP channel: stray stdout and stderr are the call\'s output, a stray exit code is the call\'s exit code', async () => {
  await inEnv(deadUrl, async () => {
    const before = process.exitCode;
    const unruly: RunCliFunction = async () => {
      process.stdout.write('{"stray":true}\n');
      process.stderr.write('progress line\n');
      process.exitCode = 7;
    };
    const result = await executorFor('inprocess', deadUrl, { loadRunCli: async () => unruly }).run(read(['tasks', 'list']));
    assert.deepEqual([result.stdout, result.stderr, result.exitCode], ['{"stray":true}\n', 'progress line\n', 7]);
    assert.equal(process.exitCode, before, 'the server keeps its own exit code');
    const throwing: RunCliFunction = async () => { throw new Error('boom'); };
    const crashed = await executorFor('inprocess', deadUrl, { loadRunCli: async () => throwing }).run(read(['tasks', 'list']));
    assert.equal(crashed.exitCode, 1, 'what an unhandled rejection does to a process');
    assert.match(crashed.stderr, /boom/);
    // Two calls at once each keep their own.
    const echo: RunCliFunction = async (argv, io) => { await new Promise(done => setTimeout(done, argv[0] === 'tasks' ? 60 : 5)); process.stdout.write(`${argv.join(' ')}\n`); io.setExitCode(0); };
    const executor = executorFor('inprocess', deadUrl, { loadRunCli: async () => echo });
    const both = await Promise.all([executor.run(read(['tasks', 'list'])), executor.run(read(['workbench', 'tasks']))]);
    assert.equal(both[0].stdout, 'tasks list\n'); assert.equal(both[1].stdout, 'workbench tasks\n');
  });
});

/** The MCP server with the real CLI (and the executor ACP_MCP_EXECUTOR asks for), connected to a client. Every tool result says which route ran it in `_meta['acp/executor']`. */
async function connect() {
  const server = createAcpMcpServer({ catalog, baseUrl: deadUrl });
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair(), client = new Client({ name: 'executor-test', version: '1' });
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  return client;
}
const executorOf = (result: { _meta?: Record<string, unknown> }) => result._meta?.['acp/executor'];

test('through the MCP server: reads answer in-process, a write goes to a subprocess, and ACP_MCP_EXECUTOR overrides it; the text is the CLI\'s own either way', { timeout: 120_000 }, async () => {
  await inEnv(deadUrl, async () => {
    const client = await connect();
    try {
      const read1 = await client.callTool({ name: 'acp_read', arguments: { command: 'tasks list' } });
      assert.equal(executorOf(read1), 'inprocess');
      assert.equal(read1.isError, true, 'exit 6 is a failure');
      assert.equal(JSON.parse((read1.content as Array<{ text: string }>)[0]!.text).exit_code, 6);
      const catalogCall = await client.callTool({ name: 'acp_catalog', arguments: { group: 'mv' } });
      assert.equal(executorOf(catalogCall), 'inprocess');
      assert.equal((catalogCall.structuredContent as { exit_code?: number } | undefined)?.exit_code ?? 0, 0);
      const write = await client.callTool({ name: 'acp_write', arguments: { command: 'projects create', input: { name: 'x' } } });
      assert.equal(executorOf(write), 'subprocess', 'a write is never in-process');
      const job = await client.callTool({ name: 'acp_spend', arguments: { command: 'music-workspace run', positional: ['project_1'] } });
      assert.equal(executorOf(job), 'subprocess', 'a job is never in-process');
      const bound = await client.callTool({ name: 'acp_read', arguments: { command: 'doctor', flags: { offline: true } } });
      assert.equal(executorOf(bound), 'subprocess');
      const text = (result: { content?: unknown }) => (result.content as Array<{ text: string }>)[0]!.text;
      const viaProcess = await withEnv({ ACP_MCP_EXECUTOR: 'subprocess' }, async () => {
        const forced = await connect();
        try { return await forced.callTool({ name: 'acp_read', arguments: { command: 'tasks list' } }); } finally { await forced.close(); }
      });
      assert.equal(executorOf(viaProcess), 'subprocess');
      assert.equal(text(viaProcess), text(read1), 'the same text from either route');
      assert.deepEqual(viaProcess.structuredContent, read1.structuredContent);
      await withEnv({ ACP_MCP_EXECUTOR: 'bogus' }, async () => { assert.throws(() => createAcpMcpServer({ catalog, baseUrl: deadUrl }), /ACP_MCP_EXECUTOR must be one of/); });
    } finally { await client.close(); }
  });
});

test('latency: a read answered in-process is far faster than the same read in a subprocess', { timeout: 120_000 }, async () => {
  await inEnv(deadUrl, async () => {
    const inProcess = executorFor('inprocess'), subprocess = executorFor('subprocess');
    await inProcess.warm();
    await inProcess.run(read(['tasks', 'list']));
    const fast: number[] = [], slow: number[] = [];
    for (let i = 0; i < 5; i++) { const t = performance.now(); const r = await inProcess.run(read(['tasks', 'list'])); fast.push(performance.now() - t); assert.equal(r.executedIn, 'inprocess'); }
    for (let i = 0; i < 3; i++) { const t = performance.now(); const r = await subprocess.run(read(['tasks', 'list'])); slow.push(performance.now() - t); assert.equal(r.executedIn, 'subprocess'); }
    console.log(`[latency] tasks list: in-process median ${median(fast).toFixed(1)} ms (${fast.map(v => v.toFixed(1)).join(', ')}), subprocess median ${median(slow).toFixed(0)} ms (${slow.map(v => v.toFixed(0)).join(', ')})`);
    assert.ok(median(fast) < median(slow) / 3, `in-process ${median(fast)} ms vs subprocess ${median(slow)} ms`);
  });
});
