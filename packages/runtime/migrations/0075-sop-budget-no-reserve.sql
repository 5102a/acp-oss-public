-- 漫剧 SOP budget (docs/product-spec.md 5.4, user 2026-11-07): new paid tasks hold no up-front reserve; the ceiling counts what RunningHub actually charged.
-- A reservation row is still written before each paid submission (it records the task's identity for reconciliation and recovery), now with reserved_micros 0.
-- Rows written under the old conservative-rh-reserve-v1 policy keep their reserve until their receipt settles them.
CREATE TABLE drama_sop_rh_budget_reservations_next (
 child_run_id TEXT PRIMARY KEY REFERENCES drama_sop_cloud_tasks(child_run_id),
 project_id TEXT NOT NULL REFERENCES drama_sop_rh_budget_accounts(project_id),
 request_sha256 TEXT NOT NULL,
 profile_sha256 TEXT NOT NULL,
 authorization_id TEXT NOT NULL,
 quote_sha256 TEXT NOT NULL,
 policy_id TEXT NOT NULL,
 task_type TEXT NOT NULL CHECK(task_type IN ('image','voice','video')),
 reserved_micros INTEGER NOT NULL CHECK(reserved_micros >= 0),
 actual_micros INTEGER CHECK(actual_micros >= 0),
 provider_task_key TEXT UNIQUE,
 receipt_sha256 TEXT,
 issue TEXT,
 created_at TEXT NOT NULL,
 updated_at TEXT NOT NULL
);
INSERT INTO drama_sop_rh_budget_reservations_next SELECT * FROM drama_sop_rh_budget_reservations;
DROP TABLE drama_sop_rh_budget_reservations;
ALTER TABLE drama_sop_rh_budget_reservations_next RENAME TO drama_sop_rh_budget_reservations;
CREATE INDEX drama_sop_rh_budget_project ON drama_sop_rh_budget_reservations(project_id);
