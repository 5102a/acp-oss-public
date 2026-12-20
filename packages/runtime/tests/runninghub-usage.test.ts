import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import Fastify from "fastify";
import { RUNNINGHUB_RATE_EPOCHS, RunningHubBalance, RunningHubUsage } from "@acp/contract";
import { chargeOf, coinsAtCurrentRates, estimateCoins, matchesCard, rateEpochAt, receiptFacts } from "../src/execution/runninghub-rates.ts";
import { readCoinHistory, medianCoinsOfWorkflow } from "../src/execution/coin-history.ts";
import { RunningHubUsageService, purposeOfNode } from "../src/system/runninghub-usage-service.ts";
import { registerRunningHubUsageRoutes } from "../src/system/routes/runninghub-usage.ts";
import { RunningHubBalanceService } from "../src/system/routes/balance.ts";

/**
 * RunningHub billing (docs/product-spec.md 5.4): ceil(rate × run seconds) per tier, epochs of rates (2026-11-03 price change), estimates at today's prices,
 * cn points never counted as 0 coins, and the per-workload tier priority (efficiency first, then the cheapest). Real SQLite, no provider.
 */
const OLD = "2026-10-31T04:00:00.000Z", NEW = "2026-11-03T15:30:00.000Z";
const receipt = (o: { coins: number | string; seconds?: number | string; tier?: string; at?: string; site?: "cn" | "international"; workflow?: string }) => ({
  runninghub_workflow_id: o.workflow ?? "wf1", runninghub_site: { region: o.site ?? "international" }, completed_at: o.at ?? NEW, ...(o.tier ? { instance_type: o.tier } : {}),
  output_files: [{ consumeCoins: o.coins, ...(o.seconds === undefined ? {} : { taskCostTime: o.seconds }) }],
});

test("the rate card: two epochs split at 2026-11-03 Beijing time; every amount is ceil(rate × seconds) without float noise", () => {
  assert.equal(rateEpochAt(OLD).id, "rh-rates-2026-10"); assert.equal(rateEpochAt(NEW).id, "rh-rates-20261103"); assert.equal(rateEpochAt(null).id, RUNNINGHUB_RATE_EPOCHS.at(-1)!.id);
  assert.equal(rateEpochAt("2026-11-02T15:59:59.000Z").id, "rh-rates-2026-10"); assert.equal(rateEpochAt("2026-11-02T16:00:00.000Z").id, "rh-rates-20261103");
  assert.deepEqual(RUNNINGHUB_RATE_EPOCHS.at(-1)!.coins_per_second, { lite: 0.13, default: 0.73, plus: 0.97, ultra: 1.94 });
  assert.equal(chargeOf(0.73, 100), 73, "0.73 × 100 is 73, not 74"); assert.equal(chargeOf(0.97, 1093), 1061); assert.equal(chargeOf(0.73, 29), 22); assert.equal(chargeOf(0.2, 621), 125);
  // Real receipts of both sites (2026-11-03): all match the card.
  for (const [coins, seconds, tier] of [[1061, 1093, "plus"], [90, 92, "plus"], [22, 29, "default"], [49, 66, "default"], [125, 621, "default"]] as const) {
    const facts = receiptFacts(receipt({ coins, seconds, tier, at: seconds === 621 ? OLD : NEW }))!;
    assert.equal(matchesCard(facts), true, `${coins}/${seconds}`);
  }
});

test("receipt facts: tier from instance_type (absent = default), Lite when charged far below its tier, and a run with 0 coins is charged elsewhere (cn points), never a 0 cost", () => {
  const plus = receiptFacts(receipt({ coins: "1061", seconds: "1093", tier: "plus", site: "cn" }))!;
  assert.deepEqual([plus.coins, plus.seconds, plus.tier, plus.site, plus.charged_elsewhere], [1061, 1093, "plus", "cn", false]);
  assert.equal(receiptFacts(receipt({ coins: 21, seconds: 103, at: OLD }))!.tier, "default");
  assert.equal(receiptFacts(receipt({ coins: 10, seconds: 488, at: OLD }))!.tier, "lite", "0.02/s on a default request: RunningHub ran it on Lite");
  const points = receiptFacts(receipt({ coins: 0, seconds: 100, tier: "default", site: "cn" }))!;
  assert.deepEqual([points.charged_elsewhere, points.tier, matchesCard(points)], [true, "default", null]);
  assert.deepEqual(estimateCoins(points), { coins: 73, repriced: true }, "its RH-coin equivalent at today's rate");
  assert.equal(receiptFacts({ output_files: [{ consumeCoins: 1 }, { consumeCoins: 2 }] }), null); assert.equal(receiptFacts(null), null);
});

