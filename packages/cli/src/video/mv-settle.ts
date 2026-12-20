/** Settling and selection shared by the C2 commands: a shot with a decided outcome gets `selected` (passed / best_of) or `blocked`; whole-film assemblies are ranked
 * and one is selected the same way (selectBestOf; there is no cap on films, but only the films of the current cycle compete). Pure bookkeeping over files the CLI already wrote: no network, no model. */
import { existsSync, readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { MVBestOf, MVQCReport, MVReviewReceipt, rankVersions, selectBestOf, shotNextAction, shotRankInputs, versionPasses, type MVRankInput, type MVRankSyncNet, type MVShotLedger } from '@acp/contract/video';

import { readJsonFile, writeJsonAtomic, type Json, type MvDeps } from './mv-core.ts';
import { ledgerEvent, orderedShotIds, readShotLedger, readState, timeline, writeShotLedger, type RunPaths } from './mv-ledger.ts';
import { flowActive, readFlow } from './mv-flow.ts';

export const asmDir = (paths: RunPaths, k: number): string => join(paths.root, 'assembly', `a${k}`);
export const relPath = (paths: RunPaths, file: string): string => relative(paths.root, file).split(sep).join('/');

export interface SettledShot { shot: string; version: number | null; basis: 'passed' | 'best_of' | 'not_reviewed' | 'technical_only' | 'blocked_no_output'; reason: string }

/** Writes `selected` (and best-of.json) for every shot whose next action is `select`, and `blocked` for a shot that ended without any output. */
export function settleShots(paths: RunPaths, deps: MvDeps, successes: Record<string, number>): SettledShot[] {
  const settled: SettledShot[] = [];
  for (const id of orderedShotIds(paths)) {
    const ledger = readShotLedger(paths, id);
    let next = shotNextAction(ledger, { server_video_successes: successes[id] ?? null });
    // A final re-generates exactly the sample the user approved (same seed, prompt and first frame): a new prompt would be a different shot. So a final that is not clean is not
    // sent back for rework; the best of what exists is taken and the user judges the finished MV.
    if (next.action === 'agent_rework' && ledger.stage === 'final' && ledger.versions.length > 0)
      next = { action: 'select', version: selectBestOf({ kind: 'shot', shot_id: id }, shotRankInputs(ledger)).selected_version, basis: 'best_of', reason: 'version_cap' };
    if (next.action === 'select') {
      const best = selectBestOf({ kind: 'shot', shot_id: id }, shotRankInputs(ledger));
      writeJsonAtomic(join(paths.shotDir(id), 'best-of.json'), best.selected_version === next.version && best.basis === next.basis ? best : { ...best, selected_version: next.version, basis: next.basis });
      writeShotLedger(paths, { ...ledger, selected: { version: next.version, basis: next.basis } });
      ledgerEvent(paths, deps, { id: `settle:${id}`, kind: 'shot_settled', status: 'finished', shot: id, version: next.version, basis: next.basis, reason: next.reason });
      timeline(paths, deps, 'generating', 'shot_selected', { shot: id, version: next.version, basis: next.basis, reason: next.reason });
      settled.push({ shot: id, version: next.version, basis: next.basis, reason: next.reason });
    } else if (next.action === 'blocked' && ledger.blocked === null) {
      writeShotLedger(paths, { ...ledger, blocked: 'blocked_no_output' });
      timeline(paths, deps, 'blocked', 'shot_blocked', { shot: id });
      settled.push({ shot: id, version: null, basis: 'blocked_no_output', reason: next.reason });
    }
  }
  return settled;
}

/** The selected version of every shot (null while a shot is not settled). */
export function selectedPicks(paths: RunPaths): Record<string, number | null> {
  return Object.fromEntries(orderedShotIds(paths).map(id => [id, readShotLedger(paths, id).selected?.version ?? null]));
}

/** Versions of a shot that can still compete, best first (the ranking rule of selectBestOf). */
export const rankedVersions = (ledger: MVShotLedger): number[] => rankVersions(shotRankInputs(ledger)).map(item => item.version);

/**
 * The candidate pick sets for a whole film: set 0 = what every shot settled on, then every shot's i-th best version (its worst when it has fewer).
 * Sets equal to an earlier one are dropped, so the film is only re-assembled when the picks actually differ.
 */
const PICK_SET_DEPTH = 3;
export function candidatePickSets(paths: RunPaths): Array<Record<string, number>> {
  const ranked = Object.fromEntries(orderedShotIds(paths).map(id => [id, rankedVersions(readShotLedger(paths, id))]));
  const out: Array<Record<string, number>> = [], seen = new Set<string>();
  const add = (set: Record<string, number>) => { const key = JSON.stringify(Object.entries(set).sort(([a], [b]) => a < b ? -1 : 1)); if (!seen.has(key)) { seen.add(key); out.push(set); } };
  const picks = selectedPicks(paths);
  if (Object.values(picks).every(v => v !== null)) add(picks as Record<string, number>); // set 0: what each shot settled on
  for (let i = 0; i < PICK_SET_DEPTH; i++) {
    const set: Record<string, number> = {};
    for (const [id, versions] of Object.entries(ranked)) if (versions.length) set[id] = versions[Math.min(i, versions.length - 1)]!;
    add(set);
  }
  return out;
}

// ---- assemblies --------------------------------------------------------------------------------------------------------------------

export interface AssemblyRecord {
  /** `final` once every shot had moved to the final stage (absent in records written before the full-MV flow = sample). */
  stage?: 'sample' | 'final';
  schema: 'mv-assembly-record-v1'; assembly: number; purpose: 'technical_rehearsal' | 'release_candidate'; upscale: 'none' | 'local'; plan_version: number; picks: Record<string, number>;
  request: { path: string; sha256: string }; receipt: { path: string; sha256: string };
  outputs: { mv: { path: string; sha256: string }; clean: { path: string; sha256: string } | null; cover: { path: string; sha256: string } };
  verify_cuts: { path: string; ok: boolean }; subtitles: { map_sha256: string; ass_sha256: string }; total_frames: number; created_at: string;
}
export const assemblyRecordFile = (paths: RunPaths, k: number): string => join(asmDir(paths, k), 'assembly.json');
export const readAssemblyRecord = (paths: RunPaths, k: number): AssemblyRecord | null => existsSync(assemblyRecordFile(paths, k)) ? readJsonFile(assemblyRecordFile(paths, k)) : null;
export function listAssemblies(paths: RunPaths): AssemblyRecord[] {
  const root = join(paths.root, 'assembly');
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true }).filter(e => e.isDirectory() && /^a\d+$/.test(e.name)).map(e => Number(e.name.slice(1))).sort((a, b) => a - b)
    .map(k => readAssemblyRecord(paths, k)).filter((r): r is AssemblyRecord => r !== null);
}
export const assemblyReviewReceiptFile = (paths: RunPaths, k: number): string => join(asmDir(paths, k), 'review', 'receipt.json');
export const readAssemblyReview = (paths: RunPaths, k: number): MVReviewReceipt | null => existsSync(assemblyReviewReceiptFile(paths, k)) ? MVReviewReceipt.parse(readJsonFile(assemblyReviewReceiptFile(paths, k))) : null;
export const assemblyQcFile = (paths: RunPaths, k: number): string => join(asmDir(paths, k), 'qc-report.json');
export const readAssemblyQc = (paths: RunPaths, k: number): MVQCReport | null => existsSync(assemblyQcFile(paths, k)) ? MVQCReport.parse(readJsonFile(assemblyQcFile(paths, k))) : null;
export const assemblySyncNetFile = (paths: RunPaths, k: number): string => join(asmDir(paths, k), 'syncnet', 'report.json');

