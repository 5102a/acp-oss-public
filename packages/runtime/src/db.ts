import { machineConfig } from './config/machine.ts';
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type CreativeSkill,
  type WorkflowEntry,
  type CapabilityId,
  type ListMaterialsV2Query,
  imageEditCapabilityForWorkflow,
  DEFAULT_SKILLS,
  DEFAULT_WORKFLOWS,
  DEFAULT_SKILL_ROUTING,
  PROFILES,
} from "@acp/contract";

/**
 * Thin persistence layer over node:sqlite (DatabaseSync). No native build step
 * required; it ships inside Node 24.
 */

export interface TaskRow {
  task_handle: string;
  pipeline: string;
  tier: string;
  inputs_json: string;
  output_json: string;
  idempotency_key: string;
  status: string;
  run_id: string | null;
  error_code: string | null;
  error_message: string | null;
  error_fix: string | null;
  created_at: string;
  updated_at: string;
}

export interface MaterialRow {
  material_id: string;
  task_handle: string;
  kind: string;
  path: string;
  size_bytes: number;
  sha256: string;
  created_at: string;
}

export interface EventRow {
  id: number;
  task_handle: string;
  seq: number;
  type: string;
  payload_json: string;
  at: string;
}

export interface ResolutionRow {
  run_id: string;
  task_handle: string;
  adapter_id: string;
  variant_id: string;
  profile_ref: string | null;
  effective_config_json: string | null;
  created_at: string;
}

export interface ProjectRow {
  project_id: string;
  name: string;
  status: string;
  priority: number;
  max_active_runs: number;
  max_queued_runs: number;
  fairness_weight: number;
  created_at: string;
  updated_at: string;
  archived_at: string | null;
  node_count?: number;
}

export interface BaselineRow {
  baseline_id: string;
  project_id: string;
  version: number;
  locked: number;
  default_pipeline: string | null;
  default_execution_profile_ref: string | null;
  model_revision: string | null;
  lora_bundle: string;
  size_presets: string;
  acceptance_policy: string;
  created_at: string;
  locked_at: string | null;
}

export interface ProposalRow {
  proposal_id: string;
  project_id: string;
  from_version: number;
  to_version: number;
  changes: string;
  status: string;
  created_at: string;
  decided_at: string | null;
}

export interface WorkItemRow {
  workitem_id: string;
  project_id: string | null;
  intent: string;
  pipeline_id: string | null;
  recipe_id: string | null;
  inputs_json: string;
  output_json: string;
  idempotency_key: string;
  status: string;
  current_run_id: string | null;
  created_at: string;
  updated_at: string;
}

export interface RunRow {
  run_id: string;
  workitem_id: string;
  attempt_number: number;
  status: string;
  started_at: string;
  finished_at: string | null;
}

export interface AttemptRow {
  attempt_id: string;
  workitem_id: string;
  run_id: string;
  attempt_number: number;
  parent_attempt_id: string | null;
  status: string;
  error_code: string | null;
  error_message: string | null;
  error_fix: string | null;
  resolution_snapshot_json: string | null;
  input_material_refs: string;
  output_material_ids: string;
  created_at: string;
  finished_at: string | null;
}

export interface MaterialV2Row {
  material_id: string;
  type_id: string;
  sha256: string;
  size_bytes: number;
  mime_type: string;
  storage_object_id: string;
  metadata_json: string;
  project_id: string | null;
  retention_class: string;
  created_at: string;
}

export interface LineageRow {
  lineage_id: string;
  material_id: string;
  derived_from: string;
  produced_by: string | null;
  input_bindings: string;
}

export interface BindingRow {
  binding_id: string;
  project_id: string;
  material_id: string;
  role: string;
  label: string;
  created_at: string;
}

export interface AgentRunRow {
  agent_run_id: string;
  project_id: string;
  goal: string;
  phase: string;
  status: string;
  budget_used_cost: number;
  budget_limit_cost: number;
  paused_reason: string;
  pause_detail: string | null;
  current_snapshot_id: string | null;
  auto_mode: number;
  created_at: string;
  updated_at: string;
}

export interface AgentDecisionRow {
  decision_id: string;
  agent_run_id: string;
  project_id: string;
  phase: string;
  input_facts_json: string;
  chosen_strategy: string;
  patch_json: string | null;
  budget_impact_json: string;
  affected_json: string;
  result_json: string;
  created_at: string;
}

export interface AgentNodeStateRow {
  agent_run_id: string;
  node_id: string;
  status: string;
  output_material_id: string | null;
  error_code: string | null;
  attempt: number;
  updated_at: string;
}

export interface WorkflowDocumentRow {
  project_id: string;
  workflow_id: string;
  name: string;
  revision: number;
  doc_json: string;
  io_schema_json: string;
  updated_at: string;
}

export interface ProfileRow {
  profile_id: string;
  pipeline_id: string;
  locked_fields: string;
  tunable_fields: string;
  model_revision: string | null;
  asset_bundle: string;
  workflow_revision: string | null;
  version: number;
}

export interface DistributionRunRow {
  distribution_run_id: string;
  delivery_id: string;
  platforms_json: string;
  status: string;
  receipts_json: string;
  created_at: string;
  finished_at: string | null;
}

export interface SubjectRow {
  subject_id: string;
  name: string;
  kind: string;
  description: string;
  cover_material_id: string | null;
  material_ids_json: string;
  traits_json: string;
  voice_material_id: string | null;
  version: number;
  created_at: string;
  updated_at: string;
}

export interface AgentBindingRow {
  role: string;
  omp_agent: string;
  label: string;
  blurb: string;
  tools_json: string | null;
  model_hint: string | null;
  updated_at: string;
}

export interface SkillRow {
  skill_id: string;
  slash_cmd: string;
  slash_aliases_json: string;
  name: string;
  category: string;
  blurb: string;
  description: string;
  prompt_template: string;
  task_types_json: string;
  edit_scenes_json: string;
  default_workflow_ids_json: string;
  applicable_roles_json: string;
  applicable_nodes_json: string;
  capability_ids_json: string;
  routing_rules_json: string;
  routing_status: "draft" | "approved";
  source_ref: string | null;
  /** Migration 0055: the built-in a custom copy was made from (null for every built-in and every other skill). */
  copy_of?: string | null;
  is_builtin: number;
  enabled: number;
  updated_at: string;
}

