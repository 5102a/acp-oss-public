-- Backend readiness is an execution binding concern. Preserve user capability
-- edits, approval state and rule content while normalizing functional routing.
WITH expanded AS (
  SELECT skills.skill_id, CAST(rule.key AS INTEGER) AS ordinal,
         json_extract(rule.value, '$.workflow_id') AS old_workflow_id,
         json_extract(rule.value, '$.capability_id') AS capability_id,
         COALESCE(json_extract(rule.value, '$.priority'), 0) AS priority,
         CASE WHEN json_extract(rule.value, '$.workflow_id') IN ('comfyui.h3.video', 'runninghub.h3.video', 'h3_reference_video')
           THEN 'h3_reference_video' ELSE json_extract(rule.value, '$.workflow_id') END AS workflow_id,
         json_remove(COALESCE(json_extract(rule.value, '$.when'), '{}'), '$.backend', '$.available', '$.requires_resources') AS business_when,
         rule.value AS original_rule
  FROM skills, json_each(skills.routing_rules_json) AS rule
  WHERE json_extract(rule.value, '$.workflow_id') != 'runninghub.image'
), normalized AS (
  SELECT *, json_set(original_rule, '$.workflow_id', workflow_id, '$.when', json(business_when)) AS normalized_rule,
    (SELECT json_group_object(key, json(value)) FROM (
      SELECT key, CASE type
        WHEN 'text' THEN json_quote(value)
        WHEN 'true' THEN 'true'
        WHEN 'false' THEN 'false'
        WHEN 'null' THEN 'null'
        ELSE value END AS value
      FROM json_each(business_when) ORDER BY key
    )) AS canonical_when
  FROM expanded
), ranked AS (
  SELECT *, ROW_NUMBER() OVER (
    PARTITION BY skill_id, capability_id, workflow_id,
      CASE WHEN workflow_id = 'h3_reference_video' THEN canonical_when ELSE CAST(ordinal AS TEXT) END
    ORDER BY priority DESC, ordinal ASC
  ) AS duplicate_rank
  FROM normalized
)
UPDATE skills
SET routing_rules_json = COALESCE((
  SELECT json_group_array(json(normalized_rule)) FROM (
    SELECT normalized_rule FROM ranked
    WHERE ranked.skill_id = skills.skill_id AND duplicate_rank = 1
    ORDER BY ordinal
  )
), '[]');
