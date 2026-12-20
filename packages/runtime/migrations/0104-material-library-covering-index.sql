DROP INDEX IF EXISTS idx_materials_v2_library_visible;
CREATE INDEX IF NOT EXISTS idx_materials_v2_library_visible ON materials_v2(created_at DESC,material_id DESC,type_id,mime_type,sha256,project_id)
WHERE CASE WHEN json_valid(metadata_json) THEN json_extract(metadata_json,'$.style_preset_example') IS NULL ELSE 1 END;
