import type { SingerVoice, VoiceDesignHint } from '@acp/contract/assets';

/** The contract takes a person's voice whole (timbre, range and at least one style tag) or not at all. */
export const VOICE_MAX_TAGS = 12, VOICE_MAX_TAG_LENGTH = 40;

export type VoiceCheck = { voice?: SingerVoice; generate_voice?: VoiceDesignHint; problem?: string };

/**
 * Reads the three optional voice fields of the new-asset form. Without 生成音色: all empty = no voice; partly filled = says what is missing instead of sending a voice the SDK refuses.
 * With 生成音色 (user 2026-11-09): every field is optional; the filled ones are kept and the Runtime infers the rest from the description (all three filled = nothing left to infer).
 */
export function checkVoiceFields(timbre: string, range: string, tags: string, generate = false): VoiceCheck {
  const styleTags = tags.split(/[、，,]/).map(value => value.trim()).filter(Boolean);
  if (styleTags.length > VOICE_MAX_TAGS) return { problem: `声音风格最多 ${VOICE_MAX_TAGS} 个，现在有 ${styleTags.length} 个。` };
  const long = styleTags.find(tag => tag.length > VOICE_MAX_TAG_LENGTH);
  if (long) return { problem: `每个声音风格最多 ${VOICE_MAX_TAG_LENGTH} 个字：“${long.slice(0, 12)}…”太长。` };
  const missing = [!timbre.trim() && '音色', !range.trim() && '音域', !styleTags.length && '声音风格'].filter(Boolean);
  if (!missing.length) return { voice: { timbre: timbre.trim(), range: range.trim(), style_tags: styleTags } };
  if (generate) return { generate_voice: { ...(timbre.trim() ? { timbre: timbre.trim() } : {}), ...(range.trim() ? { range: range.trim() } : {}), ...(styleTags.length ? { style_tags: styleTags } : {}) } };
  if (missing.length === 3) return {};
  return { problem: `声音信息要三项一起填，还缺${missing.join('、')}；不想填全就勾选“生成音色”让系统推断，或把已填的清空。` };
}
