import {createHash,randomUUID} from 'node:crypto';
import type {DatabaseSync} from 'node:sqlite';
import {PlatformError,type AgentMentionRef,type AgentSession} from '@acp/contract';
import {assertGatewayOmniAudioProof,assertGatewayOmniImageProof,assertGatewayOmniVideoProof,omniMediaRequestSha,omniReceiptText,OMNI_AUDIO_FORMATS,OMNI_REVIEW_MODEL,type OmniGatewayHooks,type OmniGatewayReviewer,type OmniMediaItem} from '../media/omni-gateway-reviewer.ts';
import {NATIVE_AV_FACT_KEYS,type NativeAVMeasure,type NativeAVMeasuredFacts} from '../media/native-av-facts.ts';
import type {SopArtifactReference} from './source-reader.ts';
import type {StageContext} from './service.ts';
import {verifyNativeOmpAuthorReceipt} from './omp-author.ts';
import {incompleteSopConsensus,parseSopRecheck,planSopDual,SOP_DUAL_MODELS,SOP_DUAL_REVIEW_PROTOCOL,settleSopDual,sopDualMode,sopDualHash,sopDualRecheckPrompt,verifySopDualConsensus,type SopDualConsensus,type SopDualRechecks,type SopDualRole,type SopDualScope,type SopDualSide,type SopJudgment,type SopRecheckAnswer} from './dual-review.ts';

/**
 * Execution and verification of the SOP dual-model media review (protocol sop-dual-gq-v1) for NEW review jobs:
 *  - "primary" = the Gemini OMP native session, "cross" = Qwen through the local gateway, both given the IDENTICAL prompt and the same exact media bytes and run in parallel (the Qwen side is
 *    bound by Runtime-measured media facts and the gateway proof, never by the primary's proof);
 *  - the two blind results are aligned by the shared consensus core; one-sided/conflicting items get a neutral recheck by BOTH models (also in parallel); a stage gate sees the consensus verdict;
 *  - unresolved items and any pair in which one side has no usable review are "cannot_judge", i.e. they take the existing human path.
 * One orchestration writes BOTH receipts (one per role) carrying the same consensus block; each receipt is verified against its own side's evidence and the pair against each other.
 * Jobs of older protocols and their receipts are never touched: this engine only ever reads/writes `…:sop-dual-gq-v1…` phase keys.
 */
export type DualMedia={kind:'image'|'audio'|'video';material_id:string;sha256:string;mime:string;bytes:Buffer;slot:string};
export type DualPrepared={manifest:Array<{slot:string;ref:SopArtifactReference;mime_type:string;author_source_ids:string[]}>;role:string;prompt:string;prefix:string;refs:AgentMentionRef[];unavailable:string;audioMetrics:any[];audioRequirements:any[];qualified:{summary:unknown;sha256:string}|null;media:DualMedia[]};
export type DualEvidence={session?:AgentSession;gateway?:{video_proofs:any[];audio_proofs:any[]}};
type AgentLike={createSession(projectId:string,title?:string):Promise<AgentSession>;stepSession(sessionId:string,input:{text:string;refs?:AgentMentionRef[];context?:Record<string,unknown>;read_only?:boolean;trusted_before_step?:()=>Promise<void>|void}):Promise<{reply_text:string;proposed_patches?:unknown[]}>;getSession(sessionId:string):AgentSession|undefined};
export interface SopDualHost{
 db:DatabaseSync;
 agent:AgentLike|undefined;
 omni:OmniGatewayReviewer|undefined;
 measureVideo:NativeAVMeasure;
 enabled:boolean;
 allowLegacy:boolean;
 maxOutputTokens:number|undefined;
 beforeModel(context:StageContext):Promise<void>|void;
 baseProtocol(context:StageContext,scope:SopDualScope):string|null;
 jobPhase(context:StageContext,role:SopDualRole,scope:SopDualScope,base:string|null):string;
 /** A job of an older protocol already covers this phase (any status): the legacy flow keeps it. */
 legacyJobExists(context:StageContext,phase:SopDualRole,scope:SopDualScope):boolean;
 prepare(context:StageContext,scope:SopDualScope,base:string|null):Promise<DualPrepared>;
 /** Program checks of one side's reply (the same strict parser + enforcement as the legacy review) → the side's initial result. */
 judge(text:string,context:StageContext,scope:SopDualScope,evidence:DualEvidence,prepared:DualPrepared,base:string|null):Promise<SopDualSide>;
 session(id:string):AgentSession|undefined;
 backendMatches(metadata:Record<string,unknown>|undefined):boolean;
 imageObservationMatches(session:AgentSession,refs:AgentMentionRef[],manifest:DualPrepared['manifest']):boolean;
 register(context:StageContext,document:unknown,metadata:Record<string,unknown>):SopArtifactReference;
 hash(value:unknown):string;
 acceptanceStandardSha256(context:StageContext,base:string|null):string|null;
}
type Status='verified'|'known_failure'|'unknown'|'not_submitted';
type Call<T>={status:Status;kind:'omp'|'gateway';request_sha256:string;result?:T;error?:string;
 // OMP side
 session_id?:string|null;provider_request_id?:string|null;model?:string|null;
 // gateway side
 response_sha256?:string|null;request_id?:string|null;http_status?:number|null;returned_model?:string|null;proofs?:any[];measured?:NativeAVMeasuredFacts[];value?:unknown;raw_response?:string|null;attempts?:any[]};
