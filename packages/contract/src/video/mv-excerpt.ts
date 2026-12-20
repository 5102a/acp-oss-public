import { z } from 'zod';
import { PromoVideoRequest } from './promo-video.ts';

const file = z.object({ path: z.string().min(1), sha256: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
export const MVExcerptRequest = z.object({
  schema: z.literal('music-mv-excerpt-v1'),
  purpose: z.enum(['technical_rehearsal', 'release_candidate']),
  audio: file,
  audio_start_seconds: z.number().finite().nonnegative(),
  duration_seconds: z.number().finite().min(20).max(35).default(30),
  segments: z.array(z.object({ source: file, start_seconds: z.number().finite().nonnegative(),
    end_seconds: z.number().finite().positive() }).strict().refine(s => s.end_seconds > s.start_seconds, '镜头出点必须晚于入点')).min(1).max(24),
  /** Clip-local SRT/ASS, not the whole-song timestamps. */
  subtitles: file.optional(),
  fonts_dir: PromoVideoRequest.shape.fonts_dir,
  fonts: PromoVideoRequest.shape.fonts,
  width: z.number().int().min(64).max(2160).refine(n => n % 2 === 0).default(576),
  height: z.number().int().min(64).max(3840).refine(n => n % 2 === 0).default(1024),
  fps: z.union([z.literal(24), z.literal(30)]).default(24),
  title: z.string().trim().min(1).max(100),
  artist: z.string().trim().min(1).max(100),
  post_copy: z.string().max(2000),
  topics: z.array(z.string().trim().min(1).max(60)).max(10).default([]),
}).strict().superRefine((p, ctx) => {
  if ((p.fonts_dir === undefined) !== (p.fonts === undefined) || p.fonts_dir !== undefined && !p.subtitles) ctx.addIssue({ code: 'custom', path: ['fonts'], message: '字体目录与字体清单须同时提供，且必须有字幕' });
  if (new Set(p.fonts?.map(f => f.file.toLowerCase())).size !== (p.fonts?.length ?? 0)) ctx.addIssue({ code: 'custom', path: ['fonts'], message: '字体文件重复' });
  const total = p.segments.reduce((n, s) => n + s.end_seconds - s.start_seconds, 0);
  if (Math.abs(total - p.duration_seconds) > 1 / p.fps) ctx.addIssue({ code: 'custom', path: ['segments'], message: '镜头必须连续装配覆盖目标时长；不得自动循环或补帧凑时长' });
  if (Math.abs(p.width / p.height - 9 / 16) > 0.001) ctx.addIssue({ code: 'custom', path: ['width'], message: '此入口为9:16宣传MV，其他画幅走通用时间线' });
});
export type MVExcerptRequest = z.infer<typeof MVExcerptRequest>;
