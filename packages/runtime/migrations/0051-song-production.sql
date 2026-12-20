-- Song production (product rules section 1, 2026-10-26): creative freezes, free local pronunciation checks, render metadata and reject reasons.

-- The exact brief + lyrics the creative stage froze for a song. Every render of the song must equal the latest freeze. Append-only.
CREATE TABLE song_creative_freezes (
  freeze_id TEXT PRIMARY KEY,
  song_id TEXT NOT NULL REFERENCES songs(song_id),
  project_id TEXT NOT NULL REFERENCES projects(project_id),
  revision INTEGER NOT NULL CHECK(revision >= 1),
  idempotency_key TEXT NOT NULL,
  request_sha256 TEXT NOT NULL CHECK(length(request_sha256) = 64),
  freeze_sha256 TEXT NOT NULL CHECK(length(freeze_sha256) = 64),
  brief_json TEXT NOT NULL,
  lyrics TEXT NOT NULL,
  consensus_basis TEXT NOT NULL CHECK(consensus_basis IN ('agreed','best_of')),
  unresolved_objections_json TEXT NOT NULL,
  creative_receipt_sha256 TEXT NOT NULL CHECK(length(creative_receipt_sha256) = 64),
  created_at TEXT NOT NULL,
  UNIQUE(song_id, revision),
  UNIQUE(song_id, idempotency_key)
);
CREATE INDEX idx_song_creative_freezes_song ON song_creative_freezes(song_id, revision);
CREATE TRIGGER song_creative_freezes_no_update BEFORE UPDATE ON song_creative_freezes
 BEGIN SELECT RAISE(ABORT, 'song_creative_freezes is append-only'); END;
CREATE TRIGGER song_creative_freezes_no_delete BEFORE DELETE ON song_creative_freezes
 BEGIN SELECT RAISE(ABORT, 'song_creative_freezes is append-only'); END;

-- The free local pronunciation check of one version. One row per version; a running row left by a dead process is started again.
CREATE TABLE song_pronunciation_checks (
  song_id TEXT NOT NULL REFERENCES songs(song_id),
  version_id TEXT NOT NULL REFERENCES song_versions(version_id),
  project_id TEXT NOT NULL REFERENCES projects(project_id),
  state TEXT NOT NULL CHECK(state IN ('running','done','failed')),
  attempt INTEGER NOT NULL DEFAULT 1,
  engine TEXT,
  audio_kind TEXT CHECK(audio_kind IS NULL OR audio_kind IN ('vocals','mix')),
  match_rate REAL CHECK(match_rate IS NULL OR (match_rate >= 0 AND match_rate <= 1)),
  verdict TEXT CHECK(verdict IS NULL OR verdict IN ('pass','failed','inconclusive')),
  weak_lines_json TEXT NOT NULL DEFAULT '[]',
  report_material_id TEXT,
  report_sha256 TEXT,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  duration_ms INTEGER,
  error_json TEXT,
  PRIMARY KEY (song_id, version_id)
);
CREATE INDEX idx_song_pronunciation_checks_state ON song_pronunciation_checks(state);

-- What a render recorded when its native candidate version was registered: the node and job, the seed, the actual site and the reason for it.
CREATE TABLE song_version_render_meta (
  version_id TEXT PRIMARY KEY REFERENCES song_versions(version_id),
  song_id TEXT NOT NULL REFERENCES songs(song_id),
  node_id TEXT NOT NULL,
  job_id TEXT NOT NULL,
  seed INTEGER,
  region TEXT CHECK(region IS NULL OR region IN ('cn','international')),
  site_reason TEXT,
  freeze_sha256 TEXT CHECK(freeze_sha256 IS NULL OR length(freeze_sha256) = 64),
  created_at TEXT NOT NULL
);
CREATE INDEX idx_song_version_render_meta_song ON song_version_render_meta(song_id);
CREATE TRIGGER song_version_render_meta_no_update BEFORE UPDATE ON song_version_render_meta
 BEGIN SELECT RAISE(ABORT, 'song_version_render_meta is append-only'); END;
CREATE TRIGGER song_version_render_meta_no_delete BEFORE DELETE ON song_version_render_meta
 BEGIN SELECT RAISE(ABORT, 'song_version_render_meta is append-only'); END;

-- Reject reasons of a user decision (feel / rhythm / melody / pronunciation / other, as a JSON array); NULL for approvals and older records.
ALTER TABLE song_human_acceptances ADD COLUMN reasons_json TEXT;
