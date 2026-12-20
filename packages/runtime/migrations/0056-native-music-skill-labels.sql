-- Only replace obsolete stock labels; enabled state, routing and user edits stay intact.
UPDATE skills SET name='原生 YuE2 歌曲制作'
WHERE skill_id='music-generation' AND is_builtin=1 AND name IN ('唱歌与重新编曲','音乐生成');
UPDATE skills SET blurb='创作冻结后生成歌曲，自动检查发音并完成后期，交用户试听定稿'
WHERE skill_id='music-generation' AND is_builtin=1 AND blurb IN ('YuE2 生成歌曲，MuLaCover 根据参考歌曲重新编曲','生成并交付指定时长的 MiniMax Music 3 音乐');
UPDATE skills SET description='创作冻结后生成歌曲，自动检查发音并完成后期，交用户试听定稿'
WHERE skill_id='music-generation' AND is_builtin=1 AND description IN ('YuE2 生成歌曲，MuLaCover 根据参考歌曲重新编曲','生成并交付指定时长的 MiniMax Music 3 音乐');
