-- MV human confirmations (acp CLI plan P5-A, docs/acp-cli/P5A-mv-confirmation-spec.md).
-- (1) music_pipeline_runs gains one display-only run kind pushed by the CLI:
--     mv_candidate   mv:<song_id>   (the MV the pipeline proposes to the user; `acp mv propose`, P5-C)
--     SQLite cannot alter a CHECK constraint, so the table is rebuilt exactly as 0045 did: every existing row is copied unchanged (rowid order kept) and its
--     indexes and trigger are recreated verbatim. Nothing references this table; an older Runtime only ever writes the kinds it knew, which stay legal.
CREATE TABLE music_pipeline_runs_new (
  run_key TEXT PRIMARY KEY CHECK(length(run_key) BETWEEN 1 AND 100),
  kind TEXT NOT NULL CHECK(kind IN ('produce_item','finish','release_preflight','candidate_selection','cover_candidates','lyrics_alignment','mv_candidate')),
  project_id TEXT NOT NULL REFERENCES projects(project_id),
  song_id TEXT REFERENCES songs(song_id),
  version_id TEXT REFERENCES song_versions(version_id),
  state TEXT NOT NULL CHECK(length(state) BETWEEN 1 AND 80),
  summary_json TEXT NOT NULL CHECK(json_valid(summary_json) AND json_type(summary_json)='object' AND length(CAST(summary_json AS BLOB)) <= 65536),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK((kind='produce_item' AND run_key LIKE 'produce:%')
     OR (kind='finish' AND run_key LIKE 'finish:%' AND song_id IS NOT NULL AND version_id IS NOT NULL)
     OR (kind='release_preflight' AND run_key LIKE 'release:%')
     OR (kind='candidate_selection' AND run_key LIKE 'select:%' AND song_id IS NOT NULL)
     OR (kind='cover_candidates' AND run_key LIKE 'covers:%' AND song_id IS NOT NULL)
     OR (kind='lyrics_alignment' AND run_key LIKE 'align:%' AND song_id IS NOT NULL AND version_id IS NOT NULL)
     OR (kind='mv_candidate' AND song_id IS NOT NULL AND version_id IS NOT NULL AND run_key = 'mv:' || song_id)),
  CHECK(version_id IS NULL OR song_id IS NOT NULL)
);
INSERT INTO music_pipeline_runs_new (run_key,kind,project_id,song_id,version_id,state,summary_json,created_at,updated_at)
  SELECT run_key,kind,project_id,song_id,version_id,state,summary_json,created_at,updated_at FROM music_pipeline_runs ORDER BY rowid;
DROP TABLE music_pipeline_runs;
ALTER TABLE music_pipeline_runs_new RENAME TO music_pipeline_runs;
CREATE INDEX idx_music_pipeline_runs_song ON music_pipeline_runs(song_id, kind, updated_at);
CREATE INDEX idx_music_pipeline_runs_project ON music_pipeline_runs(project_id, updated_at);
CREATE INDEX idx_music_pipeline_runs_state ON music_pipeline_runs(kind, state);
CREATE TRIGGER music_pipeline_runs_identity BEFORE UPDATE ON music_pipeline_runs
 WHEN NEW.run_key IS NOT OLD.run_key OR NEW.kind IS NOT OLD.kind OR NEW.project_id IS NOT OLD.project_id OR NEW.created_at IS NOT OLD.created_at
 BEGIN SELECT RAISE(ABORT, 'music_pipeline_runs identity is immutable'); END;

-- (2) song_mv_confirmations: the user's decision on one MV of a finalized song (song pipeline page buttons 「确认 MV」 / 「不认可」).
-- An MV is NOT a new song version (selecting a new version clears the finalization), so the music library reads the confirmed MV from this table.
-- Append-only; the CLI, the SDK and agents never write it. The actor is written by the Runtime (fixed page identity), never the body.
-- Bound to the exact MV bytes (mv_material_id + mv_sha256) and to the proposal the user saw (proposal_digest of the mv:<song_id> page state).
-- MV is stored apart from the release package: nothing here is part of release_manifest.json.
CREATE TABLE song_mv_confirmations (
  confirmation_id TEXT PRIMARY KEY,
  song_id TEXT NOT NULL REFERENCES songs(song_id),
  version_id TEXT NOT NULL REFERENCES song_versions(version_id),
  project_id TEXT NOT NULL REFERENCES projects(project_id),
  mv_material_id TEXT NOT NULL REFERENCES materials_v2(material_id),
  mv_sha256 TEXT NOT NULL CHECK(length(mv_sha256)=64 AND mv_sha256 NOT GLOB '*[^0-9a-f]*'),
  aspect TEXT NOT NULL CHECK(aspect IN ('9:16','16:9')),
  scope TEXT NOT NULL CHECK(scope IN ('excerpt','full')),
  window_json TEXT CHECK(window_json IS NULL OR (json_valid(window_json) AND json_type(window_json)='object')),
  run_key TEXT NOT NULL CHECK(run_key = 'mv:' || song_id),
  proposal_digest TEXT NOT NULL CHECK(length(proposal_digest)=64 AND proposal_digest NOT GLOB '*[^0-9a-f]*'),
  decision TEXT NOT NULL CHECK(decision IN ('approve','reject')),
  note TEXT CHECK(note IS NULL OR length(note) BETWEEN 1 AND 2000),
  actor_json TEXT NOT NULL CHECK(json_valid(actor_json) AND json_extract(actor_json,'$.kind')='human'
    AND json_extract(actor_json,'$.surface')='song_pipeline_page' AND json_extract(actor_json,'$.identity')='user-web-song-pipeline'),
  created_at TEXT NOT NULL,
  CHECK(decision <> 'reject' OR (note IS NOT NULL AND length(trim(note)) > 0)),
  CHECK(scope <> 'excerpt' OR window_json IS NOT NULL)
);
CREATE INDEX idx_song_mv_confirmations_song ON song_mv_confirmations(song_id, created_at);
CREATE INDEX idx_song_mv_confirmations_mv ON song_mv_confirmations(version_id, mv_sha256, created_at);
CREATE TRIGGER song_mv_confirmations_no_update BEFORE UPDATE ON song_mv_confirmations
 BEGIN SELECT RAISE(ABORT, 'song_mv_confirmations is append-only'); END;
CREATE TRIGGER song_mv_confirmations_no_delete BEFORE DELETE ON song_mv_confirmations
 BEGIN SELECT RAISE(ABORT, 'song_mv_confirmations is append-only'); END;
