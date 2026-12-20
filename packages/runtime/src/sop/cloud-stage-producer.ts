import{preflightV1VideoScope,verifyV1RetainedVideos}from'./v1-retained-videos.ts';
import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { GraphNode, SopCloudPlan, SopSegmentsDocument, DramaSopArtifactRef, DramaSopRun, PlatformError, type MaterialDescriptor } from '@acp/contract';
import type { SopProviderRecoverRequest } from '@acp/contract';
import { snapshotHash } from '../execution/json-snapshot.ts';
import type { NodeOutputs, PortMaterial } from '../execution/node-execution.ts';
import type { RunningHubWorkflowRunner } from '../execution/workflow-runner-cloud.ts';
import { runningHubPreProviderProof,assertRunningHubFrozenRequest } from '../execution/workflow-runner-cloud.ts';
import type { ProviderTaskReceipts } from '../execution/provider-task-receipts.ts';
import type { GraphOutputCommitter } from '../execution/output-commit.ts';
import type { SopMediaProducer, SopProducerSource } from './stage-producer.ts';
import type { ArtifactReader } from './service.ts';
import { ffprobe } from '../media/ff.ts';
import { workflowInstanceInputs } from '../execution/workflow-inputs.ts';
import type { WorkflowDetail } from '../workflows/workflow-service.ts';
import { SqliteSopExecutionRepository } from './execution-bridge.ts';
import {buildA1CharacterIdentityPrompt,projectA1VisualStyle,preflightVisualCloudPlan,storyboardOwnsStylePort}from'./character-identity.ts';
import{projectStoryboardInput}from'./storyboard-input-projection.ts';
import{verifyS1RepairBase,buildS1RepairBaseInput,assertS1RepairFrozenInput,readS1ScopeVerifiedCasBytes}from'./s1-retained-storyboards.ts';
import{preflightS1StoryboardPlan}from'./s1-storyboard-preflight.ts';
import{verifySopInlineTask}from'./sop-stage-inline.ts';
import{extractVideoTailFramePng}from'./visual-checklist-gate.ts';
import type{CapabilityInlineBinding}from'../execution/capability-inline-graphs.ts';

/** Platform V1 contracts are JSON on scalar.text; their port kind is not a report. */
export function assertV1OuterOutputMapping(planning:SopSegmentsDocument,node:GraphNode,outputs:ReadonlyArray<{slot:string;port:string;node_id:string}>):void{
 const expected=planning.segments.flatMap((s,i)=>[{slot:i===0?'video':`video:${s.id}`,port:i===0?'video':`video:${s.id}`,kind:'material.video'},{slot:i===0?'segment_contract':`segment_contract:${s.id}`,port:i===0?'document':`segment_contract:${s.id}`,kind:'scalar.text'}]);
 if(outputs.length!==expected.length||expected.some(e=>!outputs.some(o=>o.slot===e.slot&&o.port===e.port&&o.node_id===node.id)||!node.ports.some(p=>p.name===e.port&&p.direction==='out'&&p.kind===e.kind)))throw Error('SOP_CLOUD_VIDEO_OUTER_MAPPING_INCOMPLETE');
}
type PlanTask = SopCloudPlan['tasks'][number];
type FrozenInput = { source_ref: ReturnType<typeof DramaSopArtifactRef.parse>; pointer: string; ref: ReturnType<typeof DramaSopArtifactRef.parse> | null; projected_sha256: string; primitive?: string | number | boolean; identity_contract_sha256?:string;style_contract_sha256?:string;projection_contract_sha256?:string;repair_base?:ReturnType<typeof verifyS1RepairBase>;chained_from_video?:{segment_id:string;video_ref:ReturnType<typeof DramaSopArtifactRef.parse>;tail_frame_sha256:string} };
export type CloudTaskRow = { child_run_id: string; parent_node_run_id: string; graph_job_id: string; project_id: string; execution_id: string; sop_run_id: string; sop_revision: number; stage: string; task_key: string; request_sha256: string; workflow_sha256: string; node_json: string; inputs_json: string; parent_refs_json: string; parent_seals_json: string; parent_state_json: string; outputs_json: string; provider_request_sha256:string|null;provider_task_id:string|null;state: string; error: string | null; created_at: string; updated_at: string };
export interface SopCloudCas { getMaterialV2(id: string): MaterialDescriptor; readMaterialV2Bytes(id: string): { bytes: Buffer; mime: string } }
export interface SopCloudDependencies {
 db: DatabaseSync; artifacts: ArtifactReader; cas: SopCloudCas;
 workflows: { getWorkflow(projectId: string, workflowId: string, revision: number): unknown };
 runner: Pick<RunningHubWorkflowRunner, 'run' | 'recover' | 'cancel'>;
 receipts: Pick<ProviderTaskReceipts, 'get'>;
 committer: Pick<GraphOutputCommitter, 'commit'>;
 beforePaid: (projectId: string, childRunId: string) => Promise<void> | void;
 /** Where a stage binding stands on its site now (the Runtime's `InlineCapabilityService.status`); only read, and only for the inline tasks of a v2 plan that have not been submitted yet. Without it a plan with inline tasks is refused. */
 inlineCapabilities?: { status(def: CapabilityInlineBinding): Promise<{ state: string; ready: boolean; carrier_workflow_id: string | null }> };
}
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const json = (bytes: Buffer) => JSON.parse(new TextDecoder('utf-8', {fatal:true}).decode(bytes));
function fail(code:string):never { throw new PlatformError('TASK_NOT_RUNNABLE',code,'核对原SOP、父CAS、冻结cloud plan和原provider回执；禁止裸提交或自动重提。',409); }
function pointer(value: unknown, path: string): unknown {
 if (!path) return value;
 for (const encoded of path.slice(1).split('/')) {
  if (/~(?:[^01]|$)/.test(encoded)) fail('SOP_CLOUD_POINTER_INVALID');
  const key=encoded.replaceAll('~1','/').replaceAll('~0','~');
  if (['__proto__','prototype','constructor'].includes(key)||!value||typeof value!=='object'||!Object.hasOwn(value,key)) fail('SOP_CLOUD_PARENT_POINTER_MISSING');
  value=(value as Record<string,unknown>)[key];
 }
 return value;
}
function requestHash(row: Omit<CloudTaskRow,'child_run_id'|'request_sha256'|'outputs_json'|'provider_request_sha256'|'provider_task_id'|'state'|'error'|'created_at'|'updated_at'>): string {
 return snapshotHash({project_id:row.project_id,parent_node_run_id:row.parent_node_run_id,graph_job_id:row.graph_job_id,execution_id:row.execution_id,sop_run_id:row.sop_run_id,sop_revision:row.sop_revision,stage:row.stage,task_key:row.task_key,node:JSON.parse(row.node_json),inputs:JSON.parse(row.inputs_json),workflow_sha256:row.workflow_sha256,parent_refs:JSON.parse(row.parent_refs_json),parent_seals:JSON.parse(row.parent_seals_json),parent_state:JSON.parse(row.parent_state_json)});
}
function casBytes(cas:SopCloudCas,project:string,ref:ReturnType<typeof DramaSopArtifactRef.parse>):Buffer {
 const scoped=readS1ScopeVerifiedCasBytes(cas,project,ref);if(scoped)return scoped.bytes;
 const d=cas.getMaterialV2(ref.material_id),b=cas.readMaterialV2Bytes(ref.material_id);
 const rev=d.metadata_json.production_artifact_revision??d.metadata_json.artifact_revision??d.metadata_json.revision??1;
 if(d.project_id!==project||d.material_id!==ref.material_id||rev!==ref.revision||d.sha256!==ref.sha256||digest(b.bytes)!==ref.sha256||d.size_bytes!==b.bytes.length||d.mime_type!==b.mime)fail('SOP_CLOUD_CAS_MISMATCH');
 return b.bytes;
}

/** Match the original RH upload to a hashed actual create field; this does
 * not replace the task/receipt ownership checks performed by verifyTaskOrigin. */
export function assertS1RepairProviderDelivery(original:any,expected:{material_id:string;sha256:string;mime_type:string}){const staged=original?.workflow_input_files?.repair_base;if(!staged||staged.material_id!==expected.material_id||staged.sha256!==expected.sha256||staged.mime_type!==expected.mime_type||typeof staged.input_file!=='string'||!staged.input_file.length||!Array.isArray(original.node_info_list)||original.node_info_list.filter((f:Record<string,unknown>)=>f.fieldValue===staged.input_file).length!==1)fail('SOP_CLOUD_REPAIR_PROVIDER_INPUT_NOT_DELIVERED');}

