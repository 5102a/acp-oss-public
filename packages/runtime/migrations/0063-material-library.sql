CREATE TABLE material_asset_selections (
  material_id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL
);
CREATE TABLE material_packs (
  pack_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  request_key TEXT NOT NULL UNIQUE,
  request_sha256 TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE material_pack_members (
  material_id TEXT PRIMARY KEY,
  pack_id TEXT NOT NULL REFERENCES material_packs(pack_id)
);
CREATE INDEX material_pack_members_pack ON material_pack_members(pack_id);
-- Existing explicit human singer choices already represent reusable identities; candidates do not.
INSERT OR IGNORE INTO material_asset_selections SELECT candidate_material_id,created_at FROM singer_image_confirmations;
