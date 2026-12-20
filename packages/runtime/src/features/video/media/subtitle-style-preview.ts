import { SubtitlePreviewQuery, type MVAspectRatio } from '@acp/contract/video';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SUBTITLE_FONTS, SUBTITLE_STYLES } from '@acp/contract/subtitle-styles';
import { PlatformError } from '@acp/contract';
import { PLAY_RES, shiftSubtitles } from './mv-subtitles.ts';
import { escapeFilterOptionValue } from './promo-video.ts';
import { runTool } from './mv-verify.ts';
import { subtitleFontPath } from './subtitle-fonts.ts';

export const availableSubtitleFonts = () => SUBTITLE_FONTS.filter(font => existsSync(subtitleFontPath(font.id)!)).map(({ id, name }) => ({ id, name }));
const previews = new Map<string, Promise<Buffer>>();
let tail: Promise<unknown> = Promise.resolve();
/** Preview and export use exactly the same ASS glyphs, fonts, colors and layers. */
export function subtitleStylePreview(raw: unknown, frame?: { aspect: MVAspectRatio; text?: string; format?: 'png' | 'mp4' }): Promise<Buffer> {
  const parsed = SubtitlePreviewQuery.safeParse(raw);
  if (!parsed.success) throw new PlatformError('VALIDATION_FAILED', '字幕风格、字体或颜色不合法', '请选择可用字体和六位颜色值。', 422);
  const { position_x: _x, position_y: _y, ...options } = parsed.data, preset = SUBTITLE_STYLES.find(item => item.id === options.style_id)!;
  const font = SUBTITLE_FONTS.find(item => item.id === (options.font_id ?? ('font_id' in preset ? preset.font_id : 'yahei')))!;
  const fontPath = subtitleFontPath(font.id)!;
  if (!existsSync(fontPath)) throw new PlatformError('ADAPTER_UNAVAILABLE', `缺少${font.name}`, '选择可用字体后重试。', 503);
  const text = frame?.text ?? '原来你的习惯', aspect = frame?.aspect ?? '16:9', res = PLAY_RES[aspect];
  const animated = frame?.format === 'mp4';
  const key = JSON.stringify([frame ? aspect : 'strip', text, options.style_id, font.id, options.color ?? '', options.accent ?? '', options.font_size ?? '', options.font_bold ?? '', animated, ...(animated ? [parsed.data.position_x, parsed.data.position_y] : [])]);
  const cached = previews.get(key); if (cached) return cached;
  const promise = tail.catch(() => {}).then(async () => {
    const dir = mkdtempSync(join(tmpdir(), 'acp-subtitle-preview-'));
    try {
      mkdirSync(join(dir, 'fonts')); copyFileSync(fontPath, join(dir, 'fonts', font.file));
      const subs = shiftSubtitles({ srt_text: `1\n${animated ? '00:00:00,300 --> 00:00:02,500' : '00:00:00,100 --> 00:00:01,200'}\n${text}\n`, srt_sha256: '0'.repeat(64), aligned_master_sha256: '0'.repeat(64),
        window: { start_frame: 0, end_frame: animated ? 72 : 36 }, hold: animated ? { max_gap_ms: 0, release_after_ms: 0 } : undefined, aspect_ratio: aspect, style: { ...options, font_family: font.family,
          ...(frame ? { position_x: animated ? parsed.data.position_x ?? 50 : 50, position_y: animated ? parsed.data.position_y ?? 80 : 50 } : { font_size: Math.min(260, (options.style_id.startsWith('letter-') ? 220 : 142) * (options.font_size ?? preset.font_size) / preset.font_size), margin_v: 300, margin_lr: 100 }) } });
      const ass = join(dir, 'preview.ass'), output = join(dir, animated ? 'preview.mp4' : 'preview.png'); writeFileSync(ass, subs.ass);
      await runTool('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', animated ? `color=c=0x19202a:s=${res.width}x${res.height}:r=24:d=3` : frame ? `color=c=black@0:s=${res.width}x${res.height}:r=24:d=1.5,format=rgba` : 'color=c=0x19202a:s=1920x1080:r=24:d=1.5', '-vf',
        `ass=filename=${escapeFilterOptionValue(ass)}:fontsdir=${escapeFilterOptionValue(join(dir, 'fonts'))}${animated ? `,scale=${res.width / 2}:${res.height / 2}` : frame ? `:alpha=1,scale=${res.width / 2}:${res.height / 2},format=rgba` : ',crop=1800:420:60:460,scale=900:210'}`,
        ...(animated ? ['-an', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p', '-movflags', '+faststart'] : ['-ss', '0.8', '-frames:v', '1']), '-threads', '1', '-filter_threads', '1', output], { timeoutMs: 30000 });
      return readFileSync(output);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  tail = promise; previews.set(key, promise);
  if (previews.size > 48) previews.delete(previews.keys().next().value!);
  void promise.catch(() => previews.delete(key));
  return promise;
}
