-- Add functional image editing subcategories without rewriting legacy catalogue rows.
ALTER TABLE workflow_entries ADD COLUMN capability_id TEXT
  CHECK (capability_id IS NULL OR capability_id IN ('regular_edit','high_res_local_edit','outpaint'));
CREATE INDEX idx_workflow_entries_capability ON workflow_entries(capability_id);

-- Registration means selectable; runtime dependency/readiness checks remain authoritative.
INSERT OR IGNORE INTO workflow_entries
  (workflow_id, capability_id, name, task_types_json, edit_scenes_json, model, recommended,
   input_contract_json, prompt_grammar_ref, workflow_json_ref, backend_id, is_builtin, enabled, updated_at)
VALUES
  ('qwen21_regular_edit', 'regular_edit', 'Qwen 2.1 常规编辑', '["image_edit"]', '["head_swap","outfit_swap","instruct","multi_ref","background"]', 'qwen-2.1', 1,
   '{"base":1,"refs":1}', 'qwen_edit_instruction', 'qwen21/regular_edit.visual.json', 'comfyui', 1, 1, '2026-10-06T00:00:00.000Z'),
  ('qwen21_high_res_local_edit', 'high_res_local_edit', 'Qwen 2.1 高分辨率局部修改', '["image_edit"]', '["head_swap","outfit_swap","instruct","multi_ref","background"]', 'qwen-2.1', 1,
   '{"base":1,"refs":1}', 'qwen_edit_instruction', 'qwen21/high_res_local_edit.visual.json', 'comfyui', 1, 1, '2026-10-06T00:00:00.000Z'),
  ('qwen21_outpaint', 'outpaint', 'Qwen 2.1 扩图', '["image_edit"]', '[]', 'qwen-2.1', 1,
   '{"base":1,"refs":1}', 'qwen_edit_instruction', 'qwen21/outpaint.visual.json', 'comfyui', 1, 1, '2026-10-06T00:00:00.000Z');
