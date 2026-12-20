-- Model licenses (product rules section 1.11, 2026-10-26): the agent submits a model's official license terms, the user confirms them once on the page.
-- Both tables are append-only. The release preflight (scripts/music_publisher/release_contract.py) reads them strictly read-only.

-- One row per set of terms (kind + version + url + text bytes). license_id is derived from those, so the same terms submitted twice are the same row.
CREATE TABLE music_licenses (
  license_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK(kind IN ('yue2')),
  version TEXT NOT NULL,
  source_url TEXT NOT NULL,
  text TEXT NOT NULL,
  text_sha256 TEXT NOT NULL CHECK(length(text_sha256) = 64),
  submitted_by_json TEXT NOT NULL,
  submitted_at TEXT NOT NULL
);
CREATE INDEX idx_music_licenses_kind ON music_licenses(kind);
CREATE TRIGGER music_licenses_no_update BEFORE UPDATE ON music_licenses
 BEGIN SELECT RAISE(ABORT, 'music_licenses is append-only'); END;
CREATE TRIGGER music_licenses_no_delete BEFORE DELETE ON music_licenses
 BEGIN SELECT RAISE(ABORT, 'music_licenses is append-only'); END;

-- The user's one-time confirmation of one license. Written only by the human-only route (web credential); never by an agent route.
CREATE TABLE music_license_confirmations (
  license_id TEXT PRIMARY KEY REFERENCES music_licenses(license_id),
  text_sha256 TEXT NOT NULL CHECK(length(text_sha256) = 64),
  actor_json TEXT NOT NULL,
  confirmed_at TEXT NOT NULL
);
CREATE TRIGGER music_license_confirmations_no_update BEFORE UPDATE ON music_license_confirmations
 BEGIN SELECT RAISE(ABORT, 'music_license_confirmations is append-only'); END;
CREATE TRIGGER music_license_confirmations_no_delete BEFORE DELETE ON music_license_confirmations
 BEGIN SELECT RAISE(ABORT, 'music_license_confirmations is append-only'); END;