type JobRow={job_id:string;phase:string;status:string;session_id:string|null;receipt_json:string|null;error:string|null};
const NATIVE_V3_STAGES=['S1','F1','R1','V1','C1','E1'];
const sha=(value:Buffer|string)=>createHash('sha256').update(value).digest('hex');
const errorText=(error:unknown)=>String(error instanceof Error?error.message:error).slice(0,500);
/** The provider id recorded for a gateway call: the gateway's request id when it sent one, otherwise the content-derived id of the response (never invented for a call that got no response). */
const gatewayProviderId=(call:{request_id?:string|null;response_sha256?:string|null}):string|null=>call.request_id??(call.response_sha256?'gateway-response-sha256:'+call.response_sha256:null);
const GATEWAY_FORMAT_ERRORS=/OMNI_GATEWAY_(?:JSON_INVALID|CONTENT_MISSING|HTTP_FAILED|MODEL_MISMATCH|RESPONSE_HASH_INVALID)/;

export class SopDualReviewEngine{
 constructor(private readonly host:SopDualHost){}

 private rows(context:StageContext,keys:Record<SopDualRole,string>):JobRow[]{
  return this.host.db.prepare('SELECT job_id,phase,status,session_id,receipt_json,error FROM drama_sop_review_jobs WHERE project_id=? AND run_id=? AND stage=? AND closure_sha256=? AND phase IN (?,?)').all(context.project_id,context.run_id,context.stage,context.closure_sha256,keys.primary,keys.cross) as unknown as JobRow[];
 }

 /** Entry from SopReviewRunner.reviewOne for every dual-eligible scope. Returns undefined when the legacy flow must keep handling this phase (existing older-protocol job, no model agent, or the explicit legacy test mode). */
 async review(context:StageContext,phase:SopDualRole,scope:SopDualScope):Promise<SopArtifactReference[]|undefined>{
  const base=this.host.baseProtocol(context,scope),keys={primary:this.host.jobPhase(context,'primary',scope,base),cross:this.host.jobPhase(context,'cross',scope,base)};
  const rows=this.rows(context,keys);
  if(rows.length){
   const mine=rows.find(row=>row.phase===keys[phase]);
   if(mine?.receipt_json)return JSON.parse(mine.receipt_json) as SopArtifactReference[];
   throw new PlatformError('TASK_NOT_RUNNABLE','真实Review已有提交intent，等待原任务对账','不能为相同阶段/闭包/角色重复发出可能收费的模型请求。',409);
  }
  if(this.host.allowLegacy||!this.host.agent||!this.host.enabled)return undefined;
  if(this.host.legacyJobExists(context,phase,scope))return undefined;
  return this.run(context,phase,scope,base,keys);
 }

