import assert from "node:assert/strict";
import { ChildProcess, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import {
  CreateProjectInput, HybridRenderJobV1, MusicTimelineV1, PAID_POLICY_SCHEMA, PlatformError,
  RenderArtifactReceiptV1, SEEDANCE_MODEL, SEEDANCE_TOOL, SeedanceRequest, buildHybridRenderJobFromTimeline,
  type GraphNode, type SeedanceClip, type SeedanceFault,
} from "@acp/contract";
import { HUMAN_TOKEN_HEADER } from "../src/api/human-only.ts";
import { PaidSubmissionGate, assertAvsZeroPaidAdmission, classifyPaidNode } from "../src/execution/paid-submission-gate.ts";
import { prepareNodeExecution } from "../src/execution/node-route.ts";
import { AvsOfflineAdapter, sha256Hex } from "../src/features/video/execution/avs-offline-adapter.ts";
import { computeExpectedAvsInputDigests, computeExpectedAvsPlanStamp, ingestAvsReceipt, loadAvsShotLedgers } from "../src/features/video/execution/avs-receipt-ingest.ts";
import { SeedanceAdapter } from "../src/features/video/execution/seedance-adapter.ts";
import { probeMedia } from "../src/features/video/media/mv-verify.ts";
import { openVersionedStore } from "../src/storage/versioned-store.ts";
import { RuntimeService } from "../src/store.ts";
import { validateAgainstDraft202012 } from "./helpers/json-schema-2020-12.ts";

const base = {
  model_id: SEEDANCE_MODEL, shot_id: "S01", prompt: "A lighthouse at dusk", seed: 42,
  width: 1280, height: 720, aspect_ratio: "16:9", fps: 25, duration_ms: 400,
  idempotency_key: "offline:S01", execution_backend: "seedance_mock", paid: false,
} as const;
const live = { ...base, execution_backend: "seedance_live", transport: "live_http", paid: true };
const nodeFor = (params: object) => ({ id: "shot", kind: "tool", params: { type_id: SEEDANCE_TOOL, ...params } });
const blocked = () => { throw new Error("unexpected external I/O"); };

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "acp-clip-"));
  mkdirSync(join(dir, "work"));
  mkdirSync(join(dir, "outputs"));
  const dbFile = join(dir, "store.sqlite");
  const open = () => new RuntimeService(openVersionedStore(dbFile), [], join(dir, "materials"), { mode: "mock" });
  let runtime = open();
  const projectId = runtime.createProject(CreateProjectInput.parse({ name: "offline" })).project_id;
  const runTag = "offline";
  const ctx = () => ({ runtime, projectId, runTag, workspaceDir: dir, dataDir: dir });
  const counts = () => ["graph_provider_tasks", "materials_v2", "material_lineages", "mv_shot_ledgers", "paid_submissions"]
    .map(table => (runtime.getStore().db.prepare("SELECT COUNT(*) n FROM " + table).get() as { n: number }).n);
  const fetch = t.mock.method(globalThis, "fetch", blocked);
  const connect = t.mock.method(Socket.prototype, "connect", blocked);
  t.after(() => {
    runtime.getStore().close();
    rmSync(dir, { force: true, recursive: true });
    assert.equal(fetch.mock.callCount() + connect.mock.callCount(), 0);
  });
  return {
    ctx, dir, counts, projectId, runTag,
    restart() { runtime.getStore().close(); runtime = open(); },
    adapter(fault?: SeedanceFault) { return new SeedanceAdapter({ ...ctx(), fault }); },
    ledgers() { return loadAvsShotLedgers(runtime.getStore(), projectId, runTag); },
  };
}

