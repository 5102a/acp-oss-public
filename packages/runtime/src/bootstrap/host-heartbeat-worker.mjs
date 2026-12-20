import { parentPort, workerData } from "node:worker_threads";
import { DatabaseSync } from "node:sqlite";
import { writeSync } from "node:fs";
const { databasePath, ownerId, parentPid, ttlMs, intervalMs, stateBuffer } = workerData;
const state = new BigInt64Array(stateBuffer);
let database, timer, stopped = false;
function fatal(reason) {
  if (stopped) return;
  stopped = true; Atomics.store(state, 0, -1n);
  try { writeSync(2, `[runtime] independent host lease heartbeat fatal: ${reason}; stopping owned PID ${parentPid}\n`); } catch {}
  try { parentPort.postMessage({ type: "fatal", reason }); } catch {}
  try { database?.close(); } catch {}
  // A parent-loop callback cannot stop a host blocked inside sync subprocess IO.
  // Workers share this exact PID; never target a launcher, provider or other owner.
  if (parentPid === process.pid) process.kill(parentPid, "SIGKILL");
  else throw new Error("HOST_HEARTBEAT_PARENT_PID_MISMATCH");
}
process.on("uncaughtException", error => fatal(String(error)));
process.on("unhandledRejection", error => fatal(String(error)));
try {
  if (!parentPort || parentPid !== process.pid || !ownerId.startsWith(`${parentPid}-`) || !Number.isSafeInteger(ttlMs) || !Number.isSafeInteger(intervalMs) || intervalMs <= 0 || intervalMs >= ttlMs) throw new Error("HOST_HEARTBEAT_ARGUMENTS_INVALID");
  database = new DatabaseSync(databasePath, { open: true });
  database.exec(`PRAGMA busy_timeout=${Math.max(1, Math.min(1000, Math.floor(ttlMs / 4)))}`);
  // SQLite execution-time clock prevents a busy wait from reviving a lease that
  // expired after the JS timestamp was captured.
  const sqlNow = "(CAST(strftime('%s','now') AS INTEGER)*1000+CAST(substr(strftime('%f','now'),4,3) AS INTEGER))";
  const renew = database.prepare(`UPDATE runtime_host_leases SET heartbeat_at_ms=${sqlNow},expires_at_ms=${sqlNow}+? WHERE resource='primary' AND owner_id=? AND expires_at_ms>${sqlNow}`);
  const inspect = database.prepare("SELECT owner_id,heartbeat_at_ms,expires_at_ms FROM runtime_host_leases WHERE resource='primary'");
  const tick = () => {
    if (stopped) return;
    const now = Date.now();
    try {
      if (renew.run(ttlMs, ownerId).changes !== 1) { const current = inspect.get(); return fatal(`ownership/expiry check rejected; owner_match=${current?.owner_id === ownerId}; expires_at_ms=${current?.expires_at_ms ?? "missing"}; now_ms=${now}`); }
      const current = inspect.get();
      if (!current || current.owner_id !== ownerId || Number(current.expires_at_ms) <= Date.now()) return fatal("post-renew ownership/freshness mismatch");
      Atomics.store(state, 1, BigInt(current.heartbeat_at_ms)); Atomics.store(state, 2, BigInt(current.expires_at_ms)); Atomics.store(state, 0, 1n);
    } catch (error) {
      const expires = Number(Atomics.load(state, 2));
      // Retry a transient DB lock only while the last proven lease is still live.
      if (!expires || Date.now() >= expires) fatal(`renewal could not be proven before expiry: ${String(error)}`);
    }
  };
  tick(); if (!stopped) { timer = setInterval(tick, intervalMs); parentPort.postMessage({ type: "ready" }); }
  parentPort.on("message", message => { if (message?.type === "stop" && !stopped) { stopped = true; clearInterval(timer); Atomics.store(state, 0, 0n); database.close(); parentPort.postMessage({ type: "stopped" }); parentPort.close(); } });
} catch (error) { fatal(String(error)); }