 private async run(context:StageContext,phase:SopDualRole,scope:SopDualScope,base:string|null,keys:Record<SopDualRole,string>):Promise<SopArtifactReference[]>{
  const host=this.host,mode=sopDualMode(context.stage,scope);
  // No job may be claimed and no model request built without the second model: a Gemini-only media review is not a complete review.
  if(!host.omni)throw new PlatformError('ADAPTER_UNAVAILABLE','媒体Review需要Gemini与Qwen双模型，当前未启用Qwen音画网关','设置 ACP_AV_DUAL_MODEL=qwen-omni-gateway 并确认本机网关与独立密钥命令后重启Runtime；不会降级为单模型审查。',503);
  const prepared=await host.prepare(context,scope,base);
  const ids={primary:`sop_review_${randomUUID()}`,cross:`sop_review_${randomUUID()}`},now=new Date().toISOString();
  const insert=host.db.prepare("INSERT INTO drama_sop_review_jobs(job_id,project_id,run_id,stage,closure_sha256,phase,status,session_id,receipt_json,error,created_at,updated_at) VALUES(?,?,?,?,?,?,'pending',NULL,NULL,NULL,?,?) ON CONFLICT(project_id,run_id,stage,closure_sha256,phase) DO NOTHING");
  const first=insert.run(ids.primary,context.project_id,context.run_id,context.stage,context.closure_sha256,keys.primary,now,now);
  if(Number(first.changes)!==1)throw new PlatformError('TASK_NOT_RUNNABLE','并发Review已经提交','等待原角色任务完成，不能重复收费。',409);
  const second=insert.run(ids.cross,context.project_id,context.run_id,context.stage,context.closure_sha256,keys.cross,now,now);
  if(Number(second.changes)!==1){host.db.prepare('DELETE FROM drama_sop_review_jobs WHERE job_id=?').run(ids.primary);throw new PlatformError('TASK_NOT_RUNNABLE','并发Review已经提交','等待原角色任务完成，不能重复收费。',409);}

  const modelContext:StageContext={...context,review_phase:'primary'};
  let primaryCall:Call<SopDualSide>,crossCall:Call<SopDualSide>,questions:ReturnType<typeof planSopDual>['questions']=[],rechecks:SopDualRechecks|null=null,primaryRecheck:Call<SopRecheckAnswer[]>|null=null,crossRecheck:Call<SopRecheckAnswer[]>|null=null;
  let consensus:SopDualConsensus;
  const reasonOf=(call:Call<unknown>,label:string)=>`${label}${call.status==='verified'?'':`未得到可用初审（${call.status}${call.error?`：${call.error}`:''}）`}`;
  // The Runtime measures every video BEFORE any model request: a closure whose video the Qwen gateway cannot take (e.g. an MP4 without an audio track) can never complete as a pair, so Gemini is not paid for it either.
  let unavailable=prepared.unavailable,measured=new Map<string,NativeAVMeasuredFacts>();
  if(!unavailable)try{measured=this.measureVideos(prepared);}catch(error){unavailable=`完整视频无法由Runtime测量，Qwen音画网关不能受理，双模型审查无法完整执行：${errorText(error)}`;}
  if(unavailable){
   const skipped=(kind:'omp'|'gateway'):Call<SopDualSide>=>({status:'not_submitted',kind,request_sha256:host.hash(prepared.prompt),error:unavailable});
   primaryCall=skipped('omp');crossCall=skipped('gateway');
   consensus=incompleteSopConsensus(mode,{primary:null,cross:null},[unavailable]);
  }else{
   const text=prepared.prompt;
   [primaryCall,crossCall]=await Promise.all([
    this.ompCall<SopDualSide>(context,modelContext,prepared,scope,text,'initial',(reply,saved)=>host.judge(reply,context,scope,{session:saved},prepared,base),id=>{host.db.prepare('UPDATE drama_sop_review_jobs SET session_id=?,updated_at=? WHERE job_id=?').run(id,new Date().toISOString(),ids.primary);}),
    this.gatewayCall<SopDualSide>(context,modelContext,prepared,measured,text,(value,proofs)=>host.judge(JSON.stringify(value),context,scope,{gateway:{video_proofs:proofs.filter(p=>p.schema==='acp-gateway-omni-video-observation-v1'),audio_proofs:proofs.filter(p=>p.schema==='acp-gateway-omni-audio-observation-v1')}},prepared,base)),
   ]);
   if(primaryCall.status==='verified'&&crossCall.status==='verified'){
    const primary=primaryCall.result!,cross=crossCall.result!,plan=planSopDual(primary,cross,mode);
    questions=plan.questions;
    if(questions.length){
     const recheckText=sopDualRecheckPrompt(prepared.prefix,questions),keysAsked=questions.map(q=>q.key);
     [primaryRecheck,crossRecheck]=await Promise.all([
      this.ompCall<SopRecheckAnswer[]>(context,modelContext,prepared,scope,recheckText,'recheck',reply=>Promise.resolve(parseSopRecheck(reply,keysAsked)),undefined),
      this.gatewayCall<SopRecheckAnswer[]>(context,modelContext,prepared,measured,recheckText,value=>Promise.resolve(parseSopRecheck(JSON.stringify(value),keysAsked))),
     ]);
     rechecks={primary:primaryRecheck.status==='verified'?primaryRecheck.result!:null,cross:crossRecheck.status==='verified'?crossRecheck.result!:null};
    }
    consensus=settleSopDual(mode,primary,cross,rechecks);
   }else{
    consensus=incompleteSopConsensus(mode,{primary:primaryCall.status==='verified'?primaryCall.result!:null,cross:crossCall.status==='verified'?crossCall.result!:null},[...(primaryCall.status==='verified'?[]:[reasonOf(primaryCall,'Gemini')]),...(crossCall.status==='verified'?[]:[reasonOf(crossCall,'Qwen')])]);
   }
  }
  try{return [this.persist(context,scope,base,prepared,ids,consensus,primaryCall,crossCall,primaryRecheck,crossRecheck)[phase]];}
  catch(error){
   // The model work was done (and possibly paid) but its receipts could not be recorded: both rows become `unknown` so nothing is resubmitted blindly.
   for(const id of [ids.primary,ids.cross])host.db.prepare("UPDATE drama_sop_review_jobs SET status='unknown',error=?,updated_at=? WHERE job_id=?").run(errorText(error),new Date().toISOString(),id);
   throw error;
  }
 }

