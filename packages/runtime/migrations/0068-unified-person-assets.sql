-- A performer is an ordinary person asset. Keep historical identities and approvals intact.
UPDATE material_asset_selections SET category='person' WHERE category='singer';
ALTER TABLE asset_generation_profiles ADD COLUMN voice_json TEXT CHECK(voice_json IS NULL OR json_valid(voice_json));