test("policy off: reject 1,024 forged Seedance requests and all live locks before network or child processes", async t => {
  const f = fixture(t);
  const spawn = t.mock.method(ChildProcess.prototype, "spawn", blocked);
  const gate = new PaidSubmissionGate(f.ctx().runtime.getStore(), { dataDir: f.dir });
  const adapter = f.adapter();
  writeFileSync(join(f.dir, "paid-submission-policy.json"), JSON.stringify({
    schema: PAID_POLICY_SCHEMA, domains: { generic: { mode: "off" }, mv_generation: { mode: "off" } },
  }));
  assert.equal(gate.policy().domains.mv_generation.mode, "off");
  assert.equal(SeedanceRequest.parse(base).transport, "offline_mock");
  const clean = nodeFor(base);
  const route = prepareNodeExecution({ ...clean, title: "Mock", ports: [] } as GraphNode);
  assert.equal(route.execution_backend, "seedance_mock");
  assert.equal(route.processing_class, "local_processing");
  assert.equal(classifyPaidNode(clean).zero_paid_verified, true);
  assert.equal(gate.admit({ project_id: f.projectId, node: clean, node_run_id: "test" }), null);

  const bad = [
    ...[false, "false", 0, null, undefined].map(paid => ({ ...live, paid })),
    ...["false", 0, null, undefined, true].map(paid => ({ ...base, paid })),
    ...["SEEDANCE_MOCK", "Seedance_Live", "seedance_live", "seedance_mock "].map(execution_backend => ({ ...base, execution_backend })),
    { ...base, transport: "live_http" }, { ...base, prompt: "https://invalid.invalid/" },
    { ...base, first_frame: { relpath: "../a.jpg", sha256: "a".repeat(64) } },
    { ...base, duration_ms: 1.5 }, { ...base, model_id: "other" },
    { ...base, reference_images: [{ relpath: "a.jpg", sha256: "0".repeat(64), authorization: true }] },
    ...["endpoint", "api_key", "authorization", "runninghub", "workflow_id", "live_http", "url", "cloud", "native_comfy",
        "ApiKey", "API-KEY", "workflowId", "backend", "preferred_backend"].flatMap(key => [
      { ...base, [key]: "remote" }, { ...base, extra: [{ nested: { [key]: "remote" } }] },
    ]),
  ];
  for (let i = 0; i < 1024; i++) {
    const request = bad[i % bad.length]!;
    const node = nodeFor(request);
    const context = { project_id: f.projectId, node, node_run_id: String(i) };
    assert.equal(classifyPaidNode(node).paid, true);
    assert.equal(prepareNodeExecution(node as GraphNode).execution_backend, "seedance_live");
    assert.throws(() => gate.assertAdmissible(context), PlatformError);
    assert.throws(() => gate.admit(context), PlatformError);
    await assert.rejects(adapter.submit(request), PlatformError);
  }
  for (const wrapped of [
    { kind: "material", params: { params: { model_id: SEEDANCE_MODEL, paid: false } } },
    { kind: "workflow", params: { inputs: [{ transport: "live_http" }] } },
    { kind: "tool", params: { extra: { execution_backend: "Seedance_Live" } } },
  ]) {
    assert.equal(classifyPaidNode(wrapped).paid, true);
    assert.throws(() => gate.admit({ project_id: f.projectId, node: wrapped, node_run_id: "wrapped" }), PlatformError);
    assert.throws(() => gate.assertLegacySubmitAllowed(wrapped.params), PlatformError);
  }
  const humanToken = randomUUID();
  const policy = { enabled: true, humanToken, costPerShot: 2, budget: 8, spent: 0, usedShots: 0, maxShots: 3 };
  const cases = [
    [{ enabled: false }, humanToken, /live_disabled/], [{}, undefined, /human_token_required/],
    [{}, "invalid", /human_token_required/], [{ spent: 7 }, humanToken, /cost_budget/],
    [{ costPerShot: NaN }, humanToken, /cost_budget/], [{ usedShots: 3 }, humanToken, /shot_limit/],
    [{}, humanToken, /phase2_offline_only/],
  ] as const;
  for (const [change, token, reason] of cases) {
    const guarded = new PaidSubmissionGate(f.ctx().runtime.getStore(), { dataDir: f.dir, seedance: { ...policy, ...change } });
    const ctx = { project_id: f.projectId, node: nodeFor(live), node_run_id: "live", headers: { [HUMAN_TOKEN_HEADER]: token } };
    assert.throws(() => guarded.admit(ctx), reason);
    assert.throws(() => guarded.assertAdmissible(ctx), reason);
  }
  await assert.rejects(adapter.submit(live), /live_disabled/);
  assert.deepEqual(f.counts(), [0, 0, 0, 0, 0]);
  assert.equal(spawn.mock.callCount(), 0);
});

