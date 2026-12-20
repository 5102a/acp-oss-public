/** Select a deterministic song window and prepare its original-audio preview; model review is explicit. */
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { MV_CAPS, MVWindowSelection, type MVRunState, type MVSourceLock } from '@acp/contract/video';

import { MvRefusal, done, flagInt, flagString, readJsonFile, requireFlag, sha256Hex, writeJsonAtomic, type Flags, type Json, type MvDeps, type MvResult } from './mv-core.ts';
import { acquireRunLock, readSourceLock, readState, runPaths, setPhase, type RunPaths } from './mv-ledger.ts';

/** The window review judges the audio only: these two final checks decide. */
export const WINDOW_REVIEW_CHECKS = ['audio_quality', 'audio_content'] as const;
const SCHEMA = 'mv-window-result-v1';
const candidateDir = (paths: RunPaths, k: number) => join(paths.window, `w${k}`);

interface CandidateRecord { index: number; start_frame: number; end_frame: number; start_sample: number; end_sample: number; duration_seconds: number; first_cue: number; last_cue: number; cue_count: number; score: number; score_parts: Json }
interface CandidatesFile { schema: 'mv-window-candidates-v1'; params: { duration: number; candidates: number }; source_lock_sha256: string; considered: number; song_mean_short_term_lufs: number | null; candidates: CandidateRecord[] }
interface ReviewRuns { schema: 'mv-window-review-v1'; index: number; runs: Array<{ n: number; ledger_id: string; started_at: string; outcome: 'completed' | 'technical_failure' | 'unknown' | 'busy'; node_run_id: string | null; reason: string | null }>; technical_failures: number; receipt: Json | null }

export function windowCriteria(title: string, seconds: number): { goal: string; criteria: string } {
  return {
    goal: `独立检查歌曲《${title}》的一个候选片段的音频。`,
    criteria: `这是歌曲《${title}》里一段约 ${Math.round(seconds)} 秒的片段，将作为 MV 的音乐区间。画面只是静态占位容器，不评价画面，画面相关的检查项一律不作为问题。请完整实听全部音频，只评价两件事：`
      + '一、音质：没有爆音、削波、突兀的断点、底噪或失真；二、内容：片段的起点和终点不切断歌词或乐句，起止处没有半个字或被截掉的尾音，歌词内容完整可辨。只依据实听，不要根据歌名或其它信息推断。',
  };
}

function readRuns(paths: RunPaths, k: number): ReviewRuns {
  const file = join(candidateDir(paths, k), 'review.json');
  return existsSync(file) ? readJsonFile(file) : { schema: 'mv-window-review-v1', index: k, runs: [], technical_failures: 0, receipt: null };
}

