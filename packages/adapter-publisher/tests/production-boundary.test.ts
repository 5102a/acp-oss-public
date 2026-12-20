import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtempSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DouyinChannelAdapter, KuaishouChannelAdapter, XiaohongshuChannelAdapter, MultiPlatformPublisher, CreatorBrowserDriver, NativePublisher, readBrowserProfile, type NativePublishConfig, type CreatorBrowserProfile } from "../src/index.ts";
import type { PublishOptions, OfficialChannelAdapter } from "@acp/contract";

// All network traffic here is to explicit loopback fixtures. These tests are not live platform acceptance.
const spec = { delivery_id: "boundary-video", title: "确认过的标题", description: "独立正文", tags: ["fixture"] };
const bytes = new Uint8Array([0, 0, 0, 16, 102, 116, 121, 112]);
const publicOptions: PublishOptions = { mode: "direct_api", confirm_publish: true, media_mime_type: "video/mp4", cover_bytes: new Uint8Array([255, 216, 255, 217]), cover_mime_type: "image/jpeg" };
async function serverFixture(handler: (req: IncomingMessage, res: ServerResponse, body: Buffer) => void | Promise<void>) {
  const requests: Array<{ path: string; method: string; bytes: Buffer }> = [];
  const server = createServer(async (req, res) => {
    const parts: Buffer[] = []; for await (const part of req) parts.push(Buffer.from(part));
    const body = Buffer.concat(parts); requests.push({ path: new URL(req.url!, "http://fixture").pathname, method: req.method!, bytes: body });
    try { await handler(req, res, body); } catch { res.writeHead(500).end(); }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as { port: number };
  return { origin: `http://127.0.0.1:${address.port}`, requests, close: async () => { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); } };
}
function json(res: ServerResponse, body: unknown) { res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(body)); }
function config(origin: string, platform: "douyin" | "kuaishou"): NativePublishConfig {
  return { apiOrigin: origin, accessToken: "fixture-secret-do-not-use", accountId: "fixture-account", appId: "fixture-app", scopes: platform === "douyin" ? ["video.create.bind", "video.data", "video.list"] : ["user_video_publish", "user_video_info"], pollAttempts: 3, pollIntervalMs: 1, timeoutMs: 1000 };
}
function douyinResponse(path: string, res: ServerResponse) {
  if (path === "/video/list/") return json(res, { data: { error_code: 0, list: [] } });
  if (path.endsWith("upload_video/")) return json(res, { data: { error_code: 0, video: { video_id: "encrypted-upload-id" } } });
  if (path.endsWith("create_video/")) return json(res, { data: { error_code: 0, item_id: "encrypted-item-id" } });
  return json(res, { data: { error_code: 0, list: [{ item_id: "encrypted-item-id", create_time: 1700000000, is_reviewed: true, share_url: "https://www.douyin.com/fixture-boundary-work" }] } });
}
test("Douyin native transport: exact HTTP upload/commit/query and truthful upload-only receipt", async () => {
  const fixture = await serverFixture((req, res) => douyinResponse(new URL(req.url!, "http://fixture").pathname, res));
  try {
    const adapter = new DouyinChannelAdapter("fixture", { environment: false, native: config(fixture.origin, "douyin") });
    assert.equal((await adapter.checkHealth()).ok, true);
    const uploaded = await adapter.publish(spec, bytes, { mode: "draft_only", media_mime_type: "video/mp4" });
    assert.equal(uploaded.status, "uploaded"); assert.equal(uploaded.work_id, "encrypted-upload-id"); assert.equal(uploaded.share_url, undefined);
    assert.equal(fixture.requests.filter((req) => req.path.endsWith("create_video/")).length, 0);
    const [one, two] = await Promise.all([adapter.publish(spec, bytes, publicOptions), adapter.publish(spec, bytes, publicOptions)]);
    assert.equal(one.status, "published"); assert.deepEqual(one, two); assert.equal(one.work_id, "encrypted-item-id");
    assert.equal(one.published_at, new Date(1700000000000).toISOString());
    const commit = fixture.requests.filter((req) => req.path.endsWith("create_video/")); assert.equal(commit.length, 1);
    assert.deepEqual(JSON.parse(commit[0]!.bytes.toString()), { video_id: "encrypted-upload-id", text: "确认过的标题\n独立正文\n#fixture" });
    assert.match(fixture.requests.find((req) => req.path.endsWith("upload_video/"))!.bytes.toString(), /name="video"/);
    const missingConfirm = await adapter.publish(spec, bytes, { ...publicOptions, confirm_publish: false }); assert.equal(missingConfirm.status, "failed");
    assert.equal(fixture.requests.filter((req) => req.path.endsWith("create_video/")).length, 1);
  } finally { await fixture.close(); }
});
test("Native error bodies, missing IDs and HTTP errors cannot become successful receipts", async () => {
  for (const body of [{ data: { error_code: 28001008 } }, { data: { error_code: 0, video: {} } }, { data: { error_code: 0, video: { video_id: "valid" } }, extra: { error_code: 1 } }, { data: { video: { video_id: "valid" } } }]) {
    const fixture = await serverFixture((_req, res) => json(res, body));
    try {
      const adapter = new DouyinChannelAdapter("fixture", { environment: false, native: config(fixture.origin, "douyin") });
      const receipt = await adapter.publish(spec, bytes, publicOptions); assert.equal(receipt.status, "failed"); assert.equal(receipt.share_url, undefined); assert.equal(fixture.requests.length, 1);
      assert.ok(!receipt.error!.includes("fixture-secret"));
    } finally { await fixture.close(); }
  }
});
test("Native auth/mime/cover/account/confirmation validation precedes upload", async () => {
  const fixture = await serverFixture((_req, res) => json(res, { result: 1 }));
  try {
    const dy = new DouyinChannelAdapter("fixture", { environment: false, native: config(fixture.origin, "douyin") });
    const ks = new KuaishouChannelAdapter("fixture", { environment: false, native: config(fixture.origin, "kuaishou") });
    for (const options of [{ ...publicOptions, confirm_publish: false }, { ...publicOptions, media_mime_type: "image/png" }, { ...publicOptions, account_id: "wrong" }]) assert.equal((await dy.publish(spec, bytes, options)).status, "failed");
    assert.equal((await ks.publish(spec, bytes, { ...publicOptions, cover_bytes: undefined })).status, "failed");
    assert.equal((await dy.publish({ ...spec, cover_image_id: "local-material-not-platform-id" }, bytes, publicOptions)).status, "failed");
    const noScope = new DouyinChannelAdapter("fixture", { environment: false, native: { ...config(fixture.origin, "douyin"), scopes: [] } }); assert.equal((await noScope.checkHealth()).ok, false);
    assert.equal(fixture.requests.length, 0);
  } finally { await fixture.close(); }
});
test("Kuaishou native: official gateway upload, multipart cover, pending query then confirmed receipt", async () => {
  let polls = 0;
  let origin = "";
  const fixture = await serverFixture((req, res) => {
    const path = new URL(req.url!, "http://fixture").pathname;
    if (path.endsWith("start_upload")) return json(res, { result: 1, upload_token: "fixture-upload-id", endpoint: new URL(origin).host });
    if (path.endsWith("/publish")) return json(res, { result: 1, video_info: { photo_id: "fixture-photo-id", pending: true } });
    if (path.endsWith("/info")) return json(res, { result: 1, video_info: { photo_id: "fixture-photo-id", pending: ++polls === 1, create_time: 1700000000000, play_url: "https://cdn.example/fixture-video" } });
    if (path.endsWith("/list")) return json(res, { result: 1, video_list: [] });
    return json(res, { result: 1 });
  }); origin = fixture.origin;
  try {
    const adapter = new KuaishouChannelAdapter("fixture", { environment: false, native: config(origin, "kuaishou") });
    assert.equal((await adapter.checkHealth()).ok, true);
    const receipt = await adapter.publish(spec, bytes, publicOptions);
    assert.equal(receipt.status, "published"); assert.equal(receipt.work_id, "fixture-photo-id"); assert.equal(receipt.share_url, undefined); assert.equal(polls, 2);
    assert.deepEqual(fixture.requests.find((req) => req.path === "/api/upload")!.bytes, Buffer.from(bytes));
    const commit = fixture.requests.find((req) => req.path === "/openapi/photo/publish")!;
    assert.match(commit.bytes.toString(), /name="cover"; filename="cover.jpg"/); assert.match(commit.bytes.toString(), /name="caption"/);
  } finally { await fixture.close(); }
});
test("Kuaishou large media follows 8 MB fragments and completes once", async () => {
  let origin = "";
  const fixture = await serverFixture((req, res) => {
    if (req.url!.startsWith("/openapi/photo/start_upload")) return json(res, { result: 1, upload_token: "large-upload", endpoint: new URL(origin).host });
    return json(res, { result: 1 });
  }); origin = fixture.origin;
  try {
    const adapter = new KuaishouChannelAdapter("fixture", { environment: false, native: config(origin, "kuaishou") });
    const receipt = await adapter.publish(spec, new Uint8Array(8 * 1024 * 1024 + 1), { mode: "draft_only", media_mime_type: "video/mp4" });
    assert.equal(receipt.status, "uploaded"); assert.equal(receipt.work_id, "large-upload");
    assert.deepEqual(fixture.requests.map((req) => req.path), ["/openapi/photo/start_upload", "/api/upload/fragment", "/api/upload/fragment", "/api/upload/complete"]);
    assert.deepEqual(fixture.requests.filter((req) => req.path === "/api/upload/fragment").map((req) => req.bytes.length), [8 * 1024 * 1024, 1]);
  } finally { await fixture.close(); }
});
test("Committed unknown results keep platform ID, require reconciliation, and never blindly resubmit", async () => {
  const fixture = await serverFixture((req, res) => {
    if (new URL(req.url!, "http://fixture").pathname === "/video/data/") return json(res, { data: { error_code: 0, list: [] } });
    return douyinResponse(new URL(req.url!, "http://fixture").pathname, res);
  });
  try {
    const adapter = new DouyinChannelAdapter("fixture", { environment: false, native: config(fixture.origin, "douyin") });
    const receipt = await adapter.publish(spec, bytes, publicOptions); assert.equal(receipt.status, "failed"); assert.equal(receipt.work_id, "encrypted-item-id"); assert.match(receipt.error!, /^RECONCILIATION_REQUIRED:/);
    assert.deepEqual(await adapter.publish(spec, bytes, publicOptions), receipt);
    assert.equal(fixture.requests.filter((req) => req.path.endsWith("create_video/")).length, 1);
  } finally { await fixture.close(); }
});
test("Explicit platform refusal can be retried, while invalid commit body or lost response cannot", async () => {
  let refusal = true;
  const fixture = await serverFixture((req, res) => {
    const path = new URL(req.url!, "http://fixture").pathname;
    if (path.endsWith("create_video/") && refusal) { refusal = false; return json(res, { data: { error_code: 28001008 } }); }
    return douyinResponse(path, res);
  });
  try {
    const adapter = new DouyinChannelAdapter("fixture", { environment: false, native: config(fixture.origin, "douyin") });
    const failed = await adapter.publish(spec, bytes, publicOptions); assert.equal(failed.status, "failed"); assert.doesNotMatch(failed.error!, /RECONCILIATION_REQUIRED/);
    assert.equal((await adapter.publish(spec, bytes, publicOptions)).status, "published");
    assert.equal(fixture.requests.filter((req) => req.path.endsWith("create_video/")).length, 2);
  } finally { await fixture.close(); }
  const invalid = await serverFixture((req, res) => {
    const path = new URL(req.url!, "http://fixture").pathname;
    if (path.endsWith("create_video/")) return json(res, { data: { error_code: 0 } });
    return douyinResponse(path, res);
  });
  try {
    const adapter = new DouyinChannelAdapter("fixture", { environment: false, native: config(invalid.origin, "douyin") });
    const failed = await adapter.publish(spec, bytes, publicOptions); assert.match(failed.error!, /^RECONCILIATION_REQUIRED:/); assert.equal(failed.work_id, "encrypted-upload-id");
    await adapter.publish(spec, bytes, publicOptions); assert.equal(invalid.requests.filter((req) => req.path.endsWith("create_video/")).length, 1);
  } finally { await invalid.close(); }
});
test("Loopback fixture cannot return an external upload gateway", async () => {
  const fixture = await serverFixture((_req, res) => json(res, { result: 1, upload_token: "fixture-media", endpoint: "uploader.example.org" }));
  try {
    const adapter = new KuaishouChannelAdapter("fixture", { environment: false, native: config(fixture.origin, "kuaishou") });
    const receipt = await adapter.publish(spec, bytes, publicOptions); assert.equal(receipt.status, "failed"); assert.match(receipt.error!, /同源/); assert.equal(fixture.requests.length, 1);
  } finally { await fixture.close(); }
});
test("Production API origin refuses foreign HTTPS before any fetch; account binding is non-secret", () => {
  let calls = 0;
  const native = { ...config("https://malicious.invalid", "douyin"), fetch: (async () => { calls++; throw new Error("unreachable"); }) as typeof fetch };
  assert.throws(() => new NativePublisher("douyin", native), /官方站点/); assert.equal(calls, 0);
  const adapter = new DouyinChannelAdapter("fixture", { environment: false, native: { ...native, apiOrigin: "https://open.douyin.com" } });
  assert.equal(adapter.getAccountIdentity(), "douyin:official_api:fixture-account"); assert.ok(!adapter.getAccountIdentity().includes(native.accessToken));
});
test("Matrix protects public confirmation, validates every spec, reports partial failure, and retries only requested target", async () => {
  let attempts = 0;
  const dy: OfficialChannelAdapter = { platform: "douyin", publish: async () => { attempts++; return { platform: "douyin", work_id: "fixture-work", status: "published", published_at: new Date().toISOString() }; } };
  const ks: OfficialChannelAdapter = { platform: "kuaishou", publish: async () => ({ platform: "kuaishou", work_id: "unsubmitted", status: "failed", error: "fixture auth failed", published_at: new Date().toISOString() }) };
  const publisher = new MultiPlatformPublisher({ adapters: [dy, ks] });
  await assert.rejects(publisher.publishMatrix(spec, bytes, ["douyin", "kuaishou"]), /确认/);
  await assert.rejects(publisher.publishMatrix(spec, bytes, ["douyin", "kuaishou"], publicOptions, { kuaishou: { title: " " } })); assert.equal(attempts, 0);
  await assert.rejects(publisher.publishMatrix(spec, bytes, [], publicOptions)); await assert.rejects(publisher.publishMatrix(spec, bytes, ["douyin", "douyin"], publicOptions));
  const run = await publisher.publishMatrix(spec, bytes, ["douyin", "kuaishou"], publicOptions); assert.equal(run.status, "partially_failed");
  await publisher.publishMatrix(spec, bytes, ["kuaishou"], publicOptions); assert.equal(attempts, 1);
  const logs = publisher.getLogs(run.distribution_run_id); assert.equal(logs.length, 4); logs[0]!.message = "mutated"; assert.notEqual(publisher.getLogs(run.distribution_run_id)[0]!.message, "mutated");
  assert.equal((await publisher.checkAllHealth()).douyin.ok, false);
});
test("Matrix validates malformed receipts and never labels them successful", async () => {
  const published = { platform: "douyin" as const, work_id: "fixture-observed-id", status: "published" as const, published_at: new Date().toISOString() };
  for (const override of [{ platform: "kuaishou" }, { published_at: "invalid" }, { error: "platform refused" }, { share_url: "javascript:alert(1)" }, { status: "draft" }]) {
    const publisher = new MultiPlatformPublisher({ adapters: [{ platform: "douyin", publish: async () => ({ ...published, ...override }) as any }] });
    const run = await publisher.publishMatrix(spec, bytes, ["douyin"], publicOptions); assert.equal(run.status, "failed"); assert.equal(run.receipts[0]!.work_id, "fixture-observed-id"); assert.match(run.receipts[0]!.error!, /^RECONCILIATION_REQUIRED:/);
  }
});
test("Matrix durably streams receipts under supplied run ID and does not overwrite publication on persistence failure", async () => {
  const completed: string[] = [];
  const publisher = new MultiPlatformPublisher({ adapters: [
    { platform: "douyin", publish: async () => ({ platform: "douyin", work_id: "fixture-dy-id", status: "published", published_at: new Date().toISOString() }) },
    { platform: "kuaishou", publish: async () => { await new Promise((resolve) => setTimeout(resolve, 20)); completed.push("ks-publish"); return { platform: "kuaishou", work_id: "unsubmitted-ks", status: "failed", error: "fixture-failure", published_at: new Date().toISOString() }; } },
  ] });
  await assert.rejects(publisher.publishMatrix(spec, bytes, ["douyin", "kuaishou"], publicOptions, undefined, undefined, { runId: "durable-intent-id", onReceipt: async (receipt) => { completed.push(receipt.platform); if (receipt.platform === "douyin") throw new Error("fixture-database-failure"); } }), /RECONCILIATION_REQUIRED.*durable-intent-id/);
  assert.deepEqual(completed, ["douyin", "ks-publish", "kuaishou"]);
  const dy = publisher.getLogs("durable-intent-id").find((log) => log.platform === "douyin" && log.action === "success"); assert.equal(dy?.receipt?.status, "published"); assert.equal(dy?.receipt?.work_id, "fixture-dy-id");
});

