-- Imported histories keep original IDs; this ledger is not a provider or music Job.
CREATE TABLE song_version_imports (
  import_id TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE,
  package_sha256 TEXT NOT NULL,
  package_material_id TEXT NOT NULL REFERENCES materials_v2(material_id),
  source_project_id TEXT NOT NULL,
  song_id TEXT NOT NULL,
  version_id TEXT NOT NULL,
  receipt_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE song_version_import_records (
  import_id TEXT NOT NULL REFERENCES song_version_imports(import_id),
  table_name TEXT NOT NULL,
  record_key TEXT NOT NULL,
  row_sha256 TEXT NOT NULL,
  PRIMARY KEY(table_name, record_key)
);
CREATE INDEX idx_song_import_records_import ON song_version_import_records(import_id);
CREATE TABLE song_version_import_snapshots (
  import_id TEXT NOT NULL REFERENCES song_version_imports(import_id),
  table_name TEXT NOT NULL,
  record_key TEXT NOT NULL,
  row_json TEXT NOT NULL,
  PRIMARY KEY(import_id, table_name, record_key)
);
CREATE TABLE song_version_import_observations (
  observation_id TEXT PRIMARY KEY,
  import_id TEXT NOT NULL REFERENCES song_version_imports(import_id),
  idempotency_key TEXT NOT NULL,
  request_sha256 TEXT NOT NULL,
  request_json TEXT NOT NULL,
  child_request_id TEXT NOT NULL UNIQUE,
  receipt_json TEXT NOT NULL,
  UNIQUE(import_id,idempotency_key)
);
CREATE TABLE song_version_import_validations (
  import_id TEXT NOT NULL REFERENCES song_version_imports(import_id),
  version_id TEXT NOT NULL REFERENCES song_versions(version_id),
  version_sha256 TEXT NOT NULL,
  validation_json TEXT NOT NULL,
  PRIMARY KEY(import_id,version_id)
);
