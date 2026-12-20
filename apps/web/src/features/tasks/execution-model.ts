import type { WorkbenchTaskList, WorkbenchTaskSummary } from '@acp/contract/tasks';
import { WORKFLOW_IMPLEMENTATIONS } from '@acp/contract/workflows/capability-routing';

export function taskTitle(task: WorkbenchTaskSummary): string {
  if (task.source_kind !== 'workitem') return task.title;
  return WORKFLOW_IMPLEMENTATIONS.find(item => item.execution_type === 'pipeline' && item.execution_ref === task.related.pipeline_id)?.name ?? (task.related.recipe_id ? '组合生成任务' : '生成任务');
}
let taskDateFormatter: Intl.DateTimeFormat | undefined;
export function taskDate(value: string): string {
  return Number.isFinite(Date.parse(value)) ? (taskDateFormatter ??= new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', dateStyle: 'medium', timeStyle: 'short' })).format(new Date(value)) : '时间未记录';
}

export const executionLabels = { cloud: '云端', local: '本地', api: 'API', mixed: '云端＋本地', unknown: '位置待确认' };
export const isUnresolvedTask = (task: WorkbenchTaskSummary) => task.external_outcome_unknown || task.observation === 'outcome_unknown';
export function executionText(task: WorkbenchTaskSummary): string {
  return `${executionLabels[task.execution?.location ?? 'unknown']}${task.execution?.basis === 'planned' ? '（计划）' : ''}`;
}
export function executionCounts(list: WorkbenchTaskList | null) {
  const groups = list?.counts.by_execution;
  const sum = (key: 'running' | 'queued' | 'attention') => Object.values(groups ?? {}).reduce((total, group) => total + group[key], 0);
  return { cloud: groups?.cloud, local: groups?.local, api: groups?.api, mixed: groups?.mixed, unknown: groups?.unknown, running: sum('running'), queued: sum('queued'), attention: sum('attention') };
}
export function executionClock(milliseconds: number): string {
  const seconds = Math.max(0, Math.floor(milliseconds / 1000)), minutes = Math.floor(seconds / 60), hours = Math.floor(minutes / 60);
  return `${hours ? `${hours}:` : ''}${String(hours ? minutes % 60 : minutes).padStart(2, '0')}:${String(seconds % 60).padStart(2, '0')}`;
}
