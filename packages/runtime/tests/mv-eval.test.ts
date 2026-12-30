import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import Fastify from "fastify";
import { MvEvalBundleV1, MvEvalRecordV1, PlatformError, MV_FAILURES, type MvRegistration } from "@acp/contract";
import { registerHumanOnlyGuard } from "../src/api/human-only.ts";
import { registerHostGuard } from "../src/api/host-guard.ts";
import { loadStoreMigrations } from "../src/storage/versioned-store.ts";
import { applySqlMigrations } from "../src/storage/migration-engine.ts";
import { bradleyTerry, offlineScore, ownerScore, pareto, ring } from "../src/features/mv-eval/math.ts";
import { OfflineMv, redactAndTruncateDiagnostic } from "../src/features/mv-eval/offline.ts";
import { canonical, checkBundle, checkReceipt, computeMvEvalManifestSha256, parseExchange, validateBundle, validateRecord } from "../src/features/mv-eval/validation.ts";
import { registerMvEvalRoutes } from "../src/features/mv-eval/routes.ts";
import { sha256Hex } from "../src/features/video/execution/avs-workspace.ts";
import type { AvsCliExecutor } from "../src/features/video/execution/avs-offline-adapter.ts";

const golden = JSON.parse(readFileSync(new URL("./fixtures/avs-v1/golden_mv_eval_record.v1.json", import.meta.url), "utf8"));
const goldenBundle = JSON.parse(readFileSync(new URL("./fixtures/avs-v1/golden_mv_eval_bundle.v1.json", import.meta.url), "utf8"));
const token = randomUUID();
const human = { "x-acp-human-token": token };

// Rebind a synthetic machine receipt after changing a sample or its cost history.
function bind(reg: MvRegistration, r: MvEvalRecordV1) {
  const { first_pass, reworked, total_cost, cost_per_s, wall_s, missing_reason, ...input } = r.efficiency;
  reg.bundle.efficiency_input = structuredClone(input);
  reg.bundle.efficiency_input.attempts.at(-1)!.l0 = null;
  reg.bundle.video_sha256 = reg.artifact_sha256;
  r.audit.bundle_sha256 = sha256Hex(canonical(reg.bundle));
  const values = [total_cost, cost_per_s, wall_s, Number(reworked), Number(first_pass)];
  for (const atom of r.l1?.atoms ?? []) {
    if (!atom.id.startsWith("E")) continue;
    const value = values[Number(atom.id.slice(1)) - 1]!;
    atom.raw_value = value;
    if (value === null) {
      atom.normalized_0_100 = null;
      atom.missing_reason = missing_reason;
    } else if (atom.id === "E04" || atom.id === "E05") {
      atom.normalized_0_100 = atom.id === "E04" ? 100 * (1 - value) : 100 * value;
    }
  }
}

function fixture(n = 1, size = 1, result: "pass" | "fail" | "pending" = "pass", batch = "b1") {
  const r = MvEvalRecordV1.parse(golden);
  assert.ok(r.artifact && "duration_ms" in r.artifact && r.l1);
  const suffix = batch + "-" + n;
  const bytes = Buffer.from("fixture-" + suffix);
  r.record_id = "rec-" + suffix;
  r.synthetic = false;
  Object.assign(r.task, { id: "task-" + n, sample_id: "sample-" + suffix, attempt: 1, batch_id: batch,
    direction_id: "D" + String(n).padStart(2, "0"), prior_sample_id: null });
  r.artifact.sha256 = sha256Hex(bytes);
  r.l2 = null;
  r.ranking = null;
  r.attribution = r.attribution.filter(item => item.source !== "owner");
  r.audit = { started_at: r.audit.started_at, qc_at: r.audit.qc_at, computed_at: r.audit.computed_at, supersedes_id: null };
  Object.assign(r.efficiency, { first_pass: result === "pass", reworked: false,
    attempts: [{ id: "run", generation: 6, render: 2, delivery: 1, other: 1, l0: result }] });
  if (result !== "pass") {
    const check = r.l0.checks[4]!;
    const fail = result === "fail";
    check.result = fail ? "fail" : null;
    check.action = fail ? "whole_fail" : "hold";
    check.error_codes = [fail ? "E_FLASH_RISK" : "E_EVIDENCE"];
    Object.assign(r.l0, { status: fail ? "complete" : "pending", result: check.result, action: check.action });
    if (fail) {
      check.observed.max_red_per_s = 4;
      r.l0.events.push({ id: "e1", check_id: "G04", code: "E_FLASH_RISK", start_ms: 0, end_ms: 1000,
        scope: "video", asset_id: "all", value: 4, threshold: 3, unit: "Hz", evidence_id: "ev",
        disposition: "open", exception_id: null });
    }
  }
  const bundle = MvEvalBundleV1.parse(goldenBundle);
  bundle.task = r.task;
  bundle.synthetic = r.synthetic;
  const reg: MvRegistration = { artifact_sha256: r.artifact.sha256, batch_size: size, video: suffix + ".mp4", bundle };
  bind(reg, r);
  return { reg, r, bytes };
}

async function harness(t: TestContext, executor?: AvsCliExecutor) {
  const root = mkdtempSync(join(tmpdir(), "mv-eval-"));
  const open = async () => {
    const db = new DatabaseSync(join(root, "ledger.sqlite"));
    applySqlMigrations(db, loadStoreMigrations());
    const app = Fastify();
    registerHostGuard(app);
    registerHumanOnlyGuard(app, token);
    app.setErrorHandler((error, _req, reply) => {
      reply.status(error instanceof PlatformError ? error.httpStatus : error instanceof Error && "issues" in error ? 400 : 500)
        .send({ message: String(error) });
    });
    registerMvEvalRoutes(app, db, new OfflineMv({ ACP_MV_EVAL_WORKSPACE: root, ACP_AVS_REPO_ROOT: root, PATH: process.env.PATH }, executor));
    await app.ready();
    return { db, app };
  };
  let { db, app } = await open();
  async function close() { await app.close(); db.close(); }
  t.after(async () => { await close(); rmSync(root, { recursive: true, force: true }); });
  const post = async (op: string, payload: unknown, status = 200, event_id = randomUUID() as string,
    headers: Record<string, string> = human, payload_hash?: string) => {
    const response = await app.inject({ method: "POST", url: "/mv-eval/" + op, headers,
      payload: { event_id, payload, payload_hash } });
    assert.equal(response.statusCode, status, op + " " + response.body);
    return response.json();
  };
  const get = async (path = "get_blind_item", status = 200) => {
    const response = await app.inject({ method: "GET", url: "/mv-eval/" + path, headers: human });
    assert.equal(response.statusCode, status, response.body);
    return response.json();
  };
  async function register(f: ReturnType<typeof fixture>, event_id = randomUUID() as string) {
    writeFileSync(join(root, f.reg.video), f.bytes);
    return post("register_sample", f.reg, 200, event_id, {});
  }
  const submit = (r: MvEvalRecordV1, status = 200) => post("submit_qc_receipt",
    { sample_id: r.task.sample_id, record: r }, status, randomUUID(), {});
  async function reveal() {
    const item = await get();
    assert.equal(item.stage, "sealed");
    const { snapshot_id } = await post("materialize_snapshot", { session_id: item.session_id, calibration_version: "cal.1.0.0" });
    return (await get("snapshot/" + snapshot_id)).snapshot;
  }
  return { root, register, submit, post, get, reveal, get app() { return app; }, get db() { return db; },
    async reopen() { await close(); ({ db, app } = await open()); } };
}

