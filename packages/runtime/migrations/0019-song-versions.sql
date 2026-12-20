-- Song documents reference the existing content-addressed Material v2 registry.
CREATE TABLE songs (
  song_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(project_id),
  idempotency_key TEXT NOT NULL,
  request_sha256 TEXT NOT NULL,
  brief_json TEXT NOT NULL,
  selected_version_id TEXT,
  finalized_version_id TEXT,
  finalization_json TEXT,
  revision INTEGER NOT NULL DEFAULT 0 CHECK(revision >= 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(project_id, idempotency_key)
);
CREATE TABLE song_versions (
  version_id TEXT PRIMARY KEY,
  song_id TEXT NOT NULL REFERENCES songs(song_id),
  project_id TEXT NOT NULL REFERENCES projects(project_id),
  version INTEGER NOT NULL CHECK(version > 0),
  parent_version_id TEXT REFERENCES song_versions(version_id),
  idempotency_key TEXT NOT NULL,
  request_sha256 TEXT NOT NULL,
  content_sha256 TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(song_id, version),
  UNIQUE(song_id, idempotency_key)
);
CREATE TABLE song_version_materials (
  version_id TEXT NOT NULL REFERENCES song_versions(version_id),
  material_id TEXT NOT NULL REFERENCES materials_v2(material_id),
  sha256 TEXT NOT NULL,
  role TEXT NOT NULL,
  label TEXT NOT NULL,
  source TEXT NOT NULL,
  PRIMARY KEY(version_id, role, label)
);
CREATE INDEX idx_song_materials_material ON song_version_materials(material_id);
CREATE TABLE song_events (
  event_id TEXT PRIMARY KEY,
  song_id TEXT NOT NULL REFERENCES songs(song_id),
  revision INTEGER NOT NULL,
  kind TEXT NOT NULL,
  version_id TEXT REFERENCES song_versions(version_id),
  detail_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_song_events_song ON song_events(song_id);
