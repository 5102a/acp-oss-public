-- Preserve the upload history while allowing verified publication receipts.
CREATE TABLE mv_drafts_next (
  draft_record_id TEXT PRIMARY KEY,
  song_id TEXT NOT NULL REFERENCES songs(song_id),
  aspect TEXT NOT NULL CHECK(aspect IN ('9:16','16:9')),
  platform TEXT NOT NULL CHECK(platform IN ('douyin','bilibili')),
  item TEXT NOT NULL CHECK(item = 'mv' OR item LIKE 'clip:%'),
  mv_sha256 TEXT NOT NULL CHECK(length(mv_sha256)=64),
  material_sha256 TEXT NOT NULL CHECK(length(material_sha256)=64),
  state TEXT NOT NULL CHECK(state IN ('draft_saved','published','not_logged_in','blocked','failed','skipped')),
  platform_draft_id TEXT,
  draft_url TEXT,
  screenshot_material_id TEXT,
  reason TEXT NOT NULL,
  created_at TEXT NOT NULL
);
INSERT INTO mv_drafts_next SELECT * FROM mv_drafts;
DROP TABLE mv_drafts;
ALTER TABLE mv_drafts_next RENAME TO mv_drafts;
CREATE INDEX idx_mv_drafts_song ON mv_drafts(song_id, aspect, created_at);
CREATE TRIGGER mv_drafts_no_update BEFORE UPDATE ON mv_drafts BEGIN SELECT RAISE(ABORT, 'mv_drafts is append-only'); END;
CREATE TRIGGER mv_drafts_no_delete BEFORE DELETE ON mv_drafts BEGIN SELECT RAISE(ABORT, 'mv_drafts is append-only'); END;
