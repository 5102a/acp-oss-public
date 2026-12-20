CREATE TABLE drama_sop_rh_budget_accounts (
 project_id TEXT PRIMARY KEY,
 authorization_id TEXT NOT NULL,
 quote_sha256 TEXT NOT NULL,
 ceiling_micros INTEGER NOT NULL CHECK(ceiling_micros > 0),
 created_at TEXT NOT NULL
);
CREATE TABLE drama_sop_rh_budget_reservations (
 child_run_id TEXT PRIMARY KEY REFERENCES drama_sop_cloud_tasks(child_run_id),
 project_id TEXT NOT NULL REFERENCES drama_sop_rh_budget_accounts(project_id),
 request_sha256 TEXT NOT NULL,
 profile_sha256 TEXT NOT NULL,
 authorization_id TEXT NOT NULL,
 quote_sha256 TEXT NOT NULL,
 policy_id TEXT NOT NULL,
 task_type TEXT NOT NULL CHECK(task_type IN ('image','voice','video')),
 reserved_micros INTEGER NOT NULL CHECK(reserved_micros > 0),
 actual_micros INTEGER CHECK(actual_micros >= 0),
 provider_task_key TEXT UNIQUE,
 receipt_sha256 TEXT,
 issue TEXT,
 created_at TEXT NOT NULL,
 updated_at TEXT NOT NULL
);
CREATE INDEX drama_sop_rh_budget_project ON drama_sop_rh_budget_reservations(project_id);
