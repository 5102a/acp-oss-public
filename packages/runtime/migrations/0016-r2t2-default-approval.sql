-- The user explicitly approved R2T2 as the default ASR. Approve only the untouched
-- new R2T2 seed; preserve every other Skill and all subsequently customized rules.
UPDATE skills SET routing_status='approved'
WHERE skill_id='speech-transcription' AND is_builtin=1 AND routing_status='draft'
  AND capability_ids_json='["audio.transcribe","subtitle.generate_srt"]'
  AND source_ref='.agents/skills/speech-transcription/SKILL.md'
  AND routing_rules_json='[{"rule_id":"audio.transcribe:r2t2_transcribe:100","capability_id":"audio.transcribe","workflow_id":"r2t2_transcribe","priority":100,"enabled":true,"when":{},"reason":"默认 R2T2 真实语音识别，支持上下文与热词"},{"rule_id":"subtitle.generate_srt:r2t2_subtitle_srt:100","capability_id":"subtitle.generate_srt","workflow_id":"r2t2_subtitle_srt","priority":100,"enabled":true,"when":{},"reason":"按真实分段导出 SRT 并提示时间需校对"}]';