test("128 concurrent duplicates blocked; one render and one probe, durable replay in a second process", async t => {
  const f = fixture(t);
  const adapter = f.adapter();
  const spawn = t.mock.method(ChildProcess.prototype, "spawn");
  const first = await adapter.submit(base);
  const duplicate = () => assert.rejects(adapter.submit(base), /pending_unresolved/);
  await Promise.all(Array.from({ length: 128 }, duplicate));
  assert.equal(spawn.mock.callCount(), 0);
  assert.deepEqual(f.counts(), [1, 0, 0, 0, 0]);
  f.restart();
  const resumed = f.adapter();
  await assert.rejects(resumed.submit(base), /pending_unresolved/);
  const id = first.task_id;
  await Promise.all(Array.from({ length: 32 }, () => resumed.poll(id)));
  assert.equal((await resumed.poll(id)).state, "ready");
  const clip = await resumed.fetch(id);
  assert.equal(spawn.mock.callCount(), 2);
  assert.equal(clip.frames, 10);
  assert.equal(clip.sha256, sha256Hex(readFileSync(join(f.dir, clip.relpath))));
  assert.deepEqual(f.counts(), [1, 1, 1, 1, 0]);
  assert.equal(f.ledgers()[0]!.ledger.render_strategy, "ai_video");
  f.restart();
  const replay = f.adapter();
  await assert.rejects(replay.submit({ ...base, seed: 123 }), /幂等键/);
  for (let i = 0; i < 32; i++) {
    assert.equal((await replay.submit(base)).replayed, true);
    assert.deepEqual(await replay.fetch(id), clip);
  }
  assert.equal(spawn.mock.callCount(), 2);
  spawn.mock.restore();
  execFileSync(process.execPath, ["--import", "tsx", fileURLToPath(new URL("./helpers/seedance-reopen.ts", import.meta.url)),
    f.dir, f.projectId, f.runTag, JSON.stringify(base), clip.sha256]);
  assert.deepEqual(f.counts(), [1, 1, 1, 1, 0]);
});

test("five controlled faults preserve submission identity and roll back unusable outputs", async t => {
  const f = fixture(t);
  const spawn = t.mock.method(ChildProcess.prototype, "spawn");
  for (const fault of ["network_timeout", "rate_limit_429"] as const) {
    await assert.rejects(f.adapter(fault).submit(base), new RegExp(fault));
    assert.deepEqual(f.counts(), [0, 0, 0, 0, 0]);
  }
  const failed = f.adapter("async_task_failed");
  const task = await failed.submit(base);
  assert.equal((await failed.poll(task.task_id)).state, "failed");
  await assert.rejects(failed.fetch(task.task_id));
  assert.equal(spawn.mock.callCount(), 0);
  const broken = f.adapter("truncated_corrupt_file");
  const corrupt = await broken.submit({ ...base, idempotency_key: "offline:bad" });
  await broken.poll(corrupt.task_id);
  await assert.rejects(broken.fetch(corrupt.task_id));
  assert.equal((await broken.poll(corrupt.task_id)).failure, "truncated_corrupt_file");
  assert.equal(existsSync(join(f.dir, "clips", corrupt.task_id + ".mp4")), false);
  assert.deepEqual(f.counts(), [2, 0, 0, 0, 0]);
  const duplicates = f.adapter("duplicate_submission_replay");
  const replay = await duplicates.submit({ ...base, idempotency_key: "offline:dup" });
  assert.equal(replay.replayed, true);
  await duplicates.poll(replay.task_id);
  await duplicates.fetch(replay.task_id);
  assert.deepEqual(f.counts(), [3, 1, 1, 1, 0]);
});

