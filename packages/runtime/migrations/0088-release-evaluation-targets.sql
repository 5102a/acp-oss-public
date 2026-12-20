-- Latest admitted candidate identity survives report/index deletion; never fall back to an older pass.
CREATE TABLE release_evaluation_targets (
 snapshot_sha256 TEXT PRIMARY KEY CHECK(length(snapshot_sha256)=64),
 candidate_id TEXT NOT NULL,
 created_at TEXT NOT NULL
);
