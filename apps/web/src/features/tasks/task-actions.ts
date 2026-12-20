import type { HttpCreativePlatformApi } from '@acp/sdk/client';
import type { TasksApi } from '@acp/sdk/tasks';
import type { WorkbenchTaskDetail, WorkbenchTaskSummary } from '@acp/contract/tasks';
type RecoveryApi = Pick<HttpCreativePlatformApi, 'cancelWorkItem' | 'reconcileWorkItem' | 'cancelGraphJob' | 'getGraphJobProviderTasks' | 'cancelSpeechTranscription'> & { tasks: Pick<TasksApi, 'getWorkbenchTask' | 'reconcileCloudGraphJob'> };

/** The Runtime revalidates the action after a row is selected. */
export function canRequestTaskCancel(task: WorkbenchTaskSummary): boolean {
  if (task.external_outcome_unknown || task.observation === 'cancel_requested') return false;
  if (task.source_kind === 'workitem') return ['queued', 'running', 'inspecting'].includes(task.source_status);
  if (task.source_kind === 'graph_job') return ['queued', 'running'].includes(task.source_status);
  return task.source_kind === 'generation' && task.source_id.startsWith('asr:') && task.source_status === 'running' && Boolean(task.project_id);
}

/** Only cancel or collect the original task here. New attempts keep their domain-specific authorization and idempotency path. */
export async function actOnOriginalTask(api: RecoveryApi, shown: WorkbenchTaskDetail, action: 'cancel' | 'reconcile_original') {
  const task = shown.task;
  const fresh = await api.tasks.getWorkbenchTask(task.source_kind, task.source_id, task.project_id ?? undefined);
  if (fresh.task.task_id !== task.task_id || fresh.task.project_id !== task.project_id || fresh.task.updated_at !== task.updated_at || fresh.task.source_status !== task.source_status)
    throw new Error('任务状态已经变化，请刷新后重新查看处理入口。');
  const available = fresh.actions.find(item => item.action === action && item.method === 'POST' && !item.submits_new_work);
  if (!available) throw new Error('当前状态不支持此处理；保留原任务，不会重新提交。');
  const id = task.source_id, encoded = encodeURIComponent(id);
  if (task.source_kind === 'generation' && task.source_id.startsWith('asr:') && task.project_id && action === 'cancel') {
    const transcriptionId = id.slice(4);
    if (available.path !== '/projects/' + encodeURIComponent(task.project_id) + '/asr/' + encodeURIComponent(transcriptionId) + '/cancel') throw new Error('取消入口与原转写任务不一致。');
    return api.cancelSpeechTranscription(task.project_id, transcriptionId);
  }
  if (task.source_kind === 'workitem') {
    const expected = `/workitems/${encoded}/${action === 'cancel' ? 'cancel' : 'reconcile'}`;
    if (available.path !== expected) throw new Error('处理入口与原工作项不一致。');
    return action === 'cancel' ? api.cancelWorkItem(id) : api.reconcileWorkItem(id);
  }
  if (task.source_kind === 'graph_job') {
    const base = `/graph/jobs/${encoded}`;
    if (action === 'cancel') {
      if (available.path !== base + '/cancel') throw new Error('取消入口与原图任务不一致。');
      return api.cancelGraphJob(id);
    }
    if (available.path !== base + '/reconcile-cloud') throw new Error('对账入口与原图任务不一致。');
    const provider = await api.getGraphJobProviderTasks(id);
    if (provider.job_id !== id || provider.project_id !== task.project_id || provider.status !== 'failed' || !provider.tasks.length ||
      provider.tasks.some(item => !item.external_task_id || !item.request_hash || !/^[a-f0-9]{64}$/.test(item.request_hash)))
      throw new Error('原外部任务身份或摘要尚不完整，不能对账或重投。');
    const input = { confirmed: true as const, original_tasks: provider.tasks.map(item => ({ node_run_id: item.node_run_id, external_task_id: item.external_task_id!, request_hash: item.request_hash! })) };
    return api.tasks.reconcileCloudGraphJob(id, input);
  }
  throw new Error('此来源请在原制作入口处理，保留其领域检查。');
}
