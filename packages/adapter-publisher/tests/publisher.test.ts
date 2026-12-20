import test from "node:test";
import assert from "node:assert/strict";
import {
  DouyinChannelAdapter,
  KuaishouChannelAdapter,
  XiaohongshuChannelAdapter,
  MockChannelAdapter,
  MultiPlatformPublisher,
} from "../src/index.ts";
import { type DistributionAssetSpec } from "@acp/contract";

test("Channel Adapters - health check and publish", async () => {
  const dy = new DouyinChannelAdapter("dy_test_user", { environment: false });
  const ks = new KuaishouChannelAdapter("ks_test_user", { environment: false });
  const xhs = new XiaohongshuChannelAdapter("xhs_test_user", { environment: false });
  const mock = new MockChannelAdapter("mock_user");

  // Health checks
  const dyHealth = await dy.checkHealth();
  assert.equal(dyHealth.ok, false);
  assert.equal(dyHealth.platform, "douyin");
  assert.equal(dyHealth.accountName, "dy_test_user");

  const ksHealth = await ks.checkHealth();
  assert.equal(ksHealth.ok, false);
  assert.equal(ksHealth.platform, "kuaishou");

  const xhsHealth = await xhs.checkHealth();
  assert.equal(xhsHealth.ok, false);
  assert.equal(xhsHealth.platform, "xiaohongshu");

  const mockHealth = await mock.checkHealth();
  assert.equal(mockHealth.ok, true);
  assert.equal(mockHealth.platform, "mock");

  // Publish single test
  const spec: DistributionAssetSpec = {
    delivery_id: "deliv_001",
    title: "Test Video 001",
    description: "Awesome short drama video",
    tags: ["drama", "ai"],
    target_aspect_ratio: "9:16",
  };
  const dummyBytes = new Uint8Array([1, 2, 3, 4]);

  const receiptDy = await dy.publish(spec, dummyBytes);
  assert.equal(receiptDy.platform, "douyin");
  assert.equal(receiptDy.status, "failed");
  assert.equal(receiptDy.share_url, undefined);
  assert.match(receiptDy.error ?? "", /未尝试上传/);

  const receiptKs = await ks.publish(spec, dummyBytes, { mode: "draft_only" });
  assert.equal(receiptKs.platform, "kuaishou");
  assert.equal(receiptKs.status, "failed");
  assert.equal(receiptKs.share_url, undefined);

  const receiptXhs = await xhs.publish(spec, dummyBytes);
  assert.equal(receiptXhs.platform, "xiaohongshu");
  assert.equal(receiptXhs.status, "failed");
  assert.equal(receiptXhs.share_url, undefined);
});

test("MockChannelAdapter failure simulation", async () => {
  const failingMock = new MockChannelAdapter("mock_user", { fail: true, errorMessage: "Auth token expired" });
  const health = await failingMock.checkHealth();
  assert.equal(health.ok, false);
  assert.equal(health.error, "Auth token expired");

  const spec: DistributionAssetSpec = {
    delivery_id: "deliv_fail",
    title: "Fail test",
    tags: [],
  };
  const receipt = await failingMock.publish(spec, new Uint8Array());
  assert.equal(receipt.status, "failed");
  assert.equal(receipt.error, "Auth token expired");
});

test("MultiPlatformPublisher - publishMatrix all platforms and logs", async () => {
  const publisher = new MultiPlatformPublisher({ adapters: [new DouyinChannelAdapter("dy", { environment: false }), new KuaishouChannelAdapter("ks", { environment: false }), new XiaohongshuChannelAdapter("xhs", { environment: false }), new MockChannelAdapter()] });
  const spec: DistributionAssetSpec = {
    delivery_id: "deliv_matrix_01",
    title: "Matrix short film",
    description: "Published to multiple channels",
    tags: ["matrix", "shortfilm"],
  };
  const mediaBytes = new Uint8Array([10, 20, 30, 40]);

  // Matrix publish to 3 platforms
  const run = await publisher.publishMatrix(spec, mediaBytes, ["douyin", "kuaishou", "xiaohongshu"], { mode: "draft_only" });
  assert.ok(run.distribution_run_id.startsWith("dist_"));
  assert.equal(run.delivery_id, "deliv_matrix_01");
  assert.equal(run.status, "failed");
  assert.equal(run.receipts.length, 3);
  assert.equal(run.receipts.every((r) => r.status === "failed" && !r.share_url), true);

  // Check logs
  const logs = publisher.getLogs(run.distribution_run_id);
  assert.equal(logs.length, 6); // 3 start + 3 failure
});

test("MultiPlatformPublisher - partial failure handling", async () => {
  const failingMock = new MockChannelAdapter("mock_fail", { fail: true, errorMessage: "Quota exceeded" });
  const publisher = new MultiPlatformPublisher({
    adapters: {
      douyin: new DouyinChannelAdapter("dy", { environment: false }),
      mock: failingMock,
    },
  });

  const spec: DistributionAssetSpec = {
    delivery_id: "deliv_partial",
    title: "Partial test",
    tags: [],
  };

  const run = await publisher.publishMatrix(spec, new Uint8Array(), ["douyin", "mock"], { mode: "draft_only" });
  assert.equal(run.status, "failed");
  assert.equal(run.receipts.length, 2);

  const dyReceipt = run.receipts.find((r) => r.platform === "douyin");
  assert.equal(dyReceipt?.status, "failed");

  const mockReceipt = run.receipts.find((r) => r.platform === "mock");
  assert.equal(mockReceipt?.status, "failed");
  assert.equal(mockReceipt?.error, "Quota exceeded");
});

test("MultiPlatformPublisher - checkAllHealth", async () => {
  const publisher = new MultiPlatformPublisher({ adapters: [new DouyinChannelAdapter("dy", { environment: false }), new KuaishouChannelAdapter("ks", { environment: false }), new XiaohongshuChannelAdapter("xhs", { environment: false }), new MockChannelAdapter()] });
  const healthMap = await publisher.checkAllHealth();
  assert.equal(healthMap.douyin.ok, false);
  assert.equal(healthMap.kuaishou.ok, false);
  assert.equal(healthMap.xiaohongshu.ok, false);
  assert.ok(healthMap.mock.ok);
});
