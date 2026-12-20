import {createHash} from 'node:crypto';
import {NativeAVJudgment, NativeAVRubricJudgment, NATIVE_AV_CHECKS, PORTRAIT_RUBRIC_VERSION, PORTRAIT_DIMENSIONS, PORTRAIT_ANCHORS,scorePortraitRatings} from '@acp/contract';
import {PlatformError, type GraphNode, type AgentMentionRef, type DualAlignedItem, type DualRecheckQuestion, type DualResolvedItem, type DualReviewItem, type DualReviewTier, type DualReviewWindow} from '@acp/contract';
import {assertNativeVideoObservationProof,NATIVE_VIDEO_MAX_SOURCE_BYTES,OMP_EMPTY_REPLY_CODE} from '@acp/adapter-agent-omp';
import type {RuntimeService} from '../store.ts';
import type {SubjectService} from '../assets/subject-service.ts';
import type {JudgeAgentRoute} from '../execution/agent-nodes.ts';
import type {PortMaterial} from '../execution/node-execution.ts';
import {resolveSubjectSnapshot} from '../assets/subject-profile.ts';
import {ProviderTaskReceipts} from '../execution/provider-task-receipts.ts';
import {verifyNativeOmpAuthorReceipt} from '../sop/omp-author.ts';
import {assertGatewayOmniVideoProof,omniReceiptText,OMNI_REVIEW_MODEL,type OmniGatewayHooks} from './omni-gateway-reviewer.ts';
import {alignDual,buildDualConsensusRecord,recheckQuestions,resolveDual} from '../review/dual-model-consensus.ts';
import {measureNativeAVVideo,NATIVE_AV_FACT_KEYS,type NativeAVMeasure,type NativeAVMeasuredFacts} from './native-av-facts.ts';

const sha=(b:Buffer|string)=>createHash('sha256').update(b).digest('hex');
function fail(message:string):never{throw new PlatformError('GRAPH_INVALID',message,'保留原会话和回执，先核对原任务；不要用抽帧或转写替代，也不要重复提交未知任务。',422);}

type AVCheck=typeof NATIVE_AV_CHECKS[number];
type AVResult='pass'|'fail'|'cannot_judge';
type AVRecheck={check:AVCheck;result:AVResult;evidence:string};
function validateNativeAVProof(proof:any,expected:{material_id:string;sha256:string}){
  if(proof?.source==='local_gateway'||proof?.schema==='acp-gateway-omni-video-observation-v1'){
    assertGatewayOmniVideoProof(proof);
    if(proof.material_id!==expected.material_id||proof.source_sha256!==expected.sha256)fail('NATIVE_AV_GATEWAY_SOURCE_MISMATCH');
  }else{
    assertNativeVideoObservationProof(proof);
    if(proof.material_id!==expected.material_id||proof.source_sha256!==expected.sha256||proof.full_source_payload!==true||proof.hook_contract!=='synchronous_in_place_payload_v2'||!proof.has_audio||!(/^[a-f0-9]{64}$/).test(proof.wire_payload_sha256??''))fail('NATIVE_AV_FULL_ORIGINAL_AUDIO_VIDEO_PROOF_MISSING');
  }
}
function exactAVObject(raw:unknown,keys:string[],code:string):Record<string,any>{
  if(!raw||typeof raw!=='object'||Array.isArray(raw)||Object.keys(raw).length!==keys.length||!keys.every(k=>Object.hasOwn(raw,k)))fail(code);
  return raw as Record<string,any>;
}
const avText=(value:unknown):value is string=>typeof value==='string'&&Boolean(value.trim());
export function validateAVRechecks(raw:unknown,checks:AVCheck[]):AVRecheck[]{
  const code='NATIVE_AV_RECHECK_INVALID',value=exactAVObject(Array.isArray(raw)?{rechecks:raw}:raw,['rechecks'],code),seen=new Set<AVCheck>();
  if(!Array.isArray(value.rechecks))fail(code);
  for(const rawRecheck of value.rechecks){
    const r=exactAVObject(rawRecheck,['check','result','evidence'],code);
    if(!checks.includes(r.check)||seen.has(r.check)||!['pass','fail','cannot_judge'].includes(r.result)||!avText(r.evidence))fail(code);
    seen.add(r.check);
  }
  if(seen.size!==checks.length)fail(code);
  return value.rechecks as AVRecheck[];
}
/** Provider proof comes from the Runtime-owned session, never from the model JSON. */
export function validateNativeAVJudgment(raw:unknown,proof:any,expected:{material_id:string;sha256:string;has_identity_reference:boolean;rubric?:typeof PORTRAIT_RUBRIC_VERSION}){
  validateNativeAVProof(proof,expected);
  const parsed=expected.rubric?NativeAVRubricJudgment.parse(raw):NativeAVJudgment.parse(raw);
  const result='ratings' in parsed?{...parsed,...scorePortraitRatings(parsed.ratings,proof.duration_sec)}:parsed;
  if(result.candidate_sha256!==expected.sha256)fail('NATIVE_AV_REPORT_SOURCE_MISMATCH');
  let covered=0;const tolerance=1/proof.source_fps;
  for(const w of [...result.observations].sort((a,b)=>a.start_sec-b.start_sec)){
    if(w.end_sec<=w.start_sec||w.end_sec>proof.duration_sec+tolerance||w.start_sec>covered+tolerance)fail('NATIVE_AV_OBSERVATION_COVERAGE_GAP');
    covered=Math.max(covered,w.end_sec);
  }
  if(covered<proof.duration_sec-tolerance)fail('NATIVE_AV_OBSERVATION_TAIL_MISSING');
  if(!expected.has_identity_reference&&result.checks.identity.result==='pass')fail('NATIVE_AV_IDENTITY_WITHOUT_REFERENCE');
  // A model cannot hide a failed or unknown check behind a passing headline.
  const states=Object.values(result.checks).map(c=>c.result);
  if(states.includes('fail'))result.verdict='fail';
  else if(states.includes('cannot_judge')&&result.verdict!=='fail')result.verdict='cannot_judge';
  if(result.score===null&&result.verdict!=='fail')result.verdict='cannot_judge';
  return result;
}

