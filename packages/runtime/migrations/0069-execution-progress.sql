CREATE TABLE execution_progress (
 execution_key TEXT PRIMARY KEY,
 snapshot_json TEXT NOT NULL CHECK(json_valid(snapshot_json))
);