const review = (blind_id: string, failures: unknown[] = []) => ({ blind_id, scores: golden.l2.scores, elapsed_s: 85,
  novelty: "yes", recognized: false, failures, note: "private-note" });

test("MV Draft 2020-12 + strict Zod, nested negatives, duplicate keys, invalid receipts", () => {
  const { reg, r } = fixture();
  assert.equal(Object.keys(MV_FAILURES).length, 21);
  assert.equal(validateRecord(golden), true);
  assert.deepEqual(MvEvalRecordV1.parse(golden), golden);
  assert.deepEqual(checkBundle(goldenBundle), goldenBundle);
  // The public AVS schemas are authoritative, independent of Zod serialization.
  for (const [name, sha] of [
    ["bundle", "884dce0718dfbae9dee92bccc70a66263ed28f832d6b6707f019a822eaa94ebe"],
    ["record", "135d5aa9ce2b0b1b4bfd4a3fc1b602e44d7fafcc16ab253eabe62bd2b7052b76"],
  ]) {
    const file = new URL("../../contract/schemas/mv_eval_" + name + ".v1.schema.json", import.meta.url);
    const bytes = readFileSync(file);
    assert.equal(sha256Hex(bytes), sha);
    JSON.parse(bytes.toString(), (key, value) => {
      if (key === "pattern") assert.doesNotThrow(() => new RegExp(value, "u"));
      return value;
    });
  }
  const machine = structuredClone(golden);
  machine.l2 = machine.ranking = null;
  machine.audit = { started_at: golden.audit.started_at, qc_at: golden.audit.qc_at, computed_at: golden.audit.computed_at,
    bundle_sha256: golden.audit.bundle_sha256, supersedes_id: null };
  machine.attribution = [golden.attribution[1]];
  assert.ok(checkReceipt(machine, { ...reg, bundle: goldenBundle, artifact_sha256: golden.artifact.sha256 }));
  assert.ok(validateBundle(reg.bundle));
  assert.deepEqual(checkBundle(reg.bundle), reg.bundle);
  assert.deepEqual(checkReceipt(r, reg), r);
  for (const [raw, validate, schema] of [[r, validateRecord, MvEvalRecordV1],
    [reg.bundle, validateBundle, MvEvalBundleV1]] as const) {
    for (const bad of [{ ...raw, schema_version: "v2" }, { ...raw, extra: true },
      { ...raw, task: { ...raw.task, owner_decision: "approve" } },
      { ...raw, protocol: { ...raw.protocol, manifest_sha256: "wrong" } }]) {
      assert.equal(validate(bad), false);
      assert.equal(schema.safeParse(bad).success, false);
    }
  }
  assert.throws(() => parseExchange('{"x":1,"\\u0078":0}'));
  assert.throws(() => parseExchange('{"a":1e309}'));
  for (const change of [
    (v: MvEvalRecordV1) => v.l0.checks.pop(),
    (v: MvEvalRecordV1) => v.l0.checks[4]!.observed.max_red_per_s = 4,
    (v: MvEvalRecordV1) => v.l1!.coverage_min = .79999,
    (v: MvEvalRecordV1) => v.l1!.atoms.shift(),
    (v: MvEvalRecordV1) => v.l1!.atoms[1]!.raw_value = .6,
    (v: MvEvalRecordV1) => v.l1!.offline_score = 100,
    (v: MvEvalRecordV1) => v.protocol.manifest_sha256 = "d".repeat(64),
    (v: MvEvalRecordV1) => v.artifact!.sha256 = "f".repeat(64),
    (v: MvEvalRecordV1) => v.protocol.protocol_version = "MV24-SDR-v1",
    (v: MvEvalRecordV1) => Object.assign(v.artifact!, { video: { ...golden.artifact.video, fps: "24/1" } }),
    (v: MvEvalRecordV1) => v.audit.bundle_sha256 = "3".repeat(64),
    (v: MvEvalRecordV1) => v.protocol.exception_ids.push("unbound"),
    (v: MvEvalRecordV1) => v.l1!.atoms[1]!.valid = 79,
    (v: MvEvalRecordV1) => v.l2 = golden.l2,
    (v: MvEvalRecordV1) => v.l1!.vlm.enabled = true as never,
  ]) {
    const v = structuredClone(r);
    change(v);
    assert.throws(() => checkReceipt(v, reg));
  }
  assert.ok(r.artifact && "duration_ms" in r.artifact);
  reg.bundle.protocol.protocol_version = r.protocol.protocol_version = "MV24-SDR-v1";
  bind(reg, r);
  r.artifact.video.fps = "24/1";
  r.l0.checks[8]!.observed.frames = 720;
  assert.ok(checkReceipt(r, reg));
});

test("MV sealed records preserve all BARS tags, decisions, audit, and unavailable rankings", () => {
  const record = structuredClone(golden);
  record.l2.failures = Object.entries(MV_FAILURES).map(([id, [, severity, module]], i) =>
    ({ id, severity, module, source: "owner", start_ms: i, end_ms: i + 1 }));
  record.l2.pair_ids = Array.from({ length: 15 }, (_, i) => "p-" + i);
  record.ranking = { snapshot_id: "tie", missing_reason: "all_ties" };
  for (const choice of ["pending", "approve", "reject", "rework"]) {
    record.l2.owner_decision = choice;
    assert.ok(validateRecord(record));
    assert.deepEqual(MvEvalRecordV1.parse(record), record);
  }
  for (const value of ["whole_mv_fail", "shot_track_rework"]) {
    for (const obj of [record.l0, record.l0.checks[0]]) {
      obj.action = value;
      assert.equal(validateRecord(record), false);
      assert.equal(MvEvalRecordV1.safeParse(record).success, false);
      obj.action = "none";
    }
  }
});

