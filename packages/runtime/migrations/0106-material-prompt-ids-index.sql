CREATE INDEX IF NOT EXISTS idx_materials_v2_prompt_ids ON materials_v2(material_id)
WHERE CASE WHEN json_valid(metadata_json) THEN json_extract(metadata_json,'$.prompt_asset.version') END=1;
