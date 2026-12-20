/** `acp mv status`: read-only summary of a run. It writes no file and sends no write request (GET only).
 * Real signals only: mv-state, shot ledgers, the live graph jobs, the server's paid caps and the run.lock holder. Nothing here is estimated; if a figure ever were, it would carry estimated:true. */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { MV_CAPS, MV_STALL_MINUTES, MVRunStatus, deriveShotState, shotNextAction, type MVShotLedger, type MVShotNextAction, type MvStoryboardEdits } from '@acp/contract/video';

import { needsReadOnlyReconcile, submissionUnknown } from '../run-outcome.ts';
import { MvRefusal, errorStatus, errorText, flagInt, flagString, orNotFound, providerTasksCommand, requireFlag, sha256Hex, type Flags, type Json, type MvDeps, type MvExit, type MvNext, type MvResult } from './mv-core.ts';
import { editsNext, editsSummary } from './mv-edits.ts';
import { serverVideoSuccesses } from './mv-gate.ts';
import { fetchRunCaps, flowActive, flowMvType, readFlow, shotTargetKey, tagOf } from './mv-flow.ts';
import { inspectRunLock, latestLedgerStatus, orderedShotIds, readLedgerEvents, readProject, readShotLedger, readState, runPaths, type RunPaths } from './mv-ledger.ts';
import { computeSlots } from './mv-resume.ts';
import { readRequestedTarget } from './mv-target.ts';

const SCHEMA = 'mv-status-v1';
type Alert = { kind: 'provider_stalled' | 'driver_dead' | 'downstream_not_connected' | 'reconcile_required' | 'source_changed' | 'cap_exhausted'; message: string };
const minutesSince = (deps: MvDeps, iso: string | null | undefined): number | null => { const t = iso ? Date.parse(iso) : NaN; return Number.isFinite(t) ? (Date.parse(deps.now()) - t) / 60000 : null; };

export interface Snapshot { result: MvResult; signature: string }

/** Where the run's shots execute and how they are submitted (frozen by the first prepare); null before it. A local run says so and that it costs nothing. */
const routeOf = (project: ReturnType<typeof readProject>): Json | null => {
  const workflow = project.workflow;
  if (!workflow) return null;
  return { target: workflow.site, mode: workflow.submit_mode === 'inline' ? 'inline' : 'saved_id', ...(workflow.inline ? { binding_id: workflow.inline.binding_id, probe: workflow.inline.probe === true } : {}), ...(workflow.site === 'local' ? { paid: false } : {}) };
};