test("estimates use today's prices: an old receipt is repriced from its run time, a current one keeps its amount, one without a run time keeps what it cost", () => {
  assert.deepEqual(estimateCoins(receiptFacts(receipt({ coins: 125, seconds: 621, at: OLD }))!), { coins: 454, repriced: true });
  assert.deepEqual(estimateCoins(receiptFacts(receipt({ coins: 400, seconds: 1000, tier: "plus", at: OLD }))!), { coins: 970, repriced: true });
  assert.deepEqual(estimateCoins(receiptFacts(receipt({ coins: 1061, seconds: 1093, tier: "plus" }))!), { coins: 1061, repriced: false });
  assert.deepEqual(estimateCoins(receiptFacts(receipt({ coins: 12, at: OLD }))!), { coins: 12, repriced: false });
  assert.equal(coinsAtCurrentRates({ seconds: 100, tier: "ultra" }), 194);
});

function store() {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE graph_node_runs (node_run_id TEXT PRIMARY KEY, project_id TEXT, node_id TEXT, graph_revision INTEGER, node_hash TEXT, status TEXT, inputs_json TEXT, outputs_json TEXT, error_json TEXT, created_at TEXT, finished_at TEXT)");
  db.exec("CREATE TABLE graph_provider_tasks (node_run_id TEXT, provider TEXT, external_task_id TEXT, workflow_id TEXT, workflow_revision INTEGER, request_hash TEXT, state TEXT, receipt_json TEXT, updated_at TEXT)");
  let n = 0;
  const add = (node: string, body: ReturnType<typeof receipt>, state = "succeeded") => {
    const run = `run_${++n}`;
    db.prepare("INSERT INTO graph_node_runs VALUES (?,?,?,?,?,?,?,?,?,?,?)").run(run, "p", node, 1, "h", state, "{}", "{}", null, body.completed_at, body.completed_at);
    db.prepare("INSERT INTO graph_provider_tasks VALUES (?,?,?,?,?,?,?,?,?)").run(run, "runninghub", `ext_${n}`, "w", 1, "r", state, JSON.stringify(body), body.completed_at);
  };
  return { db, add };
}

test('usage exposes missing billing coverage and filters projects before counting receipts', () => {
  const { db, add } = store();
  try {
    add('image_known', receipt({ coins: 10, seconds: 50 }));
    add('video_missing', { ...receipt({ coins: 10, seconds: 50 }), output_files: [] });
    add('image_other', receipt({ coins: 30, seconds: 60 }));
    db.prepare("UPDATE graph_node_runs SET project_id='other' WHERE node_id='image_other'").run();
    const usage = new RunningHubUsageService(db).get(null, 'p');
    assert.equal(usage.project_id, 'p');
    assert.deepEqual(usage.coverage, { successful_tasks: 2, cost_receipts: 1, missing_cost_receipts: 1 });
    assert.equal(usage.totals.reduce((sum, row) => sum + row.coins, 0), 10);
    assert.deepEqual(new RunningHubUsageService(db).get(null, 'absent').coverage, { successful_tasks: 0, cost_receipts: 0, missing_cost_receipts: 0 });
    assert.ok(usage.notes.some(note => note.includes('积分或现金')));
  } finally { db.close(); }
});

test('coin history filters irrelevant receipts before JSON parsing and preserves the original 600-task window', t => {
  const { db, add } = store();
  try {
    add('old', receipt({ coins: 8, seconds: 40, workflow: 'target' }));
    for (let i = 0; i < 600; i++) add('other_' + i, receipt({ coins: 10, seconds: 50, workflow: 'other' }));
    assert.deepEqual(readCoinHistory(db, 'target', 'international'), []);
    add('new', receipt({ coins: 12, seconds: 50, workflow: 'target' }));
    const parse = t.mock.method(JSON, 'parse');
    assert.deepEqual(readCoinHistory(db, 'target', 'international').map(row => row.coins), [12]);
    assert.equal(parse.mock.callCount(), 1);
  } finally { db.close(); }
});

test("coin history behind every estimate: repriced to today's rates and the median follows", () => {
  const { db, add } = store();
  add("image_a", receipt({ coins: 8, seconds: 40, at: OLD, workflow: "img" }));
  add("image_b", receipt({ coins: 10, seconds: 50, at: OLD, workflow: "img" }));
  add("image_c", receipt({ coins: 33, seconds: 45, workflow: "img" }));
  const history = readCoinHistory(db, "img", "international");
  assert.deepEqual(history.map(sample => [sample.coins, sample.repriced ?? false]).sort(), [[30, true], [33, false], [37, true]]);
  assert.deepEqual(medianCoinsOfWorkflow(db, "img", "international"), { median: 33, samples: 3, repriced: 2 });
});

