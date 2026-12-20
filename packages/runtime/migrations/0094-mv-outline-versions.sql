ALTER TABLE mv_preparations ADD COLUMN outline_floor_round INTEGER NOT NULL DEFAULT 0;
ALTER TABLE mv_preparations ADD COLUMN outline_floor_attempt INTEGER NOT NULL DEFAULT 0;
ALTER TABLE mv_preparations ADD COLUMN assets_epoch INTEGER NOT NULL DEFAULT 0;
ALTER TABLE mv_preparations ADD COLUMN outline_version_id TEXT;

CREATE TABLE mv_outline_versions (
  outline_version_id TEXT PRIMARY KEY,
  production_id TEXT NOT NULL REFERENCES mv_preparations(production_id),
  source_digest TEXT NOT NULL CHECK(length(source_digest)=64),
  outline_json TEXT NOT NULL CHECK(json_valid(outline_json)),
  outline_digest TEXT NOT NULL CHECK(length(outline_digest)=64),
  actor_json TEXT NOT NULL CHECK(json_valid(actor_json)),
  confirmed_at TEXT NOT NULL
);
INSERT INTO mv_outline_versions
  SELECT 'outline_v_'||lower(hex(randomblob(16))),production_id,source_digest,outline_json,outline_digest,actor_json,confirmed_at
  FROM mv_preparations WHERE confirmed_at IS NOT NULL;
UPDATE mv_preparations SET outline_version_id=(SELECT outline_version_id FROM mv_outline_versions WHERE production_id=mv_preparations.production_id) WHERE confirmed_at IS NOT NULL;
CREATE TRIGGER mv_outline_versions_no_update BEFORE UPDATE ON mv_outline_versions BEGIN SELECT RAISE(ABORT,'MV_OUTLINE_VERSION_APPEND_ONLY'); END;
CREATE TRIGGER mv_outline_versions_no_delete BEFORE DELETE ON mv_outline_versions BEGIN SELECT RAISE(ABORT,'MV_OUTLINE_VERSION_APPEND_ONLY'); END;

CREATE TABLE mv_preparation_assets (
  asset_id TEXT PRIMARY KEY,
  production_id TEXT NOT NULL REFERENCES mv_preparations(production_id),
  kind TEXT NOT NULL CHECK(kind IN ('person','scene')),
  description TEXT NOT NULL,
  from_outline INTEGER NOT NULL CHECK(from_outline IN (0,1)),
  outline_description TEXT,
  active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0,1)),
  generation INTEGER NOT NULL DEFAULT 0 CHECK(generation>=0),
  current_version_id TEXT
);
CREATE INDEX mv_preparation_assets_production ON mv_preparation_assets(production_id,active);
INSERT INTO mv_preparation_assets(asset_id,production_id,kind,description,from_outline,outline_description)
  SELECT 'mva_'||lower(hex(randomblob(16))),p.production_id,'person',j.value,1,j.value FROM mv_preparations p,json_each(p.outline_json,'$.characters') j WHERE p.confirmed_at IS NOT NULL
  UNION ALL SELECT 'mva_'||lower(hex(randomblob(16))),p.production_id,'scene',j.value,1,j.value FROM mv_preparations p,json_each(p.outline_json,'$.scenes') j WHERE p.confirmed_at IS NOT NULL;
CREATE TABLE mv_preparation_asset_versions (
  asset_version_id TEXT PRIMARY KEY,
  asset_id TEXT NOT NULL REFERENCES mv_preparation_assets(asset_id),
  description TEXT NOT NULL,
  material_id TEXT NOT NULL,
  sha256 TEXT NOT NULL CHECK(length(sha256)=64),
  source TEXT NOT NULL CHECK(source IN ('library','generated')),
  source_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TRIGGER mv_asset_versions_no_update BEFORE UPDATE ON mv_preparation_asset_versions BEGIN SELECT RAISE(ABORT,'MV_ASSET_VERSION_APPEND_ONLY'); END;
CREATE TRIGGER mv_asset_versions_no_delete BEFORE DELETE ON mv_preparation_asset_versions BEGIN SELECT RAISE(ABORT,'MV_ASSET_VERSION_APPEND_ONLY'); END;
CREATE TABLE mv_preparation_asset_confirmations (
  confirmation_id TEXT PRIMARY KEY,
  production_id TEXT NOT NULL REFERENCES mv_preparations(production_id),
  outline_version_id TEXT NOT NULL REFERENCES mv_outline_versions(outline_version_id),
  outline_digest TEXT NOT NULL CHECK(length(outline_digest)=64),
  assets_digest TEXT NOT NULL CHECK(length(assets_digest)=64),
  actor_json TEXT NOT NULL CHECK(json_valid(actor_json)),
  created_at TEXT NOT NULL
);
CREATE TRIGGER mv_asset_confirmations_no_update BEFORE UPDATE ON mv_preparation_asset_confirmations BEGIN SELECT RAISE(ABORT,'MV_ASSET_CONFIRMATION_APPEND_ONLY'); END;
CREATE TRIGGER mv_asset_confirmations_no_delete BEFORE DELETE ON mv_preparation_asset_confirmations BEGIN SELECT RAISE(ABORT,'MV_ASSET_CONFIRMATION_APPEND_ONLY'); END;
