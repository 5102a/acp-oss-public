/** `acp mv syncnet`: deterministic lip-timing probe of a shot version (raw window + delivered clip) or of the lip segments of a whole film, through the pinned
 * out-of-repo SyncNet tool (P5-B scoreShotVersion / scoreAssemblySegments). Only sing / speak shots are scored. The numbers go into the report and the ledger
 * (rank rule 3, a fail asks for a rework); they are NEVER written into the native_av criteria. SyncNet never certifies lip-sync quality (timing_certified:false). */
import { existsSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { MVSyncNetReport, shotNextAction, type MVDirectionPlanV2, type MVShotV2 } from '@acp/contract/video';

import { MvRefusal, done, errorText, flagInt, flagString, readJsonFile, requireFlag, writeJsonAtomic, type Flags, type Json, type MvDeps, type MvResult } from './mv-core.ts';
import { acquireRunLock, ledgerEvent, readFrozenPlan, readShotLedger, readSourceLock, readState, refreshRunState, runPaths, timeline, writeShotLedger, type RunPaths } from './mv-ledger.ts';
import { aggregateSyncNet, asmDir, assemblySyncNetFile, readAssemblyRecord } from './mv-settle.ts';

const SCHEMA = 'mv-syncnet-result-v1';
export const SYNCNET_CONFIG_FILE = 'syncnet-tool.json';

/** The pinned tool: configured (mv doctor --write-syncnet-config) and not drifted. A drifted or missing tool is a refusal, never a silent skip. */
export function loadSyncNetTool(deps: MvDeps): { config: any; config_path: string } {
  const configPath = join(deps.paths.configDir, SYNCNET_CONFIG_FILE);
  if (!existsSync(configPath)) throw new MvRefusal('MV_SYNCNET_NOT_CONFIGURED', `没有 SyncNet 工具配置 ${configPath}`, '运行 acp mv doctor --write-syncnet-config 钉住工具版本，再重试。', {}, 'refused', { actor: 'agent', action: 'mv_doctor', detail: 'acp mv doctor --write-syncnet-config' });
  const config = deps.engine.readSyncNetToolConfig(configPath), verified = deps.engine.verifySyncNetTool(config);
  if (!verified.ok) throw new MvRefusal('MV_SYNCNET_DRIFT', `SyncNet 工具与钉住的版本不一致：${verified.drift.map(d => `${String(d.what)}（${String(d.actual) === 'missing' ? '缺失' : '哈希变化'}）`).join('、')}`, '工具被改动或移动：核对后重新钉住（acp mv doctor --write-syncnet-config 只在配置文件不存在时写）。', { drift: verified.drift });
  return { config, config_path: configPath };
}

const shotOf = (plan: MVDirectionPlanV2, id: string): MVShotV2 => {
  const shot = plan.shots.find(s => s.id === id);
  if (!shot) throw new MvRefusal('MV_UNKNOWN_SHOT', `方案里没有镜头 ${id}`, `镜头：${plan.shots.map(s => s.id).join('、')}`);
  return shot;
};

export interface ShotScore { shot: string; version: number; applicable: boolean; status: string; reused: boolean; raw: MVSyncNetReport | null; deliver: MVSyncNetReport | null; report_path: string | null }
/** Scores one fetched version (sing / speak only) and records the verdict in the shot ledger. A version that already has a verdict is not scored again. */
export async function scoreShot(deps: MvDeps, paths: RunPaths, shotId: string, version: number): Promise<ShotScore> {
  const plan = readFrozenPlan(paths), shot = shotOf(plan, shotId), ledger = readShotLedger(paths, shotId), entry = ledger.versions.find(v => v.version === version);
  if (!entry) throw new MvRefusal('MV_UNKNOWN_VERSION', `镜头 ${shotId} 没有第 ${version} 版（已取回的版本：${ledger.versions.map(v => v.version).join('、') || '无'}）`, '先 acp mv fetch / acp mv resume。');
  if (shot.performance === 'act') return { shot: shotId, version, applicable: false, status: 'not_applicable', reused: false, raw: null, deliver: null, report_path: null };
  const dir = paths.versionDir(shotId, version), reportFile = join(dir, 'syncnet-report.json');
  if (entry.syncnet !== 'pending' && existsSync(reportFile)) {
    const stored = readJsonFile(reportFile);
    return { shot: shotId, version, applicable: true, status: entry.syncnet, reused: true, raw: MVSyncNetReport.parse(stored.raw), deliver: MVSyncNetReport.parse(stored.deliver), report_path: reportFile };
  }
  const tool = loadSyncNetTool(deps), raw = join(dir, 'raw.mp4'), deliver = join(dir, 'deliver.mp4'), vocal = join(paths.source, 'vocal.wav');
  for (const file of [raw, deliver, vocal]) if (!existsSync(file)) throw new MvRefusal('MV_SYNCNET_INPUT_MISSING', `缺少 ${file}`, '先 acp mv fetch；人声分轨来自 source-lock。');
  const head = shot.handles.head_frames;
  mkdirSync(join(dir, 'syncnet'), { recursive: true });
  const id = `syncnet:${shotId}:v${version}`;
  ledgerEvent(paths, deps, { id, kind: 'syncnet', status: 'started', shot: shotId, version });
  let scored: Awaited<ReturnType<MvDeps['engine']['scoreShotVersion']>>;
  try {
    scored = await deps.engine.scoreShotVersion({ config: tool.config, config_path: tool.config_path, shot_id: shotId, version, raw_video: raw, deliver_video: deliver, vocal_audio: vocal,
      raw_audio_start_seconds: (shot.deliver.start_frame - head) / 24, deliver_audio_start_seconds: shot.deliver.start_frame / 24, out_dir: join(dir, 'syncnet') });
  } catch (error) {
    ledgerEvent(paths, deps, { id, kind: 'syncnet', status: 'finished', outcome: 'tool_error', message: errorText(error) });
    throw new MvRefusal('MV_SYNCNET_FAILED', `镜头 ${shotId} 第 ${version} 版的 SyncNet 评分失败：${errorText(error)}`, '工具崩溃或超时：检查 SyncNet 安装（acp mv doctor）后重试；这不是口型结论。', { shot: shotId, version });
  }
  const rawReport = MVSyncNetReport.parse(scored.raw), deliverReport = MVSyncNetReport.parse(scored.deliver);
  writeJsonAtomic(reportFile, { schema: 'mv-syncnet-shot-v1', shot: shotId, version, status: scored.status, raw: rawReport, deliver: deliverReport, measured_at: deps.now() });
  const fresh = readShotLedger(paths, shotId);
  writeShotLedger(paths, { ...fresh, versions: fresh.versions.map(v => v.version === version ? { ...v, syncnet: scored.status } : v) });
  ledgerEvent(paths, deps, { id, kind: 'syncnet', status: 'finished', outcome: scored.status });
  timeline(paths, deps, readState(paths).phase, 'syncnet', { shot: shotId, version, status: scored.status });
  refreshRunState(paths, deps, readState(paths));
  return { shot: shotId, version, applicable: true, status: scored.status, reused: false, raw: rawReport, deliver: deliverReport, report_path: reportFile };
}

export interface AssemblyScore { assembly: number; reports: MVSyncNetReport[]; aggregate: string; reused: boolean; skipped: string[] }
/** Scores every lip segment (sing / speak shots with a song_mix drive) of an assembled film against the vocal stem. */
export async function scoreAssembly(deps: MvDeps, paths: RunPaths, k: number): Promise<AssemblyScore> {
  const file = assemblySyncNetFile(paths, k);
  if (existsSync(file)) { const stored = readJsonFile(file); return { assembly: k, reports: (stored.reports as Json[]).map(r => MVSyncNetReport.parse(r)), aggregate: stored.aggregate, reused: true, skipped: stored.skipped ?? [] }; }
  const record = readAssemblyRecord(paths, k);
  if (!record) throw new MvRefusal('MV_NO_ASSEMBLY', `没有第 ${k} 版成片`, '先 acp mv assemble。');
  const plan = readFrozenPlan(paths), receipt = readJsonFile(join(paths.root, record.receipt.path));
  const lips = plan.shots.filter(s => s.performance !== 'act' && s.lip_drive.track === 'song_mix'), skipped = plan.shots.filter(s => !lips.includes(s)).map(s => s.id);
  const timelineById = new Map<string, Json>((receipt.timeline as Json[]).map(t => [t.id, t]));
  const segments = lips.map(shot => { const t = timelineById.get(shot.id)!; return { shot_id: shot.id, output_start_frame: t.output_start_frame as number, frames: (t.output_end_frame as number) - (t.output_start_frame as number), song_start_frame: shot.deliver.start_frame }; });
  let reports: MVSyncNetReport[] = [];
  if (segments.length) {
    const tool = loadSyncNetTool(deps), vocal = join(paths.source, 'vocal.wav'), video = join(paths.root, record.outputs.clean?.path ?? record.outputs.mv.path);
    mkdirSync(join(asmDir(paths, k), 'syncnet'), { recursive: true });
    const id = `syncnet:assembly:a${k}`;
    ledgerEvent(paths, deps, { id, kind: 'syncnet', status: 'started', assembly: k });
    try { reports = (await deps.engine.scoreAssemblySegments({ config: tool.config, config_path: tool.config_path, assembly: k, video, vocal_audio: vocal, out_dir: join(asmDir(paths, k), 'syncnet'), segments })).map(r => MVSyncNetReport.parse(r)); }
    catch (error) { ledgerEvent(paths, deps, { id, kind: 'syncnet', status: 'finished', outcome: 'tool_error', message: errorText(error) }); throw new MvRefusal('MV_SYNCNET_FAILED', `整片第 ${k} 版的 SyncNet 评分失败：${errorText(error)}`, '工具崩溃或超时：检查 SyncNet 安装后重试。', { assembly: k }); }
    ledgerEvent(paths, deps, { id, kind: 'syncnet', status: 'finished', outcome: 'scored' });
  }
  const aggregate = aggregateSyncNet(reports.map(r => r.verdict));
  writeJsonAtomic(file, { schema: 'mv-syncnet-assembly-v1', assembly: k, aggregate, skipped, reports, measured_at: deps.now() });
  return { assembly: k, reports, aggregate, skipped, reused: false };
}

const view = (r: MVSyncNetReport | null) => r && ({ target: r.target.kind, verdict: r.verdict, av_offset_frames: r.av_offset_frames, lse_c: r.lse_c, lse_d: r.lse_d, face_coverage: r.face_coverage, min_track_frames: r.min_track_frames, timing_certified: r.timing_certified });

export async function runMvSyncnet(flags: Flags, deps: MvDeps): Promise<MvResult> {
  const runRoot = resolve(requireFlag(flags, 'run-root')), paths = runPaths(runRoot);
  const shotId = flagString(flags, 'shot'), version = flagInt(flags, 'version'), assembly = flagInt(flags, 'assembly');
  if (assembly !== undefined ? (shotId !== undefined || version !== undefined) : (shotId === undefined || version === undefined))
    throw new MvRefusal('MV_SYNCNET_TARGET', '二选一：--shot S --version k（镜头版本），或 --assembly k（整片）', '例如 acp mv syncnet --run-root <R> --shot S1 --version 1');
  const state = readState(paths);
  readSourceLock(paths);
  const lock = acquireRunLock(paths, deps);
  try {
    if (assembly !== undefined) {
      const score = await scoreAssembly(deps, paths, assembly), failed = score.reports.filter(r => r.verdict === 'fail');
      return { schema: SCHEMA, ok: failed.length === 0, state: failed.length ? 'syncnet_fail' : state.phase, exit_code: failed.length ? 2 : 0, ...(failed.length ? { code: 'MV_SYNCNET_FAIL', message: `整片第 ${assembly} 版有 ${failed.length} 个口型段 SyncNet 为 fail：${failed.map(r => r.target.shot_id).join('、')}` } : {}),
        target: { kind: 'assembly', assembly }, aggregate: score.aggregate, segments: score.reports.map(r => ({ shot: r.target.shot_id, ...view(r) })), skipped: score.skipped, reused: score.reused,
        next: done({ actor: 'cli', action: 'mv_qc', detail: 'SyncNet 数值只进报告和排名，不写进审查标准。下一步 acp mv qc。' }) };
    }
    const score = await scoreShot(deps, paths, shotId!, version!);
    if (!score.applicable) return { schema: SCHEMA, ok: true, state: state.phase, exit_code: 0, target: { kind: 'shot', shot: shotId, version }, applicable: false, status: 'not_applicable', note: '表演镜头（act）不对口型，不评分',
      next: done({ actor: 'cli', action: 'mv_auto', detail: '继续选择镜头和装配；模型审核可选。' }) };
    const failed = score.status === 'fail', ledger = readShotLedger(paths, shotId!), action = shotNextAction(ledger).action;
    return { schema: SCHEMA, ok: !failed, state: failed ? 'syncnet_fail' : readState(paths).phase, exit_code: failed ? 2 : 0, ...(failed ? { code: 'MV_SYNCNET_FAIL', message: `镜头 ${shotId} 第 ${version} 版 SyncNet 口型时序为 fail（已记入账本，作为返修依据）` } : {}),
      target: { kind: 'shot', shot: shotId, version }, applicable: true, status: score.status, reused: score.reused, raw: view(score.raw), deliver: view(score.deliver), thresholds: score.deliver?.thresholds ?? null, report_path: score.report_path,
      next: done({ actor: 'cli', action: action === 'select' || action === 'done' ? 'mv_auto' : 'mv_status', detail: score.status === 'not_measurable' ? '没有人脸轨道，时序无法测量；保留未测量结论供人工接受。' : '口型时序已记录，继续装配和确定性QC；模型审核可选。' }) };
  } finally { lock.release(); }
}
