import {saveReleaseRecord,loadReleaseRecord} from './release-record.ts';
import {readFileSync,existsSync,mkdirSync} from 'node:fs';
import {request as httpRequest} from 'node:http';
import {request as httpsRequest} from 'node:https';
import {Readable} from 'node:stream';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {PlatformError,ReleaseObservation,type ReleaseReviewPacket,type ReleaseTimeAnchor,type ReleaseCoverageManifest} from '@acp/contract';
import {snapshotHash} from '../execution/json-snapshot.ts';
import type {Store} from '../db.ts';
import {assertRuntimeAcceptingNewWork} from '../runtime-maintenance.ts';
import {beginMusicModelReview} from '../music/music-model-boundary.ts';
import {paidGateFor} from '../execution/paid-submission-gate.ts';
import {assertZeroPaidAllowed} from '../execution/zero-paid-guard.ts';
import {prepareObservationInput} from './release-observation-input.ts';
import type {LlmSettingsService} from '../system/llm-settings.ts';
const sha=(s:string|Buffer)=>createHash('sha256').update(s).digest('hex');
export type ReleaseModelRoute=ReturnType<LlmSettingsService['route']>;

export function nativeObservationFindings(value:unknown,measured:{has_audio:boolean;has_video:boolean;duration_seconds:number|null},dimensions:string[],anchors:ReleaseTimeAnchor[]=[]){
 const v=value as Record<string,unknown>|null,findings:string[]=[];
 if(!v||typeof v!=='object')return ['缺少结构化原生观察'];
 if(measured.has_audio&&v.received_audio!==true||measured.has_video&&v.received_video!==true||v.assessed_full_time_window!==true)findings.push('未确认实际接收并完整观察必要音画');
 if(!Array.isArray(v.observations)||!v.observations.length)return [...findings,'缺少具体观察'];
 for(const item of v.observations){
  if(!item||typeof item!=='object'||typeof item.fact!=='string'||!item.fact.trim()||!dimensions.includes(item.dimension)){findings.push('观察缺具体事实或不属于本任务维度');continue;}
  if(typeof item.start_seconds!=='number'||typeof item.end_seconds!=='number'||!Number.isFinite(item.start_seconds)||!Number.isFinite(item.end_seconds)||item.start_seconds<0||item.end_seconds<item.start_seconds||measured.duration_seconds===null||item.end_seconds>measured.duration_seconds)findings.push('观察时间码缺失或越过冻结成品时长');
  if(item.anchor_ids!==undefined&&(!Array.isArray(item.anchor_ids)||item.anchor_ids.some((id:unknown)=>{const a=anchors.find(a=>a.id===id);return !a||a.time_seconds<item.start_seconds||a.time_seconds>item.end_seconds;})))findings.push('引用的时间锚不存在或不在观察时段内');
 }
 return [...new Set(findings)];
}
// Native models may wait longer than fetch's five-minute header deadline.
export const releaseModelFetch:typeof fetch=(input,init={})=>new Promise((resolve,reject)=>{
 try{assertZeroPaidAllowed('listening_gateway','releaseModelFetch');}catch(error){reject(error);return;}
 const url=new URL(String(input)),request=(url.protocol==='https:'?httpsRequest:httpRequest)(url,{method:init.method,headers:Object.fromEntries(new Headers(init.headers)),signal:init.signal??undefined},response=>{
  const headers=new Headers();for(const [key,value]of Object.entries(response.headers))for(const item of Array.isArray(value)?value:value===undefined?[]:[value])headers.append(key,item);
  try{const empty=[204,304].includes(response.statusCode??0);if(empty)response.resume();resolve(new Response(empty?null:Readable.toWeb(response) as ReadableStream<Uint8Array>,{status:response.statusCode??502,headers}));}catch(error){response.destroy();reject(error);}
 });
 request.setTimeout(900000,()=>request.destroy(Object.assign(Error('native model timeout'),{code:'NATIVE_MODEL_TIMEOUT'})));request.on('error',reject);request.end(init.body);
});
async function responseText(response:Response){
 const reader=response.body?.getReader();if(!reader)return '';const chunks:Uint8Array[]=[];let bytes=0;
 for(;;){const {done,value}=await reader.read();if(done)break;bytes+=value.byteLength;if(bytes>2_000_000){await reader.cancel();throw Object.assign(Error('native model response too large'),{code:'NATIVE_RESPONSE_TOO_LARGE'});}chunks.push(value);}
 return Buffer.concat(chunks).toString('utf8');
}
export function audioCorroboration(reference:string,heard:string){
 const normalize=(s:string)=>s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu,'');
 const a=normalize(reference),b=normalize(heard);if(a.length>24000||b.length>24000)throw Error('TRANSCRIPT_COMPARISON_LIMIT');
 let best=0,end=0;const row=new Uint32Array(b.length+1);
 for(let i=1;i<=a.length;i++){let diagonal=0;for(let j=1;j<=b.length;j++){const prior=row[j]!;row[j]=a[i-1]===b[j-1]?diagonal+1:0;if(row[j]!>best){best=row[j]!;end=i;}diagonal=prior;}}
 // This is a transport/hearing control, never a lyrics-accuracy or artistic score.
 return {reference_characters:a.length,heard_characters:b.length,longest_shared_characters:best,shared_span:a.slice(end-best,end),audio_control_passed:a.length===0||best>=Math.min(8,a.length),scope:'independent blind transcript corroboration; not full lyrics fidelity'};
}
export function nativeCoverageFindings(value:ReleaseObservation,measured:{has_audio:boolean;has_video:boolean;duration_seconds:number|null}){
 const c=value.coverage_manifest,out:string[]=[];
 if(value.observer_version!=='native-av-blind-windows-v4'||!c||c.source_sha256!==value.source_sha256||c.duration_seconds!==measured.duration_seconds)return ['缺少当前原片的可靠窗口覆盖证明'];
 let time=0,sample=0,frame=0;
 for(let i=0;i<c.windows.length;i++){const w=c.windows[i]!;if(w.index!==i||w.state!=='succeeded'||!w.request_sha256||!w.response_sha256||Math.abs(w.start_seconds-time)>0.000001||w.end_seconds<=w.start_seconds)out.push('观察窗口缺失、失败或时间范围不连续');time=w.end_seconds;
  if(measured.has_audio){if(!w.audio_sha256||!w.audio_samples||w.audio_samples[0]!==sample||w.audio_samples[1]<=sample)out.push('音频样本覆盖不完整');sample=w.audio_samples?.[1]??sample;}
  if(measured.has_video){if(!w.video_sha256||!w.video_frames||w.video_frames[0]!==frame||w.video_frames[1]<=frame)out.push('视频帧覆盖不完整');frame=w.video_frames?.[1]??frame;}
 }
 if(time!==c.duration_seconds||measured.has_audio&&(!c.pcm_sha256||sample!==c.decoded_samples)||measured.has_video&&(!c.video_frames_sha256||frame!==c.frame_count))out.push('未覆盖全部原音频样本或视频帧');if(measured.has_audio&&measured.has_video){let until=0,samples=0;const controls=c.audio_controls??[];if(!controls.length)out.push('缺少不含画面字幕的纯音轨盲听控制');for(let i=0;i<controls.length;i++){const w=controls[i]!;if(w.index!==i||w.state!=='succeeded'||!w.request_sha256||!w.response_sha256||Math.abs(w.start_seconds-until)>0.000001||w.end_seconds<=w.start_seconds||!w.audio_sha256||!w.audio_samples||w.audio_samples[0]!==samples||w.audio_samples[1]<=samples||w.video_sha256||w.video_frames)out.push('纯音轨控制覆盖或来源不可靠');until=w.end_seconds;samples=w.audio_samples?.[1]??samples;}if(until!==c.duration_seconds||samples!==c.decoded_samples)out.push('纯音轨控制未覆盖全片');}
 return [...new Set(out)];
}
/** Direct configured HTTP; complete lossless windows, not excerpts standing in for a whole work. */
export async function observeReleaseMedia(args:{folder:string;packet:ReleaseReviewPacket;project_id:string;material_id:string;path:string;mime:string;route:ReleaseModelRoute;store:Store;fetchImpl?:typeof fetch;onReserved?:(row:ReleaseObservation)=>void;independent_transcript?:ReleaseObservation['independent_transcript'];retry_unknown_receipt_sha256?:string}):Promise<ReleaseObservation>{
 assertZeroPaidAllowed('listening_gateway','observeReleaseMedia');
 const asset=args.packet.assets.find(a=>a.material_id===args.material_id&&['primary','episode'].includes(a.role));
 if(!asset)throw new PlatformError('VALIDATION_FAILED','只能观察本任务冻结的完整成品','使用任务包中的primary/episode素材。',422);
 const dir=join(args.folder,'observations');mkdirSync(dir,{recursive:true});const receipt=join(dir,args.packet.assignment.assignment_id+'-'+asset.sha256+'.json');
 let prior:ReleaseObservation|undefined;if(existsSync(receipt)){const old=ReleaseObservation.parse(loadReleaseRecord(args.store,receipt));if(args.independent_transcript&&args.independent_transcript.sha256!==old.independent_transcript?.sha256)throw new PlatformError('GRAPH_CONFLICT','原观察已绑定其他转写来源','保留原回执，不修改或重发。',409);if(!args.retry_unknown_receipt_sha256||old.retry_of_receipt_sha256===args.retry_unknown_receipt_sha256)return old;const parts=[...(old.coverage_manifest?.audio_controls??[]),...(old.coverage_manifest?.windows??[])];if(old.receipt_sha256!==args.retry_unknown_receipt_sha256||old.state!=='unknown'||parts.filter(w=>w.state==='unknown').length!==1||parts.some(w=>!['succeeded','unknown'].includes(w.state))||parts.some(w=>w.state==='unknown'&&w.response_sha256))throw new PlatformError('GRAPH_CONFLICT','补测须精确绑定仅缺一窗的未知回执','先只读对账；仅在用户明确接受重复计费后指定该回执SHA。',409);prior=old;}else if(args.retry_unknown_receipt_sha256)throw Error('UNKNOWN_RECEIPT_NOT_FOUND');
 if(args.route.protocol!=='openai')throw new PlatformError('ADAPTER_UNAVAILABLE','当前Provider协议未接通原生观察','使用已登记的原生媒体Provider。',503);
 const bytes=readFileSync(args.path);if(sha(bytes)!==asset.sha256)throw Error('SOURCE_INTEGRITY');
 const measured=args.packet.technical.assets.find(a=>a.sha256===asset.sha256)!;
 const row:ReleaseObservation=prior?{...structuredClone(prior),retry_of_receipt_sha256:prior.receipt_sha256,state:'running',failure:null,observation:null,response_sha256:null}:{candidate_id:args.packet.candidate_id,assignment_id:args.packet.assignment.assignment_id,material_id:asset.material_id,receipt_sha256:'0'.repeat(64),observer_version:'native-av-blind-windows-v4',state:'running',provider:args.route.provider??'configured',model:args.route.model,reported_model:null,protocol:args.route.protocol??'openai',source_sha256:asset.sha256,wire_sha256:asset.sha256,transform:'lossless_full_coverage_windows_verified_pcm_and_frames',request_sha256:'0'.repeat(64),response_sha256:null,full_source_payload:false,all_frames_certified:false,observation:null,raw_response:'',failure:null,created_at:new Date().toISOString(),...(args.independent_transcript?{independent_transcript:args.independent_transcript}:{})};
 const save=()=>{const {receipt_sha256,...bound}=row;row.receipt_sha256=snapshotHash(bound);saveReleaseRecord(args.store,receipt,row);};
 const gate=paidGateFor(args.store);if(!gate)throw new PlatformError('ADAPTER_UNAVAILABLE','原生观察缺少付费闸门','使用安装闸门的Runtime。',503);
 assertRuntimeAcceptingNewWork(args.store,'独立准出音画观察');const finish=beginMusicModelReview(args.store,'release-observe:'+row.assignment_id+':'+asset.sha256,args.project_id);
 const attempt=prior?':retry:'+prior.receipt_sha256:'';const firstPaidIndex=prior?[...(prior.coverage_manifest!.audio_controls??[]),...prior.coverage_manifest!.windows].findIndex(w=>w.state==='unknown'):0;
 const admit=(index:number)=>gate.admitLegacy({project_id:args.project_id,submission_id:'release-observe:'+row.candidate_id+':'+row.assignment_id+':'+asset.sha256+':window:'+index+attempt,idempotency_key:'release-observe:'+row.assignment_id+':'+asset.sha256+':window:'+index+attempt,pipeline:'release-evaluation-native-observe'});
 try{
  admit(firstPaidIndex);if(prior)saveReleaseRecord(args.store,join(dir,'retry-history',prior.receipt_sha256+'.json'),prior);save();args.onReserved?.(structuredClone(row));
  try{
   const input=await prepareObservationInput(args.store,args.folder,args.path,asset.sha256,measured.duration_seconds!);
   const receiptWindow=(w:typeof input.windows[number]):ReleaseCoverageManifest['windows'][number]=>({index:w.index,start_seconds:w.start_seconds,end_seconds:w.end_seconds,audio_sha256:w.audio_sha256,audio_samples:w.audio_samples,video_sha256:w.video_sha256,video_frames:w.video_frames,state:'pending',reported_model:null,request_sha256:null,response_sha256:null,failure:null,raw_response:''});
   const manifest:ReleaseCoverageManifest={source_sha256:asset.sha256,duration_seconds:input.duration_seconds,sample_rate:input.sample_rate,channels:input.channels,decoded_samples:input.decoded_samples,pcm_sha256:input.pcm_sha256,frame_count:input.frame_count,video_frames_sha256:input.video_frames_sha256,windows:input.windows.map(receiptWindow),audio_controls:input.audio_controls.map(receiptWindow)};if(prior){const old=prior.coverage_manifest!;if(snapshotHash(old.windows.map(w=>({a:w.audio_sha256,v:w.video_sha256,t:[w.start_seconds,w.end_seconds]})))!==snapshotHash(manifest.windows.map(w=>({a:w.audio_sha256,v:w.video_sha256,t:[w.start_seconds,w.end_seconds]}))))throw Error('RETRY_SOURCE_CHANGED');manifest.windows=structuredClone(old.windows);manifest.audio_controls=structuredClone(old.audio_controls??[]);}row.coverage_manifest=manifest;
   row.time_anchors=input.windows.flatMap(w=>w.anchors.map(({path,...a})=>a));row.wire_sha256=snapshotHash(manifest.windows.map(w=>({index:w.index,start_seconds:w.start_seconds,end_seconds:w.end_seconds,audio_sha256:w.audio_sha256,video_sha256:w.video_sha256,audio_samples:w.audio_samples,video_frames:w.video_frames})));save();
   const facts:any[]=[],transcript:any[]=[],limitations:string[]=[];
   const dimensions=args.packet.assignment.axis==='entry'?args.packet.dimensions.filter(d=>['promise_match','opening'].includes(d.id)):args.packet.dimensions;
   const work=[...input.audio_controls.map(window=>({window,control:true})),...input.windows.map(window=>({window,control:false}))];
   for(let serial=0;serial<work.length;serial++){
    const {window,control}=work[serial]!;const part=(control?manifest.audio_controls!:manifest.windows)[window.index]!,reused=part.state==='succeeded';
    const prompt=JSON.stringify({role:'blind media observer; facts only, no scores',phase:!window.video_path?'audio_only_blind_control':'full_media_window',actual_input:{audio:!!window.audio_path,video:!!window.video_path,images:window.anchors.length},window_index:window.index,window_count:control?input.audio_controls.length:input.windows.length,window_duration_seconds:window.end_seconds-window.start_seconds,dimensions:control?[{id:dimensions[0]!.id,label:'仅记录纯音轨实际听词、音色、乐器、节奏、动态与声音缺陷；不涉及画面或包装'}]:dimensions,anchors:window.anchors.map(({path,...a})=>a),instruction:(!window.video_path?'本次只有WAV音频，没有视频、图片、歌词字幕或包装。received_audio必须按实际接收填写，received_video必须为false；observations只允许audio。只写实际听到的声音，不得推断或描述任何画面、背景、人物外观、字幕或封面。入口任务也只核验音频本身能够支持的承诺。':'附带视频只承载原画面，WAV是相同起点原音频的无损解码，附图仅为定位缩图；细节检查依据完整原分辨率视频。')+'只观察附带窗口内的真实音画，不知道作品名、正式歌词、生产历史或其他评审。窗口是全作品连续拆分，内部窗口起止不能当作作品开头/结尾或原片截断。纯音轨控制没有画面，禁止臆造画面。assessed_full_time_window只表示是否完整观察本次window_duration_seconds秒窗口的全部输入，不表示整首歌或整部影片。窗口不含全作品开头/结尾，不构成将该字段置false的理由；若本窗口确实未完整观察则如实false并说明遗漏。返回JSON：received_audio/received_video/assessed_full_time_window布尔，observations数组（dimension为适用id、modality为audio或video、fact为具体实际听看事实、anchor_ids为能支持该画面事实的帧id数组），heard_transcript数组（逐句实际听到的原词字符串，无人声则空数组），limitations数组。不要打分，不要生成时间码或按意象编歌词，程序将绑定实际窗口边界。每个维度给少量具体事实即可，不机械补齐所有条件。画面方向按屏幕左右描述；无法判断就不写方向。音质、人声、旋律、节奏、编曲仅依实际音轨判断，禁止读画面字幕补听词。保留真实瑕疵及不确定性，不要求通过。'});
    const content:any[]=[{type:'text',text:prompt}];
    if(window.video_path)content.push({type:'video_url',video_url:{url:'data:video/mp4;base64,'+readFileSync(window.video_path).toString('base64')}});
    if(window.audio_path)content.push({type:'input_audio',input_audio:{data:readFileSync(window.audio_path).toString('base64'),format:'wav'}});
    for(const a of window.anchors)content.push({type:'text',text:'原片真实帧 '+a.id+'，原时间 '+a.time_seconds+' 秒'},{type:'image_url',image_url:{url:'data:image/png;base64,'+readFileSync(a.path).toString('base64')}});
    const body=JSON.stringify({model:args.route.model,messages:[{role:'user',content}],response_format:{type:'json_object'},max_tokens:6000,temperature:0,stream:false});
    if(Buffer.byteLength(body)>18*1024*1024)throw Error('NATIVE_WINDOW_INPUT_LIMIT');
    if(!reused){if(serial!==firstPaidIndex)try{admit(serial);}catch(error){part.state='failed';part.failure=String((error as any).code??'PAID_GATE');throw error;}part.failure=null;part.request_sha256=sha(body);part.state='running';row.request_sha256=snapshotHash([...(manifest.audio_controls??[]),...manifest.windows].map(w=>w.request_sha256));save();}
    try{
     let text=part.raw_response;if(!reused){const response=await (args.fetchImpl??releaseModelFetch)(args.route.baseUrl.replace(/\/+$/,'')+'/chat/completions',{method:'POST',headers:{'content-type':'application/json',...(args.route.apiKey?{authorization:'Bearer '+args.route.apiKey}:{})},body,signal:AbortSignal.timeout(prior?900000:300000)});
     const raw=await responseText(response);part.response_sha256=sha(raw);if(!response.ok){part.state='failed';part.failure='原生观察HTTP '+response.status;throw Error('NATIVE_WINDOW_HTTP');}
     const envelope=JSON.parse(raw);text=envelope?.choices?.[0]?.message?.content;part.reported_model=typeof envelope.model==='string'?envelope.model:null;row.reported_model=part.reported_model;
     if(typeof text!=='string'||text.length>200000)throw Error('NATIVE_WINDOW_RESPONSE');part.raw_response=text;}
     const value=JSON.parse(text.trim().replace(/^```(?:json)?\s*/,'').replace(/\s*```$/,''));
     if(window.audio_path&&value.received_audio!==true||window.video_path&&value.received_video!==true||!window.video_path&&value.received_video!==false||value.assessed_full_time_window!==true||!Array.isArray(value.observations)||!value.observations.length)throw Error('NATIVE_WINDOW_MODALITY');
     const before=facts.length;
     for(const item of value.observations){
      if(!item||!dimensions.some(d=>d.id===item.dimension)||typeof item.fact!=='string'||!item.fact.trim()||(!window.video_path&&item.modality!=='audio'||window.video_path&&!['audio','video'].includes(item.modality))||item.anchor_ids!==undefined&&(!Array.isArray(item.anchor_ids)||item.anchor_ids.some((id:unknown)=>!window.anchors.some(a=>a.id===id)))){limitations.push('窗口'+window.index+'排除无法绑定当前模态/维度/原帧的观察；原响应保留');continue;}
      facts.push({...item,phase:control?'audio_only_blind_control':'full_media_window',window_index:window.index,start_seconds:window.start_seconds,end_seconds:window.end_seconds,timing_precision:'verified_source_window'});
     }if(facts.length===before)throw Error('NATIVE_WINDOW_FACT');
     for(const item of (!measured.has_video||control)?value.heard_transcript??[]:[]){const text=typeof item==='string'?item:item?.text;if(typeof text!=='string')throw Error('NATIVE_TRANSCRIPT_FORMAT');transcript.push({text,window_index:window.index,start_seconds:window.start_seconds,end_seconds:window.end_seconds,timing_precision:'window_not_word_alignment'});}
     limitations.push(...(Array.isArray(value.limitations)?value.limitations.map(String):[]));if(control&&window.index===input.audio_controls.length-1&&args.independent_transcript&&!audioCorroboration(args.independent_transcript.result.text,transcript.map(t=>t.text).join('')).audio_control_passed)throw Error('AUDIO_CAPABILITY_CONTROL_FAILED');part.state='succeeded';save();
    }catch(error){if(part.state!=='failed')part.state=part.response_sha256?'failed':'unknown';part.failure??=String((error as any).code??(error as any).name??'UNKNOWN');save();throw error;}
   }
   const corroboration=args.independent_transcript?audioCorroboration(args.independent_transcript.result.text,transcript.map(t=>t.text).join('')):null;
   row.raw_response=JSON.stringify([...(prior?[{phase:'previous_unknown_receipt',receipt_sha256:prior.receipt_sha256,failure:prior.failure,raw_response:prior.raw_response}]:[]),...(manifest.audio_controls??[]).map(w=>({phase:'audio_only_blind_control',...w})),...manifest.windows.map(w=>({phase:'full_media_window',...w}))]);
   row.response_sha256=snapshotHash([...(manifest.audio_controls??[]),...manifest.windows].map(w=>w.response_sha256));row.observation={received_audio:measured.has_audio,received_video:measured.has_video,assessed_full_time_window:true,observations:facts,heard_transcript:transcript,source_loudness:input.loudness,audio_corroboration:corroboration,limitations};
   const findings=[...(corroboration&&!corroboration.audio_control_passed?['盲听词与独立Q8识别缺乏最小短句印证，不能认定音轨实际被正确识别']:[]),...nativeCoverageFindings(row,measured),...nativeObservationFindings(row.observation,measured,args.packet.dimensions.map(d=>d.id),row.time_anchors)];row.state=findings.length?'failed':'succeeded';row.failure=findings.length?findings.join('；'):null;
  }catch(error){const e=error as {code?:unknown;name?:unknown;message?:string};row.state=[...(row.coverage_manifest?.audio_controls??[]),...(row.coverage_manifest?.windows??[])].some(w=>w.state==='failed')?'failed':'unknown';row.failure='窗口观察未完成（'+String(e.code??(/^[A-Z0-9_]{1,80}$/.test(e.message??'')?e.message:e.name)??'UNKNOWN').replace(/[^a-zA-Z0-9_]/g,'').slice(0,80)+'）；保留原键和窗口回执，不自动重发。';row.raw_response=JSON.stringify({audio_controls:row.coverage_manifest?.audio_controls??[],windows:row.coverage_manifest?.windows??[]});}
  save();return row;
 }finally{finish();}
}