test("MV frozen input bounds and machine digest binding", () => {
  const { reg, r } = fixture();
  for (const change of [
    (b: MvEvalBundleV1) => b.reference_audio.relpath = "../master.wav",
    (b: MvEvalBundleV1) => b.clean_video_relpath = "/clean.mp4",
    (b: MvEvalBundleV1) => b.protocol.segment_id = "other",
    (b: MvEvalBundleV1) => b.protocol.target_duration_ms = 29999,
    (b: MvEvalBundleV1) => b.task.models[0]!.version = "Latest",
    (b: MvEvalBundleV1) => b.beats[0] = "30/1",
    (b: MvEvalBundleV1) => b.protected_regions[0]!.box = [0, 0, 0, 1],
    (b: MvEvalBundleV1) => b.shots[0]!.end_ms = 30001,
  ]) {
    const bundle = structuredClone(reg.bundle);
    change(bundle);
    assert.throws(() => checkBundle(bundle));
  }
  reg.bundle.clean_video_sha256 = "7".repeat(64);
  assert.throws(() => checkReceipt(r, reg), /bundle_sha256/);
  bind(reg, r);
  assert.ok(checkReceipt(r, reg));
  reg.bundle.video_sha256 = "8".repeat(64);
  assert.throws(() => checkReceipt(r, reg), /digest/);
});

test("MV non-lyric boxes stay within 1920 × 1080 while lyric layout boxes pass out-of-canvas coords through to G06", () => {
  const b = MvEvalBundleV1.parse(goldenBundle);
  const layout = b.lyrics.layouts![0]!, frame = b.framing_targets[0]!;
  b.ui_regions.push([0, 0, 1920, 1080]);
  layout.plate = [0, 0, 1920, 1080];
  for (const box of [b.active_box, b.sync_anchors[0]!.marker_box, frame.target, frame.actual!,
    b.protected_regions[0]!.box, b.ui_regions[0]!, b.subject_refs[0]!.box]) {
    box.splice(0, 4, 600, 300, 1400, 800);
    assert.deepEqual(checkBundle(b), b);
    for (const invalid of [[1400, 300, 600, 800], [600, 800, 1400, 300], [600, 300, 600, 800],
      [600, 300, 1400, 300], [-1, 300, 1400, 800], [600, -1, 1400, 800],
      [600, 300, 1921, 800], [600, 300, 1400, 1081]]) {
      box.splice(0, 4, ...invalid);
      assert.throws(() => checkBundle(b), /box/);
    }
    box.splice(0, 4, 1919, 1079, 1920, 1080);
  }
  for (const lyricBox of [layout.glyphs[0]!, layout.plate]) {
    // Out-of-canvas lyric boxes are intentionally allowed to pass through so AVS G06 can compute overflow_px.
    for (const overflowed of [[-12, 300, 1400, 800], [600, -8, 1400, 800], [600, 300, 1960, 800], [600, 300, 1400, 1120]]) {
      lyricBox.splice(0, 4, ...overflowed);
      assert.deepEqual(checkBundle(b), b);
    }
    // Inverted or zero-area lyric boxes remain strictly rejected.
    for (const degenerate of [[1400, 300, 600, 800], [600, 800, 1400, 300], [600, 300, 600, 800], [600, 300, 1400, 300]]) {
      lyricBox.splice(0, 4, ...degenerate);
      assert.throws(() => checkBundle(b), /box/);
    }
    lyricBox.splice(0, 4, 600, 300, 1400, 800);
  }
  assert.deepEqual(checkBundle(b), b);
  frame.actual = null;
  b.lyrics.layouts = null;
  assert.deepEqual(checkBundle(b), b);
});

test("MV canonical bundle digest and protocol.manifest_sha256 match AVS calibration vector and golden fixtures", () => {
  const vector = {
    protocol: { label: "中文测试", n: 1.0, manifest_sha256: "f".repeat(64) },
    rows: [{ a: -0.0, b: 1.0, c: -2.0, d: 0.5, e: true, f: false, g: "副歌段落", z: 0.0 }],
  };
  const before = JSON.stringify(vector);
  assert.equal(
    computeMvEvalManifestSha256(vector),
    "d722d58fd89f3adb83500f4645593975bfdc855ab627dc5363d4bd9203f2369c",
  );
  // Must not mutate input object.
  assert.equal(JSON.stringify(vector), before);
  assert.throws(() => computeMvEvalManifestSha256({ protocol: { n: Number.NaN } }), /finite number/);
  assert.throws(() => computeMvEvalManifestSha256({ protocol: { n: Number.POSITIVE_INFINITY } }), /finite number/);
  assert.throws(() => computeMvEvalManifestSha256({ protocol: { n: Number.NEGATIVE_INFINITY } }), /finite number/);

  // Golden bundle and golden record must be self-consistent on protocol.manifest_sha256 and audit.bundle_sha256.
  const computedGoldenManifest = computeMvEvalManifestSha256(goldenBundle);
  assert.equal(goldenBundle.protocol.manifest_sha256, computedGoldenManifest);
  assert.equal(golden.protocol.manifest_sha256, computedGoldenManifest);

  const text = JSON.stringify(goldenBundle).replace('"alpha":1', '"alpha":1.0').replace('"plate_alpha":0', '"plate_alpha":0.0');
  assert.match(text, /"alpha":1\.0/);
  assert.match(text, /"plate_alpha":0\.0/);
  const bundle = checkBundle(parseExchange(text));
  assert.equal(canonical(bundle), canonical(goldenBundle));
  assert.equal(sha256Hex(canonical(bundle)), golden.audit.bundle_sha256);
});

