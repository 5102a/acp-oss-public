-- Production autopilot (docs/plans/production-autopilot-20261111.md section 4). Additive only: five new tables, indexes and triggers; nothing in an existing table changes.
--
-- autopilot_productions: one MV or one drama episode the Runtime drives from the New Production dialog to delivery. The brief never changes after it was created (a changed brief is a new production);
--   `revision` is the optimistic lock of the user's decisions. A completed or failed production is final.
-- autopilot_jobs: the journal of what the driver did, written intent first, then the one side effect, then the result. The intent of a row never changes. A passed, passed_with_issues,
--   failed, skipped or canceled job is final; an `unknown` outcome is settled by a read-only reconciliation and never resubmitted.
-- autopilot_grants: the user's confirmations (start, raise, retry_round) with the caps they granted. Immutable; grants never expire.
-- autopilot_spend: model calls and key frame submissions counted against the grant, once per spend_key.
-- autopilot_events: the append-only journal the page and `acp autopilot events` read.
CREATE TABLE autopilot_productions (
  production_id TEXT PRIMARY KEY CHECK(production_id GLOB 'ap_*'),
  kind TEXT NOT NULL CHECK(kind IN ('mv','drama')),
  title TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('draft','queued','running','waiting_user','waiting_agent','blocked','paused','delivered','completed','failed')),
  state_detail_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(state_detail_json)),
  brief_json TEXT NOT NULL CHECK(json_valid(brief_json)),
  brief_sha256 TEXT NOT NULL CHECK(length(brief_sha256)=64),
  idempotency_key TEXT NOT NULL UNIQUE,
  request_sha256 TEXT NOT NULL CHECK(length(request_sha256)=64),
  created_via TEXT NOT NULL CHECK(created_via IN ('page','agent')),
  project_id TEXT,
  sop_run_id TEXT,
  song_id TEXT,
  aspect TEXT CHECK(aspect IS NULL OR aspect IN ('9:16','16:9')),
  version_id TEXT,
  run_root TEXT,
  round INTEGER NOT NULL DEFAULT 1 CHECK(round>=1),
  revision INTEGER NOT NULL DEFAULT 1 CHECK(revision>=1),
  end_reason TEXT CHECK(end_reason IS NULL OR end_reason IN ('user_ended','source_gone','user_stopped','fatal')),
  end_user_words TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  finished_at TEXT,
  CHECK(kind='drama' OR (song_id IS NOT NULL AND aspect IS NOT NULL))
);
CREATE UNIQUE INDEX autopilot_open_mv ON autopilot_productions(song_id, aspect)
  WHERE kind='mv' AND state NOT IN ('completed','failed');
CREATE UNIQUE INDEX autopilot_drama_run ON autopilot_productions(project_id, sop_run_id) WHERE sop_run_id IS NOT NULL;
CREATE INDEX autopilot_productions_state ON autopilot_productions(state, updated_at);

CREATE TABLE autopilot_jobs (
  job_id TEXT PRIMARY KEY,
  production_id TEXT NOT NULL REFERENCES autopilot_productions(production_id),
  step TEXT NOT NULL,
  job_key TEXT NOT NULL,
  round INTEGER NOT NULL CHECK(round>=1),
  attempt INTEGER NOT NULL CHECK(attempt>=1),
  max_attempts INTEGER NOT NULL CHECK(max_attempts BETWEEN 1 AND 3),
  capability TEXT NOT NULL CHECK(capability IN ('runtime','cli','omp')),
  owner TEXT NOT NULL CHECK(owner IN ('system','agent','user')),
  state TEXT NOT NULL CHECK(state IN ('queued','running','waiting_user','unknown','passed','passed_with_issues','failed','skipped','canceled')),
  idempotency_key TEXT NOT NULL UNIQUE,
  intent_json TEXT NOT NULL CHECK(json_valid(intent_json)),
  intent_sha256 TEXT NOT NULL CHECK(length(intent_sha256)=64),
  external_ref_json TEXT CHECK(external_ref_json IS NULL OR json_valid(external_ref_json)),
  result_json TEXT CHECK(result_json IS NULL OR json_valid(result_json)),
  outcome_json TEXT CHECK(outcome_json IS NULL OR json_valid(outcome_json)),
  transport_retries INTEGER NOT NULL DEFAULT 0 CHECK(transport_retries>=0),
  not_before_ms INTEGER,
  heartbeat_at TEXT,
  coins_estimate REAL,
  coins_actual REAL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  finished_at TEXT,
  UNIQUE(production_id, job_key, round, attempt)
);
CREATE INDEX autopilot_jobs_open ON autopilot_jobs(production_id, state);

