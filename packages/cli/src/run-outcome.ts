/** How the run commands (music / image / video `run`) and the mv chain read a Graph Job that the Runtime cannot finish by itself.
 * - `reconciling` WITH its external task id is the Runtime collecting the cloud task after a restart: wait.
 * - `reconciling` with PROVIDER_SUBMISSION_UNKNOWN has no task id to collect: nothing moves it forward, a read-only reconcile is the only way.
 * - `failed` with PROVIDER_OBSERVATION_EXHAUSTED is a cloud job whose automatic observation budget ran out: the task may well have finished
 *   at the provider, so it is not a clean failure either; `acp graph provider-tasks` then `acp graph reconcile-cloud` read it again with a fresh budget.
 * Neither case is ever a reason to submit again. */
import { PlatformError } from '@acp/contract';

export const SUBMISSION_UNKNOWN_CODE = 'PROVIDER_SUBMISSION_UNKNOWN';
export const OBSERVATION_EXHAUSTED_CODE = 'PROVIDER_OBSERVATION_EXHAUSTED';
export const EXHAUSTED_NOTE = '云端任务查询中断，已停止自动查询；只读对账（reconcile-cloud），不要重新生成';

type JobLike = { status?: string; error?: { code?: string | null } | null } | null | undefined;

/** A cloud job whose automatic observation budget ran out (it finished as `failed`). */
export const observationExhausted = (job: JobLike): boolean => job?.status === 'failed' && job.error?.code === OBSERVATION_EXHAUSTED_CODE;
/** `reconciling` because the external submission never got a task id: the Runtime has nothing to collect. */
export const submissionUnknown = (job: JobLike): boolean => job?.status === 'reconciling' && job.error?.code === SUBMISSION_UNKNOWN_CODE;
/** No automatic way forward: only a read-only reconcile (provider-tasks, then reconcile-cloud) can settle it. */
export const needsReadOnlyReconcile = (job: JobLike): boolean => observationExhausted(job) || submissionUnknown(job);
/** Last seen queued, running or reconciling with a task id: the Runtime is still working on it. */
export const jobStillMoving = (job: JobLike): boolean => job?.status === 'queued' || job?.status === 'running' || (job?.status === 'reconciling' && !submissionUnknown(job));
/** A failed read (4xx other than 409, 5xx, timeout) of a job that was last seen still moving says nothing about the job: keep waiting. A 409 conflict keeps its own handling. */
export const readFailureKeepsWaiting = (error: unknown, job: JobLike): boolean => jobStillMoving(job) && !(error instanceof PlatformError && error.httpStatus === 409);
