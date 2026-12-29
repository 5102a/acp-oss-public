import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, symlinkSync } from "node:fs";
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
import { OfflineMv } from "../src/features/mv-eval/offline.ts";
import { canonical, checkBundle, checkReceipt, parseExchange, validateBundle, validateRecord } from "../src/features/mv-eval/validation.ts";
import { registerMvEvalRoutes } from "../src/features/mv-eval/routes.ts";
import { sha256Hex } from "../src/features/video/execution/avs-workspace.ts";
import type { AvsCliExecutor } from "../src/features/video/execution/avs-offline-adapter.ts";

const golden = JSON.parse(readFileSync(new URL("./fixtures/avs-v1/golden_mv_eval_record.v1.json", import.meta.url), "utf8"));
const goldenBundle = JSON.parse(readFileSync(new URL("./fixtures/avs-v1/golden_mv_eval_bundle.v1.json", import.meta.url), "utf8"));
const token = randomUUID();
const human = { "x-acp-human-token": token };

function fixture(n = 1, size = 1, result: "pass" | "fail" | "pending" = "pass", batch = "b1") {
  const r = MvEvalRecordV1.parse(golden);
  const suffix = batch + "-" + n;
  const bytes = Buffer.from("fixture-" + suffix);
  r.record_id = "rec-" + suffix;
  r.synthetic = false;
  Object.assign(r.task, { id: "task-" + n, sample_id: "sample-" + suffix, attempt: 1, batch_id: batch,
    direction_id: "D" + String(n).padStart(2, "0"), prior_sample_id: null });
  r.artifact.sha256 = sha256Hex(bytes);
  r.l2 = null;
  r.ranking = null;
  // The golden tariff indicators describe its second attempt. These isolated
  // single-attempt cases only carry the effect atoms and raw cost ledger.
  r.l1.atoms = r.l1.atoms.filter(a => !a.id.startsWith("E"));
  r.attribution = r.attribution.filter(item => item.source !== "owner");
  r.audit = { started_at: r.audit.started_at, qc_at: r.audit.qc_at, supersedes_id: null };
  Object.assign(r.efficiency, { first_pass: result === "pass", reworked: false,
    attempts: [{ id: "run", generation: 6, render: 2, delivery: 1, other: 1, l0: result }] });
  if (result !== "pass") {
    const check = r.l0.checks[4]!;
    const fail = result === "fail";
    check.result = fail ? "fail" : null;
    check.action = fail ? "whole_mv_fail" : "hold";
    check.error_codes = [fail ? "E_FLASH_RISK" : "E_EVIDENCE"];
    Object.assign(r.l0, { status: fail ? "complete" : "pending", result: check.result, action: check.action });
    if (fail) {
      check.observed.max_red_per_s = 4;
      r.l0.events.push({ id: "e1", check_id: "G04", code: "E_FLASH_RISK", start_ms: 0, end_ms: 1000,
        scope: "video", asset_id: "all", value: 4, threshold: 3, unit: "Hz", evidence_id: "ev",
        disposition: "open", exception_id: null });
    }
  }
  const box = { id: "region", start_ms: 0, end_ms: 30000, x: .1, y: .1, width: .3, height: .3 };
  const reg: MvRegistration = {
    artifact_sha256: r.artifact.sha256, batch_size: size, video: suffix + ".mp4",
    bundle: { schema_version: "mv_eval_bundle.v1", synthetic: r.synthetic, task: r.task, protocol: r.protocol,
      master: { sha256: "1".repeat(64), sample_rate_hz: 48000, start_sample: 0, end_sample: 1440000 },
      beats: Array.from({ length: 6 }, (_, i) => ({ id: "beat-" + i, sample: 48000 * (i + 1), target: "cut",
        required: true, offset_ms: 0, climax: false })),
      lyrics: [{ id: "line", start_ms: 0, end_ms: 2000, text: "测试" }],
      target_boxes: [box], protected_regions: [box], exceptions: [], efficiency: r.efficiency },
  };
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
  assert.ok(validateRecord(golden));
  assert.deepEqual(MvEvalRecordV1.parse(golden), golden);
  assert.deepEqual(checkBundle(goldenBundle), goldenBundle);
  for (const schema of [MvEvalBundleV1, MvEvalRecordV1]) {
    const file = new URL("../../contract/schemas/" + schema.shape.schema_version.value + ".schema.json", import.meta.url);
    const generated = schema.toJSONSchema({ target: "draft-2020-12", reused: "ref" });
    assert.equal(JSON.stringify(generated, null, 2) + "\n", readFileSync(file, "utf8"));
  }
  const machine = structuredClone(golden);
  machine.l2 = machine.ranking = null;
  machine.audit = { started_at: golden.audit.started_at, qc_at: golden.audit.qc_at, supersedes_id: null };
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
    (v: MvEvalRecordV1) => v.l1.coverage_min = .79999,
    (v: MvEvalRecordV1) => v.l1.atoms.shift(),
    (v: MvEvalRecordV1) => v.l1.atoms[1]!.raw_value = .6,
    (v: MvEvalRecordV1) => v.l1.offline_score = 100,
    (v: MvEvalRecordV1) => v.protocol.manifest_sha256 = "d".repeat(64),
    (v: MvEvalRecordV1) => v.artifact.sha256 = "f".repeat(64),
    (v: MvEvalRecordV1) => v.protocol.protocol_version = "MV24-SDR-v1",
    (v: MvEvalRecordV1) => v.artifact.video.fps = "24/1",
    (v: MvEvalRecordV1) => v.l2 = golden.l2,
    (v: MvEvalRecordV1) => v.l1.vlm.enabled = true as never,
  ]) {
    const v = structuredClone(r);
    change(v);
    assert.throws(() => checkReceipt(v, reg));
  }
  r.protocol.protocol_version = "MV24-SDR-v1";
  r.artifact.video.fps = "24/1";
  r.l0.checks[8]!.observed.frames = 720;
  assert.ok(checkReceipt(r, reg));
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
  const points = [[80,10,600],[78,12,650],[79,11,300]].map(([H,cost,wall_s],i) => ({ H, cost, wall_s, sample_id: String(i) }));
  assert.deepEqual(pareto(points, points[2]!), { d2: ["0"], d3: [] });
  assert.deepEqual(pareto(points, points[1]!), { d2: ["0", "2"], d3: ["0", "2"] });
});

