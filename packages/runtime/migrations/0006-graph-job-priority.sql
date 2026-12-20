ALTER TABLE graph_jobs ADD COLUMN priority INTEGER NOT NULL DEFAULT 0;
DROP INDEX idx_graph_jobs_status_created;
CREATE INDEX idx_graph_jobs_status_priority ON graph_jobs(status, priority DESC, created_at);
