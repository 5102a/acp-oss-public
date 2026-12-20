CREATE TABLE drama_sop_review_abandon_permits (
 permit_id TEXT PRIMARY KEY,project_id TEXT NOT NULL,run_id TEXT NOT NULL,
 stage TEXT NOT NULL,closure_sha256 TEXT NOT NULL,phase TEXT NOT NULL,
 original_job_id TEXT NOT NULL UNIQUE,command_key TEXT NOT NULL,
 request_sha256 TEXT NOT NULL,request_json TEXT NOT NULL,audit_ref_json TEXT NOT NULL,
 status TEXT NOT NULL CHECK(status IN ('authorized','consumed')),
 replacement_job_id TEXT UNIQUE,created_at TEXT NOT NULL,
 UNIQUE(project_id,run_id,command_key)
);
