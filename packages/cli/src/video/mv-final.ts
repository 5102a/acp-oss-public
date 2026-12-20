/** `acp mv final` and `acp mv apply-reject`: the two moves between the stages of a full MV (docs/product-spec.md section 3.5-3.7).
 *
 * `mv final`: after the user approved the sample MV on the page, every shot moves to the final stage by ADOPTING the approved sample: the sample is already generated at the final
 *   quality (~1MP, short side 768), so the approved version stays the shot's selected version, nothing is regenerated and nothing is paid. shots/<S>/final-approval.json records the
 *   user's approval. The final film is then assembled locally (free, deterministic) from those same versions: flow.json min_assembly moves past the sample film so only films
 *   of the final stage compete. A shot in the final stage WITHOUT a selected version (a run whose final was prepared before the sample became the final) still regenerates the
 *   approved sample through `mv prepare` at the size its approval recorded.
 * `mv apply-reject`: the user's 「不认可」 (on the sample MV or on the finished MV) names shots. Each named shot gets a new budget epoch (3 fresh successful versions) and goes
 *   back to the sample stage; the other shots keep their chosen versions. The same run assembles and proposes again, and only the films of the new cycle compete.
 * Neither command pays anything or writes a user decision. */
import { existsSync, readFileSync, renameSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { type MVRunState, type MVShotLedger, type MVSourceLock, type MvRejectReason, type SongMVConfirmation } from '@acp/contract/video';

import { MvRefusal, done, flagString, orNotFound, readJsonFile, requireFlag, writeJsonAtomic, type Flags, type Json, type MvDeps, type MvResult } from './mv-core.ts';
import { acquireRunLock, ledgerEvent, orderedShotIds, readInvalidated, readProject, readShotLedger, readSourceLock, readState, readSubmission, refreshRunState, runPaths, setPhase, timeline, writeShotLedger, writeState, type RunPaths } from './mv-ledger.ts';
import { finalApprovalFile, flowActive, patchFlow, readFinalApproval, readFlow, reportProgress, tagOf, type FinalApproval } from './mv-flow.ts';
import { listAssemblies } from './mv-settle.ts';

const SCHEMA_FINAL = 'mv-final-result-v1', SCHEMA_REJECT = 'mv-apply-reject-result-v1';

function archiveVersions(paths: RunPaths, deps: MvDeps, ledger: MVShotLedger, planVersion: number, reason: string): void {
  if (!ledger.versions.length) return;
  const archived = readInvalidated(paths, ledger.shot_id);
  for (const version of ledger.versions) archived.push({ version, plan_version: planVersion, reason, invalidated_at: deps.now() });
  writeJsonAtomic(paths.invalidated(ledger.shot_id), archived);
}
const settledAttempt = (status: string): boolean => status === 'failed' || status === 'succeeded';

// ---- apply-reject ---------------------------------------------------------------------------------------------------------------------------------------
export interface RejectRecord { key: string; source: 'sample' | 'mv'; confirmation_id: string; shots: string[]; reasons: MvRejectReason[]; note: string | null; at: string }
/** MV bytes this run itself assembled: a decision on anything else (an older run of the same song) is not this run's to apply. */
const ownMvShas = (paths: RunPaths): Set<string> => new Set(listAssemblies(paths).map(record => record.outputs.mv.sha256));

/** The user's rejects (newest last) on this run's films that have not been applied yet. Reads only. */
export async function collectRejects(deps: MvDeps, paths: RunPaths, state: MVRunState, lock: MVSourceLock): Promise<RejectRecord[]> {
  const applied = new Set(readFlow(paths).applied_rejects), own = ownMvShas(paths), found: RejectRecord[] = [];
  const sample = await orNotFound(deps.api.video.mvSample(state.song_id, tagOf(state)));
  const sampleReject = sample?.confirmation;
  if (sample && sampleReject?.decision === 'reject' && own.has(sample.mv_sha256)) found.push({ key: `sample:${sampleReject.confirmation_id}`, source: 'sample', confirmation_id: sampleReject.confirmation_id, shots: sampleReject.rejected_shots ?? [], reasons: sampleReject.reasons ?? [], note: sampleReject.note ?? null, at: sampleReject.created_at });
  for (const record of await deps.api.video.listMVConfirmations(state.song_id))
    if (record.decision === 'reject' && record.aspect === state.aspect_ratio && record.version_id === lock.version_id && own.has(record.mv_sha256))
      found.push({ key: `mv:${record.confirmation_id}`, source: 'mv', confirmation_id: record.confirmation_id, shots: record.rejected_shots, reasons: record.reasons, note: record.note, at: record.created_at });
  return found.filter(record => !applied.has(record.key)).sort((a, b) => a.at < b.at ? -1 : a.at > b.at ? 1 : 0);
}

/** Opens a user_reject epoch on every named shot of the plan; returns the shots it opened and the names it could not use. */
export function applyReject(paths: RunPaths, deps: MvDeps, record: RejectRecord): { opened: string[]; unknown: string[] } {
  const known = orderedShotIds(paths), unknown = record.shots.filter(id => !known.includes(id)), named = record.shots.filter(id => known.includes(id)), opened: string[] = [];
  const planVersion = readState(paths).plan?.version ?? 1;
  // Every named shot is checked before any is changed: a busy shot stops the whole click and nothing was touched.
  for (const id of named) {
    const busy = readShotLedger(paths, id).attempts.find(attempt => !settledAttempt(attempt.status) || attempt.fetch === 'pending' && attempt.status === 'succeeded');
    if (busy) throw new MvRefusal('MV_REJECT_SHOT_BUSY', `镜头 ${id} 的第 ${busy.attempt} 次还在进行或未取回（${busy.status}），现在不能按你的不认可重开额度`, '先 acp mv resume / acp mv fetch / acp mv reconcile 让它收尾，再重跑 acp mv apply-reject。', { shot: id, attempt: busy.attempt });
  }
  for (const id of named) {
    const ledger = readShotLedger(paths, id);
    archiveVersions(paths, deps, ledger, planVersion, `用户不认可（${record.source === 'sample' ? '样片' : '成片'}）：镜头 ${id} 重开 3 次额度`);
    const approval = finalApprovalFile(paths, id);
    if (existsSync(approval)) renameSync(approval, join(paths.shotDir(id), `final-approval.rejected-${record.confirmation_id}.json`));
    writeShotLedger(paths, { ...ledger, stage: 'sample', versions: [], selected: null, blocked: null, sample_selected: null, epoch_from_attempt: ledger.attempts.length,
      epoch: { reason: 'user_reject', reasons: record.reasons, note: record.note, confirmation_id: record.confirmation_id, opened_at: deps.now() } });
    ledgerEvent(paths, deps, { id: `reject:${record.key}:${id}`, kind: 'user_reject', status: 'finished', shot: id, source: record.source, confirmation_id: record.confirmation_id, reasons: record.reasons });
    opened.push(id);
  }
  return { opened, unknown };
}

export async function runMvApplyReject(flags: Flags, deps: MvDeps): Promise<MvResult> {
  const runRoot = resolve(requireFlag(flags, 'run-root')), paths = runPaths(runRoot), dryRun = flags['dry-run'] === true;
  const state = readState(paths), lock = readSourceLock(paths);
  if (!flowActive(paths)) return { schema: SCHEMA_REJECT, ok: true, state: state.phase, exit_code: 0, applied: [], note: '这次运行不是完整 MV 流程（没有 flow.json），没有按镜头不认可的记录', next: done({ actor: 'cli', action: 'mv_status', detail: 'acp mv status' }) };
  const pending = await collectRejects(deps, paths, state, lock);
  if (!pending.length) return { schema: SCHEMA_REJECT, ok: true, state: state.phase, exit_code: 0, applied: [], pending: 0, note: '没有未处理的不认可记录', next: done({ actor: 'cli', action: 'mv_auto', detail: '没有需要返修的镜头：acp mv auto 继续。' }) };
  if (dryRun) return { schema: SCHEMA_REJECT, ok: true, state: 'dry_run', dry_run: true, exit_code: 0, would_apply: pending, writes: 'none', next: done({ actor: 'cli', action: 'rerun_without_dry_run', detail: '确认后去掉 --dry-run：点名的镜头各获得 3 次新额度并回到样片阶段。' }) };
  const runLock = acquireRunLock(paths, deps);
  try {
    const applied: Json[] = [];
    for (const record of pending) {
      const result = applyReject(paths, deps, record);
      patchFlow(paths, { applied_rejects: [...readFlow(paths).applied_rejects, record.key], min_assembly: readState(paths).assemblies.count + 1, sample: null });
      applied.push({ key: record.key, source: record.source, shots: result.opened, ignored_unknown_shots: result.unknown, reasons: record.reasons, note: record.note });
    }
    writeState(paths, deps, readState(paths), { assemblies: { count: readState(paths).assemblies.count, selected: null } });
    const after = setPhase(paths, deps, readState(paths), 'rework_needed', { blocked_reason: null }, 'user_reject_applied');
    timeline(paths, deps, after.phase, 'user_reject_applied', { applied: applied.map(item => item.key) });
    refreshRunState(paths, deps, readState(paths));
    await reportProgress(deps, paths, readState(paths), readProject(paths), 'rework_after_reject', `按你点名的镜头返修：${applied.flatMap(item => item.shots as string[]).join('、')}`);
    const shots = [...new Set(applied.flatMap(item => item.shots as string[]))];
    return { schema: SCHEMA_REJECT, ok: true, state: readState(paths).phase, exit_code: 0, applied, shots, next: { actor: 'agent', action: 'mv_rework', detail: `镜头 ${shots.join('、')} 各有 3 次新额度：按你的原因（${[...new Set(pending.flatMap(item => item.reasons))].join('、') || '见备注'}${pending.at(-1)?.note ? `；备注：${pending.at(-1)!.note}` : ''}）为每个镜头写新提示词或换首帧，acp mv rework --run-root <R> --shot <S> --prompt-file …，然后 acp mv auto 继续。` } };
  } finally { runLock.release(); }
}

// ---- final ------------------------------------------------------------------------------------------------------------------------------------------------
/** The sample version the user approved for `shotId`: the version the Runtime registered as the shot's sample (`approved`), else the ledger's selection. It must exist in the ledger with the bytes the user watched. */
function approvedVersion(ledger: MVShotLedger, shotId: string, approved?: { version: number; sha256: string }): MVShotLedger['versions'][number] {
  const wanted = approved?.version ?? ledger.selected?.version;
  if (wanted === undefined) throw new MvRefusal('MV_FINAL_SHOT_NOT_SETTLED', `镜头 ${shotId} 的样片还没有选定版本，不能定为成片`, '先让样片阶段收敛（acp mv status）。', { shot: shotId });
  const version = ledger.versions.find(item => item.version === wanted);
  if (!version) throw new MvRefusal('MV_FINAL_SAMPLE_MISSING', `镜头 ${shotId} 你认可的样片版本 ${wanted} 已不在账本里`, '重新 acp mv sample 登记当前样片，等用户再确认。', { shot: shotId, version: wanted });
  if (approved && version.raw_sha256 !== approved.sha256) throw new MvRefusal('MV_FINAL_SAMPLE_MISMATCH', `镜头 ${shotId} 的样片版本 ${wanted} 与页面登记、你认可的样片字节不同`, '不要手工改版本目录；重新 acp mv sample 登记当前样片，等用户再确认。', { shot: shotId, version: wanted });
  return version;
}

/** Moves one approved shot to the final stage by adopting its approved sample as the final (no regeneration, no payment). Idempotent: a shot that is already final is left alone. */
export function startFinalStage(paths: RunPaths, deps: MvDeps, shotId: string, approvalId: string, confirmationId: string, size: { width: number; height: number }, approved?: { version: number; sha256: string }): 'started' | 'already_final' {
  const ledger = readShotLedger(paths, shotId);
  if (ledger.stage === 'final') return 'already_final';
  const selected = approvedVersion(ledger, shotId, approved), attempt = readSubmission(paths, shotId, selected.attempt);
  const manifestFile = join(paths.refs, 'manifest.json'), manifest: Json = existsSync(manifestFile) ? readJsonFile(manifestFile) : {};
  const promptOverridden = Boolean(attempt.overrides?.prompt_sha256), keyframeOverridden = Boolean(attempt.overrides?.keyframe_sha256);
  const keyframeFile: string | null = keyframeOverridden ? (manifest[`stage_${shotId}_a${selected.attempt}`]?.source?.supplied_file as string | undefined) ?? null : null;
  // The record of what the approved sample was made from (nothing is regenerated from it, but the page, `mv confirm` and a later sample registration read the approval from it).
  const approval: FinalApproval = { schema: 'mv-final-approval-v1', shot_id: shotId, approval_id: approvalId, confirmation_id: confirmationId, final_width: size.width, final_height: size.height, sample_version: selected.version, sample_attempt: selected.attempt,
    sample_seed: attempt.seed, prompt_file: promptOverridden ? join(paths.attemptDir(shotId, selected.attempt), attempt.overrides?.prompt_enhancement_id ? 'prompt.enhanced.txt' : 'prompt.txt') : null, keyframe_file: keyframeFile, created_at: deps.now() };
  writeJsonAtomic(finalApprovalFile(paths, shotId), approval);
  // The approved version stays the shot's selected version (a --pick that differed from the ledger's choice keeps the user's pick, with the technical basis).
  const basis = ledger.selected?.version === selected.version ? ledger.selected.basis : 'technical_only' as const;
  writeShotLedger(paths, { ...ledger, stage: 'final', selected: { version: selected.version, basis }, blocked: null, epoch_from_attempt: ledger.attempts.length,
    epoch: { reason: 'final_stage', reasons: [], note: null, confirmation_id: confirmationId, opened_at: deps.now() },
    sample_selected: { version: selected.version, raw_sha256: selected.raw_sha256, deliver_sha256: selected.deliver_sha256, approval_id: approvalId } });
  ledgerEvent(paths, deps, { id: `final:${shotId}`, kind: 'final_stage', status: 'finished', shot: shotId, sample_version: selected.version, approval_id: approvalId, size, adopted: true });
  return 'started';
}

export async function runMvFinal(flags: Flags, deps: MvDeps): Promise<MvResult> {
  const runRoot = resolve(requireFlag(flags, 'run-root')), paths = runPaths(runRoot), dryRun = flags['dry-run'] === true, only = flagString(flags, 'shots')?.split(',').map(s => s.trim()).filter(Boolean);
  const state = readState(paths);
  if (!flowActive(paths)) throw new MvRefusal('MV_NOT_FULL_FLOW', '这次运行不是完整 MV 流程（没有 flow.json），没有样片/成片两个阶段', '用 acp mv plan 冻结方案后再走完整流程。');
  const sample = await orNotFound(deps.api.video.mvSample(state.song_id, tagOf(state)));
  if (!sample) throw new MvRefusal('MV_SAMPLE_MISSING', '还没有把样片交给页面', '先 acp mv sample 登记样片，等用户确认。', {}, 'refused', { actor: 'cli', action: 'mv_sample', detail: 'acp mv sample --run-root <R>' });
  if (!sample.current && sample.confirmation?.decision !== 'reject') throw new MvRefusal('MV_SAMPLE_STALE', '当前样片已有镜头返修，不能定为成片', '沿原镜头任务继续，重新装配并登记新样片后再确认。');
  const confirmation = sample.confirmation;
  if (!confirmation) return { schema: SCHEMA_FINAL, ok: true, state: 'awaiting_sample_confirmation', exit_code: 21, sample: { sample_id: sample.sample_id, assembly: sample.assembly }, next: { actor: 'user', action: 'confirm_sample_on_page', detail: '请用户在 MV 页面观看样片 MV，点「确认样片」或「不认可」（不认可要点名镜头）。确认后重跑 acp mv final（或 acp mv auto）。' } };
  if (confirmation.decision === 'reject') throw new MvRefusal('MV_SAMPLE_REJECTED', `用户不认可样片：镜头 ${(confirmation.rejected_shots as string[]).join('、')}`, '先 acp mv apply-reject：点名的镜头各获得 3 次新额度，其余镜头保留。', { shots: confirmation.rejected_shots, reasons: confirmation.reasons, note: confirmation.note }, 'user_rejected', { actor: 'cli', action: 'mv_apply_reject', detail: 'acp mv apply-reject --run-root <R>' });
  const approvals = new Map<string, Json>((confirmation.approvals as Json[]).map(item => [item.shot_id, item]));
  const ids = orderedShotIds(paths).filter(id => !only || only.includes(id)), todo = ids.filter(id => readShotLedger(paths, id).stage === 'sample');
  const missing = todo.filter(id => !approvals.has(id));
  if (missing.length) throw new MvRefusal('MV_FINAL_NO_APPROVAL', `镜头 ${missing.join('、')} 没有对应的样片认可记录（样片登记之后又换了版本？）`, '重新 acp mv sample 登记当前样片，等用户再确认。', { shots: missing });
  // What the user approved per shot is what the Runtime registered as the sample; that exact version (bytes included) becomes the final. Every shot is checked before any is changed.
  const registered = new Map<string, { version: number; sha256: string }>(((sample.shots ?? []) as Json[]).map(item => [String(item.shot_id), { version: Number(item.version), sha256: String(item.sample_sha256) }]));
  for (const id of todo) approvedVersion(readShotLedger(paths, id), id, registered.get(id));
  if (dryRun) return { schema: SCHEMA_FINAL, ok: true, state: 'dry_run', dry_run: true, exit_code: 0, would_start: todo.map(id => ({ shot: id, approval_id: approvals.get(id)!.approval_id, size: `${approvals.get(id)!.final_width}x${approvals.get(id)!.final_height}`, adopts_sample_version: registered.get(id)?.version ?? readShotLedger(paths, id).selected?.version ?? null })), already_final: ids.filter(id => !todo.includes(id)), final_estimate: sample.final_estimate, writes: 'none',
    next: done({ actor: 'cli', action: 'rerun_without_dry_run', detail: '确认后去掉 --dry-run：这些镜头把你认可的样片定为成片（不重新生成，不付费）。' }) };
  const runLock = acquireRunLock(paths, deps);
  try {
    const started: Json[] = [];
    for (const id of todo) { const item = approvals.get(id)!; startFinalStage(paths, deps, id, item.approval_id, confirmation.confirmation_id, { width: item.final_width, height: item.final_height }, registered.get(id)); started.push({ shot: id, approval_id: item.approval_id, size: `${item.final_width}x${item.final_height}`, adopted: true, sample_version: readShotLedger(paths, id).selected?.version ?? null }); }
    // Only films of the final stage compete from here on: the sample film (and anything before it) is out; the next assemble builds the final film from the adopted versions.
    if (todo.length) { patchFlow(paths, { min_assembly: readState(paths).assemblies.count + 1 }); writeState(paths, deps, readState(paths), { assemblies: { count: readState(paths).assemblies.count, selected: null } }); }
    const after = setPhase(paths, deps, readState(paths), 'shots_settled', { blocked_reason: null }, 'final_stage');
    timeline(paths, deps, after.phase, 'final_stage', { shots: todo, adopted: true });
    refreshRunState(paths, deps, readState(paths));
    await reportProgress(deps, paths, readState(paths), readProject(paths), 'final_generation', todo.length ? `样片定为成片：${todo.length} 个镜头（不重新生成）` : '');
    return { schema: SCHEMA_FINAL, ok: true, state: readState(paths).phase, exit_code: 0, started, already_final: ids.filter(id => !todo.includes(id)), final_estimate: sample.final_estimate,
      next: done(todo.length ? { actor: 'cli', action: 'mv_assemble', detail: `${todo.length} 个镜头已把你认可的样片定为成片（不重新生成，不额外付费）：acp mv subtitles（已有则跳过）、acp mv assemble 用这些版本组装成片，再 acp mv qc、acp mv propose（或直接 acp mv auto）。` }
        : { actor: 'cli', action: 'mv_status', detail: '所有镜头都已在成片阶段。' }) };
  } finally { runLock.release(); }
}
