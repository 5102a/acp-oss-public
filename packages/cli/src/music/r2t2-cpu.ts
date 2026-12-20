import { machineConfig } from '../machine-config.ts';
/** Explicit CPU fallback through the Runtime ASR ledger; never claims human acceptance. */
import {createHash} from 'node:crypto';
import {existsSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {resolve,join} from 'node:path';
import { R2T2TranscriptionRequest } from '@acp/contract';
import {HttpCreativePlatformApi} from '@acp/sdk/client';
const sha=(b:Buffer|string)=>createHash('sha256').update(b).digest('hex');
export async function transcribeMusicCPU(input:any,config:{baseUrl:string}={baseUrl:machineConfig().runtimeUrl}){
 if(!input||Object.keys(input).some(k=>!['source','output_dir','options','project_id','source_material_id','request_id'].includes(k))||!input.source||Object.keys(input.source).sort().join(',')!=='path,sha256'||typeof input.source.path!=='string'||typeof input.output_dir!=='string')throw Error('需要精确source路径/SHA、新目录、project_id/source_material_id/request_id与options');
 if(typeof input.project_id!=='string'||!input.project_id.trim()||typeof input.request_id!=='string'||!input.request_id.trim())throw Error('CPU转写已迁移至Runtime：需要原project_id/source_material_id/request_id；不会自动建项目或更换未知请求ID');
 const request=R2T2TranscriptionRequest.parse({source_material_id:input.source_material_id,source_sha256:input.source.sha256,request_id:input.request_id,options:input.options??{}});
 if(!request.source_sha256)throw Error('需要原源音频SHA');
 const source=resolve(input.source.path),bytes=readFileSync(source);if(sha(bytes)!==request.source_sha256)throw Error('转写源音频SHA变化');
 const output=resolve(input.output_dir);if(existsSync(output))throw Error('转写目录已存在，禁止覆盖或重复提交；保留原intent对账');
 const api=new HttpCreativePlatformApi({baseUrl:config.baseUrl}),material=await api.getMaterialV2(request.source_material_id);
 if(material.sha256!==request.source_sha256||material.size_bytes!==bytes.length||(material.project_id&&material.project_id!==input.project_id))throw Error('Runtime素材与原source SHA/大小/项目不符');
 const binding=await api.getR2T2CpuBinding(input.project_id),execution={mode:'cpu' as const,binding_sha256:sha(JSON.stringify(binding))};
 const options=request.options;
 mkdirSync(output,{recursive:true});
 const intent={schema:'song-r2t2-cpu-intent-v1',source:input.source,options,worker_gpu_layers:0,source_pins:binding.source_pins,model_files:binding.model_files,
  runtime_url:config.baseUrl,project_id:input.project_id,source_material_id:request.source_material_id,request_id:request.request_id,execution,
  cloud_binding:'not_configured_in_current_platform',scope:'full_source_ASR_not_listening_or_formal_lyrics_fidelity',started_at:new Date().toISOString(),external_tasks_created:0};
 writeFileSync(join(output,'intent.json'),JSON.stringify(intent,null,2)+'\n',{flag:'wx'});
 try{
  const response=await (options.generate_srt?api.generateSrtSubtitles(input.project_id,{...request,execution}):api.transcribeSpeech(input.project_id,{...request,execution})),result=response.result;
  if(response.project_id!==input.project_id||response.source_material_id!==request.source_material_id||response.execution?.mode!=='cpu'||response.execution.binding_sha256!==execution.binding_sha256||!response.execution_binding||sha(JSON.stringify(response.execution_binding))!==execution.binding_sha256)throw Error('Runtime回执执行身份与原intent不符');
  if(result.source_sha256!==request.source_sha256||sha(readFileSync(source))!==request.source_sha256)throw Error('实际ASR来源变化');
  const receipt={...intent,schema:'song-r2t2-cpu-observation-v1',completed_at:new Date().toISOString(),result,model_execution:'actual_T8_R2T2_Q8_CPU_worker',formal_runtime_asr_row_created:true,
   transcription_id:response.transcription_id,runtime_response:response,lyrics_fidelity_passed:false,human_review:'pending'};
  writeFileSync(join(output,'observation.json'),JSON.stringify(receipt,null,2)+'\n',{flag:'wx'});writeFileSync(join(output,'transcript.txt'),result.text,{flag:'wx'});
  return{path:join(output,'observation.json'),sha256:sha(readFileSync(join(output,'observation.json'))),duration_sec:result.duration_sec,segments:result.segments.length,text:result.text,uncertainty:result.warnings,formal_lyrics_gate:false,transcription_id:response.transcription_id};
 }catch(e){writeFileSync(join(output,'error.json'),JSON.stringify({error:String(e),retry:false,original_intent_retained:true,request_id:request.request_id},null,2)+'\n',{flag:'wx'});throw e;}
}
