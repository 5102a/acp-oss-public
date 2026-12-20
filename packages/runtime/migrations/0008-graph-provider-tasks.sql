-- Durable receipts for graph executions that do not use a WorkItem.
CREATE TABLE graph_provider_tasks (
  node_run_id TEXT PRIMARY KEY REFERENCES graph_node_runs(node_run_id),
  provider TEXT NOT NULL,
  external_task_id TEXT,
  workflow_id TEXT NOT NULL,
  workflow_revision INTEGER NOT NULL CHECK(workflow_revision > 0),
  request_hash TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('submitting','submitted','succeeded','failed','canceled','unknown')),
  receipt_json TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_graph_provider_tasks_state ON graph_provider_tasks(state, updated_at);
