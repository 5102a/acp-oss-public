-- Human timing authority stays local to the authenticating Runtime, outside imported song packages.
CREATE TABLE music_lyrics_resolution_events (
  auth_event_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(project_id),
  song_id TEXT NOT NULL REFERENCES songs(song_id),
  version_id TEXT NOT NULL REFERENCES song_versions(version_id),
  data_root TEXT NOT NULL,
  release_root TEXT NOT NULL,
  audio_sha256 TEXT NOT NULL CHECK(length(audio_sha256)=64),
  human_acceptance_id TEXT NOT NULL,
  attempt_evidence_sha256 TEXT NOT NULL CHECK(length(attempt_evidence_sha256)=64),
  resolution_sha256 TEXT NOT NULL CHECK(length(resolution_sha256)=64),
  request_sha256 TEXT NOT NULL CHECK(length(request_sha256)=64),
  receipt_material_id TEXT NOT NULL REFERENCES materials_v2(material_id),
  receipt_sha256 TEXT NOT NULL CHECK(length(receipt_sha256)=64),
  material_storage_root TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(release_root, attempt_evidence_sha256, resolution_sha256)
);
CREATE TRIGGER music_lyrics_resolution_events_no_update BEFORE UPDATE ON music_lyrics_resolution_events
BEGIN SELECT RAISE(ABORT, 'music lyrics resolution events are immutable'); END;
CREATE TRIGGER music_lyrics_resolution_events_no_delete BEFORE DELETE ON music_lyrics_resolution_events
BEGIN SELECT RAISE(ABORT, 'music lyrics resolution events are append-only'); END;
