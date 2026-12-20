-- Server-side paid submission gate (P2, docs/acp-cli/P2-paid-gate-design.md and P2-paid-gate-spec.md): the authorization and submission ledger.
-- Additive only (three new tables, their indexes and their own triggers): safe to apply while an older Runtime is still running on this store.
-- Nothing here expires: an authorization has no expires_at (user 2026-10-17: never set expiry on authorizations). It is `active` until a successor revokes it.
--
-- paid_submission_authorizations: who vouched for the paid submissions of ONE scope (one GraphJob idempotency key: job:<project>:<key>; a production plan
--   stage uses the key <plan>:<stage>:<attempt>). Append-only except active -> revoked. Same (project, key) with another request body is a 409 in the service.
-- paid_submissions: one row per paid create attempt, written in the SAME transaction as the provider receipt (graph_provider_tasks) it guards. It is never
--   deleted. charge_state only moves counted -> released_no_provider_task, and only with evidence that no provider task was ever created.
-- paid_cap_overrides: extra submissions a human granted to one target (1-10 per grant). There is no HTTP route in P2; the table is only read by the gate.
CREATE TABLE paid_submission_authorizations (
  authorization_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(project_id),
  idempotency_key TEXT NOT NULL CHECK(length(idempotency_key) BETWEEN 1 AND 200),
  request_hash TEXT NOT NULL CHECK(length(request_hash)=64 AND request_hash NOT GLOB '*[^0-9a-f]*'),
  domain TEXT NOT NULL CHECK(domain IN ('music_render','mv_generation','generic')),
  target_key TEXT NOT NULL CHECK(length(target_key) BETWEEN 1 AND 400),
  scope_key TEXT NOT NULL CHECK(length(scope_key) BETWEEN 1 AND 500),
  node_id TEXT NOT NULL CHECK(length(node_id) BETWEEN 1 AND 200),
  request_digest TEXT NOT NULL CHECK(length(request_digest)=64 AND request_digest NOT GLOB '*[^0-9a-f]*'),
  source TEXT NOT NULL CHECK(source IN ('standing','token','page','operator','retry_of')),
  source_ref_json TEXT NOT NULL CHECK(json_valid(source_ref_json) AND json_type(source_ref_json)='object'),
  max_submissions INTEGER NOT NULL CHECK(max_submissions BETWEEN 1 AND 16),
  state TEXT NOT NULL DEFAULT 'active' CHECK(state IN ('active','revoked')),
  revoked_at TEXT,
  revoke_reason TEXT CHECK(revoke_reason IS NULL OR length(revoke_reason) BETWEEN 1 AND 300),
  created_at TEXT NOT NULL,
  CHECK((state='active' AND revoked_at IS NULL AND revoke_reason IS NULL) OR (state='revoked' AND revoked_at IS NOT NULL AND revoke_reason IS NOT NULL)),
  UNIQUE(project_id, idempotency_key)
);
CREATE INDEX idx_paid_authorizations_target ON paid_submission_authorizations(target_key, state);
CREATE INDEX idx_paid_authorizations_scope ON paid_submission_authorizations(scope_key);
CREATE TRIGGER paid_submission_authorizations_no_delete BEFORE DELETE ON paid_submission_authorizations
 BEGIN SELECT RAISE(ABORT, 'paid_submission_authorizations rows are never deleted'); END;
CREATE TRIGGER paid_submission_authorizations_immutable BEFORE UPDATE ON paid_submission_authorizations
WHEN NEW.authorization_id IS NOT OLD.authorization_id OR NEW.project_id IS NOT OLD.project_id OR NEW.idempotency_key IS NOT OLD.idempotency_key
   OR NEW.request_hash IS NOT OLD.request_hash OR NEW.domain IS NOT OLD.domain OR NEW.target_key IS NOT OLD.target_key OR NEW.scope_key IS NOT OLD.scope_key
   OR NEW.node_id IS NOT OLD.node_id OR NEW.request_digest IS NOT OLD.request_digest OR NEW.source IS NOT OLD.source OR NEW.source_ref_json IS NOT OLD.source_ref_json
   OR NEW.max_submissions IS NOT OLD.max_submissions OR NEW.created_at IS NOT OLD.created_at
   OR (OLD.state='revoked' AND (NEW.state IS NOT OLD.state OR NEW.revoked_at IS NOT OLD.revoked_at OR NEW.revoke_reason IS NOT OLD.revoke_reason))
 BEGIN SELECT RAISE(ABORT, 'paid_submission_authorizations identity fields are immutable; only active -> revoked is allowed'); END;

