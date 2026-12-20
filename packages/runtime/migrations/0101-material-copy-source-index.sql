-- Ownership only needs rows that record a copy source; avoid parsing every material's metadata on reads.
CREATE INDEX IF NOT EXISTS idx_materials_v2_copy_source ON materials_v2(
  json_extract(CASE WHEN json_valid(metadata_json) THEN metadata_json ELSE '{}' END,'$.migrated_from_material_id'),
  sha256,material_id
) WHERE json_extract(CASE WHEN json_valid(metadata_json) THEN metadata_json ELSE '{}' END,'$.migrated_from_material_id') IS NOT NULL;