/** Pure origin verification for the author reader. No runner construction, no network. */
function verifyTaskOrigin(db:DatabaseSync,cas:SopCloudCas,childRunId:string,success:boolean):{row:CloudTaskRow;outputs:Record<string,string>} {
 const row=db.prepare('SELECT * FROM drama_sop_cloud_tasks WHERE child_run_id=?').get(childRunId) as CloudTaskRow|undefined;
 if(!row||(success&&row.state!=='succeeded')||requestHash(row)!==row.request_sha256)fail('SOP_CLOUD_SOURCE_UNVERIFIED');
 const node=GraphNode.parse(JSON.parse(row.node_json));
 const run=db.prepare('SELECT * FROM graph_node_runs WHERE node_run_id=?').get(childRunId) as Record<string,unknown>|undefined;
 const parent=db.prepare('SELECT * FROM graph_node_runs WHERE node_run_id=?').get(row.parent_node_run_id) as Record<string,unknown>|undefined;
 const job=db.prepare('SELECT * FROM graph_jobs WHERE job_id=?').get(row.graph_job_id) as Record<string,unknown>|undefined;
 const receipt=db.prepare('SELECT * FROM graph_provider_tasks WHERE node_run_id=?').get(childRunId) as Record<string,unknown>|undefined;
 const execution=new SqliteSopExecutionRepository(db).get(row.project_id,row.execution_id);
 const parentState=DramaSopRun.parse(JSON.parse(row.parent_state_json));
 const parentRefs=JSON.parse(row.parent_refs_json) as Array<{stage:string;slot:string;artifact:ReturnType<typeof DramaSopArtifactRef.parse>}>;
 const frozenInputs=JSON.parse(row.inputs_json) as Record<string,FrozenInput>;
 const inputIds=Object.fromEntries(Object.entries(frozenInputs).map(([port,b])=>[port,b.ref?.material_id??b.source_ref.material_id]));
 const outputs=JSON.parse(row.outputs_json) as Record<string,string>;
 const ownedJob=execution.jobs.find(j=>j.job_id===row.graph_job_id);
 const plan=SopCloudPlan.parse(execution.profile.cloud_plan),task=plan.tasks.find(t=>t.task_key===row.task_key);
 if(!task||Boolean(task.repair_base)!==Boolean(frozenInputs.repair_base?.repair_base)||snapshotHash(task.workflow_node)!==snapshotHash(node)||task.workflow_sha256!==row.workflow_sha256||task.input_bindings.length+(task.repair_base?1:0)!==Object.keys(frozenInputs).length||task.input_bindings.some(b=>{const binding=frozenInputs[b.port];const parentRef=parentRefs.find(p=>p.stage===b.source.stage&&p.slot===b.source.slot);return !binding||!parentRef||snapshotHash(binding.source_ref)!==snapshotHash(parentRef.artifact)||binding.pointer!==(b.source.pointer??'');}))fail('SOP_CLOUD_REGISTERED_PROFILE_PLAN_MISMATCH');
 if(execution.project_id!==row.project_id||execution.sop_run_id!==row.sop_run_id||execution.stage!==row.stage||execution.expected_revision!==row.sop_revision||snapshotHash(execution.parent_seals)!==snapshotHash(JSON.parse(row.parent_seals_json))||!ownedJob||ownedJob.node_id!==parent?.node_id||!job||!parent||snapshotHash(JSON.parse(String(job.snapshot_json)))!==snapshotHash(ownedJob.snapshot)||JSON.parse(String(job.snapshot_json)).node_hash!==parent.node_hash||JSON.parse(String(job.snapshot_json)).graph_revision!==parent.graph_revision)fail('SOP_CLOUD_STAGE_EXECUTION_ORIGIN_MISMATCH');
 if(!run||!parent||!job||(success&&!receipt)||(success&&run.status!=='succeeded')||run.project_id!==row.project_id||run.node_id!==node.id||run.graph_revision!==parent.graph_revision||run.node_hash!==snapshotHash(node)||snapshotHash(JSON.parse(String(run.inputs_json)))!==snapshotHash(inputIds)||(success&&snapshotHash(JSON.parse(String(run.outputs_json)))!==snapshotHash(outputs))||parent.project_id!==row.project_id||job.project_id!==row.project_id||job.node_id!==parent.node_id||!JSON.parse(String(job.run_ids_json)).includes(row.parent_node_run_id)||parentState.project_id!==row.project_id||parentState.run_id!==row.sop_run_id||parentState.revision!==row.sop_revision||parentState.current_stage!==row.stage)fail('SOP_CLOUD_PROVIDER_OR_PARENT_MISMATCH');
 if(receipt&&(receipt.provider!=='runninghub'||(success&&receipt.state!=='succeeded')||(success&&!receipt.external_task_id)||receipt.workflow_id!==node.params.workflow_id||receipt.workflow_revision!==node.params.workflow_revision||receipt.request_hash!==row.provider_request_sha256||receipt.external_task_id!==row.provider_task_id))fail('SOP_CLOUD_PROVIDER_HANDLE_OR_REQUEST_MISMATCH');
 const parents=parentState.stages.slice(0,parentState.stages.findIndex(s=>s.stage===row.stage));
 if(parents.some(s=>s.status!=='accepted'||!s.seal_sha256)||snapshotHash(parents.map(s=>s.seal_sha256))!==snapshotHash(JSON.parse(row.parent_seals_json))||snapshotHash(parents.flatMap(s=>s.outputs.map(o=>({stage:s.stage,slot:o.slot,artifact:o.artifact}))))!==snapshotHash(parentRefs))fail('SOP_CLOUD_PARENT_SEAL_MISMATCH');
 for(const r of parentRefs)casBytes(cas,row.project_id,DramaSopArtifactRef.parse(r.artifact));
 for(const [port,binding] of Object.entries(frozenInputs)) {
  if(port==='repair_base'||binding.repair_base){if(row.stage!=='S1'||port!=='repair_base'||!task.repair_base||!binding.repair_base)fail('SOP_CLOUD_REPAIR_BASE_MARKER');assertS1RepairFrozenInput({db,cas,run:parentState,task},binding);continue;}
  if(!parentRefs.some(r=>snapshotHash(r.artifact)===snapshotHash(binding.source_ref)))fail('SOP_CLOUD_INPUT_OUTSIDE_ACCEPTED_PARENTS');
  const parentBytes=casBytes(cas,row.project_id,binding.source_ref);
  const value=binding.pointer?pointer(json(parentBytes),binding.pointer):undefined;
  if(binding.ref){if(binding.pointer&&snapshotHash(DramaSopArtifactRef.parse(value))!==snapshotHash(binding.ref))fail('SOP_CLOUD_INPUT_POINTER_CHANGED');if(!binding.pointer&&snapshotHash(binding.ref)!==snapshotHash(binding.source_ref))fail('SOP_CLOUD_DIRECT_INPUT_CHANGED');casBytes(cas,row.project_id,binding.ref);if(row.stage==='V1'&&port==='first_frame'&&binding.chained_from_video){casBytes(cas,row.project_id,DramaSopArtifactRef.parse(binding.chained_from_video.video_ref));if(binding.projected_sha256!==binding.chained_from_video.tail_frame_sha256)fail('SOP_CLOUD_TAIL_CHAIN_SHA_CHANGED');}else if(binding.ref.sha256!==binding.projected_sha256)fail('SOP_CLOUD_INPUT_SHA_CHANGED');}
  else if(task.identity_contract?.prompt_port===port||binding.identity_contract_sha256){
   if(task.identity_contract?.prompt_port!==port||!binding.identity_contract_sha256)fail('SOP_CLOUD_CHARACTER_IDENTITY_MARKER_MISSING');
   const baseline=parentRefs.find(p=>p.stage==='B0'&&p.slot==='baseline'),script=parentRefs.find(p=>p.stage==='T1'&&p.slot==='script');if(!baseline)fail('SOP_CLOUD_CHARACTER_BASELINE_MISSING');
   const projected=buildA1CharacterIdentityPrompt(task,casBytes(cas,row.project_id,baseline.artifact),binding.pointer?(typeof value==='object'?JSON.stringify(value):String(value)):parentBytes.toString('utf8'),script?casBytes(cas,row.project_id,script.artifact):undefined);
   if(projected.identity_sha256!==binding.identity_contract_sha256||projected.prompt!==binding.primitive||digest(Buffer.from(projected.prompt))!==binding.projected_sha256)fail('SOP_CLOUD_CHARACTER_IDENTITY_PROJECTION_CHANGED');
  }else if((task.style_contract?.port===port&&!storyboardOwnsStylePort(task))||binding.style_contract_sha256){
   if(task.style_contract?.port!==port||!binding.style_contract_sha256)fail('SOP_CLOUD_STYLE_PROJECTION_MARKER_MISSING');const projected=projectA1VisualStyle(task,parentBytes,typeof value==='object'?JSON.stringify(value):String(value));if(projected.style_sha256!==binding.style_contract_sha256||projected.prompt!==binding.primitive||digest(Buffer.from(projected.prompt))!==binding.projected_sha256)fail('SOP_CLOUD_STYLE_PROJECTION_CHANGED');
  }else if(task.storyboard_contract?.port===port||binding.projection_contract_sha256){
   const c=task.storyboard_contract,p1=parentRefs.find(p=>p.stage==='P1'&&p.slot==='segments'),assets=parentRefs.find(p=>p.stage==='A1'&&p.slot==='assets'),baseline=parentRefs.find(p=>p.stage==='B0'&&p.slot==='baseline');if(row.stage!=='S1'||!c||c.port!==port||!binding.projection_contract_sha256||!p1||!assets||!baseline)fail('SOP_STORYBOARD_PROJECTION_SCOPE');const projected=projectStoryboardInput(task,{project_id:row.project_id,planning_bytes:casBytes(cas,row.project_id,p1.artifact),planning_ref:p1.artifact,assets_bytes:casBytes(cas,row.project_id,assets.artifact),baseline_bytes:casBytes(cas,row.project_id,baseline.artifact)},String(value));if(projected.contract_sha256!==binding.projection_contract_sha256||projected.prompt!==binding.primitive||digest(Buffer.from(projected.prompt))!==binding.projected_sha256)fail('SOP_STORYBOARD_PROJECTION_CHANGED');
  }else if(typeof binding.primitive==='undefined'||(binding.pointer&&snapshotHash(value)!==snapshotHash(binding.primitive))||(!binding.pointer&&parentBytes.toString('utf8')!==String(binding.primitive))||digest(Buffer.from(String(binding.primitive)))!==binding.projected_sha256)fail('SOP_CLOUD_SCALAR_PROJECTION_CHANGED');
 }
 if(task.repair_base&&receipt){const base=frozenInputs.repair_base!,d=cas.getMaterialV2(base.ref!.material_id);assertS1RepairProviderDelivery(JSON.parse(String(receipt.receipt_json)),{material_id:base.ref!.material_id,sha256:base.projected_sha256,mime_type:d.mime_type});}
 if(receipt)assertRunningHubFrozenRequest(JSON.parse(String(receipt.receipt_json)),String(receipt.request_hash),String(receipt.workflow_id),Number(receipt.workflow_revision));
 if(!success)return{row,outputs};
 if(!Object.keys(outputs).length)fail('SOP_CLOUD_SOURCE_OUTPUTS_EMPTY');
 for(const [port,id]of Object.entries(outputs)) {
  const d=cas.getMaterialV2(id);casBytes(cas,row.project_id,{material_id:id,revision:Number(d.metadata_json.production_artifact_revision??d.metadata_json.artifact_revision??d.metadata_json.revision??1),sha256:d.sha256});
  if(d.metadata_json.sop_mask_validation)fail('SOP_CLOUD_MASK_EVIDENCE_UNSUPPORTED');
  const m=d.metadata_json;
  const line=db.prepare('SELECT * FROM material_lineages WHERE material_id=?').get(id) as Record<string,unknown>|undefined;
  if(m.node_run_id!==childRunId||m.output_port!==port||m.provider!=='runninghub'||m.external_task_id!==receipt!.external_task_id||m.workflow_id!==receipt!.workflow_id||m.workflow_revision!==receipt!.workflow_revision||!line||line.produced_by!==childRunId||snapshotHash(JSON.parse(String(line.input_bindings)))!==snapshotHash(inputIds))fail('SOP_CLOUD_OUTPUT_PROVENANCE_MISMATCH');
 }
 return {row,outputs};
}
export function verifySopCloudTaskSource(db:DatabaseSync,cas:SopCloudCas,childRunId:string){return verifyTaskOrigin(db,cas,childRunId,true);}
export function verifyOwnedSopCloudTask(db:DatabaseSync,cas:SopCloudCas,childRunId:string){return verifyTaskOrigin(db,cas,childRunId,false);}

