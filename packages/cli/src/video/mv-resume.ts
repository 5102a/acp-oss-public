/** `acp mv resume`: drives the authorized attempts. submit (idempotent key, into the durable Runtime queue) -> poll the job -> fetch.
 * Never resubmits: the same idempotency key replays the same job, an unknown outcome freezes the shot (exit 25) until `mv reconcile`.
 * With --until-change / --max-minutes it polls: one NDJSON line per poll on stdout, returns on the first change, on an alert, or when time is up. */
import { resolve } from 'node:path';
import { MV_CAPS, MV_STALL_MINUTES, shotNextAction, type MVShotLedger, type MVShotNextAction } from '@acp/contract/video';

import { EXHAUSTED_NOTE, OBSERVATION_EXHAUSTED_CODE, submissionUnknown } from '../run-outcome.ts';
import { MvRefusal, done, errorCode, errorStatus, errorText, flagInt, flagString, isTransportError, mvRefusalExitCode, providerTasksCommand, requireFlag, type Flags, type Json, type MvDeps, type MvNext, type MvResult, type MvExit } from './mv-core.ts';
import { fetchAttempt } from './mv-fetch.ts';
import { paidDenialCode, serverVideoSuccesses, type ShotCaps } from './mv-gate.ts';
import { fetchRunCaps,flowActive } from './mv-flow.ts';
import {routePendingMv} from './mv-cloud-queue.ts';
import { classifyLocalJob } from './mv-local-outcome.ts';
import { runIsLocal } from './mv-target.ts';
import { acquireRunLock, ledgerEvent, orderedShotIds, readProject, readShotLedger, readState, readSubmission, refreshRunState, runPaths, setPhase, writeShotLedger, writeSubmission, type RunPaths } from './mv-ledger.ts';

const SCHEMA = 'mv-resume-result-v1';
const ONE_ATTEMPT_ACTIONS = new Set(['poll', 'submit', 'fetch']);

// ---- slots ---------------------------------------------------------------------------------------------------------------------------------------------------------
export interface Slots { max_active: number; max_active_source: string; active_total: number | null; active_source: string; own_active: number; free: number }
/** Kept for CLI compatibility; admission belongs to the shared Runtime queue. */
export function maxActive(_deps: MvDeps, flags: Flags): { value: number; source: string } {
  const flagged = flagInt(flags, 'max-active');
  if (flags['max-active'] !== undefined && (flagged === undefined || !Number.isInteger(flagged) || flagged < 1)) throw new MvRefusal('MV_MAX_ACTIVE', `--max-active 必须是正整数，收到 ${String(flags['max-active'])}`, '省略此参数，由 Runtime 统一排队。');
  return { value: 20, source: 'Runtime 国内、国际各 10 并发；镜头先入持久队列' };
}
/** Free RunningHub slots: the cap minus every live task of the account (the Runtime-wide in-flight counts), not only this project's. */
export async function computeSlots(deps: MvDeps, flags: Flags, ownActive: number): Promise<Slots> {
  const cap = maxActive(deps, flags);
  let total: number | null = null, source = '仅本项目的在途任务（Runtime 不提供账号级计数）';
  try {
    const maintenance = await deps.api.system.getMaintenance();
    // The SDK parses the status with its contract: an older Runtime without these counts fails the parse and lands in the catch below (own tasks only).
    const f = maintenance.in_flight;
    total = f.graph_jobs_queued + f.graph_jobs_running + f.music_provider_tasks_active;
    source = 'GET /runtime/maintenance in_flight：图任务排队+运行+音乐云任务（账号级，包含其它项目）';
  } catch { /* old Runtime: own tasks only */ }
  const active = Math.max(total ?? 0, ownActive);
  return { max_active: cap.value, max_active_source: cap.source, active_total: total, active_source: source, own_active: ownActive, free: Math.max(0, cap.value - active) };
}

// ---- attempt updates -------------------------------------------------------------------------------------------------------------------------------------------------
export function updateAttempt(paths: RunPaths, shot: string, attempt: number, patch: Partial<MVShotLedger['attempts'][number]>): MVShotLedger {
  const ledger = readShotLedger(paths, shot);
  return writeShotLedger(paths, { ...ledger, attempts: ledger.attempts.map(a => a.attempt === attempt ? { ...a, ...patch } : a) });
}
const minutesSince = (deps: MvDeps, iso: string | null | undefined): number | null => { const t = iso ? Date.parse(iso) : NaN; return Number.isFinite(t) ? (Date.parse(deps.now()) - t) / 60000 : null; };