export interface WorkflowEntryRow {
  workflow_id: string;
  capability_id: CapabilityId | null;
  name: string;
  task_types_json: string;
  edit_scenes_json: string;
  model: string;
  recommended: number;
  input_contract_json: string;
  prompt_grammar_ref: string;
  workflow_json_ref: string;
  backend_id: string;
  is_builtin: number;
  enabled: number;
  updated_at: string;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS cloud_execution_queue (
  execution_key TEXT PRIMARY KEY,
  owner_kind TEXT NOT NULL CHECK(owner_kind IN ('node','attempt','task')),
  owner_id TEXT NOT NULL,
  region TEXT NOT NULL CHECK(region IN ('cn','international')),
  state TEXT NOT NULL CHECK(state IN ('queued','active','held','done')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_cloud_execution_queue_region_state ON cloud_execution_queue(region,state,created_at);

CREATE TABLE IF NOT EXISTS tasks (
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
CREATE TABLE IF NOT EXISTS materials (
  material_id TEXT PRIMARY KEY,
  task_handle TEXT NOT NULL,
  kind        TEXT NOT NULL,
  path        TEXT NOT NULL,
  size_bytes  INTEGER NOT NULL,
  sha256      TEXT NOT NULL,
  created_at  TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS events (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  task_handle   TEXT NOT NULL,
  seq           INTEGER NOT NULL,
  type          TEXT NOT NULL,
  payload_json  TEXT NOT NULL,
  at            TEXT NOT NULL,
  UNIQUE(task_handle, seq)
);
CREATE TABLE IF NOT EXISTS resolutions (
  run_id                 TEXT PRIMARY KEY,
  task_handle            TEXT NOT NULL,
  adapter_id             TEXT NOT NULL,
  variant_id             TEXT NOT NULL,
  profile_ref            TEXT,
  effective_config_json  TEXT,
  created_at             TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tasks_status ON tasks(status);
CREATE INDEX IF NOT EXISTS idx_materials_task ON materials(task_handle);
CREATE INDEX IF NOT EXISTS idx_events_task_seq ON events(task_handle, seq);
CREATE INDEX IF NOT EXISTS idx_resolutions_task ON resolutions(task_handle);

-- ===== Increment A: Project / Baseline / WorkItem / Run / Attempt / Material v2 =====
CREATE TABLE IF NOT EXISTS projects (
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
CREATE TABLE IF NOT EXISTS project_baselines (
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
CREATE TABLE IF NOT EXISTS baseline_change_proposals (
  proposal_id    TEXT PRIMARY KEY,
  project_id     TEXT NOT NULL,
  from_version   INTEGER NOT NULL,
  to_version     INTEGER NOT NULL,
  changes        TEXT NOT NULL,
  status         TEXT NOT NULL,
  created_at     TEXT NOT NULL,
  decided_at     TEXT
);
CREATE TABLE IF NOT EXISTS workitems (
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
CREATE TABLE IF NOT EXISTS runs (
  run_id          TEXT PRIMARY KEY,
  workitem_id     TEXT NOT NULL,
  attempt_number  INTEGER NOT NULL,
  status          TEXT NOT NULL,
  started_at      TEXT NOT NULL,
  finished_at     TEXT
);
CREATE TABLE IF NOT EXISTS attempts (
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
CREATE TABLE IF NOT EXISTS materials_v2 (
  material_id        TEXT PRIMARY KEY,
  type_id           TEXT NOT NULL,
  sha256            TEXT NOT NULL,
  size_bytes        INTEGER NOT NULL,
  mime_type          TEXT NOT NULL,
  storage_object_id  TEXT NOT NULL,
  metadata_json      TEXT NOT NULL,
  project_id         TEXT,
  retention_class    TEXT NOT NULL,
  created_at         TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_materials_v2_sha ON materials_v2(sha256);
CREATE TABLE IF NOT EXISTS material_lineages (
  lineage_id      TEXT PRIMARY KEY,
  material_id     TEXT NOT NULL,
  derived_from    TEXT NOT NULL,
  produced_by     TEXT,
  input_bindings  TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS material_bindings (
  binding_id    TEXT PRIMARY KEY,
  project_id    TEXT NOT NULL,
  material_id   TEXT NOT NULL,
  role          TEXT NOT NULL,
  label         TEXT NOT NULL,
  created_at    TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS profiles (
  profile_id       TEXT PRIMARY KEY,
  pipeline_id      TEXT NOT NULL,
  locked_fields    TEXT NOT NULL,
  tunable_fields   TEXT NOT NULL,
  model_revision   TEXT,
  asset_bundle     TEXT NOT NULL,
  workflow_revision TEXT,
  version          INTEGER NOT NULL
);
-- Match bounded list queries without changing their ordering or cursor semantics.
CREATE INDEX IF NOT EXISTS idx_projects_created ON projects(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_tasks_created ON tasks(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_materials_created ON materials(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_workitems_created ON workitems(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_workitems_project_created ON workitems(project_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_materials_v2_created ON materials_v2(created_at DESC, material_id DESC);
CREATE INDEX IF NOT EXISTS idx_materials_v2_project_created ON materials_v2(project_id, created_at DESC, material_id DESC);
CREATE INDEX IF NOT EXISTS idx_materials_v2_type_created ON materials_v2(type_id, created_at DESC, material_id DESC);

CREATE INDEX IF NOT EXISTS idx_workitems_status_project ON workitems(status, project_id);
CREATE INDEX IF NOT EXISTS idx_attempts_workitem ON attempts(workitem_id);
CREATE INDEX IF NOT EXISTS idx_materials_v2_sha_project_type ON materials_v2(sha256, project_id, type_id);
CREATE INDEX IF NOT EXISTS idx_materials_v2_library_visible ON materials_v2(created_at DESC,material_id DESC,type_id,mime_type,sha256,project_id)
WHERE CASE WHEN json_valid(metadata_json) THEN json_extract(metadata_json,'$.style_preset_example') IS NULL ELSE 1 END;
CREATE INDEX IF NOT EXISTS idx_materials_v2_prompt_ids ON materials_v2(material_id)
WHERE CASE WHEN json_valid(metadata_json) THEN json_extract(metadata_json,'$.prompt_asset.version') END=1;
-- Ownership only needs rows that record a copy source; avoid parsing every material's metadata on reads.
CREATE INDEX IF NOT EXISTS idx_materials_v2_copy_source ON materials_v2(
  json_extract(CASE WHEN json_valid(metadata_json) THEN metadata_json ELSE '{}' END,'$.migrated_from_material_id'),
  sha256,material_id
) WHERE json_extract(CASE WHEN json_valid(metadata_json) THEN metadata_json ELSE '{}' END,'$.migrated_from_material_id') IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_lineages_material ON material_lineages(material_id);
CREATE INDEX IF NOT EXISTS idx_baselines_project ON project_baselines(project_id);
CREATE INDEX IF NOT EXISTS idx_bindings_project ON material_bindings(project_id);

-- ===== Increment D: Recipe instances / Stage records / Stage gates =====
CREATE TABLE IF NOT EXISTS recipe_instances (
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
CREATE TABLE IF NOT EXISTS stage_records (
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
CREATE TABLE IF NOT EXISTS stage_gates (
  gate_id         TEXT PRIMARY KEY,
  instance_id     TEXT NOT NULL,
  stage_id        TEXT NOT NULL,
  status          TEXT NOT NULL,
  inspection      TEXT,
  reviewer_note   TEXT,
  decided_at      TEXT,
  UNIQUE(instance_id, stage_id)
);
CREATE INDEX IF NOT EXISTS idx_recipe_instances_project ON recipe_instances(project_id);
CREATE INDEX IF NOT EXISTS idx_stage_records_instance ON stage_records(instance_id);
CREATE INDEX IF NOT EXISTS idx_stage_records_workitem ON stage_records(workitem_id);
CREATE INDEX IF NOT EXISTS idx_stage_gates_instance ON stage_gates(instance_id);

-- ===== v0.3 Increment A: ProjectGraph / revisions / patch audit / canvas =====
CREATE TABLE IF NOT EXISTS project_graphs (
  project_id       TEXT PRIMARY KEY,
  current_revision INTEGER NOT NULL DEFAULT 0,
  updated_at       TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS graph_revisions (
  project_id      TEXT NOT NULL,
  revision        INTEGER NOT NULL,
  parent_revision INTEGER,
  graph_json      TEXT NOT NULL,
  summary         TEXT NOT NULL,
  created_at      TEXT NOT NULL,
  PRIMARY KEY (project_id, revision)
);
CREATE TABLE IF NOT EXISTS graph_patch_audit (
  audit_id      INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id    TEXT NOT NULL,
  revision      INTEGER NOT NULL,
  base_revision INTEGER NOT NULL,
  ops_json      TEXT NOT NULL,
  note          TEXT,
  created_at    TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS canvas_documents (
  project_id  TEXT PRIMARY KEY,
  revision    INTEGER NOT NULL,
  canvas_json TEXT NOT NULL,
  updated_at  TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS workflow_documents (
  project_id      TEXT NOT NULL,
  workflow_id     TEXT NOT NULL,
  name            TEXT NOT NULL,
  revision        INTEGER NOT NULL,
  doc_json        TEXT NOT NULL,
  io_schema_json  TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  PRIMARY KEY (project_id, workflow_id)
);
CREATE TABLE IF NOT EXISTS workflow_document_revisions (
  project_id TEXT NOT NULL,
  workflow_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  name TEXT NOT NULL,
  doc_json TEXT NOT NULL,
  io_schema_json TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (project_id, workflow_id, revision)
);
CREATE TABLE IF NOT EXISTS compiled_snapshots (
  snapshot_id    TEXT PRIMARY KEY,
  project_id     TEXT NOT NULL,
  graph_revision INTEGER NOT NULL,
  snapshot_json  TEXT NOT NULL,
  content_hash   TEXT NOT NULL,
  created_at     TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_graph_revisions_project ON graph_revisions(project_id, revision);
CREATE INDEX IF NOT EXISTS idx_graph_patch_audit_project ON graph_patch_audit(project_id, revision);
CREATE INDEX IF NOT EXISTS idx_compiled_snapshots_project ON compiled_snapshots(project_id, graph_revision);
CREATE TABLE IF NOT EXISTS graph_migration_clones (
  copy_project_id TEXT PRIMARY KEY, source_project_id TEXT NOT NULL,
  source_revision INTEGER NOT NULL, legacy_revision INTEGER NOT NULL,
  converted_revision INTEGER NOT NULL, rolled_back_revision INTEGER,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS graph_node_runs (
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
CREATE INDEX IF NOT EXISTS idx_graph_node_runs_latest ON graph_node_runs(project_id,node_id,created_at DESC);
CREATE TABLE IF NOT EXISTS graph_gate_reviews (
  review_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, node_id TEXT NOT NULL,
  report_material_id TEXT NOT NULL, candidate_material_id TEXT NOT NULL,
  decision TEXT NOT NULL, reason TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_graph_gate_reviews_latest ON graph_gate_reviews(project_id,node_id,created_at DESC);
CREATE TABLE IF NOT EXISTS graph_stylist_selections (
  selection_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, node_id TEXT NOT NULL,
  subject_id TEXT NOT NULL, source_run_id TEXT NOT NULL, output_port TEXT NOT NULL,
  material_id TEXT NOT NULL, previous_subject_version INTEGER NOT NULL,
  new_subject_version INTEGER NOT NULL, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS graph_distribution_retries (
  new_distribution_run_id TEXT PRIMARY KEY, previous_distribution_run_id TEXT NOT NULL,
  project_id TEXT NOT NULL, node_id TEXT NOT NULL, created_at TEXT NOT NULL
);

-- ===== v0.3 Increment B: constrained single-Agent orchestrator =====
CREATE TABLE IF NOT EXISTS agent_runs (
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
CREATE TABLE IF NOT EXISTS agent_decision_records (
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
CREATE TABLE IF NOT EXISTS agent_node_state (
  agent_run_id      TEXT NOT NULL,
  node_id           TEXT NOT NULL,
  status            TEXT NOT NULL,
  output_material_id TEXT,
  error_code        TEXT,
  attempt           INTEGER NOT NULL DEFAULT 0,
  updated_at        TEXT NOT NULL,
  PRIMARY KEY (agent_run_id, node_id)
);
CREATE INDEX IF NOT EXISTS idx_agent_runs_project ON agent_runs(project_id, status);
CREATE INDEX IF NOT EXISTS idx_agent_decisions_run ON agent_decision_records(agent_run_id);
CREATE INDEX IF NOT EXISTS idx_agent_node_state_run ON agent_node_state(agent_run_id);

-- ===== v0.4 Increment G: production media material registry =====
CREATE TABLE IF NOT EXISTS production_materials (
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
CREATE INDEX IF NOT EXISTS idx_production_materials_id ON production_materials(material_id);
CREATE INDEX IF NOT EXISTS idx_production_materials_run ON production_materials(run_id);
CREATE INDEX IF NOT EXISTS idx_production_materials_sha ON production_materials(sha256);
-- ===== Distribution runs =====
CREATE TABLE IF NOT EXISTS distribution_runs (
  distribution_run_id TEXT PRIMARY KEY,
  delivery_id         TEXT NOT NULL,
  platforms_json      TEXT NOT NULL,
  status              TEXT NOT NULL,
  receipts_json       TEXT NOT NULL,
  created_at          TEXT NOT NULL,
  finished_at         TEXT
);
CREATE INDEX IF NOT EXISTS idx_distribution_runs_delivery ON distribution_runs(delivery_id);
CREATE INDEX IF NOT EXISTS idx_distribution_runs_status ON distribution_runs(status);
CREATE TABLE IF NOT EXISTS distribution_run_specs (
  distribution_run_id TEXT NOT NULL, platform TEXT NOT NULL,
  spec_json TEXT NOT NULL, media_sha256 TEXT NOT NULL,
  PRIMARY KEY(distribution_run_id, platform)
);
CREATE TABLE IF NOT EXISTS distribution_run_intents (
  distribution_run_id TEXT PRIMARY KEY,
  intent_sha256 TEXT NOT NULL,
  mode TEXT NOT NULL,
  transport TEXT NOT NULL,
  created_at TEXT NOT NULL,
  retry_of TEXT
);
CREATE INDEX IF NOT EXISTS idx_distribution_run_intents_sha ON distribution_run_intents(intent_sha256);
CREATE INDEX IF NOT EXISTS idx_distribution_run_intents_retry ON distribution_run_intents(retry_of);
-- ===== P0: Global Subjects & Agent Bindings =====
CREATE TABLE IF NOT EXISTS subjects (
  subject_id        TEXT PRIMARY KEY,
  name              TEXT NOT NULL,
  kind              TEXT NOT NULL,
  description       TEXT NOT NULL DEFAULT '',
  cover_material_id TEXT,
  material_ids_json TEXT NOT NULL DEFAULT '[]',
  traits_json       TEXT NOT NULL DEFAULT '[]',
  voice_material_id TEXT,
  version           INTEGER NOT NULL DEFAULT 1,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_subjects_kind ON subjects(kind);
CREATE TABLE IF NOT EXISTS subject_versions (
  subject_id   TEXT NOT NULL,
  version      INTEGER NOT NULL,
  subject_json TEXT NOT NULL,
  created_at   TEXT NOT NULL,
  PRIMARY KEY (subject_id, version)
);

CREATE TABLE IF NOT EXISTS agent_bindings (
  role         TEXT PRIMARY KEY,
  omp_agent    TEXT NOT NULL,
  label        TEXT NOT NULL,
  blurb        TEXT NOT NULL DEFAULT '',
  tools_json   TEXT,
  model_hint   TEXT,
  updated_at   TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS template_cases (
  template_id      TEXT PRIMARY KEY,
  case_images_json TEXT NOT NULL,
  updated_at       TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS agent_sessions (
  session_id   TEXT PRIMARY KEY,
  project_id   TEXT NOT NULL,
  session_json TEXT NOT NULL,
  updated_at   TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_agent_sessions_project ON agent_sessions(project_id);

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
  capability_id       TEXT CHECK (capability_id IS NULL OR capability_id IN ('regular_edit','high_res_local_edit','outpaint')),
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
CREATE TABLE IF NOT EXISTS production_evaluations (
  run_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, idempotency_key TEXT NOT NULL,
  request_hash TEXT NOT NULL, closure_hash TEXT NOT NULL, result_json TEXT NOT NULL,
  created_at TEXT NOT NULL, UNIQUE(project_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_production_evaluations_project ON production_evaluations(project_id, created_at);
`;

function rowToSkill(r: SkillRow): CreativeSkill {
  return {
    skill_id: r.skill_id,
    slash_cmd: r.slash_cmd,
    slash_aliases: JSON.parse(r.slash_aliases_json || "[]"),
    name: r.name,
    category: r.category as CreativeSkill["category"],
    blurb: r.blurb,
    description: r.description,
    prompt_template: r.prompt_template,
    task_types: JSON.parse(r.task_types_json || "[]"),
    edit_scenes: JSON.parse(r.edit_scenes_json || "[]"),
    default_workflow_ids: JSON.parse(r.default_workflow_ids_json || "{}"),
    applicable_roles: JSON.parse(r.applicable_roles_json || "[]"),
    applicable_nodes: JSON.parse(r.applicable_nodes_json || "[]"),
    capability_ids: JSON.parse(r.capability_ids_json || "[]"),
    routing_rules: JSON.parse(r.routing_rules_json || "[]"),
    routing_status: r.routing_status ?? "draft",
    ...(r.source_ref ? { source_ref: r.source_ref } : {}),
    ...(r.copy_of ? { copy_of: r.copy_of } : {}),
    is_builtin: Boolean(r.is_builtin),
    enabled: Boolean(r.enabled),
    updated_at: r.updated_at,
  };
}

function rowToWorkflowEntry(r: WorkflowEntryRow): WorkflowEntry {
  return {
    workflow_id: r.workflow_id,
    ...(r.capability_id ? { capability_id: r.capability_id } : {}),
    name: r.name,
    task_types: JSON.parse(r.task_types_json || "[]"),
    edit_scenes: JSON.parse(r.edit_scenes_json || "[]"),
    model: r.model as WorkflowEntry["model"],
    recommended: Boolean(r.recommended),
    input_contract: JSON.parse(r.input_contract_json || '{"base":0,"refs":0}'),
    prompt_grammar_ref: r.prompt_grammar_ref,
    workflow_json_ref: r.workflow_json_ref,
    backend_id: r.backend_id,
    is_builtin: Boolean(r.is_builtin),
    enabled: Boolean(r.enabled),
  };
}

/** Caller holds the database write transaction, including during host startup migrations. */
export function acquireRuntimeHostLeaseInTransaction(db: DatabaseSync, ownerId: string, nowMs: number, ttlMs: number): boolean {
  if (!db.isTransaction) throw new Error("Runtime host lease acquisition requires a write transaction");
  if (!ownerId || !Number.isSafeInteger(nowMs) || !Number.isSafeInteger(ttlMs) || ttlMs <= 0) throw new Error("Invalid runtime host lease arguments");
  const current = db.prepare("SELECT owner_id,expires_at_ms FROM runtime_host_leases WHERE resource='primary'")
    .get() as { owner_id: string; expires_at_ms: number } | undefined;
  if (current && current.owner_id !== ownerId && current.expires_at_ms > nowMs) return false;
  db.prepare(`INSERT INTO runtime_host_leases(resource,owner_id,heartbeat_at_ms,expires_at_ms)
    VALUES('primary',?,?,?) ON CONFLICT(resource) DO UPDATE SET
    owner_id=excluded.owner_id,heartbeat_at_ms=excluded.heartbeat_at_ms,expires_at_ms=excluded.expires_at_ms`)
    .run(ownerId, nowMs, nowMs + ttlMs);
  return true;
}

export class Store {
  private transactionDepth = 0;
  private hasTableStatement?: StatementSync;
  private projectJsonEach?: 'json_each' | 'jsonb_each';
  private readonly workbenchProjects = new Map<'image' | 'video', { stamp: string; rows: ProjectRow[] }>();
  private readonly eventObservers = new Set<(event: EventRow) => void>();
  subscribeEvents(observer: (event: EventRow) => void): () => void {
    this.eventObservers.add(observer); return () => { this.eventObservers.delete(observer); };
  }
  readonly db: DatabaseSync;
  readonly schemaMode: "legacy" | "versioned";

  constructor(file: string, options: { schemaMode?: "legacy" | "versioned" } = {}) {
    this.schemaMode = options.schemaMode ?? "legacy";
    this.db = new DatabaseSync(file);
    try {
      this.db.exec("PRAGMA busy_timeout = 5000;");
      this.db.exec("PRAGMA journal_mode = WAL;");
      this.db.exec("PRAGMA foreign_keys = ON;");
      const hadSkillsTable = Boolean(this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='skills'").get());
      if (this.schemaMode === "versioned") {
        const marker = this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='schema_migrations'").get();
        if (!marker) throw new Error("Versioned Store requires numbered migrations before construction.");
      } else {
        // Compatibility startup only. The versioned path owns all schema changes
        // through numbered migrations and must never run these conditional DDLs.
        this.migrateProductionMaterials();
        this.migrateMaterialDescriptors();
        this.db.exec(SCHEMA);
        this.migrateWorkflowCapability();
        this.migrateSubjectColumns();
        this.migrateSkillRouting(hadSkillsTable);
      }
      if (this.schemaMode === "legacy") {
        this.backfillWorkflowRevisions();
        this.seedSkillsAndWorkflows(!hadSkillsTable);
        this.migrateFunctionalWorkflowRouting();
        this.applyLegacyRoutingMigration("functional-routing-reasons-v14", "0014-functional-routing-reasons.sql");
        this.applyLegacyRoutingMigration("yue2-mulacover-music-v17", "0017-yue2-mulacover-music.sql");
        this.applyLegacyRoutingMigration("digital-human-singing-v18", "0018-digital-human-singing.sql");
        this.applyLegacyRoutingMigration("music-production-catalog-v21", "0021-music-production-catalog.sql");
        this.applyLegacyRoutingMigration("reference-mv-skills-v25", "0025-reference-mv-skills.sql");
      }
    } catch (error) {
      this.hasTableStatement = undefined;
      this.db.close();
      throw error;
    }
  }

  /** Run versioned data initialization explicitly after numbered DDL succeeds. */
  initializeVersionedData(): void {
    if (this.schemaMode !== "versioned") throw new Error("Versioned data initialization requires versioned Store mode.");
    // Catalog content is frozen in migration 0007, not rewritten on startup.
    // A user deletion or edit must survive reopening the database.
    const version = (this.db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
    if (version < 7) throw new Error("Versioned catalogue requires migration 0007 before initialization.");
  }

  private backfillWorkflowRevisions(): void {
    this.db.exec(`INSERT OR IGNORE INTO workflow_document_revisions
      (project_id,workflow_id,revision,name,doc_json,io_schema_json,updated_at)
      SELECT project_id,workflow_id,revision,name,doc_json,io_schema_json,updated_at FROM workflow_documents;`);
  }

  private migrateWorkflowCapability(): void {
    const columns = this.db.prepare("PRAGMA table_info(workflow_entries)").all() as unknown as { name: string }[];
    if (!columns.some((column) => column.name === "capability_id")) {
      this.db.exec("ALTER TABLE workflow_entries ADD COLUMN capability_id TEXT CHECK (capability_id IS NULL OR capability_id IN ('regular_edit','high_res_local_edit','outpaint'))");
    }
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_workflow_entries_capability ON workflow_entries(capability_id)");
  }

  /** Upgrade legacy columns once; routing edits survive future opens. */
  private migrateSkillRouting(hadSkillsTable: boolean): void {
    const columns = new Set((this.db.prepare("PRAGMA table_info(skills)").all() as Array<{ name: string }>).map((row) => row.name));
    const needsDefaults = !columns.has("routing_rules_json");
    if (!columns.has("capability_ids_json")) this.db.exec("ALTER TABLE skills ADD COLUMN capability_ids_json TEXT NOT NULL DEFAULT '[]'");
    if (!columns.has("routing_rules_json")) this.db.exec("ALTER TABLE skills ADD COLUMN routing_rules_json TEXT NOT NULL DEFAULT '[]'");
    if (!columns.has("routing_status")) this.db.exec("ALTER TABLE skills ADD COLUMN routing_status TEXT NOT NULL DEFAULT 'draft' CHECK (routing_status IN ('draft','approved'))");
    if (!columns.has("source_ref")) this.db.exec("ALTER TABLE skills ADD COLUMN source_ref TEXT");
    if (!columns.has("copy_of")) this.db.exec("ALTER TABLE skills ADD COLUMN copy_of TEXT");
    if (needsDefaults) {
      // These Skill ids are introduced with routing. Add them once when upgrading
      // an existing legacy store; deleted pre-routing built-ins stay deleted.
      if (hadSkillsTable) {
        const originalIds = new Set(["krea2-image-gen", "image-edit-forge", "asset-forge", "comfy-drama-studio", "h3-prompt-writing", "dance-motion-transfer", "humanizer", "social-publisher"]);
        for (const skill of DEFAULT_SKILLS) {
          if (!originalIds.has(skill.skill_id) && !this.getSkill(skill.skill_id)) this.insertSkill(skill);
        }
      }
      const update = this.db.prepare(`UPDATE skills SET capability_ids_json = ?, routing_rules_json = ?, routing_status = ?, source_ref = ?
        WHERE skill_id = ? AND is_builtin = 1 AND capability_ids_json = '[]' AND routing_rules_json = '[]'`);
      for (const [skillId, routing] of Object.entries(DEFAULT_SKILL_ROUTING)) {
        update.run(JSON.stringify(routing.capability_ids), JSON.stringify(routing.routing_rules), routing.routing_status, routing.source_ref ?? null, skillId);
      }
    }
  }

  /** Apply the same immutable v13 data rewrite once for compatibility stores. */
  private migrateFunctionalWorkflowRouting(): void {
    this.applyLegacyRoutingMigration("functional-routing-v13", "0013-functional-workflow-routing.sql");
  }

  private applyLegacyRoutingMigration(marker: string, filename: string): void {
    if (this.db.prepare("SELECT 1 FROM legacy_catalog_seed_state WHERE catalog = ?").get(marker)) return;
    const migration = join(dirname(fileURLToPath(import.meta.url)), "../migrations", filename);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.exec(readFileSync(migration, "utf8"));
      this.db.prepare("INSERT INTO legacy_catalog_seed_state (catalog, initialized_at) VALUES (?, ?)").run(marker, new Date().toISOString());
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private migrateSubjectColumns(): void {
    const columns = new Set((this.db.prepare("PRAGMA table_info(subjects)").all() as Array<{ name: string }>).map((row) => row.name));
    if (!columns.has("voice_material_id")) this.db.exec("ALTER TABLE subjects ADD COLUMN voice_material_id TEXT");
    if (!columns.has("version")) this.db.exec("ALTER TABLE subjects ADD COLUMN version INTEGER NOT NULL DEFAULT 1");
  }

  private migrateMaterialDescriptors(): void {
    const table = this.db.prepare(`SELECT sql FROM sqlite_master WHERE type='table' AND name='materials_v2'`).get() as { sql: string } | undefined;
    if (!table || !/UNIQUE\s*\(\s*sha256\s*\)/i.test(table.sql)) return;
    this.db.exec(`
      BEGIN IMMEDIATE;
      CREATE TABLE materials_v2_rebuilt (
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
      INSERT INTO materials_v2_rebuilt SELECT * FROM materials_v2;
      DROP TABLE materials_v2;
      ALTER TABLE materials_v2_rebuilt RENAME TO materials_v2;
      CREATE INDEX idx_materials_v2_sha ON materials_v2(sha256);
      COMMIT;
    `);
  }


  private migrateProductionMaterials(): void {
    const table = this.db.prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='production_materials'`).get() as { name: string } | undefined;
    if (!table) return;
    const columns = this.db.prepare(`PRAGMA table_info(production_materials)`).all() as unknown as { name: string }[];
    if (columns.some((column) => column.name === "record_id")) return;
    this.db.exec(`
      BEGIN IMMEDIATE;
      ALTER TABLE production_materials RENAME TO production_materials_legacy;
      CREATE TABLE production_materials (
        record_id TEXT PRIMARY KEY,
        material_id TEXT NOT NULL,
        type TEXT NOT NULL,
        path TEXT NOT NULL,
        sha256 TEXT NOT NULL,
        lineage_input_ids TEXT NOT NULL,
        run_id TEXT,
        snapshot_id TEXT,
        created_at TEXT NOT NULL
      );
      INSERT INTO production_materials
        (record_id,material_id,type,path,sha256,lineage_input_ids,run_id,snapshot_id,created_at)
      SELECT COALESCE(run_id, 'legacy') || ':' || material_id,
        material_id,type,path,sha256,lineage_input_ids,run_id,snapshot_id,created_at
      FROM production_materials_legacy;
      DROP TABLE production_materials_legacy;
      COMMIT;
    `);
  }
  // ---- tasks ----
  insertTask(t: TaskRow): void {
    this.db
      .prepare(
        `INSERT INTO tasks
         (task_handle,pipeline,tier,inputs_json,output_json,idempotency_key,status,run_id,
          error_code,error_message,error_fix,created_at,updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        t.task_handle, t.pipeline, t.tier, t.inputs_json, t.output_json, t.idempotency_key,
        t.status, t.run_id, t.error_code, t.error_message, t.error_fix, t.created_at, t.updated_at,
      );
  }

  getTaskByHandle(taskHandle: string): TaskRow | undefined {
    return this.db.prepare(`SELECT * FROM tasks WHERE task_handle = ?`).get(taskHandle) as TaskRow | undefined;
  }

  getTaskByIdempotency(key: string): TaskRow | undefined {
    return this.db.prepare(`SELECT * FROM tasks WHERE idempotency_key = ?`).get(key) as TaskRow | undefined;
  }

  getTaskByRunId(runId: string): TaskRow | undefined {
    return this.db.prepare(`SELECT * FROM tasks WHERE run_id = ?`).get(runId) as TaskRow | undefined;
  }

  nextQueuedTask(): TaskRow | undefined {
    return this.db
      .prepare(`SELECT * FROM tasks WHERE status = 'queued' ORDER BY created_at ASC, task_handle ASC LIMIT 1`)
      .get() as TaskRow | undefined;
  }

  listTasks(): TaskRow[] {
    return this.db.prepare(`SELECT * FROM tasks ORDER BY created_at DESC LIMIT 500`).all() as unknown as TaskRow[];
  }

  listRunningTasks(): TaskRow[] {
    return this.db.prepare(`SELECT * FROM tasks WHERE status = 'running'`).all() as unknown as TaskRow[];
  }

  updateTaskStatus(
    taskHandle: string,
    status: string,
    runId: string | null,
    err: { code: string | null; message: string | null; fix: string | null },
    now: string,
  ): void {
    this.db
      .prepare(
        `UPDATE tasks SET status=?, run_id=?, error_code=?, error_message=?, error_fix=?, updated_at=?
         WHERE task_handle=?`,
      )
      .run(status, runId, err.code, err.message, err.fix, now, taskHandle);
  }

  // ---- materials ----
  insertMaterial(m: MaterialRow): void {
    this.db
      .prepare(
        `INSERT INTO materials (material_id,task_handle,kind,path,size_bytes,sha256,created_at)
         VALUES (?,?,?,?,?,?,?)`,
      )
      .run(m.material_id, m.task_handle, m.kind, m.path, m.size_bytes, m.sha256, m.created_at);
  }

  getMaterial(materialId: string): MaterialRow | undefined {
    return this.db.prepare(`SELECT * FROM materials WHERE material_id = ?`).get(materialId) as MaterialRow | undefined;
  }

  listMaterials(): MaterialRow[] {
    return this.db.prepare(`SELECT * FROM materials ORDER BY created_at DESC LIMIT 1000`).all() as unknown as MaterialRow[];
  }

  // ---- resolution snapshots ----
  insertResolution(r: ResolutionRow): void {
    this.db
      .prepare(
        `INSERT INTO resolutions
         (run_id,task_handle,adapter_id,variant_id,profile_ref,effective_config_json,created_at)
         VALUES (?,?,?,?,?,?,?)`,
      )
      .run(r.run_id, r.task_handle, r.adapter_id, r.variant_id, r.profile_ref, r.effective_config_json, r.created_at);
  }

  getResolution(runId: string): ResolutionRow | undefined {
    return this.db.prepare(`SELECT * FROM resolutions WHERE run_id = ?`).get(runId) as ResolutionRow | undefined;
  }

  // ---- events (outbox) ----
  nextSeq(taskHandle: string): number {
    const row = this.db.prepare(`SELECT COALESCE(MAX(seq),0) AS maxseq FROM events WHERE task_handle = ?`).get(taskHandle) as
      | { maxseq: number }
      | undefined;
    return (row?.maxseq ?? 0) + 1;
  }

  insertEvent(e: EventRow): void {
    this.db
      .prepare(`INSERT INTO events (task_handle,seq,type,payload_json,at) VALUES (?,?,?,?,?)`)
      .run(e.task_handle, e.seq, e.type, e.payload_json, e.at);
    if (this.eventObservers.size) queueMicrotask(() => {
      try {
        // Emit only after the synchronous transaction has settled and only if the exact event survived it.
        if (!this.db.prepare('SELECT 1 FROM events WHERE task_handle=? AND seq=? AND type=? AND payload_json=? AND at=?').get(e.task_handle, e.seq, e.type, e.payload_json, e.at)) return;
        for (const observer of this.eventObservers) try { observer(e); } catch { /* Reading a UI update never changes execution. */ }
      } catch { /* The store may have closed before the observation callback. */ }
    });
  }

  listEvents(taskHandle: string, sinceSeq = 0): EventRow[] {
    return this.db
      .prepare(`SELECT * FROM events WHERE task_handle = ? AND seq > ? ORDER BY seq ASC`)
      .all(taskHandle, sinceSeq) as unknown as EventRow[];
  }

  /** WorkItem IDs occupy the same ordered outbox namespace as legacy task handles. */
  insertWorkItemEvent(workitemId: string, type: string, payload: Record<string, unknown>, at: string): void {
    this.insertEvent({ id: 0, task_handle: workitemId, seq: this.nextSeq(workitemId), type, payload_json: JSON.stringify(payload), at });
  }

  close(): void {
    this.eventObservers.clear();
    this.hasTableStatement = undefined;
    this.db.close();
  }

  transaction<T>(work: () => T): T {
    // Application services can compose existing atomic operations without a second BEGIN.
    const nested = this.transactionDepth > 0, savepoint = `acp_nested_${this.transactionDepth}`;
    this.db.exec(nested ? `SAVEPOINT ${savepoint}` : 'BEGIN IMMEDIATE');
    this.transactionDepth++;
    try {
      const result = work();
      this.db.exec(nested ? `RELEASE SAVEPOINT ${savepoint}` : 'COMMIT');
      return result;
    } catch (error) {
      if (nested) { this.db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`); this.db.exec(`RELEASE SAVEPOINT ${savepoint}`); }
      else this.db.exec('ROLLBACK');
      throw error;
    } finally { this.transactionDepth--; }
  }

  /** One owner per versioned SQLite database; transaction serializes competing hosts. */
  acquireRuntimeHostLease(ownerId: string, nowMs: number, ttlMs: number): boolean {
    if (this.schemaMode !== "versioned") throw new Error("Runtime host lease requires versioned schema mode");
    return this.transaction(() => acquireRuntimeHostLeaseInTransaction(this.db, ownerId, nowMs, ttlMs));
  }

  renewRuntimeHostLease(ownerId: string, nowMs: number, ttlMs: number): boolean {
    if (this.schemaMode !== "versioned") throw new Error("Runtime host lease requires versioned schema mode");
    if (!ownerId || !Number.isSafeInteger(nowMs) || !Number.isSafeInteger(ttlMs) || ttlMs <= 0) throw new Error("Invalid runtime host lease arguments");
    const result = this.db.prepare(`UPDATE runtime_host_leases SET heartbeat_at_ms=?,expires_at_ms=?
      WHERE resource='primary' AND owner_id=? AND expires_at_ms>?`).run(nowMs, nowMs + ttlMs, ownerId, nowMs);
    return result.changes === 1;
  }

  releaseRuntimeHostLease(ownerId: string): boolean {
    if (this.schemaMode !== "versioned") throw new Error("Runtime host lease requires versioned schema mode");
    if (!ownerId) throw new Error("Invalid runtime host lease owner");
    return this.db.prepare("DELETE FROM runtime_host_leases WHERE resource='primary' AND owner_id=?").run(ownerId).changes === 1;
  }

  // ===== projects =====
  insertProject(p: ProjectRow): void {
    this.db
      .prepare(
        `INSERT INTO projects
         (project_id,name,status,priority,max_active_runs,max_queued_runs,fairness_weight,created_at,updated_at,archived_at)
         VALUES (?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        p.project_id, p.name, p.status, p.priority, p.max_active_runs,
        p.max_queued_runs, p.fairness_weight, p.created_at, p.updated_at, p.archived_at,
      );
  }
  getProject(projectId: string): ProjectRow | undefined {
    return this.db.prepare(`SELECT * FROM projects WHERE project_id = ?`).get(projectId) as ProjectRow | undefined;
  }
  /** Projects that were deleted for good (migration 0055 tombstones) are not listed. */
  /** Debug projects (a generated_output_project_policies row) are hidden unless `includeDebug`: product-spec 9.3, debug generation leaves no visible project. */
  listProjects(options: { includeDebug?: boolean; includeNodeCount?: boolean; workbench?: 'image' | 'video' } = {}): ProjectRow[] {
    // SQLite tracks own writes and other connections separately; reads inside a transaction may roll back.
    const cacheKey = options.workbench && !options.includeDebug && !options.includeNodeCount && !this.db.isTransaction ? options.workbench : undefined;
    const dbState = cacheKey && this.db.prepare("SELECT data_version, schema_version, total_changes() AS changes FROM pragma_data_version, pragma_schema_version").get();
    const stamp = dbState && `${dbState.data_version}:${dbState.schema_version}:${dbState.changes}`;
    const cached = cacheKey && this.workbenchProjects.get(cacheKey);
    if (cached && cached.stamp === stamp) return cached.rows.map(row => ({ ...row }));
    // JSONB avoids reserializing each node; early Node 24 builds still need json_each.
    if (options.workbench && this.projectJsonEach === undefined) {
      try { this.db.prepare("SELECT 1 FROM jsonb_each('[]')").all(); this.projectJsonEach = 'jsonb_each'; }
      catch (error) {
        if (!(error instanceof Error) || !error.message.includes('no such table: jsonb_each')) throw error;
        this.projectJsonEach = 'json_each';
      }
    }
    const where = [
      ...(this.hasTable("project_purges") ? ["NOT EXISTS (SELECT 1 FROM project_purges x WHERE x.project_id = p.project_id)"] : []),
      ...(!options.includeDebug && this.hasTable("generated_output_project_policies") ? ["NOT EXISTS (SELECT 1 FROM generated_output_project_policies d WHERE d.project_id = p.project_id)"] : []),
    ];
    const scope = where.length ? ` WHERE ${where.join(" AND ")}` : "";
    // Keep the same project window as listProjects; only classification moves into SQL.
    const source = options.workbench ? `(SELECT p.* FROM projects p${scope} ORDER BY p.created_at DESC LIMIT 500) p` : "projects p";
    const filter = options.workbench ? ` WHERE EXISTS (SELECT 1 FROM ${this.projectJsonEach}(g.graph_json, '$.nodes') n WHERE json_extract(n.value, '$.id')=? AND json_extract(n.value, '$.params.workbench_kind')=?)` : scope;
    const nodeCount = "json_array_length(g.graph_json, '$.nodes')";
    const indexedCount = options.includeNodeCount && !options.workbench && this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND tbl_name='graph_revisions' AND name='idx_graph_revision_node_count'").get();
    // Valid snapshots read stored index expressions; nonstandard snapshots retain the original SQL behavior.
    const countExpression = indexedCount ? `CASE WHEN json_valid(g.graph_json) THEN CASE WHEN json_valid(g.graph_json) THEN ${nodeCount} END ELSE ${nodeCount} END` : nodeCount;
    const counts = options.includeNodeCount ? `, COALESCE(${countExpression}, 0) AS node_count` : "";
    const joins = options.includeNodeCount || options.workbench ? ` LEFT JOIN project_graphs pg ON pg.project_id=p.project_id LEFT JOIN graph_revisions g${indexedCount ? " INDEXED BY idx_graph_revision_node_count" : ""} ON g.project_id=pg.project_id AND g.revision=pg.current_revision` : "";
    const rows = this.db.prepare(`SELECT p.*${counts} FROM ${source}${joins}${filter} ORDER BY p.created_at DESC LIMIT 500`)
      .all(...(options.workbench ? [`${options.workbench}_workspace`, `${options.workbench}-v1`] : [])) as unknown as ProjectRow[];
    if (cacheKey && stamp) this.workbenchProjects.set(cacheKey, { stamp, rows: rows.map(row => ({ ...row })) });
    return rows;
  }
  isDebugProject(projectId: string): boolean {
    return this.hasTable("generated_output_project_policies") && Boolean(this.db.prepare("SELECT 1 FROM generated_output_project_policies WHERE project_id=?").get(projectId));
  }
  hasTable(name: string): boolean {
    return Boolean((this.hasTableStatement ??= this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?")).get(name));
  }
  /** true when the project was deleted for good (a migration 0055 tombstone exists). */
  isProjectPurged(projectId: string): boolean {
    return this.hasTable("project_purges") && Boolean(this.db.prepare("SELECT 1 FROM project_purges WHERE project_id=?").get(projectId));
  }
  /** true while a permanent delete of the project has started and not finished (a migration 0058 project_purge_runs row exists): part of it is already erased. */
  isProjectPurgeInProgress(projectId: string): boolean {
    return this.hasTable("project_purge_runs") && Boolean(this.db.prepare("SELECT 1 FROM project_purge_runs WHERE project_id=?").get(projectId));
  }
  updateProjectAfterArchive(projectId: string, status: string, archivedAt: string | null, updatedAt: string): void {
    this.db.prepare(`UPDATE projects SET status=?, archived_at=?, updated_at=? WHERE project_id=?`)
      .run(status, archivedAt, updatedAt, projectId);
  }

  // ===== baselines =====
  insertBaseline(b: BaselineRow): void {
    this.db
      .prepare(
        `INSERT INTO project_baselines
         (baseline_id,project_id,version,locked,default_pipeline,default_execution_profile_ref,
          model_revision,lora_bundle,size_presets,acceptance_policy,created_at,locked_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        b.baseline_id, b.project_id, b.version, b.locked, b.default_pipeline,
        b.default_execution_profile_ref, b.model_revision, b.lora_bundle, b.size_presets,
        b.acceptance_policy, b.created_at, b.locked_at,
      );
  }
  getBaseline(baselineId: string): BaselineRow | undefined {
    return this.db.prepare(`SELECT * FROM project_baselines WHERE baseline_id = ?`).get(baselineId) as BaselineRow | undefined;
  }
  getBaselineByVersion(projectId: string, version: number): BaselineRow | undefined {
    return this.db.prepare(`SELECT * FROM project_baselines WHERE project_id = ? AND version = ?`)
      .get(projectId, version) as BaselineRow | undefined;
  }
  getCurrentBaseline(projectId: string): BaselineRow | undefined {
    return this.db
      .prepare(`SELECT * FROM project_baselines WHERE project_id = ? ORDER BY version DESC LIMIT 1`)
      .get(projectId) as BaselineRow | undefined;
  }
  listBaselines(projectId: string): BaselineRow[] {
    return this.db.prepare(`SELECT * FROM project_baselines WHERE project_id = ? ORDER BY version ASC`)
      .all(projectId) as unknown as BaselineRow[];
  }
  lockBaseline(baselineId: string, locked: number, lockedAt: string | null): void {
    this.db.prepare(`UPDATE project_baselines SET locked=?, locked_at=? WHERE baseline_id=?`)
      .run(locked, lockedAt, baselineId);
  }
  nextBaselineVersion(projectId: string): number {
    const row = this.db
      .prepare(`SELECT COALESCE(MAX(version),0) AS v FROM project_baselines WHERE project_id = ?`)
      .get(projectId) as { v: number } | undefined;
    return (row?.v ?? 0) + 1;
  }

  // ===== baseline change proposals =====
  insertProposal(p: ProposalRow): void {
    this.db
      .prepare(
        `INSERT INTO baseline_change_proposals
         (proposal_id,project_id,from_version,to_version,changes,status,created_at,decided_at)
         VALUES (?,?,?,?,?,?,?,?)`,
      )
      .run(
        p.proposal_id, p.project_id, p.from_version, p.to_version, p.changes,
        p.status, p.created_at, p.decided_at,
      );
  }
  getProposal(proposalId: string): ProposalRow | undefined {
    return this.db.prepare(`SELECT * FROM baseline_change_proposals WHERE proposal_id = ?`).get(proposalId) as ProposalRow | undefined;
  }
  listProposals(projectId: string): ProposalRow[] {
    return this.db
      .prepare(`SELECT * FROM baseline_change_proposals WHERE project_id = ? ORDER BY created_at DESC, proposal_id DESC`)
      .all(projectId) as unknown as ProposalRow[];
  }
  decideProposal(proposalId: string, status: string, decidedAt: string): void {
    this.db.prepare(`UPDATE baseline_change_proposals SET status=?, decided_at=? WHERE proposal_id=?`)
      .run(status, decidedAt, proposalId);
  }

  // ===== workitems =====
  insertWorkItem(w: WorkItemRow): void {
    this.db
      .prepare(
        `INSERT INTO workitems
         (workitem_id,project_id,intent,pipeline_id,recipe_id,inputs_json,output_json,
          idempotency_key,status,current_run_id,created_at,updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        w.workitem_id, w.project_id, w.intent, w.pipeline_id, w.recipe_id, w.inputs_json,
        w.output_json, w.idempotency_key, w.status, w.current_run_id, w.created_at, w.updated_at,
      );
  }
  getWorkItem(workitemId: string): WorkItemRow | undefined {
    return this.db.prepare(`SELECT * FROM workitems WHERE workitem_id = ?`).get(workitemId) as WorkItemRow | undefined;
  }
  getWorkItemByIdempotency(key: string): WorkItemRow | undefined {
    return this.db.prepare(`SELECT * FROM workitems WHERE idempotency_key = ?`).get(key) as WorkItemRow | undefined;
  }
  listWorkItems(projectId?: string): WorkItemRow[] {
    if (projectId) {
      return this.db.prepare(`SELECT * FROM workitems WHERE project_id = ? ORDER BY created_at DESC LIMIT 500`)
        .all(projectId) as unknown as WorkItemRow[];
    }
    return this.db.prepare(`SELECT * FROM workitems ORDER BY created_at DESC LIMIT 500`).all() as unknown as WorkItemRow[];
  }
  nextQueuedWorkItem(): WorkItemRow | undefined {
    return this.db
      .prepare(`SELECT * FROM workitems WHERE status = 'queued' ORDER BY created_at ASC, workitem_id ASC LIMIT 1`)
      .get() as WorkItemRow | undefined;
  }
  listRunningWorkItems(): WorkItemRow[] {
    return this.db.prepare(`SELECT * FROM workitems WHERE status = 'running'`).all() as unknown as WorkItemRow[];
  }
  listInterruptedWorkItems(): WorkItemRow[] {
    return this.db.prepare(`SELECT * FROM workitems WHERE status IN ('unknown', 'reconciling') ORDER BY updated_at ASC, workitem_id ASC`)
      .all() as unknown as WorkItemRow[];
  }
  updateWorkItemStatus(
    workitemId: string,
    status: string,
    currentRunId: string | null,
    now: string,
  ): void {
    this.db.prepare(`UPDATE workitems SET status=?, current_run_id=?, updated_at=? WHERE workitem_id=?`)
      .run(status, currentRunId, now, workitemId);
  }

  /** Claim a queued WorkItem and create its Run/Attempt as one durable transition. */
  claimQueuedWorkItem(workitemId: string, run: RunRow, attempt: AttemptRow, now: string): boolean {
    return this.transaction(() => {
      const workitem = this.getWorkItem(workitemId);
      if (!workitem || workitem.status !== "queued") return false;
      if (run.workitem_id !== workitemId || attempt.workitem_id !== workitemId ||
          attempt.run_id !== run.run_id || attempt.attempt_number !== run.attempt_number ||
          run.attempt_number !== this.maxAttemptNumber(workitemId) + 1) {
        throw new Error("WorkItem claim has inconsistent Run/Attempt identity");
      }
      this.insertRun(run);
      this.insertAttempt(attempt);
      this.updateWorkItemStatus(workitemId, "running", run.run_id, now);
      this.insertWorkItemEvent(workitemId, "run.started", { run_id: run.run_id }, now);
      return true;
    });
  }

  // ===== Increment D: multi-project fair scheduler queries =====
  /**
   * All queued workitems joined with their project's scheduling metadata.
   * Workitems without a project get a NULL project_priority (treated as lowest).
   */
  listQueuedWorkItemsWithProject(): (WorkItemRow & {
    project_priority: number | null;
    project_status: string | null;
    project_max_active_runs: number | null;
  })[] {
    return this.db
      .prepare(
        `SELECT w.*, p.priority AS project_priority, p.status AS project_status,
                p.max_active_runs AS project_max_active_runs
         FROM workitems w LEFT JOIN projects p ON w.project_id = p.project_id
         WHERE w.status = 'queued'
         ORDER BY w.created_at ASC, w.workitem_id ASC`,
      )
      .all() as unknown as (WorkItemRow & {
      project_priority: number | null;
      project_status: string | null;
      project_max_active_runs: number | null;
    })[];
  }

  /** Count workitems currently actively executing for a project (GPU lease holders). */
  countActiveRunsByProject(projectId: string): number {
    const row = this.db
      .prepare(`SELECT COUNT(*) AS n FROM workitems WHERE project_id = ? AND status = 'running'`)
      .get(projectId) as { n: number } | undefined;
    return row?.n ?? 0;
  }

  /** Count workitems sitting in the queue for a project (for max_queued_runs enforcement). */
  countQueuedByProject(projectId: string): number {
    const row = this.db
      .prepare(`SELECT COUNT(*) AS n FROM workitems WHERE project_id = ? AND status = 'queued'`)
      .get(projectId) as { n: number } | undefined;
    return row?.n ?? 0;
  }

  // ===== runs =====
  insertRun(r: RunRow): void {
    this.db
      .prepare(`INSERT INTO runs (run_id,workitem_id,attempt_number,status,started_at,finished_at) VALUES (?,?,?,?,?,?)`)
      .run(r.run_id, r.workitem_id, r.attempt_number, r.status, r.started_at, r.finished_at);
  }
  getRun(runId: string): RunRow | undefined {
    return this.db.prepare(`SELECT * FROM runs WHERE run_id = ?`).get(runId) as RunRow | undefined;
  }
  updateRunStatus(runId: string, status: string, finishedAt: string | null): void {
    this.db.prepare(`UPDATE runs SET status=?, finished_at=? WHERE run_id=?`).run(status, finishedAt, runId);
  }

  // ===== attempts =====
  insertAttempt(a: AttemptRow): void {
    this.db
      .prepare(
        `INSERT INTO attempts
         (attempt_id,workitem_id,run_id,attempt_number,parent_attempt_id,status,
          error_code,error_message,error_fix,resolution_snapshot_json,
          input_material_refs,output_material_ids,created_at,finished_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        a.attempt_id, a.workitem_id, a.run_id, a.attempt_number, a.parent_attempt_id, a.status,
        a.error_code, a.error_message, a.error_fix, a.resolution_snapshot_json,
        a.input_material_refs, a.output_material_ids, a.created_at, a.finished_at,
      );
  }
  getAttempt(attemptId: string): AttemptRow | undefined {
    return this.db.prepare(`SELECT * FROM attempts WHERE attempt_id = ?`).get(attemptId) as AttemptRow | undefined;
  }
  listAttempts(workitemId: string): AttemptRow[] {
    return this.db.prepare(`SELECT * FROM attempts WHERE workitem_id = ? ORDER BY attempt_number ASC`)
      .all(workitemId) as unknown as AttemptRow[];
  }
  maxAttemptNumber(workitemId: string): number {
    const row = this.db.prepare(`SELECT COALESCE(MAX(attempt_number),0) AS n FROM attempts WHERE workitem_id = ?`)
      .get(workitemId) as { n: number } | undefined;
    return row?.n ?? 0;
  }
  updateRunningAttemptSnapshot(attemptId: string, snapshotJson: string): boolean {
    return this.db.prepare("UPDATE attempts SET resolution_snapshot_json=? WHERE attempt_id=? AND status='running'")
      .run(snapshotJson, attemptId).changes === 1;
  }
  updateAttempt(
    attemptId: string,
    status: string,
    err: { code: string | null; message: string | null; fix: string | null },
    resolutionSnapshotJson: string | null,
    outputMaterialIds: string[],
    finishedAt: string,
  ): void {
    this.db
      .prepare(
        `UPDATE attempts SET status=?, error_code=?, error_message=?, error_fix=?,
         resolution_snapshot_json=?, output_material_ids=?, finished_at=? WHERE attempt_id=?`,
      )
      .run(
        status, err.code, err.message, err.fix, resolutionSnapshotJson,
        JSON.stringify(outputMaterialIds), finishedAt, attemptId,
      );
  }

  // ===== materials v2 =====
  insertMaterialV2(m: MaterialV2Row): void {
    this.db
      .prepare(
        `INSERT INTO materials_v2
         (material_id,type_id,sha256,size_bytes,mime_type,storage_object_id,
          metadata_json,project_id,retention_class,created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        m.material_id, m.type_id, m.sha256, m.size_bytes, m.mime_type, m.storage_object_id,
        m.metadata_json, m.project_id, m.retention_class, m.created_at,
      );
  }
  getMaterialV2(materialId: string): MaterialV2Row | undefined {
    return this.db.prepare(`SELECT * FROM materials_v2 WHERE material_id = ?`).get(materialId) as MaterialV2Row | undefined;
  }
  getMaterialV2BySha(sha: string): MaterialV2Row | undefined {
    const available = this.hasTable('generated_output_retention') ? ' AND NOT EXISTS(SELECT 1 FROM generated_output_retention r WHERE r.material_id=materials_v2.material_id AND r.expired_at IS NOT NULL)' : '';
    return this.db.prepare(`SELECT * FROM materials_v2 WHERE sha256 = ?${available}`).get(sha) as MaterialV2Row | undefined;
  }
  listMaterialsV2(projectId?: string, typeId?: string, options: Omit<ListMaterialsV2Query, 'project_id' | 'type_id'> = {}): MaterialV2Row[] {
    const where: string[] = [], values: Array<string | number> = [];
    if (projectId) { where.push('project_id = ?'); values.push(projectId); }
    if (this.hasTable('generated_output_retention')) where.push('NOT EXISTS(SELECT 1 FROM generated_output_retention r WHERE r.material_id=materials_v2.material_id AND r.expired_at IS NOT NULL)');
    if (options.scope === 'public') where.push('project_id IS NULL');
    if (typeId) { where.push('type_id = ?'); values.push(typeId); }
    if (options.before_created_at && options.before_id) {
      where.push('(created_at < ? OR (created_at = ? AND material_id < ?))');
      values.push(options.before_created_at, options.before_created_at, options.before_id);
    }
    values.push(options.limit ?? 1000);
    return this.db.prepare(`SELECT * FROM materials_v2${where.length ? ' WHERE ' + where.join(' AND ') : ''} ORDER BY created_at DESC, material_id DESC LIMIT ?`)
      .all(...values) as unknown as MaterialV2Row[];
  }

  // ===== lineages =====
  insertLineage(l: LineageRow): void {
    this.db
      .prepare(`INSERT INTO material_lineages (lineage_id,material_id,derived_from,produced_by,input_bindings) VALUES (?,?,?,?,?)`)
      .run(l.lineage_id, l.material_id, l.derived_from, l.produced_by, l.input_bindings);
  }
  getLineage(materialId: string): LineageRow | undefined {
    return this.db.prepare(`SELECT * FROM material_lineages WHERE material_id = ?`).get(materialId) as LineageRow | undefined;
  }

  // ===== bindings =====
  insertBinding(b: BindingRow): void {
    this.db
      .prepare(`INSERT INTO material_bindings (binding_id,project_id,material_id,role,label,created_at) VALUES (?,?,?,?,?,?)`)
      .run(b.binding_id, b.project_id, b.material_id, b.role, b.label, b.created_at);
  }
  listBindings(projectId: string): BindingRow[] {
    return this.db.prepare(`SELECT * FROM material_bindings WHERE project_id = ? ORDER BY created_at ASC`)
      .all(projectId) as unknown as BindingRow[];
  }

  // ===== profiles =====
  insertProfile(p: ProfileRow): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO profiles
         (profile_id,pipeline_id,locked_fields,tunable_fields,model_revision,asset_bundle,workflow_revision,version)
         VALUES (?,?,?,?,?,?,?,?)`,
      )
      .run(
        p.profile_id, p.pipeline_id, p.locked_fields, p.tunable_fields, p.model_revision,
        p.asset_bundle, p.workflow_revision, p.version,
      );
  }
  getProfile(profileId: string): ProfileRow | undefined {
    return this.db.prepare(`SELECT * FROM profiles WHERE profile_id = ?`).get(profileId) as ProfileRow | undefined;
  }
  listProfiles(): ProfileRow[] {
    return this.db.prepare(`SELECT * FROM profiles ORDER BY profile_id ASC`).all() as unknown as ProfileRow[];
  }

  // ===== Increment D: recipe instances =====
  // ===== v0.3 Increment A: ProjectGraph / revisions / snapshots =====
  getGraphPointer(projectId: string): { project_id: string; current_revision: number; updated_at: string } | undefined {
    return this.db.prepare(`SELECT * FROM project_graphs WHERE project_id = ?`).get(projectId) as
      | { project_id: string; current_revision: number; updated_at: string }
      | undefined;
  }
  upsertGraphPointer(projectId: string, revision: number, updatedAt: string): void {
    this.db
      .prepare(
        `INSERT INTO project_graphs (project_id, current_revision, updated_at) VALUES (?,?,?)
         ON CONFLICT(project_id) DO UPDATE SET current_revision=excluded.current_revision, updated_at=excluded.updated_at`,
      )
      .run(projectId, revision, updatedAt);
  }
  insertGraphRevision(r: {
    project_id: string;
    revision: number;
    parent_revision: number | null;
    graph_json: string;
    summary: string;
    created_at: string;
  }): void {
    this.db
      .prepare(
        `INSERT INTO graph_revisions (project_id,revision,parent_revision,graph_json,summary,created_at) VALUES (?,?,?,?,?,?)`,
      )
      .run(r.project_id, r.revision, r.parent_revision, r.graph_json, r.summary, r.created_at);
  }
  getGraphRevision(projectId: string, revision: number): { graph_json: string; summary: string; created_at: string; parent_revision: number | null } | undefined {
    return this.db.prepare(`SELECT graph_json,summary,created_at,parent_revision FROM graph_revisions WHERE project_id=? AND revision=?`)
      .get(projectId, revision) as { graph_json: string; summary: string; created_at: string; parent_revision: number | null } | undefined;
  }
  listGraphRevisions(projectId: string): { revision: number; summary: string; created_at: string }[] {
    return this.db.prepare(`SELECT revision,summary,created_at FROM graph_revisions WHERE project_id=? ORDER BY revision ASC`)
      .all(projectId) as { revision: number; summary: string; created_at: string }[];
  }
  insertGraphPatchAudit(a: {
    project_id: string;
    revision: number;
    base_revision: number;
    ops_json: string;
    note: string | null;
    created_at: string;
  }): void {
    this.db
      .prepare(
        `INSERT INTO graph_patch_audit (project_id,revision,base_revision,ops_json,note,created_at) VALUES (?,?,?,?,?,?)`,
      )
      .run(a.project_id, a.revision, a.base_revision, a.ops_json, a.note, a.created_at);
  }
  /** Legacy column name `revision` now stores the independent canvas view revision. */
  upsertCanvasDocument(projectId: string, viewRevision: number, canvasJson: string, updatedAt: string): void {
    this.db
      .prepare(
        `INSERT INTO canvas_documents (project_id,revision,canvas_json,updated_at) VALUES (?,?,?,?)
         ON CONFLICT(project_id) DO UPDATE SET revision=excluded.revision, canvas_json=excluded.canvas_json, updated_at=excluded.updated_at`,
      )
      .run(projectId, viewRevision, canvasJson, updatedAt);
  }
  insertWorkflowDocument(w: WorkflowDocumentRow): void {
    this.db
      .prepare(
        `INSERT INTO workflow_documents (project_id,workflow_id,name,revision,doc_json,io_schema_json,updated_at)
         VALUES (?,?,?,?,?,?,?)`,
      )
      .run(w.project_id, w.workflow_id, w.name, w.revision, w.doc_json, w.io_schema_json, w.updated_at);
  }
  updateWorkflowDocument(w: { project_id: string; workflow_id: string; name: string; revision: number; doc_json: string; io_schema_json: string; updated_at: string }): void {
    this.db
      .prepare(
        `UPDATE workflow_documents
         SET name=?, revision=?, doc_json=?, io_schema_json=?, updated_at=?
         WHERE project_id=? AND workflow_id=?`,
      )
      .run(w.name, w.revision, w.doc_json, w.io_schema_json, w.updated_at, w.project_id, w.workflow_id);
  }
  getWorkflowDocument(projectId: string, workflowId: string): WorkflowDocumentRow | undefined {
    return this.db
      .prepare(`SELECT project_id,workflow_id,name,revision,doc_json,io_schema_json,updated_at FROM workflow_documents WHERE project_id=? AND workflow_id=?`)
      .get(projectId, workflowId) as WorkflowDocumentRow | undefined;
  }
  listWorkflowDocuments(projectId: string): WorkflowDocumentRow[] {
    return this.db
      .prepare(`SELECT project_id,workflow_id,name,revision,doc_json,io_schema_json,updated_at FROM workflow_documents WHERE project_id=? ORDER BY updated_at DESC`)
      .all(projectId) as unknown as WorkflowDocumentRow[];
  }
  insertSnapshot(s: {
    snapshot_id: string;
    project_id: string;
    graph_revision: number;
    snapshot_json: string;
    content_hash: string;
    created_at: string;
  }): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO compiled_snapshots (snapshot_id,project_id,graph_revision,snapshot_json,content_hash,created_at) VALUES (?,?,?,?,?,?)`,
      )
      .run(s.snapshot_id, s.project_id, s.graph_revision, s.snapshot_json, s.content_hash, s.created_at);
  }
  getSnapshot(snapshotId: string): { project_id: string; graph_revision: number; snapshot_json: string; content_hash: string } | undefined {
    return this.db.prepare(`SELECT project_id,graph_revision,snapshot_json,content_hash FROM compiled_snapshots WHERE snapshot_id=?`)
      .get(snapshotId) as { project_id: string; graph_revision: number; snapshot_json: string; content_hash: string } | undefined;
  }

  // ===== v0.3 Increment B: Agent orchestrator =====
  insertAgentRun(r: {
    agent_run_id: string;
    project_id: string;
    goal: string;
    phase: string;
    status: string;
    budget_used_cost: number;
    budget_limit_cost: number;
    paused_reason: string;
    pause_detail: string | null;
    current_snapshot_id: string | null;
    auto_mode: number;
    created_at: string;
    updated_at: string;
  }): void {
    this.db
      .prepare(
        `INSERT INTO agent_runs
         (agent_run_id,project_id,goal,phase,status,budget_used_cost,budget_limit_cost,
          paused_reason,pause_detail,current_snapshot_id,auto_mode,created_at,updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        r.agent_run_id, r.project_id, r.goal, r.phase, r.status, r.budget_used_cost, r.budget_limit_cost,
        r.paused_reason, r.pause_detail, r.current_snapshot_id, r.auto_mode, r.created_at, r.updated_at,
      );
  }
  getAgentRun(agentRunId: string): AgentRunRow | undefined {
    return this.db.prepare(`SELECT * FROM agent_runs WHERE agent_run_id=?`).get(agentRunId) as AgentRunRow | undefined;
  }
  listAgentRuns(projectId: string): AgentRunRow[] {
    return this.db.prepare(`SELECT * FROM agent_runs WHERE project_id=? ORDER BY created_at ASC`)
      .all(projectId) as unknown as AgentRunRow[];
  }
  updateAgentRun(
    agentRunId: string,
    fields: { phase?: string; status?: string; budget_used_cost?: number; paused_reason?: string; pause_detail?: string | null; current_snapshot_id?: string | null; updated_at: string },
  ): void {
    this.db.prepare(
      `UPDATE agent_runs SET phase=COALESCE(?,phase), status=COALESCE(?,status),
         budget_used_cost=COALESCE(?,budget_used_cost), paused_reason=COALESCE(?,paused_reason),
         pause_detail=COALESCE(?,pause_detail), current_snapshot_id=COALESCE(?,current_snapshot_id), updated_at=?
       WHERE agent_run_id=?`,
    ).run(
      fields.phase ?? null, fields.status ?? null, fields.budget_used_cost ?? null,
      fields.paused_reason ?? null, fields.pause_detail ?? null, fields.current_snapshot_id ?? null,
      fields.updated_at, agentRunId,
    );
  }
  insertAgentDecision(d: {
    decision_id: string;
    agent_run_id: string;
    project_id: string;
    phase: string;
    input_facts_json: string;
    chosen_strategy: string;
    patch_json: string | null;
    budget_impact_json: string;
    affected_json: string;
    result_json: string;
    created_at: string;
  }): void {
    this.db
      .prepare(
        `INSERT INTO agent_decision_records
         (decision_id,agent_run_id,project_id,phase,input_facts_json,chosen_strategy,
          patch_json,budget_impact_json,affected_json,result_json,created_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        d.decision_id, d.agent_run_id, d.project_id, d.phase, d.input_facts_json, d.chosen_strategy,
        d.patch_json, d.budget_impact_json, d.affected_json, d.result_json, d.created_at,
      );
  }
  listAgentDecisions(agentRunId: string): AgentDecisionRow[] {
    return this.db.prepare(`SELECT * FROM agent_decision_records WHERE agent_run_id=? ORDER BY created_at ASC, decision_id ASC`)
      .all(agentRunId) as unknown as AgentDecisionRow[];
  }
  upsertAgentNodeState(n: {
    agent_run_id: string;
    node_id: string;
    status: string;
    output_material_id: string | null;
    error_code: string | null;
    attempt: number;
    updated_at: string;
  }): void {
    this.db
      .prepare(
        `INSERT INTO agent_node_state (agent_run_id,node_id,status,output_material_id,error_code,attempt,updated_at)
         VALUES (?,?,?,?,?,?,?)
         ON CONFLICT(agent_run_id,node_id) DO UPDATE SET status=excluded.status,
           output_material_id=excluded.output_material_id, error_code=excluded.error_code,
           attempt=excluded.attempt, updated_at=excluded.updated_at`,
      )
      .run(n.agent_run_id, n.node_id, n.status, n.output_material_id, n.error_code, n.attempt, n.updated_at);
  }
  getAgentNodeState(agentRunId: string, nodeId: string): AgentNodeStateRow | undefined {
    return this.db.prepare(`SELECT * FROM agent_node_state WHERE agent_run_id=? AND node_id=?`)
      .get(agentRunId, nodeId) as AgentNodeStateRow | undefined;
  }
  listAgentNodeStates(agentRunId: string): AgentNodeStateRow[] {
    return this.db.prepare(`SELECT * FROM agent_node_state WHERE agent_run_id=? ORDER BY node_id ASC`)
      .all(agentRunId) as unknown as AgentNodeStateRow[];
  }

  // ===== v0.4 Increment G: production material registry =====
  insertProductionMaterial(m: {
    material_id: string;
    type: string;
    path: string;
    sha256: string;
    lineage_input_ids: string;
    run_id: string | null;
    snapshot_id: string | null;
    created_at: string;
  }): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO production_materials
         (record_id,material_id,type,path,sha256,lineage_input_ids,run_id,snapshot_id,created_at)
         VALUES (?,?,?,?,?,?,?,?,?)`,
      )
      .run(`${m.run_id ?? "legacy"}:${m.material_id}`, m.material_id, m.type, m.path, m.sha256, m.lineage_input_ids, m.run_id, m.snapshot_id, m.created_at);
  }
  getProductionMaterial(materialId: string): { material_id: string; type: string; path: string; sha256: string; lineage_input_ids: string; run_id: string | null; snapshot_id: string | null; created_at: string } | undefined {
    return this.db.prepare(`SELECT * FROM production_materials WHERE material_id=?`).get(materialId) as never;
  }
  listProductionMaterials(runId?: string): { material_id: string; type: string; path: string; sha256: string; lineage_input_ids: string; run_id: string | null; snapshot_id: string | null; created_at: string }[] {
    if (runId) {
      return this.db.prepare(`SELECT * FROM production_materials WHERE run_id=? ORDER BY created_at ASC`).all(runId) as never;
    }
    return this.db.prepare(`SELECT * FROM production_materials ORDER BY created_at ASC`).all() as never;
  }
  // ===== Distribution runs =====
  insertDistributionRun(row: DistributionRunRow): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO distribution_runs
         (distribution_run_id, delivery_id, platforms_json, status, receipts_json, created_at, finished_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        row.distribution_run_id,
        row.delivery_id,
        row.platforms_json,
        row.status,
        row.receipts_json,
        row.created_at,
        row.finished_at
      );
  }

  getDistributionRun(distributionRunId: string): DistributionRunRow | undefined {
    return this.db.prepare(`SELECT * FROM distribution_runs WHERE distribution_run_id = ?`).get(distributionRunId) as DistributionRunRow | undefined;
  }

  listDistributionRuns(deliveryId?: string): DistributionRunRow[] {
    if (deliveryId) {
      return this.db.prepare(`SELECT * FROM distribution_runs WHERE delivery_id = ? ORDER BY created_at DESC`).all(deliveryId) as unknown as DistributionRunRow[];
    }
    return this.db.prepare(`SELECT * FROM distribution_runs ORDER BY created_at DESC`).all() as unknown as DistributionRunRow[];
  }
  // ===== Subjects CRUD =====
  insertSubject(s: SubjectRow): void {
    this.db
      .prepare(
        `INSERT INTO subjects
         (subject_id, name, kind, description, cover_material_id, material_ids_json, traits_json, voice_material_id, version, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        s.subject_id,
        s.name,
        s.kind,
        s.description,
        s.cover_material_id,
        s.material_ids_json,
        s.traits_json,
        s.voice_material_id,
        s.version,
        s.created_at,
        s.updated_at,
      );
  }

  getSubject(subjectId: string): SubjectRow | undefined {
    return this.db.prepare(`SELECT * FROM subjects WHERE subject_id = ?`).get(subjectId) as SubjectRow | undefined;
  }

  listSubjects(kind?: string): SubjectRow[] {
    const debug = this.hasTable("asset_generation_profiles") ? ` AND NOT EXISTS (SELECT 1 FROM asset_generation_profiles a WHERE a.subject_id = s.subject_id AND a.output_purpose = 'debug')` : "";
    if (kind) {
      return this.db.prepare(`SELECT s.* FROM subjects s WHERE s.kind = ?${debug} ORDER BY s.created_at DESC`).all(kind) as unknown as SubjectRow[];
    }
    return this.db.prepare(`SELECT s.* FROM subjects s WHERE 1=1${debug} ORDER BY s.created_at DESC`).all() as unknown as SubjectRow[];
  }

  updateSubject(s: SubjectRow): void {
    this.db
      .prepare(
        `UPDATE subjects
         SET name = ?, kind = ?, description = ?, cover_material_id = ?,
             material_ids_json = ?, traits_json = ?, voice_material_id = ?, version = ?, updated_at = ?
         WHERE subject_id = ?`,
      )
      .run(
        s.name,
        s.kind,
        s.description,
        s.cover_material_id,
        s.material_ids_json,
        s.traits_json,
        s.voice_material_id,
        s.version,
        s.updated_at,
        s.subject_id,
      );
  }

  insertSubjectVersion(subjectId: string, version: number, subjectJson: string, createdAt: string): void {
    this.db.prepare("INSERT OR IGNORE INTO subject_versions (subject_id,version,subject_json,created_at) VALUES (?,?,?,?)").run(subjectId, version, subjectJson, createdAt);
  }

  getSubjectVersion(subjectId: string, version: number): { subject_json: string; created_at: string } | undefined {
    return this.db.prepare("SELECT subject_json,created_at FROM subject_versions WHERE subject_id=? AND version=?").get(subjectId, version) as { subject_json: string; created_at: string } | undefined;
  }

  listSubjectVersions(subjectId: string): Array<{ version: number; created_at: string }> {
    return this.db.prepare("SELECT version,created_at FROM subject_versions WHERE subject_id=? ORDER BY version DESC").all(subjectId) as Array<{ version: number; created_at: string }>;
  }

  deleteSubject(subjectId: string): boolean {
    const res = this.db.prepare(`DELETE FROM subjects WHERE subject_id = ?`).run(subjectId);
    return (res.changes ?? 0) > 0;
  }

  // ===== Agent Bindings =====
  listAgentBindings(): AgentBindingRow[] {
    return this.db.prepare(`SELECT * FROM agent_bindings ORDER BY role ASC`).all() as unknown as AgentBindingRow[];
  }

  saveAgentBindings(bindings: AgentBindingRow[]): void {
    const stmt = this.db.prepare(
      `INSERT OR REPLACE INTO agent_bindings
       (role, omp_agent, label, blurb, tools_json, model_hint, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const b of bindings) {
      stmt.run(b.role, b.omp_agent, b.label, b.blurb, b.tools_json, b.model_hint, b.updated_at);
    }
  }

  listTemplateCases(): Array<{ template_id: string; case_images_json: string }> {
    return this.db.prepare(`SELECT template_id, case_images_json FROM template_cases ORDER BY template_id`).all() as Array<{ template_id: string; case_images_json: string }>;
  }

  saveTemplateCases(templateId: string, caseImages: string[]): void {
    this.db.prepare(`INSERT INTO template_cases (template_id, case_images_json, updated_at)
      VALUES (?, ?, ?) ON CONFLICT(template_id) DO UPDATE SET
      case_images_json = excluded.case_images_json, updated_at = excluded.updated_at`)
      .run(templateId, JSON.stringify(caseImages), new Date().toISOString());
  }

  getAgentSession(sessionId: string): string | undefined {
    const row = this.db.prepare(`SELECT session_json FROM agent_sessions WHERE session_id = ?`).get(sessionId) as { session_json: string } | undefined;
    return row?.session_json;
  }

  saveAgentSession(sessionId: string, projectId: string, sessionJson: string): void {
    this.db.prepare(`INSERT INTO agent_sessions (session_id, project_id, session_json, updated_at)
      VALUES (?, ?, ?, ?) ON CONFLICT(session_id) DO UPDATE SET
      session_json = excluded.session_json, updated_at = excluded.updated_at`)
      .run(sessionId, projectId, sessionJson, new Date().toISOString());
  }

  private seedSkillsAndWorkflows(allowInitialSkillSeed: boolean): void {
    this.db.exec("CREATE TABLE IF NOT EXISTS legacy_catalog_seed_state (catalog TEXT PRIMARY KEY, initialized_at TEXT NOT NULL)");
    const initialized = Boolean(this.db.prepare("SELECT 1 FROM legacy_catalog_seed_state WHERE catalog = 'skills'").get());
    const skillCount = (this.db.prepare("SELECT COUNT(*) AS cnt FROM skills").get() as { cnt: number }).cnt;
    if (!initialized && allowInitialSkillSeed && skillCount === 0) {
      const stmt = this.db.prepare(`
        INSERT OR IGNORE INTO skills (
          skill_id, slash_cmd, slash_aliases_json, name, category, blurb,
          description, prompt_template, task_types_json, edit_scenes_json,
          default_workflow_ids_json, applicable_roles_json, applicable_nodes_json,
          capability_ids_json, routing_rules_json, routing_status, source_ref,
          is_builtin, enabled, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const skill of DEFAULT_SKILLS) {
        let promptTemplate = skill.prompt_template;
        const candidatePaths = [
          resolve(machineConfig().skillsDir, skill.skill_id, "SKILL.md"),
        ];
        for (const candidate of candidatePaths) {
          if (existsSync(candidate)) {
            try {
              const content = readFileSync(candidate, "utf8");
              const m = content.match(/##\s*提示词规范[\s\S]*?(?=\n##|$)/);
              if (m && m[0].trim()) {
                promptTemplate = m[0].trim();
                break;
              }
            } catch {
              // fallback to default
            }
          }
        }
        stmt.run(
          skill.skill_id,
          skill.slash_cmd,
          JSON.stringify(skill.slash_aliases ?? []),
          skill.name,
          skill.category,
          skill.blurb ?? "",
          skill.description ?? "",
          promptTemplate ?? "",
          JSON.stringify(skill.task_types ?? []),
          JSON.stringify(skill.edit_scenes ?? []),
          JSON.stringify(skill.default_workflow_ids ?? {}),
          JSON.stringify(skill.applicable_roles ?? []),
          JSON.stringify(skill.applicable_nodes ?? []),
          JSON.stringify(skill.capability_ids ?? []),
          JSON.stringify(skill.routing_rules ?? []),
          skill.routing_status ?? "draft",
          skill.source_ref ?? null,
          skill.is_builtin ? 1 : 0,
          skill.enabled ? 1 : 0,
          skill.updated_at || new Date().toISOString(),
        );
      }
    }

    this.db.prepare("INSERT OR IGNORE INTO legacy_catalog_seed_state (catalog, initialized_at) VALUES ('skills', ?)").run(new Date().toISOString());

    const stmtWf = this.db.prepare(`
      INSERT OR IGNORE INTO workflow_entries (
        workflow_id, capability_id, name, task_types_json, edit_scenes_json, model,
        recommended, input_contract_json, prompt_grammar_ref,
        workflow_json_ref, backend_id, is_builtin, enabled, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const now = new Date().toISOString();
    for (const wf of DEFAULT_WORKFLOWS) {
      stmtWf.run(
        wf.workflow_id,
        wf.capability_id ?? null,
        wf.name,
        JSON.stringify(wf.task_types ?? []),
        JSON.stringify(wf.edit_scenes ?? []),
        wf.model,
        wf.recommended ? 1 : 0,
        JSON.stringify(wf.input_contract ?? { base: 0, refs: 0 }),
        wf.prompt_grammar_ref ?? "",
        wf.workflow_json_ref ?? "",
        wf.backend_id ?? "comfyui",
        wf.is_builtin ? 1 : 0,
        wf.enabled ? 1 : 0,
        now,
      );
    }
  }

  listSkills(filter?: { category?: string; enabled?: boolean }): CreativeSkill[] {
    let sql = "SELECT * FROM skills";
    const conditions: string[] = [];
    const params: unknown[] = [];
    if (filter?.category) {
      conditions.push("category = ?");
      params.push(filter.category);
    }
    if (filter?.enabled !== undefined) {
      conditions.push("enabled = ?");
      params.push(filter.enabled ? 1 : 0);
    }
    if (conditions.length > 0) {
      sql += " WHERE " + conditions.join(" AND ");
    }
    sql += " ORDER BY rowid ASC";
    const rows = this.db.prepare(sql).all(...(params as [never])) as unknown as SkillRow[];
    return rows.map(rowToSkill);
  }

  getSkill(skillId: string): CreativeSkill | undefined {
    const row = this.db.prepare("SELECT * FROM skills WHERE skill_id = ?").get(skillId) as SkillRow | undefined;
    return row ? rowToSkill(row) : undefined;
  }

  insertSkill(skill: CreativeSkill): void {
    const stmt = this.db.prepare(`
      INSERT INTO skills (
        skill_id, slash_cmd, slash_aliases_json, name, category, blurb,
        description, prompt_template, task_types_json, edit_scenes_json,
        default_workflow_ids_json, applicable_roles_json, applicable_nodes_json,
        capability_ids_json, routing_rules_json, routing_status, source_ref, copy_of,
        is_builtin, enabled, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    stmt.run(
      skill.skill_id,
      skill.slash_cmd,
      JSON.stringify(skill.slash_aliases ?? []),
      skill.name,
      skill.category,
      skill.blurb ?? "",
      skill.description ?? "",
      skill.prompt_template ?? "",
      JSON.stringify(skill.task_types ?? []),
      JSON.stringify(skill.edit_scenes ?? []),
      JSON.stringify(skill.default_workflow_ids ?? {}),
      JSON.stringify(skill.applicable_roles ?? []),
      JSON.stringify(skill.applicable_nodes ?? []),
      JSON.stringify(skill.capability_ids ?? []),
      JSON.stringify(skill.routing_rules ?? []),
      skill.routing_status ?? "draft",
      skill.source_ref ?? null,
      skill.copy_of ?? null,
      skill.is_builtin ? 1 : 0,
      skill.enabled !== false ? 1 : 0,
      skill.updated_at || new Date().toISOString(),
    );
  }

  updateSkill(skillId: string, patch: Partial<CreativeSkill>): CreativeSkill | undefined {
    const existing = this.getSkill(skillId);
    if (!existing) return undefined;
    const updated: CreativeSkill = {
      ...existing,
      ...patch,
      skill_id: existing.skill_id,
      updated_at: patch.updated_at ?? new Date().toISOString(),
    };
    const stmt = this.db.prepare(`
      UPDATE skills SET
        slash_cmd = ?,
        slash_aliases_json = ?,
        name = ?,
        category = ?,
        blurb = ?,
        description = ?,
        prompt_template = ?,
        task_types_json = ?,
        edit_scenes_json = ?,
        default_workflow_ids_json = ?,
        applicable_roles_json = ?,
        applicable_nodes_json = ?,
        capability_ids_json = ?,
        routing_rules_json = ?,
        routing_status = ?,
        source_ref = ?,
        copy_of = ?,
        is_builtin = ?,
        enabled = ?,
        updated_at = ?
      WHERE skill_id = ?
    `);
    stmt.run(
      updated.slash_cmd,
      JSON.stringify(updated.slash_aliases ?? []),
      updated.name,
      updated.category,
      updated.blurb,
      updated.description,
      updated.prompt_template,
      JSON.stringify(updated.task_types ?? []),
      JSON.stringify(updated.edit_scenes ?? []),
      JSON.stringify(updated.default_workflow_ids ?? {}),
      JSON.stringify(updated.applicable_roles ?? []),
      JSON.stringify(updated.applicable_nodes ?? []),
      JSON.stringify(updated.capability_ids ?? []),
      JSON.stringify(updated.routing_rules ?? []),
      updated.routing_status ?? "draft",
      updated.source_ref ?? null,
      updated.copy_of ?? null,
      updated.is_builtin ? 1 : 0,
      updated.enabled ? 1 : 0,
      updated.updated_at,
      skillId,
    );
    return updated;
  }

  deleteSkill(skillId: string): boolean {
    const info = this.db.prepare("DELETE FROM skills WHERE skill_id = ?").run(skillId);
    return info.changes > 0;
  }

  listWorkflows(filter?: { task_type?: string; edit_scene?: string; model?: string; capability_id?: CapabilityId; enabled?: boolean }): WorkflowEntry[] {
    let sql = "SELECT * FROM workflow_entries";
    const conditions: string[] = [];
    const params: unknown[] = [];
    if (filter?.model) {
      conditions.push("model = ?");
      params.push(filter.model);
    }
    if (filter?.enabled !== undefined) {
      conditions.push("enabled = ?");
      params.push(filter.enabled ? 1 : 0);
    }
    if (conditions.length > 0) {
      sql += " WHERE " + conditions.join(" AND ");
    }
    sql += " ORDER BY rowid ASC";
    const rows = this.db.prepare(sql).all(...(params as [never])) as unknown as WorkflowEntryRow[];
    let entries = rows.map(rowToWorkflowEntry);
    if (filter?.task_type) {
      const tt = filter.task_type;
      entries = entries.filter((e) => e.task_types.includes(tt as any));
    }
    if (filter?.edit_scene) {
      const es = filter.edit_scene;
      entries = entries.filter((e) => e.edit_scenes.includes(es as any));
    }
    if (filter?.capability_id) {
      entries = entries.filter((entry) => (entry.capability_id ?? imageEditCapabilityForWorkflow(entry)) === filter.capability_id);
    }
    return entries;
  }

  getWorkflow(workflowId: string): WorkflowEntry | undefined {
    const row = this.db.prepare("SELECT * FROM workflow_entries WHERE workflow_id = ?").get(workflowId) as WorkflowEntryRow | undefined;
    return row ? rowToWorkflowEntry(row) : undefined;
  }

  insertWorkflow(workflow: WorkflowEntry): void {
    const stmt = this.db.prepare(`
      INSERT INTO workflow_entries (
        workflow_id, capability_id, name, task_types_json, edit_scenes_json, model,
        recommended, input_contract_json, prompt_grammar_ref,
        workflow_json_ref, backend_id, is_builtin, enabled, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    stmt.run(
      workflow.workflow_id,
      workflow.capability_id ?? null,
      workflow.name,
      JSON.stringify(workflow.task_types ?? []),
      JSON.stringify(workflow.edit_scenes ?? []),
      workflow.model,
      workflow.recommended ? 1 : 0,
      JSON.stringify(workflow.input_contract ?? { base: 0, refs: 0 }),
      workflow.prompt_grammar_ref ?? "",
      workflow.workflow_json_ref ?? "",
      workflow.backend_id ?? "comfyui",
      workflow.is_builtin ? 1 : 0,
      workflow.enabled !== false ? 1 : 0,
      new Date().toISOString(),
    );
  }

  updateWorkflow(workflowId: string, patch: Partial<WorkflowEntry>): WorkflowEntry | undefined {
    const existing = this.getWorkflow(workflowId);
    if (!existing) return undefined;
    const updated: WorkflowEntry = {
      ...existing,
      ...patch,
      workflow_id: existing.workflow_id,
    };
    const stmt = this.db.prepare(`
      UPDATE workflow_entries SET
        name = ?,
        capability_id = ?,
        task_types_json = ?,
        edit_scenes_json = ?,
        model = ?,
        recommended = ?,
        input_contract_json = ?,
        prompt_grammar_ref = ?,
        workflow_json_ref = ?,
        backend_id = ?,
        is_builtin = ?,
        enabled = ?,
        updated_at = ?
      WHERE workflow_id = ?
    `);
    stmt.run(
      updated.name,
      updated.capability_id ?? null,
      JSON.stringify(updated.task_types ?? []),
      JSON.stringify(updated.edit_scenes ?? []),
      updated.model,
      updated.recommended ? 1 : 0,
      JSON.stringify(updated.input_contract ?? { base: 0, refs: 0 }),
      updated.prompt_grammar_ref,
      updated.workflow_json_ref,
      updated.backend_id,
      updated.is_builtin ? 1 : 0,
      updated.enabled ? 1 : 0,
      new Date().toISOString(),
      workflowId,
    );
    return updated;
  }

  deleteWorkflow(workflowId: string): boolean {
    const info = this.db.prepare("DELETE FROM workflow_entries WHERE workflow_id = ?").run(workflowId);
    return info.changes > 0;
  }
}
