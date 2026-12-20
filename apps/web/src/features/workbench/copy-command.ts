/**
 * "复制口令": the page no longer talks to an in-page chat. A skill is used by pasting its slash command to the external Agent, so the page only puts
 * the command on the clipboard and says where to send it.
 */
import { copyText, type ClipboardLike } from '../../copy-text.ts';

export const COPIED_FOR_AGENT_MESSAGE = '已复制，发给 Agent';
export const COPY_FAILED_MESSAGE = '复制失败，请手动输入这句口令';

export interface CommandSource { slash_cmd: string }
export interface CopyCommandResult { ok: boolean; text: string; message: string }

/** The slash command of a skill as the user pastes it to the Agent ("/做歌"). */
export function skillCommand(skill: CommandSource): string {
  return `/${skill.slash_cmd.replace(/^\/+/, '')}`;
}

/** Copies the skill's command; the message is what the caller shows as a toast. Never throws. */
export async function copySkillCommand(skill: CommandSource, clipboard?: ClipboardLike): Promise<CopyCommandResult> {
  const text = skillCommand(skill), ok = await copyText(text, clipboard);
  return { ok, text, message: ok ? COPIED_FOR_AGENT_MESSAGE : `${COPY_FAILED_MESSAGE}：${text}` };
}
