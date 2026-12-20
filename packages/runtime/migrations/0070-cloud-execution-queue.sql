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
