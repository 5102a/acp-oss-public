/** `acp mv pipeline` and `acp mv subtitle-style`: the Runtime's own view of one song's MV (both aspects, seven stages each) and the subtitle restyle of a confirmed-storyboard sample.
 *   pipeline --song <song_id> [--aspect 9:16|16:9] [--full]      GET /songs/:song_id/mv, read only: who is waiting on whom at which stage
 *   subtitle-style --list                                          the style ids and the fonts installed on the Runtime host (GET /subtitle-styles/fonts)
 *   subtitle-style --song <song_id> --aspect 9:16|16:9 --file <JSON>   POST /songs/:song_id/mv/:aspect/subtitle-style: re-render the subtitles of the CURRENT sample in a new style
 * The restyle is local (original audio and every shot are kept; no paid call). The Runtime queues it and answers with the pipeline view, so the result is exit 24 (in progress):
 * poll `acp mv pipeline` until subtitle_style_pending is false. It is refused once the final MV is approved or when sample_digest no longer matches the current sample. */
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { ApplySubtitleAppearanceInput, type MvAspectTag } from '@acp/contract/video';
import { SUBTITLE_STYLES } from '@acp/contract/subtitle-styles';
import { MvRefusal, done, flagString, readJsonFile, requireFlag, type Flags, type MvDeps, type MvResult } from './mv-core.ts';

const TAGS: readonly MvAspectTag[] = ['9x16', '16x9'];
/** `9:16` / `9x16` -> the route tag; anything else is refused with the accepted spellings. */
export function aspectTagOf(value: string): MvAspectTag {
  const tag = value.trim().toLowerCase().replace(':', 'x') as MvAspectTag;
  if (!TAGS.includes(tag)) throw new MvRefusal('MV_ASPECT', `--aspect 只能是 9:16 或 16:9，收到 ${value}`, '抖音竖屏用 9:16，B 站横屏用 16:9。');
  return tag;
}

/** The agent-facing digest of one aspect's view (`mv pipeline` and `mv close` print it). */
export function summary(aspect: Record<string, any>) {
  const stages = (aspect.stages as Array<Record<string, any>>).map(stage => ({ key: stage.key, owner: stage.owner, state: stage.state, stalled: stage.stalled, waiting_agent: stage.waiting_agent, detail: stage.detail }));
  const waitingUser = stages.find(stage => stage.state === 'waiting_user');
  return { aspect: aspect.aspect, tag: aspect.tag, started: aspect.started, phase: aspect.phase, current_stage: aspect.current_stage, version_id: aspect.version_id, singer: aspect.singer?.name ?? null,
    resume_command: aspect.resume_command, subtitle_style_id: aspect.subtitle_style_id ?? null, subtitle_style_pending: aspect.subtitle_style_pending ?? false, sample_digest: aspect.sample?.sample_digest ?? null,
    stages, waiting_user: waitingUser?.key ?? null, drafts: (aspect.drafts as unknown[]).length, closure: aspect.closure ?? null };
}

export async function runMvPipeline(flags: Flags, deps: MvDeps): Promise<MvResult> {
  const song = requireFlag(flags, 'song'), only = flagString(flags, 'aspect');
  const view = await deps.api.video.mvPipeline(song);
  const tag = only ? aspectTagOf(only) : null;
  const aspects = (view.aspects as Array<Record<string, any>>).filter(aspect => !tag || aspect.tag === tag);
  const waiting = aspects.map(summary).find(aspect => aspect.waiting_user);
  return { schema: 'mv-pipeline-result-v1', ok: true, state: 'listed', exit_code: 0, song_id: song, aspects: aspects.map(summary), ...(flags.full === true ? { pipeline: { ...view, aspects } } : {}),
    next: waiting ? { actor: 'user', action: 'user_decision', detail: `${waiting.aspect} 在「${waiting.waiting_user}」等用户在页面决定；Agent 不能代点。` } : done({ actor: 'agent', action: 'read_stage', detail: '看各画幅的 current_stage 与 resume_command 续跑。' }) };
}

export async function runMvSubtitleStyle(flags: Flags, deps: MvDeps): Promise<MvResult> {
  if (flags.list === true) { // the choices: every style id with its look, and the fonts this Runtime host has installed
    const fonts = await deps.api.video.subtitleFonts();
    return { schema: 'mv-subtitle-style-result-v1', ok: true, state: 'listed', exit_code: 0, styles: SUBTITLE_STYLES.map(style => ({ id: style.id, name: style.name, genres: style.genres, description: style.description })), fonts: fonts.fonts,
      next: done({ actor: 'agent', action: 'choose_style', detail: '选 style_id（和可选 font_id），再 acp mv pipeline 取当前样片的 sample_digest，写好 JSON 后 acp mv subtitle-style --song <id> --aspect <9:16|16:9> --file <style.json>。' }) };
  }
  const song = requireFlag(flags, 'song'), tag = aspectTagOf(requireFlag(flags, 'aspect')), file = requireFlag(flags, 'file');
  if (!existsSync(resolve(file))) throw new MvRefusal('MV_SUBTITLE_STYLE_FILE', `--file 指向的文件不存在：${file}`, '给出存在的 JSON 文件：{style_id, sample_digest, font_id?, color?, accent?, position_x?, position_y?, font_size?, font_bold?}。');
  let raw: unknown;
  try { raw = readJsonFile(resolve(file)); } catch { throw new MvRefusal('MV_SUBTITLE_STYLE_FILE', `--file 不是 JSON：${file}`, '按契约写 JSON（acp schema get ApplySubtitleAppearanceInput）。'); }
  const parsed = ApplySubtitleAppearanceInput.safeParse(raw);
  if (!parsed.success) throw new MvRefusal('MV_SUBTITLE_STYLE_INVALID', `字幕风格输入不合规：${parsed.error.issues.slice(0, 3).map(issue => `${issue.path.join('.') || '(root)'} ${issue.message}`).join('；')}`, '契约：acp schema get ApplySubtitleAppearanceInput；骨架：acp schema example ApplySubtitleAppearanceInput。');
  const view = await deps.api.video.applyMvSubtitleStyle(song, tag, parsed.data);
  const aspect = (view.aspects as Array<Record<string, any>>).find(item => item.tag === tag);
  return { schema: 'mv-subtitle-style-result-v1', ok: true, state: 'queued', exit_code: 24, song_id: song, aspect: aspect?.aspect ?? tag, style_id: parsed.data.style_id, subtitle_style_pending: aspect?.subtitle_style_pending ?? true,
    next: { actor: 'cli', action: 'poll_pipeline', detail: '字幕在本地重新合成，保留原音和全部镜头；subtitle_style_pending 变 false 即完成。', command: `acp mv pipeline --song ${song} --aspect ${aspect?.aspect ?? tag}` } };
}