async function loadCandidates(paths: RunPaths, deps: MvDeps, lock: MVSourceLock, state: MVRunState, flags: Flags, write: boolean): Promise<CandidatesFile> {
  const duration = flagInt(flags, 'duration') ?? 30, count = flagInt(flags, 'candidates') ?? MV_CAPS.window_candidates;
  if (!Number.isInteger(duration) || duration < 20 || duration > 35) throw new MvRefusal('MV_WINDOW_DURATION', `--duration 必须是 20 到 35 秒，收到 ${String(flags.duration)}`, '片段窗口只能是 20–35 秒。');
  if (!Number.isInteger(count) || count < 1 || count > MV_CAPS.window_candidates) throw new MvRefusal('MV_WINDOW_CANDIDATES', `--candidates 必须是 1 到 ${MV_CAPS.window_candidates}，收到 ${String(flags.candidates)}`, `候选窗口最多 ${MV_CAPS.window_candidates} 个。`);
  const sourceSha = sha256Hex(readFileSync(paths.sourceLock));
  const file = join(paths.window, 'candidates.json');
  if (existsSync(file)) {
    const cached: CandidatesFile = readJsonFile(file);
    const reviewed = cached.candidates.some(c => existsSync(candidateDir(paths, c.index)));
    if (cached.source_lock_sha256 === sourceSha && cached.params.duration === duration && cached.params.candidates === count) return cached;
    if (reviewed) throw new MvRefusal('MV_WINDOW_PARAMS_CHANGED', '候选窗口已有切片，不能换 --duration / --candidates', '沿用原参数继续；要换参数就新开一次 MV 运行。', { cached: cached.params, requested: { duration, candidates: count } });
  }
  const srt = readFileSync(join(paths.source, 'lyrics.srt'), 'utf8');
  const analysis = await deps.engine.analyzeSongForWindows({ master_path: join(paths.source, 'master.wav'), vocal_path: join(paths.source, 'vocal.wav'), srt_text: srt.charCodeAt(0) === 0xFEFF ? srt.slice(1) : srt, duration_samples: lock.master.samples });
  const found = deps.engine.enumerateWindows(analysis, { min_seconds: 20, max_seconds: 35, target_seconds: duration, max_candidates: count });
  if (!found.candidates.length) throw new MvRefusal('MV_NO_WINDOW_CANDIDATES', '这首歌找不到完整句、20–35 秒的候选窗口', '检查 SRT 是否覆盖歌词；或用 --scope full 做整曲 MV。', { considered: found.considered });
  const value: CandidatesFile = { schema: 'mv-window-candidates-v1', params: { duration, candidates: count }, source_lock_sha256: sourceSha, considered: found.considered, song_mean_short_term_lufs: found.song_mean_short_term_lufs,
    candidates: found.candidates.map((c: Json, i: number) => ({ index: i + 1, start_frame: c.start_frame, end_frame: c.end_frame, start_sample: c.start_sample, end_sample: c.end_sample, duration_seconds: c.duration_seconds, first_cue: c.first_cue, last_cue: c.last_cue, cue_count: c.cue_count, score: c.score, score_parts: c.score_parts })) };
  if (write) { mkdirSync(paths.window, { recursive: true }); writeJsonAtomic(file, value); }
  void state;
  return value;
}

/** Cuts the candidate (PCM-exact) and builds its static container. Idempotent: an existing container is reused. */
async function prepareCandidate(paths: RunPaths, deps: MvDeps, lock: MVSourceLock, aspect: '16:9' | '9:16', c: CandidateRecord): Promise<{ container: string; slice: { path: string; sha256: string; pcm_sha256: string }; container_sha256: string; seconds: number }> {
  const dir = candidateDir(paths, c.index), container = join(dir, 'container.mp4'), infoFile = join(dir, 'prepared.json');
  if (existsSync(container) && existsSync(infoFile)) { const info = readJsonFile(infoFile); if (info.container_sha256 === deps.engine.mediaFileSHA(container)) return { container, slice: info.slice, container_sha256: info.container_sha256, seconds: info.seconds }; }
  mkdirSync(dir, { recursive: true });
  const bundleRel = `window/w${c.index}/bundle`, bundleDir = join(paths.root, bundleRel);
  let manifestRel: string;
  if (existsSync(join(bundleDir, 'audio-bundle.json'))) manifestRel = `${bundleRel}/audio-bundle.json`;
  else {
    const segments: Array<{ id: string; start_sample: number; end_sample: number | null }> = [];
    if (c.start_sample > 0) segments.push({ id: 'pre', start_sample: 0, end_sample: c.start_sample });
    segments.push({ id: 'win', start_sample: c.start_sample, end_sample: c.end_sample });
    if (c.end_sample < lock.master.samples) segments.push({ id: 'post', start_sample: c.end_sample, end_sample: null });
    const prepared = await deps.engine.prepareAudioBundle(paths.root, { schema_version: 1, source: { path: 'source/master.wav', sha256: lock.master.sha256 }, segments }, bundleRel);
    manifestRel = prepared.manifest;
  }
  const manifest = readJsonFile(join(paths.root, manifestRel)), segment = (manifest.segments as Json[]).find(s => s.id === 'win');
  if (!segment) throw new MvRefusal('MV_WINDOW_SLICE_MISSING', `候选 ${c.index} 的音频切片不存在`, '重试；若仍失败检查 production-media prepare-audio。');
  if (segment.end_sample - segment.start_sample !== c.end_sample - c.start_sample) throw new MvRefusal('MV_WINDOW_SLICE_LENGTH', `候选 ${c.index} 的切片长度与窗口不符`, '重试。');
  const slicePath = join(paths.root, segment.path), seconds = (c.end_sample - c.start_sample) / 48000;
  const w = aspect === '9:16' ? 756 : 1344, h = aspect === '9:16' ? 1344 : 756;
  const ffmpeg = await deps.run('ffmpeg', ['-v', 'error', '-nostdin', '-y', '-f', 'lavfi', '-i', `color=c=black:s=${w}x${h}:r=24`, '-i', slicePath, '-map', '0:v:0', '-map', '1:a:0', '-c:v', 'libx264', '-tune', 'stillimage', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '256k', '-ar', '48000', '-t', seconds.toFixed(6), '-shortest', '-movflags', '+faststart', container], { timeout_ms: 300_000 });
  if (ffmpeg.code !== 0) throw new MvRefusal('MV_CONTAINER_FAILED', `静态容器生成失败：${ffmpeg.stderr.slice(-300)}`, '检查 ffmpeg。');
  const probe = await deps.engine.probeMedia(container);
  if (Math.abs(probe.duration_seconds - seconds) > 0.2 || probe.audio.length !== 1 || probe.video.length !== 1) throw new MvRefusal('MV_CONTAINER_INVALID', `静态容器与窗口不符：时长 ${probe.duration_seconds}s（应为 ${seconds.toFixed(3)}s）`, '重试；若仍不符检查 ffmpeg。');
  const info = { slice: { path: segment.path as string, sha256: segment.sha256 as string, pcm_sha256: segment.pcm_sha256 as string }, container_sha256: deps.engine.mediaFileSHA(container), seconds };
  writeJsonAtomic(infoFile, info);
  return { container, ...info };
}