/**
 * A failed job is a clean failure only when the server's own paid-submission record says so; an unfinished or unknown provider record freezes the shot.
 * A shot that ran on this machine has no such record: its job's ComfyUI receipt decides (mv-local-outcome.ts), and `prompt_id` says whether anything is left to collect.
 */
export async function classifyFailedJob(deps: MvDeps, projectId: string, songId: string, shot: string, job: Json, local = false): Promise<{ kind: 'failed' | 'unknown'; code: string | null; reason: string; prompt_id?: string | null }> {
  if (local) { const verdict = await classifyLocalJob(deps, job); return { kind: verdict.kind, code: verdict.code, reason: verdict.reason, prompt_id: verdict.prompt_id }; }
  const code: string | null = job.error?.code ?? null;
  let record: Json | undefined;
  try {
    // The record is found by the job's own run ids; the project's records are enough (no aspect-scoped target key needed here).
    const list = { submissions: await deps.api.listPaidSubmissions(projectId) };
    record = (list.submissions ?? []).find((entry: Json) => (job.run_ids ?? []).includes(entry.node_run_id));
  } catch { /* the gate may not exist: fall back to the error code */ }
  if (record) {
    if (['unknown', 'in_flight', 'pending', 'success'].includes(record.outcome)) return { kind: 'unknown', code, reason: `服务端账本把这次提交记为 ${record.outcome}（任务失败但供应商结果不明）` };
    if (record.outcome === 'released') return { kind: 'failed', code, reason: `released_no_provider_task：没有创建供应商任务，不计费${code ? `（${code}: ${job.error?.message ?? '任务失败'}）` : ''}` };
  }
  // An exhausted observation (the Runtime stopped asking the provider) is not a clean failure: the task may have finished there. Only a read-only reconcile settles it.
  if (code === OBSERVATION_EXHAUSTED_CODE) return { kind: 'unknown', code, reason: `${EXHAUSTED_NOTE}（${job.error?.message ?? code}）` };
  if (code === 'PROVIDER_SUBMISSION_UNKNOWN' || /UNKNOWN/i.test(code ?? '')) return { kind: 'unknown', code, reason: job.error?.message ?? '外部提交未取得任务编号' };
  return { kind: 'failed', code, reason: `${code ?? 'failed'}: ${job.error?.message ?? '任务失败'}` };
}

export interface ShotReport { shot: string; attempt: number | null; next: string; job_status: string | null; actions: string[]; detail?: string; refused?: { code: string; message: string } }
interface Pass { shots: ShotReport[]; changed: boolean; alerts: Array<{ kind: string; shot: string | null; message: string }>; refusals: Array<{ shot: string; attempt: number | null; code: string; message: string; fix: string; next: MvNext }>; unknown: string[]; inFlight: number; waiting: number; slots: Slots; held: string[] }

function stallAlert(deps: MvDeps, shot: string, job: Json): { kind: string; shot: string; message: string } | null {
  if (!['queued', 'running', 'reconciling'].includes(job.status)) return null;
  const idle = minutesSince(deps, job.updated_at);
  return idle !== null && idle >= MV_STALL_MINUTES ? { kind: 'provider_stalled', shot, message: `镜头 ${shot} 的任务 ${job.job_id} 已 ${Math.floor(idle)} 分钟没有更新（超过 ${MV_STALL_MINUTES} 分钟）` } : null;
}