 // ---------------------------------------------------------------- OMP (Gemini) side
 private async ompCall<T>(context:StageContext,modelContext:StageContext,prepared:DualPrepared,scope:SopDualScope,text:string,kind:'initial'|'recheck',parse:(reply:string,saved:AgentSession)=>Promise<T>,onSession?:(sessionId:string)=>void):Promise<Call<T>>{
  const host=this.host,agent=host.agent!;
  let sessionId:string|null=null,providerId:string|null=null,model:string|null=null;
  const call=(status:Status,extra:Partial<Call<T>>={}):Call<T>=>({status,kind:'omp',request_sha256:host.hash(text),session_id:sessionId,provider_request_id:providerId,model,...extra});
  try{
   await host.beforeModel(modelContext);
   const session=await agent.createSession(context.project_id,`${context.stage} ${prepared.role} ${kind==='recheck'?'recheck ':''}${context.closure_sha256.slice(0,12)}`);
   sessionId=session.session_id;onSession?.(sessionId);
   if(session.execution_mode!=='real_model'||session.project_id!==context.project_id||prepared.manifest.some(m=>m.author_source_ids.includes(sessionId!)))throw new Error('Review不是独立真实模型执行，preview/作者自审不可用');
   await host.beforeModel(modelContext);
   const response=await agent.stepSession(sessionId,{text,refs:prepared.refs,read_only:true,trusted_before_step:async()=>{await host.beforeModel(modelContext);},context:{sop_review:true,...(scope==='whole'&&NATIVE_V3_STAGES.includes(context.stage)?{sop_native_av_v3:true,sop_stage:context.stage}:{}),...(prepared.audioMetrics.length?{sop_native_audio:true}:{}),...(prepared.refs.some(r=>'kind' in r&&r.kind==='video')?{sop_native_video:true}:{}),sop_closure:context.closure_sha256,sop_phase:'primary',professional_role:prepared.role,...(host.maxOutputTokens===undefined?{}:{sop_review_max_tokens:host.maxOutputTokens})}});
   if(response.proposed_patches?.length)throw new Error('只读Review返回了项目修改');
   const saved=host.session(sessionId),user=saved?.messages.filter(m=>m.role==='user'||m.role==='system').at(-1),assistant=saved?.messages.filter(m=>m.role==='assistant').at(-1);
   if(!host.backendMatches(assistant?.metadata))throw new Error('Review实际backend不是当前授权OMP；历史Codex/preview/API来源不能冒充OMP');
   providerId=typeof assistant?.metadata.provider_request_id==='string'?assistant.metadata.provider_request_id:null;
   model=typeof assistant?.metadata.model==='string'?assistant.metadata.model:null;
   if(!saved||saved.execution_mode!=='real_model'||!providerId||!model||!user?.content.endsWith(text)||assistant?.content!==response.reply_text)throw new Error('Review缺少实际请求/响应/provider来源回执');
   if(scope==='whole'&&NATIVE_V3_STAGES.includes(context.stage)&&((assistant.metadata.local_omp_process_receipt as Record<string,unknown>|undefined)?.native_av_protocol!=='native-av-v3'||!verifyNativeOmpAuthorReceipt(saved,providerId)))throw new Error('SOP_NATIVE_AV_V3_COMPLETE_IMAGE_WIRE_REQUIRED');
   if(!host.imageObservationMatches(saved,prepared.refs,prepared.manifest))throw new Error('图片缺少真实source/observed派生输入闭包');
   // From here the provider's answer is proven to be this exact request's reply; a reply the strict parser rejects is a KNOWN failure, any other error stays unknown.
   try{return call('verified',{result:await parse(response.reply_text,saved)});}
   // The provider's reply is proven to be this request's reply: whatever the program checks then reject is a KNOWN unusable answer, never an unknown outcome.
   catch(error){return call('known_failure',{error:errorText(error)});}
  }catch(error){return call(sessionId?'unknown':'not_submitted',{error:errorText(error)});}
 }

