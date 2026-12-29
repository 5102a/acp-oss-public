CREATE TABLE mv_eval_events (
  seq INTEGER PRIMARY KEY,
  event_id TEXT NOT NULL UNIQUE,
  session_id TEXT NOT NULL,
  state_hash TEXT NOT NULL,
  operation TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  payload TEXT NOT NULL,
  evidence TEXT,
  receipt TEXT NOT NULL,
  recorded_at TEXT NOT NULL
);
CREATE INDEX mv_eval_session_log ON mv_eval_events(session_id, seq DESC);
CREATE TRIGGER mv_eval_no_update BEFORE UPDATE ON mv_eval_events
BEGIN
  SELECT RAISE(ABORT, 'immutable MV event');
END;
CREATE TRIGGER mv_eval_no_delete BEFORE DELETE ON mv_eval_events
BEGIN
  SELECT RAISE(ABORT, 'immutable MV event');
END;
CREATE TRIGGER mv_eval_no_replace BEFORE INSERT ON mv_eval_events
WHEN EXISTS (SELECT 1 FROM mv_eval_events WHERE event_id = NEW.event_id OR seq = NEW.seq)
BEGIN
  SELECT RAISE(ABORT, 'duplicate MV event');
END;

-- Only this private projection holds the blind mapping. No generic read route.
CREATE TABLE mv_eval_batches (
  session_id TEXT PRIMARY KEY,
  batch_id TEXT UNIQUE NOT NULL,
  state TEXT NOT NULL,
  snapshot_event TEXT UNIQUE REFERENCES mv_eval_events(event_id)
);
CREATE TABLE mv_eval_revisions (
  sample_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  artifact_sha256 TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  session_id TEXT NOT NULL REFERENCES mv_eval_batches(session_id),
  registration_event TEXT NOT NULL UNIQUE REFERENCES mv_eval_events(event_id),
  UNIQUE(task_id, attempt),
  UNIQUE(task_id, artifact_sha256)
);
CREATE TABLE mv_eval_qc (
  record_id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL UNIQUE REFERENCES mv_eval_events(event_id)
);
