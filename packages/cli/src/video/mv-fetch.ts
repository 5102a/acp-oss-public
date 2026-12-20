/** `acp mv fetch`: brings one succeeded attempt home and derives deliver / review / gen_review from it.
 * The raw video comes through the Runtime download route (never the CAS), its SHA is checked against the material descriptor, and the output is validated
 * (frames, size, frame rate, duration, full decode) before any version exists. An unusable output is recorded as invalid_output (it still counts for the server cap). */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { type MVShotLedger, type MVShotV2 } from '@acp/contract/video';

import { MvRefusal, done, downloadMaterial, errorText, flagInt, flagString, requireFlag, sha256Hex, writeJsonAtomic, aacBitrate, x264Preset, type Flags, type Json, type MvDeps, type MvResult } from './mv-core.ts';
import { acquireRunLock, ledgerEvent, nextVersionNumber, orderedShotIds, readFrozenPlan, readShotLedger, readSourceLock, readState, readSubmission, refreshRunState, runPaths, timeline, writeShotLedger, type RunPaths } from './mv-ledger.ts';

const SCHEMA = 'mv-fetch-result-v1';
export interface FetchOutcome { shot: string; attempt: number; outcome: 'usable' | 'invalid_output' | 'already_usable' | 'already_invalid'; version: number | null; reasons: string[]; files: Record<string, string> | null; probe: Json | null }

const approx = (a: number, b: number, tolerance: number) => Math.abs(a - b) <= tolerance;

/** Validates the raw H3 output against what the attempt asked for. Returns the reasons it is unusable (empty = usable). */
export async function validateRaw(deps: MvDeps, raw: string, expect: { width: number; height: number; head: number; deliver: number; tail: number; samplingFrames: number }): Promise<{ reasons: string[]; probe: Json }> {
  const reasons: string[] = [];
  let probe: Awaited<ReturnType<MvDeps['engine']['probeMedia']>>;
  try { probe = await deps.engine.probeMedia(raw, { countFrames: true }); } catch (error) { return { reasons: [`无法探测：${errorText(error)}`], probe: {} }; }
  const video = probe.video[0];
  if (probe.video.length !== 1 || !video) reasons.push(`视频轨数量 ${probe.video.length}，应为 1`);
  else {
    if (video.width !== expect.width || video.height !== expect.height) reasons.push(`尺寸 ${video.width}x${video.height}，应为 ${expect.width}x${expect.height}`);
    if (!approx(video.fps, 24, 0.05)) reasons.push(`帧率 ${video.fps}，应为 24`);
    if (video.frames === null) reasons.push('读不到解码帧数');
    else {
      if (video.frames < expect.head + expect.deliver) reasons.push(`帧数 ${video.frames} 少于头部余量加交付帧数 ${expect.head + expect.deliver}`);
      if (video.frames > expect.samplingFrames + 2) reasons.push(`帧数 ${video.frames} 超过生成帧数 ${expect.samplingFrames}`);
      if (!approx(probe.duration_seconds, video.frames / 24, 0.35)) reasons.push(`时长 ${probe.duration_seconds.toFixed(3)}s 与帧数 ${video.frames} 不符`);
    }
  }
  if (!reasons.length) { try { await deps.engine.fullDecode(raw); } catch (error) { reasons.push(errorText(error)); } }
  return { reasons, probe: { duration_seconds: probe.duration_seconds, video: probe.video, audio: probe.audio } };
}

async function encode(deps: MvDeps, args: string[], what: string): Promise<void> {
  const run = await deps.run('ffmpeg', ['-v', 'error', '-nostdin', '-y', ...args], { timeout_ms: 900_000 });
  if (run.code !== 0) throw new MvRefusal('MV_DERIVE_FAILED', `${what} 生成失败：${run.stderr.slice(-300)}`, '检查 ffmpeg 和磁盘空间后重跑 acp mv fetch（幂等）。');
}

