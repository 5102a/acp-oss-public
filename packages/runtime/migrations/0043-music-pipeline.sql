-- Song pipeline page (docs/music-pipeline-page-spec-20261017.md §1).
-- music_pipeline_runs: display-only status snapshots pushed by the CLI and overwritten in place.
-- They are never gate evidence; the gates keep reading songs, versions, acceptances and reports.
CREATE TABLE music_pipeline_runs (
  run_key TEXT PRIMARY KEY CHECK(length(run_key) BETWEEN 1 AND 100),
  kind TEXT NOT NULL CHECK(kind IN ('produce_item','finish','release_preflight')),
  project_id TEXT NOT NULL REFERENCES projects(project_id),
  song_id TEXT REFERENCES songs(song_id),
  version_id TEXT REFERENCES song_versions(version_id),
  state TEXT NOT NULL CHECK(length(state) BETWEEN 1 AND 80),
  summary_json TEXT NOT NULL CHECK(json_valid(summary_json) AND json_type(summary_json)='object' AND length(CAST(summary_json AS BLOB)) <= 65536),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK((kind='produce_item' AND run_key LIKE 'produce:%')
     OR (kind='finish' AND run_key LIKE 'finish:%' AND song_id IS NOT NULL AND version_id IS NOT NULL)
     OR (kind='release_preflight' AND run_key LIKE 'release:%')),
  CHECK(version_id IS NULL OR song_id IS NOT NULL)
);
CREATE INDEX idx_music_pipeline_runs_song ON music_pipeline_runs(song_id, kind, updated_at);
CREATE INDEX idx_music_pipeline_runs_project ON music_pipeline_runs(project_id, updated_at);
CREATE INDEX idx_music_pipeline_runs_state ON music_pipeline_runs(kind, state);
CREATE TRIGGER music_pipeline_runs_identity BEFORE UPDATE ON music_pipeline_runs
 WHEN NEW.run_key IS NOT OLD.run_key OR NEW.kind IS NOT OLD.kind OR NEW.project_id IS NOT OLD.project_id OR NEW.created_at IS NOT OLD.created_at
 BEGIN SELECT RAISE(ABORT, 'music_pipeline_runs identity is immutable'); END;

-- music_paid_confirmations: the user's paid-render decision made on the song pipeline page.
-- Only pending -> approved|declined|superseded and approved -> consumed are legal; rows are never deleted.
CREATE TABLE music_paid_confirmations (
  confirmation_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(project_id),
  batch_id TEXT NOT NULL CHECK(length(batch_id) BETWEEN 1 AND 160),
  items_json TEXT NOT NULL CHECK(json_valid(items_json) AND json_type(items_json)='array' AND json_array_length(items_json) >= 1),
  estimate_json TEXT NOT NULL CHECK(json_valid(estimate_json) AND json_type(estimate_json)='object'),
  request_digest TEXT NOT NULL CHECK(length(request_digest)=64 AND request_digest NOT GLOB '*[^0-9a-f]*'),
  state TEXT NOT NULL CHECK(state IN ('pending','approved','declined','consumed','superseded')),
  created_at TEXT NOT NULL,
  decided_at TEXT,
  consumed_at TEXT,
  decided_by_json TEXT CHECK(decided_by_json IS NULL OR decided_by_json='{"kind":"human","surface":"song_pipeline_page"}'),
  CHECK((state IN ('pending','superseded') AND decided_at IS NULL AND decided_by_json IS NULL AND consumed_at IS NULL)
     OR (state IN ('approved','declined') AND decided_at IS NOT NULL AND decided_by_json IS NOT NULL AND consumed_at IS NULL)
     OR (state='consumed' AND decided_at IS NOT NULL AND decided_by_json IS NOT NULL AND consumed_at IS NOT NULL))
);
-- At most one open confirmation per batch; a new one supersedes the old in the same transaction.
CREATE UNIQUE INDEX ux_music_paid_confirmations_pending_batch ON music_paid_confirmations(project_id, batch_id) WHERE state='pending';
CREATE INDEX idx_music_paid_confirmations_state ON music_paid_confirmations(state, created_at);
CREATE INDEX idx_music_paid_confirmations_batch ON music_paid_confirmations(project_id, batch_id, created_at);
CREATE TRIGGER music_paid_confirmations_transition BEFORE UPDATE ON music_paid_confirmations
 WHEN NOT ((OLD.state='pending' AND NEW.state IN ('approved','declined','superseded')) OR (OLD.state='approved' AND NEW.state='consumed'))
 BEGIN SELECT RAISE(ABORT, 'music_paid_confirmations illegal state transition'); END;
CREATE TRIGGER music_paid_confirmations_immutable BEFORE UPDATE ON music_paid_confirmations
 WHEN NEW.confirmation_id IS NOT OLD.confirmation_id OR NEW.project_id IS NOT OLD.project_id OR NEW.batch_id IS NOT OLD.batch_id
   OR NEW.items_json IS NOT OLD.items_json OR NEW.estimate_json IS NOT OLD.estimate_json OR NEW.request_digest IS NOT OLD.request_digest
   OR NEW.created_at IS NOT OLD.created_at
   OR (OLD.state<>'pending' AND (NEW.decided_at IS NOT OLD.decided_at OR NEW.decided_by_json IS NOT OLD.decided_by_json))
 BEGIN SELECT RAISE(ABORT, 'music_paid_confirmations request fields are immutable'); END;
CREATE TRIGGER music_paid_confirmations_no_delete BEFORE DELETE ON music_paid_confirmations
 BEGIN SELECT RAISE(ABORT, 'music_paid_confirmations rows are never deleted'); END;