test("usage: spend by site, tier, purpose and epoch, the tiers by price, and the per-workload priority (efficiency first, then the cheapest)", async () => {
  const { db, add } = store(), now = Date.parse("2026-11-07T08:00:00.000Z");
  // Workload A: plus is 29% faster than default -> plus first even though it costs a little more per second.
  for (let i = 0; i < 3; i++) add("image_fast", receipt({ coins: 78, seconds: 80, tier: "plus", workflow: "A" }));
  for (let i = 0; i < 3; i++) add("image_fast", receipt({ coins: 76, seconds: 103, tier: "default", workflow: "A" }));
  // Workload B: plus only 8% faster -> equally efficient, the cheaper default first.
  add("image_b", receipt({ coins: 114, seconds: 155, tier: "default", workflow: "B" }));
  add("image_b", receipt({ coins: 139, seconds: 143, tier: "plus", workflow: "B" }));
  // A cn MV shot at the new plus rate, an old song render, and a cn task paid in points.
  add("video_shot", receipt({ coins: 1061, seconds: 1093, tier: "plus", site: "cn", workflow: "V" }));
  add("music_simple_x", receipt({ coins: 36, seconds: 90, tier: "plus", at: OLD, workflow: "M" }));
  add("image_cn", receipt({ coins: 0, seconds: 40, tier: "default", site: "cn", workflow: "P" }));
  add("image_failed", receipt({ coins: 99, seconds: 99, workflow: "A" }), "failed");
  const app = Fastify();
  registerRunningHubUsageRoutes(app, new RunningHubUsageService(db, () => now));
  const usage = RunningHubUsage.parse((await app.inject({ method: "GET", url: "/runninghub/usage?days=30" })).json());
  assert.equal(usage.window_days, 30);
  assert.equal(usage.rate_check.status, "matches", usage.rate_check.note);
  const cn = usage.totals.find(row => row.site === "cn")!;
  assert.deepEqual([cn.tasks, cn.coins, cn.tasks_charged_elsewhere], [2, 1061, 1]);
  const song = usage.by_purpose.find(row => row.purpose === "music")!;
  assert.deepEqual([song.coins, song.coins_at_current_rates], [36, 88], "old 0.4/s render costs ceil(0.97 × 90) today");
  assert.deepEqual(usage.by_epoch.map(row => row.epoch_id), ["rh-rates-2026-10", "rh-rates-20261103"]);
  assert.deepEqual(usage.tiers.map(tier => [tier.priority, tier.tier, tier.coins_per_second, tier.relative_to_default]), [[1, "lite", 0.13, 0.18], [2, "default", 0.73, 1], [3, "plus", 0.97, 1.33], [4, "ultra", 1.94, 2.66]]);
  const a = usage.workloads.find(work => work.workflow_id === "A")!, b = usage.workloads.find(work => work.workflow_id === "B")!;
  assert.deepEqual([a.recommended_tier, a.tiers.map(tier => [tier.tier, tier.efficient, tier.coins_per_task_now])], ["plus", [["plus", true, 78], ["default", false, 76]]]);
  assert.match(a.tiers[1]!.verdict, /慢 29%/);
  assert.deepEqual([b.recommended_tier, b.tiers.map(tier => [tier.tier, tier.efficient])], ["default", [["default", true], ["plus", true]]]);
  assert.match(b.tiers[1]!.verdict, /多 25 币/);
  assert.ok(usage.notes.some(note => note.includes("积分")) && usage.notes.some(note => note.includes("1 个任务没有扣 RH 币")));
  // A window of 0 days means every receipt; a bad window is refused.
  assert.equal(RunningHubUsage.parse((await app.inject({ method: "GET", url: "/runninghub/usage?days=0" })).json()).window_days, null);
  assert.notEqual((await app.inject({ method: "GET", url: "/runninghub/usage?days=-1" })).statusCode, 200, "a bad window is refused (the Runtime maps it to 400)");
  await app.close();
});

test("usage: newest receipts that no longer match the card say drift (RunningHub changed its prices again)", () => {
  const { db, add } = store();
  for (let i = 0; i < 4; i++) add("image_x", receipt({ coins: 120, seconds: 100, tier: "default" }));
  const usage = new RunningHubUsageService(db, () => Date.parse("2026-11-07T08:00:00.000Z")).get(null);
  assert.equal(usage.rate_check.status, "drift"); assert.match(usage.rate_check.note, /可能又调价/);
  assert.equal(new RunningHubUsageService(store().db).get(30).rate_check.status, "no_recent");
});

test("purpose comes from the node the task ran for", () => {
  assert.deepEqual(["image_ab12", "video_ab12", "music_simple_ab", "s01_p2_a1_h3", "lixi-s1-reference-v1", "fengguoqiao-native-source-01", "whatever", null].map(purposeOfNode),
    ["image", "video", "music", "video", "image", "music", "other", "other"]);
});

test("balance: the cn site's points (积分) are shown next to its RH coins; a site without points says null", async () => {
  const fetchFn = (async (url: Parameters<typeof fetch>[0]) => new Response(JSON.stringify({ code: 0, data: String(url).includes(".cn")
    ? { remainCoins: "1500", remainMoney: "0.0000", currentTaskCounts: "0", remainPoint: 12795 } : { remainCoins: "68305", remainMoney: "2.3900", currentTaskCounts: "0" } }), { status: 200 })) as typeof fetch;
  const service = new RunningHubBalanceService({ fetchFn, env: { RUNNINGHUB_INTERNATIONAL_API_KEY: "k1", RUNNINGHUB_CN_API_KEY: "k2" } as NodeJS.ProcessEnv });
  const balance = RunningHubBalance.parse(await service.get());
  assert.deepEqual(balance.sites.map(site => [site.region, site.remain_coins, site.remain_points]), [["international", 68305, null], ["cn", 1500, 12795]]);
});
