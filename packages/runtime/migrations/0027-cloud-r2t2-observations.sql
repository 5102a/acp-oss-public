CREATE TABLE cloud_r2t2_observations (
 observation_id TEXT PRIMARY KEY,
 project_id TEXT NOT NULL REFERENCES projects(project_id),
 song_id TEXT NOT NULL REFERENCES songs(song_id),
 version_id TEXT NOT NULL REFERENCES song_versions(version_id),
 audio_material_id TEXT NOT NULL REFERENCES materials_v2(material_id),
 idempotency_key TEXT NOT NULL, input_sha256 TEXT NOT NULL,
 receipt_json TEXT NOT NULL, created_at TEXT NOT NULL,
 UNIQUE(version_id,idempotency_key), UNIQUE(version_id,input_sha256)
);
CREATE INDEX idx_cloud_r2t2_observations_audio ON cloud_r2t2_observations(version_id,audio_material_id);