/** Fetches one succeeded attempt. Idempotent: an attempt that already has its verdict returns it without touching files. */
export async function fetchAttempt(deps: MvDeps, paths: RunPaths, shotId: string, attempt: number): Promise<FetchOutcome> {
  const state = readState(paths), lock = readSourceLock(paths), plan = readFrozenPlan(paths);
  const shot = plan.shots.find(entry => entry.id === shotId) as MVShotV2 | undefined;
  if (!shot) throw new MvRefusal('MV_UNKNOWN_SHOT', `方案里没有镜头 ${shotId}`, `镜头：${plan.shots.map(s => s.id).join('、')}`);
  let ledger = readShotLedger(paths, shotId);
  const entry = ledger.attempts.find(a => a.attempt === attempt);
  if (!entry) throw new MvRefusal('MV_UNKNOWN_ATTEMPT', `镜头 ${shotId} 没有第 ${attempt} 次`, '核对 --attempt。');
  if (entry.status === 'succeeded' && entry.fetch === 'usable') return { shot: shotId, attempt, outcome: 'already_usable', version: entry.version, reasons: [], files: null, probe: null };
  if (entry.status === 'succeeded' && entry.fetch === 'invalid_output') return { shot: shotId, attempt, outcome: 'already_invalid', version: null, reasons: [entry.failure ?? 'invalid_output'], files: null, probe: null };
  if (entry.status !== 'succeeded') throw new MvRefusal('MV_ATTEMPT_NOT_SUCCEEDED', `镜头 ${shotId} 第 ${attempt} 次的状态是 ${entry.status}，不是 succeeded`, '先 acp mv resume 让任务跑完；结果未知时用 acp mv reconcile。', { status: entry.status });
  if (!entry.job_id) throw new MvRefusal('MV_ATTEMPT_NO_JOB', `镜头 ${shotId} 第 ${attempt} 次没有 job_id`, '运行 acp mv reconcile 核对。');
  const submission = readSubmission(paths, shotId, attempt);
  const job = await deps.api.getGraphJob(entry.job_id);
  if (job.status !== 'succeeded' || !job.outputs?.video) throw new MvRefusal('MV_JOB_NOT_SUCCEEDED', `任务 ${entry.job_id} 的状态是 ${job.status}${job.outputs?.video ? '' : '，没有 video 输出'}`, '任务还没成功：acp mv resume / acp mv reconcile。', { job_status: job.status });
  const materialId: string = job.outputs.video;
  ledgerEvent(paths, deps, { id: `fetch:${submission.idempotency_key}`, kind: 'fetch', status: 'started', shot: shotId, attempt, job_id: entry.job_id, material_id: materialId });
  const descriptor = await deps.api.getMaterialV2(materialId);
  const bytes = await downloadMaterial(deps.api, materialId);
  const sha = sha256Hex(bytes);
  if (descriptor.sha256 && descriptor.sha256 !== sha) throw new MvRefusal('MV_DOWNLOAD_SHA_MISMATCH', `下载的 ${materialId} 与素材描述符 SHA 不一致`, '重试一次；若仍不一致，检查 Runtime 存储。', { material_id: materialId });
  const g = submission.generation, attemptDir = paths.attemptDir(shotId, attempt);
  mkdirSync(attemptDir, { recursive: true });
  const staging = join(attemptDir, 'raw.download.mp4');
  writeFileSync(staging, bytes);
  const { reasons, probe } = await validateRaw(deps, staging, { width: g.width, height: g.height, head: g.head_frames, deliver: g.deliver.end_frame - g.deliver.start_frame, tail: g.tail_frames, samplingFrames: g.sampling_frames });
  const stamp = deps.now();
  if (reasons.length) {
    renameSync(staging, join(attemptDir, 'invalid-raw.mp4'));
    ledger = readShotLedger(paths, shotId);
    writeShotLedger(paths, { ...ledger, attempts: ledger.attempts.map(a => a.attempt === attempt ? { ...a, fetch: 'invalid_output', failure: `invalid_output: ${reasons.join('；')}`, finished_at: a.finished_at ?? stamp } : a) });
    writeJsonAtomic(join(attemptDir, 'invalid-output.json'), { schema: 'mv-invalid-output-v1', shot: shotId, attempt, material_id: materialId, raw_sha256: sha, reasons, probe, checked_at: stamp });
    ledgerEvent(paths, deps, { id: `fetch:${submission.idempotency_key}`, kind: 'fetch', status: 'finished', outcome: 'invalid_output', reasons });
    timeline(paths, deps, readState(paths).phase, 'invalid_output', { shot: shotId, attempt, reasons });
    refreshRunState(paths, deps, readState(paths));
    return { shot: shotId, attempt, outcome: 'invalid_output', version: null, reasons, files: null, probe };
  }

  // ---- usable: a new version directory ------------------------------------------------------------------------------------------------------------------
  const version = nextVersionNumber(paths, ledger), dir = paths.versionDir(shotId, version);
  mkdirSync(dir, { recursive: true });
  const raw = join(dir, 'raw.mp4');
  renameSync(staging, raw);
  const deliver = join(dir, 'deliver.mp4'), review = join(dir, 'review.mp4'), genReview = join(dir, 'gen_review.mp4');
  try {
    const rawProbe = (await deps.engine.probeMedia(raw)).video[0]!, crop = deps.engine.resolveCrop(rawProbe.width, rawProbe.height, state.aspect_ratio!);
    const frames = g.deliver.end_frame - g.deliver.start_frame, head = g.head_frames;
    const cropFilter = `crop=${crop.width}:${crop.height}:${crop.x}:${crop.y}`;
    await encode(deps, ['-i', raw, '-an', '-vf', `select='between(n,${head},${head + frames - 1})',setpts=N/24/TB,${cropFilter},format=yuv420p`, '-r', '24', '-fps_mode', 'cfr', '-c:v', 'libx264', '-preset', x264Preset('slow'), '-crf', '10', '-frames:v', String(frames), deliver], 'deliver.mp4');
    const master = join(paths.source, 'master.wav');
    if (sha256Hex(readFileSync(master)) !== lock.master.sha256) throw new MvRefusal('MV_SOURCE_FILE_CHANGED', 'run_root/source/master.wav 与 source-lock 不一致', '源文件被改动：不要继续；新开一次 MV 运行。');
    const trim = (from: number, to: number) => `atrim=start_sample=${from * 2000}:end_sample=${to * 2000},asetpts=PTS-STARTPTS`;
    await encode(deps, ['-i', deliver, '-i', master, '-map', '0:v:0', '-map', '1:a:0', '-af', trim(shot.deliver.start_frame, shot.deliver.end_frame), '-c:v', 'libx264', '-preset', x264Preset('slow'), '-crf', '12', '-c:a', 'aac', '-b:a', aacBitrate('320k'), '-ar', '48000', '-shortest', review], 'review.mp4');
    await encode(deps, ['-i', raw, '-i', master, '-map', '0:v:0', '-map', '1:a:0', '-af', trim(shot.deliver.start_frame - head, shot.deliver.end_frame + g.tail_frames), '-vf', `${cropFilter},format=yuv420p`, '-c:v', 'libx264', '-preset', x264Preset('slow'), '-crf', '12', '-c:a', 'aac', '-b:a', aacBitrate('320k'), '-ar', '48000', '-shortest', genReview], 'gen_review.mp4');
    const deliverProbe = await deps.engine.probeMedia(deliver, { countFrames: true });
    if (deliverProbe.video[0]?.frames !== frames) throw new MvRefusal('MV_DERIVE_FRAMES', `deliver.mp4 帧数 ${deliverProbe.video[0]?.frames}，应为 ${frames}`, '重跑 acp mv fetch；若仍不符，检查 ffmpeg。');
    const outputSize = { width: crop.width, height: crop.height };
    const files = { raw: 'raw.mp4', deliver: 'deliver.mp4', review: 'review.mp4', gen_review: 'gen_review.mp4' };
    const deliverSha = sha256Hex(readFileSync(deliver));
    writeJsonAtomic(join(dir, 'info.json'), { schema: 'mv-version-info-v1', shot: shotId, version, attempt, job_id: entry.job_id, material_id: materialId, raw_sha256: sha, raw_frames: rawProbe.frames ?? null, sampling_frames: g.sampling_frames, head_frames: head, deliver_frames: frames, tail_frames: g.tail_frames,
      deliver_song_frames: [shot.deliver.start_frame, shot.deliver.end_frame], generation_song_frames: [shot.deliver.start_frame - head, shot.deliver.end_frame + g.tail_frames], crop, deliver_size: outputSize, deliver_sha256: deliverSha,
      review_sha256: sha256Hex(readFileSync(review)), gen_review_sha256: sha256Hex(readFileSync(genReview)), probe, fetched_at: stamp });
    ledger = readShotLedger(paths, shotId);
    const next: MVShotLedger = { ...ledger,
      attempts: ledger.attempts.map(a => a.attempt === attempt ? { ...a, fetch: 'usable', version, failure: null, finished_at: a.finished_at ?? stamp } : a),
      versions: [...ledger.versions, { version, attempt, raw_sha256: sha, deliver_sha256: deliverSha, syncnet: shot.performance === 'act' ? 'not_applicable' : 'pending', review: { status: 'pending', verdict: null, final_fail_checks: null, consensus_score: null, technical_failures: 0, report_sha256: null } }] };
    writeShotLedger(paths, next);
    ledgerEvent(paths, deps, { id: `fetch:${submission.idempotency_key}`, kind: 'fetch', status: 'finished', outcome: 'usable', version, raw_sha256: sha });
    timeline(paths, deps, readState(paths).phase, 'fetched', { shot: shotId, attempt, version });
    refreshRunState(paths, deps, readState(paths));
    return { shot: shotId, attempt, outcome: 'usable', version, reasons: [], files, probe };
  } catch (error) {
    // Derivation failed: the raw stays where it is, the attempt is still `pending`, and the next run redoes it (the version directory is reused because the ledger has no version for it).
    for (const partial of [deliver, review, genReview]) rmSync(partial, { force: true });
    ledgerEvent(paths, deps, { id: `fetch:${submission.idempotency_key}`, kind: 'fetch', status: 'unknown', reason: errorText(error) });
    rmSync(raw, { force: true }); writeFileSync(staging, bytes);
    throw error;
  }
}