// Neutral per-check rubric text used in recheck questions. Fixed program text: it never names a model and never carries anyone's evidence.
const CHECK_DEFINITIONS:Record<AVCheck,string>={
  identity:'人物身份：画面中人物的脸部与发型是否与固定人物参考一致；没有参考时只能 cannot_judge。',
  costume:'衣装造型：服装、配饰与整体造型是否与参考及前后画面一致，有无突变。',
  action:'动作表现：人物动作是否自然连贯，有无僵硬、抽搐或肢体错位。',
  hands_props:'手与道具：手指数量与形态是否正常，手与道具的接触和物理关系是否合理。',
  continuity:'连续性：主体、场景、光线与构图在时间上是否连续，有无跳变、闪烁或漂移。',
  framing:'构图：取景、主体位置、画幅与裁切是否合适，主体有无被不当裁掉。',
  audio_quality:'音质：原音轨是否清晰干净，有无爆音、底噪、削波、断续或突兀噪声。',
  audio_content:'音频内容：原音轨实际听到的内容（环境声、人声、台词、音乐）是否符合验收标准，有无不该出现的声音。',
  av_sync:'声画同步：可感知的声音与画面动作、口型是否对应；有演唱画面时还须核对原曲演唱设定与演唱角色，女声误配男性演唱或反过来是重大失败（叙事角色不受此限制，不仅凭音高推断身份）；这是粗粒度观感，不证明逐帧或音素精确同步。',
};
const TIER_OF:Record<AVResult,DualReviewTier>={pass:'ok',fail:'major',cannot_judge:'cannot_judge'};
export const NATIVE_AV_FOCUS_PAD_SEC=3;
export const NATIVE_AV_DUAL_MODE='gemini_qwen_parallel_consensus_v1' as const;
export const NATIVE_AV_REPORT_V4='acp-native-av-review-v4' as const;
const PHASE_RANK:Record<string,number>={primary:0,cross:1,recheck_primary:2,recheck_cross:3};
/** Canonical report order (primary, cross, recheck_primary, recheck_cross; a `_degenerate` attempt stays right before its retry). Parallel execution makes insertion order timing-dependent, readers look phases up by name. */
const canonicalPhases=(phases:Array<Record<string,any>>)=>phases.map((p,i)=>({p,i})).sort((a,b)=>(PHASE_RANK[String(a.p.phase).replace(/_degenerate$/,'')]??9)-(PHASE_RANK[String(b.p.phase).replace(/_degenerate$/,'')]??9)||a.i-b.i).map(x=>x.p);
const cleanWindows=(raw:Array<{start_sec:number;end_sec:number}>|undefined):DualReviewWindow[]=>(raw??[]).filter(w=>Number.isFinite(w.start_sec)&&Number.isFinite(w.end_sec)&&w.start_sec<=w.end_sec).map(w=>[w.start_sec,w.end_sec] as DualReviewWindow);