 // ---------------------------------------------------------------- gateway (Qwen) side
 /** The Runtime's own ffprobe + full-decode measurement of every video, taken once per review before any model request. */
 private measureVideos(prepared:DualPrepared):Map<string,NativeAVMeasuredFacts>{
  const measured=new Map<string,NativeAVMeasuredFacts>();
  for(const media of prepared.media.filter(m=>m.kind==='video')){
   let facts:NativeAVMeasuredFacts;
   try{facts=this.host.measureVideo(media.bytes,media.material_id);}catch(error){throw new Error('SOP_DUAL_VIDEO_MEASURE_FAILED:'+errorText(error));}
   if(!facts||facts.material_id!==media.material_id||facts.source_sha256!==media.sha256||facts.has_audio!==true)throw new Error('SOP_DUAL_VIDEO_MEASURE_MISMATCH');
   measured.set(media.material_id,facts);
  }
  return measured;
 }
 private async gatewayCall<T>(context:StageContext,modelContext:StageContext,prepared:DualPrepared,measured:Map<string,NativeAVMeasuredFacts>,text:string,parse:(value:unknown,proofs:any[])=>Promise<T>):Promise<Call<T>>{
  const host=this.host,omni=host.omni!,requestSha=omniMediaRequestSha(text,prepared.media.map(m=>({kind:m.kind,materialId:m.material_id,mime:m.mime,sha256:m.sha256})));
  let submitted=false,responded=false;
  const state:Partial<Call<T>>={request_sha256:requestSha,response_sha256:null,request_id:null,http_status:null,proofs:[],measured:[...measured.values()],raw_response:null,attempts:[]};
  const call=(status:Status,extra:Partial<Call<T>>={}):Call<T>=>({status,kind:'gateway',request_sha256:requestSha,...state,...extra} as Call<T>);
  const hooks:OmniGatewayHooks={
   beforeUpload(){submitted=true;},
   beforeRequest(){submitted=true;},
   onResponse(info){responded=true;state.http_status=info.status;state.request_id=info.request_id;state.response_sha256=info.response_sha256;state.raw_response=info.raw_response;},
   retryDegenerate(){if(state.attempts!.length)return false;state.attempts!.push({attempt:1,status:'degenerate_response',http_status:state.http_status,response_sha256:state.response_sha256,request_id:state.request_id});responded=false;return true;},
  };
  try{
   await host.beforeModel(modelContext);
   const items:OmniMediaItem[]=prepared.media.map(m=>({kind:m.kind,materialId:m.material_id,mime:m.mime,bytes:m.bytes,...(m.kind==='video'?{measured:measured.get(m.material_id)!}:{})}));
   const response=await omni.reviewMedia({text,items},hooks);
   state.proofs=response.proofs;state.response_sha256=response.response_sha256;state.raw_response=omniReceiptText(response.raw_response);
   this.assertProofs(response.proofs,prepared.media,requestSha,response.response_sha256,measured);
   try{return call('verified',{result:await parse(response.value,response.proofs),value:response.value,returned_model:response.returned_model});}
   catch(error){return call('known_failure',{error:errorText(error),value:response.value,returned_model:response.returned_model});}
  }catch(error){
   const message=errorText(error);
   if(!submitted)return call('not_submitted',{error:message});
   // Once the gateway answered (even with an unusable reply) the outcome is known; before that the request may have been accepted.
   return call(responded||GATEWAY_FORMAT_ERRORS.test(message)?'known_failure':'unknown',{error:message});
  }
 }
 /** Every gateway proof must be the valid proof of exactly the media item sent, in order, bound to this request/response, and the video facts must be the Runtime's own measurement. */
 private assertProofs(proofs:any[],media:DualMedia[],requestSha:string,responseSha:string,measured:Map<string,NativeAVMeasuredFacts>){
  if(!Array.isArray(proofs)||proofs.length!==media.length)throw new Error('SOP_DUAL_GATEWAY_PROOF_SCOPE');
  proofs.forEach((proof,index)=>{
   const item=media[index]!;
   if(item.kind==='video')assertGatewayOmniVideoProof(proof);else if(item.kind==='audio')assertGatewayOmniAudioProof(proof);else assertGatewayOmniImageProof(proof);
   if(proof.material_id!==item.material_id||proof.source_sha256!==item.sha256||proof.mime!==item.mime||proof.request_sha256!==requestSha||proof.response_sha256!==responseSha||proof.model!==OMNI_REVIEW_MODEL)throw new Error('SOP_DUAL_GATEWAY_PROOF_MISMATCH');
   if(item.kind==='video'){const facts=measured.get(item.material_id);if(!facts||!NATIVE_AV_FACT_KEYS.every(key=>proof[key]===facts[key]))throw new Error('SOP_DUAL_MEASURED_FACTS_MISMATCH');}
  });
 }

