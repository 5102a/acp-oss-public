-- Library annotations never alter SongVersion, generated media or provider receipts.
CREATE TABLE music_library_genres(genre_id TEXT PRIMARY KEY,label TEXT NOT NULL UNIQUE,description TEXT NOT NULL,created_at TEXT NOT NULL);
CREATE TABLE music_library_annotations(song_id TEXT PRIMARY KEY REFERENCES songs(song_id),revision INTEGER NOT NULL,genre_id TEXT,subgenre TEXT NOT NULL,tags_json TEXT NOT NULL,preference TEXT NOT NULL,rated_version_id TEXT,notes TEXT NOT NULL,updated_at TEXT NOT NULL);
CREATE TABLE music_library_audience(record_id TEXT PRIMARY KEY,song_id TEXT NOT NULL REFERENCES songs(song_id),idempotency_key TEXT NOT NULL,request_sha256 TEXT NOT NULL,payload_json TEXT NOT NULL,created_at TEXT NOT NULL,UNIQUE(song_id,idempotency_key));
CREATE TABLE music_library_events(event_id TEXT PRIMARY KEY,song_id TEXT,kind TEXT NOT NULL,payload_json TEXT NOT NULL,created_at TEXT NOT NULL);
