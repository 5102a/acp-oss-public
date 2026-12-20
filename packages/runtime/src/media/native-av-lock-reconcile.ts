import {DatabaseSync} from 'node:sqlite';
import {existsSync,realpathSync,readFileSync} from 'node:fs';
import {isAbsolute,join,relative,resolve} from 'node:path';
import {createHash} from 'node:crypto';
import {PlatformError} from '@acp/contract';
import {OMP_ROUTE_UNAVAILABLE_MESSAGE,OMP_EMPTY_REPLY_MESSAGE,OMP_EMPTY_REPLY_CODE,ompClosedTurnWithoutReply,ompClosedThinkingLoopError} from '@acp/adapter-agent-omp';
import {OMNI_REVIEW_MODEL,OMNI_ALIGN_MODEL} from './omni-gateway-reviewer.ts';

const sha=(v:string)=>createHash('sha256').update(v).digest('hex');
const DUAL_WORKFLOW_ID='native-av-review-v2-dual-model';
/**
 * The primary (OMP) phase, found by name, plus every other phase. A dual-model review runs the Gemini and Qwen reviewers in parallel, so when the primary dies before reaching its model the Qwen phases may already be on record.
 * That is only acceptable for a dual-model run whose other phases are completed gateway calls (verified, or a settled degenerate attempt); they stay in the receipt as evidence and the run is closed failed, never approved.
 * A gateway call whose response arrived but was rejected (`response_received` plus a recorded cross-side phase error, e.g. an invalid verdict enum) is settled too.
 */
function splitPrimary(phases:any,workflowId:unknown,phaseErrors:unknown,proof:{root:string;projectId:unknown;route?:PrimaryRouteExpectation|null}):{primary:any;others:any[]}|null{
 if(!Array.isArray(phases)||phases.filter((p:any)=>p?.phase==='primary').length!==1)return null;
 const primary=phases.find((p:any)=>p?.phase==='primary'),others=phases.filter((p:any)=>p!==primary);
 const crossRejections=Array.isArray(phaseErrors)?phaseErrors.filter((e:any)=>e?.side==='cross'&&typeof e.error==='string'&&e.error).length:0;
 const rejected=others.filter((p:any)=>p?.status==='response_received');
 // The primary's own settled history: its first attempt, frozen as `primary_degenerate`, when OMP returned a closed turn without reply text and the single identical re-fetch followed. Settled only while that attempt's process intent proves exactly that (and at most one such attempt exists).
 const degenerateAttempt=(p:any)=>p?.phase==='primary_degenerate'&&p.route==='omp_native_cli'&&p.status==='degenerate_response'&&p.attempt===1&&p.error===OMP_EMPTY_REPLY_CODE&&provenClosedPrimaryIntent(proof.root,proof.projectId,p.session_id,false,proof.route)!==null;
 // A gateway-route entry never carries a primary name (primary reviewers run on the OMP route only), so a `primary_degenerate` can only be settled by the intent proof above.
 const settled=(p:any)=>degenerateAttempt(p)||p?.route==='local_gateway'&&!/^(recheck_)?primary/.test(String(p.phase))&&(['verified','degenerate_response'].includes(p.status)||p.status==='response_received'&&validSha(p.response_sha256)&&p.http_status===200);
 if(others.length&&!(workflowId===DUAL_WORKFLOW_ID&&others.every(settled)&&rejected.length<=crossRejections&&others.filter((p:any)=>p?.phase==='primary_degenerate').length<=1))return null;
 return {primary,others};
}
const EMPTY_REPLY_ERROR='Error: '+OMP_EMPTY_REPLY_MESSAGE;
/** Expected primary route for reconciling native AV process intents; configured via deployment env or explicit argument. */
export interface PrimaryRouteExpectation{provider:string;model:string;api:string}
function configuredPrimaryRoute(env:NodeJS.ProcessEnv=process.env):PrimaryRouteExpectation|null{
 const provider=env.ACP_NATIVE_AV_PRIMARY_PROVIDER?.trim(),model=env.ACP_NATIVE_AV_PRIMARY_MODEL?.trim(),api=env.ACP_NATIVE_AV_PRIMARY_API?.trim()||'openai-completions';
 return provider&&model?{provider,model,api}:null;
}
/**
 * The process intent of a closed primary turn without reply text, or the exact known thinking-loop error; null on any doubt.
 * The file is found like the adapter writes it (<data_root>/local-omp-process-receipts/<sha256(session_id)>.json) and is read only when its real location lies inside the data root.
 * The process must have exited 0 after a terminal agent_end, on the configured primary route, with stdout matching its recorded hash; the adapter's strict closed-turn checks decide the rest from stdout alone.
 */
