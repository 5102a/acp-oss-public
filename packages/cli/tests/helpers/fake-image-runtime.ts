/** A local fake Runtime for the image run flow: just enough routes for `image-workspace run`, with switches for the failures a restart causes.
 * - drain: a NEW graph job key is refused with 503 RUNTIME_MAINTENANCE (a repeated key still answers with its job, like the real Runtime)
 * - dropNextSubmit: the next job POST answers 500 and creates nothing (the request never committed)
 * - loseNextSubmitReply: the next job POST creates the job and then destroys the socket (the answer is lost)
 * - stop() / start(): the server goes away and comes back on the same port (connection refused in between) */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { freePort } from '../../../../tests/helpers/owned-runtime-process.ts';

export interface FakeImageRuntime {
  url: string;
  port: number;
  control: { drain: boolean; dropNextSubmit: boolean; loseNextSubmitReply: boolean };
  jobs: Map<string, any>;
  submits: Array<{ key: string; created: boolean }>;
  hits: string[];
  stop(): Promise<void>;
  start(): Promise<void>;
  close(): Promise<void>;
}

const HEX64 = 'a'.repeat(64);
const json = (res: ServerResponse, status: number, body: unknown) => { res.statusCode = status; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(body)); };
const readBody = (req: IncomingMessage) => new Promise<any>(done => { let text = ''; req.on('data', chunk => text += chunk); req.on('end', () => { try { done(text ? JSON.parse(text) : {}); } catch { done({}); } }); });

export async function startFakeImageRuntime(): Promise<FakeImageRuntime> {
  const control = { drain: false, dropNextSubmit: false, loseNextSubmitReply: false };
  const jobs = new Map<string, any>(), byKey = new Map<string, string>(), submits: Array<{ key: string; created: boolean }> = [], hits: string[] = [];
  let candidate: any = null, prompt = '', bindingId = 'img-same-route';
  const view = () => ({ project_id: 'proj_img', name: 'fixture', graph_revision: 2, selected_material_id: null, candidates: candidate ? [candidate] : [], prepared: [], generation: { used: candidate ? 1 : 0, in_flight: 0, cap: 12, remaining: candidate ? 11 : 12 }, jobs: [...jobs.values()] });
  const handler = async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://x'), path = url.pathname, method = req.method ?? 'GET';
    hits.push(`${method} ${path}`);
    if (method === 'GET' && path === '/workbench/images/bindings') return json(res, 200, { bindings: [{ binding_id: bindingId, title: 'fixture route', mode: 'generate', region: 'cn', ready: true, reason: '', evidence_task_id: 'evidence', evidence_at: '2026-01-01T00:00:00Z', aspects: ['1:1'], aspect_note: '没有尺寸端口：只出原生画幅 1:1' }] });
    if (method === 'POST' && path === '/workbench/images') { await readBody(req); return json(res, 200, view()); }
    if (method === 'POST' && /^\/workbench\/images\/[^/]+\/candidates$/.test(path)) { const body = await readBody(req); prompt = body.prompt; bindingId = body.binding_id; return json(res, 200, { project_id: 'proj_img', node_id: 'node_img', graph_revision: 2, binding_id: bindingId, region: 'cn', generation_submitted: false }); }
    if (method === 'GET' && path === '/workbench/images/proj_img') return json(res, 200, view());
    if (method === 'POST' && /\/paid-quote$/.test(path)) { const body = await readBody(req); return json(res, 200, { schema: 'acp-paid-quote-v1', project_id: 'proj_img', node_id: 'node_img', idempotency_key: body.idempotency_key, paid: false, mode: null, domain: null, target_key: null, scope_key: null, expected_submissions: 0, standing_allowed: true, token_allowed: true, request_digest: HEX64, confirm_token: '0123456789abcdef', cap: null }); }
    if (method === 'POST' && /\/graph\/nodes\/[^/]+\/jobs$/.test(path)) {
      const key = String((await readBody(req)).idempotency_key);
      const existing = byKey.get(key);
      if (!existing && control.drain) { submits.push({ key, created: false }); return json(res, 503, { code: 'RUNTIME_MAINTENANCE', message: 'Runtime正在维护排空', fix: '稍后用同一幂等键重试' }); }
      if (!existing && control.dropNextSubmit) { control.dropNextSubmit = false; submits.push({ key, created: false }); return json(res, 500, { code: 'INTERNAL_ERROR', message: '提交中断', fix: '重试' }); }
      let job = existing ? jobs.get(existing) : undefined;
      if (!job) {
        const id = `job_${'0'.repeat(8)}-0000-0000-0000-${String(jobs.size + 1).padStart(12, '0')}`, at = new Date().toISOString();
        job = { job_id: id, project_id: 'proj_img', node_id: 'node_img', status: 'succeeded', run_ids: ['run_img'], outputs: { image: 'material_img' }, error: null, created_at: at, updated_at: at, finished_at: at };
        jobs.set(id, job); byKey.set(key, id);
        candidate = { material_id: 'material_img', sha256: HEX64, node_id: 'node_img', node_run_id: 'run_img', prompt, binding_id: bindingId, region: 'cn', source_material_id: null, created_at: at };
      }
      submits.push({ key, created: !existing });
      if (control.loseNextSubmitReply) { control.loseNextSubmitReply = false; req.socket.destroy(); return; }
      return json(res, 200, job);
    }
    const one = /^\/graph\/jobs\/([^/]+)$/.exec(path);
    if (method === 'GET' && one) return jobs.has(one[1]!) ? json(res, 200, jobs.get(one[1]!)) : json(res, 404, { code: 'TASK_NOT_FOUND', message: 'no job', fix: 'acp graph job-list' });
    return json(res, 404, { code: 'TASK_NOT_FOUND', message: `no route ${method} ${path}`, fix: 'none' });
  };
  let server: Server | null = null, port = await freePort();
  const start = async () => {
    server = createServer((req, res) => { void handler(req, res); });
    await new Promise<void>((ok, bad) => { server!.once('error', bad); server!.listen(port, '127.0.0.1', () => ok()); });
    port = (server.address() as { port: number }).port;
  };
  const stop = async () => {
    if (!server) return;
    const closing = server; server = null;
    await new Promise<void>(ok => { closing.close(() => ok()); closing.closeAllConnections(); });
  };
  await start();
  return { get url() { return `http://127.0.0.1:${port}`; }, get port() { return port; }, control, jobs, submits, hits, stop, start, close: stop } as FakeImageRuntime;
}
