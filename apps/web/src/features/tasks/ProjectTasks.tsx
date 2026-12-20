import React, { useState } from 'react';
import { LazySuspense } from "../../lazy-recovery.tsx";
import { Button, Dialog, Loading, Stack } from '../../design-system/index.ts';
import { ExecutionProgressTasks } from './ExecutionProgress.tsx';
import { ProjectTaskSummary } from './ProjectTaskSummary.tsx';

const Tasks = React.lazy(() => import('./WorkbenchTasksPanel.tsx').then(module => ({ default: module.WorkbenchTasksPanel })));

/** Read and recover the original project tasks using the same panel as the task center. */
export function ProjectTasks({ projectId }: { projectId: string }): JSX.Element {
  const [open, setOpen] = useState(false);
  return <section className="project-task-surface"><ProjectTaskSummary key={projectId} projectId={projectId} />
    <Button size="sm" variant="quiet" onClick={() => setOpen(true)}>任务详情</Button>
    {open && <Dialog open closeOnOverlay size="large" title="作品任务与恢复" onClose={() => setOpen(false)}>
      <Stack><p className="ds-hint"><a href={`/tasks?project_id=${encodeURIComponent(projectId)}`}>在任务中心打开 ↗</a></p>
      <ExecutionProgressTasks key={`progress:${projectId}`} projectId={projectId}/>
      <LazySuspense fallback={<Loading label="正在读取任务…" />}><Tasks key={projectId} projectId={projectId} embedded /></LazySuspense></Stack>
    </Dialog>}
  </section>;
}
