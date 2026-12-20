-- Operation runs: one row per recorded `acp` operation (every command whose spec says mode "job"): who runs it, when it last showed a sign of life, and how it ended.
-- A row stays 'running' until its process finishes it; a running row whose last heartbeat is older than ttl_seconds is shown as abandoned (computed on read, never stored).
-- Rows are history: the newest 5000 started within the last 30 days are kept (pruned when a run starts).
CREATE TABLE operation_runs (
  run_id TEXT PRIMARY KEY,
  command TEXT NOT NULL CHECK(length(command) BETWEEN 1 AND 200),
  argv_json TEXT NOT NULL,
  subject TEXT,
  holder TEXT NOT NULL CHECK(length(holder) BETWEEN 1 AND 160),
  host TEXT NOT NULL,
  pid INTEGER,
  lease_id TEXT,
  ttl_seconds INTEGER NOT NULL CHECK(ttl_seconds BETWEEN 10 AND 3600),
  status TEXT NOT NULL CHECK(status IN ('running','succeeded','failed','waiting_user','in_progress','unknown','retry_later','paid_gate')),
  exit_code INTEGER CHECK(exit_code IS NULL OR exit_code BETWEEN 0 AND 255),
  exit_class TEXT,
  error_code TEXT,
  fix_code TEXT,
  next_actor TEXT,
  next_action TEXT,
  next_command TEXT,
  next_detail TEXT,
  result_json TEXT,
  started_at_ms INTEGER NOT NULL,
  heartbeat_at_ms INTEGER NOT NULL,
  finished_at_ms INTEGER,
  CHECK((status = 'running') = (finished_at_ms IS NULL))
);
CREATE INDEX idx_operation_runs_started ON operation_runs(started_at_ms DESC, run_id DESC);
CREATE INDEX idx_operation_runs_subject ON operation_runs(subject, started_at_ms DESC);
CREATE INDEX idx_operation_runs_status ON operation_runs(status, started_at_ms DESC);
