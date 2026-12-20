CREATE TABLE singer_candidate_generations (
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
  completed INTEGER NOT NULL DEFAULT 0 CHECK(completed BETWEEN 0 AND 4),
  error TEXT,
  created_at TEXT NOT NULL,
  UNIQUE(subject_id,request_key)
);
CREATE UNIQUE INDEX singer_one_active_generation ON singer_candidate_generations(subject_id) WHERE status IN ('preparing','running');
