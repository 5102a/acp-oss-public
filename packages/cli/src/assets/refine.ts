import { PlatformError, type ImageRefinement, type StartImageRefineInput } from '@acp/contract';
import type { HttpCreativePlatformApi } from '@acp/sdk/client';

type Api = Pick<HttpCreativePlatformApi, 'startImageRefine' | 'paidQuote' | 'createPaidAuthorization'>;
export type RefineFlagAction = 'upscale' | 'regenerate-2k';

/** `--action upscale|regenerate-2k` (the contract spells the second regenerate_2k; both are accepted). */
export function refineActionOf(value: unknown): { flag: RefineFlagAction; action: StartImageRefineInput['action'] } {
  if (value === 'upscale') return { flag: 'upscale', action: 'upscale' };
  if (value === 'regenerate-2k' || value === 'regenerate_2k') return { flag: 'regenerate-2k', action: 'regenerate_2k' };
  throw new PlatformError('VALIDATION_FAILED', '--action 须为 upscale 或 regenerate-2k', '运行 acp materials-v2 refine-options <material_id> 看这张图能做哪些精修，再选一个。', 400);
}

/** Where the Runtime prepared the refinement when the paid gate stopped it (the details of a PAID_* answer of POST /materials-v2/:id/refine). */
function preparedWork(details: unknown): { project_id: string; node_id: string; job_idempotency_key: string } | undefined {
  const value = details && typeof details === 'object' ? details as Record<string, unknown> : {};
  const { project_id, node_id, job_idempotency_key } = value;
  return typeof project_id === 'string' && typeof node_id === 'string' && typeof job_idempotency_key === 'string' && project_id && node_id && job_idempotency_key
    ? { project_id, node_id, job_idempotency_key } : undefined;
}

/**
 * Starts one refinement through the Runtime's paid gate. A PAID_CAP_EXCEEDED / PAID_SAFETY_STOP answer is thrown as it came (exit 28 / 29). When the gate asks for a
 * confirmation (PAID_AUTHORIZATION_REQUIRED, exit 27, only in a domain that enforces) the Runtime has already prepared the work; the quote of that work gives the
 * confirm token. Without `--confirm` the command stops with the token in its fix; with the matching token it authorizes (source=token, exactly what
 * `acp graph job-submit --confirm` does) and sends the same request again, which submits the prepared job. Nothing is ever resubmitted under another key.
 */
async function submitRefine(api: Api, materialId: string, input: StartImageRefineInput, options: { confirm?: string | undefined; rerun: string }): Promise<ImageRefinement> {
  try { return await api.startImageRefine(materialId, input); }
  catch (error) {
    if (!(error instanceof PlatformError) || error.code !== 'PAID_AUTHORIZATION_REQUIRED') throw error;
    const work = preparedWork(error.details);
    if (!work) throw error;
    const quote = await api.paidQuote(work.project_id, work.node_id, { idempotency_key: work.job_idempotency_key });
    if (!quote.paid) throw error;
    if (options.confirm === undefined)
      throw new PlatformError('PAID_AUTHORIZATION_REQUIRED', `付费精修（${quote.domain}/${quote.target_key}，将提交 ${quote.expected_submissions} 次）在 enforce 下必须带 --confirm`,
        `先让用户确认费用，再原样重跑并加 --confirm：${options.rerun} --confirm ${JSON.stringify(quote.confirm_token)}；未提交任何任务。`, 409);
    if (options.confirm !== quote.confirm_token)
      throw new PlatformError('PAID_AUTHORIZATION_REQUIRED', '--confirm 与当前报价的 confirm_token 不符（图、输入或幂等键已变化）', `不带 --confirm 重跑取最新报价：${options.rerun}`, 409);
    await api.createPaidAuthorization({ project_id: work.project_id, node_id: work.node_id, idempotency_key: work.job_idempotency_key, request_digest: quote.request_digest, source: 'token', source_ref: { confirm_token: quote.confirm_token } });
    return api.startImageRefine(materialId, input);
  }
}

const readCommand = (materialId: string) => `acp materials-v2 refine-options ${JSON.stringify(materialId)}`;
const detailsOf = (error: PlatformError): Record<string, unknown> => error.details && typeof error.details === 'object' ? error.details as Record<string, unknown> : {};

/** The result of "an earlier refinement of this image may already be at the provider": exit 25, nothing was sent, the next move is a read. */
function unknownResult(fields: Record<string, unknown>, materialId: string, message: string, fix: string): Record<string, unknown> {
  return { ...fields, state: 'unknown', code: 'REFINE_RESULT_UNKNOWN', message, fix, exit_code: 25,
    next: { actor: 'agent', action: 'read_state', command: readCommand(materialId), detail: `只读核对原精修的状态，不要重新提交；${fix}` } };
}

/**
 * What `acp materials-v2 refine` prints. A refinement still going or done is printed as it is (exit 0). One whose result is unknown (its job is reconciling with the
 * provider, observation ran out, the job cannot be read) exits 25 with the read-only check as `next`: the same answer comes back when a NEW key meets such a refinement of the
 * same image and action (the Runtime refuses it with details.reason_code REFINE_RESULT_UNKNOWN). One that failed throws, so the exit is not 0 (the paid job did not produce an image).
 */
export async function startImageRefine(api: Api, materialId: string, input: StartImageRefineInput, options: { confirm?: string | undefined; rerun: string }): Promise<Record<string, unknown>> {
  let refinement: ImageRefinement;
  try { refinement = await submitRefine(api, materialId, input, options); }
  catch (error) {
    if (error instanceof PlatformError && detailsOf(error).reason_code === 'REFINE_RESULT_UNKNOWN') {
      const { reason_code: _reason, ...fields } = detailsOf(error);
      return unknownResult(fields, materialId, error.message, error.fix);
    }
    throw error;
  }
  if (refinement.state === 'unknown')
    return unknownResult({ ...refinement }, materialId, `这次精修的结果未知，可能已经扣费${refinement.error ? `：${refinement.error}` : ''}；没有重新提交。`,
      `用 ${readCommand(materialId)}${refinement.job_id ? ` 和 acp graph job-get ${refinement.job_id}` : ''} 读原任务状态；对账出结果前不要换幂等键重提。`);
  if (refinement.state === 'failed') {
    const error = new PlatformError('REFINE_FAILED', `精修没有完成：${refinement.error ?? '生成失败'}`,
      `同一个幂等键只会返回这次失败。先只读核对原任务确实没有产出、没有扣费（${readCommand(materialId)}${refinement.job_id ? `；acp graph job-get ${refinement.job_id}` : ''}），再换一个新的 --idempotency-key 重新开始。`, 409);
    Object.defineProperty(error, 'details', { value: { refinement_id: refinement.refinement_id, state: refinement.state, job_id: refinement.job_id, project_id: refinement.project_id }, enumerable: false, writable: true, configurable: true });
    throw error;
  }
  // Submitted or running: the command does not wait (exit 0); `next` is the read that shows the progress and, once it succeeded, the output.
  if (refinement.state === 'submitted' || refinement.state === 'running')
    return { ...refinement, next: { actor: 'agent', action: 'read_state', command: readCommand(materialId), detail: '精修已提交，不等结果；用这条只读命令看进度，成功后 refinements 里带 output_material_id。不要重新提交。' } };
  return { ...refinement };
}
