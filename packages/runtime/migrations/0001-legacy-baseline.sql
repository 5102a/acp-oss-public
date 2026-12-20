-- Legacy baseline derived from the M0 verified SQLite backup.
-- backup_sha256=cf95d03723b3eb6b121aa7fc36bc56fb4662f49e94db3ee0c60605a9bfa89d0f
-- schema_fingerprint=d840258753f43d0078b8e00515f386fefb57ecb93a8ac1113b34361d63f53aed
-- Do not edit after a database records this migration checksum.

-- table: agent_bindings
CREATE TABLE agent_bindings (
  role         TEXT PRIMARY KEY,
  omp_agent    TEXT NOT NULL,
  label        TEXT NOT NULL,
  blurb        TEXT NOT NULL DEFAULT '',
  tools_json   TEXT,
  model_hint   TEXT,
  updated_at   TEXT NOT NULL
);

-- table: agent_decision_records
CREATE TABLE agent_decision_records (
  decision_id     TEXT PRIMARY KEY,
  agent_run_id    TEXT NOT NULL,
  project_id      TEXT NOT NULL,
  phase           TEXT NOT NULL,
  input_facts_json TEXT NOT NULL,
  chosen_strategy TEXT NOT NULL,
  patch_json      TEXT,
  budget_impact_json TEXT NOT NULL,
  affected_json   TEXT NOT NULL,
  result_json     TEXT NOT NULL,
  created_at      TEXT NOT NULL
);

-- table: agent_node_state
CREATE TABLE agent_node_state (
  agent_run_id      TEXT NOT NULL,
  node_id           TEXT NOT NULL,
  status            TEXT NOT NULL,
  output_material_id TEXT,
  error_code        TEXT,
  attempt           INTEGER NOT NULL DEFAULT 0,
  updated_at        TEXT NOT NULL,
  PRIMARY KEY (agent_run_id, node_id)
);

-- table: agent_runs
CREATE TABLE agent_runs (
  agent_run_id        TEXT PRIMARY KEY,
  project_id          TEXT NOT NULL,
  goal                TEXT NOT NULL,
  phase               TEXT NOT NULL,
  status              TEXT NOT NULL,
  budget_used_cost    REAL NOT NULL DEFAULT 0,
  budget_limit_cost   REAL NOT NULL DEFAULT 10,
  paused_reason       TEXT NOT NULL DEFAULT 'none',
  pause_detail        TEXT,
  current_snapshot_id TEXT,
  auto_mode           INTEGER NOT NULL DEFAULT 0,
  created_at          TEXT NOT NULL,
  updated_at          TEXT NOT NULL,
  UNIQUE(project_id, goal)
);

-- table: agent_sessions
CREATE TABLE agent_sessions (
  session_id   TEXT PRIMARY KEY,
  project_id   TEXT NOT NULL,
  session_json TEXT NOT NULL,
  updated_at   TEXT NOT NULL
);

-- table: attempts
CREATE TABLE attempts (
  attempt_id               TEXT PRIMARY KEY,
  workitem_id              TEXT NOT NULL,
  run_id                   TEXT NOT NULL,
  attempt_number           INTEGER NOT NULL,
  parent_attempt_id       TEXT,
  status                   TEXT NOT NULL,
  error_code               TEXT,
  error_message            TEXT,
  error_fix                TEXT,
  resolution_snapshot_json TEXT,
  input_material_refs      TEXT NOT NULL,
  output_material_ids      TEXT NOT NULL,
  created_at               TEXT NOT NULL,
  finished_at              TEXT
);

-- table: baseline_change_proposals
CREATE TABLE baseline_change_proposals (
  proposal_id    TEXT PRIMARY KEY,
  project_id     TEXT NOT NULL,
  from_version   INTEGER NOT NULL,
  to_version     INTEGER NOT NULL,
  changes        TEXT NOT NULL,
  status         TEXT NOT NULL,
  created_at     TEXT NOT NULL,
  decided_at     TEXT
);

