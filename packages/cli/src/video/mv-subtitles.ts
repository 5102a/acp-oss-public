/** `acp mv subtitles`: the burned-in subtitles of the MV window, from the song's SRT (P5-B shiftSubtitles).
 * Rule (user 2026-10-23, MV_SUBTITLE_HOLD): a line is held until the next line starts when the gap to the NEXT line of the whole song is at most 3 s, otherwise it
 * disappears 1 s after it is sung (cut at the window end); no subtitle on frame 0; ASS times on the 24 fps grid; trailing punctuation dropped; PlayRes and safe frame per aspect.
 * Writes subtitles/subs.{srt,ass,json} and stages the pinned font under subtitles/fonts/ (the assembler gives libass that folder only). */
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { z } from 'zod';
import { MV_SUBTITLE_HOLD, validateSubtitleRetiming, subtitleFontPath } from '@acp/runtime/production-media';
import { MV_PREFLIGHT_SUBTITLES, SUBTITLE_APPEARANCE_DEFAULTS, SUBTITLE_FONTS, SUBTITLE_STYLES } from '@acp/contract/subtitle-styles';
import { MvRefusal, done, errorText, flagString, readJsonFile, requireFlag, sha256Hex, writeJsonAtomic, type Flags, type Json, type MvDeps, type MvResult } from './mv-core.ts';
import { MV_SUBTITLE_FONT_FILE } from './mv-doctor.ts';
import { acquireRunLock, readFrozenPlan, readSourceLock, readState, runPaths, timeline } from './mv-ledger.ts';
import { relPath } from './mv-settle.ts';

const SCHEMA = 'mv-subtitles-result-v1';
export const StyleFile = z.object({
  schema: z.literal('mv-subtitle-style-v1').optional(),
  /** A font file to use instead of the default Microsoft YaHei (copied and pinned by SHA; the plan's subtitles.font.file_sha256 must match when the plan pins one). */
  font_file: z.string().min(1).optional(),
  /** Overrides of SubtitleStyle (font_family, font_size, margin_v, ...). */
  style: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).refine(style => Object.entries(style).every(([key, value]) => typeof value !== 'boolean' || key === 'font_bold')).optional(),
  /** Explicit two-line breaks: cue text -> parts that join back to the text. */
  wraps: z.record(z.string(), z.array(z.string().min(1)).min(2)).optional(),
  timing_srt: z.string().min(1).optional(),
}).strict();

export const subtitlesDir = (root: string): string => join(root, 'subtitles');
export interface SubtitleBundle { dir: string; ass: string; srt: string; json: string; fontsDir: string }
export const subtitleFiles = (root: string): SubtitleBundle => { const dir = subtitlesDir(root); return { dir, ass: join(dir, 'subs.ass'), srt: join(dir, 'subs.srt'), json: join(dir, 'subs.json'), fontsDir: join(dir, 'fonts') }; };

