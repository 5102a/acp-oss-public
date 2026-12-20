import { CreativeSkill, type SkillCategory } from '@acp/contract/agent';

export const SKILL_CATEGORIES: { value: Exclude<SkillCategory, 'drama'>; label: string }[] = [
  { value: 'image', label: '图像' }, { value: 'video', label: '视频' }, { value: 'audio', label: '音频' },
  { value: 'style', label: '造型' }, { value: 'text', label: '文本' }, { value: 'delivery', label: '分发' },
  { value: 'tool', label: '工具' }, { value: 'system', label: '系统' },
];

export function isPausedSkill(skill: Pick<CreativeSkill, 'skill_id' | 'category'>): boolean {
  return skill.category === 'drama' || skill.skill_id === 'comfy-drama-studio';
}

export function newSkillDraft(): CreativeSkill {
  return CreativeSkill.parse({ skill_id: `custom-skill-${crypto.randomUUID()}`, name: '新技能', slash_cmd: '新技能', category: 'image' });
}

/** Only editable fields cross the update boundary; source_ref and copy_of stay under Runtime ownership. */
export function skillDraftInput(draft: CreativeSkill) {
  return {
    name: draft.name.trim(), slash_cmd: draft.slash_cmd.trim().replace(/^\/+/, ''),
    slash_aliases: draft.slash_aliases.map(alias => alias.trim().replace(/^\/+/, '')).filter(Boolean),
    category: draft.category, blurb: draft.blurb.trim(), description: draft.description.trim(),
    prompt_template: draft.prompt_template, default_workflow_ids: draft.default_workflow_ids,
    capability_ids: draft.capability_ids, routing_rules: draft.routing_rules,
    routing_status: 'draft' as const, enabled: draft.enabled,
  };
}