function provenClosedPrimaryIntent(root:string,projectId:unknown,sessionId:unknown,thinkingLoopError=false,route?:PrimaryRouteExpectation|null):{process_receipt_sha256:string;process_id:number|null}|null{
 const primaryRoute=route??configuredPrimaryRoute();
 if(!primaryRoute||typeof sessionId!=='string'||!sessionId.startsWith('local_omp_sess_')||typeof projectId!=='string')return null;
 const path=join(root,'local-omp-process-receipts',sha(sessionId)+'.json');
 let raw:string;
 try{
  if(!existsSync(path))return null;
  const base=realpathSync(root),real=realpathSync(path),rel=relative(base,real);
  if(!rel||rel.startsWith('..')||isAbsolute(rel))return null;
  raw=readFileSync(real,'utf8');
 }catch{return null;}
 let p:any;try{p=JSON.parse(raw);}catch{return null;}
 const d=p?.execution_diagnostic;
 if(p?.schema!=='local-omp-process-receipt-v1'||p.adapter!=='omp_native_cli'||p.status!=='submission_unknown'||p.session_id!==sessionId||p.project_id!==projectId||p.exit_code!==0)return null;
 if(d?.terminal_close_observed!==true||d.last_event_type!=='agent_end'||d.code!==0||d.failure_reason!==null)return null;
 if(p.provider!==primaryRoute.provider||p.model!==primaryRoute.model||p.requested_selector!==primaryRoute.provider+'/'+primaryRoute.model||p.proxy_backend_routing_delegated!==true)return null;
 const closed=thinkingLoopError?ompClosedThinkingLoopError:ompClosedTurnWithoutReply;
 if(typeof p.stdout_jsonl!=='string'||sha(p.stdout_jsonl)!==p.stdout_sha256||!closed(p.stdout_jsonl,primaryRoute.provider,primaryRoute.model,primaryRoute.api))return null;
 return {process_receipt_sha256:sha(raw),process_id:Number.isSafeInteger(p.process_id)?p.process_id:null};
}
/** Close only a proven known failure: a pre-process lock collision or route check, or (native_av_primary_empty_reply) a primary turn the process intent proves ended complete and closed without any reply text. The exact closed thinking-loop error is also settled execution. Never approves or recovers an unproven model turn. */
export function reconcileNativeAVLock(raw:unknown,completedImageFailure=false){
 const input=raw as {data_root:string;node_run_id:string;expected_receipt_sha256:string};
 if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).some(k=>!['data_root','node_run_id','expected_receipt_sha256'].includes(k))||typeof input.data_root!=='string'||!input.data_root||typeof input.node_run_id!=='string'||!input.node_run_id.startsWith('node_run_')||typeof input.expected_receipt_sha256!=='string'||!/^[a-f0-9]{64}$/.test(input.expected_receipt_sha256))throw new PlatformError('VALIDATION_FAILED','锁冲突对账输入无效','提供data_root、node_run_id及expected_receipt_sha256。',422);
 const root=realpathSync(resolve(input.data_root)),dbPath=join(root,'acp.sqlite');
 if(!existsSync(dbPath))throw Error('Missing existing Runtime database');
 const db=new DatabaseSync(dbPath);db.exec('PRAGMA busy_timeout=5000');
 try{return completedImageFailure?reconcileNativeAVCompletedImageFailure(db,root,input.node_run_id,input.expected_receipt_sha256):reconcileNativeAVLockInStore(db,root,input.node_run_id,input.expected_receipt_sha256);}finally{db.close();}
}