test("MV G03 thresholds and G04 area review distinguish clear, blocked and pending evidence", () => {
  const { r, reg } = fixture();
  const g03 = r.l0.checks.find(c => c.id === "G03")!.observed;
  const g04 = r.l0.checks.find(c => c.id === "G04")!.observed;
  assert.deepEqual(g03, { unapproved_black_frames: 0, freeze_ms: 0, flash_glitches: 0 });
  assert.equal(g04.area_review, "clear");
  g03.freeze_ms = 799;
  assert.ok(checkReceipt(r, reg, 0));
  for (const [field, value] of [["unapproved_black_frames", 1], ["freeze_ms", 800], ["flash_glitches", 1]] as const) {
    g03[field] = value;
    assert.throws(() => checkReceipt(r, reg, 0), /G03/);
    g03[field] = 0;
  }
  for (const [area, result, exit] of [["blocked", "fail", 2], ["pending", "pending", 3]] as const) {
    g04.area_review = area;
    assert.throws(() => checkReceipt(r, reg, 0), /G04/);
    const f = fixture(1, 1, result);
    const observed = f.r.l0.checks.find(c => c.id === "G04")!.observed;
    observed.area_review = area;
    assert.ok(checkReceipt(f.r, f.reg, exit));
    observed.area_review = "unknown";
    assert.throws(() => checkReceipt(f.r, f.reg, exit), /G04/);
  }
});

test("MV A06 validates both 60-point boundaries and rejects missing or inflated sharpness on a complete receipt", () => {
  const { r, reg } = fixture(), l1 = r.l1!;
  const sharp = l1.atoms.find(a => a.id === "A06")!;
  sharp.normalized_0_100 = 60;
  const { Q, groups, cap } = offlineScore(l1.atoms);
  l1.groups = groups;
  l1.cap = cap;
  l1.offline_score = r.calibration.calibrated_score = Q;
  for (const value of [0.068, 0.26]) {
    sharp.raw_value = value;
    assert.ok(checkReceipt(r, reg, 0));
  }
  for (const value of [0.067, 0.261]) {
    sharp.raw_value = value;
    assert.throws(() => checkReceipt(r, reg, 0), /A06/);
  }
  sharp.raw_value = sharp.normalized_0_100 = null;
  sharp.missing_reason = "no framing target";
  assert.throws(() => checkReceipt(r, reg, 0), /coverage|record\/l1/);
});

test("MV A10 unreadable evidence requires exactly zero even for partial scores", () => {
  const { r, reg } = fixture(), l1 = r.l1!;
  const a10 = l1.atoms.find(a => a.id === "A10")!;
  a10.raw_value = { unreadable: true };
  a10.normalized_0_100 = 0;
  l1.groups!.L = 58;
  l1.offline_score = r.calibration.calibrated_score = 75.45;
  assert.deepEqual(checkReceipt(r, reg, 0), r);
  for (const invalid of [{ unreadable: false }, { unreadable: true, extra: 1 }]) {
    a10.raw_value = invalid;
    assert.equal(validateRecord(r), false);
    assert.throws(() => checkReceipt(r, reg, 0));
  }
  a10.raw_value = { unreadable: true };
  for (const score of [10, 1e-8]) {
    a10.normalized_0_100 = score;
    assert.throws(() => checkReceipt(r, reg, 0), /A10/);
  }
  l1.status = "partial";
  l1.offline_score = r.calibration.calibrated_score = null;
  assert.throws(() => checkReceipt(r, reg, 0), /A10/);
  a10.normalized_0_100 = 0;
  assert.ok(checkReceipt(r, reg, 0));
});

test("MV synthetic: raw atoms, BARS, seeded 15-edge BT bootstrap, Pareto", () => {
  const { Q, cap, groups } = offlineScore(golden.l1.atoms);
  const H = ownerScore(golden.l2.scores);
  assert.deepEqual({ Q, cap, H, groups }, { Q: 80.25, cap: 92, H: 77.5, groups: golden.l1.groups });
  const votes = [1, 0, 1, .5, 0, 1, 1, 0, .5, 0, 1, 0, .5, 1, 0];
  const edges = ring(10).map(([i, j], k) => ({ i, j, y: votes[k]! }));
  const bt = bradleyTerry(10, edges);
  const { score, ci95, rank, rank_ci95 } = bt.rows[0]!;
  assert.deepEqual({ score, ci95, rank, rank_ci95 }, { score: 70.20, ci95: [40.41, 70.81], rank: 1, rank_ci95: [1, 9] });
  assert.deepEqual(bradleyTerry(10, edges), bt);
  assert.equal(bt.differences.length, 45);
  console.log({ Q, H, BT: score, ci95, rank_ci95 });
  const points = ([[80,10,600],[78,12,650],[79,11,300]] as const).map(([H,cost,wall_s],i) => ({ H, cost, wall_s, sample_id: String(i) }));
  assert.deepEqual(pareto(points, points[2]!), { d2: ["0"], d3: [] });
  assert.deepEqual(pareto(points, points[1]!), { d2: ["0", "2"], d3: ["0", "2"] });
});