/** One pass over the shots: every shot advances as far as it can (submit -> poll -> fetch) without waiting. */
export async function resumePass(deps: MvDeps, paths: RunPaths, flags: Flags, shotFilter: string[] | null): Promise<Pass> {
  const state = readState(paths), project = readProject(paths), local = runIsLocal(paths);
  const ids = orderedShotIds(paths).filter(id => !shotFilter || shotFilter.includes(id));
  const caps: ShotCaps = await fetchRunCaps(deps, paths, state, project.project_id, orderedShotIds(paths), local);
  const successes = serverVideoSuccesses(caps);
  const pooled=flowActive(paths)&&flags['max-active']===undefined;
  if(pooled)await routePendingMv(deps,paths,ids,successes);
  const ownActive = ids.reduce((n, id) => n + readShotLedger(paths, id).attempts.filter(a => a.status === 'submitted').length, 0);
  const slots = await computeSlots(deps, flags, ownActive);
  const pass: Pass = { shots: [], changed: false, alerts: [], refusals: [], unknown: [], inFlight: 0, waiting: 0, slots, held: [] };
  for (const shot of ids) {
    const report: ShotReport = { shot, attempt: null, next: 'none', job_status: null, actions: [] };
    for (let guard = 0; guard < 8; guard++) {
      const ledger = readShotLedger(paths, shot), next: MVShotNextAction = shotNextAction(ledger, { server_video_successes: successes[shot] ?? null });
      report.next = next.action;
      if (!ONE_ATTEMPT_ACTIONS.has(next.action)) {
        if (next.action === 'reconcile') pass.unknown.push(shot);
        if (next.action === 'authorize' || next.action === 'prepare_node' || next.action === 'prepare_keyframe') report.detail = '还没有授权或还没有准备好：acp mv prepare / acp mv confirm';
        break;
      }
      const attempt = (next as { attempt: number }).attempt;
      report.attempt = attempt;
      const entry = ledger.attempts.find(a => a.attempt === attempt)!;

      if (next.action === 'submit') {
        const cap = caps.byShot[shot];
        const full = cap && cap.limit !== null && cap.used + cap.in_flight >= cap.limit, stopped = cap && cap.failure_streak >= cap.failure_safety_stop;
        if (full || stopped) {
          // Server says no more submissions for this shot: the authorized attempt is withdrawn (never submitted, nothing paid) and the shot settles from what it has.
          const reason = stopped ? 'PAID_SAFETY_STOP' : 'PAID_CAP_EXCEEDED';
          updateAttempt(paths, shot, attempt, { status: 'failed', failure: `withdrawn_${reason.toLowerCase()}: 未提交`, finished_at: deps.now() });
          report.actions.push(`withdrawn:${reason}`);
          pass.changed = true;
          if (stopped) { pass.refusals.push({ shot, attempt, code: 'PAID_SAFETY_STOP', message: `镜头 ${shot} 连续失败 ${cap!.failure_streak} 次，服务端安全阀已触发：不再提交`, fix: '先查清失败原因，由用户决定是否继续；不要自行重试。', next: { actor: 'agent', action: 'investigate_failures', detail: `镜头 ${shot}：acp mv status 看失败原因；安全阀触发后由用户决定。` } }); pass.held.push(shot); }
          else report.detail = `服务端已满 ${cap!.limit} 个成功版本：不再提交，从已有版本里取最佳`;
          continue;
        }
        const sub = readSubmission(paths, shot, attempt), calledAt = deps.now();
        ledgerEvent(paths, deps, { id: `submit:${sub.idempotency_key}`, kind: 'graph_job_submit', status: 'started', shot, attempt });
        let job: Json;
        try { job = await deps.api.submitGraphJob(project.project_id, sub.node_id, { idempotency_key: sub.idempotency_key }); }
        catch (error) {
          const code = paidDenialCode(error);
          // Whatever the answer, the same idempotency key replays the same job: a retry can never pay twice.
          ledgerEvent(paths, deps, { id: `submit:${sub.idempotency_key}`, kind: 'graph_job_submit', status: 'finished', outcome: code ? 'denied' : 'error', code: errorCode(error), message: errorText(error) });
          if (isTransportError(error) || errorStatus(error) === null) throw error;
          if (['RUNTIME_BUSY', 'RUNTIME_MAINTENANCE'].includes(errorCode(error) ?? '')) { pass.waiting += 1; report.detail = 'Runtime 正在排空，暂不接收新任务'; break; }
          writeSubmission(paths, { ...sub, rejection: { code: errorCode(error) ?? 'ERROR', message: errorText(error).slice(0, 400), at: deps.now() } });
          pass.refusals.push({ shot, attempt, code: errorCode(error) ?? 'SUBMIT_REFUSED', message: `提交被拒绝：${errorText(error)}`, fix: (error as { fix?: string }).fix ?? '见 message。没有创建任务，没有付费。',
            next: code === 'PAID_AUTHORIZATION_REQUIRED' ? { actor: 'agent', action: 'mv_confirm', detail: `镜头 ${shot} 的授权无效：重新 acp mv prepare 取报价，再 acp mv confirm。` } : { actor: 'agent', action: 'inspect_refusal', detail: `镜头 ${shot} 的提交被拒绝：${errorText(error)}` } });
          report.refused = { code: errorCode(error) ?? 'SUBMIT_REFUSED', message: errorText(error) };
          break;
        }
        const replayed = Date.parse(job.created_at) < Date.parse(calledAt) - 2000;
        updateAttempt(paths, shot, attempt, { status: 'submitted', job_id: job.job_id, started_at: entry.started_at ?? calledAt });
        writeSubmission(paths, { ...readSubmission(paths, shot, attempt), submission: { job_id: job.job_id, status: job.status, at: deps.now(), replayed }, rejection: null });
        ledgerEvent(paths, deps, { id: `submit:${sub.idempotency_key}`, kind: 'graph_job_submit', status: 'finished', outcome: replayed ? 'replayed' : 'submitted', job_id: job.job_id });
        report.actions.push(replayed ? `replayed:${job.job_id}` : `submitted:${job.job_id}`);
        pass.slots = { ...pass.slots, free: Math.max(0, pass.slots.free - (replayed ? 0 : 1)), own_active: pass.slots.own_active + 1 };
        pass.changed = true;
        continue;
      }

      if (next.action === 'poll') {
        if (!entry.job_id) { pass.unknown.push(shot); report.detail = '已提交但没有 job_id'; break; }
        const job = await deps.api.getGraphJob(entry.job_id);
        report.job_status = job.status;
        const sub = readSubmission(paths, shot, attempt);
        const note = (status: string) => writeSubmission(paths, { ...sub, submission: { job_id: job.job_id, status, at: deps.now(), replayed: sub.submission?.replayed ?? false } });
        if (submissionUnknown(job)) {
          // `reconciling` because the external submission never got a task id: the Runtime has nothing to collect, so nothing moves it forward by itself. Freeze the shot for a read-only reconcile.
          const reason = `${job.error?.message ?? '外部提交未取得任务编号'}（PROVIDER_SUBMISSION_UNKNOWN：Runtime 没有任务号可接回，不会自己对账）`;
          note('reconciling');
          updateAttempt(paths, shot, attempt, { status: 'unknown', failure: reason.slice(0, 400), finished_at: deps.now() });
          ledgerEvent(paths, deps, { id: `job:${entry.job_id}`, kind: 'graph_job', status: 'unknown', shot, attempt, reason, code: 'PROVIDER_SUBMISSION_UNKNOWN' });
          report.actions.push('unknown'); pass.unknown.push(shot); pass.changed = true; continue;
        }
        if (['queued', 'running', 'reconciling'].includes(job.status)) {
          pass.inFlight += 1;
          const alert = stallAlert(deps, shot, job); if (alert) pass.alerts.push(alert);
          if (job.status === 'reconciling') report.detail = local ? 'Runtime 正在按本机回执接回原 ComfyUI prompt（等待超时了，prompt 还在本机）：不要重提，再运行 acp mv resume --until-change 等它结束' : 'Runtime 正在自行对账该任务';
          break;
        }
        if (job.status === 'succeeded') {
          updateAttempt(paths, shot, attempt, { status: 'succeeded', finished_at: deps.now() });
          note('succeeded'); ledgerEvent(paths, deps, { id: `job:${entry.job_id}`, kind: 'graph_job', status: 'finished', outcome: 'succeeded', shot, attempt });
          report.actions.push('succeeded'); pass.changed = true; continue;
        }
        if (job.status === 'canceled') {
          updateAttempt(paths, shot, attempt, { status: 'failed', failure: 'canceled', finished_at: deps.now() });
          note('canceled'); report.actions.push('canceled'); pass.changed = true; continue;
        }
        // failed
        const verdict = await classifyFailedJob(deps, project.project_id, state.song_id, shot, job, local);
        note('failed');
        if (verdict.kind === 'unknown') {
          updateAttempt(paths, shot, attempt, { status: 'unknown', failure: verdict.reason.slice(0, 400), finished_at: deps.now() });
          ledgerEvent(paths, deps, { id: `job:${entry.job_id}`, kind: 'graph_job', status: 'unknown', shot, attempt, reason: verdict.reason, code: verdict.code });
          report.actions.push('unknown'); pass.unknown.push(shot); pass.changed = true; continue;
        }
        updateAttempt(paths, shot, attempt, { status: 'failed', failure: verdict.reason.slice(0, 400), finished_at: deps.now() });
        ledgerEvent(paths, deps, { id: `job:${entry.job_id}`, kind: 'graph_job', status: 'finished', outcome: 'failed', shot, attempt, reason: verdict.reason });
        report.actions.push('failed'); pass.changed = true;
        if (['GRAPH_CONFLICT', 'GRAPH_INVALID', 'VALIDATION_FAILED'].includes(verdict.code ?? '')) {
          pass.refusals.push({ shot, attempt, code: verdict.code!, message: verdict.reason, fix: job.error?.fix ?? '修复当前输入或配置后继续原流程。', next: { actor: 'agent', action: 'fix_generation_inputs', detail: `镜头 ${shot} 的输入或配置不符，先修复后继续，避免重复提交。` } });
          break;
        }
        continue;
      }

      if (next.action === 'fetch') {
        const outcome = await fetchAttempt(deps, paths, shot, attempt);
        report.actions.push(`fetch:${outcome.outcome}${outcome.version ? `:v${outcome.version}` : ''}`);
        pass.changed = true; continue;
      }
    }
    pass.shots.push(report);
  }
  const state2 = refreshRunState(paths, deps, readState(paths), successes);
  if (pass.unknown.length && state2.phase !== 'reconcile_required') setPhase(paths, deps, state2, 'reconcile_required', { blocked_reason: `镜头 ${pass.unknown.join('、')} 的提交结果未知` }, 'unknown_outcome');
  return pass;
}