/** A closed provider turn with rejected image proof is a failed review, never a passing review. */
export function reconcileNativeAVCompletedImageFailure(db:DatabaseSync,root:string,id:string,expected:string,primaryRoute?:PrimaryRouteExpectation){
 const deny=(s:string):never=>{throw new PlatformError('GRAPH_CONFLICT','不能对账已返回审查：'+s,'保留原回执，不重发未知任务。',409);};
 const route=primaryRoute??configuredPrimaryRoute();if(!route)return deny('未配置主审路由 ACP_NATIVE_AV_PRIMARY_PROVIDER / ACP_NATIVE_AV_PRIMARY_MODEL');
 db.exec('BEGIN IMMEDIATE');
 try{
  const row=db.prepare('SELECT * FROM graph_provider_tasks WHERE node_run_id=?').get(id) as any;
  const run=db.prepare('SELECT * FROM graph_node_runs WHERE node_run_id=?').get(id) as any;
  if(!row||row.provider!=='omp.native-av'||row.state!=='unknown'||row.external_task_id!==null||!run||run.status!=='failed'||sha(row.receipt_json)!==expected)deny('原运行或回执不匹配');
  const data=JSON.parse(row.receipt_json),split=splitPrimary(data.phases,row.workflow_id,[],{root,projectId:data.project_id,route}),phase=split?.primary;
  if(data.error!=='Error: OMP_NATIVE_IMAGE_UNSUPPORTED_TRANSFORM'||data.project_id!==run.project_id||data.node_id!==run.node_id||!split||phase.status!=='submission_unknown')deny('不属于已知图片证明错误');
  const folder=join(root,'local-omp-process-receipts');
  if(existsSync(join(folder,'native-state.lock')))deny('当前有审查占用锁');
  if(db.prepare("SELECT node_run_id FROM graph_provider_tasks WHERE provider='omp.native-av' AND state IN ('submitting','submitted') LIMIT 1").get())deny('有未完成审查');
  const stem=join(folder,sha(phase.session_id));
  const processBytes=readFileSync(stem+'.json','utf8'),p=JSON.parse(processBytes);
  if(p.session_id!==phase.session_id||p.project_id!==run.project_id||p.adapter!=='omp_native_cli'||p.exit_code!==0||p.execution_diagnostic?.terminal_close_observed!==true||p.execution_diagnostic?.last_event_type!=='agent_end'||typeof p.stdout_jsonl!=='string'||sha(p.stdout_jsonl)!==p.stdout_sha256)deny('缺少完整进程终态证明');
  const events=p.stdout_jsonl.trim().split(/\r?\n/).map((s:string)=>JSON.parse(s));
  const ends=events.filter((e:any)=>e.type==='message_end'&&e.message?.role==='assistant');
  if(events.at(-1)?.type!=='agent_end'||events.filter((e:any)=>e.type==='agent_end').length!==1||ends.length!==1)deny('turn未唯一闭合');
  const message=ends[0].message;
  if(message.stopReason!=='stop'||message.provider!==route.provider||message.model!==route.model||typeof message.responseId!=='string'||!message.responseId)deny('外部回复身份不符');
  const requestBytes=readFileSync(stem+'.media-request.json','utf8'),request=JSON.parse(requestBytes),response=JSON.parse(readFileSync(stem+'.media-response.json','utf8'));
  if(response.status!==200||response.request_receipt_sha256!==sha(requestBytes)||request.session_id!==phase.session_id||request.project_id!==run.project_id||request.hook_contract!=='synchronous_in_place_payload_v2'||!request.video?.some((v:any)=>v.material_id===data.candidate_material_id&&v.source_sha256===data.candidate_sha256))deny('请求响应或原片映射不符');
  const proof={kind:'completed_turn_rejected_image_observation',reconciled_at:new Date().toISOString(),previous_receipt_sha256:expected,process_receipt_sha256:sha(processBytes),session_id:phase.session_id,provider_request_id:message.responseId,external_submission:true,response_completed:true,image_proof_accepted:false,media_verdict_approved:false,...(split!.others.length?{other_phases:split!.others.map((p:any)=>({phase:p.phase,status:p.status}))}:{})};
  const updated=JSON.stringify({...data,completed_failure_reconciliation:proof,automatic_resubmit_allowed:true});
  const changed=db.prepare("UPDATE graph_provider_tasks SET state='failed',receipt_json=?,updated_at=? WHERE node_run_id=? AND state='unknown' AND receipt_json=?").run(updated,proof.reconciled_at,id,row.receipt_json);if(changed.changes!==1)deny('原回执并发变化');
  db.exec('COMMIT');return {node_run_id:id,state:'failed',reason:'completed_response_rejected_image_proof',proof,new_submission_created:false};
 }catch(error){db.exec('ROLLBACK');throw error;}
}
export function reconcileNativeAVLockInStore(db:DatabaseSync,root:string,id:string,expected:string,primaryRoute?:PrimaryRouteExpectation){
 const deny=(reason:string):never=>{throw new PlatformError('GRAPH_CONFLICT','不能关闭未知音画审查：'+reason,'保留原会话和回执；不重提模型任务。',409);};
 const route=primaryRoute??configuredPrimaryRoute();
 db.exec('BEGIN IMMEDIATE');
 try{
  const row=db.prepare('SELECT * FROM graph_provider_tasks WHERE node_run_id=?').get(id) as any;
  const run=db.prepare('SELECT * FROM graph_node_runs WHERE node_run_id=?').get(id) as any;
  if(!row||row.provider!=='omp.native-av'||row.state!=='unknown'||row.external_task_id!==null||!run||run.status!=='failed')deny('运行不是可证明的锁前失败');
  if(sha(row.receipt_json)!==expected)deny('回执已变化');
  const data=JSON.parse(row.receipt_json),split=splitPrimary(data.phases,row.workflow_id,data.phase_errors,{root,projectId:run.project_id,route}),phases=data.phases;
  if(data.project_id!==run.project_id||data.node_id!==run.node_id||!split||split.primary.status!=='submission_unknown'||split.primary.provider_request_id||split.primary.proof)deny('已有外部执行证据或阶段不符');
  const sessionId=split!.primary.session_id;
  if(typeof sessionId!=='string'||!sessionId.startsWith('local_omp_sess_'))deny('会话无效');
  const processRoot=join(root,'local-omp-process-receipts'),lock=join(processRoot,'native-state.lock');
  const err=String(data.error??'');
  // Only known pre-adapter failures can close without a process intent; all session and other-phase evidence stays mandatory.
  const lockCollision=err.startsWith('Error: EEXIST: file already exists, open ')&&err.endsWith("'"+lock+"'");
  const routeUnavailable=err==='PlatformError: '+OMP_ROUTE_UNAVAILABLE_MESSAGE&&Array.isArray(data.phase_errors)&&data.phase_errors.some((e:any)=>e?.side==='primary'&&e.error===err);
  const inputRejected=err==='PlatformError: 完整原视频超过受管输入容量';
  // A third known failure happens after the model turn: OMP returned a complete closed turn whose assistant message holds only thinking (adapter message OMP缺完整回复). Both the receipt and the process intent must say exactly that.
  const primaryErrors=Array.isArray(data.phase_errors)?data.phase_errors.filter((e:any)=>e?.side==='primary'):[];
  const emptyReply=err===EMPTY_REPLY_ERROR&&primaryErrors.length===1&&primaryErrors[0].error===EMPTY_REPLY_ERROR;
  const thinkingLoop=err==='Error: OMP实际路由/终态不匹配'&&primaryErrors.length===1&&primaryErrors[0].error===err;
  if(!lockCollision&&!routeUnavailable&&!inputRejected&&!emptyReply&&!thinkingLoop)deny('不是已知的进程启动前错误');
  if(existsSync(lock))deny('当前仍有审查占用锁');
  let emptyProof:ReturnType<typeof provenClosedPrimaryIntent>=null;
  const priorPrimary=split!.others.find((p:any)=>p?.phase==='primary_degenerate');
  if(emptyReply||thinkingLoop){
   if(!route)deny('未配置主审路由 ACP_NATIVE_AV_PRIMARY_PROVIDER / ACP_NATIVE_AV_PRIMARY_MODEL');
   emptyProof=provenClosedPrimaryIntent(root,run.project_id,sessionId,thinkingLoop,route);
   if(!emptyProof)deny('进程intent不能证明是闭合的无回复turn');
   // A frozen first attempt means this primary is the single re-fetch (attempt 2) in its own new session; without one there was no re-fetch.
   if(Boolean(priorPrimary)!==(split!.primary.attempt===2)||(priorPrimary&&priorPrimary.session_id===sessionId))deny('主审重取记录不一致');
  }else if(existsSync(join(processRoot,sha(sessionId)+'.json')))deny('已有模型提交intent');
  const s=db.prepare('SELECT session_json FROM agent_sessions WHERE session_id=? AND project_id=?').get(sessionId,run.project_id) as any;
  if(!s)deny('缺少原会话');
  const session=JSON.parse(s.session_json);
  if(!Array.isArray(session.messages)||session.messages.length!==0||session.execution_mode!=='real_model')deny('原会话已有消息或不是实际会话');
  const active=db.prepare("SELECT node_run_id FROM graph_provider_tasks WHERE provider='omp.native-av' AND state IN ('submitting','submitted') AND node_run_id<>? LIMIT 1").get(id);
  if(active)deny('仍有未完成音画审查');
  // Preserve the original error and phases; only classify this known outcome.
  const otherPhases=split!.others.map((p:any)=>({phase:p.phase,status:p.status}));
  const proof=emptyProof
   ?{kind:thinkingLoop?'native_av_primary_thinking_loop':'native_av_primary_empty_reply',reconciled_at:new Date().toISOString(),previous_state:'unknown',previous_receipt_sha256:expected,session_id:sessionId,session_messages:0,process_intent_exists:true,process_receipt_sha256:emptyProof.process_receipt_sha256,process_id:emptyProof.process_id,provider:route!.provider,model:route!.model,api:route!.api,external_submission:true,primary_external_submission:true,response_completed:true,reply_text_present:false,...(priorPrimary?{prior_empty_reply_attempts:1,prior_session_id:priorPrimary.session_id}:{}),...(split!.others.length?{other_phases:otherPhases}:{}),media_verdict_approved:false}
   :{kind:lockCollision?'native_av_pre_submit_lock_collision':inputRejected?'native_av_pre_submit_input_rejected':'native_av_pre_submit_route_unavailable',reconciled_at:new Date().toISOString(),previous_state:'unknown',previous_receipt_sha256:expected,session_id:sessionId,session_messages:0,process_intent_exists:false,external_submission:split!.others.length>0,...(split!.others.length?{primary_external_submission:Boolean(priorPrimary),other_phases:otherPhases}:{}),media_verdict_approved:false};
  const updated=JSON.stringify({...data,[emptyProof?'empty_reply_reconciliation':'pre_submit_reconciliation']:proof,automatic_resubmit_allowed:true});
  const changed=db.prepare("UPDATE graph_provider_tasks SET state='failed',receipt_json=?,updated_at=? WHERE node_run_id=? AND state='unknown' AND receipt_json=?").run(updated,proof.reconciled_at,id,row.receipt_json);
  if(changed.changes!==1)deny('回执并发变化');
  db.exec('COMMIT');return {node_run_id:id,state:'failed',reason:thinkingLoop?'closed_thinking_loop_error':emptyProof?'closed_turn_without_reply_text':'confirmed_no_external_submission',proof,new_submission_created:false};
 }catch(error){db.exec('ROLLBACK');throw error;}
}

