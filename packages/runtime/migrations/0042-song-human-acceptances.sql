-- Append-only user acceptance records from the song pipeline Web page (music gate spec W0 §4).
-- Each row is bound to an immutable Material v2 body; the row never exists without it.
CREATE TABLE song_human_acceptances (
  acceptance_id TEXT PRIMARY KEY,
  song_id TEXT NOT NULL REFERENCES songs(song_id),
  version_id TEXT NOT NULL REFERENCES song_versions(version_id),
  project_id TEXT NOT NULL REFERENCES projects(project_id),
  candidate_material_id TEXT NOT NULL REFERENCES materials_v2(material_id),
  candidate_sha256 TEXT NOT NULL,
  audio_role TEXT NOT NULL CHECK(audio_role IN ('audio','master')),
  decision TEXT NOT NULL CHECK(decision IN ('approve','reject')),
  notes TEXT,
  heard_json TEXT NOT NULL,
  actor_json TEXT NOT NULL,
  material_id TEXT NOT NULL UNIQUE REFERENCES materials_v2(material_id),
  material_sha256 TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_song_human_acceptances_version ON song_human_acceptances(song_id, version_id, created_at);
CREATE INDEX idx_song_human_acceptances_candidate ON song_human_acceptances(version_id, candidate_material_id, candidate_sha256, created_at);
CREATE TRIGGER song_human_acceptances_no_update BEFORE UPDATE ON song_human_acceptances
 BEGIN SELECT RAISE(ABORT, 'song_human_acceptances is append-only'); END;
CREATE TRIGGER song_human_acceptances_no_delete BEFORE DELETE ON song_human_acceptances
 BEGIN SELECT RAISE(ABORT, 'song_human_acceptances is append-only'); END;