 // ---------------------------------------------------------------- receipts
 private persist(context:StageContext,scope:SopDualScope,base:string|null,prepared:DualPrepared,ids:Record<SopDualRole,string>,consensus:SopDualConsensus,primaryCall:Call<SopDualSide>,crossCall:Call<SopDualSide>,primaryRecheck:Call<SopRecheckAnswer[]>|null,crossRecheck:Call<unknown>|null):Record<SopDualRole,SopArtifactReference>{
  const host=this.host,consensusSha=sopDualHash(consensus),standard=host.acceptanceStandardSha256(context,base);
  const strip=(call:Call<unknown>|null)=>{
   if(!call)return null;
   const {result:_r,...rest}=call;
   return rest;
  };
  const refs={} as Record<SopDualRole,SopArtifactReference>,statuses:Array<[string,string,string,string|null]>=[];
  for(const role of ['primary','cross'] as SopDualRole[]){
   const initial=role==='primary'?primaryCall:crossCall,recheck=role==='primary'?primaryRecheck:crossRecheck;
   const assistant=role==='primary'&&initial.session_id?host.session(initial.session_id)?.messages.filter(m=>m.role==='assistant').at(-1):undefined;
   const document:Record<string,unknown>={schema:'drama-sop-review-receipt-v1',job_id:ids[role],project_id:context.project_id,run_id:context.run_id,stage:context.stage,closure_sha256:context.closure_sha256,
    role:scope==='audio'?`${role}:audio`:role,...(scope!=='whole'?{phase:role,scope}:{}),protocol:SOP_DUAL_REVIEW_PROTOCOL,...(standard?{acceptance_standard_sha256:standard}:{}),
    ...(prepared.qualified?{qualified_parent_summary:prepared.qualified.summary,qualified_parent_sha256:prepared.qualified.sha256}:{}),
    professional_role:prepared.role,sources:prepared.manifest,request_text:prepared.prompt,request_sha256:host.hash(prepared.prompt),
    session_id:role==='primary'?initial.session_id??null:null,
    provider_request_id:role==='primary'?initial.provider_request_id??null:gatewayProviderId(initial),
    model:role==='primary'?initial.model??null:initial.status==='not_submitted'?null:initial.returned_model??OMNI_REVIEW_MODEL,
    judgment:consensus.final,actual_model_execution:initial.status==='verified',
    dual_review:{protocol:SOP_DUAL_REVIEW_PROTOCOL,version:1,base_protocol:base,scope,side:role,models:SOP_DUAL_MODELS,pair:{primary_job_id:ids.primary,cross_job_id:ids.cross},
     own:{kind:role==='primary'?'omp_native_session':'omni_gateway',initial:strip(initial),recheck:strip(recheck)},consensus,consensus_sha256:consensusSha}};
   if(role==='primary'&&initial.session_id&&initial.status==='verified'){
    const observed=host.session(initial.session_id)?.messages.filter(m=>m.role==='user').at(-1)?.metadata.reference_preprocessing;
    if(Array.isArray(observed))document.image_observations=observed;
   }
   const metadata:Record<string,unknown>=role==='primary'
    ?{sop_review_job_id:ids[role],agent_session_id:initial.session_id??null,provider_request_id:initial.provider_request_id??null,actual_adapter:typeof assistant?.metadata.adapter==='string'?assistant.metadata.adapter:null,local_omp_process_receipt_sha256:assistant?.metadata.local_omp_process_receipt?host.hash(assistant.metadata.local_omp_process_receipt):null,requested_selector:assistant?.metadata.requested_selector??null,proxy_backend_routing_delegated:assistant?.metadata.proxy_backend_routing_delegated??false,upstream_entity_independently_verified:assistant?.metadata.upstream_entity_independently_verified??false,sop_dual_protocol:SOP_DUAL_REVIEW_PROTOCOL,sop_dual_side:role}
    :{sop_review_job_id:ids[role],agent_session_id:null,provider_request_id:initial.request_id??null,actual_adapter:'local_gateway',gateway_model:OMNI_REVIEW_MODEL,gateway_request_sha256:initial.request_sha256,gateway_response_sha256:initial.response_sha256??null,sop_dual_protocol:SOP_DUAL_REVIEW_PROTOCOL,sop_dual_side:role};
   const ref=host.register(context,document,metadata);
   refs[role]=ref;
   // The row is `succeeded` once the pair is recorded, whatever happened to a side: the receipt documents it (own.initial.status unknown / known_failure / not_submitted) and review() never resubmits this closure+protocol.
   statuses.push([ids[role],'succeeded',JSON.stringify([ref]),initial.status==='verified'?null:initial.error??consensus.final.reason]);
  }
  // Both rows change together so a reader never sees half a pair.
  const update=host.db.prepare('UPDATE drama_sop_review_jobs SET status=?,receipt_json=?,error=?,updated_at=? WHERE job_id=?');
  const at=new Date().toISOString();
  for(const [jobId,status,receipt,error] of statuses)update.run(status,receipt,error,at,jobId);
  return refs;
 }