const fixtureJson = (file: string) => JSON.parse(readFileSync(new URL("./fixtures/avs-v1/" + file, import.meta.url), "utf8"));
const schema = (name: string, doc: unknown) => {
  assert.deepEqual(validateAgainstDraft202012(fixtureJson(name + ".v1.schema.json"), doc), []);
};

for (const fps of [24, 30] as const) {
  const timeline = MusicTimelineV1.parse(fixtureJson("golden_music_timeline.v1.json"));
  const frame = (ms: number) => Math.round(ms * fps / 1000);
  timeline.timing.fps = fps;
  timeline.timing.total_frames = frame(timeline.audio.duration_ms);
  for (const beat of [...timeline.beats, ...timeline.downbeats]) beat.frame = frame(beat.time_ms);
  for (const span of [...timeline.sections, ...timeline.lyrics.lines, ...(timeline.timing.tempo_map ?? [])]) {
    span.start_frame = frame(span.start_ms);
    span.end_frame = frame(span.end_ms);
  }
  const input = { timeline, timeline_relpath: "work/timeline.json", timeline_sha256: sha256Hex(JSON.stringify(timeline)),
    aspect_preset: "16:9", job_id: "offline", idempotency_key: "local:job", final_output_relpath: "outputs/final.mp4" } as const;

  test(`fps_mismatch: reject ${fps}fps timeline on a different output grid before resolving clips`, () => {
    assert.throws(() => buildHybridRenderJobFromTimeline({ ...input, render_mode: "ai_video", fps: fps === 24 ? 30 : 24 }),
      { name: "RangeError", message: /fps_mismatch/ });
  });

  test(`whole clips on a ${fps}fps grid reserve one frame only when resampling`, () => {
    // The chorus lasts 3s. At 24fps, 76 frames at 25fps provide only 72.96 frames before CFR rounding.
    for (const [sourceFps, frames, policy] of [
      [16, 48, "loop"], [25, 75, "loop"], [30, 90, fps === 30 ? "once" : "loop"],
      [25, 76, fps === 24 ? "loop" : "once"], [16, 49, "once"],
      [25, 74, "loop"], [fps, 3 * fps - 1, "loop"], [24, 72, fps === 24 ? "once" : "loop"],
    ] as const) {
      const clip = { shot_id: "S02", asset_id: "local", relpath: "clips/local.mp4", sha256: "a".repeat(64),
        width: 1280, height: 720, fps: sourceFps, frames, duration_ms: Math.round(frames * 1000 / sourceFps) };
      const job = buildHybridRenderJobFromTimeline({ ...input, render_mode: "hybrid_composite", clips: [clip] });
      const shot = job.shots[1]!;
      assert.equal(job.output_spec.fps, fps);
      assert.equal(shot.kind, "prerendered_clip");
      assert.deepEqual(shot.timing, { mode: "frames", start_frame: 3 * fps, end_frame: 6 * fps });
      assert.equal(shot.out_frame, null);
      assert.equal(shot.loop_policy, policy, `${frames} frames at ${sourceFps}fps`);
      schema("hybrid_render_job", job);
      assert.deepEqual(HybridRenderJobV1.parse(job), job);
    }
  });
}

