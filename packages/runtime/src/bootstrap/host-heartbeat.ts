import { Worker } from "node:worker_threads";
import { realpathSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
export interface RuntimeHostHeartbeat { assertOwned(nowMs?: number): void; stop(): Promise<void>; }
let activeHeartbeat: RuntimeHostHeartbeat | null = null;
let activeDatabasePath: string | null = null;
const databaseIdentity = (path: string) => { const value=realpathSync(path);return process.platform==='win32'?value.toLowerCase():value; };
/** Invoke immediately before providers or other privileged host work, never as cached approval. */
export function assertActiveRuntimeHostOwnership(databasePath?: string): void {
  if (!activeHeartbeat) throw new Error("RUNTIME_HOST_HEARTBEAT_NOT_ACTIVE");
  if (databasePath !== undefined && (!databasePath || databaseIdentity(databasePath) !== activeDatabasePath)) throw new Error("RUNTIME_HOST_DATABASE_MISMATCH");
  activeHeartbeat.assertOwned();
}
/** Separate SQLite connection and event loop; never acquires, steals, deletes or revives a lease. */
export async function startRuntimeHostHeartbeat(options: { databasePath: string; ownerId: string; database: DatabaseSync; ttlMs: number; intervalMs?: number }): Promise<RuntimeHostHeartbeat> {
  if (activeHeartbeat) throw new Error("RUNTIME_HOST_HEARTBEAT_ALREADY_ACTIVE");
  const databasePath=databaseIdentity(options.databasePath);
  const interval = options.intervalMs ?? 5000;
  if (!options.ownerId.startsWith(`${process.pid}-`) || !Number.isSafeInteger(options.ttlMs) || options.ttlMs <= interval || !Number.isSafeInteger(interval) || interval <= 0) throw new Error("HOST_HEARTBEAT_ARGUMENTS_INVALID");
  const stateBuffer = new SharedArrayBuffer(BigInt64Array.BYTES_PER_ELEMENT * 3), state = new BigInt64Array(stateBuffer);
  let stopping = false;
  const worker = new Worker(new URL("./host-heartbeat-worker.mjs", import.meta.url), { execArgv: [], workerData: { databasePath: options.databasePath, ownerId: options.ownerId, parentPid: process.pid, ttlMs: options.ttlMs, intervalMs: interval, stateBuffer } });
  const fail = (reason: string) => { Atomics.store(state, 0, -1n); if (!stopping) { console.error(`[runtime] host heartbeat worker failed: ${reason}; stopping owned Runtime`); process.exit(1); } };
  worker.on("error", error => fail(String(error))); worker.on("exit", code => { if (!stopping) fail(`unexpected worker exit ${code}`); });
  await new Promise<void>((resolve, reject) => { worker.on("message", message => { if (message.type === "ready") resolve(); if (message.type === "fatal") reject(new Error(message.reason)); }); });
  worker.unref();
  const inspect = options.database.prepare("SELECT owner_id,expires_at_ms FROM runtime_host_leases WHERE resource='primary'");
  const controller: RuntimeHostHeartbeat = {
    assertOwned(nowMs = Date.now()) {
      const lease = inspect.get();
      // A SQLite read may itself wait on a lock; check time after that read.
      const checkedAt = Math.max(nowMs, Date.now());
      if (Atomics.load(state, 0) !== 1n || Number(Atomics.load(state, 2)) <= checkedAt || !lease || lease.owner_id !== options.ownerId || Number(lease.expires_at_ms) <= checkedAt) throw new Error("RUNTIME_HOST_LEASE_NOT_FRESH_AND_OWNED");
    },
    async stop() { if (stopping) return; stopping = true; if (activeHeartbeat === controller) { activeHeartbeat = null; activeDatabasePath = null; } Atomics.store(state, 0, 0n); worker.ref(); await new Promise<void>(resolve => { worker.once("exit", () => resolve()); worker.on("message", message => { if (message.type === "stopped") void worker.terminate(); }); worker.postMessage({ type: "stop" }); }); },
  };
  activeHeartbeat = controller;
  activeDatabasePath = databasePath;
  return controller;
}