 // ---------------------------------------------------------------- verification (SopReviewRunner.resolve)
 /**
  * Verifies ONE dual receipt against its own side's evidence: job row, frozen request/sources, the side's provider evidence (OMP session / gateway proofs), the strict re-parse of its reply and of its
  * recheck reply, and the consensus block recomputation. Pair-level agreement is checked by `pair()`.
  */
 async verify(context:StageContext,reportContext:StageContext,ref:SopArtifactReference,d:any,job:JobRow|undefined):Promise<{verified:boolean;role:SopDualRole;scope:SopDualScope;consensusSha:string|null;decision:'pass'|'rework'|'cannot_judge';softOnly:boolean}>{
  const fail=(role:SopDualRole|null=null)=>({verified:false,role:(role??'primary') as SopDualRole,scope:'whole' as SopDualScope,consensusSha:null,decision:'cannot_judge' as const,softOnly:false});
  try{
   const dual=d.dual_review,role=dual?.side as SopDualRole,scope=dual?.scope as SopDualScope,host=this.host;
   if(d.schema!=='drama-sop-review-receipt-v1'||dual?.protocol!==SOP_DUAL_REVIEW_PROTOCOL||dual.version!==1||!['primary','cross'].includes(role)||!['whole','image','audio'].includes(scope))return fail();
   const stage=context.stage,expectedRole=scope==='audio'?`${role}:audio`:role;
   if(d.project_id!==context.project_id||d.run_id!==context.run_id||d.stage!==stage||d.closure_sha256!==context.closure_sha256||d.role!==expectedRole||(scope==='whole'?stage==='A1':stage!=='A1'))return fail(role);
   const base=dual.base_protocol??null,keys={primary:host.jobPhase(reportContext,'primary',scope,base),cross:host.jobPhase(reportContext,'cross',scope,base)};
   const saved=job?.receipt_json?JSON.parse(job.receipt_json) as SopArtifactReference[]:[];
   if(!job||job.status!=='succeeded'||job.job_id!==d.job_id||job.phase!==keys[role]||!saved.some(r=>host.hash(r)===host.hash(ref))||d.session_id!==job.session_id||dual.pair?.[`${role}_job_id`]!==job.job_id)return fail(role);
   const prepared=await host.prepare(reportContext,scope,base);
   if(Boolean(prepared.qualified)!==(d.qualified_parent_sha256!==undefined)||prepared.qualified&&(d.qualified_parent_sha256!==prepared.qualified.sha256||host.hash(d.qualified_parent_summary)!==host.hash(prepared.qualified.summary)))return fail(role);
   if(d.request_sha256!==host.hash(prepared.prompt)||d.request_text!==prepared.prompt||d.professional_role!==prepared.role||host.hash(d.sources)!==host.hash(prepared.manifest))return fail(role);
   const consensus=dual.consensus as SopDualConsensus;
   if(!verifySopDualConsensus(consensus)||sopDualHash(consensus)!==dual.consensus_sha256||host.hash(d.judgment)!==host.hash(consensus.final))return fail(role);
   if(consensus.mode!==sopDualMode(stage,scope))return fail(role);
   const initial=dual.own?.initial;
   if(!initial||!['verified','known_failure','unknown','not_submitted'].includes(initial.status)||dual.own.kind!==(role==='primary'?'omp_native_session':'omni_gateway'))return fail(role);
   const ownSide=consensus.sides[role];
   // A side that produced no usable initial review must be reported as such by the block, and vice versa.
   if((initial.status==='verified')!==Boolean(ownSide)||(initial.status==='verified')!==(d.actual_model_execution===true))return fail(role);
   if(initial.status==='not_submitted'&&d.session_id!==null)return fail(role);
   if(initial.status==='verified'||initial.status==='known_failure'){
    const ok=role==='primary'
     ?await this.verifyOmp(context,reportContext,prepared,scope,base,d,dual,consensus,ownSide)
     :await this.verifyGateway(context,reportContext,prepared,scope,base,d,dual,consensus,ownSide);
    if(!ok)return fail(role);
   }
   return {verified:true,role,scope,consensusSha:dual.consensus_sha256,decision:d.judgment.decision,softOnly:Boolean(d.judgment.soft_semantic_only)};
  }catch{return fail();}
 }

 private async verifyOmp(context:StageContext,reportContext:StageContext,prepared:DualPrepared,scope:SopDualScope,base:string|null,d:any,dual:any,consensus:SopDualConsensus,ownSide:SopDualSide|null):Promise<boolean>{
  const host=this.host,initial=dual.own.initial;
  const checkSession=(sessionId:unknown,text:string,providerId:unknown,model:unknown)=>{
   if(typeof sessionId!=='string')return null;
   const session=host.session(sessionId),user=session?.messages.filter(m=>m.role==='user'||m.role==='system').at(-1),assistant=session?.messages.filter(m=>m.role==='assistant').at(-1);
   if(!session||!assistant||session.execution_mode!=='real_model'||session.project_id!==context.project_id||!user?.content.endsWith(text)||assistant.metadata.provider_request_id!==providerId||assistant.metadata.model!==model||!host.backendMatches(assistant.metadata))return null;
   if(scope==='whole'&&NATIVE_V3_STAGES.includes(context.stage)&&((assistant.metadata.local_omp_process_receipt as Record<string,unknown>|undefined)?.native_av_protocol!=='native-av-v3'||!verifyNativeOmpAuthorReceipt(session,String(providerId))))return null;
   if(!host.imageObservationMatches(session,prepared.refs,prepared.manifest))return null;
   if(prepared.manifest.some(m=>m.author_source_ids.includes(sessionId)))return null;
   return {session,user,assistant};
  };
  const first=checkSession(initial.session_id,prepared.prompt,initial.provider_request_id,initial.model);
  if(!first||prepared.unavailable)return false;
  if(d.provider_request_id!==initial.provider_request_id||d.model!==initial.model||d.session_id!==initial.session_id||initial.request_sha256!==host.hash(prepared.prompt))return false;
  if(d.image_observations&&host.hash(d.image_observations)!==host.hash(first.user.metadata.reference_preprocessing))return false;
  if(initial.status==='verified'){
   const side=await host.judge(first.assistant.content,reportContext,scope,{session:first.session},prepared,base);
   if(!ownSide||host.hash(side)!==host.hash(ownSide))return false;
  }else{
   let failed=false;
   try{await host.judge(first.assistant.content,reportContext,scope,{session:first.session},prepared,base);}catch{failed=true;}
   if(!failed)return false;
  }
  const recheck=dual.own.recheck;
  if(!consensus.questions.length){if(recheck)return false;return true;}
  if(!recheck)return consensus.rechecks===null||consensus.rechecks.primary===null;
  const text=sopDualRecheckPrompt(prepared.prefix,consensus.questions);
  if(recheck.request_sha256!==host.hash(text)||recheck.session_id===initial.session_id)return false;
  const second=checkSession(recheck.session_id,text,recheck.provider_request_id,recheck.model);
  if(!second)return false;
  if(recheck.status==='verified'){
   let answers:SopRecheckAnswer[];try{answers=parseSopRecheck(second.assistant.content,consensus.questions.map(q=>q.key));}catch{return false;}
   return host.hash(answers)===host.hash(consensus.rechecks?.primary??null);
  }
  return recheck.status==='known_failure'&&(consensus.rechecks?.primary??null)===null;
 }

