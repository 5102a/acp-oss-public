-- Merge the bounded generation window without sorting all inline/node payloads.
CREATE INDEX IF NOT EXISTS idx_generation_tasks_observation_order ON generation_tasks(COALESCE(finished_at,started_at,queued_at) DESC,task_id);
CREATE INDEX IF NOT EXISTS idx_graph_node_runs_observation_order ON graph_node_runs(COALESCE(finished_at,created_at) DESC,node_run_id);