test("MV HTTP authorization, append-only replay across restart, no writes on conflicts", async t => {
  const h = await harness(t), f = fixture();
  for (const op of ["seal_review", "seal_pair", "materialize_snapshot", "record_owner_decision"]) {
    await h.post(op, {}, 403, randomUUID(), {});
    await h.post(op, {}, 403, randomUUID(), { "x-acp-human-token": randomUUID() });
  }
  for (const path of ["get_blind_item", "snapshot/x", "preview/x"]) for (const method of ["GET", "HEAD"] as const)
    assert.equal((await h.app.inject({ method, url: "/mv-eval/" + path })).statusCode, 403);
  await h.post("register_sample", {}, 403, randomUUID(), { host: "foreign.invalid" });
  await h.post("register_sample", {}, 403, randomUUID(), { "sec-fetch-site": "cross-site" });
  const receipt = await h.register(f, "first");
  assert.equal(receipt.payload_hash, sha256Hex(canonical(f.reg)));
  await h.reopen();
  const changes = () => h.db.prepare("SELECT total_changes() AS n").get()!.n;
  const before = changes();
  assert.deepEqual(await h.post("register_sample", f.reg, 200, "first"), receipt);
  await h.post("register_sample", { ...f.reg, batch_size: 2 }, 409, "first");
  await h.post("register_sample", f.reg, 409, "other", {}, "0".repeat(64));
  await h.post("submit_qc_receipt", f.reg, 409, "first");
  await h.post("register_sample", { ...f.reg, artifact_sha256: "1".repeat(64) }, 409);
  assert.equal(changes(), before);
  for (const sql of ["DELETE FROM mv_eval_events", "UPDATE mv_eval_events SET payload='{}'",
    "INSERT OR REPLACE INTO mv_eval_events SELECT * FROM mv_eval_events"]) assert.throws(() => h.db.exec(sql));
  await h.submit({ ...f.r, l2: golden.l2 }, 422);
  await h.submit({ ...f.r, owner_decision: "approve" } as MvEvalRecordV1, 400);
  await h.submit(f.r);
  const item = await h.get();
  assert.deepEqual(Object.keys(item).sort(), ["blind_id", "session_id", "stage"]);
  await h.get("snapshot/first", 409);
  await h.post("materialize_snapshot", { session_id: item.session_id, calibration_version: "cal.1.0.0" }, 409);
  await h.post("seal_review", review(item.blind_id, [{ id: "TXT02", start_ms: 10, end_ms: 31000 }]), 422);
  const vote = review(item.blind_id, [{ id: "SEQ03", start_ms: 18000, end_ms: 22000 }]);
  const res = await h.post("seal_review", vote, 200, "vote");
  assert.deepEqual(await h.post("seal_review", vote, 200, "vote"), res);
  await h.post("seal_review", vote, 409);
  const snap = await h.reveal();
  assert.ok(!JSON.stringify(snap).includes("private-note"));
  const decision = { snapshot_id: snap.snapshot_id, sample_id: f.r.task.sample_id, artifact_sha256: f.reg.artifact_sha256, decision: "approve" };
  await h.post("record_owner_decision", decision, 409);
  await h.post("record_owner_decision", { ...decision, decision: "rework" });
  await h.reopen();
  assert.deepEqual((await h.get("snapshot/" + snap.snapshot_id)).snapshot, snap);
  h.db.exec("UPDATE mv_eval_batches SET state=json_set(state, '$.samples[0].decision', 'approve')");
  await h.get("snapshot/" + snap.snapshot_id, 409);
});

test("MV public registration cannot opt into matrix A09 retries or replace its first L0 pass", async t => {
  const h = await harness(t), first = fixture(), next = fixture(1, 1, "pass", "next");
  assert.equal(first.r.l1!.atoms.find(a => a.id === "A09")!.raw_value, 4);
  await h.post("register_sample", { ...first.reg, matrix_batch_id: "external" }, 400);
  await h.register(first);
  await h.submit(first.r);
  Object.assign(next.r.task, { batch_id: first.r.task.batch_id, prior_sample_id: first.r.task.sample_id, attempt: 2 });
  next.r.efficiency.attempts[0]!.id = "next";
  next.r.efficiency.attempts.unshift(first.r.efficiency.attempts[0]!);
  bind(next.reg, next.r);
  const rejected = await h.post("register_sample", next.reg, 409);
  assert.match(rejected.message, /first pass locked/);
  assert.equal((await h.get()).stage, "review");
});

test("MV new revision gets a fresh blind ID, unsealed votes and a digest-bound owner signature", async t => {
  const h = await harness(t), f = fixture(), g = fixture(1, 1, "pass", "b2");
  await h.register(f); await h.submit(f.r);
  const item = await h.get();
  await h.post("seal_review", review(item.blind_id));
  const old = await h.reveal();
  Object.assign(g.r.task, { prior_sample_id: f.r.task.sample_id, attempt: 2 });
  g.r.efficiency.reworked = true;
  g.r.efficiency.attempts[0]!.id = "next";
  g.r.efficiency.attempts.unshift(f.r.efficiency.attempts[0]!);
  g.r.efficiency.total_cost = 20; g.r.efficiency.cost_per_s = 20 / 30;
  bind(g.reg, g.r);
  await h.register(g); await h.submit(g.r);
  const next = await h.get();
  assert.equal(next.stage, "review");
  assert.notEqual(next.blind_id, item.blind_id);
  await h.get("snapshot/" + old.snapshot_id, 409);
  await h.post("seal_review", review(item.blind_id), 409);
  await h.post("seal_review", review(next.blind_id));
  const current = await h.reveal();
  const sign = { sample_id: g.r.task.sample_id, artifact_sha256: g.reg.artifact_sha256, snapshot_id: current.snapshot_id, decision: "approve" };
  await h.post("record_owner_decision", { ...sign, artifact_sha256: f.reg.artifact_sha256 }, 409);
  await h.post("record_owner_decision", { ...sign, sample_id: f.r.task.sample_id, snapshot_id: old.snapshot_id, artifact_sha256: f.reg.artifact_sha256 }, 409);
  writeFileSync(join(h.root, g.reg.video), "tampered");
  await h.post("record_owner_decision", sign, 422);
  writeFileSync(join(h.root, g.reg.video), g.bytes);
  const signed = await h.post("record_owner_decision", sign, 200, "owner");
  assert.equal(signed.deliverable, true);
  assert.deepEqual(await h.post("record_owner_decision", sign, 200, "owner"), signed);
  assert.deepEqual((await h.get("snapshot/" + old.snapshot_id)).snapshot, old);
  assert.equal(h.db.prepare("SELECT count(*) AS n FROM mv_eval_events WHERE operation LIKE '%publish%'").get()!.n, 0);
});

test("MV blind 10 × 3, no double voting, all draws and missing cost degrade safely", async t => {
  const h = await harness(t);
  for (let n = 1; n <= 10; n++) {
    const f = fixture(n, 10);
    f.r.efficiency.total_cost = f.r.efficiency.cost_per_s = null;
    f.r.efficiency.missing_reason = "unknown";
    f.r.efficiency.attempts[0]!.generation = null;
    bind(f.reg, f.r);
    await h.register(f); await h.submit(f.r);
  }
  for (let k = 0; k < 10; k++) await h.post("seal_review", review((await h.get()).blind_id));
  const graph = new Map<string, Set<string>>();
  const leftCounts = new Map<string, number>();
  let leftFirst = 0;
  for (let k = 0; k < 15; k++) {
    const { stage, first, second, pair_id, session_id, ...safe } = await h.get();
    assert.equal(stage, "pair");
    const left = safe.first_side === "left" ? first : second;
    if (left === first) leftFirst++;
    leftCounts.set(left, (leftCounts.get(left) ?? 0) + 1);
    assert.deepEqual(Object.keys(safe).sort(), ["first_side", "number", "total"]);
    await h.post("materialize_snapshot", { session_id, calibration_version: "cal.1.0.0" }, 409);
    for (const [a, b] of [[first, second], [second, first]]) {
      if (!graph.has(a)) graph.set(a, new Set());
      graph.get(a)!.add(b);
    }
    const vote = { pair_id, choice: k % 2 ? "tie" : "both_bad", elapsed_s: 70, recognized: false };
    await h.post("seal_pair", vote);
    await h.post("seal_pair", vote, 409);
  }
  assert.equal(graph.size, 10);
  assert.ok([7, 8].includes(leftFirst));
  assert.equal(leftCounts.size, 10);
  for (const count of leftCounts.values()) assert.ok([1, 2].includes(count));
  for (const opponents of graph.values()) assert.equal(opponents.size, 3);
  const snap = await h.reveal();
  assert.deepEqual(snap.warnings, ["all_ties", "missing_cost"]);
  for (const p of snap.rows) {
    assert.equal(p.frontier, null); assert.equal(p.bt.rank_ci95, null);
    assert.equal(p.H, 77.5); assert.equal(p.delta, -2.75);
  }
});

