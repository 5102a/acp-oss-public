import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { PlatformError, ProjectGraph, AdmitCloudR2T2Observation, CloudR2T2ObservationReceipt, type SongMaterialIdentity } from '@acp/contract';
import { normalizeCanonicalGraphNode } from '@acp/sdk';
import { inspectFlac } from '@acp/adapter-comfyui';
import type { RuntimeService } from '../store.ts';
import { snapshotHash } from '../execution/json-snapshot.ts';
import { assertZeroPaidAllowed } from '../execution/zero-paid-guard.ts';
import { runningHubFrozenCostFields } from '../execution/runninghub-create-cost-snapshot.ts';
import {audioProofStep,runAudioProofSync,runAudioProofAsync} from './frozen-song-audio-proof.ts';
import { NativeAudioReviewService } from './native-audio-review-service.ts';
import { importedHistory } from './song-import-history.ts';

const sha=(bytes:Buffer|string)=>createHash('sha256').update(bytes).digest('hex');
function fail(message:string):never{throw new PlatformError('GRAPH_CONFLICT',message,'核对原云任务、原请求与原音精确样本，不重新推理或补写未知结果。',409);}
const parse=(text:string):any=>{try{return JSON.parse(text);}catch{return fail('云R2T2持久JSON已损坏');}};
const equal=(a:unknown,b:unknown)=>snapshotHash(a)===snapshotHash(b);

/** The prompt CAS is only accepted when its original serialization matches the hash
 * frozen before provider submission. No caller-provided transcript or approval exists. */
