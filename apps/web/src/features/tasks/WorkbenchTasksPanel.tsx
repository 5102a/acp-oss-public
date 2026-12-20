import React, { memo, useCallback, useEffect, useRef, useState } from 'react';
import { workbenchApi } from '../../workbench-api.ts';
import type { WorkbenchTaskDetail, WorkbenchTaskList, WorkbenchTaskObservation, WorkbenchTaskSourceKind, WorkbenchTaskSummary } from '@acp/contract/tasks';
import { subscribeRuntimeRefresh } from '../workbench/runtime-event-refresh.ts';
import { actOnOriginalTask, canRequestTaskCancel } from './task-actions.ts';
import { formatApiError } from '../../runtime-api.ts';
import { Inline, Stack, Toolbar, Alert, Button, Card, Dialog, Disc, DescriptionList, EmptyState, Field, Loading, Page, PageHeader, Pagination, Section, Select, StatusChip, Table, Td, Th, useListPreferences, useListPage, useConfirm, type ChipTone } from '../../design-system/index.ts';
import { GeneratedOutputButton } from '../assets/GeneratedOutputButton.tsx';
import { TaskExecutionProgress } from './ExecutionProgress.tsx';
import { TaskMetrics, costText, durationText } from './TaskMetrics.tsx';
import { activityText } from './progress-model.ts';
import { executionText, isUnresolvedTask, taskDate, taskTitle } from './execution-model.ts';
import '../workbench/workspace-parts.css';
import './workbench-tasks.css';
const sources = { workitem: '生成任务', graph_job: '画布任务', generation: '通用生成' };
const observations: Partial<Record<WorkbenchTaskObservation, string>> = { queued: '排队', running: '运行中', reconciling: '正在对账', outcome_unknown: '结果未知', cancel_requested: '取消确认中', paused_for_human: '等待处理', succeeded: '已完成执行', failed: '失败', canceled: '已取消', inspecting: '检查产物' };
const stepKinds = { attempt: '执行尝试', node_run: '节点执行', recipe_node: '流程步骤', generation: '生成调用' };
/** The five states of the design system, by what the task is doing; the words stay the precise ones above. */
const observationTones: Partial<Record<WorkbenchTaskObservation, ChipTone>> = { queued: 'neutral', running: 'run', inspecting: 'run', reconciling: 'run', cancel_requested: 'stall', outcome_unknown: 'stall', paused_for_human: 'decide', succeeded: 'done', failed: 'fail', canceled: 'neutral' };

export const WorkbenchTaskRow = memo(function WorkbenchTaskRow({ task, onSelect, selected, onCancel, busy }: {
  task: WorkbenchTaskSummary; onSelect: (task: WorkbenchTaskSummary) => void; selected?: boolean;
  onCancel?: (task: WorkbenchTaskSummary) => void; busy?: boolean;
}) {
  const unresolved = isUnresolvedTask(task), tone = unresolved ? 'stall' : observationTones[task.observation] ?? 'neutral';
  return <div className="wt-list-entry"><Card as="button" variant="row" tone={tone === 'stall' ? 'stall' : undefined} selected={selected ?? false} className="wt-row" data-task-id={task.task_id} onClick={() => onSelect(task)}>
    <Disc size="sm" state={tone === 'run' ? 'run' : tone === 'stall' ? 'stall' : 'idle'} />
    <span className="wt-row-main"><strong className="ds-section-title is-h4">{taskTitle(task)}</strong><small className="ds-hint">{executionText(task)} · {sources[task.source_kind]}</small><small className="ds-hint">最后记录：{taskDate(task.updated_at)}</small></span>
    <span className="wt-row-state"><StatusChip tone={tone}>{unresolved ? '结果未确认' : observations[task.observation]}</StatusChip><small className="ds-hint">{unresolved ? '没有收到最终结果，不能据此判断仍在运行。' : task.activity&&!['succeeded','failed','canceled'].includes(task.observation) ? activityText(task.activity) : task.status_text}</small>{task.partial_outputs && <small className="ds-hint">已有部分产物，结果尚未全部完成</small>}
      {task.metrics && !unresolved && <small className="ds-hint">排队 {durationText(task.metrics.queue)} · 执行阶段 {durationText(task.metrics.execution)}<br />扣费 {costText(task.metrics.cost)}</small>}</span>
  </Card>{onCancel && canRequestTaskCancel(task) && <Button size="sm" variant="danger" disabled={busy} onClick={() => onCancel(task)} aria-label={`取消任务：${taskTitle(task)}`}>取消任务</Button>}</div>;
}, (previous, next) => {
  if (previous.onSelect !== next.onSelect || previous.onCancel !== next.onCancel || previous.selected !== next.selected || previous.busy !== next.busy) return false;
  if (previous.task === next.task) return true;
  // Rows do not show observed_at; opening and cancelling always read fresh detail.
  const before = { ...previous.task, metrics: previous.task.metrics && { ...previous.task.metrics, observed_at: undefined } };
  const after = { ...next.task, metrics: next.task.metrics && { ...next.task.metrics, observed_at: undefined } };
  return JSON.stringify(before) === JSON.stringify(after);
});

