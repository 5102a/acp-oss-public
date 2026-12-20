/** `acp mv qc --assembly k`: independent technical checks of a finished film, written as an MVQCReport.
 * full decode, exactly one video and one audio track, delivery size / frame rate / frame count / duration, true peak and loudness, the audio PCM against the master slice,
 * the cut check recorded by `mv assemble` (old masked failures are rechecked on the clean render), the burned-in subtitles against the MVSubtitleMap, SyncNet per lip segment (a fail is a finding
 * and a ranking input, not a technical failure), the best_of marker and the spend. The whole-film dual review is `mv review --assembly k`. */
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { MV_OUTPUT_SIZE, MVAssemblyRequest, MVQCReport, MVSubtitleMap } from '@acp/contract/video';

import { MvRefusal, done, errorText, flagInt, readJsonFile, requireFlag, sha256Hex, writeJsonAtomic, type Flags, type MvDeps, type MvResult } from './mv-core.ts';
import { fetchRunCaps } from './mv-flow.ts';
import { acquireRunLock, orderedShotIds, readFrozenPlan, readProject, readShotLedger, readState, runPaths, setPhase, timeline } from './mv-ledger.ts';
import { asmDir, assemblyQcFile, assemblyRecordFile, listAssemblies, readAssemblyRecord, relPath } from './mv-settle.ts';
import { scoreAssembly } from './mv-syncnet.ts';

const SCHEMA = 'mv-qc-result-v1';
/** Provisional: the master is limited by the song pipeline and the film adds no gain, so anything above 0 dBTP is real clipping. Above -1 dBTP is reported as a hint only. */
export const TRUE_PEAK_LIMIT_DBTP = 0;
export const TRUE_PEAK_HINT_DBTP = -1;

async function frameSha(deps: MvDeps, video: string, frame: number, out: string): Promise<string> {
  const run = await deps.run('ffmpeg', ['-v', 'error', '-nostdin', '-y', '-i', video, '-vf', `select='eq(n,${frame})'`, '-frames:v', '1', '-fps_mode', 'passthrough', out], { timeout_ms: 120_000 });
  if (run.code !== 0 || !existsSync(out)) throw new Error(`抽帧失败（第 ${frame} 帧）：${run.stderr.slice(-200)}`);
  return sha256Hex(readFileSync(out));
}

