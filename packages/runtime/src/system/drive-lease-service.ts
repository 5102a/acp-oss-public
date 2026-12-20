import { randomUUID } from "node:crypto";
import { DRIVE_LEASE_DEFAULT_TTL_SECONDS, PlatformError, type AcquireDriveLeaseInput, type AcquireDriveLeaseResult, type DriveLease, type DriveLeaseHolderView, type DriveLeaseListQuery, type ReleaseDriveLeaseResult } from "@acp/contract";
import type { Store } from "../db.ts";

interface Row { scope: string; lease_id: string; holder: string; ttl_seconds: number; acquired_at_ms: number; heartbeat_at_ms: number; expires_at_ms: number }
const iso = (ms: number): string => new Date(ms).toISOString();
/** An expired lease nobody took over is kept this long for `state=all`, then pruned by the next acquisition. */
const KEEP_EXPIRED_MS = 24 * 3_600_000;

const holderView = (row: Row): DriveLeaseHolderView => ({ holder: row.holder, acquired_at: iso(row.acquired_at_ms), heartbeat_at: iso(row.heartbeat_at_ms), expires_at: iso(row.expires_at_ms) });
const leaseView = (row: Row, now: number): DriveLease => ({ lease_id: row.lease_id, scope: row.scope, ttl_seconds: row.ttl_seconds, ...holderView(row), state: row.expires_at_ms > now ? "live" : "expired" });

/**
 * Drive leases (docs/cli-operations.md): the Runtime's record of who drives one long flow. One row per scope; the Runtime's own clock decides expiry, so no client clock matters.
 * A free or expired scope is handed to the asker; a live lease of another holder is reported (`acquired:false`), never an error. Heartbeats extend a lease, release deletes it.
 */
export class DriveLeaseService {
  constructor(private readonly store: Store, private readonly clock: () => number = Date.now) {}

  private ready(): void {
    if (!this.store.hasTable("drive_leases")) throw new PlatformError("ADAPTER_UNAVAILABLE", "此 Runtime 数据库没有 drive_leases 表（迁移 0072 之前）", "使用已升级到最新迁移的版本化 Runtime；客户端遇到这个错误会退回只用本机锁。", 503);
  }

  acquire(input: AcquireDriveLeaseInput): AcquireDriveLeaseResult {
    this.ready();
    const ttl = input.ttl_seconds ?? DRIVE_LEASE_DEFAULT_TTL_SECONDS;
    return this.store.transaction(() => {
      const now = this.clock(), db = this.store.db;
      db.prepare("DELETE FROM drive_leases WHERE expires_at_ms < ?").run(now - KEEP_EXPIRED_MS);
      const current = db.prepare("SELECT * FROM drive_leases WHERE scope=?").get(input.scope) as unknown as Row | undefined;
      const result = (row: Row, extra: Partial<AcquireDriveLeaseResult> = {}): AcquireDriveLeaseResult => ({ acquired: true, scope: row.scope, holder: row.holder, lease_id: row.lease_id, expires_at: iso(row.expires_at_ms), ...extra });
      if (!current) {
        const row: Row = { scope: input.scope, lease_id: `lease_${randomUUID()}`, holder: input.holder, ttl_seconds: ttl, acquired_at_ms: now, heartbeat_at_ms: now, expires_at_ms: now + ttl * 1000 };
        db.prepare("INSERT INTO drive_leases (scope,lease_id,holder,ttl_seconds,acquired_at_ms,heartbeat_at_ms,expires_at_ms) VALUES (?,?,?,?,?,?,?)")
          .run(row.scope, row.lease_id, row.holder, row.ttl_seconds, row.acquired_at_ms, row.heartbeat_at_ms, row.expires_at_ms);
        return result(row);
      }
      if (current.expires_at_ms > now && current.holder !== input.holder)
        return { acquired: false, scope: input.scope, holder: input.holder, lease_id: null, expires_at: null, current_holder: holderView(current) };
      if (current.expires_at_ms > now) {
        // The same holder asking again (a retried request, a restarted driver with the same label) keeps its lease and extends it.
        const row: Row = { ...current, ttl_seconds: ttl, heartbeat_at_ms: now, expires_at_ms: now + ttl * 1000 };
        db.prepare("UPDATE drive_leases SET ttl_seconds=?,heartbeat_at_ms=?,expires_at_ms=? WHERE scope=?").run(row.ttl_seconds, row.heartbeat_at_ms, row.expires_at_ms, row.scope);
        return result(row);
      }
      // Expired: whoever asks next takes it over under a new lease id, so the old holder's heartbeat can no longer revive it.
      const row: Row = { scope: input.scope, lease_id: `lease_${randomUUID()}`, holder: input.holder, ttl_seconds: ttl, acquired_at_ms: now, heartbeat_at_ms: now, expires_at_ms: now + ttl * 1000 };
      db.prepare("UPDATE drive_leases SET lease_id=?,holder=?,ttl_seconds=?,acquired_at_ms=?,heartbeat_at_ms=?,expires_at_ms=? WHERE scope=?")
        .run(row.lease_id, row.holder, row.ttl_seconds, row.acquired_at_ms, row.heartbeat_at_ms, row.expires_at_ms, row.scope);
      return result(row, { taken_over: holderView(current) });
    });
  }

  /** Extends a lease its holder still owns. An expired lease nobody took over may still be renewed; one that was taken over or released answers 404. */
  heartbeat(leaseId: string, ttlSeconds?: number): DriveLease {
    this.ready();
    return this.store.transaction(() => {
      const now = this.clock(), db = this.store.db;
      const current = db.prepare("SELECT * FROM drive_leases WHERE lease_id=?").get(leaseId) as unknown as Row | undefined;
      if (!current) throw new PlatformError("TASK_NOT_FOUND", `租约 ${leaseId} 不存在：已释放，或已过期并被别的驱动接管`, "停止推进这个流程，acp leases get <scope> 看现在谁在驱动；要接着做就重新 acquire。", 404);
      const row: Row = { ...current, ttl_seconds: ttlSeconds ?? current.ttl_seconds, heartbeat_at_ms: now, expires_at_ms: now + (ttlSeconds ?? current.ttl_seconds) * 1000 };
      db.prepare("UPDATE drive_leases SET ttl_seconds=?,heartbeat_at_ms=?,expires_at_ms=? WHERE lease_id=?").run(row.ttl_seconds, row.heartbeat_at_ms, row.expires_at_ms, leaseId);
      return leaseView(row, now);
    });
  }

  release(leaseId: string): ReleaseDriveLeaseResult {
    this.ready();
    const changes = Number(this.store.db.prepare("DELETE FROM drive_leases WHERE lease_id=?").run(leaseId).changes);
    return { released: changes > 0, lease_id: leaseId };
  }

  list(query: DriveLeaseListQuery = {}): DriveLease[] {
    this.ready();
    const now = this.clock();
    const rows = (query.scope ? this.store.db.prepare("SELECT * FROM drive_leases WHERE scope=? ORDER BY scope").all(query.scope) : this.store.db.prepare("SELECT * FROM drive_leases ORDER BY scope").all()) as unknown as Row[];
    return rows.filter(row => query.state === "all" || row.expires_at_ms > now).map(row => leaseView(row, now));
  }
}