/**
 * Shared read view. Domain-changing actions remain in their existing workspaces and keep their original guards.
 * `embedded` drops the page frame so the same view can sit inside another page (the planning page's project tasks).
 */
export function WorkbenchTasksPanel({ projectId, embedded = false, activeOnly = false, executionView }: { projectId?: string; embedded?: boolean; activeOnly?: boolean; executionView?: 'queue' | 'unresolved' }) {
  const confirm = useConfirm();
  const [source, setSource] = useState<WorkbenchTaskSourceKind | ''>(''), [observation, setObservation] = useState<WorkbenchTaskObservation | ''>('');
  const [list, setList] = useState<WorkbenchTaskList | null>(null);
  const { pageSize } = useListPreferences();
  const [page, setPage] = useListPage(JSON.stringify([pageSize, projectId, activeOnly, executionView, source, observation]));
  const [detail, setDetail] = useState<WorkbenchTaskDetail | null>(null), [error, setError] = useState(''), [connected, setConnected] = useState(false);
  const [acting, setActing] = useState(false), [actionResult, setActionResult] = useState(''), [selectedId, setSelectedId] = useState<string | null>(null);
  const actionLock = useRef(false);
  const seq = useRef(0), detailSeq = useRef(0), selected = useRef<WorkbenchTaskSummary | null>(null);
  const detailRef = useRef<HTMLElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const load = useCallback(async () => {
    const request = ++seq.current;
    try {
      const value = await workbenchApi.listWorkbenchTasks({ limit: pageSize, offset: (page - 1) * pageSize, ...(projectId ? { project_id: projectId } : {}), ...(activeOnly ? { active_only: true } : {}), ...(executionView ? { execution_view: executionView } : {}), ...(source ? { source_kind: source } : {}), ...(observation ? { observation } : {}) }, true);
      if (request !== seq.current) return;
      setList(value); setError('');
      setPage(current => Math.min(current, Math.max(1, Math.ceil((observation ? value.counts.by_observation[observation] ?? 0 : value.counts.total) / pageSize))));
      const current = selected.current;
      if (current) {
        selected.current = current; setSelectedId(current.task_id);
        const next = await workbenchApi.getWorkbenchTask(current.source_kind, current.source_id, projectId, true);
        if (request === seq.current && selected.current?.task_id === current.task_id) setDetail(next);
      }
    } catch (e) { if (request === seq.current) setError(formatApiError(e)); }
  }, [projectId, source, observation, page, pageSize, activeOnly, executionView]);
  useEffect(() => {
    selected.current = null; setDetail(null); setSelectedId(null);
    const dispose = subscribeRuntimeRefresh(load, { projectId, initialRead: true, focusTarget: window, onConnection: state => setConnected(state === 'connected') });
    return () => { seq.current++; detailSeq.current++; dispose(); };
  }, [load, projectId]);
  const inspect = useCallback(async (task: WorkbenchTaskSummary) => {
    selected.current = task; setSelectedId(task.task_id); setDetail(null); const request = ++detailSeq.current;
    try { const value = await workbenchApi.getWorkbenchTask(task.source_kind, task.source_id, projectId, true); if (request === detailSeq.current) {
      setDetail(value);
      requestAnimationFrame(() => { detailRef.current?.focus(); detailRef.current?.scrollIntoView({ block: 'start' }); });
    } }
    catch (e) { if (request === detailSeq.current) setError(formatApiError(e)); }
  }, [projectId]);
  const back = () => {
    const id = selectedId;
    detailSeq.current++; selected.current = null; setSelectedId(null); setDetail(null);
    requestAnimationFrame(() => Array.from(listRef.current?.querySelectorAll<HTMLButtonElement>('[data-task-id]') ?? []).find(row => row.dataset.taskId === id)?.focus());
  };
  const scoped = list?.sources.some(item => item.truncated);
  const act = useCallback(async (action: 'cancel' | 'reconcile_original', shown: WorkbenchTaskDetail | null) => {
    if (!shown || actionLock.current) return;
    actionLock.current = true; setActing(true); setError(''); setActionResult('');
    let failure = '';
    try {
      if (action === 'cancel' && !await confirm({ title: '取消这项任务？', message: <><strong>{taskTitle(shown.task)}</strong><p>将停止原任务，保留原请求和已有产物。已经发生的费用不会因取消退回；后端确认前任务可能仍在执行。</p></>, confirmLabel: '取消任务', cancelLabel: '继续执行', tone: 'danger' })) return;
      await actOnOriginalTask((await import('../../api.ts')).sdk, shown, action);
      setActionResult(action === 'cancel' ? '已向原任务请求取消，请以更新后的状态为准。' : '已核对原任务；没有提交新的生成。');
    } catch (e) { failure = formatApiError(e); }
    finally { await load(); if (failure) setError(failure); actionLock.current = false; setActing(false); }
  }, [confirm, load]);
  const cancelFromList = useCallback(async (task: WorkbenchTaskSummary) => {
    if (acting) return;
    try { await act('cancel', await workbenchApi.getWorkbenchTask(task.source_kind, task.source_id, projectId)); }
    catch (e) { setError(formatApiError(e)); }
  }, [act, acting, projectId]);
  const refresh = <Button size={embedded ? 'sm' : 'md'} onClick={() => void load()}>刷新</Button>;
  const evidence = detail && <>
    <TaskExecutionProgress detail={detail}/>
    <TaskMetrics metrics={detail.task.metrics} />
    {detail.task.related.material_ids.length > 0 && <GeneratedOutputButton materialIds={detail.task.related.material_ids} />}
    <Inline >{detail.task.related.song_versions.map(ref => <a key={`${ref.version_id}:${ref.material_id}`} className="ds-btn is-quiet is-sm" href={`/music?song=${encodeURIComponent(ref.song_id)}`}>查看歌曲版本 {ref.version}</a>)}</Inline>
    <Section level={4} title="执行步骤">{detail.steps.length > 0 && <Table><thead><tr><Th>步骤</Th><Th>原记录状态</Th></tr></thead><tbody>{detail.steps.map(step => <tr key={step.step_id}><Td><strong>{step.label ?? stepKinds[step.kind]}</strong>{step.error && <small className="ds-hint"><br />{step.error.message}</small>}</Td><Td>{observations[step.status as WorkbenchTaskObservation] ?? step.status}</Td></tr>)}</tbody></Table>}</Section>
    <Section level={4} title="处理入口"><Stack >{detail.actions.map((action, i) => <Card variant="block" key={action.action + i} ><Stack><p>{action.note}</p>{action.method === 'GET' ? <div><a className="ds-btn is-quiet is-sm" href={'/api' + action.path} target="_blank" rel="noreferrer">查看原始记录 ↗</a></div> : !action.submits_new_work && (action.action === 'cancel' || action.action === 'reconcile_original') ? <div><Button size="sm" busy={acting} onClick={() => void act(action.action as 'cancel' | 'reconcile_original', detail)}>{acting ? '正在处理…' : action.action === 'cancel' ? '请求取消原任务' : '核对并取回原任务结果'}</Button></div> : <small className="ds-hint">{action.submits_new_work ? '此操作会启动新的执行，需在原入口确认范围与预算。' : '在原任务入口执行；保留原任务编号和回执。'}</small>}</Stack></Card>)}</Stack></Section>
    <details className="ws-disclosure"><summary>事件记录与来源标识</summary><Stack ><p>{detail.task.source_kind} · {detail.task.source_id} · {detail.task.source_status}</p>{detail.events.map(event => <p key={event.seq}>{event.at} · {event.type}</p>)}{detail.events_truncated && <p>更早事件请查看原始记录。</p>}</Stack></details>
  </>;
  const recovery = detail?.actions.some(action => action.action === 'reconcile_original' && action.method === 'POST' && !action.submits_new_work);
  const unresolved = detail && isUnresolvedTask(detail.task);
  const detailView = <aside ref={detailRef} tabIndex={-1} className="wt-detail" aria-label="任务详情">{embedded && <Button size="sm" icon="arrowLeft" onClick={back}>返回任务列表</Button>}{error && <Alert tone="danger">{error}</Alert>}{actionResult && <Alert tone="ok">{actionResult}</Alert>}<Card variant="sleeve" className="wt-detail-card">{detail ? <><h2 className="ds-section-title is-h3">{taskTitle(detail.task)}</h2>{!unresolved && <p>{detail.task.status_text}</p>}{detail.task.error && <Alert tone="danger" title={detail.task.error.message}>{detail.task.error.fix}</Alert>}
        <p className="ds-hint">执行位置：{executionText(detail.task)}{detail.task.execution?.backend && ` · ${detail.task.execution.backend}`}</p>
        {detail.domain_note && <Alert tone="info">{detail.domain_note}</Alert>}
        {unresolved ? <>
          <Alert tone="info" title="这次任务的最终结果没有确认">记录没有可确认的成功或失败结果，不能据此判断任务现在仍在运行。</Alert>
          <DescriptionList rows={[["所属项目", detail.context?.project_name ?? "项目名称未记录"], ["创建时间", taskDate(detail.task.created_at)], ["已保存产物", detail.task.related.material_ids.length ? detail.task.related.material_ids.length + " 项素材" : "没有已登记的产物"]]} />
          <Section level={4} title="现在需要做什么"><p>{recovery ? '可以查询原任务结果；查询不会重新生成或再次提交。' : detail.task.observation === 'paused_for_human' ? '请回到原项目查看流程提示。' : `你目前无需在这里确认。${detail.steps.some(step => step.external_task_recorded) ? '已有执行记录，但当前没有安全的恢复入口。' : '没有保存外部任务编号和执行回执，系统无法自动查询最终结果。'}这条记录仅保留作历史追溯。`}</p>{recovery && <Button size="sm" busy={acting} onClick={() => void act('reconcile_original', detail)}>查询原任务结果</Button>}</Section>
          {detail.context?.request_summary && <details className="ws-disclosure"><summary>原始任务描述</summary><p className="wt-request">{detail.context.request_summary}</p></details>}
          <details className="ws-disclosure"><summary>查看技术记录</summary>{evidence}</details>
        </> : evidence}
        {detail.task.project_id && <div><a className="ds-btn is-quiet is-sm" href={`/projects/${encodeURIComponent(detail.task.project_id)}/canvas`}>查看原项目 ↗</a></div>}
      </> : !error && <Loading label="正在读取任务详情…" />}</Card></aside>;
  const body = <Stack>
    <Toolbar className="wt-filters"><Field label="任务来源"><Select value={source} onValueChange={e => { setPage(1); setSource(e as typeof source); }}><option value="">全部来源</option>{Object.entries(sources).map(([key, label]) => <option key={key} value={key}>{label}</option>)}</Select></Field>
      <Field label="执行状态"><Select value={observation} onValueChange={e => { setPage(1); setObservation(e as typeof observation); }}><option value="">全部状态</option>{Object.entries(observations).map(([key, label]) => <option key={key} value={key}>{label}</option>)}</Select></Field><span className="ds-hint">{connected ? '实时连接' : '连接中断，可手动刷新'}{projectId ? ' · 当前作品范围' : ' · 所有作品'}</span>{embedded && refresh}</Toolbar>
    {error && !selectedId && <Alert tone="danger">{error}</Alert>}
    {actionResult && !selectedId && <Alert tone="ok">{actionResult}</Alert>}
    {list && <p className="wt-count ds-hint">{scoped ? '当前扫描范围内' : '共'} {list.counts.total} 项 · {list.counts.external_outcome_unknown} 项外部提交未确认 · {list.counts.partial_outputs} 项已有部分产物{projectId && <> · <a className="ds-btn is-quiet is-sm" href="/tasks">查看所有作品</a></>}</p>}
    {list?.sources.filter(item => !item.available || item.truncated).map(item => <Alert key={item.source_kind} tone="info">{sources[item.source_kind]}：{item.reason ?? `已读取最近 ${item.scanned} 项，较早记录请在原入口查看。`}</Alert>)}
    {!list && !error && <Loading label="正在读取任务…" />}
    <div className="wt-layout"><div ref={listRef} className="wt-list" hidden={embedded && selectedId !== null}>{list?.tasks.map(task => <WorkbenchTaskRow key={task.task_id} task={task} selected={selectedId === task.task_id} onSelect={inspect} onCancel={cancelFromList} busy={acting} />)}{list && list.tasks.length === 0 && <EmptyState title={executionView === 'queue' ? '当前没有运行、排队或等待操作的任务。' : executionView === 'unresolved' ? '没有结果未确认的记录。' : '当前范围没有任务。'} hint={executionView === 'queue' ? '新任务开始后会自动显示在这里。' : undefined} />}
      <Pagination page={page} pages={Math.max(1, Math.ceil((observation ? list?.counts.by_observation[observation] ?? 0 : list?.counts.total ?? 0) / pageSize))} setPage={setPage} label="任务分页" /></div>
      {selectedId && (embedded ? detailView : <Dialog open closeOnOverlay size="wide" className="wt-detail-dialog" title="任务详情" onClose={back} footer={refresh}>{detailView}</Dialog>)}</div>
  </Stack>;
  if (embedded) return <section className="workbench-tasks is-embedded" aria-label="创作任务">{body}</section>;
  return <Page role="region" aria-label="创作任务" className="workbench-tasks">
    <PageHeader title="创作任务" actions={refresh}><p className="ds-hint">查看进展、已得到的产物和需要处理的问题。</p></PageHeader>
    {body}
  </Page>;
}
