-- Replace only exact historic seed reasons on the corresponding built-in
-- logical workflows. User-authored reasons, priority, enabled and approval stay.
UPDATE skills
SET routing_rules_json = (
  SELECT json_group_array(json(updated_rule)) FROM (
    SELECT CASE
      WHEN json_extract(rule.value, '$.workflow_id') = 'h3_reference_video'
        AND json_extract(rule.value, '$.reason') IN (
          '本地 H3 必须已启用', '云端 H3 必须已固定映射',
          '本地 H3 已启用并就绪时可选', '显式云端且固定映射就绪'
        )
      THEN json_set(rule.value, '$.reason', 'H3 参考视频生成；执行后端不影响工作流推荐')
      WHEN json_extract(rule.value, '$.workflow_id') = 'minimax-music3'
        AND json_extract(rule.value, '$.reason') = '本地 Music 3 生成并核验实际音轨'
      THEN json_set(rule.value, '$.reason', 'Music 3 生成并核验实际音轨；执行后端另行选择')
      ELSE rule.value
    END AS updated_rule
    FROM json_each(skills.routing_rules_json) AS rule
    ORDER BY CAST(rule.key AS INTEGER)
  )
)
WHERE is_builtin = 1 AND EXISTS (
  SELECT 1 FROM json_each(skills.routing_rules_json) AS rule
  WHERE (json_extract(rule.value, '$.workflow_id') = 'h3_reference_video'
    AND json_extract(rule.value, '$.reason') IN (
      '本地 H3 必须已启用', '云端 H3 必须已固定映射',
      '本地 H3 已启用并就绪时可选', '显式云端且固定映射就绪'
    )) OR (json_extract(rule.value, '$.workflow_id') = 'minimax-music3'
      AND json_extract(rule.value, '$.reason') = '本地 Music 3 生成并核验实际音轨')
);
