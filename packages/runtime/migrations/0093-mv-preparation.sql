CREATE TABLE mv_preparations (
  production_id TEXT PRIMARY KEY REFERENCES autopilot_productions(production_id),
  song_id TEXT NOT NULL,
  version_id TEXT NOT NULL,
  scope TEXT CHECK(scope IS NULL OR scope IN ('excerpt','full')),
  scope_digest TEXT CHECK(scope_digest IS NULL OR length(scope_digest)=64),
  scope_actor_json TEXT CHECK(scope_actor_json IS NULL OR json_valid(scope_actor_json)),
  scope_confirmed_at TEXT,
  source_digest TEXT CHECK(source_digest IS NULL OR length(source_digest)=64),
  outline_json TEXT CHECK(outline_json IS NULL OR json_valid(outline_json)),
  outline_digest TEXT CHECK(outline_digest IS NULL OR length(outline_digest)=64),
  actor_json TEXT CHECK(actor_json IS NULL OR json_valid(actor_json)),
  confirmed_at TEXT,
  CHECK((scope IS NULL AND scope_digest IS NULL AND scope_actor_json IS NULL AND scope_confirmed_at IS NULL) OR
        (scope IS NOT NULL AND scope_digest IS NOT NULL AND scope_actor_json IS NOT NULL AND scope_confirmed_at IS NOT NULL)),
  CHECK((outline_json IS NULL AND outline_digest IS NULL AND actor_json IS NULL AND confirmed_at IS NULL) OR
        (scope IS NOT NULL AND source_digest IS NOT NULL AND outline_json IS NOT NULL AND outline_digest IS NOT NULL AND actor_json IS NOT NULL AND confirmed_at IS NOT NULL))
);
CREATE TRIGGER mv_preparations_no_delete BEFORE DELETE ON mv_preparations BEGIN SELECT RAISE(ABORT,'MV_PREPARATION_APPEND_ONLY'); END;
CREATE TRIGGER mv_preparations_identity_fixed BEFORE UPDATE OF production_id,song_id,version_id ON mv_preparations BEGIN SELECT RAISE(ABORT,'MV_PREPARATION_IDENTITY_FIXED'); END;
