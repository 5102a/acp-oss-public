import type { CreativeSkill } from "@acp/contract/agent";
import { DEFAULT_SKILLS as CONTRACT_DEFAULT_SKILLS } from "@acp/contract/agent";

/**
 * The page no longer has an in-page chat. What stays here is the skill definition the home skill cards and the skill routing editor share
 * (a skill is used by copying its slash command to the external Agent).
 */
export type SkillDef = {
  skill_id: string;
  slash_cmd: string;
  slash_aliases?: string[];
  category?: string;
  name: string;
  blurb: string;
  entry?: string;
  description?: string;
  prompt_template?: string;
  task_types?: string[];
  edit_scenes?: string[];
  default_workflow_ids?: Record<string, string>;
  applicable_roles?: string[];
  applicable_nodes?: string[];
  is_builtin?: boolean;
  enabled?: boolean;
  updated_at?: string;
  capability_ids?: CreativeSkill["capability_ids"];
  routing_rules?: CreativeSkill["routing_rules"];
  routing_status?: CreativeSkill["routing_status"];
  source_ref?: string;
};

export const DEFAULT_SKILLS: SkillDef[] = CONTRACT_DEFAULT_SKILLS as SkillDef[];