export function verifyCloudR2T2Prompt(prompt:any, original:any, requestHash:string, workflowId:string, revision:number){
 if(sha(JSON.stringify(prompt))!==original.provider_prompt_sha256)fail('云R2T2原API prompt摘要不一致');
 const fields=original.node_info_list;
 if(!Array.isArray(fields)||![1,2].includes(fields.length)||fields.some((f:any)=>!f||!equal(Object.keys(f).sort(),['fieldName','fieldValue','nodeId'])))fail('云R2T2实际提交字段未闭合到唯一原音');
 const audioFields=fields.filter((f:any)=>f.nodeId==='1'&&f.fieldName==='audio'),languageFields=fields.filter((f:any)=>f.nodeId==='3'&&f.fieldName==='language');
 if(audioFields.length!==1||languageFields.length>1||audioFields.length+languageFields.length!==fields.length||typeof audioFields[0].fieldValue!=='string'||audioFields[0].fieldValue!==original.workflow_input_files?.media?.input_file||languageFields.some((f:any)=>f.fieldValue!=='Chinese'))fail('云R2T2只允许唯一原音及显式Chinese语言覆盖');
 const frozenCost=runningHubFrozenCostFields(original);
 if(sha(JSON.stringify({site:original.runninghub_site,cloud_id:original.runninghub_workflow_id,workflow_id:workflowId,revision,fields,...frozenCost}))!==requestHash)fail('云R2T2provider请求摘要不一致');
 if(!equal(Object.keys(prompt).sort(),['1','2','3','4','5','6']))fail('云R2T2包含未审查的额外算子');
 const exact=(node:string,type:string,inputs:any)=>{if(prompt[node]?.class_type!==type||!equal(prompt[node]?.inputs,inputs))fail(`云R2T2算子${node}输入或连线不符合冻结协议`);};
 if(prompt['1']?.class_type!=='LoadAudio'||!equal(Object.keys(prompt['1'].inputs).sort(),['audio','audioUI'])||typeof prompt['1'].inputs.audio!=='string'||prompt['1'].inputs.audioUI!=='')fail('云R2T2源加载器不合法');
 exact('2','R2T2GGUFLoader',{n_threads:8,gpu_layers:-1,n_batch:1024,n_ctx:8192});
 const baseLanguage=prompt['3']?.inputs?.language;if(!['Auto','Chinese'].includes(baseLanguage))fail('云R2T2冻结识别语言仅允许Auto或Chinese');
 const effectiveLanguage=languageFields.length?languageFields[0].fieldValue:baseLanguage;if(!['Auto','Chinese'].includes(effectiveLanguage))fail('云R2T2有效识别语言不合法');
 if(effectiveLanguage==='Chinese'&&Object.keys(frozenCost).length!==3)fail('云R2T2显式Chinese必须固定实际提交body摘要');
 exact('3','R2T2Transcribe',{model:['2',0],audio:['1',0],mode:'offline',language:baseLanguage,context:'',hotwords:'',channel:'mean',auto_gain:true,stream_chunk_ms:160});
 for(const [node,source,slot,format] of [['4','3',2,'json'],['5','3',2,'txt'],['6','2',1,'txt']] as const){const prefix=prompt[node]?.inputs?.filename_prefix;if(typeof prefix!=='string'||!prefix||prefix.length>200)fail('云R2T2保存节点文件前缀不合法');exact(node,'SaveText',{text:[source,slot],filename_prefix:prefix,format});}
 return sha(JSON.stringify(prompt));
}
export function assertCloudR2T2Partition(parts:{start_sample:number;end_sample:number}[],total:number){let end=0;for(const p of parts){if(p.start_sample!==end||p.end_sample<=p.start_sample||p.end_sample>total)fail('云R2T2样本范围错序、重复、重叠或缺失');end=p.end_sample;}if(end!==total)fail('云R2T2未覆盖完整原音样本');}
export function inspectCloudR2T2Source(bytes:Buffer,mime:string){
 if(mime==='audio/flac'){const f=inspectFlac(bytes);return {sample_rate:f.sample_rate,channels:f.channels,total_samples:f.total_samples};}
 if(mime!=='audio/wav'||bytes.length<44||bytes.toString('ascii',0,4)!=='RIFF'||bytes.toString('ascii',8,12)!=='WAVE'||bytes.readUInt32LE(4)!==bytes.length-8)fail('云R2T2片段格式不是完整FLAC或PCM WAV');
 let fmt:{sample_rate:number;channels:number;block_align:number;bits:number;valid_bits:number}|undefined,dataBytes:number|undefined,dataOffset:number|undefined,chunks=0;
 for(let offset=12;offset<bytes.length;){
  if(offset+8>bytes.length||++chunks>256)fail('云R2T2 WAV头截断或块数量异常');
  const kind=bytes.toString('ascii',offset,offset+4),size=bytes.readUInt32LE(offset+4),start=offset+8,end=start+size,next=end+(size%2);
  if(end>bytes.length||next>bytes.length)fail('云R2T2 WAV块或尾部padding截断');
  if(kind==='fmt '){
   if(fmt||![16,40].includes(size))fail('云R2T2 WAV不是唯一PCM格式');
   const tag=bytes.readUInt16LE(start),channels=bytes.readUInt16LE(start+2),sample_rate=bytes.readUInt32LE(start+4),block_align=bytes.readUInt16LE(start+12),bits=bytes.readUInt16LE(start+14);let valid_bits=bits;
   if(size===16){if(tag!==1)fail('云R2T2 WAV基础格式不是整数PCM');}
   else{
    if(tag!==0xfffe||bytes.readUInt16LE(start+16)!==22||!bytes.subarray(start+24,start+40).equals(Buffer.from('0100000000001000800000aa00389b71','hex')))fail('云R2T2 WAV扩展格式不是合法PCM GUID/cbSize');
    valid_bits=bytes.readUInt16LE(start+18);const mask=bytes.readUInt32LE(start+20);
    if(valid_bits<1||valid_bits>bits||(mask&0xfffc0000)!==0)fail('云R2T2 WAV扩展有效bit或通道mask不合法');
    let positions=0;for(let remaining=mask;remaining;remaining=remaining&(remaining-1))positions++;
    if(mask!==0&&positions!==channels)fail('云R2T2 WAV通道mask数量不符');
   }
   if(!channels||!sample_rate||![16,24,32].includes(bits)||block_align!==channels*bits/8||bytes.readUInt32LE(start+8)!==sample_rate*block_align)fail('云R2T2 WAV样本头不一致');
   fmt={channels,sample_rate,block_align,bits,valid_bits};
  }
  if(kind==='data'){if(dataBytes!==undefined||!fmt)fail('云R2T2 WAV数据块重复或缺少先行fmt');dataBytes=size;dataOffset=start;}
  offset=next;
 }
 if(!fmt||!dataBytes||dataOffset===undefined||dataBytes%fmt.block_align)fail('云R2T2 WAV没有完整样本');
 if(fmt.valid_bits<fmt.bits){const width=fmt.bits/8,divisor=2**(fmt.bits-fmt.valid_bits);for(let i=dataOffset;i<dataOffset+dataBytes;i+=width)if(bytes.readUIntLE(i,width)%divisor!==0)fail('云R2T2 WAV有效bit之外含非零样本padding');}
 return {sample_rate:fmt.sample_rate,channels:fmt.channels,total_samples:dataBytes/fmt.block_align};
}