/** Both reviewers receive this exact text. The Runtime-measured duration/coverage line is part of it, so neither side has an informational edge. */
function nativeAVPrompt(candidateId:string,hash:string,references:Array<{material_id:string;sha256:string}>,criteria:string,rubric:unknown,measured:NativeAVMeasuredFacts){
  const d=measured.duration_sec;
  return [`你是独立完整音画审查员，请实看完整原 MP4 并实听它的完整原音轨；不能用参考照片、提示词、抽帧或 ASR 推断成片。`,
    `候选素材 ${candidateId}，SHA256=${hash}。人物参考=${JSON.stringify(references)}。验收标准：${criteria}`,
    '检查人物身份、衣装、动作、手和道具、连续性、构图、音质、音频内容及声画观感。没有参考时 identity 必须 cannot_judge。无对白时 heard_dialogue 为 []，如听到人声则如实记录。音轨不存在或不能观察时不能 pass。粗粒度视听不证明逐帧或音素精确同步。',
    `只输出一个完整 JSON 对象，字段：candidate_sha256、${rubric?'rubric_version:"portrait-v1"、ratings（下述六项）':'score(0–100)'}、verdict(pass/review/fail/cannot_judge)、summary(中文)、observations([{start_sec,end_sec,visual,audio}，连续覆盖完整实测时长；声画证据必须具体)、heard_dialogue(实听台词字符串数组)、checks(以检查名为键的 JSON 对象，不是数组：{${NATIVE_AV_CHECKS.map(k=>`"${k}":{…}`).join(',')}}，键精确为这 ${NATIVE_AV_CHECKS.length} 个，每个值为{result:pass/fail/cannot_judge,evidence:中文实际证据,windows:[{start_sec,end_sec}]}；result 只能是 pass、fail、cannot_judge 三者之一，不能写 review；review 只用于顶层 verdict；result 为 fail 或 cannot_judge 时 windows 必须给出该证据对应的时间窗（秒），证据贯穿全片则写 []，pass 时可省略 windows)、temporal_precision:"unknown_temporal_precision"、all_frames_observed:false。任何无法观察如实 cannot_judge，禁止补造 pass。`,
    `实测完整时长=${d}秒（${measured.frames}帧，${measured.source_fps}fps）。observations 必须从 0 秒连续覆盖到 ${d} 秒，相邻窗口首尾相接，最后一个窗口的 end_sec 写 ${d}。`,
    `时间窗必须满足 0 ≤ start_sec < end_sec ≤ ${d}，以视频实际播放位置为准。合并相近镜头的观察，最多 12 段，每段 visual 和 audio 各不超过 60 字；具体缺陷的时间写在 checks.windows，不逐镜重复叙述。保持完整覆盖和原验收标准，无法判断仍写 cannot_judge。`,
    ...(rubric?[`固定评分规则=${JSON.stringify(rubric)}。ratings必须精确包含${Object.keys(PORTRAIT_DIMENSIONS).join(',')}六个键，每项严格为{rating:0至5整数或null,start_sec:实际开始秒,end_sec:实际结束秒,evidence:实际声画证据,shortfall:未得满档的具体原因,improvement:针对该原因的改进建议}。每项都须给合法时间窗；rating低于5或为null时shortfall和improvement必须非空。rating=5时shortfall可写“无”，不得为了凑分编造缺陷。不得输出总分score，程序按权重计算。verdict依据基础九项检查判定，创作分数独立呈现。不要猜测版本或优化意图，按同一标准评判。`]:[])].join('\n\n');
}
/** Neutral recheck prompt, identical for both reviewers: the checks in question with their fixed rubric text and focus windows only. It carries no tier, evidence, claim, model name or authorship of any earlier judgment. */
function recheckPrompt(candidateId:string,hash:string,references:Array<{material_id:string;sha256:string}>,criteria:string,rubric:unknown,measured:NativeAVMeasuredFacts,questions:DualRecheckQuestion[],checks:AVCheck[]){
  return ['请独立复核指定检查，重新实看完整原 MP4 并实听完整原音轨及固定人物参考；不裁剪、不抽帧、不降采样，只依据实际观察判断。',
    `候选素材 ${candidateId}，SHA256=${hash}。人物参考=${JSON.stringify(references)}。验收标准：${criteria}。${rubric?`固定评分规则=${JSON.stringify(rubric)}。`:''}`,
    `实测完整时长=${measured.duration_sec}秒（${measured.frames}帧，${measured.source_fps}fps）。`,
    `逐项问题：\n${questions.map((q,i)=>`${i+1}. ${q.question}`).join('\n')}`,
    `只输出严格 JSON {"rechecks":[{"check":"检查名","result":"pass或fail或cannot_judge","evidence":"非空实际声画证据"}]}。根对象及各项字段必须精确，不得增加字段；检查集合精确为 ${JSON.stringify(checks)}，每项唯一，不得遗漏。无法观察如实 cannot_judge；粗粒度观感不证明逐帧或音素同步。`].join('\n\n');
}
/**
 * One neutral question per non-common check, built from the fixed rubric table above, the check name and the padded union of both sides' windows (a check neither side localized is asked about the whole clip).
 * The question is a pure function of the check key: it never depends on either reviewer's tier, evidence or windows' authorship. The aligned copies handed to recheckQuestions carry blanked evidence, so its echo guard
 * cannot trip on a coincidental substring of the fixed rubric text; the model-name guard stays active.
 */
function neutralQuestions(aligned:DualAlignedItem[],durationSec:number):DualRecheckQuestion[]{
  const asked=aligned.map(item=>{
    const windows=[...item.gemini.windows,...item.qwen.windows].length?null:[[0,durationSec] as DualReviewWindow];
    return {...item,gemini:{...item.gemini,evidence:'',...(windows?{windows}:{})},qwen:{...item.qwen,evidence:''}};
  });
  return recheckQuestions(asked,key=>`请独立复核检查项「${key}」。${CHECK_DEFINITIONS[key as AVCheck]}`,durationSec,NATIVE_AV_FOCUS_PAD_SEC);
}
const finalOf=(item:DualResolvedItem):AVResult|'unresolved'=>{
  if(item.status!=='disputed')return item.final_tier==='ok'||item.final_tier==='not_applicable'?'pass':'fail';
  // Agreed cannot_judge (initially, or after the recheck) is a settled "cannot judge"; every other dispute is unresolved.
  const tier=(side:DualResolvedItem['gemini'])=>side.recheck?.tier??side.initial.tier;
  return item.reason==='cannot_judge'&&tier(item.gemini)==='cannot_judge'&&tier(item.qwen)==='cannot_judge'?'cannot_judge':'unresolved';
};

