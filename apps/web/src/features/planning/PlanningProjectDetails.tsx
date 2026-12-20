import React, { useState } from 'react';
import { MaterialPreview, materialImagePreviews } from '../../ImagePreview.tsx';
import { canvasPath } from '../../app-route.ts';
import { Alert, Button, Card, DetailDisclosure, Dialog, EmptyState, Inline, Loading, Pagination, Section, Stack, StatusChip, usePagedItems, type ChipTone } from '../../design-system/index.ts';
import { LazySuspense } from '../../lazy-recovery.tsx';
import { ProjectTasks } from '../tasks/ProjectTasks.tsx';
import { PLANNING_TYPES, type PlanningWorkspaceView } from './planning-workspace.ts';
import { ProductionPlanReview } from './ProductionPlanReview.tsx';

const AdvancedPlanning = React.lazy(() => import('./AdvancedPlanning.tsx').then(module => ({ default: module.AdvancedPlanning })));
const SopReviewPanel = React.lazy(() => import('./SopReviewPanel.tsx').then(module => ({ default: module.SopReviewPanel })));

const statuses = { running: '执行中', succeeded: '执行完成', failed: '执行失败', canceled: '已取消' };
const runTones: Record<keyof typeof statuses, ChipTone> = { running: 'run', succeeded: 'done', failed: 'fail', canceled: 'neutral' };

function PlanningNodeRecord({ node, view }: { node: PlanningWorkspaceView['nodes'][number]; view: PlanningWorkspaceView }): JSX.Element {
  const config = node.config ?? {}, text = config.text ?? config.goal_template;
  const references = Array.isArray(config.reference_material_ids) ? config.reference_material_ids.filter((id): id is string => typeof id === 'string') : [];
  const runs = view.runs.filter(run => run.node_id === node.id), paged = usePagedItems(runs, node.id);
  return <Card as="article" variant="block" key={node.id} className="planning-card">
    <Inline ><h3 className="ds-section-title is-h4">{node.title}</h3><StatusChip>{PLANNING_TYPES[node.type_id!]}</StatusChip></Inline>
    {typeof text === 'string' && text ? <pre className="ds-textarea ws-pre">{text}</pre> : <p className="ds-hint">当前节点没有登记文本意图；参数与连接可在画布查看。</p>}
    {references.length > 0 && <Inline ><span className="ds-label">当前引用素材：</span>{references.map(id => <MaterialPreview key={id} id={id} galleryLoader={() => materialImagePreviews(references.map(id => ({ id })))} />)}</Inline>}
    <div><a className="ds-btn is-quiet is-sm" href={canvasPath(view.project_id)}>编辑文本、参数与参考素材 ↗</a></div>
    <details className="ws-disclosure"><summary>执行版本与实际产物（{runs.length}）</summary>{runs.length === 0 ? <p className="ds-hint">没有已记录的执行；当前文本仅是计划。</p> : paged.items.map(run => <Stack key={run.node_run_id} className="planning-run">
      <Inline ><StatusChip tone={runTones[run.status]}>{statuses[run.status]}</StatusChip><span className="ds-hint">{run.created_at} · 图修订 {run.graph_revision}</span></Inline>
      {run.error && <Alert tone="danger">{run.error.message}{run.error.fix && `。处理建议：${run.error.fix}`}</Alert>}
      <p className="ds-hint">运行 ID：{run.node_run_id}</p>
      <Inline ><span className="ds-label">输入：</span>{Object.entries(run.inputs).map(([port, id]) => <Inline key={port} >{port} · <MaterialPreview id={id} galleryLoader={() => materialImagePreviews(Object.entries(run.inputs).map(([label, id]) => ({ id, label })))} /></Inline>)}</Inline>
      <Inline ><span className="ds-label">产物：</span>{Object.entries(run.outputs).map(([port, id]) => <Inline key={port} >{port} · <MaterialPreview id={id} galleryLoader={() => materialImagePreviews(Object.entries(run.outputs).map(([label, id]) => ({ id, label })))} /></Inline>)}{!Object.keys(run.outputs).length && '未登记'}</Inline>
    </Stack>)}<Pagination {...paged} label={`${node.title} 执行版本分页`} /></details>
  </Card>;
}

export function PlanningRecords({ view }: { view: PlanningWorkspaceView }): JSX.Element {
  const paged = usePagedItems(view.nodes, view.project_id);
  return <Stack className="planning-records"><p className="ds-hint">图修订 {view.graph_revision} · 计划和执行产物分别列出；执行完成不代表媒体成片或用户接受。</p>
    {view.nodes.length === 0 ? <EmptyState title="当前没有文本、编剧、造型、导演或时间线节点。" hint="可在高级画布中编写文本和引用素材。" />
      : paged.items.map(node => <PlanningNodeRecord key={node.id} node={node} view={view} />)}
    <Pagination {...paged} label="策划节点分页" />
  </Stack>;
}

export function PlanningProjectDetails({ projectId, view, error }: { projectId: string; view: PlanningWorkspaceView | null; error: string }): JSX.Element {
  const [legacyReviewOpen, setLegacyReviewOpen] = useState(false);
  return <div className="planning-main">
    <nav className="planning-steps" aria-label="策划制作步骤">
      <a className="ds-btn is-quiet is-sm" href="#planning-records">当前文本与版本</a>
      <a className="ds-btn is-quiet is-sm" href="#planning-inputs">高级计划与参考</a>
    </nav>
    {error && <Alert tone="danger">{error}</Alert>}
    <div className="planning-production">
      <aside className="planning-inputs" id="planning-inputs" aria-label="策划参考与计划">
        <DetailDisclosure label="高级计划与参考" title="Agent 准备的高级计划">
          <LazySuspense fallback={<Loading label="正在读取高级计划…" />}><AdvancedPlanning key={projectId} projectId={projectId} /></LazySuspense>
        </DetailDisclosure>
      </aside>
      <Section title="当前文本与版本" className="planning-preview" id="planning-records" aria-label="策划文本与版本">
        {view?.project_id === projectId ? <PlanningRecords view={view} /> : !error && <Loading label="正在读取策划与版本…" />}
      </Section>
    </div>
    <div><a className="ds-btn is-quiet is-sm" href={canvasPath(projectId)}>在高级画布中编辑 ↗</a></div>
    <ProductionPlanReview key={projectId} projectId={projectId} />
    <div><Button size="sm" onClick={() => setLegacyReviewOpen(true)}>漫剧 / 短剧 · 人工审查</Button></div>
    {legacyReviewOpen && <Dialog open size="large" title="漫剧 / 短剧 · 人工审查" onClose={() => setLegacyReviewOpen(false)}>
      <LazySuspense fallback={<Loading label="正在读取人工审查…" />}><SopReviewPanel key={projectId} projectId={projectId} /></LazySuspense>
    </Dialog>}
    <ProjectTasks key={projectId} projectId={projectId} />
  </div>;
}
