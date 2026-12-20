CREATE TABLE production_plans (
  plan_id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(project_id),
  recipe_id TEXT NOT NULL, parent_plan_id TEXT REFERENCES production_plans(plan_id),
  idempotency_key TEXT NOT NULL, request_hash TEXT NOT NULL, definition_json TEXT NOT NULL,
  status TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  UNIQUE(project_id,idempotency_key)
);
CREATE TABLE production_plan_stages (
  plan_id TEXT NOT NULL REFERENCES production_plans(plan_id) ON DELETE CASCADE,
  stage_id TEXT NOT NULL, definition_json TEXT NOT NULL, node_fingerprint TEXT, node_snapshot_json TEXT,
  status TEXT NOT NULL, attempt INTEGER NOT NULL DEFAULT 1, job_id TEXT,
  input_digest TEXT, review_bundle_json TEXT, execution_snapshot_json TEXT, outputs_json TEXT NOT NULL DEFAULT '{}', error TEXT,
  updated_at TEXT NOT NULL, PRIMARY KEY(plan_id,stage_id)
);
CREATE TABLE production_plan_reviews (
  review_id TEXT PRIMARY KEY, plan_id TEXT NOT NULL REFERENCES production_plans(plan_id) ON DELETE CASCADE,
  stage_id TEXT NOT NULL, attempt INTEGER NOT NULL, input_digest TEXT NOT NULL,
  review_json TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE TABLE production_plan_events (
  plan_id TEXT NOT NULL REFERENCES production_plans(plan_id) ON DELETE CASCADE,
  seq INTEGER NOT NULL, type TEXT NOT NULL, payload_json TEXT NOT NULL, at TEXT NOT NULL,
  PRIMARY KEY(plan_id,seq)
);