export class CloudR2T2ObservationService {
 constructor(private readonly runtime:RuntimeService){}
 private ready(){if(!this.runtime.getStore().db.prepare("SELECT 1 FROM sqlite_master WHERE name='cloud_r2t2_observations'").get())throw new PlatformError('ADAPTER_UNAVAILABLE','云R2T2观察存储未迁移','应用0027迁移。',503);}
 private read(ref:SongMaterialIdentity,project?:string){const m=this.runtime.getMaterialV2(ref.material_id),bytes=this.runtime.readMaterialV2Bytes(ref.material_id).bytes;if((project&&m.project_id!==project&&m.project_id!==null)||m.sha256!==ref.sha256||bytes.length!==m.size_bytes||sha(bytes)!==ref.sha256)fail('云R2T2 CAS字节、身份或归属不一致');return {m,bytes};}
 private ref(id:string){const m=this.runtime.getMaterialV2(id);return {material_id:m.material_id,sha256:m.sha256};}
 private pcm(bytes:Buffer,rate:number,channels:number){return execFileSync(process.env.ACP_ARBITRATION_FFMPEG??'ffmpeg',['-hide_banner','-loglevel','error','-i','pipe:0','-map','0:a:0','-f','s32le','-acodec','pcm_s32le','-ar',String(rate),'-ac',String(channels),'pipe:1'],{input:bytes,maxBuffer:256*1024*1024,timeout:20000,windowsHide:true});}
 private collect(songId:string,versionId:string,input:AdmitCloudR2T2Observation,allowHistoricalRead=false,includeSource=true){return runAudioProofSync(this.collectSteps(songId,versionId,input,allowHistoricalRead,includeSource,false));}
 private collectAsync(songId:string,versionId:string,input:AdmitCloudR2T2Observation,allowHistoricalRead=false,includeSource=true){return runAudioProofAsync(this.collectSteps(songId,versionId,input,allowHistoricalRead,includeSource,true));}
 private *collectSteps(songId:string,versionId:string,input:AdmitCloudR2T2Observation,allowHistoricalRead:boolean,includeSource:boolean,asyncMode:boolean){
  const native=new NativeAudioReviewService(this.runtime),s=yield* audioProofStep(asyncMode,()=>native.sources(songId,versionId,input.job_id,input.production_plan_id),()=>native.sourcesAsync(songId,versionId,input.job_id,input.production_plan_id)),db=this.runtime.getStore().db;
  if(input.production_plan_id===null&&(!includeSource||!['t8_native_task_adoption','t8_local_saved_plan_render','mulacover_cloud_task_adoption','t8_supplied_abc_cloud_render','t8_edited_abc_cloud_render','normal_yue2_cloud_v169_generate'].includes(s.source.kind)))fail('Null plan缺少重算的native来源');
  if(!allowHistoricalRead&&importedHistory(this.runtime,'song_versions',versionId))fail('导入历史歌曲不能取得新云观察证明');
  assertCloudR2T2Partition(input.parts,s.info.total_samples);
  const pcm=this.pcm(s.content.bytes,s.info.sample_rate,s.info.channels),width=4*s.info.channels;
  if(pcm.length!==s.info.total_samples*width)fail('云R2T2原音样本数不一致');
  const parts=input.parts.map(p=>{
   const job=db.prepare('SELECT * FROM graph_jobs WHERE job_id=?').get(p.job_id),run=db.prepare('SELECT * FROM graph_node_runs WHERE node_run_id=?').get(p.node_run_id),provider=db.prepare('SELECT * FROM graph_provider_tasks WHERE node_run_id=?').get(p.node_run_id);
   if(!job||!run||!provider||job.status!=='succeeded'||run.status!=='succeeded'||provider.state!=='succeeded'||provider.provider!=='runninghub'||typeof provider.external_task_id!=='string'||!/^\d{12,25}$/.test(provider.external_task_id)||job.project_id!==run.project_id||job.node_id!==run.node_id||!equal(parse(String(job.run_ids_json)),[p.node_run_id])||(!allowHistoricalRead&&(importedHistory(this.runtime,'graph_jobs',p.job_id)||importedHistory(this.runtime,'graph_node_runs',p.node_run_id))))fail('云R2T2没有同一已完成真实GraphJob、run及provider任务');
   const snap=parse(String(job.snapshot_json)),bindings=parse(String(run.inputs_json)),outputs=parse(String(run.outputs_json)),original=parse(String(provider.receipt_json));
   if(!equal(snap.input_material_ids,bindings)||snap.graph_revision!==run.graph_revision||snap.node_hash!==run.node_hash||!equal(outputs,parse(String(job.outputs_json)))||sha(JSON.stringify({projectId:job.project_id,nodeId:job.node_id,options:parse(String(job.options_json))}))!==job.request_hash||!equal(Object.keys(bindings),['media'])||typeof bindings.media!=='string')fail('云R2T2任务快照、输入、输出或请求归属不一致');
   const source=this.ref(bindings.media),sourceContent=this.read(source,String(run.project_id)),staged=original.workflow_input_files;
   if(!staged||!equal(Object.keys(staged),['media'])||!equal(staged.media,{material_id:source.material_id,mime_type:sourceContent.m.mime_type,sha256:source.sha256,input_file:staged.media.input_file}))fail('云R2T2实际上传源闭包不一致');
   const shape=inspectCloudR2T2Source(sourceContent.bytes,sourceContent.m.mime_type);if(shape.sample_rate!==s.info.sample_rate||shape.channels!==s.info.channels||shape.total_samples!==p.end_sample-p.start_sample)fail('云R2T2片段采样率、声道或样本头不属于原音');
   // Decode without resampling: the uploaded FLAC/WAV must have the exact original
   // rate/channel/sample shape before PCM equality can prove source coverage.
   const sourcePcm=execFileSync(process.env.ACP_ARBITRATION_FFMPEG??'ffmpeg',['-hide_banner','-loglevel','error','-i','pipe:0','-map','0:a:0','-f','s32le','-acodec','pcm_s32le','pipe:1'],{input:sourceContent.bytes,maxBuffer:256*1024*1024,timeout:20000,windowsHide:true});
   // Matching samples at the native decode and constrained decode rules out a
   // wrong rate/channel masquerading through implicit resampling.
   const selected=pcm.subarray(p.start_sample*width,p.end_sample*width);
   if(!sourcePcm.equals(selected)||!this.pcm(sourceContent.bytes,s.info.sample_rate,s.info.channels).equals(selected))fail('云R2T2片段不是目标原音范围的逐样本PCM');
   const site=original.runninghub_site;
   const origins:Record<string,string>={cn:'https://www.runninghub.cn',international:'https://www.runninghub.ai'};
   if(!site||!origins[site.region]||site.origin!==origins[site.region]||site.upload_origin!==origins[site.region]||!/^\d{12,25}$/.test(String(original.runninghub_workflow_id)))fail('云R2T2站点原回执不合法');
   const revision=db.prepare('SELECT * FROM workflow_document_revisions WHERE project_id=? AND workflow_id=? AND revision=?').get(String(run.project_id),String(provider.workflow_id),Number(provider.workflow_revision));
   if(!revision)fail('云R2T2冻结工作流修订不存在');
   const graphRow=db.prepare('SELECT graph_json FROM graph_revisions WHERE project_id=? AND revision=?').get(String(run.project_id),Number(run.graph_revision));if(!graphRow)fail('云R2T2原图修订不存在');
   const graph=ProjectGraph.parse(parse(String(graphRow.graph_json))),rawNode=graph.nodes.find(n=>n.id===run.node_id);if(!rawNode)fail('云R2T2原图没有对应节点');const node=normalizeCanonicalGraphNode(rawNode),params={...node.params};delete params.selected_result_material_id;
   if(graph.project_id!==run.project_id||graph.revision!==run.graph_revision||node.type_id!=='workflow.new'||node.kind!=='workflow'||params.subject_id||sha(JSON.stringify({...node,params,resolved_subject_version:null}))!==run.node_hash||params.workflow_id!==provider.workflow_id||params.workflow_revision!==provider.workflow_revision||params.runninghub_workflow_id!==original.runninghub_workflow_id||params.runninghub_region!==site.region||params.backend_id!=='runninghub'||!equal(params.io_schema,parse(String(revision.io_schema_json))))fail('云R2T2provider任务未绑定原图配置与固定工作流修订');
   const io=parse(String(revision.io_schema_json)),prompt=parse(this.read(p.provider_prompt_material).bytes.toString('utf8'));
   const promptHash=verifyCloudR2T2Prompt(prompt,original,String(provider.request_hash),String(provider.workflow_id),Number(provider.workflow_revision));
   const output=(port:string,node:string,mime:string)=>{
    const schema=io.outputs?.find((o:any)=>o.port===port),id=outputs[port];
    if(!schema||schema.bind?.kind!=='artifact'||String(schema.bind.node_id)!==node||(schema.bind.file_index!==undefined&&schema.bind.file_index!==0)||typeof id!=='string')fail('云R2T2输出端口未绑定固定保存节点');
    const ref=this.ref(id),{m,bytes}=this.read(ref,String(run.project_id)),meta=m.metadata_json as Record<string,any>,lineage=this.runtime.getStore().getLineage(id),files=original.output_files?.filter((f:any)=>String(f.nodeId)===node);
    if(m.mime_type!==mime||!Array.isArray(files)||files.length!==1||files[0].fileUrl!==meta.source_url||meta.provider!=='runninghub'||meta.node_run_id!==p.node_run_id||meta.node_id!==run.node_id||meta.graph_revision!==run.graph_revision||meta.external_task_id!==provider.external_task_id||meta.workflow_id!==provider.workflow_id||meta.workflow_revision!==provider.workflow_revision||meta.runninghub_node_id!==node||meta.runninghub_file_index!==0||meta.output_port!==port||!equal(meta.runninghub_site,site)||meta.runninghub_workflow_id!==original.runninghub_workflow_id||!equal(meta.workflow_input_files,staged)||meta.source_artifact?.sha256!==ref.sha256||meta.source_artifact?.byte_length!==bytes.length||meta.source_artifact?.node_id!==node||meta.source_artifact?.file_index!==0||meta.source_artifact?.file_url!==files[0].fileUrl||lineage?.produced_by!==p.node_run_id||!equal(parse(String(lineage?.input_bindings)),bindings)||!equal(parse(String(lineage?.derived_from)),[source.material_id]))fail('云R2T2保存产物CAS、固定文件、站点或血缘不一致');
    return {ref,bytes};
   };
   if(!equal(Object.keys(outputs).sort(),['loader_status','raw_transcript_json','transcript_json']))fail('云R2T2具名产物集合不一致');
   const transcript=output('transcript_json','4','application/json'),raw=output('raw_transcript_json','5','text/plain'),loader=output('loader_status','6','text/plain'),result=parse(transcript.bytes.toString('utf8'));
   if(!equal(result,parse(raw.bytes.toString('utf8')))||loader.bytes.toString('utf8').trim()!=='Confucius4-R2T2-Q8_0.gguf + mmproj-Confucius4-R2T2-Q8_0.gguf loaded'||result.model!=='Confucius4-R2T2-Q8_0.gguf'||result.projector!=='mmproj-Confucius4-R2T2-Q8_0.gguf'||result.mode!=='offline'||result.status!=='complete'||result.truncated!==false||result.finish_reason!=='stop'||result.protocol_version!==1||result.quality_status!=='standard'||!Array.isArray(result.events)||result.events.length||typeof result.generation!=='string'||!result.generation||result.input_sample_rate!==s.info.sample_rate||result.input_samples!==p.end_sample-p.start_sample||typeof result.text!=='string'||typeof result.language!=='string')fail('云R2T2识别未完整、默认GGUF身份或实际样本响应不一致');
   const uncertainty:string[]=[];if(result.language&&result.language!=='Chinese'&&/\p{Script=Han}/u.test(result.text))uncertainty.push('reported_language_requires_review');if(!result.text.trim())uncertainty.push('no_observed_lyrics');if(/听不清|不确定|unclear|inaudible|uncertain|<unk>|\?/iu.test(result.text))uncertainty.push('unclear_lyrics_marker');
   return {...p,project_id:String(run.project_id),source,source_pcm_sha256:sha(selected),site:site.region as 'cn'|'international',site_origin:site.origin,upload_origin:site.upload_origin,external_task_id:String(provider.external_task_id),workflow_id:String(provider.workflow_id),workflow_revision:Number(provider.workflow_revision),runninghub_workflow_id:String(original.runninghub_workflow_id),provider_request_sha256:String(provider.request_hash),provider_prompt_sha256:promptHash,closure_sha256:snapshotHash({job,run,provider,revision}),transcript:transcript.ref,raw_transcript:raw.ref,loader_status:loader.ref,text:result.text,reported_language:result.language,uncertainty_reasons:uncertainty};
  });
  return {schema_version:1 as const,method:'runtime_cloud_r2t2_composite_v1' as const,project_id:s.frozen.project_id,song_id:songId,version_id:versionId,version_sha256:s.frozen.content_sha256,lyrics_sha256:snapshotHash(s.frozen.lyrics),job_id:input.job_id,production_plan_id:input.production_plan_id,...(includeSource&&['t8_native_task_adoption','t8_local_saved_plan_render','mulacover_cloud_task_adoption','t8_supplied_abc_cloud_render','t8_edited_abc_cloud_render','normal_yue2_cloud_v169_generate'].includes(s.source.kind)?{source:s.source}:{}),audio:s.audio,sample_rate:s.info.sample_rate,channels:s.info.channels,total_samples:s.info.total_samples,source_pcm_sha256:sha(pcm),coverage:'complete_original_input_span_union' as const,implementation:'split_implementation_adapted' as const,site_scope:new Set(parts.map(p=>p.site)).size===1?'same_site_composite' as const:'cross_site_composite' as const,native_single_task_whole_verified:false as const,word_timestamps_available:false as const,srt_passed:false as const,actual_cloud_weight_sha256:null,parts,text:parts.map(p=>p.text).join('\n'),uncertainty_reasons:[...new Set(parts.flatMap(p=>p.uncertainty_reasons))],input_sha256:snapshotHash(input)};
 }
 admit(songId:string,versionId:string,raw:AdmitCloudR2T2Observation){assertZeroPaidAllowed('listening_gateway','CloudR2T2ObservationService.admit');return runAudioProofSync(this.admitSteps(songId,versionId,raw,false));}
 admitAsync(songId:string,versionId:string,raw:AdmitCloudR2T2Observation){assertZeroPaidAllowed('listening_gateway','CloudR2T2ObservationService.admitAsync');return runAudioProofAsync(this.admitSteps(songId,versionId,raw,true));}
 private *admitSteps(songId:string,versionId:string,raw:AdmitCloudR2T2Observation,asyncMode:boolean):Generator<Promise<unknown>,CloudR2T2ObservationReceipt,unknown>{this.ready();const input=AdmitCloudR2T2Observation.parse(raw),db=this.runtime.getStore().db,old=db.prepare('SELECT observation_id,input_sha256 FROM cloud_r2t2_observations WHERE version_id=? AND idempotency_key=?').get(versionId,input.idempotency_key);if(old){if(old.input_sha256!==snapshotHash(input))fail('云R2T2幂等键绑定不同请求');return yield* audioProofStep(asyncMode,()=>this.get(songId,versionId,String(old.observation_id)),()=>this.getAsync(songId,versionId,String(old.observation_id)));}const data=yield* audioProofStep(asyncMode,()=>this.collect(songId,versionId,input),()=>this.collectAsync(songId,versionId,input)),id=`cloudr2_${randomUUID()}`,at=new Date().toISOString(),body={...data,observation_id:id,created_at:at};
  const staged=this.runtime.stageMaterial({project_id:data.project_id,type_id:'structured-data',mime_type:'application/json',retention_class:'project',bytes_base64:Buffer.from(JSON.stringify(body)).toString('base64'),metadata_json:{cloud_r2t2_observation_id:id,song_id:songId,version_id:versionId,audio_material_id:data.audio.material_id}});
  const result=this.runtime.getStore().transaction(()=>{const raced=db.prepare('SELECT observation_id,input_sha256 FROM cloud_r2t2_observations WHERE version_id=? AND idempotency_key=?').get(versionId,input.idempotency_key);if(raced){if(raced.input_sha256!==data.input_sha256)fail('云R2T2并发幂等冲突');return String(raced.observation_id);}const m=this.runtime.commitStagedMaterial(staged),r=CloudR2T2ObservationReceipt.parse({...body,observation_material:{material_id:m.material_id,sha256:m.sha256}}),bindings={audio:data.audio.material_id,...Object.fromEntries(data.parts.flatMap((p,i)=>Object.entries({source:p.source,transcript:p.transcript,raw:p.raw_transcript,loader:p.loader_status,prompt:p.provider_prompt_material}).map(([role,ref])=>[`${i}_${role}`,ref.material_id])))};this.runtime.getStore().insertLineage({lineage_id:`lin_${randomUUID()}`,material_id:m.material_id,produced_by:id,derived_from:JSON.stringify(Object.values(bindings)),input_bindings:JSON.stringify(bindings)});db.prepare('INSERT INTO cloud_r2t2_observations VALUES(?,?,?,?,?,?,?,?,?)').run(id,r.project_id,songId,versionId,r.audio.material_id,input.idempotency_key,r.input_sha256,JSON.stringify(r),at);return r;});
  return typeof result==='string'?yield* audioProofStep(asyncMode,()=>this.get(songId,versionId,result),()=>this.getAsync(songId,versionId,result)):result;
 }
 private readPersisted(songId:string,versionId:string,id:string,allowHistoricalRead=false):CloudR2T2ObservationReceipt{return runAudioProofSync(this.persistedSteps(songId,versionId,id,allowHistoricalRead,false));}
 private *persistedSteps(songId:string,versionId:string,id:string,allowHistoricalRead:boolean,asyncMode:boolean):Generator<Promise<unknown>,CloudR2T2ObservationReceipt,unknown>{this.ready();const row=this.runtime.getStore().db.prepare('SELECT * FROM cloud_r2t2_observations WHERE observation_id=? AND song_id=? AND version_id=?').get(id,songId,versionId);if(!row)fail('云R2T2观察不存在');const r=CloudR2T2ObservationReceipt.parse(parse(String(row.receipt_json))),input=AdmitCloudR2T2Observation.parse({idempotency_key:row.idempotency_key,job_id:r.job_id,production_plan_id:r.production_plan_id,parts:r.parts.map(({job_id,node_run_id,start_sample,end_sample,provider_prompt_material})=>({job_id,node_run_id,start_sample,end_sample,provider_prompt_material}))}),current=yield* audioProofStep(asyncMode,()=>this.collect(songId,versionId,input,allowHistoricalRead,Object.hasOwn(r,'source')),()=>this.collectAsync(songId,versionId,input,allowHistoricalRead,Object.hasOwn(r,'source'))),{observation_id,created_at,observation_material,...data}=r,material=this.read(observation_material,r.project_id),lineage=this.runtime.getStore().getLineage(observation_material.material_id),bindings={audio:r.audio.material_id,...Object.fromEntries(r.parts.flatMap((p,i)=>Object.entries({source:p.source,transcript:p.transcript,raw:p.raw_transcript,loader:p.loader_status,prompt:p.provider_prompt_material}).map(([role,ref])=>[`${i}_${role}`,ref.material_id])))};
  if(!equal(data,current)||r.observation_id!==id||r.song_id!==songId||r.version_id!==versionId||row.input_sha256!==r.input_sha256||row.project_id!==r.project_id||row.audio_material_id!==r.audio.material_id||row.created_at!==created_at||!equal(parse(material.bytes.toString('utf8')),{...data,observation_id,created_at})||material.m.metadata_json.cloud_r2t2_observation_id!==id||lineage?.produced_by!==id||!equal(parse(String(lineage?.input_bindings)),bindings)||!equal(parse(String(lineage?.derived_from)),Object.values(bindings)))fail('云R2T2观察持久回执、CAS或证据闭包已变化');return r;
 }
 getAsync(songId:string,versionId:string,id:string){return runAudioProofAsync(this.persistedSteps(songId,versionId,id,false,true));}
 getHistoricalAsync(songId:string,versionId:string,id:string){return runAudioProofAsync(this.persistedSteps(songId,versionId,id,true,true));}
 private async listAsyncMode(songId:string,versionId:string,historical:boolean){if(!this.runtime.getStore().db.prepare("SELECT 1 FROM sqlite_master WHERE name='cloud_r2t2_observations'").get())return [];const rows=this.runtime.getStore().db.prepare('SELECT observation_id FROM cloud_r2t2_observations WHERE song_id=? AND version_id=? ORDER BY observation_id').all(songId,versionId),receipts:CloudR2T2ObservationReceipt[]=[];for(const row of rows)receipts.push(await (historical?this.getHistoricalAsync(songId,versionId,String(row.observation_id)):this.getAsync(songId,versionId,String(row.observation_id))));return receipts;}
 listAsync(songId:string,versionId:string){return this.listAsyncMode(songId,versionId,false);}
 listHistoricalAsync(songId:string,versionId:string){return this.listAsyncMode(songId,versionId,true);}
 async verifyObservationAsync(songId:string,versionId:string,jobId:string,evidence:SongMaterialIdentity){const match=(await this.listAsync(songId,versionId)).find(r=>r.job_id===jobId&&equal(r.observation_material,evidence));if(!match)fail('云R2T2观察没有同版本持久回执');return match;}
 get(songId:string,versionId:string,id:string){return this.readPersisted(songId,versionId,id,false);}
 /** Historical read only: recompute original PCM/provider closure, never admit or submit. */
 getHistorical(songId:string,versionId:string,id:string){return this.readPersisted(songId,versionId,id,true);}
 listHistorical(songId:string,versionId:string){if(!this.runtime.getStore().db.prepare("SELECT 1 FROM sqlite_master WHERE name='cloud_r2t2_observations'").get())return [];return this.runtime.getStore().db.prepare("SELECT observation_id FROM cloud_r2t2_observations WHERE song_id=? AND version_id=? ORDER BY observation_id").all(songId,versionId).map(r=>this.getHistorical(songId,versionId,String(r.observation_id)));}
 list(songId:string,versionId:string){if(!this.runtime.getStore().db.prepare("SELECT 1 FROM sqlite_master WHERE name='cloud_r2t2_observations'").get())return [];return this.runtime.getStore().db.prepare('SELECT observation_id FROM cloud_r2t2_observations WHERE song_id=? AND version_id=? ORDER BY observation_id').all(songId,versionId).map(r=>this.get(songId,versionId,String(r.observation_id)));}
 verifyObservation(songId:string,versionId:string,jobId:string,evidence:SongMaterialIdentity){const match=this.list(songId,versionId).find(r=>r.job_id===jobId&&equal(r.observation_material,evidence));if(!match)fail('云R2T2观察没有同版本持久回执');return match;}
}
