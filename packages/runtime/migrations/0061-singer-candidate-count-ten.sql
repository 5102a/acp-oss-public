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
  completed INTEGER NOT NULL DEFAULT 0 CHECK(completed BETWEEN 0 AND 10),
  error TEXT,
  created_at TEXT NOT NULL,
  UNIQUE(subject_id,request_key)
);
INSERT INTO singer_candidate_generations_v2 (rowid,generation_id,subject_id,request_key,request_sha256,appearance_brief,aspect,previous_set_id,project_id,plan_json,status,completed,error,created_at)
SELECT rowid,* FROM singer_candidate_generations ORDER BY rowid;
DROP TABLE singer_candidate_generations;
ALTER TABLE singer_candidate_generations_v2 RENAME TO singer_candidate_generations;
CREATE UNIQUE INDEX singer_one_active_generation ON singer_candidate_generations(subject_id) WHERE status IN ('preparing','running');

-- Rebuild the referenced set and its child without losing identities or append-only guards.
CREATE TABLE singer_confirmations_backup AS SELECT rowid AS original_rowid,* FROM singer_image_confirmations;
DROP TABLE singer_image_confirmations;
CREATE TABLE singer_candidate_sets_v2 (
  set_id TEXT PRIMARY KEY,
  subject_id TEXT NOT NULL REFERENCES subjects(subject_id),
  aspect TEXT NOT NULL,
  prompt_note TEXT NOT NULL,
  candidates_json TEXT NOT NULL CHECK(json_valid(candidates_json) AND json_type(candidates_json)='array' AND json_array_length(candidates_json) >= 1),
  created_at TEXT NOT NULL
);
INSERT INTO singer_candidate_sets_v2 (rowid,set_id,subject_id,aspect,prompt_note,candidates_json,created_at) SELECT rowid,* FROM singer_candidate_sets;
DROP TABLE singer_candidate_sets;
ALTER TABLE singer_candidate_sets_v2 RENAME TO singer_candidate_sets;
CREATE INDEX idx_singer_candidate_sets_subject ON singer_candidate_sets(subject_id, created_at);
CREATE TRIGGER singer_candidate_sets_no_update BEFORE UPDATE ON singer_candidate_sets BEGIN SELECT RAISE(ABORT, 'singer_candidate_sets is append-only'); END;
CREATE TRIGGER singer_candidate_sets_no_delete BEFORE DELETE ON singer_candidate_sets BEGIN SELECT RAISE(ABORT, 'singer_candidate_sets is append-only'); END;
CREATE TABLE singer_image_confirmations (
  confirmation_id TEXT PRIMARY KEY,
  subject_id TEXT NOT NULL REFERENCES subjects(subject_id),
  set_id TEXT NOT NULL REFERENCES singer_candidate_sets(set_id),
  candidate_material_id TEXT NOT NULL,
  candidate_sha256 TEXT NOT NULL CHECK(length(candidate_sha256)=64),
  actor_json TEXT NOT NULL CHECK(json_valid(actor_json) AND json_extract(actor_json,'$.kind')='human' AND json_extract(actor_json,'$.surface')='singer_library_page'),
  created_at TEXT NOT NULL
);
CREATE INDEX idx_singer_image_confirmations_subject ON singer_image_confirmations(subject_id, created_at);
CREATE TRIGGER singer_image_confirmations_no_update BEFORE UPDATE ON singer_image_confirmations BEGIN SELECT RAISE(ABORT, 'singer_image_confirmations is append-only'); END;
CREATE TRIGGER singer_image_confirmations_no_delete BEFORE DELETE ON singer_image_confirmations BEGIN SELECT RAISE(ABORT, 'singer_image_confirmations is append-only'); END;
INSERT INTO singer_image_confirmations (rowid,confirmation_id,subject_id,set_id,candidate_material_id,candidate_sha256,actor_json,created_at) SELECT * FROM singer_confirmations_backup;
DROP TABLE singer_confirmations_backup;
