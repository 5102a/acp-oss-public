import { join } from 'node:path';
import { SUBTITLE_FONTS } from '@acp/contract/subtitle-styles';

/** Only catalog IDs resolve. The public snapshot does not redistribute font files. */
export function subtitleFontPath(id: string, systemDir = process.env.ACP_SUBTITLE_FONT_DIR?.trim() || join(process.env.WINDIR ?? 'C:/Windows', 'Fonts')): string | undefined {
  const font = SUBTITLE_FONTS.find(item => item.id === id);
  return font ? join(systemDir, font.file) : undefined;
}
