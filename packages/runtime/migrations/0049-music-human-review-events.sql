-- Authentication authority is local to this Runtime, never imported by SongVersion packages.
CREATE TABLE music_human_review_events (
  auth_event_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(project_id),
  song_id TEXT NOT NULL REFERENCES songs(song_id),
  version_id TEXT NOT NULL REFERENCES song_versions(version_id),
  data_root TEXT NOT NULL,
  run_root TEXT NOT NULL,
  review_id TEXT NOT NULL,
  track_id TEXT NOT NULL,
  audio_sha256 TEXT NOT NULL CHECK(length(audio_sha256)=64),
  closure_sha256 TEXT NOT NULL CHECK(length(closure_sha256)=64),
  request_sha256 TEXT NOT NULL CHECK(length(request_sha256)=64),
  receipt_material_id TEXT NOT NULL REFERENCES materials_v2(material_id),
  receipt_sha256 TEXT NOT NULL CHECK(length(receipt_sha256)=64),
  material_storage_root TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(run_root, review_id)
);
CREATE TRIGGER music_human_review_events_no_update BEFORE UPDATE ON music_human_review_events
BEGIN SELECT RAISE(ABORT, 'music human review events are immutable'); END;
CREATE TRIGGER music_human_review_events_no_delete BEFORE DELETE ON music_human_review_events
BEGIN SELECT RAISE(ABORT, 'music human review events are append-only'); END;