async function synthesize(f: ReturnType<typeof fixture>) {
  const adapter = f.adapter();
  const clips: SeedanceClip[] = [];
  for (const request of [
    base,
    { ...base, shot_id: "S02", width: 720, height: 1280, fps: 30, aspect_ratio: "9:16", duration_ms: 3000, idempotency_key: "offline:S02" },
    { ...base, shot_id: "S03", width: 1024, height: 576, fps: 16, duration_ms: 750, idempotency_key: "offline:S03" },
  ]) {
    const { task_id } = await adapter.submit(request);
    await adapter.poll(task_id);
    const clip = await adapter.fetch(task_id);
    assert.deepEqual([clip.width, clip.height, clip.fps, clip.duration_ms], [request.width, request.height, request.fps, request.duration_ms]);
    clips.push(clip);
  }
  const raw = fixtureJson("golden_music_timeline.v1.json");
  const audio = join(f.dir, raw.audio.normalized_relpath);
  execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=6", "-ac", "2", audio]);
  raw.audio.normalized_sha256 = raw.lyrics.aligned_audio_sha256 = sha256Hex(readFileSync(audio));
  const timeline = MusicTimelineV1.parse(raw);
  schema("music_timeline", timeline);
  const timeline_relpath = "work/timeline.json";
  const bytes = JSON.stringify(raw, null, 2) + "\n";
  writeFileSync(join(f.dir, timeline_relpath), bytes);
  return { timeline, timeline_relpath, timeline_sha256: sha256Hex(bytes), clips,
    project_id: f.projectId, aspect_preset: "16:9" as const, job_id: "offline", idempotency_key: "local:job",
    final_output_relpath: "outputs/final.mp4", clean_output_relpath: "outputs/clean.mp4" };
}

test("AVS refuses altered or unresolved local assets and nested cloud intent in A/C before invoking a CLI", async t => {
  const f = fixture(t);
  const input = await synthesize(f);
  const gate = new PaidSubmissionGate(f.ctx().runtime.getStore(), { dataDir: f.dir, workspaceDir: f.dir });
  const spawn = t.mock.method(ChildProcess.prototype, "spawn", blocked);
  const cli = t.mock.fn(blocked);
  const adapter = new AvsOfflineAdapter({ executor: cli });
  const asset = input.clips[1]!;
  const link = "clips/link.mp4";
  symlinkSync(join(f.dir, asset.relpath), join(f.dir, link));
  writeFileSync(join(f.dir, "clips/fake.mp4"), "not video");
  for (const render_mode of ["ai_video", "hybrid_composite"] as const) {
    const job = buildHybridRenderJobFromTimeline({ ...input, render_mode, job_id: "seedance_mock_" + render_mode });
    const node = { kind: "tool", params: { type_id: "tool.avs.hybrid_render", execution_backend: "avs_local", paid: false, render_mode, job } };
    const ctx = { project_id: f.projectId, node, node_run_id: "avs" };
    assert.equal(gate.admit(ctx), null);
    assert.equal(classifyPaidNode(node).paid, true, "a client cannot designate the trusted root");
    assert.throws(() => assertAvsZeroPaidAdmission({ ...node, kind: "material" }, job, f.dir));
    assert.throws(() => gate.admit({ ...ctx, node: { ...node, kind: "material" } }));
    const mutations = [
      { kind: "image" }, { relpath: "clips/missing.mp4" }, { relpath: link }, { relpath: "../clip.mp4" },
      { sha256: "f".repeat(64) }, { relpath: "clips/fake.mp4", sha256: sha256Hex("not video") },
      ...["runninghub", "seedance_live", "live_http", "cloud", "workflow_id", "native_comfy", "https://invalid.invalid", "API_KEY"].map(source_tag => ({ source_tag })),
    ];
    for (const patch of mutations) {
      const bad = { ...job, assets: job.assets.map(a => a.asset_id === asset.asset_id ? { ...a, ...patch } : a) };
      const badNode = { ...node, params: { ...node.params, job: bad } };
      assert.throws(() => gate.assertAdmissible({ ...ctx, node: badNode }), PlatformError);
      assert.throws(() => gate.admit({ ...ctx, node: badNode }), PlatformError);
      writeFileSync(join(f.dir, "work/job.json"), JSON.stringify(bad));
      await assert.rejects(adapter.hybridRender({ workspaceDir: f.dir, jobRelpath: "work/job.json", receiptRelpath: "work/out.json" }), PlatformError);
    }
  }
  assert.equal(cli.mock.callCount() + spawn.mock.callCount(), 0);
  assert.deepEqual(f.counts(), [3, 3, 3, 3, 0]);
});

