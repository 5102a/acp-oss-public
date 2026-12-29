import assert from "node:assert/strict";
import { ChildProcess } from "node:child_process";
import { Socket } from "node:net";
import { join } from "node:path";
import { mock } from "node:test";
import { SeedanceAdapter } from "../../src/features/video/execution/seedance-adapter.ts";
import { openVersionedStore } from "../../src/storage/versioned-store.ts";
import { RuntimeService } from "../../src/store.ts";

const [, , dir, projectId, runTag, raw, expected] = process.argv;
const store = openVersionedStore(join(dir!, "store.sqlite"));
try {
  const fail = () => { throw new Error("unexpected I/O on replay"); };
  const spawn = mock.method(ChildProcess.prototype, "spawn", fail);
  const connect = mock.method(Socket.prototype, "connect", fail);
  const fetch = mock.method(globalThis, "fetch", fail);
  const runtime = new RuntimeService(store, [], join(dir!, "materials"), { mode: "mock" });
  const adapter = new SeedanceAdapter({ runtime, projectId: projectId!, runTag: runTag!, workspaceDir: dir!, dataDir: dir! });
  const task = await adapter.submit(JSON.parse(raw!));
  assert.equal(task.replayed, true);
  assert.equal((await adapter.poll(task.task_id)).state, "succeeded");
  assert.equal((await adapter.fetch(task.task_id)).sha256, expected);
  assert.equal(spawn.mock.callCount() + connect.mock.callCount() + fetch.mock.callCount(), 0);
} finally {
  store.close();
}
