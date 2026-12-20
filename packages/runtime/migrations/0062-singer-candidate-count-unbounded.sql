-- Keep all existing batches and request digests; only widen the progress bound to match the singer candidate limit.
CREATE TABLE singer_candidate_generations_v2 (
  generation_id TEXT PRIMARY KEY,
  subject_id TEXT NOT NULL REFERENCES subjects(subject_id),
  request_key TEXT NOT NULL,
  request_sha256 TEXT NOT NULL,
  appearance_brief TEXT NOT NULL,
  aspect TEXT NOT NULL CHECK(aspect IN ('9:16','16:9','1:1')),
  previous_set_id TEXT,
  project_id TEXT REFERENCES projects(project_id),
  plan_json TEXT NOT NULL CHECK(json_valid(plan_json)),
  status TEXT NOT NULL CHECK(status IN ('preparing','running','succeeded','failed')),
  completed INTEGER NOT NULL DEFAULT 0 CHECK(completed >= 0),
  error TEXT,
  created_at TEXT NOT NULL,
  UNIQUE(subject_id,request_key)
);
INSERT INTO singer_candidate_generations_v2 (rowid,generation_id,subject_id,request_key,request_sha256,appearance_brief,aspect,previous_set_id,project_id,plan_json,status,completed,error,created_at)
SELECT rowid,* FROM singer_candidate_generations ORDER BY rowid;
DROP TABLE singer_candidate_generations;
ALTER TABLE singer_candidate_generations_v2 RENAME TO singer_candidate_generations;
CREATE UNIQUE INDEX singer_one_active_generation ON singer_candidate_generations(subject_id) WHERE status IN ('preparing','running');

