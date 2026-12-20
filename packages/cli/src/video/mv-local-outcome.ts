/**
 * What a Graph Job of a shot that ran on this machine says about its ComfyUI prompt, for `mv resume` and `mv reconcile`.
 *
 * A cloud shot's outcome is read from the server's paid-submission record; a local shot has none (it is outside the paid gate), so the only evidence is the job's own provider receipt
 * (`graph provider-tasks`: provider `comfyui.direct`, the receipt state and the ComfyUI prompt id) and the job's error. The rule is the same as for the cloud: an outcome that is not certain is never a
 * failure, so it is never retried as one.
 *
 *  - Receipt `failed` or `canceled`: ComfyUI refused the prompt (validation, nothing queued), reported an error, or no longer holds a prompt it was given (TASK_NOT_RUNNABLE). Definite.
 *  - Receipt `succeeded` on a failed job: ComfyUI finished; the Runtime's own output checks refused the result. Definite (the free run can be redone).
 *  - Receipt `submitting`, `submitted` or `unknown`: the /prompt call was in doubt (a timeout, an answer without a prompt id, a 5xx) or the prompt was accepted and its outcome was never read. Unknown.
 *  - No receipt at all: nothing was ever sent to ComfyUI (a compile or input refusal before the receipt); only an error that itself says "unknown" keeps it unknown.
 *  - The receipt cannot be read (an older Runtime, a transient error): only an error that names a definite refusal counts as failed.
 * A job that is still `queued`, `running` or `reconciling` (the Runtime collecting the original prompt after its wait ran out) is not asked here: it is in progress, never re-prepared.
 */
import { OBSERVATION_EXHAUSTED_CODE, SUBMISSION_UNKNOWN_CODE } from '../run-outcome.ts';
import type { Json, MvDeps } from './mv-core.ts';

/** The provider name of a local run's receipt (DIRECT_COMFY_PROVIDER in the Runtime). */
export const LOCAL_PROVIDER = 'comfyui.direct';
/** Errors of a failed local job that are definite refusals, whatever the receipt says (it may be unreadable). */
const DEFINITE_CODES = ['GRAPH_INVALID', 'VALIDATION_FAILED', 'GRAPH_CONFLICT', 'TASK_NOT_RUNNABLE'];
const UNKNOWN_STATES = ['submitting', 'submitted', 'unknown'];

export interface LocalVerdict {
  kind: 'failed' | 'unknown'; code: string | null; reason: string;
  /** The ComfyUI prompt id the receipt holds; null when the submission never got one (nothing can be collected). */
  prompt_id: string | null; receipt_state: string | null;
}

const isUnknownCode = (code: string | null): boolean => code === SUBMISSION_UNKNOWN_CODE || code === OBSERVATION_EXHAUSTED_CODE || /UNKNOWN/i.test(code ?? '');

/** The verdict on a terminal local job (`failed`), or on a `reconciling` one whose submission never got a prompt id. */
export async function classifyLocalJob(deps: MvDeps, job: Json): Promise<LocalVerdict> {
  const code: string | null = job.error?.code ?? null, message: string = job.error?.message ?? '任务失败', shown = `${code ?? 'failed'}: ${message}`;
  let tasks: Json[] | null = null;
  try { tasks = (await deps.api.getGraphJobProviderTasks(job.job_id)).tasks; } catch { tasks = null; }
  const receipt = tasks?.filter(task => task.provider === LOCAL_PROVIDER).at(-1) ?? null;
  if (receipt) {
    const state: string | null = receipt.state ?? null, prompt: string | null = receipt.external_task_id ?? null, base = { code, prompt_id: prompt, receipt_state: state };
    if (state !== null && UNKNOWN_STATES.includes(state))
      return { kind: 'unknown', ...base, reason: `本机 ComfyUI 的回执是 ${state}${prompt ? `（prompt ${prompt}）` : '（没有取得 prompt id）'}，原 prompt 的结局未知（${shown}）` };
    return { kind: 'failed', ...base, reason: state === 'succeeded' ? `ComfyUI 已完成，Runtime 对产出的核对没有通过（${shown}）` : `${shown}（本机回执 ${state ?? '无状态'}）` };
  }
  const base = { code, prompt_id: null, receipt_state: null };
  if (tasks === null) return DEFINITE_CODES.includes(code ?? '') ? { kind: 'failed', ...base, reason: shown } : { kind: 'unknown', ...base, reason: `读不到本机回执，任务的结局无法确认（${shown}）` };
  return isUnknownCode(code) ? { kind: 'unknown', ...base, reason: message } : { kind: 'failed', ...base, reason: `${shown}（没有向 ComfyUI 提交过 prompt）` };
}
