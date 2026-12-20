-- Project lifecycle (docs/product-spec.md 7.5) and skill copies (7.6). Additive only: one new table with its triggers and one new nullable column.
-- Nothing in an existing table changes (the column has no default and no constraint), so an older Runtime keeps running on this store.

-- (1) project_purges: the tombstone of a permanently deleted project. The project row stays (many append-only tables reference it by foreign key and their rows
--     are the record of every decision and every charge); the project's materials (rows and bytes) and canvas documents are erased and this row says when, by
--     whom and what. One row per project: a project is removed once. The projects list hides a project that has a row here; the project status is not
--     extended (an older Runtime could not parse a new status value).
--     mode = manual: the user pressed 「彻底删除」 on the page (the route needs the web credential; the Runtime writes the fixed page identity, never the body).
--     mode = auto: the retention run (default 30 days in the bin, checked every 6 hours) removed it; never a project that holds a released work.
--     plan_json is the plan that was executed (what was to be removed and kept, with the protection check); result_json is what was removed.
CREATE TABLE project_purges (
  purge_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL UNIQUE REFERENCES projects(project_id),
  mode TEXT NOT NULL CHECK(mode IN ('manual','auto')),
  reason TEXT NOT NULL CHECK(reason IN ('user_requested','retention_elapsed')),
  retention_days INTEGER NOT NULL CHECK(retention_days >= 1),
  trashed_at TEXT,
  actor_json TEXT NOT NULL CHECK(json_valid(actor_json)
    AND COALESCE((mode='manual' AND json_extract(actor_json,'$.kind')='human' AND json_extract(actor_json,'$.surface')='project_trash_page' AND json_extract(actor_json,'$.identity')='user-web-project-trash')
      OR (mode='auto' AND json_extract(actor_json,'$.kind')='system' AND json_extract(actor_json,'$.surface')='project_purge_scheduler' AND json_extract(actor_json,'$.identity')='runtime-project-purge'), 0)),
  plan_json TEXT NOT NULL CHECK(json_valid(plan_json) AND json_type(plan_json)='object'),
  result_json TEXT NOT NULL CHECK(json_valid(result_json) AND json_type(result_json)='object'),
  purged_at TEXT NOT NULL
);
CREATE INDEX idx_project_purges_purged ON project_purges(purged_at);
CREATE TRIGGER project_purges_no_update BEFORE UPDATE ON project_purges BEGIN SELECT RAISE(ABORT, 'project_purges is append-only'); END;
CREATE TRIGGER project_purges_no_delete BEFORE DELETE ON project_purges BEGIN SELECT RAISE(ABORT, 'project_purges is append-only'); END;

-- (2) skills.copy_of: a custom copy of a built-in skill names the built-in it came from (built-ins can only be enabled or disabled; a copy is how the user
--     rewrites one). Instruction loading and operation links treat a copy as the built-in it is a copy of for the skill-specific companions and documents.
--     NULL for every existing row.
ALTER TABLE skills ADD COLUMN copy_of TEXT;
