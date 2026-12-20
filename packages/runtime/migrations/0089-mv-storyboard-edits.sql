-- MV storyboard edits (docs/product-spec.md 3.3, 2026-11-10). Additive only: one new table, indexes and triggers; nothing in an existing table changes.
--
-- The user's per-shot changes to a pushed storyboard on the web page (the lip-sync toggle and a note per shot, plus one note for the whole storyboard). They do not change the
-- frozen plan: the agent replans the changed shots (a new plan, a new estimate), pushes it, and the record reads `applied`. A record the user clears reads `stale`.
-- One `pending` record per storyboard (the page's PUT replaces it in place); `applied` and `stale` are final. Written only by the page's PUT (human-only route).
CREATE TABLE mv_storyboard_edits (
  edits_id TEXT PRIMARY KEY,
  song_id TEXT NOT NULL REFERENCES songs(song_id),
  aspect TEXT NOT NULL CHECK(aspect IN ('9:16','16:9')),
  storyboard_id TEXT NOT NULL REFERENCES mv_storyboards(storyboard_id),
  plan_digest TEXT NOT NULL CHECK(length(plan_digest)=64 AND plan_digest NOT GLOB '*[^0-9a-f]*'),
  shots_json TEXT NOT NULL CHECK(json_valid(shots_json) AND json_type(shots_json)='array'),
  note TEXT,
  status TEXT NOT NULL CHECK(status IN ('pending','applied','stale')),
  actor TEXT NOT NULL CHECK(length(actor) BETWEEN 1 AND 160),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX uq_mv_storyboard_edits_pending ON mv_storyboard_edits(storyboard_id) WHERE status='pending';
CREATE INDEX idx_mv_storyboard_edits_song ON mv_storyboard_edits(song_id, aspect, created_at);
CREATE TRIGGER mv_storyboard_edits_no_delete BEFORE DELETE ON mv_storyboard_edits BEGIN SELECT RAISE(ABORT, 'mv_storyboard_edits is never deleted'); END;
CREATE TRIGGER mv_storyboard_edits_identity_fixed BEFORE UPDATE OF edits_id, song_id, aspect, storyboard_id, plan_digest, actor, created_at ON mv_storyboard_edits BEGIN SELECT RAISE(ABORT, 'mv_storyboard_edits identity is fixed'); END;
CREATE TRIGGER mv_storyboard_edits_final_status BEFORE UPDATE ON mv_storyboard_edits WHEN OLD.status <> 'pending' BEGIN SELECT RAISE(ABORT, 'an applied or cleared mv_storyboard_edits record is final'); END;