test("MV HTTP authorization, append-only replay across restart, no writes on conflicts", async t => {
  const h = await harness(t), f = fixture();
  for (const op of ["seal_review", "seal_pair", "materialize_snapshot", "record_owner_decision"]) {
    for (const headers of [{}, { "x-acp-human-token": randomUUID() }]) await h.post(op, {}, 403, randomUUID(), headers);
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
    (reg: MvRegistration) => reg.bundle.master.sha256 = "9".repeat(64),
    (reg: MvRegistration) => reg.bundle.synthetic = true,
    (reg: MvRegistration) => reg.bundle.efficiency.currency = "EUR",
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

test("MV remux strips original tags and supports seeking", { skip: spawnSync("ffmpeg", ["-version"]).status !== 0 }, async t => {
  const h = await harness(t), f = fixture();
  const file = join(h.root, f.reg.video);
  execFileSync("ffmpeg", ["-nostdin", "-v", "error", "-f", "lavfi", "-i", "color=size=64x64:duration=1",
    "-f", "lavfi", "-i", "anullsrc", "-t", "1", "-c:v", "libx264", "-c:a", "aac", "-metadata", "title=SECRET_SOURCE", file]);
  f.bytes = readFileSync(file);
  f.reg.artifact_sha256 = f.r.artifact.sha256 = sha256Hex(f.bytes);
  await h.register(f); await h.submit(f.r);
  const url = "/mv-eval/preview/" + (await h.get()).blind_id;
  const response = await h.app.inject({ method: "GET", url, headers: human });
  assert.equal(response.statusCode, 200, response.body.slice(0, 100));
  assert.ok(f.bytes.includes("SECRET_SOURCE") && !response.rawPayload.includes("SECRET_SOURCE"));
  const range = await h.app.inject({ method: "GET", url, headers: { ...human, range: "bytes=0-31" } });
  assert.equal(range.statusCode, 206);
  assert.equal(range.rawPayload.length, 32);
});
