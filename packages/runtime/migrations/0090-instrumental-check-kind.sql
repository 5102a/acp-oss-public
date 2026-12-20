ALTER TABLE song_pronunciation_checks ADD COLUMN kind TEXT NOT NULL DEFAULT 'pronunciation'
  CHECK(kind IN ('pronunciation', 'instrumental'));