const validSha=(v:unknown):v is string=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const GATEWAY_WINDOW_SLACK_MS=5000;
/** Close a dual-model gateway call that finished at the gateway while the Runtime lost its response. The review stays failed and resubmittable; it is never approved.
 * Only receipts from the legacy local gateway (route local_gateway) can be closed this way, so the archived request log must be passed as gateway_log. */
export function reconcileNativeAVGatewayResponseLost(raw:unknown){
 const input=raw as {data_root:string;node_run_id:string;expected_receipt_sha256:string;gateway_log?:string};
 if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).some(k=>!['data_root','node_run_id','expected_receipt_sha256','gateway_log'].includes(k))||typeof input.data_root!=='string'||!input.data_root||typeof input.node_run_id!=='string'||!input.node_run_id.startsWith('node_run_')||!validSha(input.expected_receipt_sha256)||(input.gateway_log!==undefined&&(typeof input.gateway_log!=='string'||!input.gateway_log)))throw new PlatformError('VALIDATION_FAILED','网关响应丢失对账输入无效','提供data_root、node_run_id、expected_receipt_sha256及gateway_log。',422);
 if(!input.gateway_log)throw new PlatformError('VALIDATION_FAILED','缺少网关请求日志路径','本地网关已移除：在输入中提供归档的 request-budgets.jsonl 路径（gateway_log）。',422);
 const logPath=resolve(input.gateway_log);
 const root=realpathSync(resolve(input.data_root)),dbPath=join(root,'acp.sqlite');
 if(!existsSync(dbPath))throw Error('Missing existing Runtime database');
 const db=new DatabaseSync(dbPath);db.exec('PRAGMA busy_timeout=5000');
 try{return reconcileNativeAVGatewayResponseLostInStore(db,input.node_run_id,input.expected_receipt_sha256,logPath);}finally{db.close();}
}

