-- Read the bounded task window before projecting each frozen snapshot.
CREATE INDEX IF NOT EXISTS idx_graph_jobs_updated ON graph_jobs(updated_at DESC,job_id DESC);