async function executeDualNativeAVReview(runtime:RuntimeService,route:JudgeAgentRoute,projectId:string,node:GraphNode,candidate:PortMaterial,hash:string,references:Array<{material_id:string;sha256:string}>,refs:AgentMentionRef[],criteria:string,request:Record<string,any>,receipts:ProviderTaskReceipts,runId:string,measured:NativeAVMeasuredFacts){
  const omni=route.omni!,rubric=request.rubric,phases:Array<Record<string,any>>=[],phaseErrors:Array<Record<string,string>>=[];
  const expected={material_id:candidate.material_id,sha256:hash,has_identity_reference:references.length>0,...(rubric?{rubric:PORTRAIT_RUBRIC_VERSION}:{})};
  // Both reviewers run at the same time and share `phases`. receipts.record is a synchronous full-snapshot write and JS is single-threaded, so concurrent save() calls cannot lose each other's updates.
  const save=()=>receipts.record(runId,'submitted',{phases});
  const gatewayReferences=()=>references.map(ref=>{
    const material=runtime.getMaterialV2(ref.material_id),content=runtime.readMaterialV2Bytes(ref.material_id);
    if(material.sha256!==ref.sha256||sha(content.bytes)!==ref.sha256||!['image/png','image/jpeg','image/webp'].includes(material.mime_type))fail('NATIVE_AV_IDENTITY_REFERENCE_INVALID');
    return {sha256:ref.sha256,mime:material.mime_type,bytes:content.bytes};
  });
  // `entry` is always the latest attempt. OmniGatewayReviewer grants one identical retry after a degenerate 2xx reply (content ''/'[]'/'{}'): the first attempt is frozen as its own `<phase>_degenerate` entry (attempt 1, keeping hashes, raw response and http status) and `entry` restarts as attempt 2 under the real phase name. Exactly one entry per real name keeps report building, dualReviewPhases and the gateway-lost reconcile lookups correct; the splice is by identity, so it stays right while the other reviewer appends entries.
  const hooksFor=(entry:Record<string,any>):OmniGatewayHooks=>({
    beforeUpload(){entry.status='submission_unknown';entry.upload_intent=true;save();},
    beforeRequest(info){Object.assign(entry,info,{status:'submission_unknown'});save();},
    onResponse({status,...info}){Object.assign(entry,info,{http_status:status,status:'response_received'});save();},
    retryDegenerate(){
      phases.splice(phases.indexOf(entry),0,{...entry,phase:entry.phase+'_degenerate',attempt:1,status:'degenerate_response'});
      for(const key of ['http_status','raw_response','upload_intent'])delete entry[key];
      Object.assign(entry,{attempt:2,status:'submission_unknown',response_sha256:null,request_id:null});save();return true;
    },
  });
  const sameMeasured=(proof:any)=>NATIVE_AV_FACT_KEYS.every(key=>proof?.[key]===measured[key]);
  const runPrimary=async(phase:'primary'|'recheck_primary',text:string,checks?:AVCheck[])=>{
    await route.beforeModel();
    const entry:Record<string,any>={phase,route:'omp_native_cli',status:'not_submitted'};phases.push(entry);save();
    // One OMP turn in a fresh session. The single re-fetch below calls it again with the very same text and refs.
    const submit=async()=>{
      const session=await route.agent.createSession(projectId,`完整音画审查 ${node.id} ${phase}`);
      entry.session_id=session.session_id;
      if(session.execution_mode!=='real_model'){save();fail('NATIVE_AV_REAL_SESSION_REQUIRED');}
      entry.status='submission_unknown';save();
      return route.agent.stepSession(session.session_id,{text,refs,read_only:true,trusted_before_step:async()=>{await route.beforeModel();entry.status='submission_unknown';save();},context:{sop_native_video:true,professional_role:'Independent full audiovisual reviewer'}});
    };
    let response:Awaited<ReturnType<typeof submit>>;
    try{response=await submit();}catch(error){
      // The one known degenerate OMP outcome (a complete, closed turn whose assistant message holds only thinking; the adapter marks it with this code) gets one identical re-fetch, like the gateway side: attempt 1 is frozen as `<phase>_degenerate` in front of the entry, which restarts as attempt 2 in a new session. A second empty reply (or any other failure) is not retried and stays on the entry as it really is.
      if((error as {code?:unknown}|null)?.code!==OMP_EMPTY_REPLY_CODE)throw error;
      phases.splice(phases.indexOf(entry),0,{...entry,phase:phase+'_degenerate',attempt:1,status:'degenerate_response',error:OMP_EMPTY_REPLY_CODE});
      delete entry.session_id;Object.assign(entry,{attempt:2,status:'not_submitted'});save();
      await route.beforeModel();
      response=await submit();
    }
    entry.status='response_received';entry.raw_response=omniReceiptText(response.reply_text);entry.response_sha256=sha(response.reply_text);save();
    const completed=route.agent.getSession(entry.session_id),assistant=completed?.messages.filter(m=>m.role==='assistant').at(-1),providerId=assistant?.metadata.provider_request_id;
    const receipt=assistant?.metadata.local_omp_process_receipt as any;
    entry.provider_request_id=providerId;entry.model=assistant?.metadata.model;
    entry.proof=receipt?.video_observations?.find((o:any)=>o.material_id===candidate.material_id)?.native_video_observation;
    entry.request_sha256=receipt?.native_media_wire_receipt?.request?.payload_sha256??null;save();
    if(!completed||typeof providerId!=='string'||!verifyNativeOmpAuthorReceipt(completed,providerId))fail('NATIVE_AV_PROVIDER_RECEIPT_NOT_VERIFIED');
    if(!avText(entry.model))fail('NATIVE_AV_PROVIDER_MODEL_MISSING');
    for(const ref of references)if(!receipt.image_observations?.some((o:any)=>o.material_id===ref.material_id&&o.source_sha256===ref.sha256))fail('NATIVE_AV_REFERENCE_NOT_OBSERVED');
    assertNativeVideoObservationProof(entry.proof);validateNativeAVProof(entry.proof,expected);
    if(!sameMeasured(entry.proof))fail('NATIVE_AV_MEASURED_FACTS_MISMATCH');
    const value=JSON.parse(response.reply_text.trim().replace(/^```(?:json)?\s*/,'').replace(/\s*```$/,''));
    entry.judgment=checks?validateAVRechecks(value,checks):validateNativeAVJudgment(value,entry.proof,expected);if(!checks)entry.headline_verdict=value.verdict;entry.status='verified';save();
    return entry;
  };
  const runCross=async(phase:'cross'|'recheck_cross',text:string,checks?:AVCheck[])=>{
    const observedReferences=gatewayReferences();await route.beforeModel();
    const entry:Record<string,any>={phase,route:'local_gateway',model:OMNI_REVIEW_MODEL,status:'submission_unknown',request_sha256:null,response_sha256:null,request_id:null,proof:null,judgment:null};phases.push(entry);save();
    let submitted=false;
    const hooks=hooksFor(entry);
    try{
      const response=await omni.review({text,video:candidate.bytes,materialId:candidate.material_id,measured,references:observedReferences},{...hooks,beforeUpload(){submitted=true;hooks.beforeUpload();},beforeRequest(info){submitted=true;hooks.beforeRequest(info);}});
      entry.proof=response.proof;save();
      assertGatewayOmniVideoProof(entry.proof);validateNativeAVProof(entry.proof,expected);
      if(JSON.stringify(entry.proof.reference_sha256s)!==JSON.stringify(references.map(ref=>ref.sha256)))fail('NATIVE_AV_REFERENCE_NOT_OBSERVED');
      entry.judgment=checks?validateAVRechecks(response.value,checks):validateNativeAVJudgment(response.value,entry.proof,expected);if(!checks)entry.headline_verdict=(response.value as any).verdict;entry.status='verified';save();
      return entry;
    }catch(error){if(!submitted){entry.status='not_submitted';save();}throw error;}
  };
  /** Start both reviewers together and wait for BOTH to settle; whichever outcome the other had stays in the receipt. The first failure (primary before cross) is rethrown. */
  const inParallel=async(step:string,primary:Promise<Record<string,any>>,cross:Promise<Record<string,any>>):Promise<[Record<string,any>,Record<string,any>]>=>{
    const [p,c]=await Promise.allSettled([primary,cross]);
    if(p.status==='fulfilled'&&c.status==='fulfilled')return [p.value,c.value];
    for(const [side,result] of [['primary',p],['cross',c]] as const)if(result.status==='rejected')phaseErrors.push({step,side,error:String(result.reason)});
    throw p.status==='rejected'?p.reason:(c as PromiseRejectedResult).reason;
  };
  try{
    const prompt=nativeAVPrompt(candidate.material_id,hash,references,criteria,rubric,measured);
    const [primary,cross]=await inParallel('review',runPrimary('primary',prompt),runCross('cross',prompt)),reviews=[primary,cross];
    const item=(entry:Record<string,any>,check:AVCheck):DualReviewItem=>{const c=entry.judgment.checks[check];return {key:check,tier:TIER_OF[c.result as AVResult],windows:cleanWindows(c.windows),evidence:c.evidence};};
    const aligned=alignDual(NATIVE_AV_CHECKS.map(check=>item(primary,check)),NATIVE_AV_CHECKS.map(check=>item(cross,check)));
    const deterministic=NATIVE_AV_CHECKS.map(check=>{
      const a=primary.judgment.checks[check].result as AVResult,b=cross.judgment.checks[check].result as AVResult;
      return {check,primary:a,cross:b,state:a!==b?'conflict':a==='pass'?'agree_pass':a==='fail'?'agree_fail':'agree_cannot_judge'};
    });
    const conflicts=NATIVE_AV_CHECKS.filter(check=>aligned.find(a=>a.key===check)?.class==='non_common');
    let questions:DualRecheckQuestion[]=[],rechecks:{primary:AVRecheck[];cross:AVRecheck[]}|null=null;
    if(conflicts.length){
      questions=neutralQuestions(aligned,measured.duration_sec);
      const text=recheckPrompt(candidate.material_id,hash,references,criteria,rubric,measured,questions,conflicts);
      const [recheckPrimary,recheckCross]=await inParallel('recheck',runPrimary('recheck_primary',text,conflicts),runCross('recheck_cross',text,conflicts));
      rechecks={primary:recheckPrimary.judgment,cross:recheckCross.judgment};
    }
    const asItems=(list:AVRecheck[]|undefined):DualReviewItem[]|null=>list?list.map(r=>({key:r.check,tier:TIER_OF[r.result],windows:[],evidence:r.evidence})):null;
    const resolved=resolveDual(aligned,{gemini:asItems(rechecks?.primary),qwen:asItems(rechecks?.cross)});
    const finalChecks=Object.fromEntries(NATIVE_AV_CHECKS.map(check=>[check,finalOf(resolved.find(r=>r.key===check)!)])) as Record<AVCheck,AVResult|'unresolved'>;
    const unresolved=NATIVE_AV_CHECKS.filter(check=>finalChecks[check]==='unresolved'),states=Object.values(finalChecks);
    // The verdict comes from the final (consensus) checks only: a one-sided headline is not a consensus conclusion. Both headlines stay in the report.
    const verdict=states.includes('fail')?'fail':unresolved.length?'review':states.includes('cannot_judge')?'cannot_judge':'pass';
    const scores=reviews.map(p=>p.judgment.score as number|null),score=scores.includes(null)?null:rubric?Math.round((scores[0]!+scores[1]!)/2*10)/10:Math.min(...scores as number[]);
    const scoreDetails=rubric?{score_aggregation:'mean_of_two_independent_weighted_scores',score_range:scores.includes(null)?null:[Math.min(...scores as number[]),Math.max(...scores as number[])],dimension_scores:Object.keys(PORTRAIT_DIMENSIONS).map(key=>{
      const rows=reviews.map(p=>p.judgment.dimension_scores.find((d:any)=>d.dimension===key));
      return {dimension:key,label:rows[0].label,weight:rows[0].weight,ratings:rows.map(r=>r.rating),points:rows.some(r=>r.points===null)?null:(rows[0].points+rows[1].points)/2,deductions:rows.map(r=>r.deduction),disagreement:rows.every(r=>r.rating!==null)&&Math.abs(rows[0].rating-rows[1].rating)>=2};
    }),quality_recommendation:score===null?'cannot_judge':score>=80?'recommended':score>=60?'usable_with_improvements':'needs_refinement'}:{};
    const evidenceFor=(check:AVCheck)=>{
      const a=rechecks?.primary.find(r=>r.check===check),b=rechecks?.cross.find(r=>r.check===check);
      return a&&b?`主审复核（${a.result}）：${a.evidence}\n交叉复核（${b.result}）：${b.evidence}`:`主审（${primary.judgment.checks[check].result}）：${primary.judgment.checks[check].evidence}\n交叉审查（${cross.judgment.checks[check].result}）：${cross.judgment.checks[check].evidence}`;
    };
    const ordered=canonicalPhases(phases);
    const report={...request,...scoreDetails,review_kind:'demo_agent_review',execution_status:'succeeded',verdict,score,phases:ordered,
      mime_type:'video/mp4',summary:[...reviews.map(p=>`${p.phase==='primary'?'主审':'交叉审查'}：${p.judgment.summary}`),
        `共识：${deterministic.length-conflicts.length} 项原始判断一致。`,
        `冲突：${conflicts.length} 项${conflicts.length?'（'+conflicts.join('、')+'）':''}。`,
        `复核结果：${!conflicts.length?'无冲突，无需复核。':`已按中性定向问题各独立复核一次，${conflicts.length-unresolved.length} 项一致，${unresolved.length} 项仍未解决。`}`].join('\n'),
      measured:{width:measured.width,height:measured.height,duration_seconds:measured.duration_sec},subject_consistency_status:'assessed',subject_consistency_score:null,
      findings:NATIVE_AV_CHECKS.filter(check=>finalChecks[check]!=='pass').map(check=>({category:check,severity:finalChecks[check]==='fail'?'high':'medium',location:'final_checks',evidence:evidenceFor(check),recommendation:finalChecks[check]==='unresolved'?'中性复核后两位审查员仍不一致，保留双方证据并由人工复核。':'依据原始声画证据复核或返修，再对新版本重新审查。'})),
      dual_model:{mode:NATIVE_AV_DUAL_MODE,execution:'parallel_blind',reviewers:[{phase:'primary',route:'omp_native_cli',model:primary.model},{phase:'cross',route:'local_gateway',model:OMNI_REVIEW_MODEL}],
        measured_source:{...measured,measured_by:'runtime_ffprobe_full_decode'},headline_verdicts:{primary:primary.headline_verdict,cross:cross.headline_verdict},
        deterministic,focus_pad_sec:NATIVE_AV_FOCUS_PAD_SEC,recheck_questions:questions,rechecks,final_checks:finalChecks,unresolved,consensus:buildDualConsensusRecord(resolved,questions)},
      full_original_video_and_audio_submitted:true,timing_certified:false,all_frames_observed:false,human_approved:false};
    receipts.record(runId,'succeeded',{phases:ordered,report});
    return {verdict:{bytes:Buffer.from(JSON.stringify(report,null,2)),mime:'application/vnd.acp.judge+json',metadata:{adapter:'omp_native_cli',candidate_material_id:candidate.material_id,candidate_sha256:hash,verdict,score,review_mode:'native_av',review_models:[primary.model,OMNI_REVIEW_MODEL],provider_request_ids:phases.filter(p=>p.route==='omp_native_cli'&&p.status==='verified').map(p=>p.provider_request_id)}}};
  }catch(error){receipts.record(runId,phases.some(p=>p.status==='submission_unknown')?'unknown':'failed',{phases,error:String(error),...(phaseErrors.length?{phase_errors:phaseErrors}:{}),automatic_resubmit_allowed:false});throw error;}
}

