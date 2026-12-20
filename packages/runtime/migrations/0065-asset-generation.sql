CREATE TABLE asset_generation_profiles (
  asset_id TEXT PRIMARY KEY,
  category TEXT NOT NULL CHECK(category IN ('person','animal','object','scene','general')),
  name TEXT NOT NULL,
  description TEXT NOT NULL,
  appearance_brief TEXT NOT NULL,
  candidate_set_json TEXT CHECK(candidate_set_json IS NULL OR json_valid(candidate_set_json)),
  picked_material_id TEXT REFERENCES materials_v2(material_id),
  subject_id TEXT UNIQUE REFERENCES subjects(subject_id),
  deleted_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE asset_candidate_generations (
  generation_id TEXT PRIMARY KEY,
  subject_id TEXT NOT NULL REFERENCES asset_generation_profiles(asset_id),
  request_key TEXT NOT NULL,
  request_sha256 TEXT NOT NULL,
  appearance_brief TEXT NOT NULL,
  aspect TEXT NOT NULL CHECK(aspect IN ('9:16','16:9','1:1')),
  previous_set_id TEXT,
  project_id TEXT REFERENCES projects(project_id),
  plan_json TEXT NOT NULL CHECK(json_valid(plan_json)),
  status TEXT NOT NULL CHECK(status IN ('preparing','running','succeeded','failed')),
  completed INTEGER NOT NULL DEFAULT 0 CHECK(completed >= 0),
  error TEXT,
  created_at TEXT NOT NULL,
  UNIQUE(subject_id,request_key)
);
CREATE UNIQUE INDEX asset_one_active_generation ON asset_candidate_generations(subject_id) WHERE status IN ('preparing','running');
