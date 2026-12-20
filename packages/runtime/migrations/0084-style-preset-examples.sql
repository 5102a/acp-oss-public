-- 风格示例图 (user 2026-11-08): one example picture per style preset (per style of a rotating preset, per asset category), made on a common baseline picture.
-- material_id and baseline_material_id are durable copies registered when the example is set; source_* name the pictures they were copied from (provenance only).
CREATE TABLE style_preset_examples (
  preset_id TEXT NOT NULL CHECK(length(preset_id) BETWEEN 1 AND 160),
  variant_key TEXT NOT NULL DEFAULT '' CHECK(length(variant_key) <= 80),
  category TEXT NOT NULL CHECK(category IN ('general','person','animal','object','scene')),
  material_id TEXT NOT NULL,
  baseline_material_id TEXT,
  preset_revision INTEGER CHECK(preset_revision IS NULL OR preset_revision > 0),
  model TEXT NOT NULL CHECK(length(model) BETWEEN 1 AND 60),
  width INTEGER CHECK(width IS NULL OR width > 0),
  height INTEGER CHECK(height IS NULL OR height > 0),
  note TEXT CHECK(note IS NULL OR length(note) <= 200),
  source_material_id TEXT NOT NULL,
  source_baseline_material_id TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (preset_id, variant_key, category)
);
CREATE INDEX style_preset_examples_category ON style_preset_examples(category);
