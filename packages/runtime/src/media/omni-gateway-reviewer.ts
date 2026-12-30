import {createHash} from 'node:crypto';
import {statSync} from 'node:fs';
import {PlatformError} from '@acp/contract';
import {assertZeroPaidAllowed} from '../execution/zero-paid-guard.ts';
import {OMP_VISION_MODEL,OMP_VISION_SELECTOR,defaultOmpOmniOptions,ompOmniTransport,ompVisionImageTransport,readOmpReviewProvider,readOmpVisionProvider} from './omp-omni-transport.ts';

/** OMNI_ALIGN_MODEL is kept only so that receipts and gateway logs of acp-native-av-review-v3 runs (which used a primary reviewer text aligner through this gateway) stay reconcilable; nothing calls it any more. */
export const OMNI_REVIEW_MODEL='reviewer-secondary',OMNI_ALIGN_MODEL='reviewer-primary',OMNI_INLINE_BASE64_LIMIT=10_000_000;
const sha=(value:Buffer|string)=>createHash('sha256').update(value).digest('hex');
const validSha=(value:unknown):value is string=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
function fail(message:string):never{throw new PlatformError('GRAPH_INVALID',message,'保留原任务与原始回执，核对完整音画来源和网关响应；不要重复提交未知任务。',422);}
function unavailable(message:string):PlatformError{return new PlatformError('ADAPTER_UNAVAILABLE',message,'核对 OMP 的评审 provider 与 OMP CLI，不要记录密钥或重复提交未知任务。',503);}
/** Source facts measured by the Runtime for the exact candidate bytes; see native-av-facts.ts. */
export type OmniMeasuredVideoFacts={material_id:string;source_sha256:string;width:number;height:number;frames:number;duration_sec:number;source_fps:number;has_audio:true;audio_sample_rate:number;audio_channels:number};
export type OmniGatewayTransport={
 /** `correlation` is the request_sha256 the Runtime already recorded in its receipt (legacy local gateways sent it as X-ACP-Request-Sha256). */
 chat(body:Record<string,unknown>,timeoutMs:number,correlation?:string):Promise<{status:number;requestId:string|null;raw:Buffer;response_sha256?:string}>;
 upload(bytes:Buffer,mime:string,model:string):Promise<string>;
};
export const OMNI_RECEIPT_TEXT_LIMIT=65536,OMNI_DATA_URL_MIN_BASE64=256;
/** Evidence copy only: inline media payloads become a hash marker and the text is bounded; parsing and response_sha256 keep using the full original. */
export function omniReceiptText(raw:string):string{
 // Providers that re-encode the request echo it JSON-escaped, so `\/` stands for `/` in the mime and inside the base64 run; length and hash are measured on the unescaped payload.
 const text=raw.replace(/data:([^;,\s"'\\]+(?:\\\/[^;,\s"'\\]*)*);base64,([A-Za-z0-9+/]*(?:\\\/[A-Za-z0-9+/]*)*={0,2})/g,(whole,mime:string,escaped:string)=>{const payload=escaped.replace(/\\\//g,'/');return payload.length<OMNI_DATA_URL_MIN_BASE64?whole:`data:${mime};base64,<omitted sha256=${sha(Buffer.from(payload,'base64'))} chars=${payload.length}>`;});
 if(text.length<=OMNI_RECEIPT_TEXT_LIMIT)return text;
 const marker=`…[truncated, original ${raw.length} chars]`;
 return text.slice(0,OMNI_RECEIPT_TEXT_LIMIT-marker.length)+marker;
}
/** beforeRequest of an AUDIO review also carries the exact hashed body text and the temp-OSS url (null when inline), so the request hash stays recomputable
 * after the fact: the oss:// url is part of the hashed body and exists nowhere else. Video reviews pass only request_sha256 (unchanged). */
export type OmniGatewayRequestInfo={request_sha256:string;hashed_body?:string;oss_url?:string|null};
export type OmniGatewayHooks={beforeUpload:()=>void;beforeRequest:(info:OmniGatewayRequestInfo)=>void;onResponse:(info:{status:number;request_id:string|null;request_sha256:string;response_sha256:string;raw_response:string})=>void;
 /** Called after onResponse when a 2xx reply is a degenerate shell (content ''/'[]'/'{}'). Returning true makes request() send the identical body once more, firing beforeRequest/onResponse again; the hook owns the receipt bookkeeping. At most one retry whatever it returns. */
 retryDegenerate?:()=>boolean};
const DEGENERATE_CONTENT=new Set(['','[]','{}']);
/** One fence rule for both the redaction pass and the parser: a model reply may wrap its JSON in a ```json fence. */
const stripJsonFence=(content:string)=>content.trim().replace(/^```(?:json)?\s*\n?([\s\S]*?)\n?```$/i,'$1').trim();

export function assertGatewayOmniVideoProof(p:any):void{
 if(p?.schema!=='acp-gateway-omni-video-observation-v1'||p.source!=='local_gateway'||typeof p.material_id!=='string'||!p.material_id.trim()||p.mime!=='video/mp4'||p.model!==OMNI_REVIEW_MODEL||!['inline_base64','object_temp_upload'].includes(p.transport)||!['source_sha256','wire_video_data_sha256','request_sha256','response_sha256'].every(k=>validSha(p[k]))||p.source_sha256!==p.wire_video_data_sha256||!['width','height','frames','audio_sample_rate','audio_channels'].every(k=>Number.isSafeInteger(p[k])&&p[k]>0)||!Number.isFinite(p.duration_sec)||p.duration_sec<=0||!Number.isFinite(p.source_fps)||p.source_fps<=0||p.has_audio!==true||p.full_source_payload!==true||p.temporal_precision!=='unknown_temporal_precision'||p.all_frames_observed!==false||!Array.isArray(p.reference_sha256s)||!p.reference_sha256s.every(validSha))fail('OMNI_GATEWAY_VIDEO_PROOF_INVALID');
}

export const OMNI_AUDIO_FORMATS={'audio/flac':'flac','audio/wav':'wav','audio/mpeg':'mp3'} as const;
export type GatewayOmniAudioMime=keyof typeof OMNI_AUDIO_FORMATS;
export const OMNI_AUDIO_TIMEOUT_MS=900000,OMNI_AUDIO_ACCEPTED_RETURNED_MODELS:readonly string[]=[OMNI_REVIEW_MODEL];
export type GatewayOmniAudioProof={schema:'acp-gateway-omni-audio-observation-v1';source:'local_gateway';material_id:string;mime:GatewayOmniAudioMime;source_sha256:string;wire_audio_data_sha256:string;transport:'inline_base64'|'object_temp_upload';model:typeof OMNI_REVIEW_MODEL;returned_model:string;request_sha256:string;response_sha256:string;full_source_payload:true};
export function assertGatewayOmniAudioProof(p:any):void{
 if(p?.schema!=='acp-gateway-omni-audio-observation-v1'||p.source!=='local_gateway'||typeof p.material_id!=='string'||!p.material_id.trim()||typeof p.mime!=='string'||!Object.hasOwn(OMNI_AUDIO_FORMATS,p.mime)||p.model!==OMNI_REVIEW_MODEL||typeof p.returned_model!=='string'||!OMNI_AUDIO_ACCEPTED_RETURNED_MODELS.includes(p.returned_model)||!['inline_base64','object_temp_upload'].includes(p.transport)||!['source_sha256','wire_audio_data_sha256','request_sha256','response_sha256'].every(k=>validSha(p[k]))||p.source_sha256!==p.wire_audio_data_sha256||p.full_source_payload!==true)fail('OMNI_GATEWAY_AUDIO_PROOF_INVALID');
}

/** Whole-media review (SOP dual protocol): one request carries the review prompt plus every image / audio / video of the frozen manifest as exact source bytes. */
export type OmniMediaKind='image'|'audio'|'video';
export const OMNI_IMAGE_MIMES:readonly string[]=['image/png','image/jpeg','image/webp'],OMNI_MEDIA_ITEM_LIMIT=32;
export type OmniMediaItem={kind:OmniMediaKind;materialId:string;mime:string;bytes:Buffer;/** Required for video: the Runtime's own measurement of these exact bytes. */measured?:OmniMeasuredVideoFacts};
export type GatewayOmniImageProof={schema:'acp-gateway-omni-image-observation-v1';source:'local_gateway';material_id:string;mime:string;source_sha256:string;wire_image_data_sha256:string;transport:'inline_base64'|'object_temp_upload';model:typeof OMNI_REVIEW_MODEL;request_sha256:string;response_sha256:string;full_source_payload:true};
export function assertGatewayOmniImageProof(p:any):void{
 if(p?.schema!=='acp-gateway-omni-image-observation-v1'||p.source!=='local_gateway'||typeof p.material_id!=='string'||!p.material_id.trim()||!OMNI_IMAGE_MIMES.includes(p.mime)||p.model!==OMNI_REVIEW_MODEL||!['inline_base64','object_temp_upload'].includes(p.transport)||!['source_sha256','wire_image_data_sha256','request_sha256','response_sha256'].every(k=>validSha(p[k]))||p.source_sha256!==p.wire_image_data_sha256||p.full_source_payload!==true)fail('OMNI_GATEWAY_IMAGE_PROOF_INVALID');
}
export type GatewayOmniMediaProof=any;
/** The identification line placed right before each media part, so the prompt's "marker line" rule is true on the secondary reviewer side as well. The observed SHA equals the source SHA: the exact source bytes are the payload. */
export const omniMediaMarker=(item:{kind:OmniMediaKind;materialId:string;mime:string;sha256:string},kindIndex:number)=>`${item.kind==='image'?'ACP_IMAGE':item.kind==='audio'?'ACP_AUDIO':'ACP_VIDEO'} ${JSON.stringify({[`${item.kind}_index`]:kindIndex,material_id:item.materialId,source_sha256:item.sha256,observed_sha256:item.sha256,observed_mime:item.mime})}`;
const mediaPart=(item:{kind:OmniMediaKind;mime:string},value:string)=>item.kind==='image'?{type:'image_url',image_url:{url:value}}:item.kind==='video'?{type:'video_url',video_url:{url:value}}:{type:'input_audio',input_audio:{data:value,format:OMNI_AUDIO_FORMATS[item.mime as GatewayOmniAudioMime]}};
const mediaBody=(text:string,items:Array<{kind:OmniMediaKind;materialId:string;mime:string;sha256:string}>,valueOf:(item:{kind:OmniMediaKind;materialId:string;mime:string;sha256:string})=>string)=>({model:OMNI_REVIEW_MODEL,messages:[{role:'user',content:[{type:'text',text},...items.flatMap(item=>[{type:'text',text:omniMediaMarker(item,items.filter(o=>o.kind===item.kind).indexOf(item))},mediaPart(item,valueOf(item))])]}],response_format:{type:'json_object'},reasoning_effort:'high',stream:false});
/** request_sha256 of a whole-media request: the body with every media payload replaced by a `<kind:sha256>` placeholder, so it is a pure function of the prompt text and the media set and can be recomputed when a receipt is verified. */
export const omniMediaRequestSha=(text:string,items:Array<{kind:OmniMediaKind;materialId:string;mime:string;sha256:string}>)=>sha(JSON.stringify(mediaBody(text,items,item=>`<${item.kind}:${item.sha256}>`)));

export class OmniGatewayReviewer{
 constructor(private readonly transport:OmniGatewayTransport){}
 /** `expectedModels`: when given, the reply's top-level `model` must be one of them (checked before any degenerate retry); a mismatch is never retried. */
 private async request(body:Record<string,unknown>,timeoutMs:number,request_sha256:string,hooks:OmniGatewayHooks,expectedModels?:readonly string[],wire?:{hashed_body:string;oss_url:string|null}){
  for(let attempt=1;;attempt++){
   hooks.beforeRequest(wire?{request_sha256,...wire}:{request_sha256});
   let response:Awaited<ReturnType<OmniGatewayTransport['chat']>>;
   try{response=await this.transport.chat(body,timeoutMs,request_sha256);}catch{throw unavailable('OMNI_GATEWAY_REQUEST_FAILED');}
   const response_sha256=response.response_sha256??sha(response.raw),raw_response=response.raw.toString('utf8');
   const receipt_text=omniReceiptText(raw_response);
   hooks.onResponse({status:response.status,request_id:response.requestId,request_sha256,response_sha256,raw_response:receipt_text});
   if(!Number.isInteger(response.status)||response.status<200||response.status>=300)fail('OMNI_GATEWAY_HTTP_FAILED');
   if(!validSha(response_sha256))fail('OMNI_GATEWAY_RESPONSE_HASH_INVALID');
   let text:string,returned_model:unknown;
   try{
    const envelope=JSON.parse(raw_response),content=envelope?.choices?.[0]?.message?.content;
    returned_model=envelope?.model;
    if(typeof content!=='string')fail('OMNI_GATEWAY_CONTENT_MISSING');
    text=stripJsonFence(content);
   }catch{fail('OMNI_GATEWAY_JSON_INVALID');}
   if(expectedModels&&!(typeof returned_model==='string'&&expectedModels.includes(returned_model)))fail('OMNI_GATEWAY_MODEL_MISMATCH');
   // Only the first attempt may be retried; a second degenerate reply falls through to the normal invalid-response paths.
   if(attempt===1&&DEGENERATE_CONTENT.has(text)&&hooks.retryDegenerate?.())continue;
   let value:unknown;
   try{value=JSON.parse(text);}catch{fail('OMNI_GATEWAY_JSON_INVALID');}
   // raw_bytes: the full reply the transport handed over (a JSON reply with long reasoning can exceed the bounded receipt copy).
   return{value,request_sha256,response_sha256,returned_model,raw_response:receipt_text,raw_bytes:response.raw};
  }
 }
 /** `measured` are the Runtime's own facts about these exact bytes (ffprobe + full decode, taken before any model call); they bind the gateway proof and never depend on the other reviewer. */
 async review(input:{text:string;video:Buffer;materialId:string;measured:OmniMeasuredVideoFacts;references:Array<{sha256:string;mime:string;bytes:Buffer}>},hooks:OmniGatewayHooks):Promise<{value:unknown;proof:any}>{
  assertZeroPaidAllowed('listening_gateway','OmniGatewayReviewer.review');
  const source_sha256=sha(input.video),measured=input.measured;
  if(!measured||typeof measured!=='object'||!validSha(measured.source_sha256)||!['width','height','frames','audio_sample_rate','audio_channels'].every(k=>Number.isSafeInteger((measured as any)[k])&&(measured as any)[k]>0)||!Number.isFinite(measured.duration_sec)||measured.duration_sec<=0||!Number.isFinite(measured.source_fps)||measured.source_fps<=0||measured.has_audio!==true)fail('OMNI_GATEWAY_MEASURED_FACTS_INVALID');
  if(!input.video.length||typeof input.materialId!=='string'||!input.materialId.trim()||measured.material_id!==input.materialId||measured.source_sha256!==source_sha256)fail('OMNI_GATEWAY_MEASURED_FACTS_MISMATCH');
  for(const ref of input.references)if(!validSha(ref.sha256)||!Buffer.isBuffer(ref.bytes)||!ref.bytes.length||sha(ref.bytes)!==ref.sha256||!/^image\/[a-z0-9][a-z0-9.+-]*$/i.test(ref.mime))fail('OMNI_GATEWAY_REFERENCE_INVALID');
  const prefix='data:video/mp4;base64,',inline=prefix.length+4*Math.ceil(input.video.length/3)<OMNI_INLINE_BASE64_LIMIT;
  let url:string;
  if(inline)url=prefix+input.video.toString('base64');
  else{hooks.beforeUpload();try{url=await this.transport.upload(input.video,'video/mp4',OMNI_REVIEW_MODEL);}catch{throw unavailable('OMNI_GATEWAY_UPLOAD_FAILED');}if(!/^oss:\/\/[^\s/?#]+\/[^\s?#]+$/.test(url))fail('OMNI_GATEWAY_UPLOAD_URL_INVALID');}
  const content=[{type:'text',text:input.text},...input.references.map(ref=>({type:'image_url',image_url:{url:`data:${ref.mime};base64,${ref.bytes.toString('base64')}`}})),{type:'video_url',video_url:{url}}];
  const body={model:OMNI_REVIEW_MODEL,messages:[{role:'user',content}],response_format:{type:'json_object'},reasoning_effort:'high',stream:false};
  const hashBody=inline?{...body,messages:[{role:'user',content:[...content.slice(0,-1),{type:'video_url',video_url:{url:'<video:sha256>'}}]}]}:body;
  const response=await this.request(body,900000,sha(JSON.stringify(hashBody)),hooks);
  const proof={schema:'acp-gateway-omni-video-observation-v1',source:'local_gateway',material_id:input.materialId,mime:'video/mp4',source_sha256,wire_video_data_sha256:source_sha256,transport:inline?'inline_base64':'object_temp_upload',model:OMNI_REVIEW_MODEL,request_sha256:response.request_sha256,response_sha256:response.response_sha256,width:measured.width,height:measured.height,frames:measured.frames,duration_sec:measured.duration_sec,source_fps:measured.source_fps,has_audio:measured.has_audio,audio_sample_rate:measured.audio_sample_rate,audio_channels:measured.audio_channels,full_source_payload:true,temporal_precision:'unknown_temporal_precision',all_frames_observed:false,reference_sha256s:input.references.map(ref=>ref.sha256)};
  assertGatewayOmniVideoProof(proof);
  return{value:response.value,proof};
 }
 /** Whole-audio review through the same gateway: inline base64 below the limit, otherwise the configured temporary object upload. Blind by construction: only `text` and the audio are sent. */
 async reviewAudio(input:{text:string;audio:Buffer;mime:GatewayOmniAudioMime;materialId:string},hooks:OmniGatewayHooks,opts?:{timeoutMs?:number}):Promise<{value:unknown;proof:GatewayOmniAudioProof;raw_response:string;raw_bytes:Buffer}>{
  assertZeroPaidAllowed('listening_gateway','OmniGatewayReviewer.reviewAudio');
  const format=typeof input?.mime==='string'&&Object.hasOwn(OMNI_AUDIO_FORMATS,input.mime)?OMNI_AUDIO_FORMATS[input.mime]:undefined;
  if(typeof input?.text!=='string'||!Buffer.isBuffer(input.audio)||!input.audio.length||!format||typeof input.materialId!=='string'||!input.materialId.trim())fail('OMNI_GATEWAY_AUDIO_INPUT_INVALID');
  const timeoutMs=opts?.timeoutMs??OMNI_AUDIO_TIMEOUT_MS;
  if(typeof timeoutMs!=='number'||!Number.isFinite(timeoutMs)||timeoutMs<=0)fail('OMNI_GATEWAY_AUDIO_INPUT_INVALID');
  const source_sha256=sha(input.audio),prefix='data:;base64,',inline=prefix.length+4*Math.ceil(input.audio.length/3)<OMNI_INLINE_BASE64_LIMIT;
  let data:string;
  if(inline)data=prefix+input.audio.toString('base64');
  else{hooks.beforeUpload();try{data=await this.transport.upload(input.audio,input.mime,OMNI_REVIEW_MODEL);}catch{throw unavailable('OMNI_GATEWAY_UPLOAD_FAILED');}if(!/^oss:\/\/[^\s/?#]+\/[^\s?#]+$/.test(data))fail('OMNI_GATEWAY_UPLOAD_URL_INVALID');}
  const message=(audioData:string)=>({role:'user',content:[{type:'text',text:input.text},{type:'input_audio',input_audio:{data:audioData,format}}]});
  const body={model:OMNI_REVIEW_MODEL,messages:[message(data)],response_format:{type:'json_object'},reasoning_effort:'high',stream:false};
  const hashed_body=JSON.stringify(inline?{...body,messages:[message('<audio:sha256>')]}:body);
  const response=await this.request(body,timeoutMs,sha(hashed_body),hooks,OMNI_AUDIO_ACCEPTED_RETURNED_MODELS,{hashed_body,oss_url:inline?null:data});
  const proof:GatewayOmniAudioProof={schema:'acp-gateway-omni-audio-observation-v1',source:'local_gateway',material_id:input.materialId,mime:input.mime,source_sha256,wire_audio_data_sha256:source_sha256,transport:inline?'inline_base64':'object_temp_upload',model:OMNI_REVIEW_MODEL,returned_model:response.returned_model as string,request_sha256:response.request_sha256,response_sha256:response.response_sha256,full_source_payload:true};
  assertGatewayOmniAudioProof(proof);
  return{value:response.value,proof,raw_response:response.raw_response,raw_bytes:response.raw_bytes};
 }
 /**
  * Whole-media review for the SOP dual protocol: the prompt text plus every image / audio / video as exact source bytes in ONE request (each media part is preceded by its identification line).
  * One gateway proof per media item (video: acp-gateway-omni-video-observation-v1 from the Runtime-measured facts; audio: ...audio-observation-v1; image: ...image-observation-v1), all bound to the same request/response hashes.
  * Blind by construction: only `text` and the media are sent. Payloads go through the configured temporary object upload (largest first) until the inline budget holds. Image upload through the gateway is not verified against the live gateway (no model/gateway calls were allowed when this was written); a gateway that refuses it fails the call before submission.
  */
 async reviewMedia(input:{text:string;items:OmniMediaItem[]},hooks:OmniGatewayHooks,opts?:{timeoutMs?:number}):Promise<{value:unknown;proofs:GatewayOmniMediaProof[];request_sha256:string;response_sha256:string;returned_model:string;raw_response:string;raw_bytes:Buffer}>{
  assertZeroPaidAllowed('listening_gateway','OmniGatewayReviewer.reviewMedia');
  if(typeof input?.text!=='string'||!input.text.trim()||!Array.isArray(input.items)||input.items.length>OMNI_MEDIA_ITEM_LIMIT)fail('OMNI_GATEWAY_MEDIA_INPUT_INVALID');
  const timeoutMs=opts?.timeoutMs??OMNI_AUDIO_TIMEOUT_MS;
  if(typeof timeoutMs!=='number'||!Number.isFinite(timeoutMs)||timeoutMs<=0)fail('OMNI_GATEWAY_MEDIA_INPUT_INVALID');
  const seen=new Set<string>();
  const items=input.items.map(item=>{
   if(!item||!['image','audio','video'].includes(item.kind)||typeof item.materialId!=='string'||!item.materialId.trim()||seen.has(item.materialId)||!Buffer.isBuffer(item.bytes)||!item.bytes.length)return fail('OMNI_GATEWAY_MEDIA_INPUT_INVALID');
   seen.add(item.materialId);
   if(item.kind==='image'&&!OMNI_IMAGE_MIMES.includes(item.mime)||item.kind==='audio'&&!Object.hasOwn(OMNI_AUDIO_FORMATS,item.mime)||item.kind==='video'&&item.mime!=='video/mp4')return fail('OMNI_GATEWAY_MEDIA_INPUT_INVALID');
   const sha256=sha(item.bytes);
   if(item.kind==='video'){
    const m=item.measured;
    if(!m||typeof m!=='object'||!validSha(m.source_sha256)||!['width','height','frames','audio_sample_rate','audio_channels'].every(k=>Number.isSafeInteger((m as any)[k])&&(m as any)[k]>0)||!Number.isFinite(m.duration_sec)||m.duration_sec<=0||!Number.isFinite(m.source_fps)||m.source_fps<=0||m.has_audio!==true)return fail('OMNI_GATEWAY_MEASURED_FACTS_INVALID');
    if(m.material_id!==item.materialId||m.source_sha256!==sha256)return fail('OMNI_GATEWAY_MEASURED_FACTS_MISMATCH');
   }
   return {...item,sha256};
  });
  const prefixOf=(item:{kind:OmniMediaKind;mime:string})=>item.kind==='video'?'data:video/mp4;base64,':item.kind==='audio'?'data:;base64,':`data:${item.mime};base64,`;
  const inlineLength=(item:{bytes:Buffer;kind:OmniMediaKind;mime:string})=>prefixOf(item).length+4*Math.ceil(item.bytes.length/3);
  let inlineTotal=items.reduce((sum,item)=>sum+inlineLength(item),0);
  const uploads=new Set<string>();
  for(const item of [...items].sort((a,b)=>b.bytes.length-a.bytes.length||(a.materialId<b.materialId?-1:1))){
   if(inlineTotal<OMNI_INLINE_BASE64_LIMIT)break;
   uploads.add(item.materialId);inlineTotal-=inlineLength(item);
  }
  const values=new Map<string,string>();
  for(const item of items){
   if(!uploads.has(item.materialId)){values.set(item.materialId,prefixOf(item)+item.bytes.toString('base64'));continue;}
   hooks.beforeUpload();
   let url:string;
   try{url=await this.transport.upload(item.bytes,item.mime,OMNI_REVIEW_MODEL);}catch{throw unavailable('OMNI_GATEWAY_UPLOAD_FAILED');}
   if(!/^oss:\/\/[^\s/?#]+\/[^\s?#]+$/.test(url))fail('OMNI_GATEWAY_UPLOAD_URL_INVALID');
   values.set(item.materialId,url);
  }
  const body=mediaBody(input.text,items,item=>values.get(item.materialId)!);
  const response=await this.request(body,timeoutMs,omniMediaRequestSha(input.text,items),hooks,OMNI_AUDIO_ACCEPTED_RETURNED_MODELS);
  const imageShas=items.filter(i=>i.kind==='image').map(i=>i.sha256);
  const proofs=items.map(item=>{
   const transport=uploads.has(item.materialId)?'object_temp_upload':'inline_base64',common={source:'local_gateway' as const,material_id:item.materialId,mime:item.mime,source_sha256:item.sha256,transport,model:OMNI_REVIEW_MODEL as typeof OMNI_REVIEW_MODEL,request_sha256:response.request_sha256,response_sha256:response.response_sha256};
   if(item.kind==='video'){
    const m=item.measured!;
    const proof={schema:'acp-gateway-omni-video-observation-v1',...common,wire_video_data_sha256:item.sha256,width:m.width,height:m.height,frames:m.frames,duration_sec:m.duration_sec,source_fps:m.source_fps,has_audio:m.has_audio,audio_sample_rate:m.audio_sample_rate,audio_channels:m.audio_channels,full_source_payload:true,temporal_precision:'unknown_temporal_precision',all_frames_observed:false,reference_sha256s:imageShas};
    assertGatewayOmniVideoProof(proof);return proof;
   }
   if(item.kind==='audio'){
    const proof:GatewayOmniAudioProof={schema:'acp-gateway-omni-audio-observation-v1',...common,mime:item.mime as GatewayOmniAudioMime,transport:transport as GatewayOmniAudioProof['transport'],wire_audio_data_sha256:item.sha256,returned_model:response.returned_model as string,full_source_payload:true};
    assertGatewayOmniAudioProof(proof);return proof;
   }
   const proof:GatewayOmniImageProof={schema:'acp-gateway-omni-image-observation-v1',...common,transport:transport as GatewayOmniImageProof['transport'],wire_image_data_sha256:item.sha256,full_source_payload:true} as GatewayOmniImageProof;
   assertGatewayOmniImageProof(proof);return proof;
  });
  return{value:response.value,proofs,request_sha256:response.request_sha256,response_sha256:response.response_sha256,returned_model:response.returned_model as string,raw_response:response.raw_response,raw_bytes:response.raw_bytes};
 }
}

/** Secondary reviewer through one OMP session per request (omp-omni-transport.ts).
 * Callers decide when this is permitted (server.ts: only for ACP_AV_DUAL_MODEL=qwen-omni-gateway). The `local_gateway` proof identifiers are kept for receipt compatibility. */
export function localSecondaryAudioReviewer(env:NodeJS.ProcessEnv=process.env):OmniGatewayReviewer{
 const opts=defaultOmpOmniOptions(env);
 try{if(!statSync(opts.cliPath).isFile())throw new Error('missing');readOmpReviewProvider(opts.agentDir);}
 catch{throw new PlatformError('ADAPTER_UNAVAILABLE','secondary reviewer 审查需要 OMP 的评审 provider','配置 ACP_OMP_CLI、ACP_OMP_AGENT_DIR 与本地评审 provider 配置后重试；未配置时不会发起请求。',503);}
 return new OmniGatewayReviewer(ompOmniTransport(opts));
}

export type ImageOnlyMediaReviewer={reviewMedia(input:{text:string;items:OmniMediaItem[]},hooks:OmniGatewayHooks,opts?:{timeoutMs?:number}):Promise<{value:unknown;returned_model:string;request_sha256:string;response_sha256:string;raw_response:string}>};

/** Text+image-only reviewer via authorized local vision-provider/reviewer-primary (no review-provider, no audio/video, no spoofed review-provider proof IDs). */
export function localVisionImageReviewer(env:NodeJS.ProcessEnv=process.env,transport?:OmniGatewayTransport):ImageOnlyMediaReviewer{
 const opts=defaultOmpOmniOptions(env);
 if(!transport){
  try{if(!statSync(opts.cliPath).isFile())throw new Error('missing');readOmpVisionProvider(opts.agentDir);}
  catch{throw new PlatformError('ADAPTER_UNAVAILABLE','视觉审查需要 OMP 的 vision-provider provider','配置 ACP_OMP_CLI 与 ACP_OMP_AGENT_DIR 中的 vision-provider/reviewer-primary。',503);}
 }
 const wire=transport??ompVisionImageTransport(opts);
 return{
  async reviewMedia(input,hooks,callOpts){
   if(typeof input?.text!=='string'||!input.text.trim()||!Array.isArray(input.items)||input.items.length>OMNI_MEDIA_ITEM_LIMIT)fail('OMNI_GATEWAY_MEDIA_INPUT_INVALID');
   const timeoutMs=callOpts?.timeoutMs??OMNI_AUDIO_TIMEOUT_MS;
   if(typeof timeoutMs!=='number'||!Number.isFinite(timeoutMs)||timeoutMs<=0)fail('OMNI_GATEWAY_MEDIA_INPUT_INVALID');
   const seen=new Set<string>();let inlineTotal=0;
   const items=input.items.map(item=>{
    if(!item||typeof item.materialId!=='string'||!item.materialId.trim()||seen.has(item.materialId)||!Buffer.isBuffer(item.bytes)||!item.bytes.length)fail('OMNI_GATEWAY_MEDIA_INPUT_INVALID');
    if(item.kind!=='image')throw new PlatformError('ADAPTER_UNAVAILABLE','VISION_PROVIDER_MODALITY_UNSUPPORTED',`reviewer-primary 仅支持 text/image，不支持 ${item.kind} 原生输入。`,503);
    if(!OMNI_IMAGE_MIMES.includes(item.mime))fail('OMNI_GATEWAY_MEDIA_INPUT_INVALID');
    seen.add(item.materialId);
    const dataUrl=`data:${item.mime};base64,${item.bytes.toString('base64')}`;
    inlineTotal+=dataUrl.length;
    return{...item,sha256:sha(item.bytes),dataUrl};
   });
   if(inlineTotal>=OMNI_INLINE_BASE64_LIMIT)throw new PlatformError('ADAPTER_UNAVAILABLE','VISION_PROVIDER_PAYLOAD_TOO_LARGE','vision-provider 不支持临时 OSS 上传，内联图片总大小超出上限。',503);
   const body={model:OMP_VISION_MODEL,messages:[{role:'user',content:[{type:'text',text:input.text},...items.flatMap((item,i)=>[{type:'text',text:omniMediaMarker(item,i)},{type:'image_url',image_url:{url:item.dataUrl}}])]}],response_format:{type:'json_object'},stream:false};
   const request_sha256=sha(JSON.stringify({...body,messages:[{role:'user',content:[{type:'text',text:input.text},...items.flatMap((item,i)=>[{type:'text',text:omniMediaMarker(item,i)},{type:'image_url',image_url:{url:`<image:${item.sha256}>`}}])]}]}));
   hooks.beforeRequest({request_sha256});
   let response:Awaited<ReturnType<OmniGatewayTransport['chat']>>;
   try{response=await wire.chat(body,timeoutMs,request_sha256);}catch(err){if(err instanceof PlatformError)throw err;throw unavailable('OMNI_GATEWAY_REQUEST_FAILED');}
   const response_sha256=response.response_sha256??sha(response.raw),raw_response=response.raw.toString('utf8'),receipt_text=omniReceiptText(raw_response);
   hooks.onResponse({status:response.status,request_id:response.requestId,request_sha256,response_sha256,raw_response:receipt_text});
   if(!Number.isInteger(response.status)||response.status<200||response.status>=300)fail('OMNI_GATEWAY_HTTP_FAILED');
   if(!validSha(response_sha256))fail('OMNI_GATEWAY_RESPONSE_HASH_INVALID');
   let text:string,returned_model:string;
   try{
    const envelope=JSON.parse(raw_response),content=envelope?.choices?.[0]?.message?.content;
    if(typeof content!=='string')fail('OMNI_GATEWAY_CONTENT_MISSING');
    returned_model=typeof envelope?.model==='string'&&envelope.model.trim()?envelope.model.trim():OMP_VISION_SELECTOR;
    text=stripJsonFence(content);
   }catch{fail('OMNI_GATEWAY_JSON_INVALID');}
   let value:unknown;try{value=JSON.parse(text);}catch{fail('OMNI_GATEWAY_JSON_INVALID');}
   return{value,returned_model,request_sha256,response_sha256,raw_response:receipt_text};
  },
 };
}