/** Owns children through existing RunningHubWorkflowRunner and GraphOutputCommitter.
 * The shared runner retains its site/ownership/cost/video authorization guards. */
export class SopCloudStageProducer {
 private readonly active=new Map<string,Promise<Record<string,string>>>();
 private readonly preProviderClaims=new Map<string,{project:string;requestSha:string}>();
 hasActivePreProviderClaim(project:string,child:string,requestSha:string):boolean{
  const claim=this.preProviderClaims.get(child),row=this.deps.db.prepare('SELECT project_id,request_sha256,state,provider_request_sha256,provider_task_id FROM drama_sop_cloud_tasks WHERE child_run_id=?').get(child);
  return Boolean(claim&&claim.project===project&&claim.requestSha===requestSha&&row?.project_id===project&&row.request_sha256===requestSha&&row.state==='running'&&row.provider_request_sha256===null&&row.provider_task_id===null&&!this.deps.receipts.get(child));
 }
 constructor(private readonly deps:SopCloudDependencies){}
 /** Query and collect one already acknowledged child only. This never submits
  * a new provider task or advances the remaining cloud plan. The bridge owns
  * the temporary original-parent recovery state and its restoration. */
 async recoverConfirmedTask(projectId:string,input:SopProviderRecoverRequest,fresh:()=>Promise<void>):Promise<void>{
  await fresh();
  const {row}=verifyOwnedSopCloudTask(this.deps.db,this.deps.cas,input.child_run_id);
  if(row.project_id!==projectId||row.sop_revision!==input.expected_revision||row.graph_job_id!==input.graph_job_id||row.request_sha256!==input.request_sha256||row.provider_request_sha256!==input.provider_request_sha256||row.provider_task_id!==input.external_task_id)fail('SOP_CLOUD_RECOVERY_EXACT_ORIGINAL_REQUIRED');
  if(row.state==='succeeded'){verifySopCloudTaskSource(this.deps.db,this.deps.cas,row.child_run_id);return;}
  if(row.state!=='submission_unknown')fail('SOP_CLOUD_RECOVERY_UNKNOWN_CHILD_REQUIRED');
  this.assertChildActive(row.child_run_id);
  const node=GraphNode.parse(JSON.parse(row.node_json)),frozen=JSON.parse(row.inputs_json) as Record<string,FrozenInput>;
  const inputs:Record<string,PortMaterial>={};
  for(const [port,binding] of Object.entries(frozen)){
   if(binding.ref){
    if(row.stage==='V1'&&port==='first_frame'&&binding.chained_from_video){
     const prevBytes=casBytes(this.deps.cas,projectId,DramaSopArtifactRef.parse(binding.chained_from_video.video_ref));
     const tailPng=extractVideoTailFramePng(prevBytes);
     if(!tailPng||digest(tailPng)!==binding.projected_sha256)fail('SOP_CLOUD_RECOVERY_TAIL_CHAIN_CHANGED');
     inputs[port]={material_id:binding.ref.material_id,mime_type:'image/png',bytes:tailPng};
    }else{
     const material=await this.deps.artifacts.read(projectId,binding.ref);if(!material.source_verified||material.project_id!==projectId||digest(material.bytes)!==binding.projected_sha256)fail('SOP_CLOUD_RECOVERY_SOURCE_BYTES_CHANGED');inputs[port]={material_id:binding.ref.material_id,mime_type:material.mime_type,bytes:material.bytes};
    }
   }
   else{if(binding.primitive===undefined)fail('SOP_CLOUD_RECOVERY_SCALAR_MISSING');const bytes=Buffer.from(String(binding.primitive));if(digest(bytes)!==binding.projected_sha256)fail('SOP_CLOUD_RECOVERY_SCALAR_CHANGED');inputs[port]={material_id:binding.source_ref.material_id,mime_type:'text/plain',bytes};}
  }
  const deadline=Date.now()+Math.max(60_000,Number(process.env.ACP_CLOUD_POLL_TIMEOUT_MS)||2_400_000);
  let generated:NodeOutputs|null=null;
  while(Date.now()<deadline){
   await fresh();verifyOwnedSopCloudTask(this.deps.db,this.deps.cas,row.child_run_id);this.assertChildActive(row.child_run_id);
   generated=await this.deps.runner.recover(projectId,node,row.child_run_id,inputs,{waitForDeferredObservation:true});
   if(generated)break;
   await new Promise(done=>setTimeout(done,2000));
  }
  if(!generated)fail('SOP_CLOUD_ORIGINAL_TASK_STILL_RUNNING');
  await fresh();this.assertChildActive(row.child_run_id);
  const receipt=this.deps.receipts.get(row.child_run_id);
  if(!receipt||receipt.provider!=='runninghub'||receipt.state!=='succeeded'||receipt.external_task_id!==input.external_task_id||receipt.request_hash!==input.provider_request_sha256)fail('SOP_CLOUD_ACTUAL_PROVIDER_SUCCESS_REQUIRED');
  const execution=new SqliteSopExecutionRepository(this.deps.db).get(projectId,row.execution_id),task=SopCloudPlan.parse(execution.profile.cloud_plan).tasks.find(t=>t.task_key===row.task_key);
  if(!task||task.expected_outputs.some(o=>generated![o.port]?.mime!==o.mime))fail('SOP_CLOUD_PROVIDER_OUTPUT_SCOPE_MISMATCH');
  const parent=this.deps.db.prepare('SELECT graph_revision FROM graph_node_runs WHERE node_run_id=?').get(row.parent_node_run_id);
  if(!parent)fail('SOP_CLOUD_RECOVERY_PARENT_MISSING');
  const inputIds=Object.fromEntries(Object.entries(frozen).map(([port,b])=>[port,b.ref?.material_id??b.source_ref.material_id]));
  const outputs=this.deps.committer.commit({project_id:projectId,node,run_id:row.child_run_id,graph_revision:Number(parent.graph_revision),input_material_ids:inputIds},generated);
  this.deps.db.prepare("UPDATE drama_sop_cloud_tasks SET outputs_json=?,state='succeeded',error=NULL,updated_at=? WHERE child_run_id=? AND state='submission_unknown'").run(JSON.stringify(outputs),new Date().toISOString(),row.child_run_id);
  verifySopCloudTaskSource(this.deps.db,this.deps.cas,row.child_run_id);
 }
 readonly produce:SopMediaProducer=async input=>{
  if(!['A1','S1','V1'].includes(input.stage))fail('SOP_CLOUD_STAGE_UNSUPPORTED');
  if(!this.deps.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='drama_sop_cloud_tasks'").get())fail('SOP_CLOUD_MIGRATION_34_REQUIRED');
  const plan=SopCloudPlan.parse(input.node.params.cloud_plan);
  const executionId=String(input.metadata.sop_execution_id??'');
  const registered=new SqliteSopExecutionRepository(this.deps.db).get(input.projectId,executionId);
  if(!registered.profile.cloud_plan||snapshotHash(registered.profile.cloud_plan)!==snapshotHash(plan)||input.metadata.cloud_plan_sha256!==snapshotHash(plan)||input.metadata.sop_execution_profile_sha256!==registered.profile_sha256||registered.sop_run_id!==input.run.run_id||registered.stage!==input.stage||registered.expected_revision!==input.run.revision)fail('SOP_CLOUD_REGISTERED_PROFILE_PLAN_REQUIRED');
  const parents=input.run.stages.slice(0,input.run.stages.findIndex(s=>s.stage===input.stage));
  if(input.run.project_id!==input.projectId||input.run.current_stage!==input.stage||input.run.status!=='awaiting_outputs'||parents.some(s=>s.status!=='accepted'||!s.seal_sha256)||snapshotHash(parents.flatMap(s=>s.outputs.map(o=>({stage:s.stage,slot:o.slot,artifact:o.artifact}))))!==snapshotHash(input.sources.map(s=>({stage:s.stage,slot:s.slot,artifact:s.artifact.ref}))))fail('SOP_CLOUD_INPUT_NOT_EXACT_ACCEPTED_PARENT_SCOPE');
  await this.assertInlineRoutes(input,plan);
  const planning=SopSegmentsDocument.parse(json(this.required(input.sources,'P1','segments').bytes));
  if(plan.retained_videos&&input.stage!=='V1')fail('SOP_CLOUD_RETAINED_VIDEOS_ONLY_V1');
  if(input.stage==='V1'){preflightV1VideoScope(input.run,plan,this.deps.cas);assertV1OuterOutputMapping(planning,input.node,registered.profile.outputs);}
  for(const task of plan.tasks)if(task.repair_base){if(input.stage!=='S1')fail('SOP_CLOUD_REPAIR_ONLY_S1');verifyS1RepairBase({db:this.deps.db,cas:this.deps.cas,run:input.run,task});const node=GraphNode.parse(task.workflow_node),workflow=this.deps.workflows.getWorkflow(input.projectId,String(node.params.workflow_id??''),Number(node.params.workflow_revision)) as WorkflowDetail;if(snapshotHash(workflow)!==task.workflow_sha256||!workflow.io_schema.inputs.some(p=>p.port==='repair_base'&&p.type==='material.image'&&p.direction==='in'&&!p.advanced))fail('SOP_CLOUD_REPAIR_WORKFLOW_INPUT_INVALID');}
  if(input.stage==='S1')preflightS1StoryboardPlan(input.projectId,plan,{planning:this.required(input.sources,'P1','segments'),assets:this.required(input.sources,'A1','assets'),baseline:this.required(input.sources,'B0','baseline')});
  if(['A1','S1'].includes(input.stage)){const baseline=this.required(input.sources,'B0','baseline'),script=input.sources.find(s=>s.stage==='T1'&&s.slot==='script')?.artifact;preflightVisualCloudPlan(input.stage,plan,{baseline,script});}
  const parentRun=String(input.metadata.node_run_id??''),job=String(input.metadata.graph_job_id??''),execution=String(input.metadata.sop_execution_id??'');
  if(!parentRun||!job||!execution)fail('SOP_CLOUD_MANAGED_GRAPH_PARENT_REQUIRED');
  const produced:Array<{spec:PlanTask['expected_outputs'][number];ref:ReturnType<typeof DramaSopArtifactRef.parse>;child:string}>=[];
  if(plan.retained_assets){
   if(input.stage!=='A1')fail('SOP_CLOUD_RETAINED_ONLY_A1');
   const {verifyA1RetainedAssets}=await import('./a1-retained-assets.ts');
   for(const binding of verifyA1RetainedAssets({db:this.deps.db,cas:this.deps.cas,run:input.run,plan})){
    const descriptor=this.deps.cas.getMaterialV2(binding.artifact.material_id);
    produced.push({spec:{port:'retained',mime:descriptor.mime_type,role:binding.kind,logical_id:binding.logical_id,...(binding.state_id?{state_id:binding.state_id}:{})},ref:binding.artifact,child:''});
   }
  }
  if(plan.retained_storyboards){if(input.stage!=='S1')fail('SOP_CLOUD_RETAINED_STORYBOARDS_ONLY_S1');const {verifyS1RetainedStoryboards}=await import('./s1-retained-storyboards.ts');for(const binding of verifyS1RetainedStoryboards({db:this.deps.db,cas:this.deps.cas,run:input.run,plan})){const d=this.deps.cas.getMaterialV2(binding.artifact.material_id);produced.push({spec:{port:'retained',mime:d.mime_type,role:'storyboard',logical_id:binding.segment_id,segment_id:binding.segment_id},ref:binding.artifact,child:''});}}
  const retainedVideos=input.stage==='V1'?verifyV1RetainedVideos({db:this.deps.db,cas:this.deps.cas,run:input.run,plan}):[];
  for(const b of retainedVideos){const d=this.deps.cas.getMaterialV2(b.video.material_id);produced.push({spec:{port:'retained',mime:d.mime_type,role:'video',logical_id:b.segment_id,segment_id:b.segment_id},ref:b.video,child:''});}
  const preparedVideos:Array<{task:PlanTask,node:GraphNode,inputs:Record<string,PortMaterial>,bindings:Record<string,FrozenInput>}>=[];
  for(const task of plan.tasks){
   const allowed=input.stage==='A1'?['character','scene','prop','voice']:input.stage==='S1'?['storyboard']:['video'];
   if(task.expected_outputs.some(o=>!allowed.includes(o.role)))fail('SOP_CLOUD_OUTPUT_ROLE_INVALID');
   const inputs:Record<string,PortMaterial>={},bindings:Record<string,FrozenInput>={};
   for(const binding of task.input_bindings){
    const parent=this.required(input.sources,binding.source.stage,binding.source.slot),path=binding.source.pointer??'';
    let actual=parent,primitive:unknown;
    if(path){const value=pointer(json(parent.bytes),path);const parsed=DramaSopArtifactRef.safeParse(value);if(parsed.success)actual=await this.deps.artifacts.read(input.projectId,parsed.data);else primitive=task.style_contract?.projection==='structured-style-v2'&&task.style_contract.port===binding.port&&!storyboardOwnsStylePort(task)?JSON.stringify(value):value;}
    else if(parent.mime_type.startsWith('text/'))primitive=new TextDecoder('utf8',{fatal:true}).decode(parent.bytes);
    if(primitive!==undefined){if(!['string','number','boolean'].includes(typeof primitive)||typeof primitive==='number'&&!Number.isFinite(primitive)||String(primitive).length>100000)fail('SOP_CLOUD_PRIMITIVE_INPUT_INVALID');const bytes=Buffer.from(String(primitive));inputs[binding.port]={material_id:parent.ref.material_id,mime_type:'text/plain',bytes};bindings[binding.port]={source_ref:parent.ref,pointer:path,ref:null,primitive:primitive as string|number|boolean,projected_sha256:digest(bytes)};}
    else{if(!actual.source_verified||actual.project_id!==input.projectId||digest(actual.bytes)!==actual.ref.sha256)fail('SOP_CLOUD_PARENT_BYTES_INVALID');inputs[binding.port]={material_id:actual.ref.material_id,mime_type:actual.mime_type,bytes:actual.bytes};bindings[binding.port]={source_ref:parent.ref,pointer:path,ref:actual.ref,projected_sha256:digest(actual.bytes)};}
   }
   if(task.repair_base){if(input.stage!=='S1'||bindings.repair_base)fail('SOP_CLOUD_REPAIR_INPUT_COLLISION');const repair=buildS1RepairBaseInput({db:this.deps.db,cas:this.deps.cas,run:input.run,task});inputs.repair_base=repair.material;bindings.repair_base=repair.frozen;}
   if(!Object.keys(bindings).length)fail('SOP_CLOUD_ACCEPTED_PARENT_BINDINGS_REQUIRED');
   if(['A1','S1'].includes(input.stage)&&task.expected_outputs.some(o=>o.mime.startsWith('image/'))&&!task.style_contract)fail('SOP_ALL_IMAGE_STYLE_CONTRACT_REQUIRED');
   if(input.stage==='A1'&&task.expected_outputs.some(o=>o.role==='character')){
    const c=task.identity_contract;if(!c||!bindings[c.prompt_port]||bindings[c.prompt_port]!.ref||typeof bindings[c.prompt_port]!.primitive!=='string')fail('SOP_A1_CHARACTER_IDENTITY_CONTRACT_REQUIRED');
    const script=input.sources.find(s=>s.stage==='T1'&&s.slot==='script');const projected=buildA1CharacterIdentityPrompt(task,this.required(input.sources,'B0','baseline').bytes,String(bindings[c.prompt_port]!.primitive),script?.artifact.bytes);
    bindings[c.prompt_port]={...bindings[c.prompt_port]!,primitive:projected.prompt,projected_sha256:digest(Buffer.from(projected.prompt)),identity_contract_sha256:projected.identity_sha256};
    inputs[c.prompt_port]={...inputs[c.prompt_port]!,bytes:Buffer.from(projected.prompt)};
   }
   // A storyboard contract that owns the style port projects the style itself (generic-two-hander-v1): the port carries the P1 action until the storyboard projection below.
   if(['A1','S1'].includes(input.stage)&&task.style_contract&&!storyboardOwnsStylePort(task)){const c=task.style_contract,b=task.input_bindings.find(v=>v.port===c.port);if(!b||snapshotHash(b.source)!==snapshotHash(c.source)||!bindings[c.port]||typeof bindings[c.port]!.primitive!=='string')fail('SOP_A1_STYLE_CONTRACT_BINDING_MISMATCH');if(!task.identity_contract||task.identity_contract.prompt_port!==c.port){const projected=projectA1VisualStyle(task,this.required(input.sources,'B0','baseline').bytes,String(bindings[c.port]!.primitive));bindings[c.port]={...bindings[c.port]!,primitive:projected.prompt,projected_sha256:digest(Buffer.from(projected.prompt)),style_contract_sha256:projected.style_sha256};inputs[c.port]={...inputs[c.port]!,bytes:Buffer.from(projected.prompt)};}}
   if(task.storyboard_contract){const c=task.storyboard_contract,b=bindings[c.port];if(input.stage!=='S1'||!b||b.ref||typeof b.primitive!=='string')fail('SOP_STORYBOARD_PROJECTION_SCOPE');const p1=this.required(input.sources,'P1','segments');const projected=projectStoryboardInput(task,{project_id:input.projectId,planning_bytes:p1.bytes,planning_ref:p1.ref,assets_bytes:this.required(input.sources,'A1','assets').bytes,baseline_bytes:this.required(input.sources,'B0','baseline').bytes},b.primitive);bindings[c.port]={...b,primitive:projected.prompt,projected_sha256:digest(Buffer.from(projected.prompt)),projection_contract_sha256:projected.contract_sha256};inputs[c.port]={...inputs[c.port]!,bytes:Buffer.from(projected.prompt)};}
   const node=GraphNode.parse(task.workflow_node);
   if(node.kind!=='workflow'||String(node.params.execution_backend)!=='runninghub'||!['cn','international'].includes(String(node.params.runninghub_region)))fail('SOP_CLOUD_PINNED_SITE_WORKFLOW_REQUIRED');
   const workflow=this.deps.workflows.getWorkflow(input.projectId,String(node.params.workflow_id??''),Number(node.params.workflow_revision)) as WorkflowDetail;
   if(snapshotHash(workflow)!==task.workflow_sha256)fail('SOP_CLOUD_WORKFLOW_REVISION_SHA_CHANGED');
   if(input.stage==='V1')this.validateVideoBindings(input,task,node,inputs,bindings,workflow);
   if(input.stage==='V1'){preparedVideos.push({task,node,inputs,bindings});continue;}
   const outputs=await this.task(input,task,node,inputs,bindings,parentRun,job,execution);
   for(const spec of task.expected_outputs){const id=outputs[spec.port];if(!id)fail('SOP_CLOUD_EXPECTED_OUTPUT_MISSING');const d=this.deps.cas.getMaterialV2(id);if(d.mime_type!==spec.mime)fail('SOP_CLOUD_OUTPUT_MIME_MISMATCH');produced.push({spec,ref:{material_id:id,revision:Number(d.metadata_json.production_artifact_revision??d.metadata_json.artifact_revision??d.metadata_json.revision??1),sha256:d.sha256},child:this.childId(parentRun,task.task_key)});}
  }
  for(const item of preparedVideos){
   await input.fresh();verifyV1RetainedVideos({db:this.deps.db,cas:this.deps.cas,run:input.run,plan});
   const outputs=await this.task(input,item.task,item.node,item.inputs,item.bindings,parentRun,job,execution);for(const spec of item.task.expected_outputs){const id=outputs[spec.port];if(!id)fail('SOP_CLOUD_EXPECTED_OUTPUT_MISSING');const d=this.deps.cas.getMaterialV2(id);if(d.mime_type!==spec.mime)fail('SOP_CLOUD_OUTPUT_MIME_MISMATCH');produced.push({spec,ref:{material_id:id,revision:Number(d.metadata_json.production_artifact_revision??d.metadata_json.artifact_revision??d.metadata_json.revision??1),sha256:d.sha256},child:this.childId(parentRun,item.task.task_key)});}
  }
  await input.fresh();
  const cloud_child_run_ids=[...new Set(produced.map(o=>o.child).filter(Boolean))],metadata={...input.metadata,cloud_child_run_ids,...(input.stage==='V1'?{video_outer_ref_protocol:'sop-v1-outer-pair-v1'}:{})};
  const document=(value:unknown)=>({bytes:Buffer.from(JSON.stringify(value)),mime:'application/json',metadata});
  if(input.stage==='A1'){
   const bindings=produced.map(o=>({kind:o.spec.role,logical_id:o.spec.logical_id,...(o.spec.state_id?{state_id:o.spec.state_id}:{}),artifact:o.ref}));
   if(new Set(bindings.map(b=>snapshotHash([b.kind,b.logical_id,b.state_id??null]))).size!==bindings.length)fail('SOP_CLOUD_ASSET_BINDING_AMBIGUOUS');
   return{document:document({schema:'drama-sop-assets-v1',bindings})};
  }
  if(produced.length!==planning.segments.length||new Set(produced.map(o=>o.spec.segment_id)).size!==planning.segments.length||planning.segments.some(s=>!produced.some(o=>o.spec.segment_id===s.id)))fail('SOP_CLOUD_SEGMENT_SCOPE_INCOMPLETE');
  if(input.stage==='S1'){
   const storyboards=[];
   for(const segment of planning.segments){const p=produced.find(o=>o.spec.segment_id===segment.id)!;const size=await this.imageShape(input.projectId,p.ref);storyboards.push({segment_id:segment.id,image:p.ref,panels:[{index:1,characters:segment.characters,character_states:segment.character_states,speakers:segment.dialogue.filter(d=>d.mode==='dialogue').map(d=>d.speaker).filter((id,i,all)=>all.indexOf(id)===i),region:[0,0,size.width,size.height],artifact:p.ref}]});}
   return{document:document({schema:'drama-sop-storyboards-v1',scope:'single_panel_per_segment_only',storyboards})};
  }
  const render=json(this.required(input.sources,'R1','render_contract').bytes);const contracts=Array.isArray(render.segments)?render.segments:[render];const out:NodeOutputs={};
  for(const [i,segment]of planning.segments.entries()){const p=produced.find(o=>o.spec.segment_id===segment.id)!,contract=contracts.find((c:Record<string,unknown>)=>(c.segment_id??c.id)===segment.id);if(!contract)fail('SOP_CLOUD_ACCEPTED_RENDER_CONTRACT_MISSING');const a=await this.deps.artifacts.read(input.projectId,p.ref);const retained=retainedVideos.find(b=>b.segment_id===segment.id),pairMetadata=retained?{...metadata,retained_video_source:{schema:'sop-retained-video-v1',source_execution_id:plan.retained_videos!.source_execution_id,...retained,parent_seals:parents.map(s=>s.seal_sha256)}}:metadata;out[i===0?'video':`video:${segment.id}`]={bytes:a.bytes,mime:a.mime_type,metadata:pairMetadata};out[i===0?'document':`segment_contract:${segment.id}`]={bytes:Buffer.from(JSON.stringify({...contract,render_contract:this.required(input.sources,'R1','render_contract').ref,segment_id:segment.id,video_sha256:p.ref.sha256,video:p.ref})),mime:'application/json',metadata:pairMetadata};}
  return out;
 };
 /** Before any child exists: every inline task not yet submitted names today's stage binding and graph, runs the stage's template workflow, and its route is usable on its site now
  * (`qualified` needs the live qualification; `probe` only forbids a blocked route). A task whose child already has a receipt or ran is left alone: observing it needs no route. */
 private async assertInlineRoutes(input:Parameters<SopMediaProducer>[0],plan:SopCloudPlan):Promise<void>{
  const parent=String(input.metadata.node_run_id??'');
  const fresh=plan.tasks.filter(task=>{
   if(!task.inline_route)return false;
   const id=this.childId(parent,task.task_key),row=this.deps.db.prepare('SELECT state FROM drama_sop_cloud_tasks WHERE child_run_id=?').get(id) as{state:string}|undefined;
   return !this.deps.receipts.get(id)&&(!row||['prepared','failed','canceled'].includes(row.state));
  });
  if(!fresh.length)return;
  const live=this.deps.inlineCapabilities;if(!live)fail('SOP_CLOUD_INLINE_ROUTE_UNAVAILABLE');
  const states=new Map<string,{state:string;ready:boolean;carrier_workflow_id:string|null}>();
  for(const task of fresh){
   const route=task.inline_route!,node=GraphNode.parse(task.workflow_node);
   const workflow=this.deps.workflows.getWorkflow(input.projectId,String(node.params.workflow_id??''),Number(node.params.workflow_revision)) as WorkflowDetail;
   if(snapshotHash(workflow)!==task.workflow_sha256)fail('SOP_CLOUD_WORKFLOW_REVISION_SHA_CHANGED');
   const def=verifySopInlineTask(task,workflow);
   let entry=states.get(def.binding_id);if(!entry){entry=await live!.status(def);states.set(def.binding_id,entry);}
   if(entry.state==='blocked')fail('SOP_CLOUD_INLINE_ROUTE_BLOCKED');
   if(route.mode==='qualified'&&!entry.ready)fail('SOP_CLOUD_INLINE_ROUTE_NOT_QUALIFIED');
   if(entry.carrier_workflow_id!==route.carrier_workflow_id)fail('SOP_CLOUD_INLINE_CARRIER_CHANGED');
  }
 }
 private required(sources:SopProducerSource[],stage:string,slot:string){const a=sources.find(s=>s.stage===stage&&s.slot===slot)?.artifact;if(!a||!a.source_verified||digest(a.bytes)!==a.ref.sha256)fail('SOP_CLOUD_ACCEPTED_PARENT_MISSING');return a;}
 private childId(parent:string,key:string){return`sc_${snapshotHash({parent,key}).slice(0,48)}`;}
 private validateVideoBindings(input:Parameters<SopMediaProducer>[0],task:PlanTask,node:GraphNode,inputs:Record<string,PortMaterial>,bindings:Record<string,FrozenInput>,workflow:WorkflowDetail){
  if(task.expected_outputs.length!==1||task.expected_outputs[0]!.role!=='video'||!task.expected_outputs[0]!.mime.startsWith('video/')||!task.expected_outputs[0]!.segment_id)fail('SOP_CLOUD_VIDEO_EXACT_SEGMENT_REQUIRED');
  const instance=workflowInstanceInputs(node,workflow.io_schema),uiNodes=workflow.doc.nodes as Array<{id:string|number;inputs?:Array<{name?:string;widget?:{name?:string}}> ;widgets_values_named?:Record<string,unknown>}>;
  for(const [port,actual]of Object.entries(inputs)){const declared=workflow.io_schema.inputs.find(p=>p.port===port&&!p.advanced),physical=node.ports.find(p=>p.name===port&&p.direction==='in');if(!declared||!physical||physical.kind!==declared.type||(declared.type.startsWith('material.')?!actual.mime_type.startsWith(declared.type.slice('material.'.length)+'/'):!actual.mime_type.startsWith('text/')))fail('SOP_CLOUD_VIDEO_IGNORED_INPUT');}
  for(const port of instance.ports){const target=uiNodes.find(n=>String(n.id)===String(port.bind.node_id));if(!target||port.bind.kind!=='widget'||!((target.inputs?.filter(v=>v.widget)??[])[port.bind.widget_index]?.widget?.name??(target.inputs?.filter(v=>v.widget)??[])[port.bind.widget_index]?.name??Object.keys((target as any).widgets_values_named??{})[port.bind.widget_index])||port.required&&!inputs[port.port]&&(instance.values[port.port]??port.default)===undefined)fail('SOP_CLOUD_VIDEO_INPUT_MAPPING_INCOMPLETE');}
  for(const spec of task.expected_outputs){const port=workflow.io_schema.outputs.find(p=>p.port===spec.port&&!p.advanced&&p.type==='material.video'),physical=node.ports.find(p=>p.name===spec.port&&p.direction==='out'&&p.kind==='material.video');if(!port||!physical||port.bind.kind!=='artifact'||!uiNodes.some(n=>String(n.id)===String(port.bind.node_id)))fail('SOP_CLOUD_VIDEO_OUTPUT_MAPPING_INCOMPLETE');}
  const doc=json(this.required(input.sources,'R1','render_contract').bytes);const contracts=Array.isArray(doc.segments)?doc.segments:[doc];
  const contract=contracts.find((c:Record<string,unknown>)=>(c.segment_id??c.id)===task.expected_outputs[0]!.segment_id);if(!contract)fail('SOP_CLOUD_ACCEPTED_RENDER_CONTRACT_MISSING');
  const required=[contract.first_frame,...(contract.ref_images??[]).map((r:Record<string,unknown>)=>r.artifact),...(contract.ref_audios??[]).map((r:Record<string,unknown>)=>r.artifact)].map(r=>DramaSopArtifactRef.parse(r));
  const bound=Object.values(bindings).filter(b=>b.ref).map(b=>snapshotHash(b.ref));
  if(required.some(r=>!bound.includes(snapshotHash(r))))fail('SOP_CLOUD_WORKFLOW_CANNOT_BIND_COMPLETE_REF2VA_INPUTS');
  if(!Object.values(inputs).some(i=>i.mime_type.startsWith('text/')&&i.bytes.toString('utf8')===contract.prompt))fail('SOP_CLOUD_WORKFLOW_PROMPT_NOT_ACCEPTED_R1');
  const value=(key:string)=>inputs[key]?Number(inputs[key]!.bytes.toString('utf8')):Number(instance.values[key]??workflow.io_schema.inputs.find(p=>p.port===key)?.default);
  if(value('width')!==contract.delivery?.output_width||value('height')!==contract.delivery?.output_height||value('delivery_duration_seconds')!==contract.duration_sec||value('delivery_frames')!==Math.round(contract.duration_sec*contract.delivery.fps))fail('SOP_CLOUD_VIDEO_PHYSICAL_CONFIG_NOT_ACCEPTED_R1');
 }
 private async imageShape(project:string,ref:ReturnType<typeof DramaSopArtifactRef.parse>){const a=await this.deps.artifacts.read(project,ref);const dir=mkdtempSync(join(tmpdir(),'acp-sop-board-'));try{const p=join(dir,'board');writeFileSync(p,a.bytes);const shape=await ffprobe(p);if(!shape.width||!shape.height)fail('SOP_CLOUD_BOARD_IMAGE_UNDECODABLE');return{width:shape.width,height:shape.height};}finally{rmSync(dir,{recursive:true,force:true});}}
 private task(input:Parameters<SopMediaProducer>[0],task:PlanTask,node:GraphNode,inputs:Record<string,PortMaterial>,bindings:Record<string,FrozenInput>,parent:string,job:string,execution:string){
  const id=this.childId(parent,task.task_key),current=this.active.get(id);if(current)return current;
  const work=this.runTask(input,task,node,inputs,bindings,parent,job,execution,id).finally(()=>this.active.delete(id));this.active.set(id,work);return work;
 }
 private async runTask(input:Parameters<SopMediaProducer>[0],task:PlanTask,node:GraphNode,inputs:Record<string,PortMaterial>,bindings:Record<string,FrozenInput>,parent:string,job:string,execution:string,id:string):Promise<Record<string,string>>{
  const parents=input.run.stages.slice(0,input.run.stages.findIndex(s=>s.stage===input.stage));
  const now=new Date().toISOString();const base={parent_node_run_id:parent,graph_job_id:job,project_id:input.projectId,execution_id:execution,sop_run_id:input.run.run_id,sop_revision:input.run.revision,stage:input.stage,task_key:task.task_key,workflow_sha256:task.workflow_sha256,node_json:JSON.stringify(node),inputs_json:JSON.stringify(bindings),parent_refs_json:JSON.stringify(parents.flatMap(s=>s.outputs.map(o=>({stage:s.stage,slot:o.slot,artifact:o.artifact})))),parent_seals_json:JSON.stringify(parents.map(s=>s.seal_sha256)),parent_state_json:JSON.stringify(input.run)};
  const hash=requestHash(base);let row=this.deps.db.prepare('SELECT * FROM drama_sop_cloud_tasks WHERE child_run_id=?').get(id) as CloudTaskRow|undefined;
  if(row&&row.request_sha256!==hash)fail('SOP_CLOUD_CHILD_REQUEST_CHANGED');
  const inputIds=Object.fromEntries(Object.entries(bindings).map(([port,b])=>[port,b.ref?.material_id??b.source_ref.material_id]));
  if(!row){await input.fresh();const original=this.deps.db.prepare('SELECT child_run_id FROM drama_sop_cloud_tasks WHERE graph_job_id=? AND execution_id=? AND task_key=?').get(job,execution,task.task_key);if(original)fail('SOP_CLOUD_ORIGINAL_OUTER_RUN_REQUIRES_RECONCILIATION');const parentRow=this.deps.db.prepare('SELECT * FROM graph_node_runs WHERE node_run_id=?').get(parent) as Record<string,unknown>|undefined;const jobRow=this.deps.db.prepare('SELECT * FROM graph_jobs WHERE job_id=?').get(job) as Record<string,unknown>|undefined;if(!parentRow||parentRow.status!=='running'||parentRow.project_id!==input.projectId||parentRow.node_id!==input.node.id||!jobRow||jobRow.project_id!==input.projectId||!JSON.parse(String(jobRow.run_ids_json)).includes(parent))fail('SOP_CLOUD_PARENT_JOB_NOT_RUNNING');
   this.deps.db.exec('BEGIN IMMEDIATE');try{this.deps.db.prepare("INSERT INTO graph_node_runs(node_run_id,project_id,node_id,graph_revision,node_hash,status,inputs_json,outputs_json,error_json,created_at,finished_at) VALUES(?,?,?,?,?,'running',?,'{}',NULL,?,NULL)").run(id,input.projectId,node.id,Number(parentRow.graph_revision),snapshotHash(node),JSON.stringify(inputIds),now);this.deps.db.prepare("INSERT INTO drama_sop_cloud_tasks(child_run_id,parent_node_run_id,graph_job_id,project_id,execution_id,sop_run_id,sop_revision,stage,task_key,request_sha256,workflow_sha256,node_json,inputs_json,parent_refs_json,parent_seals_json,parent_state_json,outputs_json,state,error,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'{}','prepared',NULL,?,?)").run(id,parent,job,input.projectId,execution,input.run.run_id,input.run.revision,input.stage,task.task_key,hash,task.workflow_sha256,base.node_json,base.inputs_json,base.parent_refs_json,base.parent_seals_json,base.parent_state_json,now,now);this.deps.db.exec('COMMIT');}catch(e){this.deps.db.exec('ROLLBACK');throw e;}
   row=this.deps.db.prepare('SELECT * FROM drama_sop_cloud_tasks WHERE child_run_id=?').get(id) as CloudTaskRow;
  }
  if(row.state==='succeeded')return verifySopCloudTaskSource(this.deps.db,this.deps.cas,id).outputs;
  if(['failed','canceled'].includes(row.state))fail('SOP_CLOUD_ORIGINAL_CHILD_TERMINAL');
  // Committer's CAS+GraphRun transaction may have completed before the nested
  // task mirror was saved. Re-adopt only its actual verified original outputs.
  const committed=this.deps.db.prepare('SELECT status,outputs_json FROM graph_node_runs WHERE node_run_id=?').get(id) as {status:string;outputs_json:string}|undefined;
  if(committed?.status==='succeeded'){
   const original=row;
   this.deps.db.prepare("UPDATE drama_sop_cloud_tasks SET outputs_json=?,state='succeeded',error=NULL,updated_at=? WHERE child_run_id=?").run(committed.outputs_json,new Date().toISOString(),id);
   try{return verifySopCloudTaskSource(this.deps.db,this.deps.cas,id).outputs;}catch(e){this.deps.db.prepare('UPDATE drama_sop_cloud_tasks SET outputs_json=?,state=?,error=?,updated_at=? WHERE child_run_id=?').run(original.outputs_json,original.state,String(e),new Date().toISOString(),id);throw e;}
  }
  let ownsAttempt=false;
  try{
   let generated:NodeOutputs|null;const receipt=this.deps.receipts.get(id);
   if(receipt){
    verifyOwnedSopCloudTask(this.deps.db,this.deps.cas,id);if(!receipt.external_task_id)fail('SOP_CLOUD_SUBMISSION_UNKNOWN_NO_TASK_ID');
    generated=null;const until=Date.now()+Math.max(60_000,Number(process.env.ACP_CLOUD_POLL_TIMEOUT_MS)||2_400_000);
    while(Date.now()<until){await input.fresh();this.assertChildActive(id);verifyOwnedSopCloudTask(this.deps.db,this.deps.cas,id);generated=await this.deps.runner.recover(input.projectId,node,id,inputs,{waitForDeferredObservation:true});if(generated)break;await new Promise(done=>setTimeout(done,2000));}
    if(!generated)fail('SOP_CLOUD_ORIGINAL_TASK_STILL_RUNNING');
   }
   else{if(row.state!=='prepared')fail('SOP_CLOUD_SUBMISSION_UNKNOWN_NO_RECEIPT');await input.fresh();await this.deps.beforePaid(input.projectId,id);await input.fresh();this.assertChildActive(id);const claimed=this.deps.db.prepare("UPDATE drama_sop_cloud_tasks SET state='running',updated_at=? WHERE child_run_id=? AND state='prepared'").run(new Date().toISOString(),id);if(Number(claimed.changes)!==1)fail('SOP_CLOUD_CHILD_ALREADY_CLAIMED');ownsAttempt=true;this.preProviderClaims.set(id,{project:input.projectId,requestSha:row.request_sha256});generated=await this.deps.runner.run(input.projectId,node,inputs,id,{waitForDeferredObservation:true});}
   await input.fresh();this.assertChildActive(id);
   const actual=this.deps.receipts.get(id);if(!actual||actual.provider!=='runninghub'||actual.state!=='succeeded'||!actual.external_task_id)fail('SOP_CLOUD_ACTUAL_PROVIDER_SUCCESS_REQUIRED');
   for(const expected of task.expected_outputs)if(generated[expected.port]?.mime!==expected.mime)fail('SOP_CLOUD_PROVIDER_OUTPUT_SCOPE_MISMATCH');
   const outputs=this.deps.committer.commit({project_id:input.projectId,node,run_id:id,graph_revision:Number(input.metadata.graph_revision),input_material_ids:inputIds},generated);
   this.deps.db.prepare("UPDATE drama_sop_cloud_tasks SET outputs_json=?,state='succeeded',error=NULL,updated_at=? WHERE child_run_id=?").run(JSON.stringify(outputs),new Date().toISOString(),id);
   return verifySopCloudTaskSource(this.deps.db,this.deps.cas,id).outputs;
  }catch(error){const receipt=this.deps.receipts.get(id);const current=this.deps.db.prepare('SELECT state FROM drama_sop_cloud_tasks WHERE child_run_id=?').get(id) as {state:string}|undefined;if(ownsAttempt||receipt||current?.state==='prepared'){const witness=runningHubPreProviderProof(error),preProvider=!receipt&&witness?.project_id===input.projectId&&witness.node_run_id===id&&witness.node_sha256===snapshotHash(node)?{schema:'acp-sop-pre-provider-failure-v1',proof:witness}:null;const state=preProvider?'failed':receipt?.state==='failed'?'failed':receipt?.state==='canceled'?'canceled':!receipt&&current?.state==='prepared'?'prepared':'submission_unknown';this.deps.db.prepare('UPDATE drama_sop_cloud_tasks SET state=?,error=?,updated_at=? WHERE child_run_id=?').run(state,preProvider?JSON.stringify(preProvider):error instanceof Error?error.message:String(error),new Date().toISOString(),id);}throw error;}finally{if(ownsAttempt)this.preProviderClaims.delete(id);}
 }
 /** Install this sync callback in the shared runner; it is called around uploads and immediately before provider intent. */
 guardChildIfOwned(childRunId:string):void{
  if(!this.deps.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='drama_sop_cloud_tasks'").get())return;
  const owned=this.deps.db.prepare('SELECT project_id FROM drama_sop_cloud_tasks WHERE child_run_id=?').get(childRunId) as {project_id:string}|undefined;
  if(!owned)return;
  verifyOwnedSopCloudTask(this.deps.db,this.deps.cas,childRunId);
  this.assertChildActive(childRunId);
  const row=this.deps.db.prepare('SELECT * FROM drama_sop_cloud_tasks WHERE child_run_id=?').get(childRunId) as CloudTaskRow;
  if(row.stage==='V1'){const execution=new SqliteSopExecutionRepository(this.deps.db).get(row.project_id,row.execution_id);verifyV1RetainedVideos({db:this.deps.db,cas:this.deps.cas,run:JSON.parse(row.parent_state_json),plan:execution.profile.cloud_plan});}
  const result:unknown=this.deps.beforePaid(owned.project_id,childRunId);
  if(result&&typeof(result as {then?:unknown}).then==='function')fail('SOP_CLOUD_SYNC_PAID_GUARD_REQUIRED');
 }
 assertChildActive(childRunId:string):void{
  const row=this.deps.db.prepare('SELECT * FROM drama_sop_cloud_tasks WHERE child_run_id=?').get(childRunId) as CloudTaskRow|undefined;if(!row)fail('SOP_CLOUD_CHILD_OWNER_MISSING');
  if(!this.deps.receipts.get(childRunId)){const physical=this.deps.db.prepare('SELECT status,outputs_json FROM graph_node_runs WHERE node_run_id=?').get(childRunId);if(physical?.status!=='running'||snapshotHash(JSON.parse(String(physical.outputs_json)))!==snapshotHash({}))fail('SOP_CLOUD_PRE_PROVIDER_PHYSICAL_CHILD_NOT_RUNNING');}
  const parent=this.deps.db.prepare('SELECT status FROM graph_node_runs WHERE node_run_id=?').get(row.parent_node_run_id) as {status:string}|undefined;
  const live=this.deps.db.prepare('SELECT state_json FROM drama_sop_runs WHERE project_id=? AND run_id=?').get(row.project_id,row.sop_run_id) as {state_json:string}|undefined;
  const run=live?DramaSopRun.parse(JSON.parse(live.state_json)):null;
  const stage=run?.stages.find(s=>s.stage===row.stage),origin=DramaSopRun.parse(JSON.parse(row.parent_state_json)).stages.find(s=>s.stage===row.stage);
  if(!run||run.revision!==row.sop_revision||run.current_stage!==row.stage||run.status!=='awaiting_outputs'||stage?.status!=='awaiting_outputs'||!stage.started||stage.attempt!==origin?.attempt||parent?.status!=='running'||['canceled','failed'].includes(row.state))fail('SOP_CLOUD_PARENT_AUTHORIZATION_REVOKED');
 }
 async cancelOwned(projectId:string,sopRunId:string,cutoffRevision:number):Promise<void>{
  const rows=this.deps.db.prepare("SELECT * FROM drama_sop_cloud_tasks WHERE project_id=? AND sop_run_id=? AND sop_revision<? AND state NOT IN ('failed','canceled','succeeded')").all(projectId,sopRunId,cutoffRevision) as CloudTaskRow[];
  for(const row of rows){verifyOwnedSopCloudTask(this.deps.db,this.deps.cas,row.child_run_id);const r=this.deps.receipts.get(row.child_run_id);if(!r){if(row.state!=='prepared')fail('SOP_CLOUD_CANCEL_SUBMISSION_UNKNOWN');this.deps.db.prepare("UPDATE drama_sop_cloud_tasks SET state='canceled',updated_at=? WHERE child_run_id=?").run(new Date().toISOString(),row.child_run_id);this.deps.db.prepare("UPDATE graph_node_runs SET status='canceled',finished_at=? WHERE node_run_id=? AND status='running'").run(new Date().toISOString(),row.child_run_id);continue;}if(!r.external_task_id)fail('SOP_CLOUD_CANCEL_TASK_ID_UNKNOWN');await this.deps.runner.cancel(row.child_run_id);const settled=this.deps.receipts.get(row.child_run_id);if(!settled||!['canceled','succeeded','failed'].includes(settled.state))fail('SOP_CLOUD_CANCEL_UNCONFIRMED');if(settled.state==='canceled'){this.deps.db.prepare("UPDATE drama_sop_cloud_tasks SET state='canceled',updated_at=? WHERE child_run_id=?").run(new Date().toISOString(),row.child_run_id);this.deps.db.prepare("UPDATE graph_node_runs SET status='canceled',finished_at=? WHERE node_run_id=? AND status='running'").run(new Date().toISOString(),row.child_run_id);}}
 }
}
