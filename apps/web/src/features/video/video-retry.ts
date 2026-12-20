import { PrepareVideoRetryInput, type PreparedVideoCandidate, type VideoWorkspaceAttempts } from '@acp/contract/video';

export type VideoAttempt = VideoWorkspaceAttempts['attempts'][number];

/** A 4xx refusal created nothing; anything else (network, 5xx, malformed reply) may or may not have, so it is "unknown". */
export function prepareFailure(error: unknown): { kind: 'refused' | 'unknown'; message: string } {
  const failure = error as { httpStatus?: unknown; message?: unknown; fix?: unknown } | null;
  const message = typeof failure?.message === 'string' && failure.message ? failure.message : String(error);
  if (typeof failure?.httpStatus === 'number' && failure.httpStatus >= 400 && failure.httpStatus < 500) {
    const hint = message.includes('请求键的内容已改变') ? '这个请求键已用于内容不同的样片请求；修改后的方案需要由 Agent 生成新的 idempotency_key。'
      : typeof failure.fix === 'string' ? failure.fix : '';
    return { kind: 'refused', message: hint ? `${message}（${hint}）` : message };
  }
  return { kind: 'unknown', message: `结果未知：${message}。样片节点可能已经建立，也可能没有；用同一请求重试会取回已建立的节点，不会重复创建，也不会提交生成。` };
}

export function videoRetryRequest(saved: string | null, jobId: string, revision: number, newKey: () => string): PrepareVideoRetryInput {
  try {
    const parsed = PrepareVideoRetryInput.safeParse(JSON.parse(saved ?? 'null'));
    if (parsed.success && parsed.data.job_id === jobId) return parsed.data;
  } catch { /* An invalid saved request has never been usable by the Runtime. */ }
  return PrepareVideoRetryInput.parse({ job_id: jobId, expected_revision: revision, idempotency_key: newKey() });
}

export async function prepareFailedVideo(client: { prepareRetry(projectId: string, request: PrepareVideoRetryInput): Promise<PreparedVideoCandidate> },
  projectId: string, attempt: VideoAttempt, request: PrepareVideoRetryInput) {
  if (!attempt.retry.allowed || request.job_id !== attempt.job_id) return { kind: 'refused' as const, message: attempt.retry.reason };
  try {
    const result = await client.prepareRetry(projectId, request);
    if (result.project_id !== projectId || result.shot_id !== attempt.shot_id || result.generation_submitted !== false)
      return { kind: 'unknown' as const, message: '返回的准备结果与当前作品或镜头不一致，请先核对原任务。' };
    return { kind: 'prepared' as const, result };
  } catch (error) { return prepareFailure(error); }
}
