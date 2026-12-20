CREATE TABLE drama_sop_rh_budget_amendments (
 project_id TEXT NOT NULL REFERENCES drama_sop_rh_budget_accounts(project_id),
 idempotency_key TEXT NOT NULL,
 request_sha256 TEXT NOT NULL,
 request_json TEXT NOT NULL,
 original_authorization_id TEXT NOT NULL,
 original_quote_sha256 TEXT NOT NULL,
 base_ceiling_micros INTEGER NOT NULL,
 expected_ceiling_micros INTEGER NOT NULL,
 ceiling_micros INTEGER NOT NULL CHECK(ceiling_micros > 0),
 amendment_authorization_id TEXT NOT NULL,
 operator_id TEXT NOT NULL,
 operator_authorization_id TEXT NOT NULL,
 previous_policy_entry_json TEXT NOT NULL,
 policy_entry_json TEXT NOT NULL,
 status TEXT NOT NULL CHECK(status IN ('prepared','applied')),
 created_at TEXT NOT NULL,
 applied_at TEXT,
 PRIMARY KEY(project_id,idempotency_key)
);
CREATE UNIQUE INDEX drama_sop_rh_budget_pending_amendment ON drama_sop_rh_budget_amendments(project_id) WHERE status='prepared';
