CREATE TABLE lyrics_arbitration_diagnostics (
 material_id TEXT PRIMARY KEY REFERENCES materials_v2(material_id),
 song_id TEXT NOT NULL REFERENCES songs(song_id), version_id TEXT NOT NULL REFERENCES song_versions(version_id),
 audio_material_id TEXT NOT NULL REFERENCES materials_v2(material_id), sha256 TEXT NOT NULL
);
CREATE TABLE lyrics_arbitrations (
 arbitration_id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(project_id),
 song_id TEXT NOT NULL REFERENCES songs(song_id), version_id TEXT NOT NULL REFERENCES song_versions(version_id),
 audio_sha256 TEXT NOT NULL, idempotency_key TEXT NOT NULL, input_sha256 TEXT NOT NULL,
 status TEXT NOT NULL CHECK(status IN ('submitting','observed','needs_review','failed','submission_unknown')),
 receipt_json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
 UNIQUE(version_id,idempotency_key), UNIQUE(version_id,audio_sha256)
);
