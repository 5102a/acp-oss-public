CREATE TABLE IF NOT EXISTS drama_sop_runs (
  run_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, revision INTEGER NOT NULL,
  state_json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_drama_sop_project ON drama_sop_runs(project_id,created_at);
CREATE TABLE IF NOT EXISTS drama_sop_commands (
  project_id TEXT NOT NULL, command_key TEXT NOT NULL, request_hash TEXT NOT NULL,
  run_id TEXT NOT NULL, result_json TEXT NOT NULL, created_at TEXT NOT NULL,
  PRIMARY KEY(project_id,command_key), FOREIGN KEY(run_id) REFERENCES drama_sop_runs(run_id)
);
CREATE TABLE IF NOT EXISTS drama_sop_events (
  event_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, project_id TEXT NOT NULL,
  revision INTEGER NOT NULL, event_json TEXT NOT NULL, created_at TEXT NOT NULL,
  UNIQUE(run_id,revision), FOREIGN KEY(run_id) REFERENCES drama_sop_runs(run_id)
);
CREATE TABLE IF NOT EXISTS drama_sop_review_jobs (
  job_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, run_id TEXT NOT NULL,
  stage TEXT NOT NULL, closure_sha256 TEXT NOT NULL, phase TEXT NOT NULL,
  status TEXT NOT NULL, session_id TEXT, receipt_json TEXT, error TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  UNIQUE(project_id,run_id,stage,closure_sha256,phase)
);
CREATE TABLE IF NOT EXISTS drama_sop_execution_profiles (
  project_id TEXT NOT NULL, profile_id TEXT NOT NULL, profile_sha256 TEXT NOT NULL,
  profile_json TEXT NOT NULL, created_at TEXT NOT NULL,
  PRIMARY KEY(project_id,profile_id)
);
CREATE TABLE IF NOT EXISTS drama_sop_stage_executions (
  execution_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, sop_run_id TEXT NOT NULL,
  stage TEXT NOT NULL, attempt INTEGER NOT NULL, command_key TEXT NOT NULL,
  request_sha256 TEXT NOT NULL, state_json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  UNIQUE(project_id,command_key), UNIQUE(project_id,sop_run_id,stage,attempt)
);