/** One verdict for the lip segments of a film: any fail -> fail, else any grey -> grey, else any pass -> pass. */
export function aggregateSyncNet(verdicts: readonly string[]): MVRankSyncNet {
  const measured = verdicts.filter(v => v === 'pass' || v === 'grey' || v === 'fail');
  if (!verdicts.length) return 'not_applicable';
  if (!measured.length) return 'not_measurable';
  return measured.includes('fail') ? 'fail' : measured.includes('grey') ? 'grey' : 'pass';
}
export function assemblyRankInput(paths: RunPaths, record: AssemblyRecord): MVRankInput | null {
  const review = readAssemblyReview(paths, record.assembly), qc = readAssemblyQc(paths, record.assembly);
  if (!qc || !qc.passed || record.purpose !== 'release_candidate') return null;
  const syncnet = existsSync(assemblySyncNetFile(paths, record.assembly)) ? aggregateSyncNet((readJsonFile(assemblySyncNetFile(paths, record.assembly)).reports as Json[]).map(r => r.verdict)) : (qc.syncnet_segments.length ? aggregateSyncNet(qc.syncnet_segments.map(s => s.verdict)) : 'not_applicable');
  return { version: record.assembly, review: !review ? null : review.status === 'completed' ? { status: 'completed', verdict: review.verdict!, final_fail_checks: review.final_fail_checks ?? 0 } : { status: 'review_unavailable' }, syncnet, consensus_score: review?.consensus_score ?? null };
}

