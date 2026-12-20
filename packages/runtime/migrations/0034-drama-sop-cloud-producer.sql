CREATE TABLE drama_sop_cloud_tasks (
 child_run_id TEXT PRIMARY KEY REFERENCES graph_node_runs(node_run_id),
 parent_node_run_id TEXT NOT NULL REFERENCES graph_node_runs(node_run_id),
 graph_job_id TEXT NOT NULL,
 project_id TEXT NOT NULL,
 execution_id TEXT NOT NULL,
 sop_run_id TEXT NOT NULL,
 sop_revision INTEGER NOT NULL,
 stage TEXT NOT NULL,
 task_key TEXT NOT NULL,
 request_sha256 TEXT NOT NULL,
 workflow_sha256 TEXT NOT NULL,
 node_json TEXT NOT NULL,
 inputs_json TEXT NOT NULL,
 parent_refs_json TEXT NOT NULL,
 parent_seals_json TEXT NOT NULL,
 parent_state_json TEXT NOT NULL,
 outputs_json TEXT NOT NULL DEFAULT '{}',
 provider_request_sha256 TEXT,
 provider_task_id TEXT,
 state TEXT NOT NULL CHECK(state IN ('prepared','running','submission_unknown','succeeded','failed','canceled')),
 error TEXT,
 created_at TEXT NOT NULL,
 updated_at TEXT NOT NULL,
 UNIQUE(parent_node_run_id,task_key),
 UNIQUE(graph_job_id,execution_id,task_key)
);
CREATE INDEX drama_sop_cloud_tasks_owner ON drama_sop_cloud_tasks(project_id,sop_run_id,sop_revision);
CREATE TRIGGER drama_sop_cloud_provider_insert AFTER INSERT ON graph_provider_tasks
 BEGIN
 UPDATE drama_sop_cloud_tasks SET provider_request_sha256=COALESCE(provider_request_sha256,NEW.request_hash), provider_task_id=COALESCE(provider_task_id,NEW.external_task_id) WHERE child_run_id=NEW.node_run_id;
 END;
CREATE TRIGGER drama_sop_cloud_provider_handle AFTER UPDATE ON graph_provider_tasks
 BEGIN
 UPDATE drama_sop_cloud_tasks SET provider_request_sha256=COALESCE(provider_request_sha256,NEW.request_hash), provider_task_id=COALESCE(provider_task_id,NEW.external_task_id) WHERE child_run_id=NEW.node_run_id;
 END;
ALTER TABLE drama_sop_producer_receipts ADD COLUMN cloud_receipts_json TEXT NOT NULL DEFAULT '[]';
