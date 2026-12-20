-- One listening session (docs/music-pipeline-page-spec-20261017.md §7).
-- (1) music_pipeline_runs gains three display-only run kinds pushed by the CLI:
--     candidate_selection  select:<song_id>                (music-produce selectCandidates)
--     cover_candidates     covers:<song_id>                (acp music-eval cover-candidates)
--     lyrics_alignment     align:<song_id>:<version_id>    (acp music-eval lyrics-align --finish-run, before the user listens)
--     SQLite cannot alter a CHECK constraint, so the table is rebuilt; every existing row is copied unchanged and its indexes and trigger are recreated.
CREATE TABLE music_pipeline_runs_new (
  run_key TEXT PRIMARY KEY CHECK(length(run_key) BETWEEN 1 AND 100),
  kind TEXT NOT NULL CHECK(kind IN ('produce_item','finish','release_preflight','candidate_selection','cover_candidates','lyrics_alignment')),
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
     OR (kind='lyrics_alignment' AND run_key LIKE 'align:%' AND song_id IS NOT NULL AND version_id IS NOT NULL)),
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

-- (2) song_release_choices: append-only user release choices from the song pipeline page button 「保存发行选择」 (agents never call it).
-- Each row is bound to an immutable Material v2 body (canonical JSON, MIME application/vnd.acp.song-release-choice+json); the row never exists
-- without it. The actor is server-owned. Saving a choice never finalizes; release-prepare reads the choices after the user's finalization.
CREATE TABLE song_release_choices (
  choice_id TEXT PRIMARY KEY,
  song_id TEXT NOT NULL REFERENCES songs(song_id),
  version_id TEXT NOT NULL REFERENCES song_versions(version_id),
  project_id TEXT NOT NULL REFERENCES projects(project_id),
  candidate_material_id TEXT NOT NULL REFERENCES materials_v2(material_id),
  candidate_sha256 TEXT NOT NULL CHECK(length(candidate_sha256)=64 AND candidate_sha256 NOT GLOB '*[^0-9a-f]*'),
  audio_role TEXT NOT NULL CHECK(audio_role IN ('audio','master')),
  cover_json TEXT CHECK(cover_json IS NULL OR (json_valid(cover_json) AND json_type(cover_json)='object')),
  lyrics_alignment_json TEXT CHECK(lyrics_alignment_json IS NULL OR (json_valid(lyrics_alignment_json) AND json_type(lyrics_alignment_json)='object')),
  lyrics_evidence_sha256 TEXT CHECK(lyrics_evidence_sha256 IS NULL OR (length(lyrics_evidence_sha256)=64 AND lyrics_evidence_sha256 NOT GLOB '*[^0-9a-f]*')),
  actor_json TEXT NOT NULL CHECK(json_valid(actor_json) AND json_extract(actor_json,'$.kind')='human'
    AND json_extract(actor_json,'$.surface')='song_pipeline_page' AND json_extract(actor_json,'$.identity')='user-web-song-pipeline'),
  material_id TEXT NOT NULL UNIQUE REFERENCES materials_v2(material_id),
  material_sha256 TEXT NOT NULL,
  created_at TEXT NOT NULL,
  CHECK(cover_json IS NOT NULL OR lyrics_alignment_json IS NOT NULL),
  CHECK((lyrics_alignment_json IS NULL) = (lyrics_evidence_sha256 IS NULL))
);
CREATE INDEX idx_song_release_choices_version ON song_release_choices(song_id, version_id, created_at);
CREATE INDEX idx_song_release_choices_candidate ON song_release_choices(version_id, candidate_material_id, candidate_sha256, created_at);
CREATE TRIGGER song_release_choices_no_update BEFORE UPDATE ON song_release_choices
 BEGIN SELECT RAISE(ABORT, 'song_release_choices is append-only'); END;
CREATE TRIGGER song_release_choices_no_delete BEFORE DELETE ON song_release_choices
 BEGIN SELECT RAISE(ABORT, 'song_release_choices is append-only'); END;
