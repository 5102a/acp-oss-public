/** `acp mv assemble`: renders the whole film from one picked version per shot (P5-B renderMVAssembly): crop (not pad) to the delivery size, cuts / dissolves that only use
 * the handles, the sample-exact master slice, burned-in subtitles with the pinned font plus a clean version. Afterwards verify-cuts on the unmasked clean version and a
 * PCM equality check of the audio. There is no cap on films per run (a reject sends named shots back and the same run assembles again). `--upscale local` is the only upscaling there is: the lanczos scale to the delivery size
 * inside the assembler (H3 768x1344 -> centre crop 756x1344 -> 1080x1920, 16:9: 1344x768 -> 1344x756 -> 1920x1080); there is no paid upscale. */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { MV_OUTPUT_SIZE, MVAssemblyRequest, type MVAssemblyAudioEvent } from '@acp/contract/video';

import { MvRefusal, done, downloadMaterial, errorText, flagString, readJsonFile, requireFlag, sha256Hex, writeJsonAtomic, type Flags, type MvDeps, type MvResult } from './mv-core.ts';
import { acquireRunLock, ledgerEvent, readFrozenPlan, readShotLedger, readSourceLock, readState, runPaths, setPhase, timeline, writeState, type RunPaths } from './mv-ledger.ts';
import { asmDir, listAssemblies, relPath, type AssemblyRecord } from './mv-settle.ts';
import { subtitleFiles } from './mv-subtitles.ts';
import { runStage } from './mv-flow.ts';

const SCHEMA = 'mv-assemble-result-v1';

/** `S1=v2,S2=3` -> { S1: 2, S2: 3 }. */
export function parsePicks(text: string | undefined): Record<string, number> {
  const picks: Record<string, number> = {};
  for (const part of (text ?? '').split(',').map(s => s.trim()).filter(Boolean)) {
    const match = /^([A-Za-z][A-Za-z0-9_-]{0,31})=v?(\d+)$/.exec(part);
    if (!match) throw new MvRefusal('MV_PICK_FORMAT', `--pick 的项形如 S1=v2，收到 ${part}`, '例如 --pick S1=v2,S3=v1');
    if (Object.hasOwn(picks, match[1]!)) throw new MvRefusal('MV_PICK_FORMAT', `--pick 里镜头 ${match[1]} 出现了两次`, '每个镜头只能选一个版本。');
    picks[match[1]!] = Number(match[2]);
  }
  return picks;
}

async function eventsFor(deps: MvDeps, paths: RunPaths, k: number, dryRun: boolean): Promise<{ events: MVAssemblyAudioEvent[]; count: number }> {
  const plan = readFrozenPlan(paths), wanted = plan.audio_events.filter(event => event.type !== 'song_pause');
  if (dryRun) return { events: [], count: wanted.length };
  const events: MVAssemblyAudioEvent[] = [];
  for (const event of wanted) {
    if (!event.source) throw new MvRefusal('MV_AUDIO_EVENT_SOURCE', `声音事件 ${event.id} 没有音频素材（source）`, '先配音（或登记素材）再让导演 Skill 把 source 写进方案。');
    const bytes = await downloadMaterial(deps.api, event.source.material_id);
    if (sha256Hex(bytes) !== event.source.sha256) throw new MvRefusal('MV_AUDIO_EVENT_SHA', `声音事件 ${event.id} 的素材内容与方案里的 SHA 不一致`, '方案里的 sha256 必须是该素材的真实 SHA-256。');
    const file = join(asmDir(paths, k), 'events', `${event.id}.audio`);
    mkdirSync(join(asmDir(paths, k), 'events'), { recursive: true }); writeFileSync(file, bytes);
    events.push({ id: event.id, type: event.type as 'dialogue' | 'diegetic', source: { path: relPath(paths, file), sha256: event.source.sha256 }, start_sample: event.start_sample, samples: event.measured_samples ?? event.end_sample - event.start_sample, gain_db: 0,
      duck: event.duck_db === null ? null : { db: event.duck_db, attack_ms: event.attack_ms ?? 0, release_ms: event.release_ms ?? 0 } });
  }
  return { events, count: wanted.length };
}

