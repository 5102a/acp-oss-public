import {existsSync,readFileSync,readdirSync,realpathSync,statSync} from 'node:fs';
import {resolve,join,relative,isAbsolute} from 'node:path';
import {createHash} from 'node:crypto';
import {proveLegacyA1CheckpointGuardBoundary,verifyNativeCheckpointErrorProcess} from '@acp/adapter-agent-omp';
import type {SopCheckpointReconcileRequest,SopCheckpointNativeErrorReconcileRequest,DramaSopArtifactRef} from '@acp/contract';
import type {CheckpointBundle} from '../sop/checkpoints.ts';
import type {StageContext} from '../sop/service.ts';
import {snapshotHash} from '../execution/json-snapshot.ts';
const digest=(b:Buffer|string)=>createHash('sha256').update(b).digest('hex');
const fields=['project_id','run_id','stage','job_id','session_id','expected_revision','bundle_sha256','policy_sha256','original_job_sha256','original_request_sha256','original_error'] as const;
function contained(root:string,path:string){const r=relative(root,path);return r!==''&&!isAbsolute(r)&&r!=='..'&&!r.startsWith('../')&&!r.startsWith('..\\');}
/** Explicit operator-installed historical evidence, never supplied by HTTP.
 * This grants only a same-intent pre-execution recovery. It is retrospective
 * source analysis, not an invented receipt from the old native process. */
export function historicalCheckpointPreexecutionProvider(dataRoot:string){
 return async(context:StageContext,input:SopCheckpointReconcileRequest):Promise<Record<string,unknown>|null>=>{
  const data=realpathSync(dataRoot),config=join(data,'sop','checkpoint-preexecution-history.json');
  if(!existsSync(config))return null;
  if(realpathSync(config)!==resolve(config)||statSync(config).size>65536)throw Error('SOP_CHECKPOINT_HISTORY_CONFIG_SCOPE');
  const registry=JSON.parse(readFileSync(config,'utf8'));
  if(registry.schema!=='sop-checkpoint-preexecution-history-v1'||!Array.isArray(registry.entries)||registry.entries.length>16)throw Error('SOP_CHECKPOINT_HISTORY_CONFIG_INVALID');
  const entries=registry.entries.filter((e:any)=>e.project_id===context.project_id&&e.run_id===context.run_id&&e.job_id===input.job_id);
  if(entries.length!==1)return null;const entry=entries[0];
  if(fields.some(k=>entry[k]!==({project_id:context.project_id,run_id:context.run_id,...input} as any)[k])||entry.stage!=='A1'||snapshotHash(entry.original_request)!==input.original_request_sha256)throw Error('SOP_CHECKPOINT_HISTORY_INTENT_SCOPE');
  const evidence=realpathSync(resolve(data,'..','evidence'));
  const readEvidence=(ref:any)=>{
   if(!ref||typeof ref.path!=='string'||!/^[a-f0-9]{64}$/.test(ref.sha256))throw Error('SOP_CHECKPOINT_HISTORY_EVIDENCE_INVALID');
   const path=resolve(evidence,ref.path);if(!contained(evidence,path)||!existsSync(path)||realpathSync(path)!==path||!statSync(path).isFile()||statSync(path).size>1024*1024)throw Error('SOP_CHECKPOINT_HISTORY_EVIDENCE_SCOPE');
   const bytes=readFileSync(path);if(digest(bytes)!==ref.sha256)throw Error('SOP_CHECKPOINT_HISTORY_EVIDENCE_CHANGED');return bytes;
  };
  const original=JSON.parse(readEvidence(entry.original_request_file).toString('utf8'));
  if(snapshotHash(original)!==input.original_request_sha256)throw Error('SOP_CHECKPOINT_HISTORY_REQUEST_CHANGED');
  const originalJob=JSON.parse(readEvidence(entry.original_job_file).toString('utf8')).job;
  if(snapshotHash(originalJob)!==input.original_job_sha256||originalJob.status!=='unknown'||originalJob.error!==input.original_error||originalJob.receipt_json!==null)throw Error('SOP_CHECKPOINT_HISTORY_JOB_CHANGED');
  const boundary=proveLegacyA1CheckpointGuardBoundary(readEvidence(entry.original_adapter_file));
  const receiptRoot=join(data,'local-omp-process-receipts');if(!existsSync(receiptRoot)||realpathSync(receiptRoot)!==receiptRoot)throw Error('SOP_CHECKPOINT_HISTORY_PROCESS_ROOT');
  const key=digest(input.session_id);if(readdirSync(receiptRoot).some(n=>n===key+'.json'||n.startsWith(key+'.')))throw Error('SOP_CHECKPOINT_HISTORY_NATIVE_INTENT_PRESENT');
  return {schema:'sop-checkpoint-historical-preexecution-boundary-v1',...Object.fromEntries(fields.map(k=>[k,entry[k]])),original_request:original,process_started:false,intent_created:false,source_boundary:boundary,historical_record_sha256:snapshotHash(entry),process_receipt_key:key,retrospective_static_analysis:true,original_runtime_receipt:false};
 };
}
/** The real native error has been executed. This is not a no-execution proof
 * and never turns a stream error, empty output or zero usage into approval. */
