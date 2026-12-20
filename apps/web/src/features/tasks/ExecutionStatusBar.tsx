import React, { useCallback, useEffect, useRef, useState } from 'react';
import { LazySuspense } from "../../lazy-recovery.tsx";
import type { WorkbenchTaskList, WorkbenchTaskSummary } from '@acp/contract/tasks';
import { workbenchApi } from '../../workbench-api.ts';
import { UiIcon } from '../../UiIcon.tsx';
import { Alert, Button, Dialog, Loading, StatusChip, Tabs, Tooltip } from '../../design-system/index.ts';
import { subscribeRuntimeRefresh } from '../workbench/runtime-event-refresh.ts';
import { executionClock, executionCounts, executionText, taskTitle } from './execution-model.ts';
import './execution-status.css';
const GeneratedResults = React.lazy(() => import('../assets/AssetsLibrary.tsx').then(module => ({ default: module.GeneratedResults })));

const TaskPanel = React.lazy(() => import('./WorkbenchTasksPanel.tsx').then(module => ({ default: module.WorkbenchTasksPanel })));
/** Only this small clock ticks; the page and the task dialog never rerender each second. */
function ExecutionClock({ task, live }: { task: WorkbenchTaskSummary; live: boolean }) {
  const start = task.metrics?.execution.from, [now, setNow] = useState(Date.now);
  const elapsed = live && task.metrics?.execution.state === 'elapsed';
  useEffect(() => { if (!elapsed) return; const timer = window.setInterval(() => setNow(Date.now()), 1000); return () => window.clearInterval(timer); }, [elapsed]);
  const from = start ? Date.parse(start) : NaN;
  const value = elapsed && Number.isFinite(from) ? now - from : task.metrics?.execution.milliseconds;
  return value != null ? <span className="execution-clock" aria-label="当前执行阶段耗时">{executionClock(value)}</span> : null;
}

