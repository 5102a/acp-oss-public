-- Additive zero-paid MV matrix tables (W1-P1..P4).
-- Strictly additive: never modifies or alters mv_runs, mv_shot_ledgers, or mv_eval_* tables.

CREATE TABLE IF NOT EXISTS mv_music_analyze_cache (
  cache_key TEXT PRIMARY KEY CHECK(length(cache_key)=64 AND cache_key NOT GLOB '*[^0-9a-f]*'),
  source_audio_sha256 TEXT NOT NULL CHECK(length(source_audio_sha256)=64 AND source_audio_sha256 NOT GLOB '*[^0-9a-f]*'),
  lyrics_sha256 TEXT NOT NULL CHECK(lyrics_sha256='none' OR (length(lyrics_sha256)=64 AND lyrics_sha256 NOT GLOB '*[^0-9a-f]*')),
  fps INTEGER NOT NULL CHECK(fps IN (24, 30)),
  timeline_relpath TEXT NOT NULL CHECK(length(timeline_relpath) BETWEEN 1 AND 260),
  timeline_sha256 TEXT NOT NULL CHECK(length(timeline_sha256)=64 AND timeline_sha256 NOT GLOB '*[^0-9a-f]*'),
  normalized_relpath TEXT NOT NULL CHECK(length(normalized_relpath) BETWEEN 1 AND 260),
  normalized_sha256 TEXT NOT NULL CHECK(length(normalized_sha256)=64 AND normalized_sha256 NOT GLOB '*[^0-9a-f]*'),
  timeline_json TEXT NOT NULL CHECK(json_valid(timeline_json) AND json_type(timeline_json)='object'),
  created_at TEXT NOT NULL,
  UNIQUE(source_audio_sha256, lyrics_sha256, fps)
);

CREATE TABLE IF NOT EXISTS mv_matrix_batches (
  batch_id TEXT PRIMARY KEY CHECK(length(batch_id) BETWEEN 1 AND 128),
  project_id TEXT NOT NULL REFERENCES projects(project_id),
  song_id TEXT NOT NULL REFERENCES songs(song_id),
  version_id TEXT NOT NULL REFERENCES song_versions(version_id),
  idempotency_key TEXT NOT NULL UNIQUE CHECK(length(idempotency_key) BETWEEN 1 AND 200),
  trigger_source TEXT NOT NULL CHECK(trigger_source IN ('version_created','reconciler','manual')),
  trigger_event_id TEXT,
  source_audio_material_id TEXT NOT NULL,
  source_audio_sha256 TEXT NOT NULL CHECK(length(source_audio_sha256)=64 AND source_audio_sha256 NOT GLOB '*[^0-9a-f]*'),
  lyrics_material_id TEXT,
  lyrics_sha256 TEXT CHECK(lyrics_sha256 IS NULL OR (length(lyrics_sha256)=64 AND lyrics_sha256 NOT GLOB '*[^0-9a-f]*')),
  fps INTEGER NOT NULL DEFAULT 30 CHECK(fps IN (24, 30)),
  timeline_cache_key TEXT CHECK(timeline_cache_key IS NULL OR (length(timeline_cache_key)=64 AND timeline_cache_key NOT GLOB '*[^0-9a-f]*')),
  timeline_relpath TEXT,
  timeline_sha256 TEXT CHECK(timeline_sha256 IS NULL OR (length(timeline_sha256)=64 AND timeline_sha256 NOT GLOB '*[^0-9a-f]*')),
  status TEXT NOT NULL DEFAULT 'queued' CHECK(status IN ('queued','analyzing','running','completed','partial_failed','failed')),
  blind_batch_id TEXT,
  max_concurrency INTEGER NOT NULL DEFAULT 2 CHECK(max_concurrency BETWEEN 1 AND 2),
  metadata_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(metadata_json) AND json_type(metadata_json)='object'),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_mv_matrix_batches_song_version ON mv_matrix_batches(song_id, version_id);
CREATE INDEX IF NOT EXISTS idx_mv_matrix_batches_project_status ON mv_matrix_batches(project_id, status);
CREATE UNIQUE INDEX IF NOT EXISTS idx_mv_matrix_batches_version_trigger
  ON mv_matrix_batches(song_id, version_id)
  WHERE trigger_source IN ('version_created','reconciler');

