-- Preview media info (docs/product-spec.md: every generated image and video preview shows size, aspect and model). One row per material: the measured pixel
-- size (and, for video, duration and frame rate) and the model label derived from the run lineage. Material bytes are content addressed and never change, so
-- a measurement stays valid; sha256 is kept to notice a descriptor that was rewritten. A row with probe_error is a failed read that is tried again after a
-- while. No foreign key to materials_v2 (a purge erases these rows with the material, see purge-references MATERIAL_ROW_TABLES); schema_version says which
-- label rules wrote the model columns, so a rule change refreshes them without re-probing the file.
CREATE TABLE material_media_info (
  material_id TEXT PRIMARY KEY,
  sha256 TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('image','video')),
  width INTEGER CHECK(width IS NULL OR width > 0),
  height INTEGER CHECK(height IS NULL OR height > 0),
  duration_ms INTEGER CHECK(duration_ms IS NULL OR duration_ms >= 0),
  fps REAL CHECK(fps IS NULL OR fps > 0),
  codec TEXT,
  model_label TEXT,
  model_detail TEXT,
  model_id TEXT,
  model_site TEXT CHECK(model_site IS NULL OR model_site IN ('cn','international','local')),
  model_mode TEXT,
  model_based_on TEXT,
  label_source TEXT NOT NULL CHECK(label_source IN ('workflow_name','frozen_node','adapter_metadata','tool','none')),
  probe_error TEXT,
  probed_at TEXT NOT NULL,
  schema_version INTEGER NOT NULL CHECK(schema_version >= 1),
  CHECK((width IS NULL) = (height IS NULL)),
  CHECK(probe_error IS NOT NULL OR width IS NOT NULL)
);
