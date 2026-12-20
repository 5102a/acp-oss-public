/** Select an instruction companion, never a workflow or an execution backend. */
export type SkillLinkageContext = {
  scene?: string;
  user_text?: string;
  human_presence?: boolean;
  disabled_skill_ids?: readonly string[];
};

const visualSkills = new Set(["image-edit-forge", "krea2-image-gen", "h3-prompt-writing", "comfy-drama-studio"]);
const visualCapability = (capabilityId?: string): boolean => !capabilityId
  || /^(?:image\.|video\.)/.test(capabilityId)
  || ["regular_edit", "high_res_local_edit", "outpaint", "agent.direction", "agent.style"].includes(capabilityId);
const presenceIntent = /活人感|人物自然化|人物(?:视觉|形象)?去\s*AI\s*味|human[-_ ]presence/iu;
const explicitOptOut = /(?:不要|无需|不用|不需要|禁用|关闭).{0,8}(?:活人感|人物自然化|human[-_ ]presence)/iu;

export function selectSkillCompanions(skillId: string, capabilityId?: string, context: SkillLinkageContext = {}): string[] {
  if (!visualSkills.has(skillId) || !visualCapability(capabilityId)
    || context.disabled_skill_ids?.includes("human-presence") || context.human_presence === false) return [];
  if (context.human_presence === true) return ["human-presence"];
  const text = `${context.scene ?? ""} ${context.user_text ?? ""}`;
  if (explicitOptOut.test(text)) return [];
  return presenceIntent.test(text) ? ["human-presence"] : [];
}
