/** The two SDK client policies of the CLI code that talks to the Runtime on its own (src/runtime-client.ts). The waiting policy itself (retry budget, drain handling) is runtime-retry's
 * and has its own tests; here: what each helper builds. Waiting = the long writers: no per-request deadline. Fail fast = reads and maintenance: a deadline, and a refused or draining Runtime is seen as it is. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { PlatformError } from '@acp/contract';
import { failFastRuntimeApi, waitingRuntimeApi } from '../src/runtime-client.ts';

const BINDINGS = { bindings: [], unavailable_reason: null };
const refused = () => Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });

test('failFastRuntimeApi: one request, a refused connection is thrown at once, a draining Runtime is its own error (no waiting, no retry)', async () => {
  let calls = 0;
  const down = failFastRuntimeApi('http://runtime.fixture', 1000, (async () => { calls++; throw refused(); }) as typeof fetch);
  await assert.rejects(() => down.music.bindings(), /fetch failed/);
  assert.equal(calls, 1);
  calls = 0;
  const draining = failFastRuntimeApi('http://runtime.fixture', 1000, (async () => { calls++; return Response.json({ code: 'RUNTIME_MAINTENANCE', message: 'draining', fix: 'wait' }, { status: 503 }); }) as typeof fetch);
  await assert.rejects(() => draining.music.bindings(), (e: unknown) => e instanceof PlatformError && e.code === 'RUNTIME_MAINTENANCE' && e.httpStatus === 503);
  assert.equal(calls, 1);
});

/** A Runtime that answers after `ms` unless the request is aborted first. */
const slow = (ms: number) => ((_url: unknown, init?: RequestInit) => new Promise<Response>((resolve, reject) => {
  const timer = setTimeout(() => resolve(Response.json(BINDINGS)), ms);
  init?.signal?.addEventListener('abort', () => { clearTimeout(timer); reject(init.signal!.reason); });
})) as typeof fetch;

test('a slow Runtime: the fail-fast client gives up at its deadline, the waiting client has no per-request deadline and takes the answer (a long write may hold the request for minutes)', async () => {
  await assert.rejects(() => failFastRuntimeApi('http://runtime.fixture', 30, slow(300)).music.bindings(), (e: unknown) => (e as Error).name === 'TimeoutError' || /abort|timeout/i.test(String((e as Error).message)));
  assert.equal((await waitingRuntimeApi('http://runtime.fixture', slow(150), { log: () => {} }).music.bindings()).unavailable_reason, null);
});

test('waitingRuntimeApi: waits through a refused connection, then answers; a Runtime error that is not a drain is thrown at once with its own code', async () => {
  const sleeps: number[] = [];
  let calls = 0;
  const api = waitingRuntimeApi('http://runtime.fixture', (async () => { calls++; if (calls < 3) throw refused(); return Response.json(BINDINGS); }) as typeof fetch, { sleep: async ms => { sleeps.push(ms); }, log: () => {} });
  assert.equal((await api.music.bindings()).bindings.length, 0);
  assert.equal(calls, 3);
  assert.equal(sleeps.length, 2);
  calls = 0;
  const refusing = waitingRuntimeApi('http://runtime.fixture', (async () => { calls++; return Response.json({ code: 'VALIDATION_FAILED', message: 'no', fix: 'fix it' }, { status: 422 }); }) as typeof fetch, { sleep: async () => {}, log: () => {} });
  await assert.rejects(() => refusing.music.bindings(), (e: unknown) => e instanceof PlatformError && e.code === 'VALIDATION_FAILED' && e.httpStatus === 422 && e.fix === 'fix it');
  assert.equal(calls, 1);
});
