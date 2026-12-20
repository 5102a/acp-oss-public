import { z } from "zod";
import { CreativeSkill } from './skills.ts';
export const SkillResponse = z.object({ skill: CreativeSkill }).strict();

/**
 * `POST /skills/:id/copy` (docs/product-spec.md 7.6): built-in skills can only be enabled or disabled; to rewrite one the user saves a custom copy and edits that.
 * Every field is optional: the platform names the copy `custom-<skill_id>` and, without a slash_cmd, the copy answers the same slash command as the skill it was
 * copied from (in place of the built-in, which stays enabled and untouched).
 */
export const SkillCopyInput = z.object({
  skill_id: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,79}$/).optional(),
  slash_cmd: z.string().trim().min(1).max(60).optional(),
  slash_aliases: z.array(z.string().trim().min(1).max(60)).max(10).optional(),
  name: z.string().trim().min(1).max(120).optional(),
}).strict();
export type SkillCopyInput = z.input<typeof SkillCopyInput>;
