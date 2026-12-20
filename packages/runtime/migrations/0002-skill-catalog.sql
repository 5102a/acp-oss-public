-- Skill and workflow catalogue added after the M0 legacy baseline.
CREATE TABLE IF NOT EXISTS skills (
  skill_id                  TEXT PRIMARY KEY,
  slash_cmd                 TEXT NOT NULL,
  slash_aliases_json        TEXT NOT NULL,
  name                      TEXT NOT NULL,
  category                  TEXT NOT NULL,
  blurb                     TEXT NOT NULL,
  description               TEXT NOT NULL,
  prompt_template           TEXT NOT NULL,
  task_types_json           TEXT NOT NULL,
  edit_scenes_json          TEXT NOT NULL,
  default_workflow_ids_json TEXT NOT NULL,
  applicable_roles_json     TEXT NOT NULL,
  applicable_nodes_json     TEXT NOT NULL,
  is_builtin                INTEGER NOT NULL DEFAULT 0,
  enabled                   INTEGER NOT NULL DEFAULT 1,
  updated_at                TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_skills_category ON skills(category);
CREATE INDEX IF NOT EXISTS idx_skills_enabled ON skills(enabled);

CREATE TABLE IF NOT EXISTS workflow_entries (
  workflow_id         TEXT PRIMARY KEY,
  name                TEXT NOT NULL,
  task_types_json     TEXT NOT NULL,
  edit_scenes_json    TEXT NOT NULL,
  model               TEXT NOT NULL,
  recommended         INTEGER NOT NULL DEFAULT 0,
  input_contract_json TEXT NOT NULL,
  prompt_grammar_ref  TEXT NOT NULL,
  workflow_json_ref   TEXT NOT NULL,
  backend_id          TEXT NOT NULL,
  is_builtin          INTEGER NOT NULL DEFAULT 0,
  enabled             INTEGER NOT NULL DEFAULT 1,
  updated_at          TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_workflow_entries_model ON workflow_entries(model);
CREATE INDEX IF NOT EXISTS idx_workflow_entries_enabled ON workflow_entries(enabled);
