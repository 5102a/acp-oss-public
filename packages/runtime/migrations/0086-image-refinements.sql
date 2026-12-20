-- Image refinement (docs/product-spec.md 4.9): a paid VOSR2 upscale or a 2K regeneration started from one image. One row per request; the idempotency key makes a
-- repeated request return the same row, so it never pays twice. The row keeps only the pointers needed to find the work again (the image work project, its prepared node,
-- the graph job); the state shown to the user is read from the job every time. `output_*` is filled in when the job succeeded; `error` is why a start did not reach
-- the provider (a paid-gate refusal, a site that was not ready), cleared once a job exists.
-- No foreign keys and not swept as a retained record: a purge erases the rows of an erased source, and only clears the output of an erased output
-- (see purge-references SWEEP_EXCLUDED_TABLES and retention.ts), so a refinement record never keeps an image alive.
CREATE TABLE image_refinements (
  refinement_id TEXT PRIMARY KEY,
  source_material_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK(action IN ('upscale','regenerate_2k')),
  idempotency_key TEXT NOT NULL UNIQUE CHECK(length(idempotency_key) BETWEEN 1 AND 200),
  project_id TEXT,
  node_id TEXT,
  job_id TEXT,
  output_material_id TEXT,
  output_width INTEGER CHECK(output_width IS NULL OR output_width > 0),
  output_height INTEGER CHECK(output_height IS NULL OR output_height > 0),
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK((output_width IS NULL) = (output_height IS NULL))
);
CREATE INDEX image_refinements_source ON image_refinements(source_material_id, created_at);
CREATE INDEX image_refinements_output ON image_refinements(output_material_id) WHERE output_material_id IS NOT NULL;
CREATE INDEX image_refinements_job ON image_refinements(job_id) WHERE job_id IS NOT NULL;
-- A new idempotency key that carries on a start which never reached the provider (no job yet) is recorded here, so a repeat of THAT key finds the same row instead of
-- starting another paid refinement. Same retention as the row: no foreign key, erased with the refinement.
CREATE TABLE image_refinement_aliases (
  alias_key TEXT PRIMARY KEY CHECK(length(alias_key) BETWEEN 1 AND 200),
  refinement_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX image_refinement_aliases_refinement ON image_refinement_aliases(refinement_id);