CREATE TABLE IF NOT EXISTS mv_matrix_variants (
  variant_id TEXT PRIMARY KEY CHECK(length(variant_id) BETWEEN 1 AND 128),
  batch_id TEXT NOT NULL REFERENCES mv_matrix_batches(batch_id),
  project_id TEXT NOT NULL REFERENCES projects(project_id),
  song_id TEXT NOT NULL REFERENCES songs(song_id),
  version_id TEXT NOT NULL REFERENCES song_versions(version_id),
  variant_key TEXT NOT NULL CHECK(length(variant_key) BETWEEN 1 AND 64),
  preset_id TEXT NOT NULL CHECK(length(preset_id) BETWEEN 1 AND 64),
  direction_id TEXT NOT NULL CHECK(length(direction_id) BETWEEN 1 AND 64),
  direction_label TEXT NOT NULL CHECK(length(direction_label) BETWEEN 1 AND 256),
  render_mode TEXT NOT NULL CHECK(render_mode IN ('code_motion','hybrid_composite')),
  avs_aspect_preset TEXT NOT NULL CHECK(avs_aspect_preset IN ('16:9','9:16')),
  delivery_aspect TEXT NOT NULL CHECK(delivery_aspect IN ('16:9','9:16','3:4')),
  delivery_spec_json TEXT NOT NULL CHECK(json_valid(delivery_spec_json) AND json_type(delivery_spec_json)='object'),
  fps INTEGER NOT NULL CHECK(fps IN (24, 30)),
  status TEXT NOT NULL DEFAULT 'queued' CHECK(status IN ('queued','rendering','evaluating','reworking','passed','stopped_early','failed','approved','rejected')),
  revision INTEGER NOT NULL DEFAULT 1 CHECK(revision BETWEEN 1 AND 3),
  max_revisions INTEGER NOT NULL DEFAULT 3 CHECK(max_revisions BETWEEN 1 AND 3),
  idempotency_key TEXT NOT NULL UNIQUE CHECK(length(idempotency_key) BETWEEN 1 AND 200),
  work_dir_relpath TEXT NOT NULL CHECK(length(work_dir_relpath) BETWEEN 1 AND 260),
  job_relpath TEXT,
  job_sha256 TEXT CHECK(job_sha256 IS NULL OR (length(job_sha256)=64 AND job_sha256 NOT GLOB '*[^0-9a-f]*')),
  receipt_relpath TEXT,
  receipt_sha256 TEXT CHECK(receipt_sha256 IS NULL OR (length(receipt_sha256)=64 AND receipt_sha256 NOT GLOB '*[^0-9a-f]*')),
  final_mv_material_id TEXT,
  final_mv_sha256 TEXT CHECK(final_mv_sha256 IS NULL OR (length(final_mv_sha256)=64 AND final_mv_sha256 NOT GLOB '*[^0-9a-f]*')),
  clean_mv_material_id TEXT,
  clean_mv_sha256 TEXT CHECK(clean_mv_sha256 IS NULL OR (length(clean_mv_sha256)=64 AND clean_mv_sha256 NOT GLOB '*[^0-9a-f]*')),
  cover_material_id TEXT,
  cover_sha256 TEXT CHECK(cover_sha256 IS NULL OR (length(cover_sha256)=64 AND cover_sha256 NOT GLOB '*[^0-9a-f]*')),
  eval_task_id TEXT,
  eval_sample_id TEXT,
  eval_record_id TEXT,
  eval_l0_result TEXT CHECK(eval_l0_result IS NULL OR eval_l0_result IN ('pass','fail','pending')),
  eval_l0_action TEXT CHECK(eval_l0_action IS NULL OR eval_l0_action IN ('none','hold','rework','whole_fail')),
  eval_offline_score REAL,
  proposal_digest TEXT CHECK(proposal_digest IS NULL OR (length(proposal_digest)=64 AND proposal_digest NOT GLOB '*[^0-9a-f]*')),
  proposal_event_id TEXT,
  stop_reason TEXT,
  history_json TEXT NOT NULL DEFAULT '[]' CHECK(json_valid(history_json) AND json_type(history_json)='array'),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(batch_id, variant_key)
);
CREATE INDEX IF NOT EXISTS idx_mv_matrix_variants_batch ON mv_matrix_variants(batch_id, status);
CREATE INDEX IF NOT EXISTS idx_mv_matrix_variants_song_sha ON mv_matrix_variants(song_id, final_mv_sha256);
CREATE INDEX IF NOT EXISTS idx_mv_matrix_variants_eval_sample ON mv_matrix_variants(eval_sample_id);
