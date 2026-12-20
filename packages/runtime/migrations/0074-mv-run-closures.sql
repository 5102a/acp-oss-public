-- MV runs the user ended without finishing them (docs/product-spec.md 3.11): superseded (the MV was made another way) or abandoned.
-- Append-only: each row quotes the user's words. The newest row of a (song, aspect) ends that aspect's run while nothing newer happened on it;
-- any later work on the aspect (progress, storyboard, sample, decision, draft) reopens the run, and the rows stay as the record.
CREATE TABLE mv_run_closures (
  closure_id TEXT PRIMARY KEY,
  song_id TEXT NOT NULL REFERENCES songs(song_id),
  aspect TEXT NOT NULL CHECK(aspect IN ('9:16','16:9')),
  reason TEXT NOT NULL CHECK(reason IN ('superseded','abandoned')),
  note TEXT NOT NULL CHECK(length(note) BETWEEN 1 AND 400),
  user_words TEXT NOT NULL CHECK(length(user_words) BETWEEN 1 AND 2000),
  superseded_by TEXT CHECK(superseded_by IS NULL OR length(superseded_by) BETWEEN 1 AND 300),
  closed_by TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_mv_run_closures_aspect ON mv_run_closures(song_id, aspect, created_at);
CREATE TRIGGER mv_run_closures_no_update BEFORE UPDATE ON mv_run_closures BEGIN SELECT RAISE(ABORT, 'mv_run_closures is append-only'); END;
CREATE TRIGGER mv_run_closures_no_delete BEFORE DELETE ON mv_run_closures BEGIN SELECT RAISE(ABORT, 'mv_run_closures is append-only'); END;