export async function runMvQc(flags: Flags, deps: MvDeps): Promise<MvResult> {
  const runRoot = resolve(requireFlag(flags, 'run-root')), paths = runPaths(runRoot), given = flagInt(flags, 'assembly');
  if (given !== undefined && (!Number.isInteger(given) || given < 1)) throw new MvRefusal('MV_QC_TARGET', '--assembly 必须是正整数（整片版本号）', '例如 acp mv qc --run-root <R> --assembly 1');
  const k = given ?? listAssemblies(paths).at(-1)?.assembly;
  if (k === undefined) throw new MvRefusal('MV_NO_ASSEMBLY', '这次运行还没有组装过整片', '先 acp mv assemble。');
  const state = readState(paths), plan = readFrozenPlan(paths), project = readProject(paths), record = readAssemblyRecord(paths, k);
  if (!record || state.aspect_ratio === null) throw new MvRefusal('MV_NO_ASSEMBLY', `没有第 ${k} 版成片`, '先 acp mv assemble。');
  const aspect = state.aspect_ratio, size = MV_OUTPUT_SIZE[aspect], mv = join(paths.root, record.outputs.mv.path), clean = record.outputs.clean ? join(paths.root, record.outputs.clean.path) : null;
  if (!existsSync(mv) || sha256Hex(readFileSync(mv)) !== record.outputs.mv.sha256) throw new MvRefusal('MV_ASSEMBLY_CHANGED', `第 ${k} 版成片缺失或与记录的 SHA 不符`, '不要手工改成片；重新 acp mv assemble。', { assembly: k });
  if (clean && (!existsSync(clean) || sha256Hex(readFileSync(clean)) !== record.outputs.clean!.sha256)) throw new MvRefusal('MV_ASSEMBLY_CHANGED', `第 ${k} 版纯享视频缺失或与记录的 SHA 不符`, '恢复原纯享视频后再核验。', { assembly: k });
  const lockHandle = acquireRunLock(paths, deps);
  try {
    const findings: string[] = [];
    const dir = asmDir(paths, k), request = readJsonFile(join(paths.root, record.request.path)), receipt = readJsonFile(join(paths.root, record.receipt.path));
    // ---- the file itself ----------------------------------------------------------------------------------------------------------------------------
    let fullDecode = true;
    for (const file of [mv, ...(clean ? [clean] : [])]) { try { await deps.engine.fullDecode(file); } catch (error) { fullDecode = false; findings.push(`完整解码失败（${file}）：${errorText(error)}`); } }
    const probe = await deps.engine.probeMedia(mv, { countFrames: true }), video = probe.video[0], audio = probe.audio;
    const oneTrack = probe.video.length === 1 && audio.length === 1;
    if (!oneTrack) findings.push(`轨道数不对：视频 ${probe.video.length}、音频 ${audio.length}（应各 1）`);
    const dimensions = !!video && video.width === size.width && video.height === size.height;
    if (!dimensions) findings.push(`尺寸 ${video?.width}x${video?.height}，应为 ${size.width}x${size.height}`);
    const fps = !!video && Math.abs(video.fps - 24) < 0.001;
    if (!fps) findings.push(`帧率 ${video?.fps}，应为 24`);
    const duration = !!video && video.frames === record.total_frames && Math.abs(probe.duration_seconds - record.total_frames / 24) <= 1 / 24 + 0.025;
    if (!duration) findings.push(`帧数或时长不符：${video?.frames} 帧 / ${probe.duration_seconds.toFixed(3)}s，应为 ${record.total_frames} 帧 / ${(record.total_frames / 24).toFixed(3)}s`);
    const loudness = await deps.engine.measureLoudness(mv);
    const truePeakOk = loudness.true_peak_dbtp !== null && loudness.true_peak_dbtp <= TRUE_PEAK_LIMIT_DBTP;
    if (!truePeakOk) findings.push(`真峰 ${loudness.true_peak_dbtp ?? '读不到'} dBTP，超过 ${TRUE_PEAK_LIMIT_DBTP} dBTP（削波）`);
    else if (loudness.true_peak_dbtp! > TRUE_PEAK_HINT_DBTP) findings.push(`提示：真峰 ${loudness.true_peak_dbtp} dBTP，高于 ${TRUE_PEAK_HINT_DBTP} dBTP（原曲未加任何增益，仅提示）`);
    // ---- audio against the master, cuts as recorded --------------------------------------------------------------------------------------------------
    const audioRequest = request.audio as { start_sample: number; samples: number };
    const pcm = await deps.engine.verifyPcmEqual({ path: join(dir, 'render', 'audio-excerpt.wav') }, { path: join(paths.source, 'master.wav'), start_sample: audioRequest.start_sample, samples: audioRequest.samples });
    const pcmExact = pcm.equal && (receipt.verified?.music_bed_unchanged_outside_events ?? false);
    if (!pcmExact) findings.push('成片音频与母带对应区间的 PCM 不相同，或对白以外的原曲被改动');
    const cutsFile = join(paths.root, record.verify_cuts.path);
    let cuts = existsSync(cutsFile) ? readJsonFile(cutsFile) : null;
    // Old fixed masks can miss repositioned captions; recheck the same pinned clean bytes, preserving the failed evidence.
    if (clean && cuts?.ok === false && cuts.mask != null) {
      if (sha256Hex(readFileSync(join(paths.root, record.request.path))) !== record.request.sha256) throw new MvRefusal('MV_ASSEMBLY_CHANGED', '原装配请求与记录的 SHA 不符', '恢复原装配请求后再核验。');
      const checked = MVAssemblyRequest.parse(request);
      for (const segment of checked.segments) if (!existsSync(join(paths.root, segment.source.path)) || sha256Hex(readFileSync(join(paths.root, segment.source.path))) !== segment.source.sha256)
        throw new MvRefusal('MV_RAW_CHANGED', `镜头 ${segment.id} 与原装配请求的 SHA 不符`, '恢复原镜头后再核验。');
      const refreshed = await deps.engine.verifyCuts({ final_video: clean, mask: null, aspect_ratio: aspect, segments: checked.segments.map(segment => ({ ...segment, source_path: join(paths.root, segment.source.path) })) });
      for (const [file, value] of [['verify-cuts.before-clean-check.json', cuts], ['qc-report.before-clean-check.json', existsSync(assemblyQcFile(paths, k)) ? readJsonFile(assemblyQcFile(paths, k)) : null]] as const)
        if (value && !existsSync(join(dir, file))) writeJsonAtomic(join(dir, file), value);
      writeJsonAtomic(cutsFile, refreshed);
      writeJsonAtomic(assemblyRecordFile(paths, k), { ...record, verify_cuts: { ...record.verify_cuts, ok: refreshed.ok } });
      cuts = refreshed;
    }
    const cutsVerified = !!cuts && cuts.ok === true;
    if (!cutsVerified) findings.push(`verify-cuts 未通过或缺失：${cuts ? (cuts.checks as Array<{ ok: boolean; segment: string; edge: string }>).filter(c => !c.ok).map(c => `${c.segment}/${c.edge}`).join('、') : '没有 verify-cuts.json'}`);
    // ---- subtitles: the MVSubtitleMap against the request and against what is burned into the pixels ----------------------------------------------------
    let subtitlesChecked = false;
    const subs = join(dir, 'subtitles', 'subs.json');
    if (!clean || !existsSync(subs)) findings.push('没有带字幕和纯享两个版本，无法核对烧录字幕');
    else {
      const map = MVSubtitleMap.parse(readJsonFile(subs).map), problems: string[] = [];
      if (map.ass_sha256 !== request.subtitles?.ass?.sha256 || map.ass_sha256 !== receipt.subtitles?.ass_sha256) problems.push('字幕映射的 ASS SHA 与装配请求或回执不一致');
      let previousEnd = 0;
      for (const cue of map.cues) {
        if (cue.clip_start_frame < 1) problems.push(`第 ${cue.srt_index} 句从第 ${cue.clip_start_frame} 帧开始（第 0 帧不得有字幕）`);
        if (cue.clip_end_frame <= cue.clip_start_frame || cue.clip_end_frame > record.total_frames) problems.push(`第 ${cue.srt_index} 句的帧区间 [${cue.clip_start_frame}, ${cue.clip_end_frame}) 越界`);
        if (cue.clip_start_frame < previousEnd) problems.push(`第 ${cue.srt_index} 句与上一句重叠`);
        previousEnd = cue.clip_end_frame;
      }
      const srt = readFileSync(join(paths.source, 'lyrics.srt'), 'utf8'), w0 = plan.window.start_frame * 2000, w1 = plan.window.end_frame * 2000;
      const expectedCues = deps.engine.parseSrt(srt.charCodeAt(0) === 0xFEFF ? srt.slice(1) : srt).filter(c => c.end_sample > w0 && c.start_sample < w1).length;
      if (expectedCues !== map.cues.length) problems.push(`窗口内 SRT 有 ${expectedCues} 句，字幕映射只有 ${map.cues.length} 句`);
      if (!problems.length && map.cues.length) {
        // The subtitles are really in the picture: at the middle of the first line the film differs from its clean render, on frame 0 it does not.
        const frames = join(dir, 'qc-frames'), first = map.cues[0]!, middle = Math.floor((first.clip_start_frame + first.clip_end_frame) / 2);
        mkdirSync(frames, { recursive: true });
        try {
          const [subLine, cleanLine, subZero, cleanZero] = [await frameSha(deps, mv, middle, join(frames, 'sub-cue.png')), await frameSha(deps, clean, middle, join(frames, 'clean-cue.png')), await frameSha(deps, mv, 0, join(frames, 'sub-0.png')), await frameSha(deps, clean, 0, join(frames, 'clean-0.png'))];
          if (subLine === cleanLine) problems.push(`第 ${middle} 帧（第一句中间）带字幕版与纯享版相同：字幕没有烧进画面`);
          if (subZero !== cleanZero) problems.push('第 0 帧带字幕版与纯享版不同：第 0 帧不得有字幕');
        } catch (error) { problems.push(errorText(error)); }
      }
      subtitlesChecked = problems.length === 0;
      findings.push(...problems);
    }
    // ---- the picture, shot by shot (free, local): a hard cut inside one shot fails; judder and a brightness jump within one scene are hints -----------
    let contentClean: boolean | null = null;
    if (deps.engine.scanContent && video) {
      try {
        const sceneOf = (id: string): string | null => plan.shots.find(shot => shot.id === id)?.references.filter(ref => ref.role === 'scene').map(ref => ref.material_id).sort().join('|') || null;
        const pieces = (request.segments as Array<{ id: string; deliver_frames: number }>).map(segment => ({ id: segment.id, frames: segment.deliver_frames, scene: sceneOf(segment.id) }));
        const content = await deps.engine.scanContent(clean ?? mv, { width: video.width, height: video.height }, pieces);
        writeJsonAtomic(join(dir, 'content-scan.json'), content.scan);
        findings.push(...content.findings);
        contentClean = content.findings.every(f => f.startsWith('提示'));
      } catch (error) { contentClean = false; findings.push(`画面内容检查没能完成：${errorText(error)}`); }
    }
    // ---- SyncNet per lip segment (a fail is a finding and a ranking input), spend, best_of ----------------------------------------------------------------
    const sync = await scoreAssembly(deps, paths, k);
    for (const report of sync.reports) if (report.verdict === 'fail') findings.push(`提示：口型段 ${report.target.shot_id} 的 SyncNet 为 fail（偏移 ${report.av_offset_frames} 帧，LSE-C ${report.lse_c}）：作为排名依据`);
    const caps = await fetchRunCaps(deps, paths, state, project.project_id, plan.shots.map(s => s.id));
    const ledgers = orderedShotIds(paths).map(id => readShotLedger(paths, id)), attempts = ledgers.flatMap(l => l.attempts);
    const shotsBestOf = ledgers.filter(l => l.selected?.basis === 'best_of').map(l => l.shot_id);
    if (shotsBestOf.length) findings.push(`提示：镜头 ${shotsBestOf.join('、')} 没有通过审查，取的是 3 版里的最佳`);
    const spendNote = `提交 ${attempts.filter(a => ['submitted', 'succeeded', 'failed', 'unknown'].includes(a.status)).length} 次（成功 ${attempts.filter(a => a.status === 'succeeded').length}、失败 ${attempts.filter(a => a.status === 'failed').length}）；服务端成功版本 ${caps.available ? Object.entries(caps.byShot).map(([s, c]) => `${s} ${c.used}/${c.limit ?? '不限'}`).join('、') : '（闸门不可用）'}；Runtime 不暴露币值`;
    const checks = { full_decode: fullDecode, one_audio_track: oneTrack, dimensions, fps, duration, pcm_exact: pcmExact, cuts_verified: cutsVerified, subtitles_checked: subtitlesChecked, true_peak_ok: truePeakOk,
      ...(contentClean === null ? {} : { content_clean: contentClean }) };
    const passed = Object.values(checks).every(Boolean);
    const report = MVQCReport.parse({ schema: 'mv-qc-report-v1', assembly: k, video: { path: record.outputs.mv.path, sha256: record.outputs.mv.sha256 }, clean_video: record.outputs.clean ? { path: record.outputs.clean.path, sha256: record.outputs.clean.sha256 } : null, checks,
      probe: { width: video?.width ?? 1, height: video?.height ?? 1, fps: video?.fps ?? 24, duration_seconds: probe.duration_seconds || 0.001, frames: video?.frames ?? record.total_frames },
      loudness: { integrated_lufs: loudness.integrated_lufs, true_peak_dbtp: loudness.true_peak_dbtp, lra: loudness.lra },
      syncnet_segments: sync.reports.map(r => ({ shot_id: r.target.shot_id!, verdict: r.verdict, report_sha256: r.raw_result_sha256 ?? sha256Hex(JSON.stringify(r)) })),
      best_of: shotsBestOf.length > 0, spend: { coins: null, note: spendNote }, passed, findings, checked_at: new Date(deps.now()).toISOString() });
    writeJsonAtomic(assemblyQcFile(paths, k), report);
    timeline(paths, deps, readState(paths).phase, 'qc', { assembly: k, passed, findings: findings.length });
    if (passed) setPhase(paths, deps, readState(paths), 'qc_done', { blocked_reason: null }, 'qc_done');
    return { schema: SCHEMA, ok: passed, state: passed ? 'qc_done' : 'qc_failed', exit_code: passed ? 0 : 2, ...(passed ? {} : { code: 'MV_QC_FAILED', message: `整片第 ${k} 版的技术检查未通过：${findings.filter(f => !f.startsWith('提示')).join('；')}`, fix: '按 findings 处理（常见：重新 acp mv assemble 换一组 --pick）。' }),
      assembly: k, report_path: relPath(paths, assemblyQcFile(paths, k)), checks, findings, loudness: report.loudness, probe: report.probe, syncnet: { aggregate: sync.aggregate, segments: report.syncnet_segments, reused: sync.reused }, best_of: report.best_of, spend: report.spend,
      next: passed ? done({ actor: 'cli', action: 'mv_propose', detail: `技术检查通过：acp mv propose --run-root <R> --assembly ${k}；模型审核可选，仍须人工最终接受。` }) : { actor: 'agent', action: 'mv_assemble', detail: '技术检查没通过：按 findings 修正后重新组装（整片最多 3 版）。' } };
  } finally { lockHandle.release(); }
}
