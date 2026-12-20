-- Qwen Image 2.1 only edits images (user 2026-11-07, docs/product-spec.md 4.3): its text-to-image route qwen_t2i is retired.
-- Stored rows stay for historical work; nothing new can list, route to or run it. Text-to-image is Krea 2.
UPDATE workflow_entries SET enabled = 0 WHERE workflow_id = 'qwen_t2i';

-- Every Skill (built-in or custom) drops its rules that route to qwen_t2i, keeping the others in order. The digital-human-singing
-- character-sheet rule is replaced in place by the Krea 2 character-card rule, the same as DEFAULT_SKILL_ROUTING.
UPDATE skills SET routing_rules_json = (
  SELECT json_group_array(json(CASE
    WHEN json_extract(r.value, '$.workflow_id') = 'qwen_t2i'
      THEN '{"rule_id":"image.character_sheet:krea2_character_card:100","capability_id":"image.character_sheet","workflow_id":"krea2_character_card","priority":100,"enabled":true,"when":{},"reason":"缺少人物素材时用 Krea 2 人物规范卡 LoRA"}'
    ELSE r.value END))
  FROM (SELECT key, value FROM json_each(skills.routing_rules_json) ORDER BY key) AS r
  WHERE json_extract(r.value, '$.workflow_id') <> 'qwen_t2i'
    OR (skills.skill_id = 'digital-human-singing' AND json_extract(r.value, '$.capability_id') = 'image.character_sheet'
      AND NOT EXISTS (SELECT 1 FROM json_each(skills.routing_rules_json) WHERE json_extract(value, '$.workflow_id') = 'krea2_character_card'
        AND json_extract(value, '$.capability_id') = 'image.character_sheet'))
)
WHERE json_valid(routing_rules_json)
  AND EXISTS (SELECT 1 FROM json_each(skills.routing_rules_json) WHERE json_extract(value, '$.workflow_id') = 'qwen_t2i');

UPDATE skills SET default_workflow_ids_json = json_remove(default_workflow_ids_json, '$.text_to_image')
WHERE json_valid(default_workflow_ids_json) AND json_extract(default_workflow_ids_json, '$.text_to_image') = 'qwen_t2i';

-- The built-in image-edit-forge no longer offers text-to-image; its seed texts change only where they were never edited.
UPDATE skills SET task_types_json = '["image_edit","image_to_image"]'
WHERE skill_id = 'image-edit-forge' AND is_builtin = 1 AND task_types_json = '["image_edit","image_to_image","text_to_image"]';
UPDATE skills SET blurb = '基于 Qwen-Image-2.1 的图像编辑与图生图（千问只做编辑，文生图用 Krea 2）'
WHERE skill_id = 'image-edit-forge' AND is_builtin = 1 AND blurb = '基于 Qwen-Image-2.1 的图像编辑、图生图与高质量文生图';
UPDATE skills SET description = '专业图像编辑工坊，支持换头、换身、背景替换与自然语言指令编辑；文生图请用 Krea 2'
WHERE skill_id = 'image-edit-forge' AND is_builtin = 1 AND description = '专业图像编辑工坊，支持文生图、换头、换身、背景替换与自然语言指令编辑';
