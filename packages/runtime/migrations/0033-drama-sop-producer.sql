CREATE TABLE drama_sop_producer_jobs (
  graph_job_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  execution_id TEXT NOT NULL,
  request_sha256 TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('intent','succeeded','submission_unknown')),
  session_id TEXT,
  output_json TEXT,
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE drama_sop_producer_receipts (
  node_run_id TEXT PRIMARY KEY,
  graph_job_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  execution_id TEXT NOT NULL,
  stage TEXT NOT NULL,
  code_id TEXT NOT NULL,
  output_sha256_json TEXT NOT NULL,
  parents_json TEXT NOT NULL,
  parent_seals_json TEXT NOT NULL,
  materials_json TEXT,
  created_at TEXT NOT NULL
);
