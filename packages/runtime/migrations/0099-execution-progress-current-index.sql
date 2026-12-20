-- Keep bounded list activity reads off the full progress history; detail still reads the original snapshot.
CREATE INDEX IF NOT EXISTS idx_execution_progress_current ON execution_progress(execution_key, snapshot_json -> '$.current');
