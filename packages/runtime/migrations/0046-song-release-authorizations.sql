-- Release authorizations (song pipeline page button 「授权发行」, user 2026-10-19): the user's explicit go-ahead to submit one finalized version's
-- release package to the platforms. Append-only; agents never call the POST. The actor is written by the Runtime (fixed page identity), never the body.
-- Bound to the exact release package the passing precheck checked: release_slug (run key release:<slug>) and the sha256 of its release_manifest.json.
-- scripts/music_publisher/publish_cli.py `run` refuses without a row for the same song / version / slug / manifest bytes.
-- Additive only (a new table, its indexes and its own triggers): safe to apply while an older Runtime is still running on this store.
CREATE TABLE song_release_authorizations (
  authorization_id TEXT PRIMARY KEY,
  song_id TEXT NOT NULL REFERENCES songs(song_id),
  version_id TEXT NOT NULL REFERENCES song_versions(version_id),
  project_id TEXT NOT NULL REFERENCES projects(project_id),
  release_slug TEXT NOT NULL CHECK(length(release_slug) BETWEEN 1 AND 92 AND release_slug NOT GLOB '*[^A-Za-z0-9_-]*'),
  release_run_key TEXT NOT NULL CHECK(release_run_key = 'release:' || release_slug),
  manifest_sha256 TEXT NOT NULL CHECK(length(manifest_sha256)=64 AND manifest_sha256 NOT GLOB '*[^0-9a-f]*'),
  candidate_material_id TEXT NOT NULL REFERENCES materials_v2(material_id),
  candidate_sha256 TEXT NOT NULL CHECK(length(candidate_sha256)=64 AND candidate_sha256 NOT GLOB '*[^0-9a-f]*'),
  actor_json TEXT NOT NULL CHECK(json_valid(actor_json) AND json_extract(actor_json,'$.kind')='human'
    AND json_extract(actor_json,'$.surface')='song_pipeline_page' AND json_extract(actor_json,'$.identity')='user-web-song-pipeline'),
  created_at TEXT NOT NULL,
  UNIQUE(song_id, version_id, release_slug, manifest_sha256)
);
CREATE INDEX idx_song_release_authorizations_song ON song_release_authorizations(song_id, created_at);
CREATE INDEX idx_song_release_authorizations_package ON song_release_authorizations(release_slug, manifest_sha256);
CREATE TRIGGER song_release_authorizations_no_update BEFORE UPDATE ON song_release_authorizations
 BEGIN SELECT RAISE(ABORT, 'song_release_authorizations is append-only'); END;
CREATE TRIGGER song_release_authorizations_no_delete BEFORE DELETE ON song_release_authorizations
 BEGIN SELECT RAISE(ABORT, 'song_release_authorizations is append-only'); END;
