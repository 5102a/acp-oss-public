import { z } from 'zod';
import { SUBTITLE_FONTS, SUBTITLE_STYLES } from './subtitle-styles.ts';

export const SubtitleAppearanceInput = z.object({
  style_id: z.string().refine(value => SUBTITLE_STYLES.some(style => style.id === value)),
  font_id: z.string().refine(value => SUBTITLE_FONTS.some(font => font.id === value)).optional(),
  color: z.string().regex(/^#[0-9a-f]{6}$/i).optional(),
  accent: z.string().regex(/^#[0-9a-f]{6}$/i).optional(),
  position_x: z.number().finite().min(0).max(100).optional(),
  position_y: z.number().finite().min(0).max(100).optional(),
  font_size: z.number().finite().min(12).max(200).optional(),
  font_bold: z.boolean().optional(),
}).strict();
export const ApplySubtitleAppearanceInput = SubtitleAppearanceInput.extend({ sample_digest: z.string().min(1).max(200) }).strict();
/** GET /subtitle-styles/fonts: the subtitle fonts installed on the Runtime host (a `font_id` of the appearance input must be one of these). */
export const SubtitleFontListResponse = z.object({ fonts: z.array(z.object({ id: z.string().min(1), name: z.string().min(1) }).strict()) }).strict();
export type SubtitleFontListResponse = z.infer<typeof SubtitleFontListResponse>;
const percentQuery = z.preprocess(value => typeof value === 'string' && value.trim() ? Number(value) : value, z.number().finite().min(0).max(100).optional());
export const SubtitlePreviewQuery = SubtitleAppearanceInput.extend({ position_x: percentQuery, position_y: percentQuery,
  font_bold: z.preprocess(value => value === 'true' ? true : value === 'false' ? false : value, z.boolean().optional()),
  font_size: z.preprocess(value => typeof value === 'string' && value.trim() ? Number(value) : value, z.number().finite().min(12).max(200).optional()) });
export const SubtitlePositionPreviewQuery = SubtitlePreviewQuery.extend({
  aspect: z.enum(['9x16', '16x9']), text: z.string().trim().min(1).max(200).regex(/^[^{}\\\r\n]+$/u).optional(),
  format: z.enum(['png', 'mp4']).optional(),
});