export function nativeCheckpointErrorProvider(dataRoot:string,reader:{read(p:string,r:DramaSopArtifactRef):{ref:DramaSopArtifactRef;project_id:string;bytes:Buffer;source_verified:boolean;mime_type:string}},currentBundle:(context:StageContext)=>CheckpointBundle,authorizedCli:(projectId:string)=>{cli_sha256:string}|null){
 return async(context:StageContext,input:SopCheckpointNativeErrorReconcileRequest):Promise<Record<string,unknown>>=>{
  const data=realpathSync(dataRoot),root=join(data,'local-omp-process-receipts');if(realpathSync(root)!==root)throw Error('SOP_CHECKPOINT_NATIVE_ERROR_ROOT');
  const key=digest(input.session_id),read=(suffix:string)=>{const path=join(root,key+suffix);if(!existsSync(path)||realpathSync(path)!==path||!statSync(path).isFile()||statSync(path).size>128*1024*1024)throw Error('SOP_CHECKPOINT_NATIVE_ERROR_FILE_SCOPE');return readFileSync(path);};
  const raw=read('.json'),request=read('.av-v3-request.json'),response=read('.av-v3-response.json'),receipt=JSON.parse(raw.toString('utf8'));
  if(digest(raw)!==input.process_receipt_sha256||digest(receipt.stdout_jsonl)!==input.stdout_sha256)throw Error('SOP_CHECKPOINT_NATIVE_ERROR_SOURCE_CHANGED');
  const events=receipt.stdout_jsonl.trim().split(/\r?\n/).map((s:string)=>JSON.parse(s)),user=events.find((e:any)=>e.type==='message_end'&&e.message?.role==='user')?.message;
  if(!user||!Array.isArray(user.content))throw Error('SOP_CHECKPOINT_NATIVE_ERROR_INPUT_MISSING');
  const text=user.content.filter((p:any)=>p.type==='text').map((p:any)=>p.text).join('\n'),submitted=text.replace(/\n(?:<file name="[^"]+"><\/file>\n)+$/,'');
  const knownMarkers=['冻结批准bundle=','冻结只读批准参考bundle（全部字段完整保留；原bundle SHA不变）='];const marker=knownMarkers.find(m=>submitted.includes(m))??'',at=marker?submitted.lastIndexOf(marker):-1;
  if(at<0)throw Error('SOP_CHECKPOINT_NATIVE_ERROR_BUNDLE_MISSING');
  const original=JSON.parse(submitted.slice(at+marker.length)),bundle=currentBundle(context);
  if(snapshotHash(original)!==input.bundle_sha256||snapshotHash(bundle)!==input.bundle_sha256||original.project_id!==context.project_id||original.run_id!==context.run_id||original.stage!==context.stage||original.closure_sha256!==context.closure_sha256)throw Error('SOP_CHECKPOINT_NATIVE_ERROR_BUNDLE_CHANGED');
  const sources=bundle.required_refs.map(ref=>{const a=reader.read(context.project_id,ref);if(!a.source_verified||a.project_id!==context.project_id||snapshotHash(a.ref)!==snapshotHash(ref)||digest(a.bytes)!==ref.sha256)throw Error('SOP_CHECKPOINT_NATIVE_ERROR_ASSET_CHANGED');return{material_id:ref.material_id,source_sha256:ref.sha256,mime_type:a.mime_type};});
  const cli=authorizedCli(context.project_id);if(!cli)throw Error('SOP_CHECKPOINT_NATIVE_ERROR_CLI_UNAUTHORIZED');
  const evidence=verifyNativeCheckpointErrorProcess(raw,{request,response},{project_id:context.project_id,session_id:input.session_id,run_id:context.run_id,stage:input.stage,closure_sha256:context.closure_sha256,bundle_sha256:input.bundle_sha256,cli_sha256:cli.cli_sha256,request_text:submitted,sources});
  if(evidence.native_wire_sha256!==input.native_wire_sha256)throw Error('SOP_CHECKPOINT_NATIVE_ERROR_WIRE_CHANGED');
  return {schema:'sop-checkpoint-native-error-boundary-v1',project_id:context.project_id,run_id:context.run_id,...input,classification:'executed_native_technical_failure',process_started:true,valid_review:false,terminal:'error',process_evidence:evidence};
 };
}