export async function runMvAssemble(flags: Flags, deps: MvDeps): Promise<MvResult> {
  const runRoot = resolve(requireFlag(flags, 'run-root')), paths = runPaths(runRoot), dryRun = flags['dry-run'] === true;
  const upscale = (flagString(flags, 'upscale') ?? 'local') as 'none' | 'local';
  if (upscale !== 'none' && upscale !== 'local') throw new MvRefusal('MV_UPSCALE_INVALID', `--upscale 只能是 none 或 local，收到 ${String(flags.upscale)}`, '没有付费超分：local 是本地 2x（H3 样片 → 交付尺寸），none 只做技术预演（不能提议）。');
  const state = readState(paths), lock = readSourceLock(paths), plan = readFrozenPlan(paths);
  if (state.aspect_ratio === null || state.plan === null) throw new MvRefusal('MV_NOT_PLANNED', '这次运行还没有冻结的方案或画幅', '先 acp mv plan。');
  const aspect = state.aspect_ratio, subs = subtitleFiles(runRoot);
  if (!existsSync(subs.json) || !existsSync(subs.ass)) throw new MvRefusal('MV_SUBTITLES_MISSING', '还没有字幕（subtitles/subs.json）', '先 acp mv subtitles。', {}, 'refused', { actor: 'cli', action: 'mv_subtitles', detail: '运行 acp mv subtitles。' });
  const subRecord = readJsonFile(subs.json);
  const timingBytes = subRecord.timing_srt ? readFileSync(join(subs.dir, 'timing-source.srt')) : null;
  if (timingBytes && sha256Hex(timingBytes) !== subRecord.timing_srt.sha256) throw new MvRefusal('MV_SOURCE_FILE_CHANGED', '校时字幕与记录的 SHA 不一致', '重新生成字幕。');
  const k = state.assemblies.count + 1;

  // ---- picks ------------------------------------------------------------------------------------------------------------------------------------------
  const given = parsePicks(flagString(flags, 'pick'));
  for (const id of Object.keys(given)) if (!plan.shots.some(s => s.id === id)) throw new MvRefusal('MV_UNKNOWN_SHOT', `--pick 里的镜头 ${id} 不在方案里`, `镜头：${plan.shots.map(s => s.id).join('、')}`);
  const picks: Record<string, number> = {}, unsettled: string[] = [];
  for (const shot of plan.shots) {
    const ledger = readShotLedger(paths, shot.id), version = given[shot.id] ?? ledger.selected?.version;
    if (version === undefined) { unsettled.push(shot.id); continue; }
    if (!ledger.versions.some(v => v.version === version)) throw new MvRefusal('MV_UNKNOWN_VERSION', `镜头 ${shot.id} 没有第 ${version} 版（可用：${ledger.versions.map(v => v.version).join('、') || '无'}）`, '--pick 只能选已取回、未作废的版本。');
    picks[shot.id] = version;
  }
  if (unsettled.length) throw new MvRefusal('MV_SHOTS_NOT_SETTLED', `镜头 ${unsettled.join('、')} 还没有选定版本`, '先让每个镜头结算（acp mv status 看下一步），或用 --pick 指定版本。', { unsettled });
  const stage = runStage(paths);
  const duplicate = listAssemblies(paths).find(r => r.plan_version === state.plan!.version && (r.stage ?? 'sample') === stage && r.purpose === (upscale === 'local' ? 'release_candidate' : 'technical_rehearsal') && r.subtitles.ass_sha256 === subRecord.ass.sha256 && JSON.stringify(Object.entries(r.picks).sort()) === JSON.stringify(Object.entries(picks).sort()));
  if (duplicate) throw new MvRefusal('MV_ASSEMBLY_DUPLICATE', `用同样的镜头版本已经组装过第 ${duplicate.assembly} 版（渲染是确定的，结果完全相同）`, '换一组 --pick，或直接用已有的那一版。', { assembly: duplicate.assembly, picks });

  // ---- sources --------------------------------------------------------------------------------------------------------------------------------------------
  const master = join(paths.source, 'master.wav');
  if (!existsSync(master) || sha256Hex(readFileSync(master)) !== lock.master.sha256) throw new MvRefusal('MV_SOURCE_FILE_CHANGED', 'run_root/source/master.wav 与 source-lock 不一致', '源文件被改动：不要继续；新开一次 MV 运行。');
  const fontFile = join(subs.fontsDir, subRecord.font.file as string);
  if (!existsSync(fontFile) || deps.engine.mediaFileSHA(fontFile) !== subRecord.font.sha256) throw new MvRefusal('MV_SUBTITLE_FONT_CHANGED', '字幕字体文件缺失或与 subs.json 记录的 SHA 不符', '重新运行 acp mv subtitles。');
  const startSample = plan.window.start_frame * 2000, endSample = Math.min(plan.window.end_frame * 2000, lock.master.samples);
  const segmentsIn = [];
  for (const [index, shot] of plan.shots.entries()) {
    const version = picks[shot.id]!, ledgerVersion = readShotLedger(paths, shot.id).versions.find(v => v.version === version)!, raw = join(paths.versionDir(shot.id, version), 'raw.mp4');
    if (!existsSync(raw) || sha256Hex(readFileSync(raw)) !== ledgerVersion.raw_sha256) throw new MvRefusal('MV_RAW_CHANGED', `镜头 ${shot.id} 第 ${version} 版的 raw.mp4 缺失或与账本 SHA 不符`, '重新 acp mv fetch；不要手工改版本目录。', { shot: shot.id, version });
    const expected = shot.handles.head_frames + (shot.deliver.end_frame - shot.deliver.start_frame) + shot.handles.tail_frames, frames = (await deps.engine.probeMedia(raw, { countFrames: true })).video[0]?.frames ?? null;
    if (frames !== expected) throw new MvRefusal('MV_RAW_FRAME_MISMATCH', `镜头 ${shot.id} 第 ${version} 版 raw.mp4 有 ${frames} 帧，装配需要恰好 head+deliver+tail=${expected}`, '生成产出多帧：装配不改帧数，需要为该镜头换一个版本（--pick）或返修。', { shot: shot.id, version, frames, expected });
    segmentsIn.push({ id: shot.id, source: { path: relPath(paths, raw), sha256: ledgerVersion.raw_sha256 }, head_frames: shot.handles.head_frames, deliver_frames: shot.deliver.end_frame - shot.deliver.start_frame, tail_frames: shot.handles.tail_frames, crop: { mode: 'center' as const },
      transition_in: index === 0 || shot.cut_in.render === 'cut' ? { render: 'cut' as const, duration_frames: 0 } : { render: shot.cut_in.render, duration_frames: shot.cut_in.duration_frames } });
  }
  const purpose = upscale === 'local' ? 'release_candidate' as const : 'technical_rehearsal' as const, outputSize = MV_OUTPUT_SIZE[aspect];
  const baseRequest = { schema: 'music-mv-assembly-v2' as const, purpose, scope: state.scope, aspect_ratio: aspect, fps: 24 as const, audio: { path: 'source/master.wav', sha256: lock.master.sha256, start_sample: startSample, samples: endSample - startSample }, segments: segmentsIn };
  const events = await eventsFor(deps, paths, k, true);
  const plannedView = { assembly: k, purpose, upscale, picks, shots: plan.shots.length, total_frames: segmentsIn.reduce((s, x) => s + x.deliver_frames, 0), output: `${outputSize.width}x${outputSize.height}`, audio_events: events.count, subtitles: { cues: subRecord.map.cues.length, style_id: subRecord.style_id, font: subRecord.font.file } };
  if (dryRun) return { schema: SCHEMA, ok: true, state: 'dry_run', dry_run: true, exit_code: 0, would_assemble: plannedView, writes: 'none', paid: false, next: done({ actor: 'cli', action: 'rerun_without_dry_run', detail: '确认后去掉 --dry-run 渲染整片（本地，免费）。' }) };

  const runLock = acquireRunLock(paths, deps);
  try {
    const dir = asmDir(paths, k);
    if (existsSync(dir)) throw new MvRefusal('MV_ASSEMBLY_EXISTS', `assembly/a${k} 已存在但不在记录里`, '检查 assembly 目录；不要手工改。');
    mkdirSync(join(dir, 'subtitles'), { recursive: true });
    const assPath = join(dir, 'subtitles', 'subs.ass');
    writeFileSync(assPath, readFileSync(subs.ass)); writeFileSync(join(dir, 'subtitles', 'subs.json'), readFileSync(subs.json));
    if (timingBytes) writeFileSync(join(dir, 'subtitles', 'timing-source.srt'), timingBytes);
    const assSha = sha256Hex(readFileSync(assPath));
    const request = MVAssemblyRequest.parse({ ...baseRequest, audio_events: (await eventsFor(deps, paths, k, false)).events,
      subtitles: { ass: { path: relPath(paths, assPath), sha256: assSha }, fonts_dir: relPath(paths, subs.fontsDir), fonts: [{ file: subRecord.font.file, sha256: subRecord.font.sha256 }] } });
    writeJsonAtomic(join(dir, 'request.json'), request);
    ledgerEvent(paths, deps, { id: `assemble:a${k}`, kind: 'assemble', status: 'started', assembly: k, picks, purpose });
    let receipt: Awaited<ReturnType<MvDeps['engine']['renderMVAssembly']>>;
    try { receipt = await deps.engine.renderMVAssembly(paths.root, request, `${relPath(paths, dir)}/render`); }
    catch (error) {
      ledgerEvent(paths, deps, { id: `assemble:a${k}`, kind: 'assemble', status: 'finished', outcome: 'failed', message: errorText(error) });
      const failed = join(paths.root, 'assembly', `failed-a${k}-${Date.parse(deps.now())}`);
      try { renameSync(dir, failed); } catch { /* keep the directory where it is */ }
      throw new MvRefusal('MV_ASSEMBLY_FAILED', `整片渲染失败：${errorText(error)}`, `现场保留在 ${relPath(paths, failed)}（不占用版本号）；按错误修正后重跑 acp mv assemble。`, { assembly: k });
    }
    const render = join(dir, 'render'), mv = join(render, 'mv.mp4'), clean = receipt.outputs.clean ? join(paths.root, receipt.outputs.clean.path) : null;
    // The clean twin keeps movable subtitles out of picture comparisons without hiding any picture region.
    const timeline_ = receipt.timeline;
    const cuts = await deps.engine.verifyCuts({ final_video: clean ?? mv, mask: null, aspect_ratio: aspect, segments: segmentsIn.map(s => ({ id: s.id, source_path: join(paths.root, s.source.path), head_frames: s.head_frames, deliver_frames: s.deliver_frames, tail_frames: s.tail_frames, crop: s.crop, transition_in: s.transition_in })) });
    writeJsonAtomic(join(dir, 'verify-cuts.json'), cuts);
    const pcm = await deps.engine.verifyPcmEqual({ path: join(render, 'audio-excerpt.wav') }, { path: master, start_sample: startSample, samples: endSample - startSample });
    const record: AssemblyRecord = { schema: 'mv-assembly-record-v1', assembly: k, purpose, upscale, stage, plan_version: state.plan.version, picks, request: { path: relPath(paths, join(dir, 'request.json')), sha256: sha256Hex(readFileSync(join(dir, 'request.json'))) },
      receipt: { path: relPath(paths, join(render, 'receipt.json')), sha256: sha256Hex(readFileSync(join(render, 'receipt.json'))) },
      outputs: { mv: { path: receipt.outputs.mv.path, sha256: receipt.outputs.mv.sha256 }, clean: clean && receipt.outputs.clean ? { path: receipt.outputs.clean.path, sha256: receipt.outputs.clean.sha256 } : null, cover: { path: receipt.outputs.cover.path, sha256: receipt.outputs.cover.sha256 } },
      verify_cuts: { path: relPath(paths, join(dir, 'verify-cuts.json')), ok: cuts.ok }, subtitles: { map_sha256: sha256Hex(JSON.stringify(subRecord.map)), ass_sha256: assSha }, total_frames: receipt.probe.frames, created_at: deps.now() };
    writeJsonAtomic(join(dir, 'assembly.json'), { ...record, pcm_exact: pcm.equal });
    writeState(paths, deps, readState(paths), { assemblies: { count: k, selected: null } });
    setPhase(paths, deps, readState(paths), 'assembled', { blocked_reason: null }, 'assembled');
    ledgerEvent(paths, deps, { id: `assemble:a${k}`, kind: 'assemble', status: 'finished', outcome: cuts.ok && pcm.equal ? 'ok' : 'verify_failed', mv_sha256: record.outputs.mv.sha256 });
    timeline(paths, deps, 'assembled', 'assemble', { assembly: k, picks, purpose });
    const ok = cuts.ok && pcm.equal;
    return { schema: SCHEMA, ok, state: ok ? 'assembled' : 'assembly_verify_failed', exit_code: ok ? 0 : 2, ...(ok ? {} : { code: cuts.ok ? 'MV_PCM_MISMATCH' : 'MV_VERIFY_CUTS_FAILED', message: cuts.ok ? '成片音频与母带对应区间的 PCM 不相同' : `verify-cuts 未通过：${cuts.checks.filter(c => !c.ok).map(c => `${c.segment}/${c.edge}`).join('、')}`, fix: '这一版已记录；换一组 --pick 重新组装，或检查镜头版本的帧数与偏移。' }),
      assembly: k, purpose, upscale, picks, outputs: record.outputs, output_size: outputSize, probe: receipt.probe, loudness: receipt.loudness, timeline: timeline_.map(t => ({ id: t.id, output_start_frame: t.output_start_frame, output_end_frame: t.output_end_frame })),
      verify_cuts: { ok: cuts.ok, checks: cuts.checks.length, skipped_blend_frames: cuts.skipped_blend_frames }, pcm_exact: pcm.equal, assemblies_used: k, stage,
      next: ok ? done({ actor: 'cli', action: purpose === 'release_candidate' ? 'mv_qc' : 'none', detail: purpose === 'release_candidate' ? '成片已渲染并通过 verify-cuts：运行 acp mv qc --assembly ' + k + '。' : '技术预演版只用来核对剪辑与时序，不能提议；要出片请用 --upscale local。' })
        : { actor: 'agent', action: 'mv_assemble', detail: '这一版没通过核验：换一组 --pick 再组装。' } };
  } finally { runLock.release(); }
}
