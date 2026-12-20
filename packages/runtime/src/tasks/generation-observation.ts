import { ExecutionActivity, type WorkbenchTaskSummary, type WorkbenchTaskDetail } from '@acp/contract';
import type { Store } from '../db.ts';
import type { StatementSync } from 'node:sqlite';
import { readExecutionProgress } from '../execution/execution-progress.ts';
type Row = Record<string, any>;
const SCAN_CAP = 500;
type NodeFacts = { provider: Row | null; activity: ExecutionActivity | null; outputs_json: unknown; waiting: boolean };
const parse = (value: unknown, fallback: any = {}) => { try { return typeof value === 'string' ? JSON.parse(value) : fallback; } catch { return fallback; } };
const terminal = (state: string) => ['succeeded','failed','canceled'].includes(state);
/** Source adapters retain each scheduler's original identity; a node owned by a durable job/workitem is counted there once. */
export class GenerationObservation {
  private promptMaterials?: StatementSync;
  constructor(private readonly store: Store) {}
  rows(projectId?: string, sourceId?: string, activeOnly = false): { rows: Row[]; total: number } {
    const db = this.store.db, parts: string[] = [];
    if (this.store.hasTable('generation_tasks')) parts.push("SELECT 'inline:'||task_id source_id,project_id,title,state,location,backend,model,source_json,queued_at created_at,started_at,COALESCE(finished_at,started_at,queued_at) updated_at,finished_at,error_json,'inline' origin FROM generation_tasks");
    if (this.store.hasTable('prompt_enhancements')) parts.push("SELECT 'prompt:'||e.enhancement_id,e.project_id,CASE WHEN json_extract(e.request_json,'$.target.point') LIKE 'prompt.generator.%' THEN '提示词生成' ELSE '提示词增强' END||' · '||COALESCE(json_extract(e.result_json,'$.model'),json_extract(e.request_json,'$.target.model'),'文字'),e.state,'api',NULL,json_extract(e.result_json,'$.text_model'),json_object('enhancement_id',e.enhancement_id),e.created_at,NULL,e.created_at,NULL,e.error_json,'prompt' FROM prompt_enhancements e WHERE " + (this.store.hasTable('generation_tasks') ? "NOT EXISTS(SELECT 1 FROM generation_tasks g WHERE g.task_id='enhancement:'||e.enhancement_id)" : '1=1')); 
    if (this.store.hasTable('graph_node_runs')) parts.push("SELECT 'node:'||n.node_run_id,n.project_id,'同步节点 · '||n.node_id,n.status,'unknown',NULL,NULL,json_object('node_run_id',n.node_run_id,'node_id',n.node_id),n.created_at,n.created_at,COALESCE(n.finished_at,n.created_at),n.finished_at,n.error_json,'node' FROM graph_node_runs n WHERE " + [this.store.hasTable('graph_jobs') ? "n.node_run_id NOT IN (SELECT r.value FROM graph_jobs j,json_each(j.run_ids_json) r WHERE r.type='text')" : '1=1', this.store.hasTable('workitems') ? "NOT EXISTS(SELECT 1 FROM workitems w WHERE w.idempotency_key='graph_'||n.node_run_id)" : '1=1'].join(' AND '));
    if (this.store.hasTable('tasks')) parts.push("SELECT 'legacy:'||t.task_handle,json_extract(t.inputs_json,'$.project_id'),'生成任务 · '||t.pipeline,t.status,CASE WHEN r.adapter_id='runninghub' THEN 'cloud' WHEN r.adapter_id='comfyui' THEN 'local' ELSE 'unknown' END,r.adapter_id,NULL,json_object('task_handle',t.task_handle),t.created_at,CASE WHEN t.status<>'queued' THEN r.created_at END,t.updated_at,CASE WHEN t.status IN ('succeeded','failed','canceled') THEN t.updated_at END,CASE WHEN t.error_message IS NOT NULL THEN json_object('code',t.error_code,'message',t.error_message,'fix',t.error_fix) END,'legacy' FROM tasks t LEFT JOIN resolutions r ON r.run_id=t.run_id");
    if (this.store.hasTable('asr_transcriptions')) parts.push("SELECT 'asr:'||transcription_id,project_id,'本地语音转写与字幕',status,'local','r2t2',NULL,json_object('transcription_id',transcription_id),created_at,created_at,COALESCE(finished_at,created_at),finished_at,error_json,'asr' FROM asr_transcriptions");
    if (this.store.hasTable('h3_motion_sop_runs')) parts.push("SELECT 'motion:'||h.run_id||':'||json_extract(s.value,'$.stage'),h.project_id,'本地H3动作迁移 · '||CASE json_extract(s.value,'$.stage') WHEN 'S1' THEN '资产准备与生成' ELSE '视频推理' END,CASE json_extract(s.value,'$.status') WHEN 'passed' THEN 'succeeded' WHEN 'review_pending' THEN 'succeeded' WHEN 'blocked' THEN 'failed' WHEN 'invalidated' THEN 'failed' ELSE json_extract(s.value,'$.status') END,'local','comfyui.direct',CASE WHEN json_extract(s.value,'$.stage')='S4' THEN 'MiniMax H3' END,json_object('motion_run_id',h.run_id,'stage',json_extract(s.value,'$.stage'),'external_task_id',json_extract(s.value,'$.outputs.task_id')),json_extract(h.state_json,'$.created_at'),NULL,json_extract(h.state_json,'$.updated_at'),NULL,CASE WHEN json_extract(s.value,'$.status') IN ('blocked','invalidated') THEN json_object('message',json_extract(s.value,'$.reason'),'fix','读取原SOP阶段与执行回执，核对原任务后恢复；不重复提交。') END,'motion' FROM h3_motion_sop_runs h,json_each(h.state_json,'$.stages') s WHERE json_extract(s.value,'$.stage') IN ('S1','S4') AND json_extract(s.value,'$.attempt')>0 AND json_extract(s.value,'$.status')<>'pending'");
    if (!parts.length) return { rows: [], total: 0 };
    const where: string[] = [], args: string[] = [];
    if (projectId) { where.push('project_id=?'); args.push(projectId); }
    if (sourceId) { where.push('source_id=?'); args.push(sourceId); }
    // Build the pending provider set through its state index before matching nodes.
    if (activeOnly) where.push("(state NOT IN ('succeeded','failed','canceled') OR json_extract(error_json,'$.code')='GENERATION_HOST_INTERRUPTED'" + (this.store.hasTable('graph_provider_tasks') ? " OR (origin='node' AND json_extract(source_json,'$.node_run_id') IN (SELECT p.node_run_id FROM graph_provider_tasks p WHERE p.state IN ('submitting','submitted','unknown')))" : '') + ')');
    const from = 'FROM (' + parts.join(' UNION ALL ') + ')' + (where.length ? ' WHERE ' + where.join(' AND ') : '');
    // A compound ORDER BY lets SQLite merge source scans using their time indexes.
    const select = where.length ? 'SELECT * ' + from : parts.map(part => 'SELECT * FROM (' + part + ')').join(' UNION ALL ');
    const rows = db.prepare(select + ' ORDER BY updated_at DESC,source_id LIMIT ' + SCAN_CAP).all(...args) as Row[];
    const total = rows.length < SCAN_CAP ? rows.length : Number(db.prepare('SELECT COUNT(*) n ' + from).get(...args)!.n);
    return { rows, total };
  }
  summaries(rows: Row[]): WorkbenchTaskSummary[] {
    const ids = [...new Set(rows.map(row => parse(row.source_json)?.node_run_id).filter((id): id is string => typeof id === 'string' && id.length > 0))];
    const facts = new Map(ids.map(id => [id, { provider: null, activity: null, outputs_json: undefined, waiting: false } as NodeFacts]));
    const providers = ids.length > 0 && this.store.hasTable('graph_provider_tasks'), progress = ids.length > 0 && this.store.hasTable('execution_progress'), queue = ids.length > 0 && this.store.hasTable('cloud_execution_queue');
    // SQLite otherwise prefers the unique key index and reparses the full history.
    const progressIndex = progress && this.store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND tbl_name='execution_progress' AND name='idx_execution_progress_current'").get() ? ' INDEXED BY idx_execution_progress_current' : '';
    for (let i = 0; i < ids.length; i += 400) {
      const batch = ids.slice(i, i + 400), placeholders = batch.map(() => '?').join(','), keys = batch.map(id => 'node:' + id);
      for (const row of this.store.db.prepare(`SELECT node_run_id,outputs_json FROM graph_node_runs WHERE node_run_id IN (${placeholders})`).all(...batch)) facts.get(String(row.node_run_id))!.outputs_json = row.outputs_json;
      if (providers) for (const row of this.store.db.prepare(`SELECT node_run_id,provider,state,external_task_id FROM graph_provider_tasks WHERE node_run_id IN (${placeholders})`).all(...batch)) facts.get(String(row.node_run_id))!.provider = row;
      // Only the latest activity affects list state. Task detail still validates the full snapshot.
      if (progress) for (const row of this.store.db.prepare(`SELECT execution_key,snapshot_json -> '$.current' AS activity_json FROM execution_progress${progressIndex} WHERE execution_key IN (${placeholders})`).all(...keys)) facts.get(String(row.execution_key).slice(5))!.activity = ExecutionActivity.parse(JSON.parse(String(row.activity_json)));
      if (queue) for (const row of this.store.db.prepare(`SELECT execution_key FROM cloud_execution_queue WHERE state='queued' AND execution_key IN (${placeholders})`).all(...keys)) facts.get(String(row.execution_key).slice(5))!.waiting = true;
    }
    return rows.map(row => this.summary(row, facts));
  }
  summary(row: Row, nodeFacts?: Map<string, NodeFacts>): WorkbenchTaskSummary {
    const source = parse(row.source_json), facts = nodeFacts?.get(source.node_run_id);
    const activity = facts ? facts.activity : source.node_run_id ? readExecutionProgress(this.store, 'node:' + source.node_run_id)?.current ?? null : null;
    const provider = facts ? facts.provider : source.node_run_id && this.store.hasTable('graph_provider_tasks') ? this.store.db.prepare('SELECT provider,state,external_task_id FROM graph_provider_tasks WHERE node_run_id=?').get(source.node_run_id) : null;
    const backend = provider?.provider ?? row.backend;
    const unresolved = row.state === 'unknown' || row.state === 'reconciling' || provider?.state === 'unknown' || (terminal(row.state) && ['submitting','submitted'].includes(String(provider?.state)));
    const waiting = !terminal(row.state) && (activity?.stage === 'queued' || (facts ? facts.waiting : source.node_run_id && this.store.hasTable('cloud_execution_queue') && this.store.db.prepare("SELECT 1 FROM cloud_execution_queue WHERE execution_key=? AND state='queued'").get('node:' + source.node_run_id)));
    const failure = parse(row.error_json,null);
    // ASR storage keeps cancellation as a failed execution with its original reason.
    const canceled = row.origin === 'asr' && failure?.code === 'ASR_CANCELED';
    const state = canceled ? 'canceled' : waiting ? 'queued' : ['queued','running','inspecting','reconciling','succeeded','failed','canceled'].includes(row.state) ? row.state : 'outcome_unknown';
    const location = backend?.startsWith('runninghub') ? 'cloud' : backend?.startsWith('comfyui') ? 'local' : row.location;
    const outputs = source.transcription_id ? Object.values(parse(this.store.db.prepare('SELECT response_json FROM asr_transcriptions WHERE transcription_id=?').get(source.transcription_id)?.response_json)?.outputs ?? {}).filter((id): id is string=>typeof id==='string') : source.node_run_id ? Object.values(parse(facts ? facts.outputs_json : this.store.db.prepare('SELECT outputs_json FROM graph_node_runs WHERE node_run_id=?').get(source.node_run_id)?.outputs_json)) as string[]
      : source.enhancement_id ? (this.promptMaterials ??= this.store.db.prepare("SELECT m.material_id FROM materials_v2 m LEFT JOIN generated_output_retention r ON r.material_id=m.material_id WHERE json_valid(m.metadata_json) AND json_extract(m.metadata_json,'$.prompt_asset.enhancement_id')=? AND r.expired_at IS NULL")).all(source.enhancement_id).map(m=>String(m.material_id))
      : source.task_handle ? this.store.db.prepare('SELECT material_id FROM materials WHERE task_handle=?').all(source.task_handle).map(m=>String(m.material_id)) : [];
    const status = state === 'queued' ? '排队中，尚未开始执行' : state === 'running' ? '生成中' : state === 'succeeded' ? '生成完成（不代表质量认可）' : state === 'failed' ? '生成失败；原请求与回执保留' : state === 'canceled' ? '已取消' : '保留原任务并只读核对，不重复提交';
    return { task_id: 'generation:' + row.source_id, source_kind:'generation',source_id:row.source_id,project_id:row.project_id,title:row.title,
      source_status:row.state,observation:state,status_text:status,external_outcome_unknown:unresolved || failure?.code==='GENERATION_HOST_INTERRUPTED',partial_outputs:row.state!=='succeeded'&&outputs.length>0,
      progress:null,pause_reason:null,error:failure ? {code:failure.code??null,message:failure.message??'生成失败',fix:failure.fix??null}:null,
      related:{node_id:source.node_id??null,pipeline_id:null,recipe_id:null,material_ids:outputs,song_versions:[],delivery_version:null},
      created_at:row.created_at,updated_at:row.updated_at,finished_at:row.finished_at,execution:{location,basis:location==='unknown'?'unknown':'recorded',backend:backend??null},...(activity ? {activity} : {}) };
  }
  detail(row: Row): WorkbenchTaskDetail {
    const task = this.summary(row), source = parse(row.source_json), enc = encodeURIComponent;
    const provider = source.node_run_id && this.store.hasTable('graph_provider_tasks') ? this.store.db.prepare('SELECT state,external_task_id FROM graph_provider_tasks WHERE node_run_id=?').get(source.node_run_id) : null;
    const actions: WorkbenchTaskDetail['actions'] = [];
    if(source.motion_run_id) actions.push({action:'inspect',method:'GET',path:'/projects/'+enc(row.project_id)+'/h3-motion-sop-runs/'+enc(source.motion_run_id),submits_new_work:false,note:'读取原本地SOP阶段与回执，不提交新推理'});
    if(source.transcription_id) actions.push({action:'inspect',method:'GET',path:'/projects/'+enc(row.project_id)+'/asr/'+enc(source.transcription_id),submits_new_work:false,note:'读取原转写结果，不重复识别'});
    if(source.enhancement_id) actions.push({action:'inspect',method:'GET',path:'/projects/'+enc(row.project_id)+'/prompt-enhancements/'+enc(source.enhancement_id),submits_new_work:false,note:'原提示词、模型与调用回执；不再次调用模型'});
    if(source.node_run_id) actions.push({action:'inspect',method:'GET',path:'/graph/node-runs/'+enc(source.node_run_id),submits_new_work:false,note:'读取原节点运行历史，不重新生成'});
    if(source.task_handle) actions.push({action:'inspect',method:'GET',path:'/status/'+enc(source.task_handle),submits_new_work:false,note:'原API生成任务'});
    if (source.transcription_id && row.state === 'running') actions.push({action:'cancel',method:'POST',path:'/projects/'+enc(row.project_id)+'/asr/'+enc(source.transcription_id)+'/cancel',submits_new_work:false,note:'停止原本地转写，保留请求与已有产物，不重新识别'});
    const original = source.original_prompt ?? (source.enhancement_id ? parse(this.store.db.prepare('SELECT request_json FROM prompt_enhancements WHERE enhancement_id=?').get(source.enhancement_id)?.request_json)?.original_prompt : null);
    const context = { project_name: row.project_id ? this.store.getProject(row.project_id)?.name ?? null : null, request_summary: typeof original === 'string' ? original.slice(0, 1000) : null };
    const events = [{type:'queued',at:row.created_at},...(row.started_at?[{type:'started',at:row.started_at}]:[]),...(row.finished_at?[{type:row.state,at:row.finished_at}]:[])].map((event,seq)=>({...event,seq,payload:{}}));
    return {schema:'acp-workbench-task-v1',task,context,steps:[{step_id:row.source_id,kind:'generation',label:row.model??null,status:row.state,provider_state:typeof provider?.state === 'string' ? provider.state : null,external_task_recorded:Boolean(provider?.external_task_id || source.external_task_id),output_material_ids:task.related.material_ids,error:task.error,created_at:row.created_at,finished_at:row.finished_at}],events,events_truncated:false,actions,domain_note:'统一生成队列保留原调度器与付费门禁。中断或外部结果未核实时只核对原记录，不自动重投。'};
  }
}
