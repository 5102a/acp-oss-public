import {useCallback,useEffect,useRef,useState} from 'react';
import type {WorkbenchTaskDetail,WorkbenchTaskSummary,WorkbenchExecutionPage} from '@acp/contract/tasks';
import { workbenchApi } from '../../workbench-api.ts';
import { formatApiError } from '../../runtime-api.ts';
import { CardGrid, Inline,Alert,Button,Card,Dialog,Loading,Pagination,StatusChip,useListPreferences,useListPage} from '../../design-system/index.ts';
import {subscribeRuntimeRefresh} from '../workbench/runtime-event-refresh.ts';
import {executionText} from './execution-model.ts';
import {activityPercent,activityText,currentActivity,progressLabels,progressTime,recentActivities} from './progress-model.ts';
import './execution-progress.css';
const terminal=new Set(['succeeded','failed','canceled']);
/** Presentation shared by queue details, task center and every generation workspace. */
export function TaskExecutionProgress({detail}:{detail:WorkbenchTaskDetail}){
  const [all,setAll]=useState(false),[now,setNow]=useState(Date.now);
  const current=currentActivity(detail),events=recentActivities(detail),percent=activityPercent(current);
  const running=!terminal.has(detail.task.observation)&&!detail.task.external_outcome_unknown;
  useEffect(()=>{if(!running)return;const timer=setInterval(()=>setNow(Date.now()),10000);return()=>clearInterval(timer);},[running]);
  const observed=detail.steps.map(step=>step.activity?.observed_at).filter((value):value is string=>Boolean(value)).sort().at(-1);
  const stages=[...new Set(events.slice().reverse().map(item=>item.stage))];
  const title=detail.task.external_outcome_unknown?'最终结果待确认':detail.task.observation==='succeeded'?'执行完成':detail.task.observation==='failed'?'执行失败':detail.task.observation==='canceled'?'已取消':current?activityText(current):detail.task.status_text;
  return <section className="execution-progress" aria-label="细分执行进展">
    <Inline  justify="between"><strong>{title}</strong><span className="ds-hint">{executionText(detail.task)}</span></Inline>
    {percent!==null&&['running','inspecting'].includes(detail.task.observation)&&!detail.task.external_outcome_unknown&&<div className="ep-meter"><progress aria-label="当前步骤进度" value={current!.completed} max={current!.total}/><span>{Math.floor(percent)}%</span></div>}
    {stages.length>0&&<ol className="ep-stages" aria-label="已记录执行步骤">{stages.map(stage=><li key={stage} aria-current={stage===current?.stage?'step':undefined}>{progressLabels[stage]}</li>)}</ol>}
    {!current&&<p className="ds-hint">{running?'正在等待执行端提供细分进展；当前状态以上方记录为准。':'这条历史任务没有记录内部执行步骤。'}</p>}
    {events.length>0&&<div className="ep-events"><Inline  justify="between"><strong>最近动态</strong>{events.length>5&&<Button size="sm" variant="quiet" onClick={()=>setAll(value=>!value)}>{all?'收起记录':'查看全部记录'}</Button>}</Inline>
      <ol aria-label="执行动态">{events.slice(0,all?100:5).map((item,index)=><li key={`${item.at}:${index}`}><time dateTime={item.at}>{progressTime(item.at)}</time><span>{activityText(item)}</span></li>)}</ol>
    </div>}
    {running&&observed&&<p className="ds-hint">{Math.max(0,Math.floor((now-Date.parse(observed))/1000))} 秒前确认状态{current&&<> · 最近进展 {progressTime(current.at)}</>}{current&&now-Date.parse(current.at)>120000?' · 暂未收到新的步骤进展':''}</p>}
    {detail.task.pause_reason&&<Alert tone="warn">{detail.task.pause_reason}</Alert>}
    {detail.task.error&&<Alert tone="danger">{detail.task.error.message}</Alert>}
  </section>;
}
function ProgressCard({task}:{task:WorkbenchTaskSummary}){
  const [open,setOpen]=useState(false),[detail,setDetail]=useState<WorkbenchTaskDetail|null>(null),[error,setError]=useState('');
  useEffect(()=>{
    if(!open)return;let stopped=false,busy=false;
    const load=async()=>{if(busy||document.hidden)return;busy=true;try{const value=await workbenchApi.getWorkbenchTask(task.source_kind,task.source_id,task.project_id??undefined,true);if(!stopped){setDetail(value);setError('');}}catch(cause){if(!stopped)setError(formatApiError(cause));}finally{busy=false;}};
    void load();const timer=setInterval(()=>void load(),5000);return()=>{stopped=true;clearInterval(timer);};
  },[open,task.task_id,task.source_kind,task.source_id,task.project_id]);
  const current=detail?currentActivity(detail):task.activity;
  const line=terminal.has(task.observation)||task.external_outcome_unknown?task.status_text:current?activityText(current):task.status_text;
  const title=task.title.replace(/^画布节点 · /,'');
  return <><Card as="button" variant="block" className="ep-card" aria-label={`查看执行详情：${title}`} aria-haspopup="dialog" aria-expanded={open} onClick={()=>setOpen(true)}>
    <span><strong>{title}</strong><small className="ds-hint">{line} · {executionText(task)}</small></span><StatusChip tone={task.external_outcome_unknown?'stall':task.observation==='failed'?'fail':task.observation==='succeeded'?'done':'run'}>{task.external_outcome_unknown?'结果待确认':task.observation==='queued'?'排队中':task.observation==='succeeded'?'已完成':task.observation==='failed'?'失败':'执行详情'}</StatusChip>
  </Card><Dialog open={open} closeOnOverlay size="wide" title={`${title} · 执行详情`} onClose={()=>setOpen(false)}>
    {error&&<Alert tone="warn">状态暂未更新：{error}</Alert>}{detail?<TaskExecutionProgress detail={detail}/>:!error&&<Loading label="正在读取步骤…"/>}
  </Dialog></>;
}
/** Scope controls identity only; rendering and observations are identical in every host. */
export function ExecutionProgressTasks({projectId,generationId}:{projectId?:string;generationId?:string}){
  const [result,setResult]=useState<WorkbenchExecutionPage|null>(null),[error,setError]=useState('');
  const {pageSize}=useListPreferences(),sequence=useRef(0),busy=useRef<string|null>(null),scope=`${projectId??''}:${generationId??''}`;
  const [page,setPage]=useListPage(JSON.stringify([scope,pageSize]));
  const load=useCallback(async()=>{
    const key=`${projectId??generationId}:${page}:${pageSize}`;if(document.hidden||busy.current===key)return;busy.current=key;const mine=++sequence.current;
    try {const value=await workbenchApi.executionProgress({...(generationId?{generation_id:generationId}:{project_id:projectId}),limit:pageSize,offset:(page-1)*pageSize});if(mine===sequence.current){setResult(value);setError('');setPage(current=>Math.min(current,Math.max(1,Math.ceil(value.total/pageSize))));}}
    catch(cause){if(mine===sequence.current)setError(formatApiError(cause));}finally{if(busy.current===key)busy.current=null;}
  },[projectId,generationId,page,pageSize]);
  useEffect(()=>{setResult(null);},[scope,pageSize]);
  useEffect(()=>{
    if(!projectId&&!generationId)return;
    let pending:ReturnType<typeof setTimeout>|undefined;
    const refresh=async()=>{if(pending)return;pending=setTimeout(()=>{pending=undefined;void load();},750);};
    const dispose=subscribeRuntimeRefresh(refresh,{projectId,focusTarget:window});
    // Only a started read covers the already-open stream's synchronous initial notification.
    const previous=busy.current;void load();
    if(busy.current!==previous){clearTimeout(pending);pending=undefined;}
    const timer=setInterval(()=>void load(),5000);
    return()=>{sequence.current++;clearInterval(timer);if(pending)clearTimeout(pending);dispose();};
  },[load,projectId,generationId]);
  if(!projectId&&!generationId)return null;
  const tasks=result?.tasks??[];
  return <section className="ep-tasks" aria-label="生成执行进展"><Inline  justify="between"><strong>执行进展{result?` · ${result.total} 项`:''}</strong><Button size="sm" variant="quiet" onClick={()=>void load()}>刷新进展</Button></Inline>
    {error&&<Alert tone="warn">{error}</Alert>}{!result&&!error&&<Loading label="正在读取执行进展…"/>}
    {result&&tasks.length===0&&<p className="ds-hint">正在准备任务，执行记录建立后会自动显示。</p>}
    {tasks.length>0&&<CardGrid className="ep-card-grid" role="group" aria-label="任务进展卡片">{tasks.map(task=><ProgressCard key={`${scope}:${task.task_id}`} task={task}/>)}</CardGrid>}
    {result&&result.total>pageSize&&<Pagination page={page} pages={Math.max(1,Math.ceil(result.total/pageSize))} setPage={setPage} label="执行进展分页"/>}
  </section>;
}