/** One read-only look. Every network call is a GET. */
export async function statusSnapshot(deps: MvDeps, paths: RunPaths, flags: Flags): Promise<Snapshot> {
  const state = readState(paths), project = readProject(paths), ids = orderedShotIds(paths);
  const caps = ids.length ? await fetchRunCaps(deps, paths, state, project.project_id, ids) : { available: false, byShot: {} };
  const successes = serverVideoSuccesses(caps), lock = inspectRunLock(paths, deps);
  const alerts: Alert[] = [], shots: Json[] = [], jobs: Json[] = [], readOnly: string[] = [];
  let spent = 0, ownActive = 0, unknownCount = 0, blockedCount = 0, inProgress = 0, settled = 0;
  const actions = new Set<string>();
  for (const id of ids) {
    const ledger: MVShotLedger = readShotLedger(paths, id);
    const next: MVShotNextAction = shotNextAction(ledger, { server_video_successes: successes[id] ?? null });
    let jobStatus: string | null = null, jobUpdated: string | null = null, jobId: string | null = null;
    const live = ledger.attempts.find(a => a.status === 'submitted' && a.job_id);
    if (live) {
      jobId = live.job_id;
      try {
        const job = await deps.api.getGraphJob(live.job_id!);
        jobStatus = job.status; jobUpdated = job.updated_at ?? null; ownActive += ['queued', 'running', 'reconciling'].includes(job.status) ? 1 : 0;
        jobs.push({ shot: id, attempt: live.attempt, job_id: job.job_id, status: job.status, updated_at: job.updated_at ?? null, finished_at: job.finished_at ?? null });
        if (needsReadOnlyReconcile(job)) {
          // `reconciling` without a task id, or a cloud observation that ran out: the Runtime will not settle it; a read-only reconcile is the way forward (never a new submission).
          const command = providerTasksCommand(job.job_id, flags);
          readOnly.push(command);
          alerts.push({ kind: 'reconcile_required', message: `镜头 ${id} 的任务 ${job.job_id} ${submissionUnknown(job) ? '的外部提交没有拿到任务号（PROVIDER_SUBMISSION_UNKNOWN），Runtime 没有任务号可接回' : '的云端任务查询中断，已停止自动查询（PROVIDER_OBSERVATION_EXHAUSTED）'}：先只读 ${command}，再 acp mv reconcile；不要重新提交` });
        } else if (['queued', 'running', 'reconciling'].includes(job.status)) {
          const idle = minutesSince(deps, job.updated_at);
          if (idle !== null && idle >= MV_STALL_MINUTES) alerts.push({ kind: 'provider_stalled', message: `镜头 ${id} 的任务 ${job.job_id} 已 ${Math.floor(idle)} 分钟没有更新（超过 ${MV_STALL_MINUTES} 分钟）` });
        } else if (['succeeded', 'failed', 'canceled'].includes(job.status)) {
          alerts.push({ kind: 'downstream_not_connected', message: `镜头 ${id} 的任务 ${job.job_id} 在 Runtime 里已 ${job.status}，但账本还停在 submitted：运行 acp mv resume 接上下一步` });
        }
      } catch (error) {
        if (errorStatus(error) === 404) alerts.push({ kind: 'reconcile_required', message: `镜头 ${id} 的任务 ${live.job_id} 在 Runtime 里查不到：运行 acp mv reconcile` });
        else throw error;
      }
    }
    const pendingFetch = ledger.attempts.find(a => a.status === 'succeeded' && a.fetch === 'pending');
    if (pendingFetch && !(lock.held && lock.alive)) alerts.push({ kind: 'downstream_not_connected', message: `镜头 ${id} 第 ${pendingFetch.attempt} 次的任务已成功，但产出还没有取回，也没有进程在驱动：运行 acp mv fetch 或 acp mv resume` });
    if (next.action === 'reconcile') { unknownCount += 1; alerts.push({ kind: 'reconcile_required', message: `镜头 ${id} 第 ${next.attempt} 次的提交结果未知，已冻结：acp mv reconcile --shot ${id}` }); }
    if (next.action === 'blocked') blockedCount += 1;
    actions.add(next.action);
    if (['poll', 'submit', 'fetch'].includes(next.action)) inProgress += 1;
    if (next.action === 'done') settled += 1;
    const cap = caps.byShot[id];
    if (cap && cap.limit !== null && cap.used >= cap.limit && next.action !== 'done') alerts.push({ kind: 'cap_exhausted', message: `镜头 ${id} 的服务端成功版本已用满（${cap.used}/${cap.limit}）：不会再提交，从已有版本取最佳` });
    spent += cap?.used ?? 0;
    shots.push({ shot_id: id, state: next.action === 'blocked' ? 'blocked_no_output' : deriveShotState(ledger), versions: ledger.versions.length, selected_version: ledger.selected?.version ?? null, next_action: next.action,
      attempts: ledger.attempts.map(a => ({ attempt: a.attempt, status: a.status, fetch: a.fetch, job_id: a.job_id, version: a.version, failure: a.failure })), job_status: jobStatus, job_updated_at: jobUpdated, job_id: jobId,
      server_cap: cap ? { used: cap.used, in_flight: cap.in_flight, limit: cap.limit, failure_streak: cap.failure_streak, failure_safety_stop: cap.failure_safety_stop, mode: cap.mode } : null });
  }
  if (lock.held && lock.alive === false && (inProgress > 0 || ids.some(id => readShotLedger(paths, id).attempts.some(a => ['submitted', 'authorized'].includes(a.status)))))
    alerts.push({ kind: 'driver_dead', message: `run.lock 的持有进程 ${lock.pid} 已不存在，但还有进行中的镜头：重新运行 acp mv resume（锁会被自动接管）` });
  if (existsSync(paths.sourceLock) && state.source_lock_sha256 && sha256Hex(readFileSync(paths.sourceLock)) !== state.source_lock_sha256)
    alerts.push({ kind: 'source_changed', message: 'source-lock.json 与运行状态里记录的 SHA 不一致：源已变化，不要继续付费，新开一次 MV 运行' });
  for (const entry of readLedgerEvents(paths)) { if (entry.status === 'unknown' && latestLedgerStatus(paths, entry.id)?.status === 'unknown' && !alerts.some(a => a.message.includes(entry.id))) alerts.push({ kind: 'reconcile_required', message: `账本里 ${entry.id}（${entry.kind}）的结果未知：acp mv reconcile` }); }
  const uniqueAlerts = alerts.filter((alert, index) => alerts.findIndex(other => other.message === alert.message) === index);

  const slots = ids.length ? await computeSlots(deps, flags, ownActive) : null;
  // The user's pending page edits of the storyboard (best effort: status still works when the Runtime cannot say, and a run before the storyboard flow has none).
  let edits: MvStoryboardEdits | null = null;
  if (flowActive(paths) && state.aspect_ratio) { try { const board = await orNotFound(deps.api.video.mvStoryboard(state.song_id, tagOf(state))); edits = board?.edits?.status === 'pending' ? board.edits : null; } catch { edits = null; } }
  const exit: MvExit = uniqueAlerts.some(a => a.kind === 'reconcile_required') || unknownCount ? 25 : blockedCount ? 2 : state.phase === 'awaiting_human_confirmation' ? 21 : inProgress ? 24 : 0;
  const next: MvNext = exit === 25 ? { actor: 'agent', action: 'mv_reconcile', detail: readOnly.length ? `有结果未知的任务：先只读 ${readOnly[0]}，再运行 acp mv reconcile（绝不重提）。` : '有结果未知的提交或审查：运行 acp mv reconcile（绝不重提）。', ...(readOnly.length ? { command: readOnly[0] } : {}) }
    : exit === 2 ? { actor: 'agent', action: 'investigate', detail: state.blocked_reason ?? '有镜头没有产出且安全阀已触发：由用户决定是否继续。' }
    : exit === 24 ? { actor: 'cli', action: 'mv_resume', detail: '运行 acp mv resume --until-change 推进并等变化。' }
    : exit === 21 ? { actor: 'user', action: 'await_human_confirmation', detail: 'MV 已提交页面等用户确认：不要代替用户确认。' }
    : edits ? editsNext(edits)
    : actions.has('authorize') ? { actor: 'cli', action: 'mv_confirm', detail: '有已准备但未授权的镜头：先 acp mv confirm --dry-run 看报价，再 acp mv confirm（默认按常设授权）。' }
    : actions.has('prepare_node') || actions.has('prepare_keyframe') ? { actor: 'cli', action: 'mv_prepare', detail: '有镜头需要准备下一次提交：acp mv prepare。' }
    : state.phase === 'rework_needed' || actions.has('agent_rework') ? { actor: 'agent', action: 'agent_rework', detail: '有镜头需要新提示词、首帧或种子。' }
    : actions.has('syncnet') ? { actor: 'cli', action: 'mv_syncnet', detail: '产出已取回：运行 acp mv syncnet 核验口型时序。' }
    : actions.has('select') ? { actor: 'cli', action: 'mv_auto', detail: '已有可用镜头：acp mv auto 继续装配；模型未审核不记为通过。' }
    : state.phase === 'shots_settled' ? { actor: 'cli', action: 'mv_subtitles', detail: '所有镜头已结算：后续是 acp mv subtitles、acp mv assemble、acp mv qc、acp mv propose，等待人工最终接受。' }
    : { actor: 'none', action: 'none', detail: null };
  const capsOut = Object.fromEntries(Object.entries(caps.byShot).filter(([, c]) => c.limit !== null).map(([shot, c]) => [shotTargetKey(state, shot, readShotLedger(paths, shot).stage), { used: c.used, cap: c.limit as number }]));
  const runStatus = MVRunStatus.safeParse({ schema: 'mv-run-status-v1', phase: state.phase, exit_code: exit, next: { actor: next.actor, action: next.action, detail: next.detail }, shots: shots.map(s => ({ shot_id: s.shot_id, state: s.state, versions: s.versions, selected_version: s.selected_version, next_action: s.next_action })),
    alerts: uniqueAlerts, caps: capsOut, spend_coins: null });
  // `requested_target`: the machine the caller asked for before the first prepare pinned the run (`mv auto --site local`); until then `route` is null and the cost estimate on the page is a cloud site's.
  const flow = readFlow(paths), result: MvResult = { schema: SCHEMA, ok: true, state: state.phase, exit_code: exit, run_tag: state.run_tag, route: routeOf(project), requested_target: readRequestedTarget(paths), song_id: state.song_id, aspect_ratio: state.aspect_ratio, scope: state.scope, plan: state.plan, ...(flowActive(paths) ? { mv_type: flowMvType(flow) } : {}), ...(flow.scene_only ? { scene_only: true } : {}), ...(edits ? { storyboard_edits: editsSummary(edits) } : {}), blocked_reason: state.blocked_reason,
    shots, jobs, alerts: uniqueAlerts, caps: capsOut, caps_available: caps.available, slots,
    lock: { held: lock.held, pid: lock.pid, alive: lock.alive, at: lock.at },
    progress: { shots_total: ids.length, shots_settled: settled, jobs_in_flight: ownActive },
    spend: { coins: null, successful_versions_counted_by_server: spent, note: 'Runtime 不通过 HTTP 暴露 RunningHub 金额；只报服务端计数的成功版本数，不做估算' }, estimated: false,
    run_status: runStatus.success ? runStatus.data : null, stall_minutes: MV_STALL_MINUTES, limits: { max_successful_versions_per_shot: MV_CAPS.shot_video_successful_versions }, checked_at: deps.now(), next };
  const signature = createHash('sha256').update(JSON.stringify({ phase: state.phase, shots: shots.map(s => [s.shot_id, s.next_action, s.job_status, s.versions, s.attempts.map((a: Json) => `${a.attempt}:${a.status}:${a.fetch}`)]), alerts: uniqueAlerts.map(a => a.kind + a.message), edits: edits ? [edits.edits_id, edits.updated_at] : null })).digest('hex');
  return { result, signature };
}

