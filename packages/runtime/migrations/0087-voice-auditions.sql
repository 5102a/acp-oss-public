-- 音色试听 (user 2026-11-09): a short clip of a person asset's designed voice, made on RunningHub with Qwen3-TTS VoiceDesign. One row per request; the idempotency
-- key makes a repeated request return the same row, so it never pays twice. The row keeps the frozen request (voice, instruction, script, seed) and the pointers needed
-- to find the work again (its project, prepared node, graph job); the state shown is read from the job every time. `audio_material_id` is filled in once the job
-- succeeded; `error` is why a start did not reach the provider, cleared once a job exists. The row names its audio, so a sweep keeps the clip like the asset itself.
CREATE TABLE asset_voice_auditions (
  audition_id TEXT PRIMARY KEY,
  asset_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE CHECK(length(idempotency_key) BETWEEN 1 AND 200),
  voice_json TEXT NOT NULL,
  instruct TEXT NOT NULL,
  script TEXT NOT NULL,
  seed INTEGER NOT NULL CHECK(seed >= 0),
  project_id TEXT,
  node_id TEXT,
  job_id TEXT,
  audio_material_id TEXT,
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX asset_voice_auditions_asset ON asset_voice_auditions(asset_id, created_at);
CREATE INDEX asset_voice_auditions_job ON asset_voice_auditions(job_id) WHERE job_id IS NOT NULL;