CREATE TABLE paid_submissions (
  submission_id TEXT PRIMARY KEY CHECK(length(submission_id) BETWEEN 5 AND 300),
  node_run_id TEXT UNIQUE REFERENCES graph_node_runs(node_run_id),
  project_id TEXT REFERENCES projects(project_id),
  domain TEXT NOT NULL CHECK(domain IN ('music_render','mv_generation','generic')),
  target_key TEXT NOT NULL CHECK(length(target_key) BETWEEN 1 AND 400),
  authorization_id TEXT REFERENCES paid_submission_authorizations(authorization_id),
  source TEXT NOT NULL CHECK(source IN ('authorization','sop_consent','grandfathered','none')),
  cap_policy_id TEXT,
  cap_limit INTEGER CHECK(cap_limit IS NULL OR cap_limit >= 0),
  cap_used_before INTEGER CHECK(cap_used_before IS NULL OR cap_used_before >= 0),
  mode TEXT NOT NULL CHECK(mode IN ('audit','enforce')),
  decision TEXT NOT NULL CHECK(decision IN ('allowed','would_deny')),
  deny_reason TEXT CHECK(deny_reason IS NULL OR length(deny_reason) BETWEEN 1 AND 100),
  charge_state TEXT NOT NULL DEFAULT 'counted' CHECK(charge_state IN ('counted','released_no_provider_task')),
  release_evidence_json TEXT CHECK(release_evidence_json IS NULL OR (json_valid(release_evidence_json) AND json_type(release_evidence_json)='object')),
  released_at TEXT,
  created_at TEXT NOT NULL,
  CHECK((decision='allowed' AND deny_reason IS NULL) OR (decision='would_deny' AND deny_reason IS NOT NULL)),
  CHECK((charge_state='counted' AND release_evidence_json IS NULL AND released_at IS NULL) OR (charge_state='released_no_provider_task' AND release_evidence_json IS NOT NULL AND released_at IS NOT NULL)),
  CHECK(source <> 'authorization' OR authorization_id IS NOT NULL)
);
CREATE INDEX idx_paid_submissions_target ON paid_submissions(target_key, created_at);
CREATE INDEX idx_paid_submissions_project ON paid_submissions(project_id, created_at);
CREATE INDEX idx_paid_submissions_authorization ON paid_submissions(authorization_id);
CREATE TRIGGER paid_submissions_no_delete BEFORE DELETE ON paid_submissions
 BEGIN SELECT RAISE(ABORT, 'paid_submissions rows are never deleted'); END;
CREATE TRIGGER paid_submissions_immutable BEFORE UPDATE ON paid_submissions
WHEN NEW.submission_id IS NOT OLD.submission_id OR NEW.node_run_id IS NOT OLD.node_run_id OR NEW.project_id IS NOT OLD.project_id OR NEW.domain IS NOT OLD.domain
   OR NEW.target_key IS NOT OLD.target_key OR NEW.authorization_id IS NOT OLD.authorization_id OR NEW.source IS NOT OLD.source OR NEW.cap_policy_id IS NOT OLD.cap_policy_id
   OR NEW.cap_limit IS NOT OLD.cap_limit OR NEW.cap_used_before IS NOT OLD.cap_used_before OR NEW.mode IS NOT OLD.mode OR NEW.decision IS NOT OLD.decision
   OR NEW.deny_reason IS NOT OLD.deny_reason OR NEW.created_at IS NOT OLD.created_at
   OR (OLD.charge_state='released_no_provider_task' AND (NEW.charge_state IS NOT OLD.charge_state OR NEW.release_evidence_json IS NOT OLD.release_evidence_json OR NEW.released_at IS NOT OLD.released_at))
 BEGIN SELECT RAISE(ABORT, 'paid_submissions identity fields are immutable; only counted -> released_no_provider_task with evidence is allowed'); END;

CREATE TABLE paid_cap_overrides (
  override_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(project_id),
  target_key TEXT NOT NULL CHECK(length(target_key) BETWEEN 1 AND 400),
  extra_submissions INTEGER NOT NULL CHECK(extra_submissions BETWEEN 1 AND 10),
  reason TEXT NOT NULL CHECK(length(reason) BETWEEN 1 AND 500),
  actor_json TEXT NOT NULL CHECK(json_valid(actor_json) AND json_extract(actor_json,'$.kind')='human'),
  created_at TEXT NOT NULL
);
CREATE INDEX idx_paid_cap_overrides_target ON paid_cap_overrides(project_id, target_key);
CREATE TRIGGER paid_cap_overrides_no_update BEFORE UPDATE ON paid_cap_overrides
 BEGIN SELECT RAISE(ABORT, 'paid_cap_overrides is append-only'); END;
CREATE TRIGGER paid_cap_overrides_no_delete BEFORE DELETE ON paid_cap_overrides
 BEGIN SELECT RAISE(ABORT, 'paid_cap_overrides is append-only'); END;