// Stand-in for the external renderer only. Consume the actual mixed-resolution assets,
// normalize them to the job grid, mux the local test tone, then stamp both containers.
function renderFixture(dir: string, job: HybridRenderJobV1, stamps: Record<"final_mv" | "clean_mv" | "shot_clip", string>) {
  const ffmpeg = (...args: string[]) => execFileSync("ffmpeg", ["-v", "error", "-nostdin", "-y", ...args], { cwd: dir });
  const { width, height, fps, output_relpath, clean_output_relpath } = job.output_spec;
  const args: string[] = [];
  const filters = job.shots.map((shot, i) => {
    assert.equal(shot.timing.mode, "frames");
    if (shot.kind === "template") args.push("-f", "lavfi", "-i", "color=c=0x123456:s=640x360:r=24");
    else args.push("-stream_loop", "-1", "-i", job.assets.find(a => a.asset_id === shot.asset_id)!.relpath);
    const frames = shot.timing.end_frame - shot.timing.start_frame;
    return `[${i}:v]fps=${fps},scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height},setsar=1,trim=end_frame=${frames},setpts=PTS-STARTPTS[v${i}]`;
  });
  const graph = [...filters, "[v0][v1]concat=n=2:v=1:a=0[v]"].join(";");
  ffmpeg(...args, "-i", job.inputs.audio.relpath, "-filter_complex", graph, "-map", "[v]", "-map", "2:a",
    "-c:v", "libx264", "-preset", "ultrafast", "-threads", "2", "-pix_fmt", "yuv420p", "-c:a", "aac",
    "-metadata", "comment=" + stamps.clean_mv, clean_output_relpath!);
  ffmpeg("-i", clean_output_relpath!, "-c", "copy", "-metadata", "comment=" + stamps.final_mv, output_relpath);
  const shot = job.shots.find(s => s.kind === "prerendered_clip")!;
  const clip = job.assets.find(a => a.asset_id === shot.asset_id)!;
  ffmpeg("-i", clip.relpath, "-c", "copy", "-metadata", "comment=" + stamps.shot_clip, "outputs/clip.mp4");
  ffmpeg("-i", output_relpath, "-frames:v", "1", "-vf", "scale=160:90", "outputs/final_thumb.jpg");
  ffmpeg("-i", output_relpath, "-frames:v", "1", "-vf", "scale=320:180", "outputs/final_contact_sheet.jpg");
  const entry = (role: string, relpath: string, stamp?: string) => {
    const bytes = readFileSync(join(dir, relpath));
    return { role, relpath, size_bytes: bytes.length, sha256: sha256Hex(bytes), ...(stamp ? { plan_stamp: stamp } : {}) };
  };
  return [
    entry("final_mv", output_relpath, stamps.final_mv), entry("clean_mv", clean_output_relpath!, stamps.clean_mv),
    entry("preview_thumbnail", "outputs/final_thumb.jpg"), entry("contact_sheet", "outputs/final_contact_sheet.jpg"),
    { ...entry("shot_clip", "outputs/clip.mp4", stamps.shot_clip), shot_id: shot.shot_id },
  ];
}

