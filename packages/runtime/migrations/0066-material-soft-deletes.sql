-- Library visibility is separate from originals and references used by existing works.
CREATE TABLE material_soft_deletes (
  material_id TEXT PRIMARY KEY,
  deleted_at TEXT NOT NULL
);
