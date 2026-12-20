-- Drive leases: one row per scope (song:<id>, mv:<song>:<aspect>, ...) naming the driver that holds it until expires_at_ms; heartbeats push the expiry out,
-- an expired row is taken over by the next acquirer. Rows are deleted on release; the table holds no history.
CREATE TABLE drive_leases (
  scope TEXT PRIMARY KEY,
  lease_id TEXT NOT NULL UNIQUE,
  holder TEXT NOT NULL CHECK(length(holder) BETWEEN 1 AND 160),
  ttl_seconds INTEGER NOT NULL CHECK(ttl_seconds BETWEEN 10 AND 3600),
  acquired_at_ms INTEGER NOT NULL,
  heartbeat_at_ms INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL
);
CREATE INDEX idx_drive_leases_expiry ON drive_leases(expires_at_ms);
