-- music_paid_confirmations gains a terminal `withdrawn` state: a pending page card whose batch the user already confirmed in conversation
-- (standing paid-render authorization, token path) is retired by the CLI instead of lingering as a button the user thinks they must press.
-- Legal transitions become: pending -> approved|declined|superseded|withdrawn, approved -> consumed. Withdrawing is never a decision:
-- decided_at / decided_by_json stay NULL, so only the page button can ever produce a human-decided row. Existing rows are copied unchanged.
-- SQLite cannot alter a CHECK constraint, so the table is rebuilt. No other table references it; its indexes and triggers are recreated below.
CREATE TABLE music_paid_confirmations_new (
  confirmation_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(project_id),
  batch_id TEXT NOT NULL CHECK(length(batch_id) BETWEEN 1 AND 160),
  items_json TEXT NOT NULL CHECK(json_valid(items_json) AND json_type(items_json)='array' AND json_array_length(items_json) >= 1),
  estimate_json TEXT NOT NULL CHECK(json_valid(estimate_json) AND json_type(estimate_json)='object'),
  request_digest TEXT NOT NULL CHECK(length(request_digest)=64 AND request_digest NOT GLOB '*[^0-9a-f]*'),
  state TEXT NOT NULL CHECK(state IN ('pending','approved','declined','consumed','superseded','withdrawn')),
  created_at TEXT NOT NULL,
  decided_at TEXT,
  consumed_at TEXT,
  decided_by_json TEXT CHECK(decided_by_json IS NULL OR decided_by_json='{"kind":"human","surface":"song_pipeline_page"}'),
  withdrawn_at TEXT,
  withdraw_reason TEXT CHECK(withdraw_reason IS NULL OR length(withdraw_reason) BETWEEN 1 AND 300),
  CHECK((state IN ('pending','superseded') AND decided_at IS NULL AND decided_by_json IS NULL AND consumed_at IS NULL AND withdrawn_at IS NULL AND withdraw_reason IS NULL)
     OR (state IN ('approved','declined') AND decided_at IS NOT NULL AND decided_by_json IS NOT NULL AND consumed_at IS NULL AND withdrawn_at IS NULL AND withdraw_reason IS NULL)
     OR (state='consumed' AND decided_at IS NOT NULL AND decided_by_json IS NOT NULL AND consumed_at IS NOT NULL AND withdrawn_at IS NULL AND withdraw_reason IS NULL)
     OR (state='withdrawn' AND decided_at IS NULL AND decided_by_json IS NULL AND consumed_at IS NULL AND withdrawn_at IS NOT NULL AND withdraw_reason IS NOT NULL))
);
INSERT INTO music_paid_confirmations_new (confirmation_id,project_id,batch_id,items_json,estimate_json,request_digest,state,created_at,decided_at,consumed_at,decided_by_json)
  SELECT confirmation_id,project_id,batch_id,items_json,estimate_json,request_digest,state,created_at,decided_at,consumed_at,decided_by_json FROM music_paid_confirmations;
DROP TABLE music_paid_confirmations;
ALTER TABLE music_paid_confirmations_new RENAME TO music_paid_confirmations;
CREATE UNIQUE INDEX ux_music_paid_confirmations_pending_batch ON music_paid_confirmations(project_id, batch_id) WHERE state='pending';
CREATE INDEX idx_music_paid_confirmations_state ON music_paid_confirmations(state, created_at);
CREATE INDEX idx_music_paid_confirmations_batch ON music_paid_confirmations(project_id, batch_id, created_at);
CREATE TRIGGER music_paid_confirmations_transition BEFORE UPDATE ON music_paid_confirmations
WHEN NOT ((OLD.state='pending' AND NEW.state IN ('approved','declined','superseded','withdrawn')) OR (OLD.state='approved' AND NEW.state='consumed'))
 BEGIN SELECT RAISE(ABORT, 'music_paid_confirmations illegal state transition'); END;
CREATE TRIGGER music_paid_confirmations_immutable BEFORE UPDATE ON music_paid_confirmations
WHEN NEW.confirmation_id IS NOT OLD.confirmation_id OR NEW.project_id IS NOT OLD.project_id OR NEW.batch_id IS NOT OLD.batch_id
   OR NEW.items_json IS NOT OLD.items_json OR NEW.estimate_json IS NOT OLD.estimate_json OR NEW.request_digest IS NOT OLD.request_digest
   OR NEW.created_at IS NOT OLD.created_at
   OR (OLD.state<>'pending' AND (NEW.decided_at IS NOT OLD.decided_at OR NEW.decided_by_json IS NOT OLD.decided_by_json
        OR NEW.withdrawn_at IS NOT OLD.withdrawn_at OR NEW.withdraw_reason IS NOT OLD.withdraw_reason))
 BEGIN SELECT RAISE(ABORT, 'music_paid_confirmations request fields are immutable'); END;
CREATE TRIGGER music_paid_confirmations_no_delete BEFORE DELETE ON music_paid_confirmations
 BEGIN SELECT RAISE(ABORT, 'music_paid_confirmations rows are never deleted'); END;
