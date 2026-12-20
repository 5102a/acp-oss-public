CREATE TABLE mv_cast_confirmations (
  confirmation_id TEXT PRIMARY KEY,
  storyboard_id TEXT NOT NULL UNIQUE REFERENCES mv_storyboards(storyboard_id),
  song_id TEXT NOT NULL,
  aspect TEXT NOT NULL CHECK(aspect IN ('9:16','16:9')),
  plan_digest TEXT NOT NULL CHECK(length(plan_digest)=64),
  actor_json TEXT NOT NULL CHECK(json_valid(actor_json) AND json_extract(actor_json,'$.kind')='human' AND json_extract(actor_json,'$.surface')='mv_pipeline_page'),
  created_at TEXT NOT NULL
);
CREATE TRIGGER mv_cast_confirmations_no_update BEFORE UPDATE ON mv_cast_confirmations BEGIN SELECT RAISE(ABORT, 'mv_cast_confirmations is append-only'); END;
CREATE TRIGGER mv_cast_confirmations_no_delete BEFORE DELETE ON mv_cast_confirmations BEGIN SELECT RAISE(ABORT, 'mv_cast_confirmations is append-only'); END;