test("MV skipped edges are replaced, disconnected graph cannot yield an overall rank", async t => {
  const h = await harness(t);
  for (let n = 1; n <= 6; n++) {
    const f = fixture(n, 6);
    await h.register(f); await h.submit(f.r);
  }
  for (let k = 0; k < 6; k++) await h.post("seal_review", review((await h.get()).blind_id));
  for (let k = 0; k < 15; k++) await h.post("seal_pair", { pair_id: (await h.get()).pair_id, choice: "skip", elapsed_s: 70, recognized: false });
  const snap = await h.reveal();
  assert.ok(snap.warnings.includes("disconnected"));
  assert.ok(snap.rows.every((p: any) => p.bt.score === null && p.bt.rank === null));
});

test("MV snapshot reconstructs the seeded reference despite shuffled playback and left/right; unknown cost keeps H and BT", async t => {
  const h = await harness(t);
  for (let n = 1; n <= 10; n++) {
    const f = fixture(n, 10);
    f.r.efficiency.total_cost = f.r.efficiency.cost_per_s = null;
    f.r.efficiency.missing_reason = "unknown";
    f.r.efficiency.attempts[0]!.generation = null;
    bind(f.reg, f.r);
    await h.register(f); await h.submit(f.r);
  }
  for (let k = 0; k < 10; k++) await h.post("seal_review", review((await h.get()).blind_id));
  // Only the test oracle reads the private mapping. The HTTP client submits
  // individual left/right choices without ever providing graph nodes or y.
  const pairs: { i: number; j: number; left: number; pair_id: string }[] =
    JSON.parse(String(h.db.prepare("SELECT state FROM mv_eval_batches").get()!.state)).pairs;
  const votes = [1, 0, 1, .5, 0, 1, 1, 0, .5, 0, 1, 0, .5, 1, 0];
  for (const p of pairs) {
    const y = votes[ring(10).findIndex(([i, j]) => p.i === i && p.j === j)];
    assert.equal((await h.get()).pair_id, p.pair_id);
    const choice = y === .5 ? "tie" : (y === 1) === (p.left === p.i) ? "left" : "right";
    await h.post("seal_pair", { pair_id: p.pair_id, choice, elapsed_s: 75, recognized: false });
  }
  const snap = await h.reveal();
  assert.deepEqual(snap.warnings, ["missing_cost"]);
  const leader = snap.rows[0];
  assert.equal(leader.frontier, null);
  assert.equal(leader.H, 77.5);
  assert.equal(leader.bt.node, 0);
  assert.equal(leader.bt.score, 70.2);
  assert.deepEqual(leader.bt.ci95, [40.41, 70.81]);
  assert.deepEqual(leader.bt.rank_ci95, [1, 9]);
});

test("MV never mixes cohorts and holds downstream decisions until pending evidence resolves", async t => {
  const h = await harness(t), a = fixture(1, 2, "pending"), b = fixture(2, 2);
  await h.register(a); await h.submit(a.r);
  assert.equal((await h.get()).stage, "waiting");
  for (const change of [
    (reg: MvRegistration) => reg.bundle.protocol.protocol_version = "MV24-SDR-v1",
    (reg: MvRegistration) => reg.bundle.reference_audio.sha256 = "9".repeat(64),
    (reg: MvRegistration) => reg.bundle.synthetic = true,
    (reg: MvRegistration) => reg.bundle.efficiency_input.currency = "EUR",
  ]) {
    const reg = structuredClone(b.reg);
    change(reg);
    await h.post("register_sample", reg, 409);
  }
  const complete = fixture(1, 2);
  complete.r.record_id += "-complete";
  await h.submit(complete.r);
  await h.register(b); await h.submit(b.r);
  assert.equal((await h.get()).stage, "review");
  await h.submit(a.r, 409);
});

for (const [result, exitCode] of [["pass", 0], ["fail", 2], ["pending", 3]] as const) {
  test("MV offline CLI fixture, bound exit " + exitCode + ", L0 " + result, async t => {
    let runs = 0;
    const f = fixture(1, 1, result);
    const h = await harness(t, async ({ args, env }) => {
      runs++;
      assert.deepEqual(args.slice(0, 5), ["-B", "-m", "avs", "mv-eval", "--workspace"]);
      assert.deepEqual(args.slice(6).filter((_, i) => i % 2 === 0), ["--bundle", "--video", "--out"]);
      assert.deepEqual(JSON.parse(readFileSync(join(args[5]!, args[7]!), "utf8")), f.reg.bundle);
      assert.equal(env.HF_HUB_OFFLINE, "1");
      writeFileSync(join(args[5]!, args[11]!), JSON.stringify(f.r));
      return { exitCode, stdout: "", stderr: "" };
    });
    await h.register(f);
    assert.throws(() => checkReceipt(f.r, f.reg, exitCode === 0 ? 2 : 0));
    const send = () => h.post("submit_qc_receipt", { sample_id: f.r.task.sample_id, run: true }, 200, "run", {});
    const [a, b] = await Promise.all([send(), send()]);
    assert.deepEqual(a, b);
    assert.equal(runs, 1);
    if (exitCode) {
      const snap = await h.reveal();
      assert.equal(snap.rows.length, 0);
      await h.post("record_owner_decision", { snapshot_id: snap.snapshot_id,
        sample_id: f.r.task.sample_id, artifact_sha256: f.reg.artifact_sha256, decision: "approve" }, 409);
    }
  });
}

