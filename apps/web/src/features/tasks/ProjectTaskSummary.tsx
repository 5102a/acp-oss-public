import React, { useEffect, useState } from 'react';
import type { WorkbenchTaskList } from '@acp/contract/tasks';
import { workbenchApi } from '../../workbench-api.ts';
import { formatApiError } from '../../runtime-api.ts';
import { subscribeRuntimeRefresh } from '../workbench/runtime-event-refresh.ts';

export function taskSummaryText(value: WorkbenchTaskList): string {
  const labels: Record<string, string> = { queued: '排队', running: '进行中', inspecting: '检查中', reconciling: '核对中', cancel_requested: '取消待确认', paused_for_human: '等你处理', outcome_unknown: '结果待核对', succeeded: '完成', failed: '失败', canceled: '已取消' };
  const states = Object.entries(value.counts.by_observation).filter(([, count]) => count > 0).map(([state, count]) => `${labels[state] ?? state} ${count}`);
  if (value.counts.external_outcome_unknown) states.push(`外部未确认 ${value.counts.external_outcome_unknown}`);
  return states.join(' · ') || (value.counts.total ? `${value.counts.total} 项` : '暂无任务');
}
export function ProjectTaskSummary({ projectId }: { projectId: string }): JSX.Element {
  const [value, setValue] = useState<WorkbenchTaskList | null>(null), [error, setError] = useState('');
  useEffect(() => {
    let active = true, sequence = 0;
    const load = async () => {
      const request = ++sequence;
      try {
        const result = await workbenchApi.listWorkbenchTasks({ project_id: projectId, limit: 1 });
        if (result.project_id !== projectId) throw new Error('任务摘要不属于当前作品。');
        if (active && request === sequence) { setValue(result); setError(''); }
      } catch (failure) { if (active && request === sequence) setError(formatApiError(failure)); }
    };
    const dispose = subscribeRuntimeRefresh(load, { projectId, initialRead: true, focusTarget: window });
    return () => { active = false; sequence++; dispose(); };
  }, [projectId]);
  const current = value?.project_id === projectId ? value : null;
  return <div className="project-task-summary" role="status"><strong>当前任务</strong> {error ? `读取失败：${error}` : current ? taskSummaryText(current) : '正在读取…'}
    {current?.sources.some(source => !source.available || source.truncated) && <span> · 读取不完整</span>}</div>;
}
