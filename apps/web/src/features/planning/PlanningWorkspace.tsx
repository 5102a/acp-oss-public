import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { Project } from '@acp/contract/projects';
import { Alert, Button, Card, CardGrid, Dialog, EmptyState, Inline, Loading, Page, PageHeader, Pagination, usePagedItems } from '../../design-system/index.ts';
import { LazySuspense } from '../../lazy-recovery.tsx';
import { listProjects } from '../../project-list-api.ts';
import { formatApiError } from '../../runtime-api.ts';
import { subscribeRuntimeRefresh } from '../workbench/runtime-event-refresh.ts';
import { readPlanningWorkspace, type PlanningWorkspaceView } from './planning-workspace.ts';

const PlanningProjectDetails = React.lazy(() => import('./PlanningProjectDetails.tsx').then(module => ({ default: module.PlanningProjectDetails })));

/** Project-scoped view of the same graph and run history used by Agent operations. Editing stays in the existing canvas. */
export function PlanningWorkspace(): JSX.Element {
  const [projects, setProjects] = useState<Project[] | null>(null), [listError, setListError] = useState('');
  const [projectId, setProjectId] = useState(() => typeof window === 'undefined' ? '' : new URLSearchParams(window.location.search).get('project_id') ?? '');
  const [view, setView] = useState<PlanningWorkspaceView | null>(null), [error, setError] = useState('');
  const seq = useRef(0);
  const loadProjects = useCallback(async () => {
    try { setProjects(await listProjects()); setListError(''); } catch (failure) { setListError(formatApiError(failure)); }
  }, []);
  useEffect(() => { void loadProjects(); }, [loadProjects]);
  const refresh = useCallback(async () => {
    if (!projectId) return;
    const request = ++seq.current;
    try {
      const { sdk } = await import('../../api.ts');
      if (request !== seq.current) return;
      const next = await readPlanningWorkspace(sdk, projectId);
      if (request === seq.current) { setView(next); setError(''); }
    }
    catch (failure) { if (request === seq.current) setError(formatApiError(failure)); }
  }, [projectId]);
  useEffect(() => {
    setView(null); setError('');
    if (!projectId) return;
    const dispose = subscribeRuntimeRefresh(refresh, { projectId, initialRead: true, focusTarget: window });
    return () => { seq.current++; dispose(); };
  }, [projectId, refresh]);
  const projectPage = usePagedItems(projects?.filter(project => project.status !== 'trashed') ?? [], 'planning-projects');
  const chooseProject = (id: string) => {
    const url = new URL(window.location.href);
    if (id) url.searchParams.set('project_id', id); else url.searchParams.delete('project_id');
    window.history.replaceState(null, '', url); seq.current++; setView(null); setProjectId(id);
  };
  return <Page role="region" aria-label="创作策划工作区" className="planning-workspace">
    <PageHeader title="创作策划" actions={<Button onClick={() => { void loadProjects(); void refresh(); }}>刷新</Button>}>
      <p className="ds-hint">按作品查看 Agent 的文本、参考素材和执行版本。</p>
      <Inline ><a className="ds-btn is-quiet is-sm" href="/skills">创作 Skill 与能力目录 ↗</a><a className="ds-btn is-quiet is-sm" href="/">全部作品与高级画布 ↗</a></Inline>
    </PageHeader>
    {listError && <Alert tone="danger">{listError}</Alert>}
    {!projects && !listError && <Loading label="正在读取作品…" />}
    {projects && projectPage.items.length === 0 && <EmptyState title="还没有可查看的作品" hint="新作品可从“项目与画布”建立。" />}
    <CardGrid className="planning-catalog">{projectPage.items.map(project => <Card as="button" variant="block" key={project.project_id} onClick={() => chooseProject(project.project_id)}><strong className="ds-section-title is-h4">{project.name}</strong><span className="ds-hint">查看策划与执行版本</span></Card>)}</CardGrid>
    <Pagination {...projectPage} label="策划作品分页" />
    {projectId && <Dialog open closeOnOverlay size="large" title={projects?.find(project => project.project_id === projectId)?.name ?? '作品策划'} onClose={() => chooseProject('')} footer={<Button onClick={() => void refresh()}>刷新作品策划</Button>}><LazySuspense fallback={<Loading label="正在读取作品策划…" />}><PlanningProjectDetails key={projectId} projectId={projectId} view={view} error={error} /></LazySuspense></Dialog>}
  </Page>;
}