test("MV G08 exit 2 quarantines a 29s clip with an event covering the full 30s target", async t => {
  const f = fixture(), { r, reg } = f;
  assert.ok(r.artifact && "duration_ms" in r.artifact);
  assert.equal(reg.bundle.protocol.target_duration_ms, 30000);
  r.artifact.duration_ms = r.artifact.audio_duration_ms = 29000;
  r.efficiency.first_pass = false;
  r.efficiency.attempts[0]!.l0 = "fail";
  r.efficiency.cost_per_s = 10 / 29;
  bind(reg, r);
  const gate = r.l0.checks.find(c => c.id === "G08")!;
  gate.result = r.l0.result = "fail";
  gate.action = r.l0.action = "whole_fail";
  gate.error_codes = ["E_DURATION"];
  gate.observed = { frames: 870, max_pts_error_ticks: 0, duration_delta_ms: -1000, spec_match: false };
  r.l0.events = [{ id: "short", check_id: "G08", code: "E_DURATION", start_ms: 0, end_ms: 30000,
    scope: "video", asset_id: "all", value: 29000, threshold: 30000, unit: "ms", evidence_id: gate.evidence_id,
    disposition: "open", exception_id: null }];
  r.attribution = [{ source: "l0", ref: "G08", event_id: "short", asset_id: "all", start_ms: 0, end_ms: 30000,
    priority: 1, action: "whole_fail" }];
  const h = await harness(t, async ({ args }) => {
    writeFileSync(join(args[5]!, args[11]!), JSON.stringify(r));
    return { exitCode: 2, stdout: "", stderr: "" };
  });
  await h.register(f);
  const over = structuredClone(r);
  over.l0.events[0]!.end_ms = 30001;
  assert.match((await h.submit(over, 422)).message, /event range/);
  assert.equal(h.db.prepare("SELECT COUNT(*) AS n FROM mv_eval_qc").get()!.n, 0);
  assert.throws(() => checkReceipt(r, reg, 0), /AVS exit/);
  await h.post("submit_qc_receipt", { sample_id: r.task.sample_id, run: true }, 200, "short", {});
  assert.equal(h.db.prepare("SELECT COUNT(*) AS n FROM mv_eval_qc").get()!.n, 1);
  await h.reopen();
  const snap = await h.reveal();
  assert.deepEqual(snap.rows, []);
  assert.equal(snap.counts.returned, 1);
  assert.deepEqual(snap.exceptions[0].events, r.l0.events);
  assert.deepEqual(snap.exceptions[0].attribution, r.attribution);
  const decision = { snapshot_id: snap.snapshot_id, sample_id: r.task.sample_id, artifact_sha256: reg.artifact_sha256, decision: "approve" };
  assert.match((await h.post("record_owner_decision", decision, 409)).message, /L0/);
});

test("MV event bounds include the actual duration of longer artifacts and reject zero-length or reversed spans", () => {
  const { reg, r } = fixture(1, 1, "fail"), event = r.l0.events[0]!;
  assert.ok(r.artifact && "duration_ms" in r.artifact);
  r.artifact.duration_ms = 31000;
  r.efficiency.cost_per_s = 10 / 31;
  bind(reg, r);
  event.end_ms = 31000;
  assert.ok(checkReceipt(r, reg, 2));
  event.start_ms = 31000;
  assert.throws(() => checkReceipt(r, reg, 2), /event range/);
  event.start_ms = 30999;
  assert.ok(checkReceipt(r, reg, 2));
  event.start_ms = 31000;
  event.end_ms = 30999;
  assert.throws(() => checkReceipt(r, reg, 2), /event range/);
  event.end_ms = 31001;
  assert.throws(() => checkReceipt(r, reg, 2), /event range/);
});

test("MV CLI reads receipts over 1 MiB through exactly 4 MiB and refuses the next byte", async t => {
  const mib = 1024 * 1024;
  let bytes = 4 * mib + 1;
  const h = await harness(t, async ({ args }) => {
    const json = JSON.stringify(f.r);
    writeFileSync(join(args[5]!, args[11]!), json + " ".repeat(bytes - Buffer.byteLength(json)));
    return { exitCode: 0, stdout: "", stderr: "" };
  });
  let f = fixture(1, 2);
  const submit = (status: number) => h.post("submit_qc_receipt", { sample_id: f.r.task.sample_id, run: true }, status);
  await h.register(f);
  assert.match((await submit(422)).message, /AVS out/);
  assert.equal(h.db.prepare("SELECT COUNT(*) AS n FROM mv_eval_qc").get()!.n, 0);
  bytes = 4 * mib;
  await submit(200);
  f = fixture(2, 2);
  await h.register(f);
  bytes = mib + 1;
  await submit(200);
  assert.equal(h.db.prepare("SELECT COUNT(*) AS n FROM mv_eval_qc").get()!.n, 2);
});

test("MV CLI exit 1 rejects even an existing pass file without appending a receipt and redacts Authorization Basic/Bearer/Digest/Token payloads", async t => {
  const f = fixture();
  const stderr = "auth failed Authorization: Basic dXNlcjpwYXNz Bearer b3R0ZXJfdG9rZW4 Digest ZGlnZXN0X3NlY3JldA Token dG9rZW5fc2VjcmV0 "
    + "Authorization: Basic dXNlcjpzZWNyZXQ= Basic c2VjcmV0X3Rva2Vu";
  const h = await harness(t, async ({ args }) => {
    writeFileSync(join(args[5]!, args[11]!), JSON.stringify(f.r));
    return { exitCode: 1, stdout: "", stderr };
  });
  await h.register(f);
  const redactedDirect = redactAndTruncateDiagnostic(stderr);
  const err = await h.post("submit_qc_receipt", { sample_id: f.r.task.sample_id, run: true }, 502);
  for (const secret of ["dXNlcjpwYXNz", "b3R0ZXJfdG9rZW4", "ZGlnZXN0X3NlY3JldA", "dG9rZW5fc2VjcmV0", "dXNlcjpzZWNyZXQ=", "c2VjcmV0X3Rva2Vu"]) {
    assert.equal(redactedDirect.includes(secret), false, `payload ${secret} must be redacted by redactAndTruncateDiagnostic: ${redactedDirect}`);
    assert.equal(err.message.includes(secret), false, `payload ${secret} must be redacted from error.message: ${err.message}`);
  }
  assert.ok(redactedDirect.includes("Authorization: [REDACTED] Bearer [REDACTED] Digest [REDACTED] Token [REDACTED]"), redactedDirect);
  assert.ok(redactedDirect.includes("Basic [REDACTED]"), redactedDirect);
  assert.equal(redactAndTruncateDiagnostic(redactedDirect), redactedDirect, "redaction must be idempotent");
  assert.equal(h.db.prepare("SELECT COUNT(*) AS n FROM mv_eval_qc").get()!.n, 0);
  assert.equal((await h.get()).stage, "waiting");
});

