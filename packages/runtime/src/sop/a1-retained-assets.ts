import {createHash} from 'node:crypto';
import type {DatabaseSync} from 'node:sqlite';
import {DramaSopRun,DramaSopArtifactRef,SopCloudPlan} from '@acp/contract';
import {snapshotHash} from '../execution/json-snapshot.ts';
import {SqliteSopExecutionRepository} from './execution-bridge.ts';
import {verifySopCloudTaskSource,type SopCloudCas} from './cloud-stage-producer.ts';
export type A1RetainedAssetBinding={kind:'character'|'scene'|'prop'|'voice';logical_id:string;state_id?:string;artifact:ReturnType<typeof DramaSopArtifactRef.parse>};
const key=(b:{kind:string;logical_id:string;state_id?:string})=>snapshotHash([b.kind,b.logical_id,b.state_id??null]);
function check(v:unknown,code:string):asserts v{if(!v)throw Error('SOP_A1_RETAINED_'+code);}
function bytes(cas:SopCloudCas,project:string,ref:ReturnType<typeof DramaSopArtifactRef.parse>,mime?:string){
 const d=cas.getMaterialV2(ref.material_id),b=cas.readMaterialV2Bytes(ref.material_id),rev=d.metadata_json.production_artifact_revision??d.metadata_json.artifact_revision??d.metadata_json.revision??1;
 check(d.project_id===project&&d.material_id===ref.material_id&&d.sha256===ref.sha256&&rev===ref.revision&&d.size_bytes===b.bytes.length&&d.mime_type===b.mime&&createHash('sha256').update(b.bytes).digest('hex')===ref.sha256,'CAS_IDENTITY');if(mime)check(d.mime_type===mime,'CAS_MIME');return{descriptor:d,bytes:b.bytes};
}
/** Read-only provenance check. Retention never accepts creative quality or substitutes for new A1 review. */
export function verifyA1RetainedAssets(input:{db:DatabaseSync;cas:SopCloudCas;run:unknown;plan:unknown}):A1RetainedAssetBinding[]{
 return verifyChain(input,new Set(),0);
}
function verifyChain(input:{db:DatabaseSync;cas:SopCloudCas;run:unknown;plan:unknown},ancestors:Set<string>,depth:number):A1RetainedAssetBinding[]{
 const run=DramaSopRun.parse(input.run),plan=SopCloudPlan.parse(input.plan);
 const retained=(plan as SopCloudPlan & {retained_assets?:{source_execution_id:string;asset_bindings:A1RetainedAssetBinding[]}}).retained_assets;
 if(!retained)return[];
 check(depth<8,'CHAIN_DEPTH_EXCEEDED');check(!ancestors.has(retained.source_execution_id),'CHAIN_CYCLE');
 const visited=new Set(ancestors);visited.add(retained.source_execution_id);
 check(run.current_stage==='A1','CURRENT_STAGE');check(retained.asset_bindings.length>0,'EMPTY');
 const parents=run.stages.slice(0,run.stages.findIndex(s=>s.stage==='A1'));check(parents.length===3&&parents.every(s=>s.status==='accepted'&&s.seal_sha256),'PARENTS_NOT_ACCEPTED');
 const repo=new SqliteSopExecutionRepository(input.db),old=repo.get(run.project_id,retained.source_execution_id);
 check(old.project_id===run.project_id&&old.sop_run_id===run.run_id&&old.stage==='A1'&&['awaiting_validation','validated'].includes(old.status),'SOURCE_EXECUTION');
 check(snapshotHash(old.parent_seals)===snapshotHash(parents.map(s=>s.seal_sha256)),'PARENT_SEALS_CHANGED');
 const output=old.outputs.filter(o=>o.slot==='assets');check(output.length===1,'ASSETS_OUTPUT');const document=bytes(input.cas,run.project_id,output[0]!.artifact);
 check(['application/json','text/plain'].includes(document.descriptor.mime_type),'ASSETS_MIME');
 const mapping=old.profile.outputs.filter(o=>o.slot==='assets');check(mapping.length===1,'OUTPUT_MAPPING');const entry=old.jobs.find(j=>j.node_id===mapping[0]!.node_id);check(entry?.job_id,'OWNED_JOB');
 const row=input.db.prepare('SELECT * FROM graph_jobs WHERE job_id=?').get(entry.job_id);check(row?.status==='succeeded','JOB_NOT_SUCCEEDED');
 const job={job_id:String(row.job_id),project_id:String(row.project_id),node_id:String(row.node_id),status:String(row.status),run_ids:JSON.parse(String(row.run_ids_json)),outputs:JSON.parse(String(row.outputs_json))} as Parameters<typeof repo.verifyJob>[2];
 repo.verifyJob(old,entry,job);repo.verifyOutput(old,entry,job,mapping[0]!.port,document.descriptor);
 const doc=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(document.bytes));check(doc?.schema==='drama-sop-assets-v1'&&Array.isArray(doc.bindings),'ASSETS_SCHEMA');
 const oldPlan=SopCloudPlan.parse(old.profile.cloud_plan),newKeys=new Set(plan.tasks.flatMap(t=>t.expected_outputs.map(o=>key({kind:o.role,logical_id:o.logical_id,...(o.state_id?{state_id:o.state_id}:{})}))));
 // Reconstruct the entire prior assets manifest, including inherited members.
 // A requested member alone cannot legitimise a tampered old manifest.
 const closure=verifyChain({...input,plan:oldPlan},visited,depth+1);
 for(const task of oldPlan.tasks){
  const children=input.db.prepare('SELECT child_run_id FROM drama_sop_cloud_tasks WHERE project_id=? AND execution_id=? AND task_key=?').all(run.project_id,old.execution_id,task.task_key);check(children.length===1,'CHILD_AMBIGUOUS');
  const verified=verifySopCloudTaskSource(input.db,input.cas,String(children[0]!.child_run_id));
  check(verified.row.sop_run_id===run.run_id&&verified.row.stage==='A1'&&verified.row.execution_id===old.execution_id&&verified.row.graph_job_id===job.job_id&&job.run_ids.includes(verified.row.parent_node_run_id),'CHILD_OUTPUT_IDENTITY');
  check(snapshotHash(JSON.parse(verified.row.parent_seals_json))===snapshotHash(old.parent_seals)&&snapshotHash(JSON.parse(verified.row.parent_refs_json))===snapshotHash(parents.flatMap(s=>s.outputs.map(o=>({stage:s.stage,slot:o.slot,artifact:o.artifact})))),'CHILD_PARENTS');
  for(const expected of task.expected_outputs){
   check(['character','scene','prop','voice'].includes(expected.role),'MEDIA_KIND');const id=verified.outputs[expected.port];check(id,'CHILD_OUTPUT_IDENTITY');const d=input.cas.getMaterialV2(id);
   const artifact={material_id:id,revision:Number(d.metadata_json.production_artifact_revision??d.metadata_json.artifact_revision??d.metadata_json.revision??1),sha256:d.sha256};
   const physical=bytes(input.cas,run.project_id,artifact,expected.mime);check(expected.role==='voice'?physical.descriptor.mime_type.startsWith('audio/'):physical.descriptor.mime_type.startsWith('image/'),'MEDIA_KIND');
   closure.push({kind:expected.role as A1RetainedAssetBinding['kind'],logical_id:expected.logical_id,...(expected.state_id?{state_id:expected.state_id}:{}),artifact});
  }
 }
 check(new Set(closure.map(key)).size===closure.length&&snapshotHash(doc.bindings.map((b:unknown)=>snapshotHash(b)).sort())===snapshotHash(closure.map(b=>snapshotHash(b)).sort()),'SOURCE_MANIFEST_CLOSURE');
 const seen=new Set<string>(),result:A1RetainedAssetBinding[]=[];
 for(const raw of retained.asset_bindings){
  const binding={...raw,artifact:DramaSopArtifactRef.parse(raw.artifact)},id=key(binding);check(!seen.has(id)&&!newKeys.has(id),'DUPLICATE_OR_NEW_OVERLAP');seen.add(id);
  check(doc.bindings.filter((b:unknown)=>snapshotHash(b)===snapshotHash(binding)).length===1,'ASSETS_NOT_EXACT_MEMBER');
  check(closure.filter(b=>snapshotHash(b)===snapshotHash(binding)).length===1,'OLD_EXPECTED_OUTPUT_AMBIGUOUS');result.push(binding);
 }
 return result;
}
