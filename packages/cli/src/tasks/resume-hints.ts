/** `acp workbench tasks` / `task`: gives every task row the command that continues it, and lists the unfinished runs found in the local run receipts.
 * Runtime fields are not extended: a row is matched to a receipt by its Job id (or node + project); a row without a receipt gets the read-only command for its source. */
import type { DriveLease } from '@acp/contract';
import type { LocalRun } from '../run-receipts.ts';
import { outcomeUnfinished, resumeCommandOf } from '../run-receipts.ts';
import { EXHAUSTED_NOTE, OBSERVATION_EXHAUSTED_CODE } from '../run-outcome.ts';

type Row = { task_id: string; source_kind: string; source_id: string; project_id: string | null; observation: string; external_outcome_unknown?: boolean; error?: { code?: string | null } | null; related?: { node_id?: string | null } };
export interface ResumeHint { command: string | null; actor: 'user' | 'agent' | 'system'; basis: 'local_receipt' | 'runtime_task'; note: string }

const FINISHED = new Set(['succeeded', 'failed', 'canceled']);
/** The last result of a receipt is waiting for the user: the paid-gate confirmation, a blocked cap, or (music-workspace auto) the user's listening decision on the song page. */
const waitsForUser = (state: string | undefined): boolean => state === 'awaiting_confirmation' || state === 'blocked_by_paid_gate' || state === 'awaiting_user';
/** A receipt whose last printed result ended the task (succeeded 0, refused / failed 2, any other terminal code); a missing outcome or a "continue later" code (6, 21, 24-29) still has something to continue. */
export const receiptFinished = (run: Pick<LocalRun, 'outcome'>): boolean => !outcomeUnfinished(run.outcome);
/** A job the Runtime moved to `reconciling` while it still holds its external task id (a restart, a cancel the provider has not confirmed, a cloud wait that ran out) is collected by the Runtime itself; only an unknown submission needs a human look. */
const recovering = (row: Row): boolean => row.observation === 'reconciling' && row.external_outcome_unknown !== true && row.error?.code !== 'PROVIDER_SUBMISSION_UNKNOWN';
/** A cloud job whose automatic observation budget ran out finished as `failed` (the task row reports external_outcome_unknown): it is neither done nor collected by the Runtime, only a read-only reconcile settles it. */
const observationExhausted = (row: Row): boolean => row.error?.code === OBSERVATION_EXHAUSTED_CODE || (row.observation === 'failed' && row.external_outcome_unknown === true);
const sameRuntime = (a: string, b: string): boolean => a.replace(/\/+$/, '') === b.replace(/\/+$/, '');
const quote = (text: string): string => JSON.stringify(text);

function matchReceipt(row: Row, runs: LocalRun[]): LocalRun | undefined {
  return runs.find(run => row.source_kind === 'graph_job' && (run.job_id === row.source_id || (run.job_id === null && run.node_id !== null && run.node_id === row.related?.node_id && run.project_id === row.project_id)));
}

export function resumeHintFor(row: Row, runs: LocalRun[], baseUrl: string): ResumeHint {
  const base = `--base-url ${quote(baseUrl.replace(/\/+$/, ''))}`;
  const receipt = matchReceipt(row, runs);
  if (row.source_kind === 'graph_job' && observationExhausted(row)) return { command: `acp graph provider-tasks ${row.source_id} ${base}`, actor: 'agent', basis: 'runtime_task', note: `${EXHAUSTED_NOTE}：先 provider-tasks 读原提供方身份，再 acp graph reconcile-cloud ${row.source_id} 只读收回结果（带原身份，新的观察额度）。` };
  if (receipt && !receiptFinished(receipt)) return { command: resumeCommandOf(receipt), actor: waitsForUser(receipt.outcome?.state) ? 'user' : 'agent', basis: 'local_receipt',
    note: `本机回执 ${receipt.task_id}（${receipt.kind}-workspace run）：${recovering(row) ? 'Runtime 重启后正在自动接回云端任务，用此命令继续等待并取结果' : '沿用原任务继续'}，不重新生成。` };
  if (FINISHED.has(row.observation)) return { command: null, actor: 'system', basis: 'runtime_task', note: '任务已结束，无需续跑；结果与错误见 acp workbench task ' + `${row.source_kind} ${row.source_id}` };
  const inspect = row.source_kind === 'workitem' ? `acp workitems get ${row.source_id} ${base}` : `acp workbench task ${row.source_kind} ${row.source_id} ${base}`;
  if (recovering(row)) return { command: inspect, actor: 'system', basis: 'runtime_task', note: 'Runtime 重启后正在自动接回这项云端任务（已有外部任务号）：等待，不要重新提交；此命令只读观察进展，本机有回执时用回执的续跑命令。' };
  if (row.observation === 'outcome_unknown' || row.observation === 'reconciling')
    return { command: row.source_kind === 'graph_job' ? `acp graph provider-tasks ${row.source_id} ${base}` : inspect, actor: 'agent', basis: 'runtime_task', note: '提交或提供方结果未知：只读核对原任务，不重新提交。' };
  if (row.observation === 'paused_for_human') return { command: inspect, actor: 'user', basis: 'runtime_task', note: '任务暂停等人处理：查看暂停原因。' };
  return { command: inspect, actor: 'system', basis: 'runtime_task', note: '此命令只读观察原任务；能否接回以原执行入口和回执为准，不据此重新提交。' };
}

/** The list as the Runtime returned it, each row with its `resume`, plus `local_runs`: unfinished receipts of this Runtime (also those the Runtime list does not show, e.g. before the first submit),
 * and `leases`: the live Runtime drive leases, i.e. who is driving which song / MV right now (a local run whose song has one carries it as `lease`). */
export function annotateTaskList<T extends { tasks: Row[] }>(list: T, runs: LocalRun[], baseUrl: string, leases: DriveLease[] = []): T & { tasks: Array<Row & { resume: ResumeHint }>; local_runs: Array<Record<string, unknown>>; leases: DriveLease[] } {
  const mine = runs.filter(run => sameRuntime(run.runtime_url, baseUrl));
  const tasks = list.tasks.map(row => ({ ...row, resume: resumeHintFor(row, mine, baseUrl) }));
  const local_runs = mine.filter(run => !receiptFinished(run)).sort((a, b) => b.mtime_ms - a.mtime_ms).map(run => ({
    task_id: run.task_id, kind: run.kind, project_id: run.project_id, job_id: run.job_id, state: run.outcome?.state ?? 'started', exit_code: run.outcome?.exit_code ?? null,
    resume_command: resumeCommandOf(run), actor: waitsForUser(run.outcome?.state) ? 'user' : 'agent', receipt_path: run.file, ...(run.auto_song_id ? { song_id: run.auto_song_id } : {}),
    ...(run.auto_song_id && leases.some(lease => lease.scope === `song:${run.auto_song_id}`) ? { lease: leases.find(lease => lease.scope === `song:${run.auto_song_id}`) } : {}) }));
  return { ...list, tasks, local_runs, leases: leases.filter(lease => lease.state === 'live') };
}
export function annotateTaskDetail<T extends { task: Row }>(detail: T, runs: LocalRun[], baseUrl: string): T & { resume: ResumeHint } {
  return { ...detail, resume: resumeHintFor(detail.task, runs.filter(run => sameRuntime(run.runtime_url, baseUrl)), baseUrl) };
}