export async function runMvFetch(flags: Flags, deps: MvDeps): Promise<MvResult> {
  const runRoot = resolve(requireFlag(flags, 'run-root')), paths = runPaths(runRoot), state = readState(paths);
  const shotFilter = flagString(flags, 'shot'), attemptFilter = flagInt(flags, 'attempt');
  const ids = orderedShotIds(paths).filter(id => !shotFilter || id === shotFilter);
  if (shotFilter && !ids.length) throw new MvRefusal('MV_UNKNOWN_SHOT', `没有镜头 ${shotFilter}`, `镜头：${orderedShotIds(paths).join('、')}`);
  if (attemptFilter !== undefined && !shotFilter) throw new MvRefusal('MV_ATTEMPT_NEEDS_SHOT', '--attempt 需要同时给 --shot', '例如 acp mv fetch --run-root <R> --shot S3 --attempt 1');
  const pending: Array<{ shot: string; attempt: number }> = [];
  // An explicitly named attempt is always looked at (fetchAttempt says why it cannot be fetched); without it, only succeeded attempts that are still waiting.
  for (const id of ids) for (const a of readShotLedger(paths, id).attempts) {
    if (attemptFilter !== undefined ? a.attempt === attemptFilter : a.status === 'succeeded' && a.fetch === 'pending') pending.push({ shot: id, attempt: a.attempt });
  }
  if (attemptFilter !== undefined && !pending.length) throw new MvRefusal('MV_UNKNOWN_ATTEMPT', `镜头 ${shotFilter} 没有第 ${attemptFilter} 次`, '核对 --attempt（mv status 列出每次提交）。');
  if (!pending.length) return { schema: SCHEMA, ok: true, state: state.phase, exit_code: 0, fetched: [], note: '没有等待取回的成功任务', next: done({ actor: 'cli', action: 'mv_status', detail: '没有等待取回的任务：acp mv status 查看进度。' }) };
  const lock = acquireRunLock(paths, deps);
  try {
    const fetched: FetchOutcome[] = [];
    for (const item of pending) fetched.push(await fetchAttempt(deps, paths, item.shot, item.attempt));
    const invalid = fetched.filter(f => f.outcome === 'invalid_output' || f.outcome === 'already_invalid');
    const after = readState(paths);
    return { schema: SCHEMA, ok: invalid.length === 0, state: invalid.length ? 'invalid_output' : after.phase, code: invalid.length ? 'invalid_output' : undefined, exit_code: invalid.length ? 2 : 0, fetched,
      ...(invalid.length ? { message: `有 ${invalid.length} 个产出无效：${invalid.map(i => `${i.shot} a${i.attempt}（${i.reasons.join('；')}）`).join('；')}`, fix: '无效产出仍计入服务端的成功版本上限；下一步由 acp mv prepare 为该镜头准备新的一次（或由 agent 调整输入）。' } : {}),
      next: invalid.length ? { actor: 'cli', action: 'mv_prepare', detail: '无效产出已记录：acp mv prepare 准备同镜头的下一次（若版本上限未满）。' } : done({ actor: 'cli', action: 'mv_syncnet', detail: '产出已取回并派生 deliver/review/gen_review。下一步是口型时序和镜头审查（acp mv syncnet / acp mv review）。' }) };
  } finally { lock.release(); }
}
