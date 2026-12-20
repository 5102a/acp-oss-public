CREATE TABLE video_stage_runtime_gates (
  gate_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  stage TEXT NOT NULL CHECK (stage = 'sample'),
  source_sha256 TEXT NOT NULL,
  configuration_sha256 TEXT NOT NULL,
  receipt_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (project_id, run_id)
);
