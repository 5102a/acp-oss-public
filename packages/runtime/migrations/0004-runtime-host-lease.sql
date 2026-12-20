CREATE TABLE runtime_host_leases (
  resource       TEXT PRIMARY KEY,
  owner_id       TEXT NOT NULL,
  heartbeat_at_ms INTEGER NOT NULL,
  expires_at_ms  INTEGER NOT NULL
);