export function ExecutionStatusBar() {
  const [list, setList] = useState<WorkbenchTaskList | null>(null), [error, setError] = useState(false), [open, setOpen] = useState(false);
  const [connected, setConnected] = useState(true);
  const [view, setView] = useState<'queue' | 'unresolved' | 'results'>('queue');
  const sequence = useRef(0);
  const inFlight = useRef(false);
  const load = useCallback(async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    const current = ++sequence.current;
    try { const value = await workbenchApi.listWorkbenchTasks({ active_only: true, execution_view: 'queue', limit: 12 }, true); if (current === sequence.current) { setList(value); setError(false); } }
    catch { if (current === sequence.current) setError(true); }
    finally { inFlight.current = false; }
  }, []);
  useEffect(() => {
    let lastRead = 0, live = false, disconnectedAt = Date.now();
    let timer: number | undefined;
    const refresh = async () => {
      if (document.hidden || timer !== undefined) return;
      timer = window.setTimeout(() => { timer = undefined; if (!document.hidden) { lastRead = Date.now(); void load(); } }, 500);
    };
    const dispose = subscribeRuntimeRefresh(refresh, { initialRead: true, focusTarget: window, onConnection: state => {
      const next = state === 'connected';
      if (live && !next) disconnectedAt = Date.now();
      live = next; setConnected(live);
    } });
    const fallback = window.setInterval(() => {
      const now = Date.now();
      if (!document.hidden && now - lastRead >= (live ? 30000 : 5000) && (live || now - disconnectedAt >= 5000)) { lastRead = now; void load(); }
    }, 5000);
    return () => { sequence.current++; window.clearInterval(fallback); window.clearTimeout(timer); dispose(); };
  }, [load]);
  const counts = executionCounts(list), limited = list?.sources.some(source => !source.available || source.truncated), unavailable = error || Boolean(list && !list.counts.by_execution);
  const current = (location: string) => list?.tasks.find(task => task.execution?.location === location && ['running','inspecting'].includes(task.observation) && !task.external_outcome_unknown);
  const cloud = current('cloud'), local = current('local');
  const tip = <span className="execution-tip">
    <strong>{unavailable ? '队列汇总暂不可用，点击查看或重试' : !list ? '正在读取任务状态' : `${counts.running} 项执行中 · ${counts.queued} 项排队 · ${counts.attention} 项其他状态`}</strong>
    {list?.tasks.slice(0, 3).map(task => <span key={task.task_id}>{taskTitle(task)} · {executionText(task)} · {task.status_text}</span>)}
    {limited && <span>部分来源不可用或超过扫描范围，计数仅覆盖已读取记录。</span>}
    {!connected && <span>实时连接重连中，每 5 秒自动刷新；也可点击刷新。</span>}
    <span>点击展开队列与任务详情</span>
  </span>;
  return <div className="execution-status-bar">
    <Tooltip text={tip}><Button variant="quiet" size="sm" className="execution-trigger" aria-label="查看运行状态与任务队列" aria-haspopup="dialog" aria-expanded={open} onClick={() => { setView('queue'); setOpen(true); void load(); }}>
      {!list || unavailable ? <><UiIcon name={unavailable ? 'circleAlert' : 'list'} size={14} /><span>{unavailable ? '任务状态暂不可用' : '正在读取队列'}</span></> : <>
        <StatusChip tone={counts.cloud?.running ? 'run' : 'neutral'}><span className="execution-segment" aria-label={`云端 ${counts.cloud?.running ?? 0} 项执行中`}><UiIcon name="cloud" size={14} /><span>云端 <strong>{counts.cloud?.running ?? 0}</strong></span>{cloud && <ExecutionClock task={cloud} live={connected} />}</span></StatusChip>
        <StatusChip tone={counts.local?.running ? 'run' : 'neutral'}><span className="execution-segment" aria-label={`本地 ${counts.local?.running ?? 0} 项执行中`}><UiIcon name="monitor" size={14} /><span>本地 <strong>{counts.local?.running ?? 0}</strong></span>{local && <ExecutionClock task={local} live={connected} />}</span></StatusChip>
        <StatusChip tone={counts.api?.running ? 'run' : 'neutral'}><span className="execution-segment" aria-label={`API ${counts.api?.running ?? 0} 项执行中`}>API <strong>{counts.api?.running ?? 0}</strong></span></StatusChip>
        <StatusChip><span className="execution-segment"><UiIcon name="list" size={14} /><span>排队 <strong>{counts.queued}</strong></span></span></StatusChip>
        {counts.mixed?.running ? <StatusChip tone="run">{counts.mixed.running} 混合执行</StatusChip> : null}
        {counts.unknown?.running ? <StatusChip tone="run">{counts.unknown.running} 执行中 · 位置待确认</StatusChip> : null}
        {counts.attention > 0 && <StatusChip tone="stall">{counts.attention} 其他状态</StatusChip>}
        {!connected && <StatusChip tone="stall">定时更新</StatusChip>}
        {limited && <span aria-label="部分来源状态不完整">*</span>}
      </>}
      <UiIcon name="chevronDown" size={12} />
    </Button></Tooltip>
    <Button size="sm" variant="quiet" onClick={() => { setView('results'); setOpen(true); }}>生成结果</Button>
    {open && <Dialog open closeOnOverlay onClose={() => setOpen(false)} title="运行状态与任务队列" size="large" className="execution-dialog" description="当前队列展示可确认的执行、排队或等待操作的任务。最终结果未确认的记录单独列出，不能据此判断仍在运行。" footer={<a className="ds-btn is-quiet is-sm" href="/tasks">打开完整任务中心 ↗</a>}>
      {error && <Alert tone="warn">顶部状态暂未更新，以下队列可独立刷新。</Alert>}
      <Tabs aria-label="队列范围" value={view} onChange={value => setView(value as typeof view)} items={[{ value: 'queue', label: '当前队列' }, { value: 'unresolved', label: '未确认的结果' }, { value: 'results', label: '生成结果 · 保留 7 天' }]} />
      <LazySuspense fallback={<Loading block label="正在读取任务队列…" />}>{view === 'results' ? <GeneratedResults /> : <TaskPanel key={view} embedded activeOnly executionView={view} />}</LazySuspense>
    </Dialog>}
  </div>;
}
