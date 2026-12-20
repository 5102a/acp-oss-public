-- 风格预设库, phase 2 (docs/plans/style-preset-library-20261108.md 6.3): custom presets, their append-only versions, the on/off switch of every preset
-- (built-in ones are code, so only their state lives here) and the 常用组合. Nothing in an existing table changes; a batch keeps its own frozen snapshot in
-- plan_json, so editing or archiving a preset never touches a batch that was already started.
CREATE TABLE style_presets (
  preset_id TEXT PRIMARY KEY,
  request_key TEXT UNIQUE,
  dimension TEXT NOT NULL,
  name TEXT NOT NULL,
  current_revision INTEGER NOT NULL CHECK(current_revision >= 1),
  source TEXT NOT NULL CHECK(source IN ('manual','agent','ai_draft','copy')),
  copy_of TEXT,
  status TEXT NOT NULL CHECK(status IN ('active','archived')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX style_presets_active_name ON style_presets(dimension, name) WHERE status = 'active';
CREATE TABLE style_preset_revisions (
  preset_id TEXT NOT NULL REFERENCES style_presets(preset_id),
  revision INTEGER NOT NULL CHECK(revision >= 1),
  definition_json TEXT NOT NULL CHECK(json_valid(definition_json)),
  definition_sha256 TEXT NOT NULL,
  provenance_json TEXT CHECK(provenance_json IS NULL OR json_valid(provenance_json)),
  created_at TEXT NOT NULL,
  PRIMARY KEY (preset_id, revision)
);
CREATE TABLE style_preset_states (
  preset_id TEXT PRIMARY KEY,
  disabled INTEGER NOT NULL DEFAULT 0 CHECK(disabled IN (0,1)),
  pinned INTEGER NOT NULL DEFAULT 0 CHECK(pinned IN (0,1)),
  updated_at TEXT NOT NULL
);
CREATE TABLE style_stacks (
  stack_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  category TEXT NOT NULL CHECK(category IN ('person','animal','object','scene','general')),
  items_json TEXT NOT NULL CHECK(json_valid(items_json)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  deleted_at TEXT
);
CREATE UNIQUE INDEX style_stacks_active_name ON style_stacks(category, name) WHERE deleted_at IS NULL;
