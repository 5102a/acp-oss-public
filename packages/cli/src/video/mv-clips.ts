/** `acp mv clips`: after the user confirmed the finished MV, cut 2-3 short clips (15-60 s, whole lyric lines, chorus / climax first) from it locally, burned-in subtitles
 * included (they are already in the confirmed film), register them on the page and wait for the user to tick the ones to publish. No generation, no cost.
 * The CLI writes only the registration (PUT .../clips); the ticks are the user's (exit 21 until they exist). */
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { MV_CLIP_COUNT, MV_CLIP_SECONDS, MVAssemblyReceipt, MVProposal, MVSubtitleMap, RegisterMvClipsInput } from '@acp/contract/video';

import { MvRefusal, done, errorStatus, errorText, flagString, readJsonFile, requireFlag, sha256Hex, writeJsonAtomic, aacBitrate, x264Preset, type Flags, type Json, type MvDeps, type MvResult } from './mv-core.ts';
import { flowActive, patchFlow, reportProgress, tagOf } from './mv-flow.ts';
import { acquireRunLock, ensureMaterial, readProject, readSourceLock, readState, runPaths, timeline } from './mv-ledger.ts';
import { latestDecision } from './mv-confirmation.ts';
import { proposalFiles } from './mv-propose.ts';

const SCHEMA = 'mv-clips-result-v1', CUT_SCHEMA = 'mv-clip-cut-v2';
const PRE_ROLL_SEC = 0.4, POST_ROLL_SEC = 0.6, TARGET_SEC = 30, HOOK_SECONDS = 3;

export interface ClipCue { text: string; start_sec: number; end_sec: number }
export interface ChosenClip { label: string; start_sec: number; end_sec: number; lines: string[]; score: number }
const normal = (text: string): string => text.replace(/[\s\p{P}\p{S}]+/gu, '').toLowerCase();

function clipOpening(cue: ClipCue, previousEnd: number, shots: MVAssemblyReceipt['timeline']): { start: number; hold: number } {
  if (!shots.length) return { start: Math.max(0, cue.start_sec - PRE_ROLL_SEC, previousEnd), hold: HOOK_SECONDS };
  const frame = Math.round(cue.start_sec * 24), shot = shots.find(shot => shot.output_start_frame <= frame && shot.output_end_frame > frame);
  const shotStart = (shot?.output_start_frame ?? 0) / 24;
  // Start at the whole shot when the lyric arrives within 3 s, without borrowing the previous lyric's tail.
  const start = shot && cue.start_sec - shotStart <= HOOK_SECONDS && shotStart >= previousEnd ? shotStart : Math.max(0, cue.start_sec - PRE_ROLL_SEC, previousEnd, shotStart);
  return { start, hold: shot ? shot.output_end_frame / 24 - start : HOOK_SECONDS };
}

/** Whole-line spans of 15-60 s: stable openings, chorus (repeated lines) first, around 30 s, never overlapping. Pure. */
export function chooseClips(cues: readonly ClipCue[], filmSeconds: number, count: { min: number; max: number } = MV_CLIP_COUNT, shots: MVAssemblyReceipt['timeline'] = []): ChosenClip[] {
  const sorted = [...cues].sort((a, b) => a.start_sec - b.start_sec), seen = new Map<string, number>();
  for (const cue of sorted) seen.set(normal(cue.text), (seen.get(normal(cue.text)) ?? 0) + 1);
  const candidates: ChosenClip[] = [];
  for (let i = 0; i < sorted.length; i++) {
    const opening = clipOpening(sorted[i]!, sorted[i - 1]?.end_sec ?? 0, shots);
    if (opening.hold < HOOK_SECONDS) continue;
    for (let j = i; j < sorted.length; j++) {
      const start = opening.start, end = Math.min(filmSeconds, sorted[j]!.end_sec + POST_ROLL_SEC), length = end - start;
      if (length > MV_CLIP_SECONDS.max) break;
      if (length < MV_CLIP_SECONDS.min) continue;
      const lines = sorted.slice(i, j + 1), repeated = lines.filter(line => (seen.get(normal(line.text)) ?? 0) > 1).length / lines.length;
      candidates.push({ label: '', start_sec: Number(start.toFixed(3)), end_sec: Number(end.toFixed(3)), lines: lines.map(line => line.text), score: repeated * 10 - Math.abs(length - TARGET_SEC) / 10 });
    }
  }
  candidates.sort((a, b) => b.score - a.score || a.start_sec - b.start_sec);
  const chosen: ChosenClip[] = [];
  for (const candidate of candidates) {
    if (chosen.length >= count.max) break;
    if (chosen.every(other => candidate.end_sec <= other.start_sec || candidate.start_sec >= other.end_sec)) chosen.push(candidate);
  }
  return chosen.sort((a, b) => a.start_sec - b.start_sec).map((clip, index) => ({ ...clip, label: `片段 ${index + 1}` }));
}

