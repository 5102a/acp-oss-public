-- Runtime-owned submission ledger. Actual bodies live in the existing Material v2 CAS.
CREATE TABLE native_audio_reviews (
  review_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(project_id),
  song_id TEXT NOT NULL REFERENCES songs(song_id),
  version_id TEXT NOT NULL REFERENCES song_versions(version_id),
  idempotency_key TEXT NOT NULL,
  input_sha256 TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('submitting','observed','needs_review','failed','submission_unknown')),
  receipt_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(version_id,idempotency_key)
);
CREATE INDEX idx_native_audio_reviews_version ON native_audio_reviews(version_id);
