CREATE TABLE drama_sop_review_result_reconciliations (
 project_id TEXT NOT NULL, run_id TEXT NOT NULL, command_key TEXT NOT NULL,
 request_sha256 TEXT NOT NULL, job_id TEXT NOT NULL UNIQUE,
 original_job_json TEXT NOT NULL, result_json TEXT NOT NULL, created_at TEXT NOT NULL,
 PRIMARY KEY(project_id,run_id,command_key)
);