/** `--ranges 12.5-40,60-95` (seconds in the film) snapped outwards to whole lines; the agent's own picks (a chorus the heuristic missed). */
export function rangesToClips(text: string, cues: readonly ClipCue[], filmSeconds: number, shots: MVAssemblyReceipt['timeline'] = []): ChosenClip[] {
  const out: ChosenClip[] = [];
  for (const part of text.split(',').map(s => s.trim()).filter(Boolean)) {
    const match = /^(\d+(?:\.\d+)?)-(\d+(?:\.\d+)?)$/.exec(part);
    if (!match) throw new MvRefusal('MV_CLIPS_RANGE', `--ranges 的项形如 12.5-40，收到 ${part}`, '例如 --ranges 12-42,60-95（秒，成片时间轴）。');
    const from = Number(match[1]), to = Number(match[2]), inside = cues.filter(cue => cue.end_sec > from && cue.start_sec < to);
    if (!inside.length) throw new MvRefusal('MV_CLIPS_RANGE', `${part} 里没有完整的歌词行`, '选有歌词的区间。');
    const first = inside[0]!, previous = cues[cues.indexOf(first) - 1];
    const opening = clipOpening(first, previous?.end_sec ?? 0, shots);
    if (opening.hold < HOOK_SECONDS) throw new MvRefusal('MV_CLIPS_UNSTABLE_OPENING', `${part} 的首镜不足 3 秒，容易带入上一段尾巴或产生闪切`, '调整区间到完整、稳定的开场镜头，保留完整歌词再逐步推进。');
    const start = opening.start, end = Math.min(filmSeconds, inside.at(-1)!.end_sec + POST_ROLL_SEC);
    out.push({ label: `片段 ${out.length + 1}`, start_sec: Number(start.toFixed(3)), end_sec: Number(end.toFixed(3)), lines: inside.map(cue => cue.text), score: 0 });
  }
  return out;
}