export interface FinalDecision { settled: boolean; selected: number | null; basis: 'passed' | 'best_of' | 'not_reviewed' | 'technical_only' | null; best: MVBestOf | null; candidates: number[]; reason: string }
/**
 * QC is required; absent model reports stay explicitly unreviewed and need human acceptance. Existing reports retain their ranking.
 */
export function decideFinalAssembly(paths: RunPaths): FinalDecision {
  // Only the films of the current cycle compete: a reject (or the move to the final stage) starts a new one (flow.json min_assembly).
  const minAssembly = flowActive(paths) ? readFlow(paths).min_assembly : 1;
  const records = listAssemblies(paths).filter(record => record.assembly >= minAssembly), inputs = records.map(record => assemblyRankInput(paths, record)).filter((input): input is MVRankInput => input !== null);
  const selected = readState(paths).assemblies.selected, bestFile = join(paths.root, 'assembly', 'best-of.json');
  if (selected !== null && existsSync(bestFile)) {
    const best = MVBestOf.parse(readJsonFile(bestFile));
    // The saved choice is evidence the user may already be confirming; a new assembly clears selected.
    if (best.subject.kind === 'assembly' && best.selected_version === selected && inputs.some(input => input.version === selected))
      return { settled: true, selected, basis: best.basis, best, candidates: inputs.map(input => input.version), reason: '保留已选成片及原选择依据，等待原人工最终决定' };
  }
  const pending = records.filter(record => record.purpose === 'release_candidate' && !readAssemblyQc(paths, record.assembly)).map(record => record.assembly);
  if (pending.length) return { settled: false, selected: null, basis: null, best: null, candidates: inputs.map(input => input.version), reason: `第 ${pending.join('、')} 版成片还没有完成 QC` };
  if (!inputs.length) return { settled: false, selected: null, basis: null, best: null, candidates: [], reason: '还没有通过 QC 的成片' };
  const best = selectBestOf({ kind: 'assembly' }, inputs), passing = inputs.filter(versionPasses), candidates = inputs.map(input => input.version);
  if (passing.length) { const top = rankVersions(passing)[0]!.version; return { settled: true, selected: top, basis: 'passed', best: { ...best, selected_version: top, basis: 'passed' }, candidates, reason: '整片审查通过' }; }
  const unreviewed = inputs.filter(input => input.review === null);
  if (unreviewed.length) { const top = rankVersions(unreviewed)[0]!.version; return { settled: true, selected: top, basis: 'not_reviewed', best: { ...best, selected_version: top, basis: 'not_reviewed' }, candidates, reason: '确定性QC通过；模型未审核，等待人工最终接受' }; }
  return { settled: true, selected: best.selected_version, basis: 'technical_only', best: { ...best, basis: 'technical_only' }, candidates, reason: '确定性QC通过；已记录模型意见供人工最终接受，不自动重做' };
}

/** The next film worth assembling: the first candidate pick set that has not been assembled as a release candidate yet in the current cycle (null when the shots offer nothing new). */
export function nextPickSet(paths: RunPaths, _used = 0): Record<string, number> | null {
  const minAssembly = flowActive(paths) ? readFlow(paths).min_assembly : 1;
  const done = new Set(listAssemblies(paths).filter(r => r.purpose === 'release_candidate' && r.assembly >= minAssembly).map(r => JSON.stringify(Object.entries(r.picks).sort(([a], [b]) => a < b ? -1 : 1))));
  return candidatePickSets(paths).find(set => !done.has(JSON.stringify(Object.entries(set).sort(([a], [b]) => a < b ? -1 : 1)))) ?? null;
}