for (const render_mode of ["ai_video", "hybrid_composite"] as const) {
  test(render_mode + " offline round trip: Draft 2020-12 + Zod, asset digests, role stamps, SQLite review and recovery", async t => {
    const f = fixture(t);
    const input = await synthesize(f);
    const compile = (key: string) => buildHybridRenderJobFromTimeline({ ...input, render_mode, idempotency_key: key });
    assert.throws(() => buildHybridRenderJobFromTimeline({ ...input, render_mode, clips: [] }));
    if (render_mode === "hybrid_composite") {
      const reverse = buildHybridRenderJobFromTimeline({ ...input, render_mode, fps: 24,
        section_strategies: { intro: "ai_video" }, shot_overrides: { S02: { render_strategy: "code_motion" } } });
      assert.deepEqual(reverse.shots.map(s => s.kind), ["prerendered_clip", "template"]);
      assert.equal(reverse.shots[1]!.timing.end_frame, 144);
      schema("hybrid_render_job", reverse);
    }
    for (const review of [true, false]) {
      const key = review ? "offline:review" : "offline:repaired";
      const job = compile(key);
      assert.equal(job.paid, false);
      assert.equal(job.lyrics_overlay?.mode, "overlay_layer");
      assert.equal(job.output_spec.clean_output_relpath, input.clean_output_relpath);
      assert.deepEqual(job.shots.map(s => s.kind), [render_mode === "ai_video" ? "prerendered_clip" : "template", "prerendered_clip"]);
      for (const shot of job.shots) if (shot.kind === "prerendered_clip") {
        assert.equal(shot.out_frame, null);
        assert.equal(shot.loop_policy, "loop");
      }
      assert.equal(job.assets.length, render_mode === "ai_video" ? 2 : 1);
      const cut = job.shots[0]!.timing.end_frame * 1000 / job.output_spec.fps;
      assert.ok(input.timeline.beats.some(b => Math.abs(b.time_ms - cut) <= 80));
      schema("hybrid_render_job", job);
      assert.deepEqual(HybridRenderJobV1.parse(job), job);
      const jobRelpath = "work/job.json", receiptRelpath = "work/result.json";
      const bytes = JSON.stringify(job, null, 2) + "\n";
      writeFileSync(join(f.dir, jobRelpath), bytes);
      const jobSha256 = sha256Hex(bytes);
      const timelineSha256 = input.timeline_sha256;
      const inputDigests = computeExpectedAvsInputDigests({ job, workspaceDir: f.dir, jobSha256, timelineSha256, audioSha256: input.timeline.audio.normalized_sha256 });
      const stamp = (role: "final_mv" | "clean_mv" | "shot_clip") => computeExpectedAvsPlanStamp({ role, inputDigests, jobSha256, timelineSha256 }).plan_stamp;
      const cli = new AvsOfflineAdapter({ executor: async () => {
        const artifacts = renderFixture(f.dir, job, { final_mv: stamp("final_mv"), clean_mv: stamp("clean_mv"), shot_clip: stamp("shot_clip") });
        const receipt = fixtureJson(review ? "golden_receipt_needs_review.v1.json" : "golden_receipt_ok.v1.json");
        const probe = await probeMedia(join(f.dir, job.output_spec.output_relpath));
        Object.assign(receipt, { job_id: job.job_id, project_id: job.project_id, idempotency_key: key, render_mode,
          input_job_sha256: jobSha256, timeline_sha256: timelineSha256, artifacts });
        receipt.media_probe.duration_ms = probe.duration_ms;
        receipt.reproducibility.input_digests = inputDigests;
        receipt.reproducibility.templates_used = job.shots.flatMap(s => s.kind === "template" ? [{ template_id: s.template_id, template_version: s.template_version, shot_count: 1 }] : []);
        if (review) {
          receipt.qa.rework_shots[0].shot_id = receipt.qa.beat_cut_sync.outliers[0].shot_id = receipt.errors[0].shot_id = "S02";
        }
        schema("render_artifact_receipt", receipt);
        assert.deepEqual(RenderArtifactReceiptV1.parse(receipt), receipt);
        writeFileSync(join(f.dir, receiptRelpath), JSON.stringify(receipt));
        return { exitCode: receipt.exit_code, stdout: "", stderr: "" };
      } });
      const result = await cli.hybridRender({ workspaceDir: f.dir, jobRelpath, receiptRelpath });
      const ingest = (receiptRaw: unknown) => ingestAvsReceipt({ ...f.ctx(), timeline: input.timeline, timelineSha256,
        jobRelpath, receiptRaw, cliExitCode: result.exit_code });
      const before = f.counts();
      for (const asset of job.assets) {
        const forged = structuredClone(result.receipt!);
        forged.reproducibility.input_digests["asset:" + asset.asset_id] = "f".repeat(64);
        await assert.rejects(ingest(forged), { reason: "PLAN_STAMP_MISMATCH" });
      }
      await assert.rejects(ingest({ ...result.receipt!, paid: true }), { reason: "PAID_POLICY_VIOLATION" });
      assert.deepEqual(f.counts(), before);
      const ingested = await ingest(result.receipt);
      assert.equal(ingested.needs_review, review);
      assert.equal(ingested.registered_materials.length, 5);
      assert.equal(ingested.verification?.clean_mv?.ok, true);
      f.restart();
      const [one, two] = f.ledgers();
      assert.equal(one!.ledger.render_strategy, render_mode === "ai_video" ? "ai_video" : "code_motion");
      assert.equal(one!.state, "selected");
      assert.equal(one!.ledger.attempts.length, 2, "unchanged selected shot is not redone");
      assert.equal(two!.ledger.attempts.length, review ? 2 : 3);
      assert.equal(two!.ledger.render_strategy, "ai_video");
      assert.equal(two!.state, review ? "rework_needed" : "selected");
      assert.equal(two!.rework_shots.length, review ? 1 : 0);
      const counts = f.counts();
      assert.equal(counts[4], 0);
      assert.equal((await ingest(result.receipt)).replayed, true);
      assert.deepEqual(f.counts(), counts);
    }
  });
}