function aggregate(pass: Pass, deps: MvDeps, paths: RunPaths, flags: Flags): { exit_code: MvExit; state: string; next: MvNext; code?: string; message?: string; fix?: string } {
  const phase = readState(paths).phase;
  if (pass.unknown.length) {
    // The read-only first step names the original job: provider-tasks prints the identities that reconcile-cloud needs.
    const jobIds = [...new Set(pass.unknown)].flatMap(shot => readShotLedger(paths, shot).attempts.filter(a => a.status === 'unknown' && a.job_id).map(a => a.job_id!));
    const command = jobIds[0] ? providerTasksCommand(jobIds[0], flags) : undefined;
    // A shot on this machine has no cloud receipt: reconcile settles it from the job's own ComfyUI receipt (no prompt id = nothing to collect = a failure, free to redo), never through reconcile-cloud.
    const how = runIsLocal(paths) ? '本机镜头没有云端回执，不走 reconcile-cloud：没有取得 ComfyUI prompt id 的按一次失败结算（本机免费，可以返修或重试），有 prompt id 的由 Runtime 接回或交你核对' : '先看原任务（graph job-get），必要时用 --identities-file 做 reconcile-cloud';
    return { exit_code: 25, state: 'reconcile_required', code: 'MV_OUTCOME_UNKNOWN', message: `镜头 ${[...new Set(pass.unknown)].join('、')} 的提交结果未知，已冻结，没有重提`,
      next: { actor: 'agent', action: 'mv_reconcile', detail: `${command ? `先只读 ${command} 看原提供方身份；` : ''}再运行 acp mv reconcile --run-root <run_root>：${how}。绝不重提。`, ...(command ? { command } : {}) } };
  }
  if (pass.refusals.length) { const first = pass.refusals[0]!; return { exit_code: mvRefusalExitCode(first.code), state: phase, code: first.code, message: first.message, fix: first.fix, next: first.next }; }
  if (phase === 'blocked') return { exit_code: 2, state: phase, code: 'MV_BLOCKED', message: readState(paths).blocked_reason ?? '运行被阻断', fix: '见 acp mv status。', next: { actor: 'agent', action: 'mv_status', detail: '运行 acp mv status 查看被阻断的镜头。' } };
  if (pass.inFlight || pass.waiting) return { exit_code: 24, state: 'generating', next: { actor: 'none', action: 'wait', detail: pass.waiting && !pass.inFlight ? `等 RunningHub 空槽（上限 ${pass.slots.max_active}）：稍后再运行 acp mv resume --until-change。` : `${pass.inFlight} 个任务在跑：再运行 acp mv resume --until-change 等变化。` } };
  const actions = new Set(pass.shots.map(s => s.next));
  if (actions.has('authorize')) return { exit_code: 0, state: phase, next: { actor: 'cli', action: 'mv_confirm', detail: '有已准备但未授权的镜头：acp mv confirm。' } };
  if (actions.has('prepare_node') || actions.has('prepare_keyframe')) return { exit_code: 0, state: phase, next: { actor: 'cli', action: 'mv_prepare', detail: '有镜头需要准备下一次提交：acp mv prepare。' } };
  if (actions.has('agent_rework')) return { exit_code: 0, state: phase, next: { actor: 'agent', action: 'agent_rework', detail: '有镜头需要 agent 提供新提示词、首帧或种子（acp mv rework）。' } };
  if (actions.has('syncnet') || actions.has('review') || actions.has('select')) return { exit_code: 0, state: phase, next: done({ actor: 'cli', action: 'mv_syncnet', detail: '产出已取回：下一步是口型时序与镜头审查（acp mv syncnet / acp mv review）。' }) };
  return { exit_code: 0, state: phase, next: done({ actor: 'none', action: 'none', detail: '所有镜头都已结算。' }) };
}