CREATE TABLE autopilot_grants (
  grant_id TEXT PRIMARY KEY,
  production_id TEXT NOT NULL REFERENCES autopilot_productions(production_id),
  kind TEXT NOT NULL CHECK(kind IN ('start','raise','retry_round')),
  root_grant_id TEXT NOT NULL,
  estimate_json TEXT NOT NULL CHECK(json_valid(estimate_json)),
  estimate_digest TEXT NOT NULL CHECK(length(estimate_digest)=64),
  rate_card_sha256 TEXT NOT NULL CHECK(length(rate_card_sha256)=64),
  caps_json TEXT NOT NULL CHECK(json_valid(caps_json)),
  actor TEXT NOT NULL CHECK(actor='user-web-autopilot'),
  human_auth_json TEXT NOT NULL CHECK(json_valid(human_auth_json)),
  created_at TEXT NOT NULL,
  UNIQUE(production_id, kind, estimate_digest)
);

CREATE TABLE autopilot_spend (
  production_id TEXT NOT NULL REFERENCES autopilot_productions(production_id),
  kind TEXT NOT NULL CHECK(kind IN ('model_call','keyframe')),
  spend_key TEXT NOT NULL,
  grant_id TEXT NOT NULL REFERENCES autopilot_grants(grant_id),
  created_at TEXT NOT NULL,
  PRIMARY KEY(production_id, kind, spend_key)
);

CREATE TABLE autopilot_events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  production_id TEXT NOT NULL REFERENCES autopilot_productions(production_id),
  type TEXT NOT NULL,
  data_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(data_json)),
  created_at TEXT NOT NULL
);
CREATE INDEX autopilot_events_by_production ON autopilot_events(production_id, seq);

-- Append only, nothing is deleted, final rows and the identity of a row never change.
CREATE TRIGGER autopilot_productions_no_delete BEFORE DELETE ON autopilot_productions BEGIN SELECT RAISE(ABORT,'AUTOPILOT_APPEND_ONLY'); END;
CREATE TRIGGER autopilot_productions_final BEFORE UPDATE ON autopilot_productions WHEN OLD.state IN ('completed','failed') BEGIN SELECT RAISE(ABORT,'AUTOPILOT_PRODUCTION_FINAL'); END;
CREATE TRIGGER autopilot_productions_identity_fixed BEFORE UPDATE OF production_id, kind, brief_json, brief_sha256, idempotency_key, request_sha256, created_via, created_at ON autopilot_productions BEGIN SELECT RAISE(ABORT,'AUTOPILOT_IDENTITY_FIXED'); END;
CREATE TRIGGER autopilot_jobs_no_delete BEFORE DELETE ON autopilot_jobs BEGIN SELECT RAISE(ABORT,'AUTOPILOT_APPEND_ONLY'); END;
CREATE TRIGGER autopilot_jobs_final BEFORE UPDATE ON autopilot_jobs WHEN OLD.state IN ('passed','passed_with_issues','failed','skipped','canceled') BEGIN SELECT RAISE(ABORT,'AUTOPILOT_JOB_FINAL'); END;
CREATE TRIGGER autopilot_jobs_identity_fixed BEFORE UPDATE OF job_id, production_id, step, job_key, round, attempt, max_attempts, capability, owner, idempotency_key, intent_json, intent_sha256, created_at ON autopilot_jobs BEGIN SELECT RAISE(ABORT,'AUTOPILOT_IDENTITY_FIXED'); END;
CREATE TRIGGER autopilot_grants_immutable BEFORE UPDATE ON autopilot_grants BEGIN SELECT RAISE(ABORT,'AUTOPILOT_GRANT_IMMUTABLE'); END;
CREATE TRIGGER autopilot_grants_no_delete BEFORE DELETE ON autopilot_grants BEGIN SELECT RAISE(ABORT,'AUTOPILOT_APPEND_ONLY'); END;
CREATE TRIGGER autopilot_spend_immutable BEFORE UPDATE ON autopilot_spend BEGIN SELECT RAISE(ABORT,'AUTOPILOT_APPEND_ONLY'); END;
CREATE TRIGGER autopilot_spend_no_delete BEFORE DELETE ON autopilot_spend BEGIN SELECT RAISE(ABORT,'AUTOPILOT_APPEND_ONLY'); END;
CREATE TRIGGER autopilot_events_immutable BEFORE UPDATE ON autopilot_events BEGIN SELECT RAISE(ABORT,'AUTOPILOT_APPEND_ONLY'); END;
CREATE TRIGGER autopilot_events_no_delete BEFORE DELETE ON autopilot_events BEGIN SELECT RAISE(ABORT,'AUTOPILOT_APPEND_ONLY'); END;
