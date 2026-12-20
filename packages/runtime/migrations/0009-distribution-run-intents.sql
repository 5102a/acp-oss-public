CREATE TABLE distribution_run_intents (
  distribution_run_id TEXT PRIMARY KEY,
  intent_sha256 TEXT NOT NULL,
  mode TEXT NOT NULL,
  transport TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_distribution_run_intents_sha ON distribution_run_intents(intent_sha256);