const executablePath = ["C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", "C:/Program Files/Google/Chrome/Application/chrome.exe"].find(existsSync);
test("Actual Playwright driver for three creator profiles: upload, draft/public action, precise fresh receipt", { skip: !executablePath }, async () => {
  const root = mkdtempSync(join(tmpdir(), "acp-publisher-browser-fixture-")); const state = join(root, "storage-state.json"); writeFileSync(state, JSON.stringify({ cookies: [], origins: [] }));
  let submits = 0;
  const fixture = await serverFixture((req, res, body) => {
    if (req.url === "/submit") { submits++; const input = JSON.parse(body.toString()); return json(res, { id: `fixture-work-${submits}`, state: input.draft ? "draft" : "published", title: input.title, time: new Date().toISOString() }); }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(`<!doctype html><html><body>
      <div id="account" data-account="fixture-account">已登录本地测试账号</div><input id="file" type="file"><input id="title"><textarea id="description"></textarea><input id="cover" type="file"><div id="ready" hidden>上传完成fixture</div><button id="draft">存草稿</button><button id="publish">发布fixture</button><div id="receipts"><article data-id="stale" data-title="确认过的标题" data-state="published" data-time="2020-01-01T00:00:00.000Z">旧作品</article></div>
      <script>document.querySelector('#file').onchange=()=>{ document.querySelector('#ready').hidden=false; };
      async function submit(draft){ const file=document.querySelector('#file').files[0]; if(!file) throw new Error('missing file'); const result=await fetch('/submit',{method:'POST',body:JSON.stringify({draft,title:document.querySelector('#title').value,bytes:await file.arrayBuffer().then(x=>x.byteLength)})}).then(r=>r.json()); const row=document.createElement('article'); row.setAttribute('data-id',result.id);row.setAttribute('data-title',result.title);row.setAttribute('data-state',result.state);row.setAttribute('data-time',result.time); row.innerHTML='<a href="/works/'+result.id+'">'+result.title+'</a><span>'+result.state+'</span><time>'+result.time+'</time>';document.querySelector('#receipts').append(row); }
      document.querySelector('#draft').onclick=()=>submit(true);document.querySelector('#publish').onclick=()=>submit(false);</script></body></html>`);
  });
  try {
    const profile: CreatorBrowserProfile = { fixture: true, creatorUrl: fixture.origin, executablePath: executablePath!, storageStatePath: state, accountId: "fixture-account", timeoutMs: 5000, selectors: { account: "#account", accountIdAttribute: "data-account", file: "#file", title: "#title", description: "#description", coverFile: "#cover", uploadReady: "#ready", draftButton: "#draft", publishButton: "#publish", receipt: "article", receiptIdAttribute: "data-id", receiptTitleAttribute: "data-title", receiptStateAttribute: "data-state", publishedState: "published", draftState: "draft", receiptTimeAttribute: "data-time" } };
    for (const Adapter of [DouyinChannelAdapter, KuaishouChannelAdapter, XiaohongshuChannelAdapter]) {
      const adapter = new Adapter("fixture", { environment: false, browserProfile: profile });
      const draft = await adapter.publish(spec, bytes, { ...publicOptions, mode: "draft_only", transport: "browser_automation", confirm_publish: false }); assert.equal(draft.status, "draft"); assert.match(draft.work_id, /^fixture-work-/); assert.notEqual(draft.work_id, "stale");
      const published = await adapter.publish(spec, bytes, { ...publicOptions, mode: "browser_automation", transport: "browser_automation" }); assert.equal(published.status, "published"); assert.notEqual(draft.work_id, published.work_id);
      assert.equal((await adapter.checkHealth({ transport: "browser_automation" })).ok, true);
    }
    assert.equal(submits, 6);
    const xhs = new XiaohongshuChannelAdapter("fixture", { environment: false, browserProfile: profile }); assert.equal((await xhs.publish(spec, bytes, publicOptions)).status, "failed");
    assert.equal((await xhs.checkHealth({ transport: "official_api" })).ok, false);
    const unknown = new XiaohongshuChannelAdapter("fixture", { environment: false, browserProfile: { ...profile, receiptTimeoutMs: 1000, selectors: { ...profile.selectors, publishedState: "never-published" } } });
    const unknownReceipt = await unknown.publish(spec, bytes, { ...publicOptions, mode: "browser_automation" }); assert.equal(unknownReceipt.status, "failed"); assert.match(unknownReceipt.error!, /^RECONCILIATION_REQUIRED:/);
    const countBeforeRetry = submits; await unknown.publish(spec, bytes, { ...publicOptions, mode: "browser_automation" }); assert.equal(submits, countBeforeRetry);
    assert.throws(() => new CreatorBrowserDriver("xiaohongshu", { ...profile, creatorUrl: "https://example.org/" }), /fixture/);
    const textProfile = { ...profile, selectors: { ...profile.selectors, receiptIdAttribute: "href", receiptIdSelector: "a", receiptIdPattern: "^/works/(.+)$", receiptTitleAttribute: "$text", receiptTitleSelector: "a", receiptStateAttribute: "$text", receiptStateSelector: "span", receiptTimeAttribute: "$text", receiptTimeSelector: "time" } };
    const textAdapter = new XiaohongshuChannelAdapter("fixture", { environment: false, browserProfile: textProfile });
    const textReceipt = await textAdapter.publish(spec, bytes, { ...publicOptions, mode: "browser_automation" }); assert.equal(textReceipt.status, "published"); assert.match(textReceipt.work_id, /^fixture-work-/);
    const profilePath = join(root, "fixture-profile.json"); writeFileSync(profilePath, JSON.stringify(profile));
    const variable = "ACP_PUBLISHER_XIAOHONGSHU_BROWSER_PROFILE"; const previous = process.env[variable];
    try { process.env[variable] = profilePath; assert.throws(() => readBrowserProfile("xiaohongshu"), /读取失败/); }
    finally { if (previous === undefined) delete process.env[variable]; else process.env[variable] = previous; }
  } finally { await fixture.close(); rmSync(root, { recursive: true, force: true }); }
});
