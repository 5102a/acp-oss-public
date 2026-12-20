CREATE TABLE generation_tasks (
 task_id TEXT PRIMARY KEY,
 project_id TEXT,
 title TEXT NOT NULL,
 location TEXT NOT NULL CHECK(location IN ('api','local','unknown')),
 backend TEXT,
 model TEXT,
 state TEXT NOT NULL CHECK(state IN ('queued','running','succeeded','failed')),
 source_json TEXT NOT NULL,
 queued_at TEXT NOT NULL,
 started_at TEXT,
 finished_at TEXT,
 error_json TEXT
);
CREATE INDEX generation_tasks_project_state ON generation_tasks(project_id,state,queued_at);

CREATE INDEX prompt_materials_by_enhancement ON materials_v2(json_extract(metadata_json,'$.prompt_asset.enhancement_id')) WHERE json_valid(metadata_json);