-- table: canvas_documents
CREATE TABLE canvas_documents (
  project_id  TEXT PRIMARY KEY,
  revision    INTEGER NOT NULL,
  canvas_json TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);

-- table: compiled_snapshots
CREATE TABLE compiled_snapshots (
  snapshot_id    TEXT PRIMARY KEY,
  project_id     TEXT NOT NULL,
  graph_revision INTEGER NOT NULL,
  snapshot_json  TEXT NOT NULL,
  content_hash   TEXT NOT NULL,
  created_at     TEXT NOT NULL
);

-- table: distribution_run_specs
CREATE TABLE distribution_run_specs (
      distribution_run_id TEXT NOT NULL, platform TEXT NOT NULL,
      spec_json TEXT NOT NULL, media_sha256 TEXT NOT NULL,
      PRIMARY KEY(distribution_run_id, platform)
    );

-- table: distribution_runs
CREATE TABLE distribution_runs (
  distribution_run_id TEXT PRIMARY KEY,
  delivery_id         TEXT NOT NULL,
  platforms_json      TEXT NOT NULL,
  status              TEXT NOT NULL,
  receipts_json       TEXT NOT NULL,
  created_at          TEXT NOT NULL,
  finished_at         TEXT
);

-- table: events
CREATE TABLE events (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  task_handle   TEXT NOT NULL,
  seq           INTEGER NOT NULL,
  type          TEXT NOT NULL,
  payload_json  TEXT NOT NULL,
  at            TEXT NOT NULL,
  UNIQUE(task_handle, seq)
);

-- table: graph_distribution_retries
CREATE TABLE graph_distribution_retries (
      new_distribution_run_id TEXT PRIMARY KEY, previous_distribution_run_id TEXT NOT NULL,
      project_id TEXT NOT NULL, node_id TEXT NOT NULL, created_at TEXT NOT NULL
    );

-- table: graph_gate_reviews
CREATE TABLE graph_gate_reviews (
      review_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, node_id TEXT NOT NULL,
      report_material_id TEXT NOT NULL, candidate_material_id TEXT NOT NULL,
      decision TEXT NOT NULL, reason TEXT NOT NULL, created_at TEXT NOT NULL
    );

-- table: graph_migration_clones
CREATE TABLE graph_migration_clones (
      copy_project_id TEXT PRIMARY KEY, source_project_id TEXT NOT NULL,
      source_revision INTEGER NOT NULL, legacy_revision INTEGER NOT NULL,
      converted_revision INTEGER NOT NULL, rolled_back_revision INTEGER,
      created_at TEXT NOT NULL
    );

-- table: graph_node_runs
CREATE TABLE graph_node_runs (
      node_run_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      node_id TEXT NOT NULL,
      graph_revision INTEGER NOT NULL,
      node_hash TEXT NOT NULL,
      status TEXT NOT NULL,
      inputs_json TEXT NOT NULL,
      outputs_json TEXT NOT NULL,
      error_json TEXT,
      created_at TEXT NOT NULL,
      finished_at TEXT
    );

-- table: graph_patch_audit
CREATE TABLE graph_patch_audit (
  audit_id      INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id    TEXT NOT NULL,
  revision      INTEGER NOT NULL,
  base_revision INTEGER NOT NULL,
  ops_json      TEXT NOT NULL,
  note          TEXT,
  created_at    TEXT NOT NULL
);

-- table: graph_revisions
CREATE TABLE graph_revisions (
  project_id      TEXT NOT NULL,
  revision        INTEGER NOT NULL,
  parent_revision INTEGER,
  graph_json      TEXT NOT NULL,
  summary         TEXT NOT NULL,
  created_at      TEXT NOT NULL,
  PRIMARY KEY (project_id, revision)
);

-- table: graph_stylist_selections
CREATE TABLE graph_stylist_selections (
      selection_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, node_id TEXT NOT NULL,
      subject_id TEXT NOT NULL, source_run_id TEXT NOT NULL, output_port TEXT NOT NULL,
      material_id TEXT NOT NULL, previous_subject_version INTEGER NOT NULL,
      new_subject_version INTEGER NOT NULL, created_at TEXT NOT NULL
    );

