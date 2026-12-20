-- Debug generation leaves only its generated outputs (kept 7 days); no visible project, no asset item, no pack (product-spec 9.3, user decision 2026-11-08).

-- Asset generation profiles: a debug profile is a hidden working profile; the request key makes create idempotent.
ALTER TABLE asset_generation_profiles ADD COLUMN output_purpose TEXT NOT NULL DEFAULT 'user' CHECK(output_purpose IN ('user','debug'));
ALTER TABLE asset_generation_profiles ADD COLUMN request_key TEXT CHECK(request_key IS NULL OR length(request_key) BETWEEN 1 AND 200);
ALTER TABLE asset_generation_profiles ADD COLUMN request_sha256 TEXT CHECK((request_key IS NULL) = (request_sha256 IS NULL));
CREATE UNIQUE INDEX asset_generation_profiles_request_key ON asset_generation_profiles(request_key) WHERE request_key IS NOT NULL;

-- The style preset trial of 2026-11-08 (runs 20261108-152426-769c and 20261108-165327-0f7c) made ordinary projects: mark them debug, so they are hidden.
INSERT OR IGNORE INTO generated_output_project_policies(project_id, output_purpose)
SELECT project_id, 'debug' FROM projects
WHERE name LIKE 'trial:20261108-152426-769c:%' OR name LIKE 'trial:20261108-165327-0f7c:%' OR name LIKE '风格预设试拍 20261108-152426-769c %';

-- Its six asset profiles (B1-B5, C1 of run 769c) were ordinary person assets: mark them debug, so they leave the asset library and the people page.
UPDATE asset_generation_profiles SET output_purpose = 'debug'
WHERE asset_id IN ('subj_8736a708-78f0-4bae-8354-088c5ad62737', 'subj_7ecc5b0d-c628-47e4-bf5e-a9da0c35f998', 'subj_a8939538-aa39-4af3-9cdf-94ebace11ecd',
  'subj_aef32924-7dac-4a29-ac59-4d36ba8d81db', 'subj_ea0b1d77-d3ea-467e-a69e-028fdd92c39e', 'subj_e9c404d7-ea02-4856-883a-e7a5e8ed4275')
  AND name LIKE '风格预设试拍 20261108-152426-769c %';

-- Its two packs are dissolved: the images go back to the 7-day expiry (unless also chosen as an asset); the pack rows stay as empty tombstones,
-- so a replay of the old create-pack key is refused instead of silently saving again.
CREATE TEMP TABLE debug_footprint_members AS
SELECT material_id FROM material_pack_members
WHERE pack_id IN ('pack_e0e035bc-969e-4bc9-a2bb-db43f5c8dc1b', 'pack_7c56b813-fd2b-478c-8998-6e90813d738a');
DELETE FROM material_pack_members WHERE material_id IN (SELECT material_id FROM debug_footprint_members);
UPDATE generated_output_retention SET preserved_at = NULL
WHERE material_id IN (SELECT material_id FROM debug_footprint_members) AND expired_at IS NULL
  AND NOT EXISTS (SELECT 1 FROM material_asset_selections a WHERE a.material_id = generated_output_retention.material_id);
DROP TABLE debug_footprint_members;
