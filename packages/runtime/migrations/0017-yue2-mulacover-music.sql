-- User-selected music defaults. Only replace the unchanged built-in routing seed.
UPDATE skills SET capability_ids_json='["audio.music","audio.music_cover"]',
  routing_rules_json='[{"rule_id":"audio.music:yue2:100","capability_id":"audio.music","workflow_id":"yue2","priority":100,"enabled":true,"when":{},"reason":"唱歌生成默认 YuE2；执行后端与模型就绪单独检查"},{"rule_id":"audio.music_cover:mulacover:100","capability_id":"audio.music_cover","workflow_id":"mulacover","priority":100,"enabled":true,"when":{"has_reference_audio":true},"reason":"参考歌曲重新编曲使用 MuLaCover；必须提供参考音频"}]',
  routing_status='approved'
WHERE skill_id='music-generation' AND is_builtin=1 AND capability_ids_json='["audio.music"]'
  AND source_ref='.agents/skills/music-generation/SKILL.md'
  AND routing_rules_json='[{"rule_id":"audio.music:minimax-music3:100","capability_id":"audio.music","workflow_id":"minimax-music3","priority":100,"enabled":true,"when":{},"reason":"Music 3 生成并核验实际音轨；执行后端另行选择"}]';

-- Preserve custom rule identities, priorities, conditions and reasons; retire execution.
UPDATE skills SET routing_rules_json=(SELECT json_group_array(json(rule)) FROM (
  SELECT CASE WHEN json_extract(value,'$.workflow_id')='minimax-music3'
    THEN json_set(value,'$.enabled',json('false')) ELSE value END AS rule
  FROM json_each(skills.routing_rules_json) ORDER BY CAST(key AS INTEGER)
)) WHERE EXISTS (SELECT 1 FROM json_each(skills.routing_rules_json) WHERE json_extract(value,'$.workflow_id')='minimax-music3');

-- Update stock descriptions only; user copy and deletion remain intact.
UPDATE skills SET blurb='YuE2 生成歌曲，MuLaCover 根据参考歌曲重新编曲' WHERE skill_id='music-generation' AND is_builtin=1 AND blurb='生成并交付指定时长的 MiniMax Music 3 音乐';
UPDATE skills SET description='YuE2 生成歌曲，MuLaCover 根据参考歌曲重新编曲' WHERE skill_id='music-generation' AND is_builtin=1 AND description='生成并交付指定时长的 MiniMax Music 3 音乐';
UPDATE skills SET name='唱歌与重新编曲' WHERE skill_id='music-generation' AND is_builtin=1 AND name='音乐生成';
