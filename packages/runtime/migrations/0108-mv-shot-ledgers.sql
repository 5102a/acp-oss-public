-- Persistent MV shot ledgers (including AVS code_motion rework state, rework_shots details, and idempotency keys).
-- Additive only: no existing table is modified.
CREATE TABLE IF NOT EXISTS mv_shot_ledgers (
  project_id TEXT NOT NULL REFERENCES projects(project_id),
  run_tag TEXT NOT NULL CHECK(length(run_tag) BETWEEN 1 AND 128),
  shot_id TEXT NOT NULL CHECK(length(shot_id) BETWEEN 1 AND 64),
  state TEXT NOT NULL CHECK(length(state) BETWEEN 1 AND 40),
  latest_idempotency_key TEXT CHECK(latest_idempotency_key IS NULL OR length(latest_idempotency_key) BETWEEN 1 AND 128),
  ledger_json TEXT NOT NULL CHECK(json_valid(ledger_json) AND json_type(ledger_json)='object'),
  rework_shots_json TEXT NOT NULL CHECK(json_valid(rework_shots_json) AND json_type(rework_shots_json)='array'),
  receipt_sha256 TEXT CHECK(receipt_sha256 IS NULL OR (length(receipt_sha256)=64 AND receipt_sha256 NOT GLOB '*[^0-9a-f]*')),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (project_id, run_tag, shot_id)
);
CREATE INDEX IF NOT EXISTS idx_mv_shot_ledgers_idempotency ON mv_shot_ledgers(project_id, latest_idempotency_key);
CREATE INDEX IF NOT EXISTS idx_mv_shot_ledgers_state ON mv_shot_ledgers(project_id, state);