export async function runMvSubtitles(flags: Flags, deps: MvDeps): Promise<MvResult> {
  const runRoot = resolve(requireFlag(flags, 'run-root')), paths = runPaths(runRoot), dryRun = flags['dry-run'] === true, styleArg = flagString(flags, 'style');
  const state = readState(paths), lock = readSourceLock(paths), plan = readFrozenPlan(paths);
  if (state.aspect_ratio === null || state.plan === null) throw new MvRefusal('MV_NOT_PLANNED', '这次运行还没有冻结的方案或画幅', '先 acp mv plan。');
  const files = subtitleFiles(runRoot);

  let styleFile: z.infer<typeof StyleFile> = plan.preparation?.preflight_policy ? { style: { ...MV_PREFLIGHT_SUBTITLES } } : {};
  if (styleArg !== undefined) {
    if (!existsSync(resolve(styleArg))) throw new MvRefusal('MV_SUBTITLE_STYLE_MISSING', `--style 指向的文件不存在：${styleArg}`, '给出 mv-subtitle-style-v1 JSON（font_file / style / wraps）。');
    styleFile = StyleFile.parse(readJsonFile(resolve(styleArg)));
  }
  const preset = SUBTITLE_STYLES.find(item => item.id === styleFile.style?.style_id);
  const selectedFont = SUBTITLE_FONTS.find(item => item.id === (styleFile.style?.font_id ?? (preset && 'font_id' in preset ? preset.font_id : undefined)));
  if (styleFile.style?.font_id !== undefined && !selectedFont) throw new MvRefusal('MV_SUBTITLE_FONT_MISSING', '所选字幕字体不在可用字体目录中', '选择已登记的字体 ID。');
  const fontSource = selectedFont ? subtitleFontPath(selectedFont.id, deps.paths.fontsDir)! : styleFile.font_file ? resolve(styleFile.font_file) : join(deps.paths.fontsDir, MV_SUBTITLE_FONT_FILE);
  if (!existsSync(fontSource)) throw new MvRefusal('MV_SUBTITLE_FONT_MISSING', `字幕字体文件不存在：${fontSource}`, '安装 Microsoft YaHei，或用 --style 的 font_file 指向已钉住 SHA 的字体。');
  const fontSha = deps.engine.mediaFileSHA(fontSource), fontName = basename(fontSource);
  if (plan.subtitles && plan.subtitles.font.file_sha256 !== fontSha && !selectedFont) throw new MvRefusal('MV_SUBTITLE_FONT_SHA', `方案钉住的字体 SHA ${plan.subtitles.font.file_sha256.slice(0, 12)}… 与 ${fontName}（${fontSha.slice(0, 12)}…）不符`, '换成方案里钉住的字体文件，或明确选择字幕字体。');

  const srtFile = join(paths.source, 'lyrics.srt');
  if (!existsSync(srtFile)) throw new MvRefusal('MV_SOURCE_FILE_CHANGED', 'run_root/source/lyrics.srt 不存在', '源文件被改动：新开一次 MV 运行。');
  const srtBytes = readFileSync(srtFile);
  if (sha256Hex(srtBytes) !== lock.srt.sha256) throw new MvRefusal('MV_SOURCE_FILE_CHANGED', 'run_root/source/lyrics.srt 与 source-lock 不一致', '源文件被改动：不要继续；新开一次 MV 运行。');
  const srtText = srtBytes.toString('utf8'), timingText = styleFile.timing_srt ? readFileSync(resolve(styleFile.timing_srt), 'utf8') : srtText;
  const timingSha = sha256Hex(timingText);
  if (timingSha !== lock.srt.sha256) validateSubtitleRetiming(srtText, timingText, lock.master.samples);
  const styleOverrides: Json = { ...SUBTITLE_APPEARANCE_DEFAULTS, ...(plan.subtitles ? { style_id: plan.subtitles.style_id, font_family: plan.subtitles.font.family } : {}), ...(styleFile.style ?? {}), ...(selectedFont ? { font_family: selectedFont.family } : {}) };
  // Preserve an explicitly configured legacy margin when no percentage was chosen.
  if (styleFile.style?.margin_v !== undefined && styleFile.style.position_y === undefined) delete styleOverrides.position_y;
  let shifted: ReturnType<MvDeps['engine']['shiftSubtitles']>;
  try {
    shifted = deps.engine.shiftSubtitles({ srt_text: timingText.replace(/^\uFEFF/, ''), srt_sha256: timingSha, aligned_master_sha256: lock.srt.aligned_master_sha256,
      window: { start_frame: plan.window.start_frame, end_frame: plan.window.end_frame }, aspect_ratio: state.aspect_ratio, style: styleOverrides, ...(styleFile.wraps ? { wraps: styleFile.wraps } : {}) });
  } catch (error) {
    const code = (error as { code?: string }).code;
    if ((error as Error).name === 'SubtitleError' && code) throw new MvRefusal(`MV_SUBTITLES_${code.toUpperCase()}`, `字幕生成被拒绝：${errorText(error)}`,
      code === 'cue_overflow' ? '这句太长放不进安全框：用 --style 文件的 wraps 在标点处指定换行，或缩小 style.font_size。' : code === 'window_cuts_cue' ? '窗口边缘切断了一句歌词：换窗口（新开 MV 运行）或调整方案窗口边界。' : '按提示修正 SRT 或窗口。', { subtitle_error: code });
    throw error;
  }
  const map = shifted.map, hold = MV_SUBTITLE_HOLD;
  const record = { schema: 'mv-subtitles-v1', plan_version: state.plan.version, aspect_ratio: state.aspect_ratio, window: { start_frame: plan.window.start_frame, end_frame: plan.window.end_frame }, hold: { max_gap_ms: hold.max_gap_ms, release_after_ms: hold.release_after_ms },
    style_id: map.style_id, font: { family: String(styleOverrides.font_family ?? 'Microsoft YaHei'), file: fontName, sha256: fontSha, dir: relPath(paths, files.fontsDir) },
    ass: { path: relPath(paths, files.ass), sha256: shifted.ass_sha256 }, srt: { path: relPath(paths, files.srt), sha256: shifted.srt_sha256 },
    ...(timingSha !== lock.srt.sha256 ? { timing_srt: { path: 'subtitles/timing-source.srt', sha256: timingSha } } : {}), map };
  const cues = map.cues.map(c => ({ srt_index: c.srt_index, text: c.text, display_text: c.display_text, clip_start_frame: c.clip_start_frame, clip_end_frame: c.clip_end_frame, held_beyond_sung: c.held_end_sample > c.srt_end_sample }));
  const view = { ass: record.ass, srt: record.srt, json: relPath(paths, files.json), cues: map.cues.length, style_id: map.style_id, font: record.font, hold: record.hold, first_cue_frame: map.cues[0]?.clip_start_frame ?? null };
  const unchanged = existsSync(files.json) && existsSync(files.ass) && existsSync(files.srt) && JSON.stringify(readJsonFile(files.json).map) === JSON.stringify(map) && readJsonFile(files.json).font?.sha256 === fontSha && sha256Hex(readFileSync(files.ass)) === shifted.ass_sha256;
  if (dryRun) return { schema: SCHEMA, ok: true, state: 'dry_run', dry_run: true, exit_code: 0, would_write: view, reused: unchanged, cues, next: done({ actor: 'cli', action: 'rerun_without_dry_run', detail: '确认后去掉 --dry-run 写出字幕。' }) };

  const lockHandle = acquireRunLock(paths, deps);
  try {
    if (!unchanged) {
      mkdirSync(files.fontsDir, { recursive: true });
      const staged = join(files.fontsDir, fontName);
      if (!existsSync(staged) || deps.engine.mediaFileSHA(staged) !== fontSha) copyFileSync(fontSource, staged);
      writeFileSync(files.srt, shifted.srt); writeFileSync(files.ass, shifted.ass);
      if (timingSha !== lock.srt.sha256) writeFileSync(join(files.dir, 'timing-source.srt'), timingText);
      writeJsonAtomic(files.json, { ...record, created_at: deps.now() });
      timeline(paths, deps, readState(paths).phase, 'subtitles', { cues: map.cues.length, ass_sha256: shifted.ass_sha256, style_id: map.style_id });
    }
    return { schema: SCHEMA, ok: true, state: readState(paths).phase, exit_code: 0, reused: unchanged, subtitles: view, cues,
      next: done({ actor: 'cli', action: 'mv_assemble', detail: '字幕已生成：每个镜头都结算后运行 acp mv assemble（--pick 缺省取各镜头已选版本）。' }) };
  } finally { lockHandle.release(); }
}
