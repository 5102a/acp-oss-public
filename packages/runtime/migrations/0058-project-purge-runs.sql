-- Resumable permanent project delete (docs/product-spec.md 7.5). Additive only: one new table; nothing in an existing table changes, so an older Runtime keeps
-- running on this store.
--
-- project_purge_runs: a permanent delete that has started and has not finished yet. The purge erases a project in small transactions (its documents in
-- batches, then its removable materials in batches, the files after each batch commits) so that no request or scheduled run holds the write lock for long
-- and the host lease keeps renewing. This row is written before the first batch and deleted in the same transaction that writes the project_purges tombstone.
-- While it exists the project cannot be restored (part of it is already erased), and the next automatic run, or the next 「彻底删除」, continues the same
-- project, so a project ends with exactly one tombstone however often the process dies in between.
--   mode / reason / actor_json: who asked (the same rules as project_purges: the tombstone is written with these values).
--   plan_json: the plan the delete started from (what was to be removed and kept, with the protection check).
--   progress_json: running totals (documents, materials, bytes) and the storage keys of the last committed material batch whose files are not unlinked yet.
--   It never holds a material id (the purge's reference sweep does not read this table).
CREATE TABLE project_purge_runs (
  project_id TEXT PRIMARY KEY REFERENCES projects(project_id),
  purge_id TEXT NOT NULL UNIQUE,
  mode TEXT NOT NULL CHECK(mode IN ('manual','auto')),
  reason TEXT NOT NULL CHECK(reason IN ('user_requested','retention_elapsed')),
  retention_days INTEGER NOT NULL CHECK(retention_days >= 1),
  trashed_at TEXT,
  actor_json TEXT NOT NULL CHECK(json_valid(actor_json)
    AND COALESCE((mode='manual' AND json_extract(actor_json,'$.kind')='human' AND json_extract(actor_json,'$.surface')='project_trash_page' AND json_extract(actor_json,'$.identity')='user-web-project-trash')
      OR (mode='auto' AND json_extract(actor_json,'$.kind')='system' AND json_extract(actor_json,'$.surface')='project_purge_scheduler' AND json_extract(actor_json,'$.identity')='runtime-project-purge'), 0)),
  plan_json TEXT NOT NULL CHECK(json_valid(plan_json) AND json_type(plan_json)='object'),
  progress_json TEXT NOT NULL CHECK(json_valid(progress_json) AND json_type(progress_json)='object'),
  started_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