const brief = (snap: Snapshot, n: number, deps: MvDeps) => ({ at: deps.now(), event: 'status', n, phase: snap.result.state, exit_code: snap.result.exit_code,
  shots: Object.fromEntries((snap.result.shots as Json[]).map(s => [s.shot_id, { next: s.next_action, job: s.job_status, versions: s.versions }])), alerts: (snap.result.alerts as Alert[]).map(a => a.kind) });

export async function runMvStatus(flags: Flags, deps: MvDeps): Promise<MvResult> {
  const runRoot = resolve(requireFlag(flags, 'run-root')), paths = runPaths(runRoot);
  const watch = flags.watch === true, untilChange = flags['until-change'] === true, maxMinutes = flagInt(flags, 'max-minutes');
  const intervalText = flagString(flags, 'interval'), interval = intervalText === undefined ? 15 : Number(intervalText);
  if (!Number.isFinite(interval) || interval < 0) throw new MvRefusal('MV_INTERVAL', `--interval 必须是非负数（秒），收到 ${intervalText}`, '例如 --interval 15。');
  if (maxMinutes !== undefined && (!Number.isFinite(maxMinutes) || maxMinutes < 1)) throw new MvRefusal('MV_MAX_MINUTES', '--max-minutes 必须是正整数', '例如 --max-minutes 20。');
  let snap = await statusSnapshot(deps, paths, flags);
  if (!watch && !untilChange && maxMinutes === undefined) return snap.result;
  const deadline = Date.parse(deps.now()) + (maxMinutes ?? 20) * 60_000, first = snap.signature;
  let n = 1;
  deps.emit(brief(snap, n, deps));
  for (;;) {
    const timedOut = Date.parse(deps.now()) >= deadline;
    const settled = snap.result.exit_code !== 24;
    if (timedOut || settled || (untilChange && snap.signature !== first) || (snap.result.alerts as Alert[]).length) return { ...snap.result, polls: n, changed: snap.signature !== first, timed_out: timedOut && !settled, streaming: true };
    await deps.sleep(interval * 1000);
    try { snap = await statusSnapshot(deps, paths, flags); } catch (error) { throw new MvRefusal('MV_STATUS_FAILED', `读取状态失败：${errorText(error)}`, '检查 Runtime 是否在线。', {}, 'refused'); }
    n += 1; deps.emit(brief(snap, n, deps));
  }
}