export function reconcileNativeAVGatewayResponseLostInStore(db:DatabaseSync,id:string,expected:string,logPath:string){
 const deny=(reason:string):never=>{throw new PlatformError('GRAPH_CONFLICT','不能对账网关响应丢失：'+reason,'保留原回执，不重发未知任务。',409);};
 db.exec('BEGIN IMMEDIATE');
 try{
  const row=db.prepare('SELECT * FROM graph_provider_tasks WHERE node_run_id=?').get(id) as any;
  const run=db.prepare('SELECT * FROM graph_node_runs WHERE node_run_id=?').get(id) as any;
  if(!row||row.provider!=='omp.native-av'||row.state!=='unknown'||row.external_task_id!==null||!run||run.status!=='failed')deny('运行不是可证明的未知网关调用');
  if(sha(row.receipt_json)!==expected)deny('回执已变化');
  if(row.workflow_id!=='native-av-review-v2-dual-model')deny('不是双模型音画审查');
  const data=JSON.parse(row.receipt_json),phases=data.phases;
  if(data.project_id!==run.project_id||data.node_id!==run.node_id||!Array.isArray(phases))deny('回执与运行不匹配');
  // Order-independent: the dual-model reviewers run in parallel, so the unknown phase can sit anywhere in the list. Exactly one phase may be open and every other phase must be settled.
  const open=phases.filter((p:any)=>p?.status==='submission_unknown'),phase=open[0],at=phases.indexOf(phase);
  // A degenerate first reply is archived as `<phase>_degenerate` (attempt 1) right before its identical retry (attempt 2); such a pair is settled history, not an open phase.
  const retried=(p:any,i:number)=>p?.status==='degenerate_response'&&p.route==='local_gateway'&&p.attempt===1&&phases[i+1]?.attempt===2&&phases[i+1].phase+'_degenerate'===p.phase&&phases[i+1].request_sha256===p.request_sha256;
  // OMNI_ALIGN_MODEL is accepted for receipts of earlier runs (acp-native-av-review-v3), whose Gemini text aligner went through this gateway.
  if(open.length!==1||phase.route!=='local_gateway'||!validSha(phase.request_sha256)||![OMNI_REVIEW_MODEL,OMNI_ALIGN_MODEL].includes(phase.model)||!phases.every((p:any,i:number)=>i===at||p?.status==='verified'||retried(p,i)))deny('未知阶段不是已知的网关调用');
  const prior=retried(phases[at-1],at-1)?1:0;
  if(!String(data.error).includes('OMNI_GATEWAY_REQUEST_FAILED'))deny('不是网关请求失败');
  if(db.prepare("SELECT node_run_id FROM graph_provider_tasks WHERE provider='omp.native-av' AND state IN ('submitting','submitted') AND node_run_id<>? LIMIT 1").get(id))deny('仍有未完成音画审查');
  if(!existsSync(logPath))deny('缺少网关请求日志');
  const records:Array<{line:string;r:any}>=[];
  for(const line of readFileSync(logPath,'utf8').split(/\r?\n/)){
   if(!line.trim())continue;let r:any;
   try{r=JSON.parse(line);}catch{continue;}
   if(r&&typeof r==='object'&&!Array.isArray(r))records.push({line,r});
  }
  let kind:'gateway_request_hash_match'|'gateway_time_window_match',hit:{line:string;r:any};
  // A call belongs to this run when its computed start (finish `time` minus `elapsed_seconds`) lies in the run window.
  const lo=Date.parse(run.created_at)-GATEWAY_WINDOW_SLACK_MS,hi=Date.parse(run.finished_at)+GATEWAY_WINDOW_SLACK_MS;
  if(!Number.isFinite(lo)||!Number.isFinite(hi))deny('运行起止时间无效');
  const span=(r:any)=>{const end=typeof r.time==='string'?Date.parse(r.time):NaN;return typeof r.elapsed_seconds==='number'&&Number.isFinite(end)&&r.elapsed_seconds>=0?{start:end-r.elapsed_seconds*1000,end}:null;};
  // The hash covers only the request body, so re-reviewing the same clip repeats it: same-hash lines that started outside this run's window are history and never count.
  // The retry reuses the correlation hash, so the log holds one line per attempt of this phase: the degenerate first reply, then the lost retry (the later line).
  const exact=records.filter(x=>{const t=span(x.r);return x.r.acp_request_sha256===phase.request_sha256&&!!t&&t.start>=lo&&t.start<=hi;});
  if(exact.length>1+prior)deny('网关日志中有多条相同请求哈希');
  if(prior&&exact.length<1+prior)deny('网关日志缺少重试请求的记录');
  if(exact.length===1+prior){kind='gateway_request_hash_match';hit=exact.at(-1)!;}
  else{
   // Older gateway lines carry no request hash; the weaker match is allowed only while no line in the run window has one.
   if(records.some(x=>{const t=span(x.r);return x.r.acp_request_sha256!==undefined&&x.r.acp_request_sha256!==null&&t&&t.start<=hi&&t.end>=lo;}))deny('运行时间窗内网关日志已带请求哈希，不能用时间窗推断');
   // Every earlier same-model gateway entry (verified phases and `*_degenerate` attempts) already made one call in this window; the lost call is the one after them. A degenerate retry never gets here (the hash rule above decides it), so nothing is counted twice.
   const earlier=phases.filter((p:any,i:number)=>i!==at&&p?.route==='local_gateway'&&p.model===phase.model).length;
   const near=records.filter(x=>{const t=span(x.r);return typeof x.r.path==='string'&&x.r.path.endsWith('/chat/completions')&&Array.isArray(x.r.attempts)&&x.r.attempts[0]?.model===phase.model&&t&&t.start>=lo&&t.start<=hi;}).map(x=>({...x,start:span(x.r)!.start})).sort((a,b)=>a.start-b.start);
   if(!near.length)deny('网关日志中没有匹配记录');
   if(near.length>earlier+1)deny('时间窗内有多条候选网关记录');
   if(near.length<earlier+1)deny('时间窗内候选网关记录少于同模型已完成阶段加当前阶段，可能是复用了前一阶段的调用');
   kind='gateway_time_window_match';hit=near.at(-1)!;
  }
  const r=hit.r;
  const proof={kind,evidence_strength:kind==='gateway_request_hash_match'?'request_hash':'time_window_weak',reconciled_at:new Date().toISOString(),previous_state:'unknown',previous_receipt_sha256:expected,phase:phase.phase,...(prior?{prior_degenerate_attempts:prior}:{}),model:phase.model,request_sha256:phase.request_sha256,gateway_log:logPath,gateway_log_line_sha256:sha(hit.line),gateway_request_id:r.request_id??null,gateway_outcome:r.outcome??null,gateway_http_status:r.http_status??null,gateway_elapsed_seconds:r.elapsed_seconds??null,gateway_finish_time:r.time??null,response_completed:r.outcome==='completed'&&r.http_status===200,external_submission:true,response_lost:true,media_verdict_approved:false};
  // Keep the original phases and error; only classify the proven lost-response outcome.
  const updated=JSON.stringify({...data,gateway_response_lost_reconciliation:proof,automatic_resubmit_allowed:true});
  const changed=db.prepare("UPDATE graph_provider_tasks SET state='failed',receipt_json=?,updated_at=? WHERE node_run_id=? AND state='unknown' AND receipt_json=?").run(updated,proof.reconciled_at,id,row.receipt_json);
  if(changed.changes!==1)deny('回执并发变化');
  db.exec('COMMIT');return {node_run_id:id,state:'failed',reason:'gateway_response_lost_after_external_submission',proof,new_submission_created:false};
 }catch(error){db.exec('ROLLBACK');throw error;}
}
