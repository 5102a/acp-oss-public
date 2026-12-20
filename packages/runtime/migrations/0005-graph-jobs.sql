CREATE TABLE graph_jobs (
  job_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  node_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  snapshot_json TEXT NOT NULL,
  options_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued','running','reconciling','succeeded','failed','canceled')),
  run_ids_json TEXT NOT NULL DEFAULT '[]',
  outputs_json TEXT NOT NULL DEFAULT '{}',
  error_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  finished_at TEXT,
  UNIQUE (project_id, idempotency_key),
  FOREIGN KEY (project_id) REFERENCES projects(project_id)
);

CREATE INDEX idx_graph_jobs_status_created ON graph_jobs(status, created_at);
CREATE INDEX idx_graph_jobs_project_created ON graph_jobs(project_id, created_at DESC);

CREATE TABLE graph_job_events (
  job_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  at TEXT NOT NULL,
  PRIMARY KEY (job_id, seq),
  FOREIGN KEY (job_id) REFERENCES graph_jobs(job_id)
);