export async function runMvResume(flags: Flags, deps: MvDeps): Promise<MvResult> {
  const runRoot = resolve(requireFlag(flags, 'run-root')), paths = runPaths(runRoot);
  const shotFilter = flagString(flags, 'shots')?.split(',').map(s => s.trim()).filter(Boolean) ?? null;
  if (shotFilter) { const all = orderedShotIds(paths); for (const id of shotFilter) if (!all.includes(id)) throw new MvRefusal('MV_UNKNOWN_SHOT', `没有镜头 ${id}`, `镜头：${all.join('、')}`); }
  const untilChange = flags['until-change'] === true, maxMinutes = flagInt(flags, 'max-minutes'), intervalText = flagString(flags, 'interval');
  const interval = intervalText === undefined ? 15 : Number(intervalText);
  if (!Number.isFinite(interval) || interval < 0) throw new MvRefusal('MV_INTERVAL', `--interval 必须是非负数（秒），收到 ${intervalText}`, '例如 --interval 15。');
  if (maxMinutes !== undefined && (!Number.isFinite(maxMinutes) || maxMinutes < 1)) throw new MvRefusal('MV_MAX_MINUTES', '--max-minutes 必须是正整数', '例如 --max-minutes 20。');
  const looping = untilChange || maxMinutes !== undefined;
  const lock = acquireRunLock(paths, deps);
  try {
    const state = refreshRunState(paths, deps, readState(paths));
    if (!['plan_frozen', 'prepared', 'generating', 'rework_needed', 'shots_settled', 'reconcile_required', 'blocked'].includes(state.phase)) throw new MvRefusal('MV_PHASE', `当前阶段 ${state.phase} 不能 resume`, '先 acp mv plan / prepare / confirm。');
    const deadline = Date.parse(deps.now()) + (maxMinutes ?? 20) * 60_000;
    let polls = 0, pass: Pass, anyChange = false;
    const allAlerts: Pass['alerts'] = [];
    for (;;) {
      pass = await resumePass(deps, paths, flags, shotFilter);
      polls += 1; anyChange = anyChange || pass.changed;
      for (const alert of pass.alerts) if (!allAlerts.some(a => a.kind === alert.kind && a.shot === alert.shot)) allAlerts.push(alert);
      const summary = aggregate(pass, deps, paths, flags);
      if (looping) deps.emit({ at: deps.now(), event: 'poll', n: polls, phase: readState(paths).phase, exit_code: summary.exit_code, changed: pass.changed, slots: { max_active: pass.slots.max_active, active: pass.slots.active_total ?? pass.slots.own_active, free: pass.slots.free },
        shots: Object.fromEntries(pass.shots.map(s => [s.shot, { next: s.next, attempt: s.attempt, job: s.job_status, actions: s.actions }])), alerts: pass.alerts });
      const timedOut = Date.parse(deps.now()) >= deadline;
      if (!looping || summary.exit_code !== 24 || pass.alerts.length || (untilChange && pass.changed) || timedOut) {
        return { schema: SCHEMA, ok: summary.exit_code === 0 || summary.exit_code === 24 || summary.exit_code === 25, ...summary, polls, changed: anyChange, timed_out: timedOut && summary.exit_code === 24, streaming: looping,
          slots: pass.slots, shots: pass.shots, alerts: allAlerts, refusals: pass.refusals.map(r => ({ shot: r.shot, attempt: r.attempt, code: r.code, message: r.message })), held: pass.held,
          limits: { max_successful_versions_per_shot: MV_CAPS.shot_video_successful_versions, failure_safety_valve: MV_CAPS.shot_failure_safety_valve } };
      }
      await deps.sleep(interval * 1000);
    }
  } finally { lock.release(); }
}