const summarize = (c: CandidateRecord, runs: ReviewRuns | null) => ({ index: c.index, start_frame: c.start_frame, end_frame: c.end_frame, duration_seconds: Number(c.duration_seconds.toFixed(3)), first_cue: c.first_cue, last_cue: c.last_cue, score: Number(c.score.toFixed(3)),
  review: runs?.receipt ? { status: runs.receipt.status, verdict: runs.receipt.verdict, final_fail_checks: runs.receipt.final_fail_checks, consensus_score: runs.receipt.consensus_score, technical_failures: runs.receipt.technical_failures } : runs?.runs.length ? { status: runs.runs.some(run => run.outcome === 'unknown') ? 'unknown' : 'in_progress', technical_failures: runs.technical_failures } : null });

export async function runMvWindow(flags: Flags, deps: MvDeps): Promise<MvResult> {
  const runRoot = resolve(requireFlag(flags, 'run-root')), paths = runPaths(runRoot), dryRun = flags['dry-run'] === true;
  const state = readState(paths), lock = readSourceLock(paths);
  if (state.aspect_ratio === null) throw new MvRefusal('MV_ASPECT_MISSING', '运行里没有画幅', '先问用户画幅，再运行 acp mv source-lock --aspect ...。', {}, 'aspect_missing', { actor: 'agent', action: 'ask_user_aspect', detail: '去问用户画幅（16:9 或 9:16）。' });
  const aspect = state.aspect_ratio;
  const scope = (flagString(flags, 'scope') ?? state.scope) as 'excerpt' | 'full';
  if (scope !== state.scope) throw new MvRefusal('MV_SCOPE_CHANGED', `这次运行的范围是 ${state.scope}，不能改成 ${scope}`, '范围在 source-lock 时定下；要换范围就新开一次 MV 运行。');

  // ---- already selected -------------------------------------------------------------------------------------------------------------------
  if (existsSync(paths.windowSelection)) {
    const selection = MVWindowSelection.parse(readJsonFile(paths.windowSelection));
    return { schema: SCHEMA, ok: true, state: state.phase, exit_code: 0, reused: true, scope, selection, next: done({ actor: 'agent', action: 'mv_plan', detail: '窗口已选定：把窗口和身份参考交给导演 Skill 出 v2 方案，再运行 acp mv plan --plan-file <方案>。' }) };
  }
  if (!['source_locked', 'window_selected', 'reconcile_required', 'aspect_missing', 'plan_needed'].includes(state.phase) && state.phase !== 'init')
    throw new MvRefusal('MV_PHASE', `当前阶段 ${state.phase} 不能选窗口`, '窗口在冻结方案之前选定。');

  // ---- full song ---------------------------------------------------------------------------------------------------------------------------
  if (scope === 'full') {
    const window = deps.engine.fullSongWindow(lock.master.samples);
    const selection = MVWindowSelection.parse({ schema: 'mv-window-selection-v1', scope: 'full', candidates: [], selected: { start_frame: window.start_frame, end_frame: window.end_frame, basis: 'full_song', candidate_index: null }, selected_at: deps.now() });
    if (dryRun) return { schema: SCHEMA, ok: true, state: 'dry_run', dry_run: true, scope, selection, would_review: [], exit_code: 0, next: done({ actor: 'cli', action: 'rerun_without_dry_run', detail: '整曲窗口保持完整原音。' }) };
    const runLock = acquireRunLock(paths, deps);
    try {
      mkdirSync(paths.window, { recursive: true });
      writeJsonAtomic(paths.windowSelection, selection);
      const sel = setPhase(paths, deps, state, 'window_selected', { window_selection_sha256: sha256Hex(readFileSync(paths.windowSelection)), blocked_reason: null }, 'window_selected');
      void sel;
    } finally { runLock.release(); }
    return { schema: SCHEMA, ok: true, state: 'window_selected', exit_code: 0, scope, selection, next: done({ actor: 'agent', action: 'mv_plan', detail: '整曲窗口已选定：交给导演 Skill 出 v2 方案，再运行 acp mv plan。' }) };
  }

  // ---- excerpt ------------------------------------------------------------------------------------------------------------------------------
  const candidates = await loadCandidates(paths, deps, lock, state, flags, !dryRun);
  const only = flagInt(flags, 'select');
  if (only !== undefined && !candidates.candidates.some(c => c.index === only)) throw new MvRefusal('MV_WINDOW_SELECT', `--select ${only} 不是候选编号（1..${candidates.candidates.length}）`, '先 --dry-run 看候选列表。');
  const selected = only === undefined ? candidates.candidates[0]! : candidates.candidates.find(c => c.index === only)!;
  const history = candidates.candidates.map(c => ({ c, runs: readRuns(paths, c.index) }));
  if (dryRun) return { schema: SCHEMA, ok: true, state: 'dry_run', dry_run: true, scope, aspect_ratio: aspect,
    candidates: history.map(({ c, runs }) => summarize(c, runs)), considered: candidates.considered, would_review: [], would_prepare: selected.index,
    rule: '按确定性候选排序取第一项；--select 可指定候选，未进行模型审核。', exit_code: 0,
    next: done({ actor: 'cli', action: 'rerun_without_dry_run', detail: '确认窗口后去掉 --dry-run，准备原音切片。' }) };

  const runLock = acquireRunLock(paths, deps);
  try {
    await prepareCandidate(paths, deps, lock, aspect, selected);
    const selection = MVWindowSelection.parse({ schema: 'mv-window-selection-v1', scope: 'excerpt',
      candidates: history.map(({ c, runs }) => ({ index: c.index, start_frame: c.start_frame, end_frame: c.end_frame,
        first_cue: c.first_cue, last_cue: c.last_cue, score: c.score,
        review: runs.receipt ? { verdict: runs.receipt.verdict ?? null, final_fail_checks: runs.receipt.final_fail_checks ?? null,
          consensus_score: runs.receipt.consensus_score ?? null, report_sha256: runs.receipt.report_sha256 ?? null } : null })),
      selected: { start_frame: selected.start_frame, end_frame: selected.end_frame, basis: 'not_reviewed', candidate_index: selected.index }, selected_at: deps.now() });
    writeJsonAtomic(paths.windowSelection, selection);
    const current = setPhase(paths, deps, readState(paths), 'window_selected', { window_selection_sha256: sha256Hex(readFileSync(paths.windowSelection)), blocked_reason: null }, 'window_selected');
    return { schema: SCHEMA, ok: true, state: current.phase, exit_code: 0, scope, aspect_ratio: aspect,
      candidates: history.map(({ c, runs }) => summarize(c, runs)), selection, best_of: null,
      next: done({ actor: 'agent', action: 'mv_plan', detail: '窗口已选定，未进行模型审核：交给导演 Skill 出 v2 方案，再运行 acp mv plan --plan-file <方案>。' }) };
  } finally { runLock.release(); }
}