test("reference images are hash-bound; identical requests are byte-stable and a storage failure can retry without regeneration", async t => {
  const f = fixture(t);
  const reference = "work/ref.png";
  execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=c=0x556677:s=64x64", "-frames:v", "1", join(f.dir, reference)]);
  const image = { relpath: reference, sha256: sha256Hex(readFileSync(join(f.dir, reference))) };
  const adapter = f.adapter();
  const spy = t.mock.method(ChildProcess.prototype, "spawn");
  await assert.rejects(adapter.submit({ ...base, first_frame: { ...image, sha256: "f".repeat(64) } }), /参考图摘要/);
  assert.equal(spy.mock.callCount(), 0);
  const request = { ...base, first_frame: image, reference_images: [image] };
  const task = await adapter.submit(request);
  await adapter.poll(task.task_id);
  const store = f.ctx().runtime.getStore();
  store.db.exec("CREATE TEMP TRIGGER injected BEFORE INSERT ON material_lineages BEGIN SELECT RAISE(ABORT,'injected'); END");
  await assert.rejects(adapter.fetch(task.task_id), /injected/);
  assert.deepEqual(f.counts(), [1, 0, 0, 0, 0]);
  store.db.exec("DROP TRIGGER injected");
  assert.equal((await adapter.poll(task.task_id)).state, "ready");
  const original = await adapter.fetch(task.task_id);
  assert.equal(spy.mock.callCount(), 3); // one encoder, two probes
  assert.deepEqual(f.counts(), [1, 1, 1, 1, 0]);
  const projectId = f.ctx().runtime.createProject(CreateProjectInput.parse({ name: "second" })).project_id;
  const other = new SeedanceAdapter({ ...f.ctx(), projectId });
  const second = await other.submit(request);
  await other.poll(second.task_id);
  const repeated = await other.fetch(second.task_id);
  assert.notEqual(repeated.relpath, original.relpath);
  assert.equal(repeated.sha256, original.sha256);
  assert.deepEqual(f.counts(), [2, 2, 2, 2, 0]);
});
