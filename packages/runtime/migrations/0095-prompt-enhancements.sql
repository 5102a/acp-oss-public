CREATE TABLE prompt_enhancements (
  enhancement_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(project_id),
  idempotency_key TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('running','succeeded','failed')),
  request_json TEXT NOT NULL CHECK(json_valid(request_json)),
  result_json TEXT CHECK(result_json IS NULL OR json_valid(result_json)),
  response_json TEXT CHECK(response_json IS NULL OR json_valid(response_json)),
  error_json TEXT CHECK(error_json IS NULL OR json_valid(error_json)),
  created_at TEXT NOT NULL,
  UNIQUE(project_id,idempotency_key)
);
CREATE INDEX prompt_enhancements_cache ON prompt_enhancements(project_id,fingerprint,state);
CREATE TRIGGER prompt_enhancements_final BEFORE UPDATE ON prompt_enhancements WHEN OLD.state IN ('succeeded','failed') BEGIN SELECT RAISE(ABORT,'PROMPT_ENHANCEMENT_FINAL'); END;
CREATE TRIGGER prompt_enhancements_identity_fixed BEFORE UPDATE OF enhancement_id,project_id,idempotency_key,fingerprint,request_json,created_at ON prompt_enhancements BEGIN SELECT RAISE(ABORT,'PROMPT_ENHANCEMENT_IDENTITY_FIXED'); END;
