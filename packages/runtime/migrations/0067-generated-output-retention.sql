-- Only future generated media receive a deadline. Imports and existing records are unchanged.
CREATE TABLE generated_output_retention (
  material_id TEXT PRIMARY KEY,
  completed_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  preserved_at TEXT,
  expired_at TEXT,
  files_removed_at TEXT
);
CREATE INDEX generated_output_expiry ON generated_output_retention(preserved_at,expired_at,expires_at);
CREATE TABLE generated_output_project_policies (
  project_id TEXT PRIMARY KEY REFERENCES projects(project_id),
  output_purpose TEXT NOT NULL CHECK(output_purpose='debug')
);
CREATE TRIGGER generated_debug_output_trashed AFTER INSERT ON generated_output_retention
WHEN EXISTS(SELECT 1 FROM materials_v2 m WHERE m.material_id=NEW.material_id
 AND (json_extract(m.metadata_json,'$.output_purpose')='debug'
 OR EXISTS(SELECT 1 FROM generated_output_project_policies p WHERE p.project_id=m.project_id)))
BEGIN
 INSERT OR IGNORE INTO material_soft_deletes(material_id,deleted_at) VALUES(NEW.material_id,NEW.completed_at);
END;

CREATE TRIGGER generated_output_registered AFTER INSERT ON materials_v2
WHEN NEW.type_id IN ('image','video','audio','subtitle','latent') AND json_valid(NEW.metadata_json)
 AND (json_extract(NEW.metadata_json,'$.node_run_id') IS NOT NULL OR json_extract(NEW.metadata_json,'$.produced_by_run_id') IS NOT NULL)
BEGIN
 INSERT OR IGNORE INTO generated_output_retention(material_id,completed_at,expires_at)
 VALUES(NEW.material_id,strftime('%Y-%m-%dT%H:%M:%fZ','now'),strftime('%Y-%m-%dT%H:%M:%fZ','now','+7 days'));
END;
CREATE TRIGGER generated_output_lineage AFTER INSERT ON material_lineages WHEN NEW.produced_by IS NOT NULL
BEGIN
 INSERT OR IGNORE INTO generated_output_retention(material_id,completed_at,expires_at)
 SELECT material_id,strftime('%Y-%m-%dT%H:%M:%fZ','now'),strftime('%Y-%m-%dT%H:%M:%fZ','now','+7 days') FROM materials_v2
 WHERE material_id=NEW.material_id AND type_id IN ('image','video','audio','subtitle','latent');
END;
CREATE TRIGGER generated_output_asset_saved AFTER INSERT ON material_asset_selections
BEGIN
 UPDATE generated_output_retention SET preserved_at=COALESCE(preserved_at,strftime('%Y-%m-%dT%H:%M:%fZ','now')) WHERE material_id=NEW.material_id AND expired_at IS NULL;
END;
CREATE TRIGGER generated_output_pack_saved AFTER INSERT ON material_pack_members
BEGIN
 UPDATE generated_output_retention SET preserved_at=COALESCE(preserved_at,strftime('%Y-%m-%dT%H:%M:%fZ','now')) WHERE material_id=NEW.material_id AND expired_at IS NULL;
 UPDATE materials_v2 SET retention_class='durable' WHERE material_id=NEW.material_id;
END;