test("MV partial AVS evidence stays quarantined, preserves attribution and uses the registered digest", async t => {
  const h = await harness(t);
  for (const [n, result] of [[1, "fail"], [2, "pending"]] as const) {
    const f = fixture(n, 2, result);
    f.reg.bundle.task.mode = "B";
    bind(f.reg, f.r);
    const r = f.r;
    r.artifact = n === 1 ? { sha256: f.reg.artifact_sha256, missing_reason: "decode" } : null;
    r.l1 = null;
    r.calibration.calibrated_score = null;
    r.audit.tools = { evaluator: "test.1" };
    assert.equal(validateRecord(r), false);
    r.audit.missing_reason = "missing evidence";
    if (result === "fail") {
      r.l0.action = r.l0.checks[4]!.action = "rework";
      r.attribution = [{ source: "l0", ref: "G04", event_id: "e1", asset_id: "all",
        start_ms: 0, end_ms: 1000, priority: 1, action: "rework" }];
    }
    assert.deepEqual(checkReceipt(r, f.reg, n === 1 ? 2 : 3), r);
    await h.register(f);
    await h.submit(r);
  }
  const snapshot = await h.reveal();
  assert.equal(snapshot.rows.length, 0);
  assert.deepEqual(snapshot.counts, { pending: 1, returned: 0, rework: 1 });
  assert.equal(snapshot.exceptions[0].attribution[0].event_id, "e1");
  assert.equal(snapshot.exceptions[1].artifact_sha256, fixture(2, 2).reg.artifact_sha256);
});

test("MV CLI refuses symlinked reference audio and clean video before execution", async t => {
  let runs = 0;
  const h = await harness(t, async () => {
    runs++;
    return { exitCode: 1, stdout: "", stderr: "" };
  });
  for (const n of [1, 2]) {
    const f = fixture(n, 2);
    const link = "input-" + n;
    symlinkSync("invalid", join(h.root, link));
    if (n === 1) f.reg.bundle.reference_audio.relpath = link;
    else f.reg.bundle.clean_video_relpath = link;
    await h.register(f);
    await h.post("submit_qc_receipt", { sample_id: f.r.task.sample_id, run: true }, 422);
  }
  assert.equal(runs, 0);
});

test("MV workspace paths, emergency stop and no unsafe preview", async t => {
  const h = await harness(t), f = fixture();
  for (const video of ["../v.mp4", "/v.mp4", "https://invalid.example/video", "bad\\path"]) {
    await h.post("register_sample", { ...f.reg, video }, 400);
  }
  symlinkSync("invalid", join(h.root, "escape.mp4"));
  await h.post("register_sample", { ...f.reg, video: "escape.mp4" }, 422);
  await h.register(f); await h.submit(f.r);
  const { blind_id } = await h.get();
  await h.post("seal_review", { blind_id, stop_ms: 1800 });
  await h.get("preview/" + blind_id, 404);
  const snap = await h.reveal();
  assert.equal(snap.rows.length, 0); assert.equal(snap.counts.returned, 1);
});

test("MV HTTP routes reject workspace overrides, traversal segments, and nested subpath symlinks", async t => {
  let runs = 0;
  const h = await harness(t, async () => {
    runs++;
    return { exitCode: 1, stdout: "", stderr: "" };
  });
  const f = fixture(1, 2);
  const sibling = mkdtempSync(join(tmpdir(), "mv-eval-sibling-"));
  t.after(() => rmSync(sibling, { recursive: true, force: true }));
  writeFileSync(join(sibling, "secret.mp4"), f.bytes);

  await h.post("register_sample", { ...f.reg, workspace: sibling }, 400);
  for (const video of ["sub/../v.mp4", "sub/./v.mp4", "C:/v.mp4", "sub\\..\\v.mp4", "sub/\0v.mp4", join(sibling, "secret.mp4")]) {
    await h.post("register_sample", { ...f.reg, video }, 400);
  }
  mkdirSync(join(h.root, "nested"), { recursive: true });
  symlinkSync(sibling, join(h.root, "nested/link"));
  await h.post("register_sample", { ...f.reg, video: "nested/link/secret.mp4" }, 422);

  const symAudio = fixture(1, 2);
  symAudio.reg.bundle.reference_audio.relpath = "nested/link/secret.mp4";
  await h.register(symAudio);
  await h.post("submit_qc_receipt", { sample_id: symAudio.r.task.sample_id, run: true }, 422);
  assert.equal(runs, 0);

  const nestedOk = fixture(2, 2);
  nestedOk.reg.video = "nested/clip.mp4";
  writeFileSync(join(h.root, nestedOk.reg.video), nestedOk.bytes);
  await h.post("register_sample", nestedOk.reg, 200, randomUUID(), {});
});

test("MV remux strips original tags and supports seeking", { skip: spawnSync("ffmpeg", ["-version"]).status !== 0 }, async t => {
  const h = await harness(t), f = fixture();
  const file = join(h.root, f.reg.video);
  execFileSync("ffmpeg", ["-nostdin", "-v", "error", "-f", "lavfi", "-i", "color=size=64x64:duration=1",
    "-f", "lavfi", "-i", "anullsrc", "-t", "1", "-c:v", "libx264", "-c:a", "aac", "-metadata", "title=SECRET_SOURCE", file]);
  f.bytes = readFileSync(file);
  f.reg.artifact_sha256 = f.r.artifact!.sha256 = sha256Hex(f.bytes);
  bind(f.reg, f.r);
  await h.register(f); await h.submit(f.r);
  const url = "/mv-eval/preview/" + (await h.get()).blind_id;
  const response = await h.app.inject({ method: "GET", url, headers: human });
  assert.equal(response.statusCode, 200, response.body.slice(0, 100));
  assert.ok(f.bytes.includes("SECRET_SOURCE") && !response.rawPayload.includes("SECRET_SOURCE"));
  const range = await h.app.inject({ method: "GET", url, headers: { ...human, range: "bytes=0-31" } });
  assert.equal(range.statusCode, 206);
  assert.equal(range.rawPayload.length, 32);
});
