CREATE TABLE screenwriting_workspaces (
  project_id TEXT PRIMARY KEY REFERENCES projects(project_id) ON DELETE CASCADE,
  create_key TEXT UNIQUE,
  create_sha256 TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0,
  state_json TEXT NOT NULL
);
CREATE TABLE screenwriting_calls (
  request_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(project_id) ON DELETE CASCADE,
  idempotency_key TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('running','succeeded','failed')),
  request_json TEXT NOT NULL,
  response_json TEXT,
  error TEXT,
  material_id TEXT REFERENCES materials_v2(material_id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  UNIQUE(project_id,idempotency_key)
);
CREATE INDEX screenwriting_calls_project ON screenwriting_calls(project_id,created_at);
