-- Product rules for images, standalone videos and stuck paid targets (docs/product-spec.md 4.2, 5.3). Additive only: three new tables, their indexes and triggers.
-- Nothing in an existing table changes, so an older Runtime keeps running on this store.
--
-- video_sample_approvals: the user's approval of one standalone video sample (the web page button; the Runtime writes the fixed page identity, never the body).
--   Append-only. It binds the exact sample bytes (sample_video_sha256), the sample's frozen configuration (sample_configuration_sha256, geometry left out) and the
--   final the user is approving (approved_final_configuration_sha256 + final width/height), so a final that differs in anything but the larger size is refused.
-- video_final_stage_gates: the receipt of a final-stage submission gate, one per run. video_stage_runtime_gates (migration 0028) only allows stage='sample'.
-- paid_stop_releases: an agent's release of a stuck paid target (acp paid release). It names the blocking submissions it cleared from the safety stop, keeps the
--   health check and the agent's RunningHub task-list statement, and never edits the paid_submissions rows themselves.
CREATE TABLE video_sample_approvals (
  approval_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(project_id),
  shot_id TEXT NOT NULL CHECK(length(shot_id) BETWEEN 1 AND 160),
  job_id TEXT NOT NULL CHECK(length(job_id) BETWEEN 1 AND 200),
  node_id TEXT NOT NULL CHECK(length(node_id) BETWEEN 1 AND 200),
  node_run_id TEXT NOT NULL REFERENCES graph_node_runs(node_run_id),
  sample_material_id TEXT NOT NULL REFERENCES materials_v2(material_id),
  sample_video_sha256 TEXT NOT NULL CHECK(length(sample_video_sha256)=64 AND sample_video_sha256 NOT GLOB '*[^0-9a-f]*'),
  source_sha256 TEXT NOT NULL CHECK(length(source_sha256)=64 AND source_sha256 NOT GLOB '*[^0-9a-f]*'),
  sample_configuration_sha256 TEXT NOT NULL CHECK(length(sample_configuration_sha256)=64 AND sample_configuration_sha256 NOT GLOB '*[^0-9a-f]*'),
  approved_final_configuration_sha256 TEXT NOT NULL CHECK(length(approved_final_configuration_sha256)=64 AND approved_final_configuration_sha256 NOT GLOB '*[^0-9a-f]*'),
  final_width INTEGER NOT NULL CHECK(final_width > 0),
  final_height INTEGER NOT NULL CHECK(final_height > 0),
  note TEXT CHECK(note IS NULL OR length(note) BETWEEN 1 AND 1000),
  actor_json TEXT NOT NULL CHECK(json_valid(actor_json) AND json_extract(actor_json,'$.kind')='human' AND json_extract(actor_json,'$.surface')='video_workspace_page'),
  created_at TEXT NOT NULL,
  UNIQUE(project_id, node_run_id)
);
CREATE INDEX idx_video_sample_approvals_shot ON video_sample_approvals(project_id, shot_id, created_at);
CREATE TRIGGER video_sample_approvals_no_update BEFORE UPDATE ON video_sample_approvals
 BEGIN SELECT RAISE(ABORT, 'video_sample_approvals is append-only'); END;
CREATE TRIGGER video_sample_approvals_no_delete BEFORE DELETE ON video_sample_approvals
 BEGIN SELECT RAISE(ABORT, 'video_sample_approvals is append-only'); END;

CREATE TABLE video_final_stage_gates (
  gate_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(project_id),
  run_id TEXT NOT NULL,
  approval_id TEXT NOT NULL REFERENCES video_sample_approvals(approval_id),
  source_sha256 TEXT NOT NULL CHECK(length(source_sha256)=64 AND source_sha256 NOT GLOB '*[^0-9a-f]*'),
  configuration_sha256 TEXT NOT NULL CHECK(length(configuration_sha256)=64 AND configuration_sha256 NOT GLOB '*[^0-9a-f]*'),
  receipt_json TEXT NOT NULL CHECK(json_valid(receipt_json) AND json_type(receipt_json)='object'),
  created_at TEXT NOT NULL,
  UNIQUE(project_id, run_id)
);
CREATE TRIGGER video_final_stage_gates_no_update BEFORE UPDATE ON video_final_stage_gates
 BEGIN SELECT RAISE(ABORT, 'video_final_stage_gates is append-only'); END;
CREATE TRIGGER video_final_stage_gates_no_delete BEFORE DELETE ON video_final_stage_gates
 BEGIN SELECT RAISE(ABORT, 'video_final_stage_gates is append-only'); END;

CREATE TABLE paid_stop_releases (
  release_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(project_id),
  target_key TEXT NOT NULL CHECK(length(target_key) BETWEEN 1 AND 400),
  blocker TEXT NOT NULL CHECK(blocker IN ('failure_safety_stop','pending_unresolved')),
  cleared_json TEXT NOT NULL CHECK(json_valid(cleared_json) AND json_type(cleared_json)='array' AND json_array_length(cleared_json) >= 1),
  reason TEXT NOT NULL CHECK(length(reason) BETWEEN 1 AND 500),
  evidence TEXT CHECK(evidence IS NULL OR length(evidence) BETWEEN 1 AND 1000),
  health_json TEXT NOT NULL CHECK(json_valid(health_json) AND json_type(health_json)='object'),
  actor_json TEXT NOT NULL CHECK(json_valid(actor_json) AND json_type(actor_json)='object'),
  created_at TEXT NOT NULL
);
CREATE INDEX idx_paid_stop_releases_target ON paid_stop_releases(project_id, target_key, created_at);
CREATE TRIGGER paid_stop_releases_no_update BEFORE UPDATE ON paid_stop_releases
 BEGIN SELECT RAISE(ABORT, 'paid_stop_releases is append-only'); END;
CREATE TRIGGER paid_stop_releases_no_delete BEFORE DELETE ON paid_stop_releases
 BEGIN SELECT RAISE(ABORT, 'paid_stop_releases is append-only'); END;