 private async verifyGateway(context:StageContext,reportContext:StageContext,prepared:DualPrepared,scope:SopDualScope,base:string|null,d:any,dual:any,consensus:SopDualConsensus,ownSide:SopDualSide|null):Promise<boolean>{
  const host=this.host,initial=dual.own.initial;
  if(prepared.unavailable||d.session_id!==null)return false;
  const itemsOf=(text:string)=>omniMediaRequestSha(text,prepared.media.map(m=>({kind:m.kind,materialId:m.material_id,mime:m.mime,sha256:m.sha256})));
  const proofsOk=(call:any,text:string)=>{
   if(call.request_sha256!==itemsOf(text)||!Array.isArray(call.proofs)||call.proofs.length!==prepared.media.length||!/^[a-f0-9]{64}$/.test(String(call.response_sha256)))return false;
   try{
    call.proofs.forEach((proof:any,index:number)=>{
     const item=prepared.media[index]!;
     if(item.kind==='video')assertGatewayOmniVideoProof(proof);else if(item.kind==='audio')assertGatewayOmniAudioProof(proof);else assertGatewayOmniImageProof(proof);
     if(proof.material_id!==item.material_id||proof.source_sha256!==item.sha256||proof.mime!==item.mime||proof.request_sha256!==call.request_sha256||proof.response_sha256!==call.response_sha256||proof.model!==OMNI_REVIEW_MODEL)throw new Error('mismatch');
     if(item.kind==='video'){const facts=(call.measured??[]).find((f:any)=>f.material_id===item.material_id);if(!facts||facts.source_sha256!==item.sha256||facts.has_audio!==true||!NATIVE_AV_FACT_KEYS.every(key=>proof[key]===facts[key]))throw new Error('facts');}
    });
   }catch{return false;}
   return true;
  };
  const evidenceOf=(call:any)=>({gateway:{video_proofs:call.proofs.filter((p:any)=>p.schema==='acp-gateway-omni-video-observation-v1'),audio_proofs:call.proofs.filter((p:any)=>p.schema==='acp-gateway-omni-audio-observation-v1')}});
  if(d.provider_request_id!==gatewayProviderId(initial)||d.model!==(initial.returned_model??OMNI_REVIEW_MODEL))return false;
  if(initial.status==='known_failure'&&(!Array.isArray(initial.proofs)||!initial.proofs.length)){
   // The gateway answered with something that never became a proven review (invalid JSON, wrong model, missing content): only the request binding and the response hash can be checked. An incomplete pair is never rechecked.
   const hash=initial.response_sha256;
   return initial.request_sha256===itemsOf(prepared.prompt)&&(hash===null||hash===undefined||/^[a-f0-9]{64}$/.test(String(hash)))&&!dual.own.recheck&&consensus.questions.length===0;
  }
  if(!proofsOk(initial,prepared.prompt))return false;
  if(initial.status==='verified'){
   if(!ownSide||initial.value===undefined)return false;
   const side=await host.judge(JSON.stringify(initial.value),reportContext,scope,evidenceOf(initial),prepared,base);
   if(host.hash(side)!==host.hash(ownSide))return false;
  }else{
   let failed=false;
   try{await host.judge(JSON.stringify(initial.value??null),reportContext,scope,evidenceOf(initial),prepared,base);}catch{failed=true;}
   if(!failed)return false;
  }
  const recheck=dual.own.recheck;
  if(!consensus.questions.length){if(recheck)return false;return true;}
  if(!recheck)return consensus.rechecks===null||consensus.rechecks.cross===null;
  const text=sopDualRecheckPrompt(prepared.prefix,consensus.questions);
  if(!proofsOk(recheck,text))return false;
  if(recheck.status==='verified'){
   let answers:SopRecheckAnswer[];try{answers=parseSopRecheck(JSON.stringify(recheck.value),consensus.questions.map(q=>q.key));}catch{return false;}
   return host.hash(answers)===host.hash(consensus.rechecks?.cross??null);
  }
  return recheck.status==='known_failure'&&(consensus.rechecks?.cross??null)===null;
 }

 /**
  * Pair step for the receipts of one resolve() call: a dual receipt only counts with its peer (the other role, same scope, same consensus block, also verified). A receipt without a verified peer
  * stays source-verified but its decision is cannot_judge, so a single model's verdict can never pass a stage.
  */
 pair(results:Array<{index:number;verified:boolean;role:SopDualRole;scope:SopDualScope;consensusSha:string|null}>):Set<number>{
  const paired=new Set<number>();
  for(const r of results){
   if(!r.verified||!r.consensusSha)continue;
   const peer=results.find(o=>o!==r&&o.verified&&o.scope===r.scope&&o.role!==r.role&&o.consensusSha===r.consensusSha);
   if(peer)paired.add(r.index);
  }
  return paired;
 }
}
