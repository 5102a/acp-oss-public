import type {DatabaseSync} from 'node:sqlite';
import {DramaSopRun,SopExecutionObservation,PlatformError} from '@acp/contract';
import {SqliteSopExecutionRepository} from './execution-bridge.ts';
import {snapshotHash} from '../execution/json-snapshot.ts';

const terminal=new Set(['succeeded','failed','canceled']);
/** Persisted state observation only: no CAS/validator, reconciliation, provider,
 * budget or task state mutation. A terminal job is not content acceptance. */
export class SopExecutionObserver {
 constructor(private readonly db:DatabaseSync){}
 observe(project:string,id:string):SopExecutionObservation{
  const repo=new SqliteSopExecutionRepository(this.db),execution=repo.get(project,id);
  const runRow=this.db.prepare('SELECT revision,state_json FROM drama_sop_runs WHERE project_id=? AND run_id=?').get(project,execution.sop_run_id);
  if(!runRow)throw new PlatformError('TASK_NOT_FOUND','SOP运行不存在','核对执行所属项目与运行。',404);
  const run=DramaSopRun.parse(JSON.parse(String(runRow.state_json)));
  if(run.project_id!==project||run.run_id!==execution.sop_run_id||run.revision!==runRow.revision)throw Error('SOP_OBSERVE_RUN_IDENTITY_MISMATCH');
  const jobs=execution.jobs.map(entry=>{
   const actualId=entry.job_id??repo.findJob(project,entry.idempotency_key);
   if(!actualId)return{job_id:null,node_id:entry.node_id,status:'not_submitted',updated_at:null,event_seq:0,runs:[],children:[]};
   const row=this.db.prepare('SELECT * FROM graph_jobs WHERE job_id=?').get(actualId);if(!row)throw Error('SOP_OBSERVE_JOB_MISSING');
   const view={job_id:actualId,project_id:String(row.project_id),node_id:String(row.node_id),status:String(row.status),run_ids:JSON.parse(String(row.run_ids_json)),outputs:JSON.parse(String(row.outputs_json))} as Parameters<typeof repo.verifyJob>[2];
   repo.verifyJob(execution,entry,view);
   if(new Set(view.run_ids).size!==view.run_ids.length)throw Error('SOP_OBSERVE_RUN_DUPLICATE');
   const runs=view.run_ids.map(node_run_id=>{
    const node=this.db.prepare('SELECT * FROM graph_node_runs WHERE node_run_id=?').get(node_run_id);
    if(!node||node.project_id!==project||node.node_id!==entry.node_id||node.graph_revision!==entry.snapshot.graph_revision||node.node_hash!==entry.snapshot.node_hash||snapshotHash(JSON.parse(String(node.inputs_json)))!==snapshotHash(entry.snapshot.input_material_ids))throw Error('SOP_OBSERVE_NODE_IDENTITY_MISMATCH');
    return{node_run_id,status:String(node.status)};
   });
   const hasChildren=this.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='drama_sop_cloud_tasks'").get();
   const children=hasChildren?this.db.prepare('SELECT * FROM drama_sop_cloud_tasks WHERE graph_job_id=?').all(actualId).map(child=>{
    if(child.project_id!==project||child.execution_id!==execution.execution_id||child.sop_run_id!==execution.sop_run_id||child.stage!==execution.stage||child.sop_revision!==execution.expected_revision||!view.run_ids.includes(String(child.parent_node_run_id)))throw Error('SOP_OBSERVE_CHILD_IDENTITY_MISMATCH');
    const physical=this.db.prepare('SELECT * FROM graph_node_runs WHERE node_run_id=?').get(String(child.child_run_id)),frozen=JSON.parse(String(child.node_json));
    const task=execution.profile.cloud_plan?.tasks.find(t=>t.task_key===child.task_key);
    if(!task||snapshotHash(task.workflow_node)!==snapshotHash(frozen)||task.workflow_sha256!==child.workflow_sha256)throw Error('SOP_OBSERVE_CHILD_PROFILE_MISMATCH');
    if(!physical||physical.project_id!==project||physical.node_id!==frozen.id||physical.node_hash!==snapshotHash(frozen)||physical.graph_revision!==entry.snapshot.graph_revision)throw Error('SOP_OBSERVE_CHILD_NODE_MISMATCH');
    const frozenInputs=JSON.parse(String(child.inputs_json)),inputIds=Object.fromEntries(Object.entries(frozenInputs).map(([port,b])=>[port,(b as any).ref?.material_id??(b as any).source_ref?.material_id]));
    if(snapshotHash(JSON.parse(String(physical.inputs_json)))!==snapshotHash(inputIds))throw Error('SOP_OBSERVE_CHILD_INPUT_MISMATCH');
    const provider=this.db.prepare('SELECT * FROM graph_provider_tasks WHERE node_run_id=?').get(String(child.child_run_id));
    if(provider&&(provider.provider!=='runninghub'||provider.workflow_id!==frozen.params.workflow_id||provider.workflow_revision!==frozen.params.workflow_revision||provider.request_hash!==child.provider_request_sha256||provider.external_task_id!==child.provider_task_id))throw Error('SOP_OBSERVE_PROVIDER_IDENTITY_MISMATCH');
    return{child_run_id:String(child.child_run_id),status:String(child.state),provider_status:provider?String(provider.state):null};
   }):[];
   const hasEvents=this.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='graph_job_events'").get(),event_seq=hasEvents?Number(this.db.prepare('SELECT COALESCE(MAX(seq),0) n FROM graph_job_events WHERE job_id=?').get(actualId)!.n):0;
   return{job_id:actualId,node_id:entry.node_id,status:view.status,updated_at:row.updated_at===null?null:String(row.updated_at),event_seq,runs,children};
  });
  const current=run.stages.find(s=>s.stage===execution.stage);
  return SopExecutionObservation.parse({schema:'sop-execution-observation-v1',status:'observed',read_only:true,observation_only:true,no_execution_permit:true,project_id:project,run_id:run.run_id,execution_id:id,stage:execution.stage,attempt:execution.attempt,expected_revision:execution.expected_revision,current_revision:run.revision,execution_status:execution.status,
   revoked:Boolean(execution.cancellation_receipts?.length||run.current_stage!==execution.stage||current?.attempt!==execution.attempt||run.revision!==execution.expected_revision||['canceled','completed'].includes(run.status)),
   terminal:jobs.length>0&&jobs.every(j=>j.job_id&&terminal.has(j.status)),has_unknown:execution.status==='submission_unknown'||jobs.some(j=>j.children.some(c=>c.status==='submission_unknown'||c.provider_status==='unknown')),
   jobs});
 }
}