/** `deps.measureVideo` replaces the real ffprobe measurement (tests only); production passes nothing. */
export async function executeNativeAVReview(runtime:RuntimeService,subjects:SubjectService,route:JudgeAgentRoute|undefined,projectId:string,node:GraphNode,inputs:Record<string,PortMaterial>,runId?:string,deps:{measureVideo?:NativeAVMeasure}={}){
  if(!runId||!route||route.adapterIdentity!=='omp_native_cli'||!route.canObserve('video/mp4'))throw new PlatformError('ADAPTER_UNAVAILABLE','完整音画审查需要本项目已授权的原生 OMP 路由','使用 media-review configure 配置现有 OMP 路由，再由 graph run 或 media-review run 执行。',503);
  await route.beforeModel();
  const candidate=inputs.candidate;
  if(!candidate||candidate.mime_type!=='video/mp4'||candidate.bytes.length>NATIVE_VIDEO_MAX_SOURCE_BYTES)fail('NATIVE_AV_REQUIRES_COMPLETE_MP4_UNDER_80MIB');
  const hash=sha(candidate.bytes),saved=runtime.getMaterialV2(candidate.material_id);
  if(saved.sha256!==hash||saved.mime_type!=='video/mp4')fail('NATIVE_AV_CAS_SOURCE_MISMATCH');
  const criteria=(inputs.criteria?.bytes.toString('utf8')??String(node.params.criteria_text??'')).trim();
  if(!criteria||criteria.length>4000)fail('NATIVE_AV_REQUIRES_EXPLICIT_CRITERIA');
  const refs:AgentMentionRef[]=[{ref_type:'material',material_id:candidate.material_id,label:'完整原始视频及原音轨',kind:'video'}];
  const referenceIds=new Set<string>(Array.isArray(node.params.reference_material_ids)?node.params.reference_material_ids as string[]:[]);
  const subject=node.params.subject_id?resolveSubjectSnapshot(node,subjects):null;
  if(subject)for(const id of [subject.cover_material_id,...subject.material_ids])if(id)referenceIds.add(id);
  const references=[...referenceIds].map(id=>{const m=runtime.getMaterialV2(id),b=runtime.readMaterialV2Bytes(id);if(!['image/png','image/jpeg','image/webp'].includes(m.mime_type)||sha(b.bytes)!==m.sha256)fail('NATIVE_AV_IDENTITY_REFERENCE_INVALID');return {material_id:id,sha256:m.sha256};});
  for(const r of references)refs.push({ref_type:'material',material_id:r.material_id,label:'固定人物与造型参考',kind:'image'});
  const rubric=node.params.review_rubric===PORTRAIT_RUBRIC_VERSION?{version:PORTRAIT_RUBRIC_VERSION,dimensions:PORTRAIT_DIMENSIONS,anchors:PORTRAIT_ANCHORS}:undefined;
  const request={schema:route.omni?NATIVE_AV_REPORT_V4:rubric?'acp-native-av-review-v2':'acp-native-av-review-v1',project_id:projectId,node_id:node.id,candidate_material_id:candidate.material_id,candidate_sha256:hash,criteria,subject_id:subject?.subject_id??null,subject_version:subject?.version??null,references,...(rubric?{rubric,rubric_sha256:sha(JSON.stringify(rubric))}:{})};
  const requestHash=sha(JSON.stringify(request)),store=runtime.getStore(),receipts=new ProviderTaskReceipts(store);
  const pending=store.db.prepare("SELECT p.node_run_id FROM graph_provider_tasks p JOIN graph_node_runs r ON r.node_run_id=p.node_run_id WHERE r.project_id=? AND r.node_id=? AND p.provider='omp.native-av' AND p.state IN ('submitting','submitted','unknown') LIMIT 1").get(projectId,node.id);
  if(pending)fail('NATIVE_AV_PRIOR_ATTEMPT_REQUIRES_RECONCILE:'+pending.node_run_id);
  // The Runtime measures the exact candidate bytes before any model call; both reviewers and the gateway proof use these facts (a candidate without an audio track cannot be reviewed).
  let measured:NativeAVMeasuredFacts|undefined;
  if(route.omni){
    try{measured=(deps.measureVideo??measureNativeAVVideo)(candidate.bytes,candidate.material_id);}catch(error){fail('NATIVE_AV_VIDEO_MEASURE_FAILED:'+String(error instanceof Error?error.message:error).slice(0,200));}
    if(!measured||measured.material_id!==candidate.material_id||measured.source_sha256!==hash||measured.has_audio!==true)fail('NATIVE_AV_FULL_ORIGINAL_AUDIO_VIDEO_PROOF_MISSING');
  }
  receipts.begin({node_run_id:runId,provider:'omp.native-av',workflow_id:route.omni?'native-av-review-v2-dual-model':'native-av-review-v1',workflow_revision:1,request_hash:requestHash,receipt_json:JSON.stringify({...request,phases:[]})});
  if(route.omni)return executeDualNativeAVReview(runtime,route,projectId,node,candidate,hash,references,refs,criteria,request,receipts,runId,measured!);
  const phases:Array<Record<string,any>>=[];
  try{
    for(const phase of ['primary','cross']){
      await route.beforeModel();
      const session=await route.agent.createSession(projectId,`完整音画审查 ${node.id} ${phase}`);
      if(session.execution_mode!=='real_model')fail('NATIVE_AV_REAL_SESSION_REQUIRED');
      const entry:Record<string,any>={phase,session_id:session.session_id,status:'submission_unknown'};phases.push(entry);
      receipts.record(runId,'submitted',{phases});
      const text=[`你是独立完整音画审查员（${phase}），请实看完整原 MP4 并实听它的完整原音轨；不能用参考照片、提示词、抽帧或 ASR 推断成片。`,
        `候选素材 ${candidate.material_id}，SHA256=${hash}。人物参考=${JSON.stringify(references)}。验收标准：${criteria}`,
        '检查人物身份、衣装、动作、手和道具、连续性、构图、音质、音频内容及声画观感。没有参考时 identity 必须 cannot_judge。无对白时 heard_dialogue 为 []，如听到人声则如实记录。音轨不存在或不能观察时不能 pass。粗粒度视听不证明逐帧或音素精确同步。',
        `只输出一个完整 JSON 对象，字段：candidate_sha256、${rubric?'rubric_version:"portrait-v1"、ratings（下述六项）':'score(0–100)'}、verdict(pass/review/fail/cannot_judge)、summary(中文)、observations([{start_sec,end_sec,visual,audio}，连续覆盖完整实测时长；声画证据必须具体)、heard_dialogue(实听台词字符串数组)、checks(精确包含 ${NATIVE_AV_CHECKS.join(',')}，每项为{result:pass/fail/cannot_judge,evidence:中文实际证据})、temporal_precision:"unknown_temporal_precision"、all_frames_observed:false。任何无法观察如实 cannot_judge，禁止补造 pass。`,
        ...(rubric?[`固定评分规则=${JSON.stringify(rubric)}。ratings必须精确包含${Object.keys(PORTRAIT_DIMENSIONS).join(',')}六个键，每项严格为{rating:0至5整数或null,start_sec:实际开始秒,end_sec:实际结束秒,evidence:实际声画证据,shortfall:未得满档的具体原因,improvement:针对该原因的改进建议}。每项都须给合法时间窗；rating低于5或为null时shortfall和improvement必须非空。rating=5时shortfall可写“无”，不得为了凑分编造缺陷。不得输出总分score，程序按权重计算。verdict依据基础九项检查判定，创作分数独立呈现。不要猜测版本或优化意图，按同一标准评判。`]:[])].join('\n\n');
      const response=await route.agent.stepSession(session.session_id,{text,refs,read_only:true,trusted_before_step:route.beforeModel,context:{sop_native_video:true,professional_role:'Independent full audiovisual reviewer'}});
      const completed=route.agent.getSession(session.session_id),assistant=completed?.messages.filter(m=>m.role==='assistant').at(-1),providerId=assistant?.metadata.provider_request_id;
      if(!completed||typeof providerId!=='string'||!verifyNativeOmpAuthorReceipt(completed,providerId))fail('NATIVE_AV_PROVIDER_RECEIPT_NOT_VERIFIED');
      const receipt=assistant!.metadata.local_omp_process_receipt as any;
      const proof=receipt.video_observations?.find((o:any)=>o.material_id===candidate.material_id)?.native_video_observation;
      for(const r of references)if(!receipt.image_observations?.some((o:any)=>o.material_id===r.material_id&&o.source_sha256===r.sha256))fail('NATIVE_AV_REFERENCE_NOT_OBSERVED');
      entry.status='response_received';entry.provider_request_id=providerId;entry.model=assistant!.metadata.model;entry.proof=proof;
      receipts.record(runId,'submitted',{phases});
      const raw=response.reply_text.trim().replace(/^```(?:json)?\s*/,'').replace(/\s*```$/,'');
      entry.judgment=validateNativeAVJudgment(JSON.parse(raw),proof,{material_id:candidate.material_id,sha256:hash,has_identity_reference:references.length>0,...(rubric?{rubric:PORTRAIT_RUBRIC_VERSION}:{})});entry.status='verified';
      receipts.record(runId,'submitted',{phases});
    }
    const verdict=phases.some(p=>p.judgment.verdict==='fail')?'fail':phases.some(p=>p.judgment.verdict==='cannot_judge')?'cannot_judge':phases.some(p=>p.judgment.verdict==='review')?'review':'pass';
    const scores=phases.map(p=>p.judgment.score as number|null);
    const score=scores.includes(null)?null:rubric?Math.round((scores[0]!+scores[1]!)/2*10)/10:Math.min(...scores as number[]);
    const scoreDetails=rubric?{score_aggregation:'mean_of_two_independent_weighted_scores',score_range:scores.includes(null)?null:[Math.min(...scores as number[]),Math.max(...scores as number[])],dimension_scores:Object.keys(PORTRAIT_DIMENSIONS).map(key=>{
      const rows=phases.map(p=>p.judgment.dimension_scores.find((d:any)=>d.dimension===key));
      return {dimension:key,label:rows[0].label,weight:rows[0].weight,ratings:rows.map(r=>r.rating),points:rows.some(r=>r.points===null)?null:(rows[0].points+rows[1].points)/2,deductions:rows.map(r=>r.deduction),disagreement:rows.every(r=>r.rating!==null)&&Math.abs(rows[0].rating-rows[1].rating)>=2};
    }),quality_recommendation:score===null?'cannot_judge':score>=80?'recommended':score>=60?'usable_with_improvements':'needs_refinement'}:{};
    const report={...request,...scoreDetails,review_kind:'demo_agent_review',execution_status:'succeeded',verdict,score,phases,
      mime_type:'video/mp4',summary:phases.map(p=>`${p.phase==='primary'?'主审':'交叉审查'}：${p.judgment.summary}`).join('\n'),
      measured:{width:phases[0]!.proof.width,height:phases[0]!.proof.height,duration_seconds:phases[0]!.proof.duration_sec},
      subject_consistency_status:'assessed',subject_consistency_score:null,
      findings:phases.flatMap(p=>NATIVE_AV_CHECKS.filter(k=>p.judgment.checks[k].result!=='pass').map(k=>({category:k,severity:p.judgment.checks[k].result==='fail'?'high':'medium',location:p.phase,evidence:p.judgment.checks[k].evidence,recommendation:'依据原始声画证据复核或返修，再对新版本重新审查。'}))),
      full_original_video_and_audio_submitted:true,timing_certified:false,all_frames_observed:false,human_approved:false};
    receipts.record(runId,'succeeded',{phases,report});
    return {verdict:{bytes:Buffer.from(JSON.stringify(report,null,2)),mime:'application/vnd.acp.judge+json',metadata:{adapter:'omp_native_cli',candidate_material_id:candidate.material_id,candidate_sha256:hash,verdict,score,review_mode:'native_av',provider_request_ids:phases.map(p=>p.provider_request_id)}}};
  }catch(error){receipts.record(runId,'unknown',{phases,error:String(error),automatic_resubmit_allowed:false});throw error;}
}
