-- R2T2 transcription intent/result records. No legacy schema or committed migration is modified.
CREATE TABLE asr_transcriptions (
  transcription_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(project_id),
  request_id TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  source_material_id TEXT NOT NULL,
  options_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('running','succeeded','failed')),
  response_json TEXT,
  error_json TEXT,
  created_at TEXT NOT NULL,
  finished_at TEXT,
  UNIQUE(project_id, request_id)
);
CREATE INDEX idx_asr_transcriptions_project ON asr_transcriptions(project_id, created_at);

INSERT INTO skills (skill_id,slash_cmd,slash_aliases_json,name,category,blurb,description,prompt_template,
  task_types_json,edit_scenes_json,default_workflow_ids_json,applicable_roles_json,applicable_nodes_json,
  is_builtin,enabled,updated_at,capability_ids_json,routing_rules_json,routing_status,source_ref)
VALUES ('speech-transcription','转写','["字幕","语音识别","ASR"]','R2T2 语音转写与字幕','audio',
  '音频或视频语音转文本，支持热词与上下文，生成 SRT 字幕',
  '使用默认 R2T2/T8 真实语音识别；字幕使用真实分段时间且需要校对','','[]','[]','{}','[]','["workflow.new"]',
  1,1,'2026-10-06T00:00:00.000Z','["audio.transcribe","subtitle.generate_srt"]',
  '[{"rule_id":"audio.transcribe:r2t2_transcribe:100","capability_id":"audio.transcribe","workflow_id":"r2t2_transcribe","priority":100,"enabled":true,"when":{},"reason":"默认 R2T2 真实语音识别，支持上下文与热词"},{"rule_id":"subtitle.generate_srt:r2t2_subtitle_srt:100","capability_id":"subtitle.generate_srt","workflow_id":"r2t2_subtitle_srt","priority":100,"enabled":true,"when":{},"reason":"按真实分段导出 SRT 并提示时间需校对"}]',
  'draft','.agents/skills/speech-transcription/SKILL.md')
ON CONFLICT(skill_id) DO NOTHING;