export async function runMvClips(flags: Flags, deps: MvDeps): Promise<MvResult> {
  const runRoot = resolve(requireFlag(flags, 'run-root')), paths = runPaths(runRoot), dryRun = flags['dry-run'] === true;
  const state = readState(paths), lock = readSourceLock(paths), project = readProject(paths);
  if (!flowActive(paths)) throw new MvRefusal('MV_NOT_FULL_FLOW', '这次运行不是完整 MV 流程（没有 flow.json）', '用 acp mv plan 冻结方案后再走完整流程。');
  const files = proposalFiles(runRoot);
  if (!existsSync(files.proposal)) throw new MvRefusal('MV_NO_PROPOSAL', '这次运行还没有提议过 MV', '先 acp mv propose（完整流程由 acp mv auto 推进）。');
  const proposal = MVProposal.parse(readJsonFile(files.proposal)), decision = latestDecision(await deps.api.video.listMVConfirmations(state.song_id), proposal.mv.sha256);
  if (!decision) return { schema: SCHEMA, ok: true, state: 'awaiting_human_confirmation', exit_code: 21, next: { actor: 'user', action: 'confirm_mv_on_page', detail: '你还没有在页面上确认这版 MV：确认后才会剪短视频。' } };
  if (decision.decision === 'reject') throw new MvRefusal('MV_USER_REJECTED', `用户不认可这版 MV：${decision.note ?? '（无备注）'}`, '先 acp mv apply-reject。', { note: decision.note }, 'user_rejected', { actor: 'cli', action: 'mv_apply_reject', detail: 'acp mv apply-reject --run-root <R>' });

  const film = join(runRoot, proposal.mv.path);
  if (!existsSync(film) || sha256Hex(readFileSync(film)) !== proposal.mv.sha256) throw new MvRefusal('MV_ASSEMBLY_CHANGED', '本地成片缺失或与你确认的 SHA 不同', '恢复原成片；不要手工改。');
  const map = MVSubtitleMap.parse(readJsonFile(join(runRoot, 'assembly', `a${proposal.assembly}`, 'subtitles', 'subs.json')).map);
  const cues: ClipCue[] = map.cues.map(cue => ({ text: cue.display_text, start_sec: cue.clip_start_frame / 24, end_sec: cue.clip_end_frame / 24 }));
  const filmSeconds = (await deps.engine.probeMedia(film)).duration_seconds;
  const receipt = MVAssemblyReceipt.parse(readJsonFile(join(runRoot, 'assembly', `a${proposal.assembly}`, 'render', 'receipt.json')));
  if (receipt.outputs.mv.sha256 !== proposal.mv.sha256) throw new MvRefusal('MV_ASSEMBLY_CHANGED', '镜头时间线与已确认成片不一致', '恢复已确认成片的合成回执。');
  const ranges = flagString(flags, 'ranges'), chosen = ranges ? rangesToClips(ranges, cues, filmSeconds, receipt.timeline) : chooseClips(cues, filmSeconds, MV_CLIP_COUNT, receipt.timeline);
  const problems = chosen.filter(clip => clip.end_sec - clip.start_sec < MV_CLIP_SECONDS.min || clip.end_sec - clip.start_sec > MV_CLIP_SECONDS.max).map(clip => `${clip.label} ${(clip.end_sec - clip.start_sec).toFixed(1)} 秒`);
  if (problems.length || chosen.length < MV_CLIP_COUNT.min || chosen.length > MV_CLIP_COUNT.max)
    throw new MvRefusal('MV_CLIPS_NOT_POSSIBLE', problems.length ? `片段时长要在 ${MV_CLIP_SECONDS.min}–${MV_CLIP_SECONDS.max} 秒：${problems.join('、')}` : `剪得出 ${chosen.length} 段（要 ${MV_CLIP_COUNT.min}–${MV_CLIP_COUNT.max} 段互不重叠、整句、15–60 秒的片段）`,
      '成片太短或歌词行太稀时用 --ranges 自己指定区间；每段 15–60 秒、整句。', { film_seconds: filmSeconds, found: chosen.length });
  const planned = chosen.map((clip, index) => ({ clip_id: `c${index + 1}`, label: clip.label, start_sec: clip.start_sec, end_sec: clip.end_sec, duration_sec: Number((clip.end_sec - clip.start_sec).toFixed(3)), lines: clip.lines.slice(0, 40) }));
  if (dryRun) return { schema: SCHEMA, ok: true, state: 'dry_run', dry_run: true, exit_code: 0, would_cut: planned, writes: 'none', next: done({ actor: 'cli', action: 'rerun_without_dry_run', detail: '确认后去掉 --dry-run：本地剪片并登记到页面（不花生成费用）。' }) };

  const lockHandle = acquireRunLock(paths, deps);
  try {
    const dir = join(runRoot, 'clips', proposal.mv.sha256.slice(0, 12));
    mkdirSync(dir, { recursive: true });
    const clips: Json[] = [];
    for (const item of planned) {
      // <id>.cut.json records the cut the file was made for: a run with other --ranges never reuses (and re-registers) a clip that was cut for other lines.
      const out = join(dir, `${item.clip_id}.mp4`), cutFile = join(dir, `${item.clip_id}.cut.json`);
      const sameCut = existsSync(out) && existsSync(cutFile) && (() => { const cut = readJsonFile(cutFile); return cut.schema === CUT_SCHEMA && cut.start_sec === item.start_sec && cut.end_sec === item.end_sec; })();
      if (!sameCut) {
        // Input seeking resets audio timestamps before fades; output seeking can fade the requested excerpt to silence.
        const run = await deps.run('ffmpeg', ['-v', 'error', '-nostdin', '-y', '-ss', String(item.start_sec), '-i', film, '-t', String(item.duration_sec), '-af', `afade=t=in:d=0.15,afade=t=out:st=${Math.max(0, item.duration_sec - 0.3).toFixed(3)}:d=0.3`,
          '-c:v', 'libx264', '-preset', x264Preset('slow'), '-crf', '14', '-pix_fmt', 'yuv420p', '-r', '24', '-c:a', 'aac', '-b:a', aacBitrate('320k'), '-ar', '48000', '-movflags', '+faststart', '-map_metadata', '-1', out], { timeout_ms: 900_000 });
        if (run.code !== 0) throw new MvRefusal('MV_CLIPS_CUT_FAILED', `剪 ${item.label} 失败：${run.stderr.slice(-300)}`, '检查 ffmpeg 和磁盘空间后重跑 acp mv clips（幂等）。', { clip: item.clip_id });
        writeJsonAtomic(cutFile, { schema: CUT_SCHEMA, start_sec: item.start_sec, end_sec: item.end_sec });
      }
      try { await deps.engine.fullDecode(out); } catch (error) { throw new MvRefusal('MV_CLIPS_DECODE', `${item.label} 解码失败：${errorText(error)}`, '删除 clips/ 下该文件后重跑。', { clip: item.clip_id }); }
      const probe = await deps.engine.probeMedia(out);
      if (probe.duration_seconds < MV_CLIP_SECONDS.min - 0.2 || probe.duration_seconds > MV_CLIP_SECONDS.max + 0.2) throw new MvRefusal('MV_CLIPS_DURATION', `${item.label} 实际时长 ${probe.duration_seconds.toFixed(2)} 秒，不在 ${MV_CLIP_SECONDS.min}–${MV_CLIP_SECONDS.max} 秒内`, '删除 clips/ 下该文件，调整 --ranges 后重跑。', { clip: item.clip_id });
      const upload = await ensureMaterial(deps, paths, (await deps.songs.get(state.song_id)).project_id, `clip_${proposal.mv.sha256.slice(0, 8)}_${item.clip_id}`, out,
        { type_id: 'video', mime_type: 'video/mp4', name: `${lock.slug ?? state.song_id}-clip-${item.clip_id}-${state.aspect_ratio === '9:16' ? '9x16' : '16x9'}.mp4`, source: 'mv-clips' });
      clips.push({ clip_id: item.clip_id, label: item.label, material_id: upload.material_id, sha256: upload.sha256, start_sec: item.start_sec, end_sec: item.end_sec, duration_sec: item.duration_sec, lines: item.lines, subtitles_burned: true, cover_material_id: null });
    }
    writeJsonAtomic(join(dir, 'clips.json'), { schema: 'mv-clips-v1', mv_sha256: proposal.mv.sha256, clips, created_at: deps.now() });
    const input = RegisterMvClipsInput.parse({ mv_sha256: proposal.mv.sha256, mv_project_id: project.project_id, clips });
    let view: Awaited<ReturnType<typeof deps.api.video.registerMvClips>>;
    try { view = await deps.api.video.registerMvClips(state.song_id, tagOf(state), input); }
    catch (error) { if (errorStatus(error) === 409 || errorStatus(error) === 422) throw new MvRefusal('MV_CLIPS_REFUSED', `Runtime 不接受这批短视频：${errorText(error)}`, '核对 MV 是否已被你确认、片段时长与整句。'); throw error; }
    patchFlow(paths, { clips: { clip_set_id: view.clip_set_id, mv_sha256: proposal.mv.sha256 } });
    timeline(paths, deps, readState(paths).phase, 'clips_registered', { clip_set_id: view.clip_set_id, clips: clips.map(clip => clip.clip_id) });
    await reportProgress(deps, paths, readState(paths), project, 'clips_registered', `短视频 ${clips.length} 段已交给页面勾选`);
    const selection = view.selection;
    if (!selection) return { schema: SCHEMA, ok: true, state: 'awaiting_clip_selection', exit_code: 21, clip_set_id: view.clip_set_id, clips: planned, next: { actor: 'user', action: 'select_clips_on_page', detail: '请在歌曲流水线页面预览短视频，勾选要发布的（可以一个都不选）。勾选后重跑 acp mv auto 把 MV 和勾选的短视频存到平台草稿。' } };
    return { schema: SCHEMA, ok: true, state: 'clips_selected', exit_code: 0, clip_set_id: view.clip_set_id, clips: planned, selected: selection.selected, next: done({ actor: 'cli', action: 'mv_drafts', detail: '你已勾选：acp mv drafts 把 MV 和勾选的短视频存到平台草稿（只存草稿，不发布）。' }) };
  } finally { lockHandle.release(); }
}