-- table: material_bindings
CREATE TABLE material_bindings (
  binding_id    TEXT PRIMARY KEY,
  project_id    TEXT NOT NULL,
  material_id   TEXT NOT NULL,
  role          TEXT NOT NULL,
  label         TEXT NOT NULL,
  created_at    TEXT NOT NULL
);

-- table: material_lineages
CREATE TABLE material_lineages (
  lineage_id      TEXT PRIMARY KEY,
  material_id     TEXT NOT NULL,
  derived_from    TEXT NOT NULL,
  produced_by     TEXT,
  input_bindings  TEXT NOT NULL
);

-- table: materials
CREATE TABLE materials (
  material_id TEXT PRIMARY KEY,
  task_handle TEXT NOT NULL,
  kind        TEXT NOT NULL,
  path        TEXT NOT NULL,
  size_bytes  INTEGER NOT NULL,
  sha256      TEXT NOT NULL,
  created_at  TEXT NOT NULL
);

-- table: materials_v2
CREATE TABLE "materials_v2" (
        material_id TEXT PRIMARY KEY,
        type_id TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        mime_type TEXT NOT NULL,
        storage_object_id TEXT NOT NULL,
        metadata_json TEXT NOT NULL,
        project_id TEXT,
        retention_class TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

-- table: production_materials
CREATE TABLE production_materials (
  record_id            TEXT PRIMARY KEY,
  material_id          TEXT NOT NULL,
  type                 TEXT NOT NULL,
  path                 TEXT NOT NULL,
  sha256               TEXT NOT NULL,
  lineage_input_ids    TEXT NOT NULL,
  run_id               TEXT,
  snapshot_id          TEXT,
  created_at           TEXT NOT NULL
);

-- table: profiles
CREATE TABLE profiles (
  profile_id       TEXT PRIMARY KEY,
  pipeline_id      TEXT NOT NULL,
  locked_fields    TEXT NOT NULL,
  tunable_fields   TEXT NOT NULL,
  model_revision   TEXT,
  asset_bundle     TEXT NOT NULL,
  workflow_revision TEXT,
  version          INTEGER NOT NULL
);

-- table: project_baselines
CREATE TABLE project_baselines (
  baseline_id                  TEXT PRIMARY KEY,
  project_id                   TEXT NOT NULL,
  version                      INTEGER NOT NULL,
  locked                       INTEGER NOT NULL DEFAULT 0,
  default_pipeline             TEXT,
  default_execution_profile_ref TEXT,
  model_revision               TEXT,
  lora_bundle                  TEXT NOT NULL,
  size_presets                 TEXT NOT NULL,
  acceptance_policy            TEXT NOT NULL,
  created_at                   TEXT NOT NULL,
  locked_at                    TEXT,
  UNIQUE(project_id, version)
);

-- table: project_graphs
CREATE TABLE project_graphs (
  project_id       TEXT PRIMARY KEY,
  current_revision INTEGER NOT NULL DEFAULT 0,
  updated_at       TEXT NOT NULL
);

-- table: projects
CREATE TABLE projects (
  project_id            TEXT PRIMARY KEY,
  name                  TEXT NOT NULL,
  status                TEXT NOT NULL,
  priority              INTEGER NOT NULL,
  max_active_runs       INTEGER NOT NULL,
  max_queued_runs       INTEGER NOT NULL,
  fairness_weight       REAL NOT NULL,
  created_at            TEXT NOT NULL,
  updated_at            TEXT NOT NULL,
  archived_at           TEXT
);

-- table: recipe_instances
CREATE TABLE recipe_instances (
  instance_id      TEXT PRIMARY KEY,
  project_id       TEXT NOT NULL,
  recipe_id        TEXT NOT NULL,
  status           TEXT NOT NULL,
  current_stage    INTEGER NOT NULL,
  inputs_json      TEXT NOT NULL,
  idempotency_key  TEXT NOT NULL,
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL,
  UNIQUE(idempotency_key)
);

-- table: resolutions
CREATE TABLE resolutions (
  run_id                 TEXT PRIMARY KEY,
  task_handle            TEXT NOT NULL,
  adapter_id             TEXT NOT NULL,
  variant_id             TEXT NOT NULL,
  profile_ref            TEXT,
  effective_config_json  TEXT,
  created_at             TEXT NOT NULL
);

-- table: runs
CREATE TABLE runs (
  run_id          TEXT PRIMARY KEY,
  workitem_id     TEXT NOT NULL,
  attempt_number  INTEGER NOT NULL,
  status          TEXT NOT NULL,
  started_at      TEXT NOT NULL,
  finished_at     TEXT
);

-- table: stage_gates
CREATE TABLE stage_gates (
  gate_id         TEXT PRIMARY KEY,
  instance_id     TEXT NOT NULL,
  stage_id        TEXT NOT NULL,
  status          TEXT NOT NULL,
  inspection      TEXT,
  reviewer_note   TEXT,
  decided_at      TEXT,
  UNIQUE(instance_id, stage_id)
);

-- table: stage_records
CREATE TABLE stage_records (
  stage_id             TEXT NOT NULL,
  instance_id          TEXT NOT NULL,
  status               TEXT NOT NULL,
  workitem_id          TEXT,
  output_material_ids  TEXT NOT NULL,
  inspection_result    TEXT,
  created_at           TEXT NOT NULL,
  finished_at          TEXT,
  PRIMARY KEY (instance_id, stage_id)
);

-- table: subject_versions
CREATE TABLE subject_versions (
  subject_id   TEXT NOT NULL,
  version      INTEGER NOT NULL,
  subject_json TEXT NOT NULL,
  created_at   TEXT NOT NULL,
  PRIMARY KEY (subject_id, version)
);

-- table: subjects
CREATE TABLE subjects (
  subject_id        TEXT PRIMARY KEY,
  name              TEXT NOT NULL,
  kind              TEXT NOT NULL,
  description       TEXT NOT NULL DEFAULT '',
  cover_material_id TEXT,
  material_ids_json TEXT NOT NULL DEFAULT '[]',
  traits_json       TEXT NOT NULL DEFAULT '[]',
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL
, voice_material_id TEXT, version INTEGER NOT NULL DEFAULT 1);

-- table: tasks
CREATE TABLE tasks (
  task_handle    TEXT PRIMARY KEY,
  pipeline       TEXT NOT NULL,
  tier           TEXT NOT NULL,
  inputs_json    TEXT NOT NULL,
  output_json    TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  status         TEXT NOT NULL,
  run_id         TEXT,
  error_code     TEXT,
  error_message  TEXT,
  error_fix      TEXT,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL,
  UNIQUE(idempotency_key)
);

-- table: template_cases
CREATE TABLE template_cases (
  template_id      TEXT PRIMARY KEY,
  case_images_json TEXT NOT NULL,
  updated_at       TEXT NOT NULL
);

-- table: workflow_document_revisions
CREATE TABLE workflow_document_revisions (
      project_id TEXT NOT NULL,
      workflow_id TEXT NOT NULL,
      revision INTEGER NOT NULL,
      name TEXT NOT NULL,
      doc_json TEXT NOT NULL,
      io_schema_json TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (project_id, workflow_id, revision)
    );

-- table: workflow_documents
CREATE TABLE workflow_documents (
  project_id      TEXT NOT NULL,
  workflow_id     TEXT NOT NULL,
  name            TEXT NOT NULL,
  revision        INTEGER NOT NULL,
  doc_json        TEXT NOT NULL,
  io_schema_json  TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  PRIMARY KEY (project_id, workflow_id)
);

-- table: workitems
CREATE TABLE workitems (
  workitem_id      TEXT PRIMARY KEY,
  project_id       TEXT,
  intent           TEXT NOT NULL,
  pipeline_id      TEXT,
  recipe_id        TEXT,
  inputs_json      TEXT NOT NULL,
  output_json      TEXT NOT NULL,
  idempotency_key  TEXT NOT NULL,
  status           TEXT NOT NULL,
  current_run_id   TEXT,
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL,
  UNIQUE(idempotency_key)
);

-- index: idx_agent_decisions_run
CREATE INDEX idx_agent_decisions_run ON agent_decision_records(agent_run_id);

-- index: idx_agent_node_state_run
CREATE INDEX idx_agent_node_state_run ON agent_node_state(agent_run_id);

-- index: idx_agent_runs_project
CREATE INDEX idx_agent_runs_project ON agent_runs(project_id, status);

-- index: idx_agent_sessions_project
CREATE INDEX idx_agent_sessions_project ON agent_sessions(project_id);

-- index: idx_attempts_workitem
CREATE INDEX idx_attempts_workitem ON attempts(workitem_id);

-- index: idx_baselines_project
CREATE INDEX idx_baselines_project ON project_baselines(project_id);

-- index: idx_bindings_project
CREATE INDEX idx_bindings_project ON material_bindings(project_id);

-- index: idx_compiled_snapshots_project
CREATE INDEX idx_compiled_snapshots_project ON compiled_snapshots(project_id, graph_revision);

-- index: idx_distribution_runs_delivery
CREATE INDEX idx_distribution_runs_delivery ON distribution_runs(delivery_id);

-- index: idx_distribution_runs_status
CREATE INDEX idx_distribution_runs_status ON distribution_runs(status);

-- index: idx_events_task_seq
CREATE INDEX idx_events_task_seq ON events(task_handle, seq);

-- index: idx_graph_gate_reviews_latest
CREATE INDEX idx_graph_gate_reviews_latest ON graph_gate_reviews(project_id,node_id,created_at DESC);

-- index: idx_graph_node_runs_latest
CREATE INDEX idx_graph_node_runs_latest ON graph_node_runs(project_id,node_id,created_at DESC);

-- index: idx_graph_patch_audit_project
CREATE INDEX idx_graph_patch_audit_project ON graph_patch_audit(project_id, revision);

-- index: idx_graph_revisions_project
CREATE INDEX idx_graph_revisions_project ON graph_revisions(project_id, revision);

-- index: idx_lineages_material
CREATE INDEX idx_lineages_material ON material_lineages(material_id);

-- index: idx_materials_task
CREATE INDEX idx_materials_task ON materials(task_handle);

-- index: idx_materials_v2_sha
CREATE INDEX idx_materials_v2_sha ON materials_v2(sha256);

-- index: idx_materials_v2_sha_project_type
CREATE INDEX idx_materials_v2_sha_project_type ON materials_v2(sha256, project_id, type_id);

-- index: idx_production_materials_id
CREATE INDEX idx_production_materials_id ON production_materials(material_id);

-- index: idx_production_materials_run
CREATE INDEX idx_production_materials_run ON production_materials(run_id);

-- index: idx_production_materials_sha
CREATE INDEX idx_production_materials_sha ON production_materials(sha256);

-- index: idx_recipe_instances_project
CREATE INDEX idx_recipe_instances_project ON recipe_instances(project_id);

-- index: idx_resolutions_task
CREATE INDEX idx_resolutions_task ON resolutions(task_handle);

-- index: idx_stage_gates_instance
CREATE INDEX idx_stage_gates_instance ON stage_gates(instance_id);

-- index: idx_stage_records_instance
CREATE INDEX idx_stage_records_instance ON stage_records(instance_id);

-- index: idx_stage_records_workitem
CREATE INDEX idx_stage_records_workitem ON stage_records(workitem_id);

-- index: idx_subjects_kind
CREATE INDEX idx_subjects_kind ON subjects(kind);

-- index: idx_tasks_status
CREATE INDEX idx_tasks_status ON tasks(status);

-- index: idx_workitems_status_project
CREATE INDEX idx_workitems_status_project ON workitems(status, project_id);
