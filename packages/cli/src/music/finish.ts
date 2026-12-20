import { machineConfig } from '../machine-config.ts';
/** Runtime post-production keeps original media and technical evidence. Model listening and lyric review
 * run only with explicit model_review:true; otherwise the result waits for the user's own acceptance.
 * Historical model reports, request identities and recovery rules are retained unchanged. */
import {isDeepStrictEqual} from 'node:util';

import {createHash} from 'node:crypto';
import {copyFileSync,existsSync,mkdirSync,readFileSync,renameSync,writeFileSync} from 'node:fs';
import {dirname,join,resolve,sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import { GEMINI_REQUEST_MODEL, LYRICS_INTELLIGIBILITY_V3_DUAL, LYRICS_PRONUNCIATION_MATCH_V1, NATIVE_AUDIO_WINDOWED_METHOD, QWEN_REQUEST_MODEL } from '@acp/contract/music';
import { MUSIC_POSTPRODUCTION_MASTER_DEFAULTS, MUSIC_POSTPRODUCTION_MIX_DEFAULTS, MUSIC_POSTPRODUCTION_STEM_DEFAULTS, NODE_DEFINITIONS, portsForNodeConfig } from '@acp/contract';
import type {HttpCreativePlatformApi} from '@acp/sdk/client';
import type {MusicApi,NativeAudioReviewApi,SongApi} from '@acp/sdk/music';
/** Where a finished render stands (the states the deleted batch producer shared; finish returns a subset of them). */
export type ItemState='blocked'|'awaiting_confirmation'|'confirmed'|'submitted'|'rendered'|'committed'|'failed'|'reconcile_required'|
  'awaiting_model_listening'|'listening_incomplete'|'finish_incomplete'|'finish_blocked'|'awaiting_human_listening';
import {inspectRevisionParentPlan} from '@acp/runtime/music-tools';
import {PROVIDER_BLOCK_LYRICS_REASON,providerBlockFromBytes} from '@acp/runtime/music-tools';
import {FinishReviewBudget,MAX_DUAL_REVIEW_ATTEMPTS} from './finish-review-budget.ts';
import {runRuntimeMusicListening} from './model-runtime.ts';
export {MUSIC_FINISH_REVIEW_ROUND_LIMIT_SUPPORTED,MAX_DUAL_REVIEW_ATTEMPTS} from './finish-review-budget.ts';

type FileRef={path:string;sha256:string};
type MatRef={material_id:string;sha256:string};
type Listening={omp_cli:string;omp_cli_sha256:string;omp_agent_dir:string};
/** blocking_gaps entry: what is missing, in detail, and what to do next. */
export type Gap={code:string;detail:string;next:string};
export type FinishInput={run_dir:string;song_id:string;version_id:string;job_id:string;listening?:Listening;model_review?:boolean;
  /** Frozen on chain: mix/master/threads must be absent or equal the Runtime post-production profile (the derived-master proof requires it). */
  mix?:unknown;master?:unknown;threads?:number;
  /** Gone with the local flow: the master version is the object the lyrics check and the human listening need. */
  register_master?:boolean;lyrics_check?:boolean;
  /** Model of the Gemini side of the dual lyric observation. User directive (2026-10-17): every Gemini request uses GEMINI_REQUEST_MODEL only,
   * so this is the default and the only value accepted (anything else is refused up front). The Qwen side is always QWEN_REQUEST_MODEL. */
  lyrics_model?:string;
  /** Idempotency generation of the lyrics observation (default 1 when nothing is stored; omitted = the attempt already stored in finish.json; attempt n>=2 posts key `<master>-finish-lyrics-a<n>`,
   * or `...-a<n>-windowed` when the master's full-song request is known to be provider-blocked; at most MAX_LYRICS_ATTEMPTS = 3).
   * Raise it in the SAME run_dir after a technical failure (observation_failed / other non-observed terminal status /
   * non-transient unavailable / an inconclusive result whose reasons are all technical) to redo only the lyrics step; unknown/pending outcomes,
   * substantive reasons (unclear_lyrics_marker, no_observed_lyrics) and real verdicts are never retried. */
  lyrics_attempt?:number;
  /** Re-run ONLY the lyrics-fidelity POST on the stored review's observation_material (no new observation) when the stored step is a
   * needs_review / inconclusive result produced under an older rule or identity table. The previous result is kept in `reevaluated_from`. */
  lyrics_reevaluate?:boolean;
  /** Automatic technical retries of the lyrics step in this call (0-2, i.e. 0..MAX_LYRICS_ATTEMPTS-1, default 0): when the run ends finish_blocked ONLY by a technical lyrics failure
   * (technicalLyricsFailure: closed, known outcome; never an unknown/pending one) the same run_dir is finished again with lyrics_attempt+1, still capped at
   * MAX_LYRICS_ATTEMPTS. A provider-blocked Gemini full-song request then becomes the windowed observation (planLyrics). Each retry is listed in auto_lyrics_retries. */
  auto_lyrics_retry?:number;
  /** Optional NEW-run frozen stage budget. Initial listening, technical repeats and directed recheck share this limit.
   * Each lyrics observation pair consumes one lyrics round. Failed/unknown reservations are never refunded. */
  review_round_limit?:number;
  /** Explicit new song-wide scope shared by every candidate/version in the auto run. Never changes a historical run. */
  review_budget_dir?:string;
  /** Bump (with a NEW run_dir) to re-run the chain after a terminal node-job failure; the idempotency keys and node ids carry it. */
  postproduction_attempt?:number;
  /** Seconds to wait for each node job before returning finish_incomplete (resume keeps polling the same job). */
  chain_wait_sec?:{stems?:number;mix?:number;listening_copy?:number};
  /** Register the MP3 as an asset of the master version (role result, label mp3_320k, derived from the master). A version is immutable, so the MP3 is derived from the node outputs and
   * uploaded BEFORE the master version is created. Only for a NEW run (register not stored yet) of a native version that has no master version yet; otherwise the run goes on without it
   * and says so (summary.mp3_asset stays absent). `acp music-workspace auto` sets it. */
  attach_mp3?:boolean};
export type FinishClock={now():number;sleep(ms:number):Promise<void>;poll_ms?:number};
export type FinishTools={
  /** Only the MP3 derivation still uses the local python tool (it replays a receipt rebuilt from the node report). */
  python(sub:'mix-master',input:unknown):{refused:boolean;result:any};
  clock?:FinishClock;
  evaluation:{prepare(i:any):Promise<any>;qc(root:string):Promise<any>;pack(root:string):Promise<any>;rubric(root:string,i:any):any;prescreen(root:string,i:any):any;
    listen(root:string,i:any):Promise<any>;reconcile(root:string,reviewId:string):any;report(root:string):any;quality(root:string,report:any):any;humanPlan(root:string,report:any,i:any):any;
    /** dual_model_consensus_v1 only: align the blind pair (state recheck_required) or write evaluation/dual-consensus.json (state complete). Never calls a model. */
    consensus?(root:string,i:{blind:{gemini:string;qwen:string};recheck?:{gemini:string;qwen:string}|null}):any;
    /** Rule evidence written once before the report (the CLI always provides both): the read-only store audit (store-audit.json: source integrity,
     * the Runtime's derived-master proof) and the parent/master PCM comparison (derivative-comparison.json). */
    audit?(root:string):any;compare?(root:string):any};
};

export const FINISH_STEPS_SCHEMA='music-finish-steps-v2';
const FROZEN=Object.freeze({stem:MUSIC_POSTPRODUCTION_STEM_DEFAULTS,mix:MUSIC_POSTPRODUCTION_MIX_DEFAULTS,master:MUSIC_POSTPRODUCTION_MASTER_DEFAULTS});
const hash=(b:Buffer)=>createHash('sha256').update(b).digest('hex');
const ref=(path:string):FileRef=>({path,sha256:hash(readFileSync(path))});
const canonical=(v:unknown):string=>JSON.stringify(v,(_k,x)=>x&&typeof x==='object'&&!Array.isArray(x)?Object.fromEntries(Object.entries(x).sort(([a],[b])=>a.localeCompare(b))):x);
const fail:(message:string)=>never=message=>{throw Error(message);};
const clone=<T>(v:T):T=>JSON.parse(JSON.stringify(v));
/** [step, request, required]. The blind review is the evidence; the Brief review is supplementary: when its outcome stays unknown (e.g. the OMP deadline) the chain goes on without it and says so.
 * compare_lyrics:false (user 2026-10-18): model listening no longer reviews lyrics, so no Brief carries the original lyrics (the review id 'brief-lyrics' is kept for resumed runs).
 * The only post-render lyric check is the separate pronunciation-match rule. */
const LISTEN=[['listen_blind',{review_id:'blind-primary',mode:'blind'},true],['listen_brief',{review_id:'brief-lyrics',mode:'brief',compare_lyrics:false},false]] as const;
const RETRYABLE_REVIEW=['not_submitted','completed_invalid','completed_native_error','completed_gateway_error'];
/** User rule 2026-10-18 (frozen agent protocol dual_model_consensus_v1, NEW evaluation runs only; runs frozen under blind_brief_v1 keep LISTEN):
 * every review is done by BOTH reviewer-primary (role primary) and reviewer-secondary (role cross), blind and in parallel, on the master only
 * (the gateway reviewer takes one audio per request, and both models must get the identical prompt). The blind pair is required, the Brief pair
 * optional (each side keeps the non-blocking semantics of listen_brief). Non-common items of the blind pair get the recheck pair, in parallel. */
export const DUAL_LISTENING_PROTOCOL='dual_model_consensus_v1';
const DUAL_LISTEN=[
  ['listen_blind_gemini',{review_id:'blind-gemini',mode:'blind',model:'gemini',reviewer_role:'primary',track_ids:['master']},true],
  ['listen_blind_qwen',{review_id:'blind-qwen',mode:'blind',model:'qwen',reviewer_role:'cross',track_ids:['master']},true],
  ['listen_brief_gemini',{review_id:'brief-gemini',mode:'brief',compare_lyrics:false,model:'gemini',reviewer_role:'primary',track_ids:['master']},false],
  ['listen_brief_qwen',{review_id:'brief-qwen',mode:'brief',compare_lyrics:false,model:'qwen',reviewer_role:'cross',track_ids:['master']},false]] as const;
const DUAL_RECHECK=[['recheck_gemini',{review_id:'recheck-gemini',mode:'recheck',model:'gemini',reviewer_role:'primary',track_ids:['master']}],
  ['recheck_qwen',{review_id:'recheck-qwen',mode:'recheck',model:'qwen',reviewer_role:'cross',track_ids:['master']}]] as const;
/** Network failures, timeouts, busy and 5xx answers say nothing about the audio: such a step is retried, never recorded. */
/** The Runtime calls of the finish run: a typed subset of the SDK client. Without `pushPipelineRun` (an offline client) no status is pushed to the pipeline page. */
export type FinishApi=Pick<HttpCreativePlatformApi,'getMaterialV2'|'downloadMaterial'|'registerBinaryMaterial'|'getGraph'|'applyGraphPatch'|'submitGraphJob'|'getGraphJob'>
  &{songs:Pick<SongApi,'get'|'version'|'versions'|'createVersion'|'checkLyrics'>;nativeAudioReviews:Pick<NativeAudioReviewApi,'create'|'get'>;
    music:Pick<MusicApi,'admitNativeComfySource'>&Partial<Pick<MusicApi,'pushPipelineRun'>>};
/** The bytes of a material (the Runtime's own download route). */
const download=async(api:Pick<FinishApi,'downloadMaterial'>,materialId:string):Promise<Buffer>=>Buffer.from((await api.downloadMaterial(materialId)).bytes);
const transient=(e:any)=>e?.status===undefined||e.status===429||e.status>=500||e.code==='RUNTIME_BUSY';
const message=(e:unknown,max=400)=>String(e instanceof Error?e.message:e).slice(0,max);
const EXT:Record<string,string>={'audio/flac':'flac','audio/x-flac':'flac','audio/wav':'wav','audio/x-wav':'wav','audio/wave':'wav','audio/mpeg':'mp3'};
const REAL_CLOCK:FinishClock={now:()=>Date.now(),sleep:ms=>new Promise(r=>setTimeout(r,ms)),poll_ms:5000};
/** Seconds each node job may take before the finish returns finish_incomplete (the Runtime tool timeouts are 1800 / 600 s). */
const WAIT_SEC={stems:3000,mix:1500,listening_copy:600};

export function lyricsText(doc:any){return (doc?.sections??[]).map((s:any)=>`[${s.label}]\n${s.lines.map((l:any)=>l.text).join('\n')}`).join('\n\n');}

/** Tools refuse existing output directories, so a step retried after a crash gets the next free name. */
function fresh(base:string){let p=base;for(let n=2;existsSync(p);n++)p=`${base}-${n}`;return p;}

/** A reasoned stop that is NOT a crash: the state is finish_blocked with these gaps. */
class FinishBlocked extends Error{constructor(readonly gaps:Gap[]){super(gaps.map(g=>`${g.code}：${g.detail}`).join('；'));}}
/** A node job (or observation) still in flight: finish_incomplete, resume polls the same job without resubmitting. */
class FinishPending extends Error{}

class Steps{
  private readonly path:string;private state:Record<string,{at:string;result:any}>;
  /** Called after a step was computed (not when it came from the file): the status push of the pipeline page. */
  onDone?:(name:string)=>Promise<void>;
  constructor(root:string){
    this.path=join(root,'finish.json');this.state={};
    if(existsSync(this.path)){
      let doc:any;try{doc=JSON.parse(readFileSync(this.path,'utf8'));}catch{fail(`${this.path}不是有效JSON；换新的run_dir`);}
      // v1 = local python stems/mix + uploads with self-reported source_refs; v2 = Runtime chain. Never mixed.
      if(doc?.schema!==FINISH_STEPS_SCHEMA)fail(`run_dir的finish.json是旧版（${doc?.schema??'无schema'}，本机分轨/混音/上传流程）；当前为链上后期（${FINISH_STEPS_SCHEMA}），两者不能混用。请使用新的run_dir重新finish。`);
      this.state=doc.steps??{};
    }
  }
  has(name:string){return name in this.state;}
  get(name:string){return this.state[name]?.result;}
  async run<T>(name:string,fn:()=>Promise<T>|T,keep:(result:T)=>boolean=()=>true):Promise<T>{
    if(this.has(name))return this.state[name]!.result as T;
    const result=await fn();if(!keep(result))return result;return this.store(name,result);
  }
  /** Redo a stored step (only the lyrics step after a technical failure): the old result stays on file until a result worth keeping replaces it. */
  async replace<T>(name:string,fn:()=>Promise<T>|T,keep:(result:T)=>boolean=()=>true):Promise<T>{
    const result=await fn();if(!keep(result))return result;return this.store(name,result);
  }
  private async store<T>(name:string,result:T):Promise<T>{
    this.state[name]={at:new Date().toISOString(),result};
    const tmp=this.path+'.tmp';writeFileSync(tmp,JSON.stringify({schema:FINISH_STEPS_SCHEMA,steps:this.state},null,2)+'\n');renameSync(tmp,this.path);
    await this.onDone?.(name);return result;
  }
}

/** The frozen profile is part of the derived-master proof: any other value could never be finalized, so it is refused up front. */
function assertFrozenInput(input:FinishInput){
  if(input.model_review!==undefined&&typeof input.model_review!=='boolean')fail('model_review须为布尔值');
  const other=(what:string)=>fail(`链上后期只接受Runtime冻结的后期配置（${what}）；母带证明要求参数等于冻结配置，请从finish配置中去掉该项`);
  if(input.threads!==undefined&&input.threads!==FROZEN.stem.threads)other('threads');
  if(input.mix!==undefined&&canonical(input.mix)!==canonical(FROZEN.mix))other('mix');
  if(input.master!==undefined&&canonical(input.master)!==canonical(FROZEN.master))other('master');
  if(input.register_master===false)fail('finish必须登记派生母带版本（歌词核验与真人试听都针对母带版本）；去掉register_master:false');
  if(input.postproduction_attempt!==undefined&&!(Number.isInteger(input.postproduction_attempt)&&input.postproduction_attempt>=1&&input.postproduction_attempt<=20))fail('postproduction_attempt须为1–20的整数');
  if(input.lyrics_model!==undefined&&input.lyrics_model!==GEMINI_REQUEST_MODEL)fail(`歌词核验的Gemini模型固定为 ${GEMINI_REQUEST_MODEL}（用户指令：所有Gemini请求只用该模型），拒绝 lyrics_model=${JSON.stringify(input.lyrics_model)}；请去掉该项或改为 ${GEMINI_REQUEST_MODEL}`);
  if(input.lyrics_attempt!==undefined&&!(Number.isSafeInteger(input.lyrics_attempt)&&input.lyrics_attempt>=1))fail('lyrics_attempt须为正整数（默认1）');
  if(input.lyrics_attempt!==undefined&&input.lyrics_attempt>MAX_LYRICS_ATTEMPTS)fail(`lyrics_attempt=${input.lyrics_attempt}超过上限${MAX_LYRICS_ATTEMPTS}：每类重试最多${MAX_LYRICS_ATTEMPTS}次；先诊断流水线（查看run_dir里各次尝试记录的原因，修复后再继续），不要盲目重试`);
  if(input.lyrics_reevaluate!==undefined&&typeof input.lyrics_reevaluate!=='boolean')fail('lyrics_reevaluate须为布尔值');
  if(input.auto_lyrics_retry!==undefined&&!(Number.isInteger(input.auto_lyrics_retry)&&input.auto_lyrics_retry>=0&&input.auto_lyrics_retry<MAX_LYRICS_ATTEMPTS))fail(`auto_lyrics_retry须为0–${MAX_LYRICS_ATTEMPTS-1}的整数`);
  if(input.lyrics_reevaluate===true&&input.lyrics_check===false)fail('lyrics_reevaluate要重评已记录的歌词核验，与lyrics_check:false矛盾；去掉其中一项');
}

export const LYRICS_RULE_DUAL=LYRICS_INTELLIGIBILITY_V3_DUAL,LYRICS_RULE_PRON=LYRICS_PRONUNCIATION_MATCH_V1;
type LyricsSide='gemini'|'qwen';
/** The stored whole-song observations of a lyrics step: the pair of a dual / pronunciation step, or the single (Gemini) observation of an older single-model step. */
const storedPair=(lyrics:any):Record<LyricsSide,any>|null=>lyrics?.dual_observations?{gemini:lyrics.dual_observations.gemini??null,qwen:lyrics.dual_observations.qwen??null}
  :typeof lyrics?.observation_review_id==='string'&&lyrics.observation_review_id?{gemini:{review_id:lyrics.observation_review_id,observation_material:lyrics.observation_material??null},qwen:null}:null;
/** A stored result of an OLDER rule (any verdict: v1/v2/v3 single, the dual consensus rule; or an observation-stage step that still has a stored observation): lyrics_reevaluate
 * may re-score it ONCE under the pronunciation rule (user rule 2026-10-18) from the stored whole-song observation(s); the old result stays in reevaluated_from. */
const toPron=(lyrics:any):boolean=>lyrics?.rule_version!==LYRICS_RULE_PRON&&lyrics?.transient!==true&&!['observation_submission_unknown','observation_pending'].includes(lyrics?.state)
  &&(lyrics?.state==='checked'||Object.values(storedPair(lyrics)??{}).some((side:any)=>side?.observation_material));
/** Hard cap per retried class and song: the first attempt plus at most 2 reworks, 3 in total (user rule 2026-10-23, supersedes the 2026-10-17 cap of 5):
 * fix the pipeline instead of retrying blindly. Keep `DEFAULT_AUTO_LYRICS_RETRY` (music-produce.ts) < MAX_LYRICS_ATTEMPTS. */
export const MAX_LYRICS_ATTEMPTS=3;
/** Reasons that say nothing about what was sung (the observation was unusable or its identity could not be verified): only these allow a new lyrics_attempt. */
const TECHNICAL_LYRICS_REASONS=['returned_model_identity_unverified','provider_identity_missing','provider_response_not_complete','coverage_incomplete','audio_not_supported'];
/** Technical = at least one reason and ALL of them technical. A substantive reason (unclear_lyrics_marker, no_observed_lyrics) or a free-text reason the model
 * claimed itself is never resampled, and neither is an empty list (nothing says the observation was unusable). */
const technicalReasons=(reasons:unknown):boolean=>Array.isArray(reasons)&&reasons.length>0&&reasons.every(reason=>typeof reason==='string'&&TECHNICAL_LYRICS_REASONS.includes(reason));
/** Reasons that decide the retry class of a stored step: the Runtime's recomputed ones (identity re-verified from the stored bytes, rule v2) win over the stored receipt's. */
const observationReasons=(lyrics:any):string[]=>Array.isArray(lyrics?.recomputed_reasons)?lyrics.recomputed_reasons:Array.isArray(lyrics?.observation_reasons)?lyrics.observation_reasons
  :lyrics?.state==='observation_needs_review'&&Array.isArray(lyrics.reasons)?lyrics.reasons:[];

/** A needs_review native review that carries NO observation and whose stored provider response (2xx, valid JSON, no candidates, non-empty promptFeedback.blockReason) is a safety block:
 * the block says nothing about what was sung, so it is the technical reason provider_response_not_complete. Recomputed from the STORED response bytes (sha-checked against the receipt),
 * so a receipt written before the Runtime recorded provider_response_blocked (error_code response_interpretation_failed) classifies the same; nothing else becomes technical. */
async function storedBlockReasons(api:FinishApi,review:any):Promise<string[]|null>{
  if(review?.method===NATIVE_AUDIO_WINDOWED_METHOD)return windowedBlockReasons(api,review);
  const ref=review?.response_material;
  if(review?.status!=='needs_review'||review.observation||review.observation_material||!ref||typeof ref.material_id!=='string'||typeof ref.sha256!=='string')return null;
  try{const bytes=await download(api,ref.material_id);if(hash(bytes)!==ref.sha256)return null;
    return providerBlockFromBytes(review.http_status,bytes)?[PROVIDER_BLOCK_LYRICS_REASON]:null;}catch{return null;}
}

/** A windowed review (needs_review, no observation) is the technical provider-block case when every SENT leaf window that has no observation is a stored provider safety block
 * (its own response bytes, sha-checked) and no sent leaf is failed or of unknown outcome: the blocked window was split once and a half stayed blocked (or it was too short to split).
 * Leaves that were never sent (`planned`: the run stopped at the blocked window) carry no evidence either way and are ignored. */
async function windowedBlockReasons(api:FinishApi,review:any):Promise<string[]|null>{
  if(review?.status!=='needs_review'||review.observation||review.observation_material||!Array.isArray(review.windowed?.windows))return null;
  const sent=(review.windowed.windows as any[]).filter(window=>window?.status!=='split'&&window?.status!=='planned');
  if(!sent.length||sent.some(window=>['failed','submission_unknown','submitting'].includes(window?.status)))return null;
  const bad=sent.filter(window=>!window.observation);
  if(!bad.length)return null;
  try{for(const window of bad){const ref=window.response_material;
    if(!ref||typeof ref.material_id!=='string'||typeof ref.sha256!=='string')return null;
    const bytes=await download(api,ref.material_id);if(hash(bytes)!==ref.sha256||!providerBlockFromBytes(window.http_status,bytes))return null;}
    return [PROVIDER_BLOCK_LYRICS_REASON];}catch{return null;}
}

/** A dual step that already carries a major both models heard (its own failing lines, or - for a recheck-phase failure - the initial report's): that major is final, so the
 * step is never a technical retry (a new lyrics_attempt would observe a new pair and the known major would disappear). Mirrors the Runtime's dual rule. */
const dualKnownMajor=(lyrics:any):boolean=>[...(Array.isArray(lyrics?.failing_lines)?lyrics.failing_lines:[]),...(Array.isArray(lyrics?.initial_failing_lines)?lyrics.initial_failing_lines:[])]
  .some((line:any)=>line?.tier==='major');
/** A dual report's failing / disputed lines in step-result terms (both heard texts side by side). */
const dualStepLines=(lines:unknown)=>(Array.isArray(lines)?lines:[]).map((item:any)=>({key:String(item?.key??''),status:item?.status??null,tier:item?.tier??null,reason:item?.reason??null,
  line_id:item?.line_id??null,expected:String(item?.expected_text??''),heard_gemini:String(item?.heard?.gemini??''),heard_qwen:String(item?.heard?.qwen??''),rates:item?.rates??null}));
/** Technical failure of the lyrics observation: no usable observation exists (or its only problems are technical), so a new idempotency generation cannot double-submit anything known. */
function technicalLyricsFailure(lyrics:any):boolean{
  const state=lyrics?.state;if(typeof state!=='string')return false;
  if(dualKnownMajor(lyrics))return false;
  if(state==='unavailable')return lyrics.transient!==true;
  if(state==='observation_needs_review')return technicalReasons(lyrics.reasons);
  if(state==='checked')return lyrics.verdict==='inconclusive'&&technicalReasons(observationReasons(lyrics));
  return state.startsWith('observation_')&&!['observation_submission_unknown','observation_pending'].includes(state);
}
/** A result the current rule may score differently: any older-rule result, an observation-stage needs_review (its observation may be usable now), or an inconclusive one an
 * older identity table produced (identity not re-verified). */
function staleLyricsResult(lyrics:any):boolean{
  if(lyrics?.state==='observation_needs_review'||toPron(lyrics))return true;
  return lyrics?.state==='checked'&&lyrics.verdict==='inconclusive'&&lyrics.identity_reverified!==true&&observationReasons(lyrics).includes('returned_model_identity_unverified');
}

/** What the lyrics step does in this run: reuse the stored result, redo only that step (technical failure + higher lyrics_attempt), or re-evaluate the stored observation (lyrics_reevaluate).
 * Refusals happen before any request: an unknown outcome is never resubmitted, a real verdict (pass, needs_human, failed) or a substantive reason is never retried. */
type WindowedFallback={fallback_for_review_id:string};
type LyricsPlan={attempt:number;rerun:boolean;reevaluate:boolean;history:Record<string,unknown>[];windowed:WindowedFallback|null};
async function planLyrics(input:FinishInput,steps:Steps,api:FinishApi):Promise<LyricsPlan>{
  if(input.lyrics_check===false||!steps.has('lyrics')){
    if(input.lyrics_reevaluate===true&&input.lyrics_check!==false)fail('lyrics_reevaluate需要run_dir里已有歌词核验结果（首次运行直接核验即可，不需要重评）');
    return {attempt:input.lyrics_attempt??1,rerun:false,reevaluate:false,history:[],windowed:null};
  }
  const stored=steps.get('lyrics'),storedAttempt=Number.isInteger(stored?.attempt)?stored.attempt as number:1;
  // Omitted = the attempt already on file (a plain resume keeps working); only an EXPLICIT lower value is refused.
  const attempt=input.lyrics_attempt??storedAttempt,plain:LyricsPlan={attempt,rerun:false,reevaluate:false,history:[],windowed:null};
  if(input.lyrics_reevaluate===true){
    if(input.lyrics_attempt!==undefined&&input.lyrics_attempt!==storedAttempt)fail(`lyrics_reevaluate不新增观察，不能与不同的lyrics_attempt（${input.lyrics_attempt}，已记录第${storedAttempt}次）同用；二选一`);
    // Applied once: a later resume that still carries the flag just reuses the re-evaluated result (an older-rule result re-evaluated earlier may still go to the current rule once).
    if(stored?.reevaluated_from&&!toPron(stored))return {...plain,attempt:storedAttempt};
    if(stored?.state==='checked'&&stored.verdict!=='inconclusive'&&!toPron(stored))fail(`歌词核验已有真实判定（${stored.verdict??'无判定'}，第${storedAttempt}次）：lyrics_reevaluate只重评旧规则或旧身份表产生的待复核结果，真实判定不会被重评覆盖；未通过的按歌词报告返修（revision-init --from-finish）`);
    if(!staleLyricsResult(stored))fail(`第${storedAttempt}次歌词核验的结果（state=${stored?.state??'无'}，verdict=${stored?.verdict??'无'}）不是旧规则或旧身份表产生的待复核结果，lyrics_reevaluate不适用（按最新规则重评不会改变它）`);
    if(!storedPair(stored))fail('已记录的歌词核验没有观察 review_id，无法重评；这种结果只能用技术性重试（lyrics_attempt）重新观察');
    return {attempt:storedAttempt,rerun:false,reevaluate:true,history:[],windowed:null};
  }
  if(attempt<storedAttempt)fail(`run_dir里的歌词核验已记录第${storedAttempt}次尝试，lyrics_attempt=${attempt}低于它而被拒绝（不会回退重做）；请把lyrics_attempt设为${storedAttempt}以沿用已记录结果`);
  if(attempt===storedAttempt)return plain;
  // A step stored before reasons were recomputed (observation_needs_review with no reasons): re-read the review and classify its STORED response bytes. finish.json is not rewritten here.
  let current=stored,blockedFullReview:string|null=null;
  const storedReasons:string[]=Array.isArray(stored?.reasons)?stored.reasons:[];
  // The windowed fallback applies to a FULL-SONG GEMINI review whose stored response is a provider block: it is re-proven from the stored response bytes, never taken from the step file alone.
  // Dual steps record the Gemini side separately (whichever side the step state names); a recheck-phase failure is never a full-song block.
  const geminiSide=stored?.dual_observations?.gemini,dualStep=geminiSide!==undefined;
  const geminiId=dualStep?(geminiSide?.status==='needs_review'&&!geminiSide.observation_material&&stored.phase!=='recheck'?geminiSide.review_id:null):stored?.side==='qwen'?null:stored?.observation_review_id;
  const geminiReasons:string[]=dualStep?(Array.isArray(geminiSide?.reasons)?geminiSide.reasons:[]):storedReasons;
  const mayBeBlock=(dualStep||stored?.state==='observation_needs_review')&&!stored.windowed&&typeof geminiId==='string'&&geminiId&&typeof stored.version_id==='string'
    &&(!geminiReasons.length||(geminiReasons.length===1&&geminiReasons[0]===PROVIDER_BLOCK_LYRICS_REASON));
  if(mayBeBlock){
    try{const review=await api.nativeAudioReviews.get(input.song_id,stored.version_id,geminiId),
        reasons=review?.review_id===geminiId&&review?.version_id===stored.version_id&&stored.version_id===steps.get('register')?.version_id&&review?.method!==NATIVE_AUDIO_WINDOWED_METHOD?await storedBlockReasons(api,review):null;
      if(reasons){blockedFullReview=geminiId as string;if(!storedReasons.length&&stored.observation_review_id===geminiId)current={...stored,reasons,reasons_recomputed_from_stored_response:true};}}catch{/* unreadable review: keep the stored (non-technical) classification */}
  }
  if(stored?.verdict!=='failed'&&dualKnownMajor(stored))fail(`第${storedAttempt}次歌词核验已有两模型共同判定的重大问题（${[...(stored.failing_lines??[]),...(stored.initial_failing_lines??[])].filter((l:any)=>l?.tier==='major').map((l:any)=>l.line_id??l.key).join('、')}）：这是最终结论，复核或观察的技术失败不改变它，不能用lyrics_attempt=${attempt}重做；按歌词报告返修（revision-init --from-finish）`);
  if(stored?.state==='checked'&&!technicalLyricsFailure(stored)){
    if(stored.verdict==='inconclusive')fail(`歌词核验待复核（第${storedAttempt}次）的原因不是技术性的（${observationReasons(stored).join('、')||'无记录'}）：实质性原因不重新采样，不能用lyrics_attempt=${attempt}重做；若该结果由旧规则或旧身份表产生，可用 lyrics_reevaluate:true 只重评已记录的观察（不新增观察）`);
    fail(`歌词核验已有真实判定（${stored.verdict??'无判定'}，第${storedAttempt}次）：真实判定不重试，不能用lyrics_attempt=${attempt}重做；未通过的按歌词报告返修（revision-init --from-finish）`);
  }
  if(stored?.state==='observation_submission_unknown'||stored?.state==='observation_pending')fail(`第${storedAttempt}次歌词识别的提交结果未知或仍在进行（${stored.state}）：绝不重提；先GET该母带版本的native-audio-reviews（review_id=${stored.observation_review_id??'未记录'}）确认终态，不能用lyrics_attempt=${attempt}重做`);
  if(!technicalLyricsFailure(current))fail(`第${storedAttempt}次歌词核验的状态 ${JSON.stringify(stored?.state??null)} 不是技术性失败（原因：${observationReasons(current).join('、')||'无记录'}），不能用lyrics_attempt=${attempt}重做`);
  // A windowed attempt that failed technically is redone windowed from the same blocked full-song review: the full-song request of this master is known to be blocked.
  const priorWindowed=typeof stored?.windowed?.fallback_for_review_id==='string'&&stored.windowed.fallback_for_review_id?stored.windowed.fallback_for_review_id as string:null;
  const fallback=blockedFullReview??priorWindowed;
  return {attempt,rerun:true,reevaluate:false,windowed:fallback?{fallback_for_review_id:fallback}:null,history:[...(Array.isArray(stored.previous_attempts)?stored.previous_attempts:[]),
    {attempt:storedAttempt,state:stored.state,...(stored.verdict?{verdict:stored.verdict}:{}),observation_review_id:stored.observation_review_id??null,reason:String(stored.reason??stored.note??'').slice(0,300),
      ...(current!==stored?{recomputed_reasons:current.reasons}:{}),...(stored.windowed?{windowed:true}:{}),...(stored.side?{side:stored.side}:{}),...(stored.phase?{phase:stored.phase}:{}),
      ...(stored.dual_observations?{dual_observations:stored.dual_observations}:{})}]};
}

/** Lines the user must judge, with timecodes from the prescreen / alignment line list already in the run. `line` of the prescreen is the 1-based index of the lyric
 * line, so a line_id is matched by its index in the lyrics document and confirmed by its text; failing that by a unique text match; otherwise the timing stays null. */
const normalizedText=(value:unknown)=>String(value??'').replace(/[\s\p{P}\p{S}]/gu,'');
function attentionWithTimings(unclear:Array<{line_id:string;expected:string;heard:string;consensus?:string;heard_by?:unknown}>,document:any,prescreenLines:any[]){
  const flat:Array<{line_id:string;text:string}>=(document?.sections??[]).flatMap((section:any)=>(section.lines??[]).map((line:any)=>({line_id:line.line_id,text:line.text})));
  const num=(value:unknown)=>typeof value==='number'&&Number.isFinite(value)?value:null;
  return unclear.map(item=>{
    const index=flat.findIndex(line=>line.line_id===item.line_id),text=normalizedText(index>=0?flat[index]!.text:item.expected);
    let hit=index>=0?prescreenLines.find(line=>line?.line===index+1&&normalizedText(line.text)===text):undefined;
    if(!hit&&text){const same=prescreenLines.filter(line=>normalizedText(line?.text)===text);if(same.length===1)hit=same[0];}
    return {line_id:item.line_id,expected:item.expected,heard:item.heard,start:num(hit?.start),end:num(hit?.end),...dualAttentionFields(item)};
  });
}
/** Dual-model lines carry whether both models agreed (`agreed`) or not (`disputed` = 未达成共识) and both heard texts; single-model lines carry neither. */
const dualAttentionFields=(item:any)=>({...(item?.consensus==='agreed'||item?.consensus==='disputed'?{consensus:item.consensus}:{}),
  ...(item?.heard_by&&typeof item.heard_by==='object'?{heard_by:{gemini:String(item.heard_by.gemini??''),qwen:String(item.heard_by.qwen??'')}}:{})});
const attentionWithoutTimings=(lyrics:any)=>(Array.isArray(lyrics?.unclear_lines)?lyrics.unclear_lines:[]).map((item:any)=>({line_id:String(item.line_id),expected:String(item.expected??''),heard:String(item.heard??''),start:null,end:null,...dualAttentionFields(item)}));
/** The lyrics block of the revision dossier template: the dual report's final failing lines (common + consensus) and its disputed lines, separately. */
const lyricsFindings=(lyrics:any)=>lyrics?.state==='checked'&&lyrics.rule_version===LYRICS_RULE_PRON&&lyrics.pronunciation
  ?{rule_version:lyrics.rule_version,verdict:lyrics.verdict??null,report_material:lyrics.report_material??null,decisive_match:lyrics.pronunciation.decisive_match??null,min_match:lyrics.pronunciation.min_match??null,
    weak_lines:Array.isArray(lyrics.pronunciation.weak_lines)?lyrics.pronunciation.weak_lines:[]}
  :lyrics?.state==='checked'&&lyrics.rule_version===LYRICS_RULE_DUAL&&Array.isArray(lyrics.failing_lines)
  ?{rule_version:lyrics.rule_version,verdict:lyrics.verdict??null,report_material:lyrics.report_material??null,failing_lines:lyrics.failing_lines,disputed_lines:Array.isArray(lyrics.disputed_lines)?lyrics.disputed_lines:[]}:null;
/** Keeps `lyrics_findings` of the written template equal to the current lyrics step (revision-init leaves this block out of the dossier it writes). */
function syncLyricsFindings(path:unknown,lyrics:any){
  if(typeof path!=='string'||!existsSync(path))return;
  try{const saved=JSON.parse(readFileSync(path,'utf8')),findings=lyricsFindings(lyrics);
    if(canonical(saved.lyrics_findings??null)===canonical(findings))return;
    if(findings===null)delete saved.lyrics_findings;else saved.lyrics_findings=findings;
    writeFileSync(path,JSON.stringify(saved,null,2)+'\n');}catch{/* an unreadable template is left for revision-init to report */}
}

/** Graph nodes of the chain for one source version; ids and keys are unique per version (and attempt). */
function chainPlan(versionId:string,attempt:number,instrumental=false){
  const stem=`finish-${versionId}${attempt>1?`-r${attempt}`:''}`;
  const stemConfig=NODE_DEFINITIONS['tool.audio.separate_stems'].config_schema.parse({...FROZEN.stem});
  // Equal stem gains preserve the original balance for instrumental music (instrumental = original - vocal estimate).
  const mixConfig=NODE_DEFINITIONS['tool.audio.mix_master'].config_schema.parse({mix:instrumental?{...clone(FROZEN.mix),instrumental:{gain_db:0,stereo_balance:0}}:clone(FROZEN.mix),master:clone(FROZEN.master)});
  const tool=(suffix:string,typeId:'tool.audio.separate_stems'|'tool.audio.mix_master'|'tool.audio.listening_copy',config:Record<string,unknown>,title:string)=>
    ({id:`${stem}-${suffix}`,kind:'tool' as const,title,params:{type_id:typeId,...config},ports:portsForNodeConfig(typeId,config)});
  const ids={source:`${stem}-src`,stems:`${stem}-stems`,mix:`${stem}-mix`,listen:`${stem}-listen`};
  const listenConfig=NODE_DEFINITIONS['tool.audio.listening_copy'].config_schema.parse({});
  const edge=(a:string,ap:string,b:string,bp:string)=>({id:`${a}.${ap}-${b}.${bp}`,from_node:a,from_port:ap,to_node:b,to_port:bp});
  return {ids,key:(suffix:string)=>`${stem}-${suffix}`,
    tools:[tool('stems','tool.audio.separate_stems',stemConfig,`母带后期·分轨 ${versionId.slice(-8)}`),tool('mix','tool.audio.mix_master',mixConfig,`母带后期·混音母带 ${versionId.slice(-8)}`),
      tool('listen','tool.audio.listening_copy',listenConfig,`母带后期·试听副本 ${versionId.slice(-8)}`)],
    edges:[edge(ids.source,'audio',ids.stems,'audio'),edge(ids.source,'audio',ids.mix,'original_audio'),edge(ids.stems,'vocal',ids.mix,'vocal'),
      edge(ids.stems,'instrumental',ids.mix,'instrumental'),edge(ids.mix,'master',ids.listen,'audio')]};
}

export async function finishSong(input:FinishInput,api:FinishApi,tools:FinishTools):Promise<{state:ItemState;summary:any}>{
  assertFrozenInput(input);
  const root=resolve(input.run_dir);mkdirSync(root,{recursive:true});
  const bindingPath=join(root,'review-budget-binding.json'),binding=existsSync(bindingPath)?JSON.parse(readFileSync(bindingPath,'utf8')):null;
  if(binding&&input.review_budget_dir!==undefined&&resolve(input.review_budget_dir)!==binding.scope_dir)fail('review_budget_dir已冻结，不可更换scope重置预算');
  const budgetScope=binding?.scope_dir??input.review_budget_dir;
  const modelReview=input.model_review===true,reviewBudget=modelReview?FinishReviewBudget.open(root,input.song_id,input.version_id,input.review_round_limit,budgetScope):null,steps=new Steps(root);
  if(reviewBudget&&!binding)writeFileSync(bindingPath,JSON.stringify({scope_dir:resolve(budgetScope??root)},null,2)+'\n',{flag:'wx'});
  if(reviewBudget&&input.lyrics_attempt!==undefined&&input.lyrics_attempt>reviewBudget.limit)fail(`lyrics_attempt=${input.lyrics_attempt}超过已冻结review_round_limit=${reviewBudget.limit}；保留原报告，不新增观察或换run重提`);
  const clock=tools.clock??REAL_CLOCK,attempt=input.postproduction_attempt??1,lyricsPlan:LyricsPlan=modelReview?await planLyrics(input,steps,api):{attempt:1,rerun:false,reevaluate:false,history:[],windowed:null};
  /** Failed status pushes never fail the step; they are listed in the summary warnings. */
  const pushWarnings:string[]=[];let projectId:string|null=null;
  /** Facts that are not persisted as steps (a transient or skipped lyrics result). */
  const volatile:Record<string,unknown>={};
  const pushStatus=async(state:string,summary:Record<string,unknown>)=>{
    if(!api.music.pushPipelineRun||!projectId)return;
    try{await api.music.pushPipelineRun(`finish:${input.song_id}:${input.version_id}`,{kind:'finish',project_id:projectId,song_id:input.song_id,version_id:input.version_id,state,summary:boundedSummary(summary)});}
    catch(e){const text=`流水线页面状态推送失败（不影响后期）：${message(e,200)}`;if(!pushWarnings.includes(text))pushWarnings.push(text);}
  };
  /** The documented hand-offs after finish (plan W5): no hand-written JSON, no hand-computed hashes. */
  const handoffCommands=()=>({
    revision_init:steps.get('source')?.plan_bundle===null?null:`acp music-eval revision-init --from-finish ${root}`,
    revision_seal:steps.get('source')?.plan_bundle===null?null:'acp music-eval revision-seal --dossier <revision-init 输出的 dossier_path>',
    release_prepare:`acp music-eval release-prepare --song ${input.song_id} --finish-run ${root}`});
  /** Latest known facts, rebuilt from the step results only, so a resume reports the same thing as the first run.
   * `warnings` stays the first key: it must be seen first. */
  const snapshot=():Record<string,unknown>=>{
    const out:Record<string,unknown>={warnings:[...stepWarnings(),...pushWarnings],run_dir:root,native_version_id:input.version_id,model_review_required:modelReview,...(reviewBudget?{review_budget:reviewBudget.summary()}:{} )};
    const stems=steps.get('chain_stems'),mix=steps.get('chain_mix'),copy=steps.get('chain_listen'),reg=steps.get('register'),files=steps.get('files'),mp3=steps.get('mp3'),
      lyrics=(volatile.lyrics as any)?.transient?volatile.lyrics:steps.has('lyrics')?steps.get('lyrics'):volatile.lyrics,report=steps.get('report');
    if(steps.has('graph'))out.postproduction={attempt,nodes:steps.get('graph').node_ids,stems_job_id:stems?.job_id??null,mix_job_id:mix?.job_id??null,listening_copy_job_id:copy?.job_id??null,listening_copy:copy?.outputs.audio??null};
    if(reg)Object.assign(out,{master_version_id:reg.version_id,finalize_version_id:reg.version_id,finalize_audio_role:'master',finalize_candidate:{material_id:reg.material_id,sha256:reg.sha256}});
    if(files)Object.assign(out,{master:files.master,mix_state:files.mix_state,master_measurement:files.master_measurement,mix_warnings:files.mix_warnings});
    if(mp3)out.mp3=mp3.mp3;
    if(steps.has('mp3_material'))out.mp3_asset={...steps.get('mp3_material'),version_id:reg?.version_id??null,role:'result',label:'mp3_320k'};
    if(lyrics!==undefined){
      out.lyrics=lyrics;
      // pass and needs_human reports are the ones a finalization may carry (needs_human only with the user's own approval on the page).
      out.lyrics_report=lyrics?.state==='checked'&&(lyrics.verdict==='pass'||lyrics.verdict==='needs_human')&&lyrics.report_material?{material_id:lyrics.report_material.material_id,sha256:lyrics.report_material.sha256}:null;
      if(lyrics?.state==='checked'&&lyrics.verdict==='needs_human')out.lyrics_attention=volatile.attention??attentionWithoutTimings(lyrics);
    }
    if(steps.has('evaluation'))out.evaluation_dir=join(root,'evaluation');
    if(volatile.brief_review!==undefined)out.brief_review=volatile.brief_review;
    if(steps.has('prescreen')){const {lines:_lines,...shown}=steps.get('prescreen');out.prescreen=shown;}
    if(report)Object.assign(out,{tracks:report.tracks,verdict:report.verdict,decision:report.decision,unresolved:report.unresolved,human_form:report.human_form,human_form_optional:true,score_abc:report.score_abc,revision_template:report.revision_template,revision_capability:report.revision_capability,source_format:report.source_format,
      ...(report.dual_consensus?{dual_consensus:report.dual_consensus,revision_consensus:report.revision_consensus??null}:{}),next_commands:handoffCommands()});
    return out;
  };
  const stepWarnings=():string[]=>{
    const out:string[]=[],prescreen=steps.get('prescreen'),brief=volatile.brief_review as any;
    if(steps.get('source')?.source_format?.bits_per_sample===16)out.push('原生Comfy源为真实PCM16；派生母带按原24bit质量规格处理，不代表恢复原音精度。');
    if(steps.get('source')?.plan_bundle===null)out.push('本原生Comfy源没有可恢复计划包；逐句计划预筛和现有恢复改谱命令不可用，实际ABC单独保留。');
    for(const side of Object.values(brief?.sides??{}) as any[])if(side?.state==='unavailable')out.push(`Brief歌词对照听审（${side.review_id}，${side.model}）不可用，已跳过：${side.review_state}${side.reason?`；${side.reason}`:''}。两模型盲审与共识已保留，该听审没有重提；之后若对账为observed，resume retry_finish会自动纳入。`);
    // A one-sided successful Brief review is recorded (evaluation dual consensus: brief_one_sided), never dropped silently, and never final on its own.
    const briefSides=Object.values(brief?.sides??{}) as any[],onlyOne=briefSides.filter(s=>s?.state==='included');
    if(briefSides.length===2&&onlyOne.length===1)out.push(`Brief对照听审只有 ${onlyOne[0].model}（${onlyOne[0].review_id}）成功：已记录其Brief符合度结论，但单模型结论不是最终结论（Brief项不做定向复核；两模型Brief结论不一致或只有一方时保持未达成共识，由用户试听判断）。`);
    if(brief?.state==='unavailable'&&!brief.sides)out.push(`Brief歌词对照听审（${brief.review_id}）不可用，已跳过（brief_review: unavailable）：${brief.review_state}${brief.reason?`；${brief.reason}`:''}。盲审结果已保留，评测报告/质量报告/真人试听计划只按已有听审生成，该听审没有重提；歌词由歌词核验单独把关，真人页面试听是最终依据。之后若该听审对账为observed，resume retry_finish会自动纳入。`);
    if(prescreen?.state==='unavailable')out.push(`逐句预筛不可用（不阻断，但没有逐句提示）：${prescreen.reason}`);
    if(steps.get('compare')?.state==='unavailable')out.push(`父子音频PCM比较不可用（派生只能由链上派生证明评分）：${steps.get('compare').reason}`);
    return out;
  };
  steps.onDone=name=>pushStatus('finish_running',{...snapshot(),step:name});
  const finishWith=async(state:ItemState,summary:Record<string,unknown>)=>{await pushStatus(state,summary);return {state,summary};};

  try{
  const source=await steps.run('source',async()=>{
    const song=await api.songs.get(input.song_id),version=await api.songs.version(input.song_id,input.version_id);
    projectId=song.project_id;
    const pick=(label:string)=>version.assets.find((a:any)=>a.label===label)??fail(`版本缺${label}资产`);
    const audio=pick('audio'),bundle=version.assets.find((a:any)=>a.label==='plan_bundle'),dir=join(root,'source');mkdirSync(dir,{recursive:true});
    const meta=await api.getMaterialV2(audio.material_id),ext=EXT[meta.mime_type]??fail(`不支持的原音MIME ${meta.mime_type}`);
    const save=async(asset:any,name:string)=>{const bytes=await download(api,asset.material_id);if(hash(bytes)!==asset.sha256)fail(`${name}字节与版本登记不符`);writeFileSync(join(dir,name),bytes);return {path:join(dir,name),sha256:asset.sha256};};
    if(!bundle){
      const evidence=pick('native_comfy_source_evidence'),identity=(r:any)=>({material_id:r.material_id,sha256:r.sha256});
      const proof=await api.music.admitNativeComfySource(input.song_id,{job_id:input.job_id,evidence:identity(evidence)});
      if(proof.admission!=='accepted_source_only'||proof.source?.kind!=='comfy_native_yue2_cloud_generate'||
        !isDeepStrictEqual(proof.assets,version.assets)||!isDeepStrictEqual(proof.lyrics,version.lyrics)||!isDeepStrictEqual(proof.audio,identity(audio))||!isDeepStrictEqual(proof.evidence,identity(evidence)))fail('无计划源未通过Runtime原生Comfy来源验证或冻结版本不一致');
      const abcAsset=pick('abc');if(!isDeepStrictEqual(proof.abc,identity(abcAsset)))fail('Runtime原生ABC与冻结版本不一致');
      const abc=await save(abcAsset,'score.abc');
      return {project_id:song.project_id,brief:version.brief,lyrics:lyricsText(version.lyrics),audio:{...await save(audio,`original_audio.${ext}`),material_id:audio.material_id},
        plan_bundle:null,score_abc:abc,dossier:proof.dossier,source_format:proof.source_format,
        revision_capability:{state:'unavailable',reason:'native_comfy_source_has_no_restorable_plan_bundle'}};
    }
    const plan=await save(bundle,'plan_bundle.zip');let abc:Buffer|undefined;try{abc=inspectRevisionParentPlan(readFileSync(plan.path)).members.get('score.abc');}catch{}
    if(abc)writeFileSync(join(dir,'score.abc'),abc);
    const dossier:any=((await api.getMaterialV2(bundle.material_id)).metadata_json as any)?.music_source_refs?.creative_dossier??null;
    return {project_id:song.project_id,brief:version.brief,lyrics:lyricsText(version.lyrics),audio:{...await save(audio,`original_audio.${ext}`),material_id:audio.material_id},plan_bundle:plan,
      score_abc:abc?ref(join(dir,'score.abc')):null,dossier:dossier&&{material_id:dossier.material_id,sha256:dossier.sha256},source_format:null,revision_capability:{state:'available'}};
  });
  projectId=source.project_id;

  // ---- on-chain post-production: graph nodes + GraphJobs --------------------------------------------------------------
  const plan=chainPlan(input.version_id,attempt,source.brief.kind==='instrumental');
  const graph=await steps.run('graph',()=>ensureChainGraph(api,source.project_id,plan,source.audio.material_id,input.version_id));
  const job=(suffix:'stems'|'mix'|'listen',label:string,waitSec:number)=>runNodeJob(api,clock,source.project_id,plan.ids[suffix],plan.key(suffix),label,waitSec);
  const stemsJob=await steps.run('chain_stems',async()=>{const j=await job('stems','分轨',input.chain_wait_sec?.stems??WAIT_SEC.stems);return jobResult(api,j,['vocal','instrumental','report'],'分轨');});
  const mixJob=await steps.run('chain_mix',async()=>{const j=await job('mix','混音母带',input.chain_wait_sec?.mix??WAIT_SEC.mix);return jobResult(api,j,['master','mix','mix_float','report'],'混音母带');});
  const copyJob=await steps.run('chain_listen',async()=>{const j=await job('listen','试听副本',input.chain_wait_sec?.listening_copy??WAIT_SEC.listening_copy);return jobResult(api,j,['audio'],'试听副本');});

  // ---- derived master version, assembled from node outputs only -------------------------------------------------------
  const nativeAudio:MatRef={material_id:source.audio.material_id,sha256:source.audio.sha256};
  const chain=(()=>{
    const o=(job:{outputs:Record<string,MatRef>},port:string)=>job.outputs[port]!;
    const vocal=o(stemsJob,'vocal'),inst=o(stemsJob,'instrumental'),mastered=o(mixJob,'master'),mixed=o(mixJob,'mix'),mixFloat=o(mixJob,'mix_float');
    return {mastered,derived:[
      {...mastered,role:'master',label:'master',source:'mastered',source_refs:[vocal,inst,nativeAudio]},
      {...vocal,role:'stem',label:'vocal',source:'separated',source_refs:[nativeAudio]},
      {...inst,role:'stem',label:'instrumental',source:'separated',source_refs:[nativeAudio]},
      {...mixed,role:'stem',label:'mix',source:'mixed',source_refs:[vocal,inst]},
      {...mixFloat,role:'stem',label:'mix_float',source:'mixed',source_refs:[vocal,inst]},
      {...o(stemsJob,'report'),role:'qc_report',label:'stems_report',source:'derived',source_refs:[nativeAudio]},
      {...o(mixJob,'report'),role:'qc_report',label:'mix_master_report',source:'derived',source_refs:[nativeAudio,vocal,inst]}]};
  })();

  // ---- files for the local evaluation: downloaded, sha-checked against the registered master version (or, before it exists, against the node outputs) ----
  const buildFiles=async(assets:Array<{role:string;label:string;material_id:string;sha256:string}>,what:string)=>{
    const dir=join(root,'chain');mkdirSync(dir,{recursive:true});
    const grab=async(role:string,label:string,name:string)=>{
      const asset=assets.find((a:any)=>a.role===role&&a.label===label)??fail(`${what}缺少${role}/${label}资产`);
      const bytes=await download(api,asset.material_id);if(hash(bytes)!==asset.sha256)fail(`${label}下载字节与${what}登记不符`);
      writeFileSync(join(dir,name),bytes);return {path:join(dir,name),sha256:asset.sha256};
    };
    const out={master:await grab('master','master','master.wav'),vocal:await grab('stem','vocal','vocal.wav'),instrumental:await grab('stem','instrumental','instrumental.wav'),
      mix:await grab('stem','mix','mix.wav'),mix_float:await grab('stem','mix_float','mix_float.wav'),
      stems_report:await grab('qc_report','stems_report','stems-report.json'),mix_report:await grab('qc_report','mix_master_report','mix-master-report.json')};
    // The node report embeds the mix-master receipt; its paths belong to a deleted Runtime temp dir, so a replayable receipt
    // directory is rebuilt from the verified bytes for the MP3 derivation (python replays the PCM from these files).
    const report=JSON.parse(readFileSync(out.mix_report.path,'utf8'));
    const receipt=report?.receipt,receiptFiles=receipt?.files;
    if(report?.schema!=='acp-tool-audio-mix-master-report-v1'||!receiptFiles)throw new FinishBlocked([{code:'mix_report_invalid',detail:'混音母带节点报告缺少acp-tool-audio-mix-master-report-v1的内嵌回执',next:'报告来自Runtime节点输出，无法本地修补；检查Runtime版本后用新的postproduction_attempt重做。'}]);
    const mixDir=fresh(join(root,'mix'));mkdirSync(mixDir,{recursive:true});
    const place:Record<string,FileRef>={original_audio:source.audio,vocal_wav:out.vocal,instrumental_wav:out.instrumental,mixed_audio:out.mix,mix_float:out.mix_float,master:out.master};
    for(const [role,file] of Object.entries(place)){
      const entry=receiptFiles[role];
      if(!entry?.path||entry.sha256!==file.sha256)throw new FinishBlocked([{code:'mix_report_inconsistent',detail:`节点报告回执的${role}与母带版本资产的sha不一致`,next:'不要继续使用该输出；检查Runtime后用新的postproduction_attempt重做。'}]);
      const target=resolve(mixDir,entry.path);
      if(!target.startsWith(resolve(mixDir)+sep))throw new FinishBlocked([{code:'mix_report_inconsistent',detail:`节点报告回执的${role}路径越出目录：${entry.path}`,next:'报告被改动或格式异常；用新的postproduction_attempt重做。'}]);
      mkdirSync(dirname(target),{recursive:true});copyFileSync(file.path,target);
    }
    writeFileSync(join(mixDir,'mix-master-receipt.json'),JSON.stringify(receipt,null,2)+'\n');
    return {...out,mix_receipt:ref(join(mixDir,'mix-master-receipt.json')),
      master_measurement:{integrated_lufs:Number(report.master_measurement?.integrated_lufs),true_peak_dbtp:Number(report.master_measurement?.true_peak_dbtp),lra_lu:Number(report.master_measurement?.loudness_range_lu)},
      mix_state:report.state??null,mix_warnings:report.warnings??[]};
  };
  const deriveMp3=(files:{mix_receipt:FileRef})=>{
    const out=fresh(join(root,'mp3')),r=tools.python('mix-master',{derive_mp3:{mix_receipt:files.mix_receipt,output_dir:out}});
    if(r.refused)throw new FinishBlocked([{code:'mp3_derivation_refused',detail:`MP3派生被拒绝：${JSON.stringify(r.result).slice(0,500)}`,next:'MP3只用于分发；检查母带回执重放，必要时用新的postproduction_attempt重做后期。'}]);
    return {mp3:ref(join(out,r.result.mp3.path)),receipt:ref(join(out,'mp3-derivation-receipt.json'))};
  };
  let files!:Awaited<ReturnType<typeof buildFiles>>,mp3!:ReturnType<typeof deriveMp3>;
  // attach_mp3: only a new run of a native version that has no master version yet (a version is immutable and its idempotency key is bound to its content).
  let mp3Asset:MatRef|null=steps.has('mp3_material')?steps.get('mp3_material'):null;
  const attach=input.attach_mp3===true&&!steps.has('register')&&await (async()=>{
    const list=await api.songs.versions(input.song_id);
    return !list.versions.some((v:any)=>v.parent_version_id===input.version_id&&(v.assets??[]).some((a:any)=>a.role==='master'));
  })();
  if(attach||mp3Asset){
    files=await steps.run('files',()=>buildFiles(chain.derived,'节点输出'));
    mp3=await steps.run('mp3',()=>deriveMp3(files));
    mp3Asset=await steps.run('mp3_material',async()=>{
      const bytes=readFileSync(mp3.mp3.path);if(hash(bytes)!==mp3.mp3.sha256)fail('MP3文件在派生后被改动');
      const up=await api.registerBinaryMaterial({type_id:'audio',mime_type:'audio/mpeg',retention_class:'project',project_id:source.project_id,name:'master_320k.mp3',source:'acp-music-finish'},bytes);
      if(up.sha256!==hash(bytes))fail('登记素材SHA不符');
      return {material_id:up.material_id,sha256:up.sha256};
    });
  }

  const master=await steps.run('register',async()=>{
    const native=await api.songs.version(input.song_id,input.version_id);
    const mastered=chain.mastered;
    const derived=[...chain.derived,...(mp3Asset?[{...mp3Asset,role:'result',label:'mp3_320k',source:'derived',source_refs:[mastered]}]:[])];
    try{
      const created=await api.songs.createVersion(input.song_id,{idempotency_key:`${input.version_id}-finish-master-v2`,parent_version_id:input.version_id,brief:native.brief,lyrics:native.lyrics,
        assets:[...native.assets,...derived],usage:native.usage,license_snapshots:native.license_snapshots??[],
        notes:'自动后期（Runtime链上节点）：Demucs CPU分轨、固定混音/母带，目标 -16 LUFS / -1.6 dBTP，真峰上限 -1.5 dBTP。原版与原音保留；未选版、未定稿、未登记用户认可。'} as any);
      const created_master=(created.assets??[]).find((a:any)=>a.role==='master');
      if(!created.version_id||(created.assets&&(created_master?.material_id!==mastered.material_id||created_master?.sha256!==mastered.sha256)))fail('Runtime返回的母带版本与提交的节点输出不一致');
      return {version_id:created.version_id as string,material_id:mastered.material_id,sha256:mastered.sha256,assets:derived.map(a=>({role:a.role,label:a.label,material_id:a.material_id,sha256:a.sha256}))};
    }catch(e){
      if(transient(e)||!(e as any)?.status)throw e;
      throw new FinishBlocked([{code:'master_version_rejected',detail:`Runtime拒绝登记派生母带版本：${message(e)}`,next:'核对原生版本资产与节点输出；这是确定性拒绝，同样内容重试不会改变。'}]);
    }
  });

  if(!(attach||mp3Asset)){
    files=await steps.run('files',async()=>buildFiles((await api.songs.version(input.song_id,master.version_id)).assets,'母带版本'));
    mp3=await steps.run('mp3',()=>deriveMp3(files));
  }

  // ---- lyrics check on the MASTER version (derived-master listening copy source) --------------------------------------
  /** The review the last observeLyrics call saw: a windowed attempt records its window plan/outcome in the step result. */
  let seenReview:any=null;
  const windowedMeta=():Record<string,any>=>{
    const planned=lyricsPlan.windowed,review=seenReview?.windowed&&seenReview.method===NATIVE_AUDIO_WINDOWED_METHOD?seenReview:null;
    if(!planned&&!review)return {};
    const windows=Array.isArray(review?.windowed?.windows)?review.windowed.windows:[];
    return {windowed:{fallback_for_review_id:review?.windowed?.fallback_for_review_id??planned?.fallback_for_review_id??null,method:review?.method??NATIVE_AUDIO_WINDOWED_METHOD,coverage:review?.coverage??null,
      review_id:review?.review_id??null,window_count:review?.windowed?.window_count??null,
      windows:windows.map((w:any)=>({window_id:w.window_id,k:w.k,n:w.n,half:w.half??null,start_sample:w.start_sample,end_sample:w.end_sample,status:w.status,error_code:w.error_code??null}))}};
  };
  type Side='gemini'|'qwen';
  const SIDES:readonly Side[]=['gemini','qwen'];
  const sideSummary=(review:any)=>({review_id:review?.review_id??null,status:review?.status??null,method:review?.method??null,requested_model:review?.requested_model??null,
    observation_material:review?.observation_material??null,reasons:review?.observation?.uncertainty_reasons??[]});
  const summaries=(reviews:Record<Side,any>)=>({gemini:sideSummary(reviews.gemini),qwen:sideSummary(reviews.qwen)});
  /** Both models' requests of one stage, posted in parallel and polled to a terminal state (a POST that fails is rethrown after the other finished). */
  const observePair=async(target:string,bodies:Record<Side,Record<string,unknown>>):Promise<Record<Side,any>>=>{
    const settled=await Promise.allSettled(SIDES.map(async side=>{
      const key=`lyrics:${lyricsPlan.attempt}:${side}`,reservation=reviewBudget?.reserve(key,'lyrics',reviewBudget.round('lyrics',lyricsPlan.attempt),String(bodies[side].idempotency_key));
      if(reviewBudget&&!reservation)return {status:'failed',review_id:null,error_code:'review_round_limit_exhausted',observation:null};
      let review:any;
      if(reservation&&!reservation.fresh){
        const id=reservation.reservation.outcome?.review_id;
        // A transport break before a handle was saved is an unknown submission, NOT permission to POST again.
        review=id?await api.nativeAudioReviews.get(input.song_id,target,id):{status:'submission_unknown',review_id:null,observation:null,error_code:'reserved_request_handle_unknown'};
      }else try{review=await api.nativeAudioReviews.create(input.song_id,target,bodies[side] as any);}
      catch(e){reviewBudget?.record(key,{status:'submission_unknown',reason:message(e)});throw e;}
      reviewBudget?.record(key,review);
      for(let i=0;review.status==='submitting'&&i<90;i++){await clock.sleep(10000);review=await api.nativeAudioReviews.get(input.song_id,target,review.review_id);}
      reviewBudget?.record(key,review);
      return review;}));
    const rejected=settled.find(item=>item.status==='rejected') as PromiseRejectedResult|undefined;
    if(rejected)throw rejected.reason;
    return {gemini:(settled[0] as PromiseFulfilledResult<any>).value,qwen:(settled[1] as PromiseFulfilledResult<any>).value};
  };
  /** One side without a usable observation -> the single-model step shape it always had (state/reasons/note), tagged with the side; null = usable. */
  const sideFailure=async(side:Side,review:any,target:string):Promise<Record<string,any>|null>=>{
    const who=side==='gemini'?'Gemini':'Qwen';
    if(review.status==='submitting')return {state:'observation_pending',transient:true,version_id:target,side,observation_review_id:review.review_id,reason:`${who}原音识别仍在进行；resume会按同一幂等键继续等待，不会重提`};
    // Rule v2: a needs_review observation (uncertain: unclear markers, an identity the table does not know yet, ...) is still evidence: the Runtime decides what it means.
    if(review.status!=='observed'&&review.status!=='needs_review')return {state:`observation_${review.status}`,version_id:target,side,observation_review_id:review.review_id,reasons:review.observation?.uncertainty_reasons??[],
      note:review.status==='submission_unknown'?`${who}识别提交结果未知：不要重提，查看原review`:`${who}识别未得到可用观察；歌词未核验，不能进入真人试听`};
    if(review.observation_material)return null;
    const blocked=side==='gemini'&&!review.observation?await storedBlockReasons(api,review):null;
    // A Qwen review without an observation is a gateway reply that could not be interpreted (or whose identity the reviewer refused): it says nothing about what was sung.
    const reasons=blocked??review.observation?.uncertainty_reasons??(side==='qwen'?['provider_response_not_complete']:[]);
    return {state:'observation_needs_review',version_id:target,side,observation_review_id:review.review_id,reasons,
      note:blocked?(review.windowed?`分段窗口观察中有窗口被Gemini过滤器拦截且拆半后仍被拦截（与演唱内容无关）；歌词未核验，不能进入真人试听；技术性原因，先诊断流水线再用更高的lyrics_attempt重试（每类最多${MAX_LYRICS_ATTEMPTS}次）`:`识别请求被Gemini过滤器拦截（无候选结果，与演唱内容无关）；歌词未核验，不能进入真人试听；技术性原因，可用更高的lyrics_attempt改用分段窗口观察重新识别一次（每类最多${MAX_LYRICS_ATTEMPTS}次）`)
        :side==='qwen'&&!review.observation?`Qwen网关回复无法解析或身份未通过网关核验（与演唱内容无关）；歌词未核验，不能进入真人试听；技术性原因，可用更高的lyrics_attempt重新观察一对（每类最多${MAX_LYRICS_ATTEMPTS}次）`:'识别结果不确定且没有可交给歌词核验的观察材料；歌词未核验，不能进入真人试听'};
  };
  /** The step shape of a stage where some side has no usable observation: unknown/pending outcomes first (never resubmitted), then a substantive failure, then a technical one. */
  const pairFailure=async(reviews:Record<Side,any>,target:string):Promise<Record<string,any>|null>=>{
    const failures=(await Promise.all(SIDES.map(side=>sideFailure(side,reviews[side],target)))).filter((item):item is Record<string,any>=>item!==null);
    if(!failures.length)return null;
    return failures.find(item=>item.transient)??failures.find(item=>item.state==='observation_submission_unknown')??failures.find(item=>!technicalLyricsFailure(item))??failures[0]!;
  };
  /** Pronunciation report -> step result, from the Runtime's own report: verdict, each model's match, the decisive model and the weak lines (the revision hint). */
  const pronunciationChecked=(reviews:Record<Side,any>,r:any,target:string):Record<string,any>=>{
    const report=r?.report??{},block=report.pronunciation??{},sides:any[]=Array.isArray(block.sides)?block.sides:[],observations:any[]=Array.isArray(report.observations)?report.observations:[];
    const decisive:Side=block.decisive_model===QWEN_REQUEST_MODEL?'qwen':'gemini',lead=reviews[decisive]?.observation_material?reviews[decisive]:SIDES.map(side=>reviews[side]).find(review=>review?.observation_material)??reviews.gemini;
    // Inconclusive = no certain side: the reasons that decide the retry class are the uncertain sides' own (recomputed by the Runtime).
    const open=[...new Set(sides.filter(side=>side?.certain!==true).flatMap(side=>Array.isArray(side?.reasons)?side.reasons:[]))];
    return {state:'checked',version_id:target,observation_review_id:lead?.review_id??null,observation_material:lead?.observation_material??null,verdict:report.verdict??null,reasons:report.reasons??[],
      report_material:r?.report_material??null,...(report.rule_version?{rule_version:report.rule_version}:{}),observation_status:lead?.status??null,
      observation_reasons:[...new Set(SIDES.flatMap(side=>reviews[side]?.observation?.uncertainty_reasons??[]))],
      ...(report.verdict==='inconclusive'?{recomputed_reasons:open}:{}),identity_reverified:observations.length>0&&observations.every((o:any)=>o?.identity_reverified===true),
      dual_observations:summaries(reviews),
      pronunciation:{min_match:block.min_match??null,decisive_model:block.decisive_model??null,decisive_match:block.decisive_match??null,
        sides:sides.map(side=>({model:side.model,certain:side.certain===true,match:side.match,matched_syllables:side.matched_syllables,expected_syllables:side.expected_syllables})),
        weak_lines:(Array.isArray(block.weak_lines)?block.weak_lines:[]).map((line:any)=>({line_id:line.line_id,expected:String(line.expected_text??''),heard:String(line.heard_text??''),match:line.match}))}};
  };
  /** One pronunciation report over the sides that have a usable observation (one is enough). */
  const pronunciationReport=async(target:string,jobId:string,reviews:Record<Side,any>):Promise<Record<string,any>>=>{
    const named=Object.fromEntries(SIDES.filter(side=>reviews[side]?.observation_material).map(side=>[side,reviews[side].observation_material]));
    const r=await api.songs.checkLyrics(input.song_id,target,{job_id:jobId,pronunciation:named});
    return pronunciationChecked(reviews,r,target);
  };
  const observeLyrics=async():Promise<Record<string,any>>=>{
    // One attempt = one dual pair under its own keys; attempt n>=2 is a NEW generation, only reachable after a technical failure (planLyrics).
    const target=master.version_id,jobId=mixJob.job_id,prefix=`${target}-finish-lyrics-a${lyricsPlan.attempt}`;
    if(reviewBudget&&reviewBudget.round('lyrics',lyricsPlan.attempt)>reviewBudget.limit)return {state:'review_round_limit_exhausted',version_id:target,reason:'本歌歌词阶段累计审查预算已用满；没有新模型请求，保留已有真实报告'};
    try{
      const reviews=await observePair(target,{
        gemini:{idempotency_key:`${prefix}-gemini${lyricsPlan.windowed?'-windowed':''}`,job_id:jobId,model:input.lyrics_model??GEMINI_REQUEST_MODEL,
          ...(lyricsPlan.windowed?{windowed:true,fallback_for_review_id:lyricsPlan.windowed.fallback_for_review_id}:{})},
        qwen:{idempotency_key:`${prefix}-qwen`,job_id:jobId,model:QWEN_REQUEST_MODEL}});
      seenReview=reviews.gemini;
      // Pronunciation rule: one usable observation is enough. A side still in progress is waited for (resume, same key); a side with an unknown outcome or
      // no usable observation is left out (never resubmitted) and recorded; with no usable side at all the step keeps the single-side failure shape.
      const failures=(await Promise.all(SIDES.map(side=>sideFailure(side,reviews[side],target)))).filter((item):item is Record<string,any>=>item!==null);
      const pending=failures.find(item=>item.transient);
      if(pending||failures.length===SIDES.length)return {...(pending??(await pairFailure(reviews,target))!),dual_observations:summaries(reviews)};
      const checked=await pronunciationReport(target,jobId,reviews);
      return failures.length?{...checked,side_failures:failures.map(item=>({side:item.side,state:item.state,reasons:item.reasons??[],observation_review_id:item.observation_review_id??null}))}:checked;
    }catch(e){return {state:'unavailable',version_id:target,transient:transient(e),reason:message(e),note:'Runtime识别或歌词核验不可用；歌词未核验，不能进入真人试听'};}
  };
  /** lyrics_reevaluate: no new observation, only the pronunciation report on the stored whole-song observation(s), re-read from the Runtime (a side whose review has no
   * usable observation now is left out; one is enough). Any failure keeps the stored result on file. */
  const reevaluateLyrics=async():Promise<Record<string,any>>=>{
    const stored=steps.get('lyrics'),target=String(stored.version_id);
    const previous={state:stored.state,verdict:stored.verdict??null,rule_version:stored.rule_version??null,reasons:stored.reasons??[],observation_reasons:observationReasons(stored),
      observation_review_id:stored.observation_review_id,report_material:stored.report_material??null,...(stored.failing_lines?{failing_lines:stored.failing_lines}:{}),
      ...(stored.reevaluated_from?{reevaluated_from:stored.reevaluated_from}:{})};
    const refused=(reason:string)=>({state:'unavailable',version_id:target,transient:true,reevaluate_failed:true,reason,note:'歌词重评未完成；finish.json里的旧结果保持不变，可再次resume'});
    if(target!==master.version_id)return refused(`已记录的歌词核验属于版本 ${target}，不是当前母带 ${master.version_id}`);
    try{
      const pair=storedPair(stored)!,reviews:Record<Side,any>={gemini:null,qwen:null};
      // Only the sides that were observed (observed / needs_review; an older single step has no status) are re-read: a failed or unknown side has nothing to re-score.
      for(const side of SIDES){const ref=pair[side];if(!ref)continue;
        reviews[side]=typeof ref.review_id==='string'&&ref.review_id&&(ref.status===undefined||ref.status==='observed'||ref.status==='needs_review')?await api.nativeAudioReviews.get(input.song_id,target,ref.review_id):ref;}
      const usable=SIDES.filter(side=>(reviews[side]?.status===undefined||reviews[side].status==='observed'||reviews[side].status==='needs_review')&&reviews[side]?.observation_material);
      if(!usable.length)return refused(`已记录的观察（${SIDES.map(side=>pair[side]?.review_id).filter(Boolean).join('、')||'无'}）现在都没有可核验的观察材料；不能重评`);
      for(const side of SIDES)if(!usable.includes(side)&&reviews[side])reviews[side]={...reviews[side],observation_material:null};
      const redone=await pronunciationReport(target,mixJob.job_id,reviews);
      if(redone.state!=='checked'||redone.rule_version!==LYRICS_RULE_PRON)return refused(`读音匹配重评没有得到 ${LYRICS_RULE_PRON} 报告（Runtime返回 ${redone.rule_version??redone.state}，可能尚未加载新规则）；旧结果保持不变`);
      return {...redone,attempt:stored.attempt??1,...(stored.previous_attempts?{previous_attempts:stored.previous_attempts}:{}),reevaluated_from:previous};
    }catch(e){return refused(message(e));}
  };
  /** The attempt is persisted in the step result; earlier technical failures of a redone step are kept as previous_attempts. */
  const lyricsStep=async()=>{const result=await observeLyrics();return {...result,attempt:lyricsPlan.attempt,...windowedMeta(),...(lyricsPlan.history.length?{previous_attempts:lyricsPlan.history}:{})};};
  const keepLyrics=(r:Record<string,any>)=>!r.transient;
  // The lyrics check (Runtime, both models) and the evaluation + model listening below are independent: they run concurrently (plan 2h target, 2026-10-18).
  // Every terminal state is reported only after BOTH settled, so a summary always carries the lyrics result.
  const lyricsTask=(async():Promise<Record<string,any>|null>=>{
    if(!modelReview){volatile.lyrics={state:'not_requested',version_id:master.version_id,requires_human_review:true};return null;}
    const reconcileReserved=reviewBudget&&steps.has('lyrics')&&['observation_submission_unknown','observation_pending','unavailable'].includes(steps.get('lyrics')?.state);
    const result:Record<string,any>|null=input.lyrics_check===false?null:lyricsPlan.reevaluate?await steps.replace('lyrics',reevaluateLyrics,keepLyrics)
      :lyricsPlan.rerun||reconcileReserved?await steps.replace('lyrics',lyricsStep,keepLyrics):await steps.run('lyrics',lyricsStep,keepLyrics);
    if(!result)volatile.lyrics={state:'skipped',version_id:master.version_id};
    else if(result.transient)volatile.lyrics=result;
    return result;
  })();
  // Observed at once: a rejection while the listening phase is still running must not surface as an unhandled rejection.
  lyricsTask.catch(()=>{});

  // ---- local evaluation: QC, rubric, prescreen -------------------------------------------------------------------------
  const evalRoot=join(root,'evaluation'),track=(id:string,role:'source'|'master',file:FileRef,extra:Record<string,unknown>)=>({id,path:file.path,sha256:file.sha256,role,song_id:input.song_id,brief:source.brief,lyrics:source.lyrics,
    lyrics_acceptance:'perceptual_intelligibility',listening_acceptance:'whole_song_first_v1',...extra});
  const evaluationTask=(async()=>{
  await steps.run('evaluation',async()=>{
    // Each tool refuses to overwrite its output, so a run interrupted midway continues from the outputs already written.
    const at=(name:string)=>join(evalRoot,name);
    if(!existsSync(at('manifest.json')))await tools.evaluation.prepare({output_dir:evalRoot,manifest:{schema:'song-evaluation-v1',project_id:source.project_id,target_lufs:-18,peak_ceiling_dbtp:-1.5,
      provenance:[files.stems_report,files.mix_report,mp3.receipt],
      tracks:[track('source','source',source.audio,{material_id:source.audio.material_id,version_id:input.version_id}),
        track('master','master',files.master,{material_id:master.material_id,version_id:master.version_id,parent_sha256:source.audio.sha256})]}});
    const qc=existsSync(at('qc.json'))?JSON.parse(readFileSync(at('qc.json'),'utf8')):await tools.evaluation.qc(evalRoot);
    if(!existsSync(at('listening-map.private.json'))){if(existsSync(at('listening')))renameSync(at('listening'),fresh(at('listening-partial')));await tools.evaluation.pack(evalRoot);}
    // Explicit model review retains the historical protocol; existing plans remain immutable.
    if(!existsSync(at('quality-plan-v2.json')))tools.evaluation.rubric(evalRoot,{profile:{min_bits:24},agent_protocol:modelReview?DUAL_LISTENING_PROTOCOL:'optional'});
    return {qc:qc.tracks?.map((t:any)=>({track_id:t.track_id??t.id,status:t.status,loudness:t.loudness}))??qc};
  });
  return steps.run('prescreen',()=>{
    if(!source.plan_bundle)return {state:'unavailable',reason:'native_comfy_source_has_no_restorable_plan_bundle'};
    try{const r=tools.evaluation.prescreen(evalRoot,{track_id:'master',plan_bundle:source.plan_bundle,vocal_audio:files.vocal});
      return {state:'done',path:r.path,lines:r.lines.map((l:any)=>({line:l.line,start:l.start,end:l.end,text:l.text})),
        attention:r.lines.filter((l:any)=>l.attention?.length).map((l:any)=>({line:l.line,start:l.start,end:l.end,text:l.text,cues:l.attention.map((a:any)=>a.cue)}))};}
    catch(e){return {state:'unavailable',reason:message(e)};}
  });
  })().catch(async error=>{await lyricsTask.catch(()=>{});throw error;});
  evaluationTask.catch(()=>{});
  // Rule v2 needs_human: the flagged lines with their timecodes (the page lists them; the user decides by listening). Timing unknown stays null, never invented.
  const attachAttention=async(lyrics:Record<string,any>|null)=>{
    if(lyrics?.state!=='checked'||lyrics.verdict!=='needs_human')return;
    const prescreen:any=await evaluationTask;
    let lines:any[]=Array.isArray(prescreen.lines)?prescreen.lines:[];
    if(!lines.length&&prescreen.state==='done'&&typeof prescreen.path==='string')try{const saved=JSON.parse(readFileSync(prescreen.path,'utf8'));if(Array.isArray(saved?.lines))lines=saved.lines;}catch{}
    let document:any=null;try{document=(await api.songs.version(input.song_id,master.version_id)).lyrics;}catch{}
    volatile.attention=attentionWithTimings(Array.isArray(lyrics.unclear_lines)?lyrics.unclear_lines:[],document,lines);
  };
  /** The lyrics result, once: it settles concurrently with the listening phase. */
  const settledLyrics=async()=>{const result=await lyricsTask;await attachAttention(result);return result;};

  /** Everything every terminal state reports. `warnings` stays the first key: it must be seen first. */
  const base=()=>snapshot();

  /** Closed-invalid and never-submitted reviews may be retried with a recorded reason; anything uncertain stops the chain. */
  const listenOnce=async(name:string,body:{review_id:string;mode:string;compare_lyrics?:boolean;[key:string]:unknown},maxAttempts=3,firstRound?:number)=>{
    if(steps.has(name))return null;
    firstRound??=reviewBudget?.round('listening')??1;
    if(reviewBudget)maxAttempts=Math.min(maxAttempts,reviewBudget.limit-firstRound+1);
    if(maxAttempts<1)return {review_id:body.review_id,review_state:'review_round_limit_exhausted',reason:'初审/技术重试已用完共享审查轮次；保留现有报告，不重提'};
    const ids=Array.from({length:maxAttempts},(_,i)=>i===0?body.review_id:`${body.review_id}-r${i+1}`),started=ids.filter(id=>existsSync(join(evalRoot,'reviews',id))||reviewBudget?.get(`${name}:${id}`));
    let attemptNo=Math.max(1,started.length),id=ids[attemptNo-1]!,reason:string|null=null,error='';
    const maintenanceRetry=()=>reviewBudget?.get(`${name}:${id}`)?.outcome?.state==='runtime_maintenance'&&!existsSync(join(evalRoot,'reviews',id));
    for(let listen=!started.length||maintenanceRetry();;listen=true){
      let reserved:ReturnType<FinishReviewBudget['reserve']>|undefined;
      if(listen&&reviewBudget){
        try{reserved=reviewBudget.reserve(`${name}:${id}`,'listening',firstRound+attemptNo-1,id);}
        catch(e){return {review_id:id,review_state:'review_budget_unavailable',reason:message(e)};}
        if(!reserved)return {review_id:id,review_state:'review_round_limit_exhausted',reason:'审查轮次已用满，不新增模型调用'};
      }
      if(listen)try{
        if(reserved&&!reserved.fresh&&!maintenanceRetry())throw Error('已有reservation只对账原review');
        await tools.evaluation.listen(evalRoot,{...input.listening,track_ids:['source','master'],reviewer_role:'primary',...body,review_id:id});
        reviewBudget?.record(`${name}:${id}`,{state:'observed'});
        await steps.run(name,()=>({review_id:id,attempt:attemptNo,retry_reason:reason}));return null;}catch(e){
          if((e as {code?:string})?.code==='RUNTIME_MAINTENANCE'){
            const stopped={review_id:id,review_state:'runtime_maintenance',reason:message(e,300),model_submitted:false};
            if(reserved)reviewBudget!.record(`${name}:${id}`,{...stopped,state:'runtime_maintenance'});return stopped;
          }
          error=message(e,300);}
      let rec:any;try{rec=tools.evaluation.reconcile(evalRoot,id);}catch(e){rec={state:'unreconciled',reason:message(e,300)};}
      if(reviewBudget?.get(`${name}:${id}`)){
        if(!existsSync(join(evalRoot,'reviews',id)))rec={state:'submission_unknown',reason:'请求前reservation已记录，但未取得原review目录/handle；不得重提'};
        reviewBudget.record(`${name}:${id}`,rec);
      }
      if(rec.state==='observed'){await steps.run(name,()=>({review_id:id,attempt:attemptNo,retry_reason:reason,reconciled:true}));return null;}
      if(!RETRYABLE_REVIEW.includes(rec.state)||attemptNo>=ids.length)return {review_id:id,review_state:rec.state,reason:rec.reason??error};
      reason=`上次${id}为${rec.state}${error?`（${error}）`:''}；按记录原因发起新的显式听审`;attemptNo++;id=ids[attemptNo-1]!;
      // A reason written before an interrupted retry is kept; the retry itself is found again through its review directory.
      const reasonPath=join(evalRoot,`${id}.retry-reason.txt`);if(!existsSync(reasonPath))writeFileSync(reasonPath,reason+'\n');
    }
  };
  await evaluationTask;
  // Rule evidence the report binds into its closure (source_integrity needs store-audit.json, derivation needs the verified chain or the PCM comparison).
  // NEW runs only: a run whose report is already stored keeps the closure its human sample was planned against. Each tool writes its file once; a run
  // interrupted after the write reuses that file. A failed store audit is a stop (the rule layer could never be complete); a failed comparison is recorded.
  if(!steps.has('report')){
    const evidenceFile=(name:string)=>{const path=join(evalRoot,name);return existsSync(path)?{path,sha256:hash(readFileSync(path))}:null;};
    if(tools.evaluation.audit)await steps.run('store_audit',()=>{
      try{if(!evidenceFile('store-audit.json'))tools.evaluation.audit!(evalRoot);}
      catch(e){if(!evidenceFile('store-audit.json'))throw new FinishBlocked([{code:'store_audit_failed',detail:`评测只读库核验（store-audit）失败：${message(e)}`,next:'核对Runtime库路径（ACP_DATA_DIR）与母带版本素材字节；这是确定性失败，修复后 resume retry_finish（不重提听审）。'}]);}
      const audit=JSON.parse(readFileSync(join(evalRoot,'store-audit.json'),'utf8')),masterTrack=(audit.songs??[]).flatMap((s:any)=>s.tracks??[]).find((t:any)=>t.track_id==='master');
      return {state:'done',file:evidenceFile('store-audit.json'),findings:(audit.findings??[]).map((f:any)=>f.code),master_derivation_chain:masterTrack?.derivation_chain?.state??null};
    });
    if(tools.evaluation.compare)await steps.run('compare',()=>{
      try{if(!evidenceFile('derivative-comparison.json'))tools.evaluation.compare!(evalRoot);}
      catch(e){if(!evidenceFile('derivative-comparison.json'))return {state:'unavailable',reason:message(e,300)};}
      return {state:'done',file:evidenceFile('derivative-comparison.json')};
    });
  }
  if(!modelReview){
    const technical=await steps.run('technical_report',()=>{
      const report=tools.evaluation.report(evalRoot),quality=tools.evaluation.quality(evalRoot,report),human=tools.evaluation.humanPlan(evalRoot,quality,{track_id:'master'});
      return {tracks:quality.tracks??[],human_form:human.form_path,model_review_required:false};
    });
    return finishWith('awaiting_human_listening',{...base(),model_review_required:false,model_review:{state:'skipped',reason:'not_requested'},
      verdict:null,decision:'pending_human',...(steps.has('report')?{historical_model_review:steps.get('report')}:{}),human_form:technical.human_form,human_form_optional:true,blocking_gaps:[],
      technical_quality:technical.tracks,score_abc:source.score_abc?.path??null,revision_capability:source.revision_capability,
      next:'链上后期与技术质检已完成；未执行模型听审或唱词审核。请用户在歌曲流水线页面试听母带后确认，未审核结果不视为通过。'});
  }
  if(!input.listening){
    const lyrics=await settledLyrics(),lyricGaps=lyricsGaps(lyrics,input.lyrics_check===false);await evaluationTask;
    const extra=lyricGaps.length?[`歌词核验尚未通过（${lyricGaps.map(g=>g.code).join('、')}）：配置听审并继续后，finish会停在finish_blocked`]:[];
    return finishWith('awaiting_model_listening',{...base(),warnings:[...(base().warnings as string[]),...extra],next:'manifest里配置finish.listening后用resume retry_finish继续'});
  }
  /** Whether the Brief review is part of this report. It is never persisted as a step while unavailable, so a later resume asks the review directory again. */
  let briefReview:{state:'included'|'unavailable'|'partial';review_id:string;review_state?:string;reason?:string;sides?:Record<string,any>}={state:'included',review_id:'brief-lyrics'};
  /** A listening phase that cannot go on (outcome unknown / not observed): reported as listening_incomplete once the lyrics check settled too. */
  type ListeningStop={outcome:Record<string,unknown>;extra?:Record<string,unknown>};
  let dual=false;
  const listeningPhase=async():Promise<ListeningStop|null>=>{
  await evaluationTask;
  const frozenProtocol=(()=>{try{return JSON.parse(readFileSync(join(evalRoot,'quality-plan-v2.json'),'utf8')).agent_protocol??null;}catch{return null;}})();dual=frozenProtocol===DUAL_LISTENING_PROTOCOL;
  if(dual){
    // Both blind reviews are always submitted (in parallel), whatever happens to the other side.
    const outcomes=await Promise.all(DUAL_LISTEN.map(([name,body])=>listenOnce(name,body,MAX_DUAL_REVIEW_ATTEMPTS)));
    const unfinished=DUAL_LISTEN.map(([name,body,required],i)=>({name,model:body.model,required,outcome:outcomes[i]})).filter(x=>x.outcome);
    // Required pair: any side not observed. Optional Brief side: only an unknown outcome may be skipped (as listen_brief).
    const blocking=unfinished.filter(x=>x.required||RETRYABLE_REVIEW.includes(x.outcome!.review_state));
    if(blocking.length)return {outcome:blocking[0]!.outcome!,extra:{dual_listening:{unfinished:blocking.map(x=>({step:x.name,model:x.model,...x.outcome}))}}};
    const side=(name:string,model:string)=>{const o=unfinished.find(x=>x.name===name)?.outcome;return o?{state:'unavailable',model,review_id:o.review_id,review_state:o.review_state,reason:String(o.reason??'').slice(0,300)}:{state:'included',model,review_id:steps.get(name).review_id};};
    const sides={gemini:side('listen_brief_gemini','reviewer-primary'),qwen:side('listen_brief_qwen','reviewer-secondary')},included=Object.values(sides).filter(s=>s.state==='included').length;
    briefReview={state:included===2?'included':included===0?'unavailable':'partial',review_id:`${sides.gemini.review_id}+${sides.qwen.review_id}`,sides};
    const consensusTool=tools.evaluation.consensus??fail('双模型协议需要evaluation.consensus工具');
    const blind={gemini:steps.get('listen_blind_gemini').review_id as string,qwen:steps.get('listen_blind_qwen').review_id as string};
    const consensusStep=async(name:string,recheck:{gemini:string;qwen:string}|null)=>{
      try{return await steps.run(name,()=>consensusTool(evalRoot,{blind,recheck}),(r:any)=>r?.state==='complete'||r?.state==='recheck_required');}
      catch(e){throw new FinishBlocked([{code:'listening_consensus_failed',detail:`双模型共识无法从已核验的听审计算：${message(e)}`,next:'这是确定性失败（评测文件或冻结标准与听审不一致）：检查评测目录的 dual-consensus.json 与各review文件，不要重提听审。'}]);}
    };
    const aligned=await consensusStep('consensus_plan',null);
    let recheck:{gemini:string;qwen:string}|null=null;
    if(aligned?.state==='recheck_required'){
      const firstRound=reviewBudget?reviewBudget.maxRound('listening',true)+1:1;
      const rechecks=await Promise.all(DUAL_RECHECK.map(([name,body])=>listenOnce(name,{...body,recheck_of:blind},MAX_DUAL_REVIEW_ATTEMPTS,firstRound)));
      const open=DUAL_RECHECK.map(([name,body],i)=>({name,model:body.model,outcome:rechecks[i]})).filter(x=>x.outcome);
      if(open.length)return {outcome:open[0]!.outcome!,extra:{dual_listening:{unfinished:open.map(x=>({step:x.name,model:x.model,...x.outcome}))}}};
      recheck={gemini:steps.get('recheck_gemini').review_id as string,qwen:steps.get('recheck_qwen').review_id as string};
    }
    const settled=await consensusStep('consensus',recheck);
    if(settled?.state!=='complete')throw new FinishBlocked([{code:'listening_consensus_incomplete',detail:`双模型共识未完成：${JSON.stringify(settled?.missing??settled?.state??null).slice(0,300)}`,next:'核对复核听审是否为已观察；不要重提已有听审。'}]);
  }
  else for(const [name,body,required] of LISTEN){
    const outcome=await listenOnce(name,body);
    if(!outcome){if(!required)briefReview={state:'included',review_id:steps.get(name).review_id};continue;}
    // Only an unknown outcome may be skipped: a review that kept failing deterministically (closed invalid / native error / never submitted) still stops here, to be fixed in the pipeline.
    if(required||RETRYABLE_REVIEW.includes(outcome.review_state))return {outcome};
    briefReview={state:'unavailable',review_id:outcome.review_id,review_state:outcome.review_state,reason:String(outcome.reason??'').slice(0,300)};
  }
  return null;
  };
  // Both branches settle before any terminal state is computed: a crash of one (FinishBlocked included) is rethrown only after the other finished.
  const [lyricsOutcome,listeningOutcome]=await Promise.allSettled([settledLyrics(),listeningPhase()]);
  if(lyricsOutcome.status==='rejected')throw lyricsOutcome.reason;
  if(listeningOutcome.status==='rejected')throw listeningOutcome.reason;
  const lyrics=lyricsOutcome.value,lyricGaps=lyricsGaps(lyrics,input.lyrics_check===false);
  if(listeningOutcome.value)return finishWith(listeningOutcome.value.outcome.review_state==='runtime_maintenance'?'finish_incomplete':'listening_incomplete',{...base(),...listeningOutcome.value.outcome,...(listeningOutcome.value.extra??{}),
    next:'听审结果未知时不要重提：先 music-eval reconcile 该review_id，确认终态后再 resume retry_finish'});
  volatile.brief_review=briefReview;
  const briefMissing=briefReview.state==='unavailable';
  /** A report stored without the Brief review is redone once that review is observed; nothing else about it changes. */
  const briefRank=(b:any)=>b?.sides?Object.values(b.sides).filter((x:any)=>x?.state==='included').length:b?.state==='unavailable'?0:2;
  const reportStale=steps.has('report')&&(dual?briefRank(steps.get('report').brief_review)<briefRank(briefReview):steps.get('report').brief_review?.state==='unavailable'&&!briefMissing);
  const buildClosing=()=>{
    const report=tools.evaluation.report(evalRoot),quality=tools.evaluation.quality(evalRoot,report),plan=tools.evaluation.humanPlan(evalRoot,quality,{track_id:'master'});
    const tracks=(quality.tracks??[]).map((t:any)=>{const dims=(t.rule?.dimensions??[]).filter((d:any)=>d.state==='judged');
      return {track_id:t.track_id,state:t.rule?.state??null,acceptance:t.listening_acceptance?.state??null,scores:Object.fromEntries(dims.map((d:any)=>[d.dimension_id,d.score])),low:dims.filter((d:any)=>d.score<3).map((d:any)=>d.dimension_id),
        acceptance_reason:t.listening_acceptance?.reason??null,major_dimensions:(t.listening_acceptance?.major_findings??[]).map((f:any)=>f.dimension_id).filter(Boolean)};});
    // Pre-filled revision dossier: the creating agent edits a copy of score.abc and writes issues/preserve. It revises the MASTER version.
    // The template cites the Brief review; while that review is unavailable it cites the blind review, which a revision preflight accepts as well.
    const template=join(root,'revision-dossier.template.json'),blindId=steps.get(dual?'listen_blind_gemini':'listen_blind').review_id as string,
      citedId=dual?(briefReview.sides?.gemini?.state==='included'?steps.get('listen_brief_gemini').review_id as string:blindId):briefMissing?blindId:steps.get('listen_brief')?.review_id??'brief-lyrics';
    if(source.plan_bundle&&!existsSync(template))writeFileSync(template,JSON.stringify({schema:'music-revision-dossier-v1',parent_dossier:source.dossier,revision:{schema:'music-score-revision-request-v1',parent_version_id:master.version_id,
      parent_plan_bundle:source.plan_bundle,parent_audio:files.master,edited_abc:{path:'<另存改谱后的ABC路径>',sha256:'<该文件SHA-256>'},
      evaluation:{run_dir:evalRoot,track_id:'master',review_id:citedId},issues:[],preserve:[]}},null,2)+'\n',{flag:'wx'});
    else if(source.plan_bundle&&reportStale)try{const saved=JSON.parse(readFileSync(template,'utf8'));
      if(saved?.revision?.evaluation?.review_id===blindId){saved.revision.evaluation.review_id=citedId;writeFileSync(template,JSON.stringify(saved,null,2)+'\n');}}catch{/* an unreadable template is left for revision-init to report */}
    // Dual protocol: the revision fixes the FINAL issues together (common + consensus); 未达成共识 items are listed apart, for the user to judge.
    const consensus=dual?(quality.tracks??[]).find((t:any)=>t.track_id==='master')?.agent?.consensus??null:null;
    const dualConsensus=consensus?{state:consensus.state,verdict:consensus.verdict,counts:consensus.counts,final_issues:consensus.final_issues.slice(0,200),disputed:consensus.disputed.slice(0,200),withdrawn:consensus.withdrawn.slice(0,200)}:null;
    const revisionConsensus=dualConsensus?join(root,'revision-consensus.json'):null;
    if(revisionConsensus)writeFileSync(revisionConsensus,JSON.stringify({schema:'music-revision-consensus-v1',protocol:DUAL_LISTENING_PROTOCOL,evaluation_run_dir:evalRoot,track_id:'master',cite_review_ids:consensus.blind,
      final_issues:dualConsensus!.final_issues,disputed_not_final:dualConsensus!.disputed,rule:'返修一次性修正全部最终问题（两模型共同项+复核后一致项）；未达成共识的项不是结论，由用户听审判断后再作为listener_feedback引用。'},null,2)+'\n');
    return {tracks,verdict:tracks.find((t:any)=>t.track_id==='master')?.acceptance??null,decision:quality.decision??null,unresolved:report.unresolved??[],
      human_form:plan.form_path,human_form_optional:true,score_abc:source.score_abc?.path??null,revision_template:source.plan_bundle?template:null,revision_capability:source.plan_bundle?{state:'available'}:{state:'unavailable',reason:'native_comfy_source_has_no_restorable_plan_bundle'},source_format:source.source_format??null,brief_review:briefReview,
      ...(dualConsensus?{dual_consensus:dualConsensus,revision_consensus:revisionConsensus}:{})};
  };
  const closing=reportStale?await steps.replace('report',buildClosing):await steps.run('report',buildClosing);
  syncLyricsFindings((closing as any).revision_template,lyrics);

  if(lyrics?.transient)return finishWith('finish_incomplete',{...base(),
    next:lyrics.reevaluate_failed?'歌词重评未完成（旧结果仍在 finish.json，没有新增观察）；排除原因后 resume retry_finish 再重评一次':'歌词核验遇到临时错误（未记入步骤）；稍后 resume retry_finish 只重做这一步，不会重提已完成的节点任务或听审'});

  // ---- W4: explicit gaps, no silent degradation -----------------------------------------------------------------------
  const gaps:Gap[]=[...lyricGaps];
  const masterTrack=(closing.tracks as any[]).find(t=>t.track_id==='master');
  const softWarnings:string[]=[];
  const dualSummary=(closing as any).dual_consensus as any;
  const finalIssues=dualSummary?.final_issues?.length?`；两模型最终问题（共同项+复核后一致，一次返修一并修正）：${dualSummary.final_issues.map((r:any)=>`${r.label}=${r.final_tier}`).join('、').slice(0,600)}`:'';
  if(closing.verdict==='needs_revision')gaps.push({code:'listening_rejected',
    detail:`模型听审对母带的整曲判定为 needs_revision${masterTrack?.acceptance_reason?`：${masterTrack.acceptance_reason}`:''}${masterTrack?.major_dimensions?.length?`；1分重大缺陷维度：${masterTrack.major_dimensions.join('、')}`:''}${finalIssues}`,
    next:!source.plan_bundle?'模型听审明确不通过；原生Comfy源没有可恢复计划包。保留真实ABC和问题报告，现有改谱恢复命令不可用，需另行设计返修路径，不自动重生成。':`模型听审明确不通过：不进入真人试听。参考评测报告返修：运行 acp music-eval revision-init --from-finish ${root}（复制 score.abc 为 edited.abc 并生成 revision-dossier.json），只改 edited.abc 与 issues/preserve，再 acp music-eval revision-seal --dossier <路径>（回填 sha256 并跑本地返修预检）；或由创作Agent判断。`});
  else if(closing.verdict==='needs_technical_resolution')softWarnings.push('规则层有局部异常需核验或修正（needs_technical_resolution）：整曲听感未被否决，仍交用户试听，请先看评测报告的规则层');
  else if(closing.verdict==='pending_evidence'&&briefMissing){/* the Brief-unavailable warning already says why */}
  else if(closing.verdict!==null&&!['accepted','accepted_with_minor_residuals'].includes(closing.verdict))softWarnings.push(`模型听审整曲判定为 ${closing.verdict}（证据不足，非否决）：真人试听是最终依据`);
  else if(closing.verdict===null)softWarnings.push('评测报告没有给出整曲判定（listening_acceptance缺失）：真人试听是最终依据');
  if(dualSummary?.disputed?.length)softWarnings.push(`两模型未达成共识 ${dualSummary.disputed.length} 项（${dualSummary.disputed.map((r:any)=>r.label).join('、').slice(0,400)}）：不是最终结论，交用户在页面试听判断（见 dual_consensus.disputed，含时间窗）`);
  const attention=lyrics?.state==='checked'&&lyrics.verdict==='needs_human'?(base().lyrics_attention as any[]|undefined)??[]:[];
  const lyricsDisputed=attention.filter((item:any)=>item?.consensus==='disputed').length,lyricsAgreed=attention.length-lyricsDisputed;
  if(attention.length&&lyrics?.rule_version===LYRICS_RULE_DUAL)softWarnings.push(`歌词双模型核验需用户判断：${lyricsAgreed?`两模型一致的轻微项 ${lyricsAgreed} 行（[听不清] 已按错字计入，仍在上限内）`:''}${lyricsAgreed&&lyricsDisputed?'；':''}${lyricsDisputed?`未达成共识 ${lyricsDisputed} 项（复核后Gemini与Qwen仍不一致，不是最终结论）`:''}：请在页面按时间码试听后判断，见 lyrics_attention（含两模型各自听到的内容）`);
  else if(attention.length)softWarnings.push(`歌词有 ${attention.length} 行模型没听清（[听不清] 已按错字计入字错率，仍在上限内）：需用户在页面按时间码试听后判断，见 lyrics_attention`);
  const full=()=>{const b=base();return {...b,warnings:[...(b.warnings as string[]),...softWarnings]};};
  if(gaps.length)return finishWith('finish_blocked',{...full(),blocking_gaps:gaps,next:`不进入真人试听。${gaps.map(g=>`[${g.code}] ${g.next}`).join(' ')}`});
  return finishWith('awaiting_human_listening',{...full(),blocking_gaps:[],
    next:(attention.length?`歌词有 ${attention.length} 行需用户判断（lyrics_attention，含时间码）：用户认可即表示接受这些行按其听到的内容通过。`:'')+'请用户在「歌曲流水线」页面试听母带，并由用户本人点击认可或不认可（页面会记录实际听过的段落并发起定稿）。Agent不代点、不代填真人确认；human_form人工试听表仅为可选材料。用户认可并定稿后：acp music-eval release-prepare --song '+input.song_id+' --finish-run '+root+'（自动生成制作归档请求、发行清单acp_binding并跑发行预检）'+(source.plan_bundle?'；若用户不认可要返修：acp music-eval revision-init --from-finish '+root+'。':'；本源没有可恢复计划包，现有改谱恢复命令不可用。')});
  }catch(e){
    if(e instanceof FinishBlocked){
      const summary={...snapshot(),blocking_gaps:e.gaps,next:`阻断：${e.gaps.map(g=>`[${g.code}] ${g.next}`).join(' ')}`};
      return finishWith('finish_blocked',summary);
    }
    if(e instanceof FinishPending)return finishWith('finish_incomplete',{...snapshot(),reason:e.message,next:'节点任务仍在运行：稍后 resume retry_finish 继续轮询同一个任务（同一幂等键，不会重提）'});
    throw e;
  }
}

/** finishSong plus the automatic technical lyrics retries of `auto_lyrics_retry` (see FinishInput). Only a run whose EVERY blocking gap is a lyrics gap and whose lyrics step
 * is a known technical failure is retried; a real verdict, a substantive reason, a common major or an unknown outcome never is. */
export async function finishSongWithRetries(input:FinishInput,api:FinishApi,tools:FinishTools):Promise<{state:ItemState;summary:any}>{
  let result=await finishSong(input,api,tools);
  const retries:Record<string,unknown>[]=[];
  for(let n=0;n<(input.auto_lyrics_retry??0);n++){
    const lyrics=result.summary?.lyrics,gaps:Gap[]=Array.isArray(result.summary?.blocking_gaps)?result.summary.blocking_gaps:[];
    if(result.state!=='finish_blocked'||!lyrics||lyrics.transient||!gaps.length||!gaps.every(g=>g.code.startsWith('lyrics_'))||!technicalLyricsFailure(lyrics))break;
    const attempt=Number.isInteger(lyrics.attempt)?lyrics.attempt as number:1;
    if(result.summary.review_budget&&result.summary.review_budget.used_rounds.lyrics>=result.summary.review_budget.limit)break;
    if(attempt>=MAX_LYRICS_ATTEMPTS)break;
    retries.push({from_attempt:attempt,to_attempt:attempt+1,state:lyrics.state,reasons:observationReasons(lyrics),reason:`自动技术性重试：第${attempt}次歌词核验为技术性失败（${lyrics.state}）`});
    result=await finishSong({...input,lyrics_attempt:attempt+1},api,tools);
  }
  return retries.length?{...result,summary:{...result.summary,auto_lyrics_retries:retries}}:result;
}

/** Technical lyrics failure: nothing usable was observed, so the same run_dir redoes ONLY the lyrics step under the next idempotency generation. */
const retryNext=(lyrics:any)=>{
  const attempt=Number.isInteger(lyrics?.attempt)?lyrics.attempt as number:1;
  if(attempt>=MAX_LYRICS_ATTEMPTS)return `技术性失败，且已用满每类重试上限（第${attempt}次/最多${MAX_LYRICS_ATTEMPTS}次）：不要再提高lyrics_attempt，先诊断流水线（查看各次尝试的原因与Runtime回执）`;
  const blocked=lyrics?.windowed||(Array.isArray(lyrics?.reasons)&&lyrics.reasons.length===1&&lyrics.reasons[0]===PROVIDER_BLOCK_LYRICS_REASON&&lyrics.state==='observation_needs_review');
  return `技术性失败：确认网关可用后，在同一 run_dir 用 lyrics_attempt=${attempt+1} 重跑 finish（只重做歌词核验）${blocked?'；整曲请求被provider拦截时，这次改用分段窗口观察（同一试听副本、覆盖完整，不再整曲重发）':''}；每类重试最多${MAX_LYRICS_ATTEMPTS}次`;
};
/** Gaps for a lyrics step result. pass and needs_human (the user decides by listening) go through; everything else is an explicit blocker. */
function lyricsGaps(lyrics:any,skipped:boolean):Gap[]{
  if(skipped||!lyrics)return [{code:'lyrics_check_skipped',detail:'finish.lyrics_check=false：母带未做歌词核验',next:'歌词核验是进入真人试听的必要条件；去掉lyrics_check:false后resume retry_finish。'}];
  const reviseNext='交创作Agent返修：acp music-eval revision-init --from-finish <run_dir>（只改 edited.abc 与 issues/preserve，再 revision-seal），不能进入真人试听。';
  // A major both models heard is final even when the report around it is inconclusive or the recheck failed technically: never a technical retry.
  if(lyrics.verdict!=='failed'&&dualKnownMajor(lyrics)){
    const majors=[...(lyrics.failing_lines??[]),...(lyrics.initial_failing_lines??[])].filter((l:any)=>l?.tier==='major').map((l:any)=>l.line_id??l.key).join('、').slice(0,600);
    return [{code:'lyrics_failed',detail:`母带歌词双模型核验已有两模型共同判定的重大问题（${majors}）；${lyrics.state==='checked'?`报告为 ${lyrics.verdict??'无判定'}`:`复核阶段 ${lyrics.state}`}，但共同重大问题是最终结论`,
      next:`不重新采样（lyrics_attempt不适用）。${reviseNext}`}];
  }
  const reevaluateNext='若该结果由旧规则或旧身份表产生，可在同一 run_dir 用 lyrics_reevaluate:true 只重评已记录的观察（不新增观察）。';
  if(lyrics.state==='checked'){
    const why=lyrics.reasons?.length?`：${[].concat(lyrics.reasons).join('；').slice(0,500)}`:'';
    if(lyrics.verdict==='pass'||lyrics.verdict==='needs_human')return [];
    const dualLines=lyrics.rule_version===LYRICS_RULE_DUAL?`${Array.isArray(lyrics.failing_lines)&&lyrics.failing_lines.length?`；最终问题（两模型共同项+复核后一致，一次返修一并修正）：${lyrics.failing_lines.map((l:any)=>`${l.line_id??l.key}=${l.tier}`).join('、').slice(0,600)}`:''}${Array.isArray(lyrics.disputed_lines)&&lyrics.disputed_lines.length?`；未达成共识（不是结论，交用户判断）：${lyrics.disputed_lines.map((l:any)=>l.line_id??l.key).join('、').slice(0,400)}`:''}`:'';
    if(lyrics.verdict==='failed'&&lyrics.rule_version===LYRICS_RULE_PRON){
      const pron=lyrics.pronunciation??{},weak=Array.isArray(pron.weak_lines)?pron.weak_lines:[];
      return [{code:'lyrics_failed',detail:`母带唱词读音匹配 ${pron.decisive_match??'-'} 低于 ${pron.min_match??0.9}（取两模型中较高的可信值，同音不同调算对）${weak.length?`；匹配偏低的句子：${weak.map((l:any)=>`${l.line_id}「${l.expected}」听成「${l.heard}」`).join('、').slice(0,600)}`:''}`,
        next:`读音匹配未通过：${reviseNext}`}];
    }
    if(lyrics.verdict==='failed')return [{code:'lyrics_failed',detail:`母带歌词核验判定为 failed（超过冻结的字错率上限，硬失败）${why}${dualLines}`,next:`歌词核验未通过：${toPron(lyrics)?`该结果按旧规则（${lyrics.rule_version??'无规则版本'}）判定，可先在同一 run_dir 用 lyrics_reevaluate:true 按读音匹配规则（≥90%，同音不同调算对，取两模型较高值）只重评一次已记录的整曲观察；仍未通过则`:''}${reviseNext}`}];
    if(lyrics.verdict==='inconclusive'){
      const reasons=observationReasons(lyrics),shown=reasons.length?`（观察不确定原因：${reasons.join('、')}）`:'';
      return [{code:'lyrics_inconclusive',detail:`母带歌词核验无法下结论（inconclusive）${shown}${why}`,
        next:technicalLyricsFailure(lyrics)?`${retryNext(lyrics)}；${reevaluateNext}`:staleLyricsResult(lyrics)?`实质性原因不重新采样。${reevaluateNext}否则${reviseNext}`:`实质性原因，不重新采样。${reviseNext}`}];
    }
    if(lyrics.verdict==='pending_recheck')return [{code:'lyrics_pending_recheck',detail:`母带歌词双模型初审有分歧项，复核未完成${why}`,next:'双模型复核尚未得到最终报告：resume retry_finish 继续（同一幂等键，不重提已完成的观察）。'}];
    return [{code:'lyrics_not_pass',detail:`母带歌词核验判定为 ${lyrics.verdict??'无判定'}${why}`,next:`歌词核验未通过：${reviseNext}`}];
  }
  if(lyrics.state==='unavailable')return [{code:'lyrics_unavailable',detail:`Runtime歌词核验不可用：${lyrics.reason??''}`,
    next:retryNext(lyrics)}];
  return [{code:`lyrics_${lyrics.state}`,detail:`母带原音识别未得到可用观察（${lyrics.state}${lyrics.note?`；${lyrics.note}`:''}）`,
    next:lyrics.state==='observation_submission_unknown'?'识别提交结果未知：不要重提，GET该版本的native-audio-reviews查看原review，确认终态后处理。':technicalLyricsFailure(lyrics)?retryNext(lyrics)
      :lyrics.state==='observation_needs_review'?`识别结果不确定，原因不是技术性的（${(lyrics.reasons??[]).join('、')||'无记录'}），不重新采样；歌词未核验，不能进入真人试听。${reevaluateNext}`
      :'识别未观察到结果；歌词未核验，不能进入真人试听。查看原review与不确定原因。'}];
}

/** The status snapshot is display-only and capped by the Runtime at 64 KB: drop the long lists first. */
function boundedSummary(summary:Record<string,unknown>):Record<string,unknown>{
  const size=(v:unknown)=>Buffer.byteLength(JSON.stringify(v));
  if(size(summary)<=60000)return summary;
  const copy:any=JSON.parse(JSON.stringify(summary));
  if(copy.prescreen?.attention){copy.prescreen.attention_total=copy.prescreen.attention.length;copy.prescreen.attention=copy.prescreen.attention.slice(0,100);}
  for(const key of ['failing_lines','disputed_lines','unclear_lines'])if(Array.isArray(copy.lyrics?.[key])&&copy.lyrics[key].length>100){copy.lyrics[`${key}_total`]=copy.lyrics[key].length;copy.lyrics[key]=copy.lyrics[key].slice(0,100);}
  if(size(copy)>60000){delete copy.unresolved;delete copy.postproduction;}
  return copy;
}

type Job={job_id:string;status:string;run_ids?:string[];outputs?:Record<string,string>;error?:{message?:string;code?:string}|null};

/** Adds the missing chain nodes/edges (adopting identical ones left by an interrupted run) with a base_revision, retrying revision conflicts. */
async function ensureChainGraph(api:FinishApi,project:string,plan:ReturnType<typeof chainPlan>,sourceMaterial:string,versionId:string){
  const sourceNode={id:plan.ids.source,kind:'material' as const,title:`母带后期·原音 ${versionId.slice(-8)}`,material_id:sourceMaterial,params:{type_id:'material.audio',mode:'import'},ports:portsForNodeConfig('material.audio',{mode:'import'})};
  const wantedNodes=[sourceNode,...plan.tools];
  const sameNode=(have:any,want:any)=>{
    if(have.kind!==want.kind)return false;
    if(want.kind==='material')return have.material_id===want.material_id&&have.params?.type_id==='material.audio';
    const typeId=want.params.type_id as 'tool.audio.separate_stems'|'tool.audio.mix_master'|'tool.audio.listening_copy';
    const {type_id:_a,...haveParams}=have.params??{},{type_id:_b,...wantParams}=want.params;
    try{return have.params?.type_id===typeId&&canonical(NODE_DEFINITIONS[typeId].config_schema.parse(haveParams))===canonical(NODE_DEFINITIONS[typeId].config_schema.parse(wantParams));}catch{return false;}
  };
  for(let attempt=0;attempt<6;attempt++){
    const graph:any=await api.getGraph(project),ops:any[]=[];
    for(const want of wantedNodes){
      const have=(graph.nodes??[]).find((n:any)=>n.id===want.id);
      if(!have)ops.push({op:'add_node',node:want});
      else if(!sameNode(have,want))throw new FinishBlocked([{code:'graph_node_conflict',detail:`项目图里已有节点 ${want.id}，但配置与冻结后期配置不同`,next:'不要覆盖：用新的postproduction_attempt（并换新run_dir）重做，或人工清理该节点。'}]);
    }
    for(const want of plan.edges){
      const have=(graph.edges??[]).find((e:any)=>e.id===want.id);
      if(!have)ops.push({op:'add_edge',edge:want});
      else if(have.from_node!==want.from_node||have.from_port!==want.from_port||have.to_node!==want.to_node||have.to_port!==want.to_port)
        throw new FinishBlocked([{code:'graph_edge_conflict',detail:`项目图里已有连线 ${want.id}，端点与链上后期不同`,next:'用新的postproduction_attempt（并换新run_dir）重做。'}]);
    }
    if(!ops.length)return {revision:graph.revision,node_ids:plan.ids};
    try{
      const patched:any=await api.applyGraphPatch(project,{base_revision:graph.revision,note:`music-finish ${versionId} 链上后期`,ops} as any);
      return {revision:patched.revision??graph.revision+1,node_ids:plan.ids};
    }catch(e){if((e as any)?.status===409&&attempt<5)continue;throw e;}
  }
  return fail('图修订持续冲突，稍后重试');
}

/** Submit (idempotent) and poll one node job to a terminal state. Failed/canceled -> blocked; still running -> pending. */
async function runNodeJob(api:FinishApi,clock:FinishClock,project:string,nodeId:string,key:string,label:string,waitSec:number):Promise<Job>{
  let current:Job|undefined;
  // A submit whose answer was lost is retried with the SAME key: the Runtime returns the existing job, it never starts another.
  for(let i=0;!current;i++){
    try{current=await api.submitGraphJob(project,nodeId,{idempotency_key:key}) as Job;}
    catch(e){if(!transient(e)||i>=4)throw e;await clock.sleep(clock.poll_ms??REAL_CLOCK.poll_ms!);}
  }
  const deadline=clock.now()+waitSec*1000;let misses=0;
  for(;;){
    const job:Job=current;
    if(job.status==='succeeded')return job;
    if(job.status==='failed'||job.status==='canceled')
      throw new FinishBlocked([{code:'postproduction_job_failed',detail:`${label}节点任务 ${job.job_id} 已${job.status}${job.error?.message?`：${job.error.message}`:''}`,
        next:`该任务已终结且幂等键 ${key} 已绑定到它，不要重提同键。排除原因后，在finish配置里把postproduction_attempt加1并使用新的run_dir。`}]);
    if(clock.now()>=deadline)throw new FinishPending(`${label}节点任务 ${job.job_id} 在${waitSec}秒后仍为${job.status}`);
    await clock.sleep(clock.poll_ms??REAL_CLOCK.poll_ms!);
    try{current=await api.getGraphJob(job.job_id) as Job;misses=0;}catch(e){if(!transient(e)||++misses>=5)throw e;}
  }
}

/** Job outputs -> {port: material identity}; every expected port must exist as a project material with a sha. */
async function jobResult(api:FinishApi,job:Job,ports:string[],label:string){
  const outputs:Record<string,MatRef>={};
  for(const port of ports){
    const id=job.outputs?.[port];
    if(!id)throw new FinishBlocked([{code:'postproduction_outputs_missing',detail:`${label}任务 ${job.job_id} 缺少输出端口 ${port}`,next:'节点输出不完整；不要补造。检查该GraphJob的运行记录，必要时用新的postproduction_attempt重做。'}]);
    const meta=await api.getMaterialV2(id);
    if(typeof meta?.sha256!=='string'||!/^[a-f0-9]{64}$/.test(meta.sha256))fail(`${label}输出 ${port} 的素材描述缺少sha256`);
    outputs[port]={material_id:id,sha256:meta.sha256};
  }
  return {job_id:job.job_id,run_ids:job.run_ids??[],outputs};
}

const RUNTIME_DATA_DIR=()=>machineConfig().dataDir;
export async function runMusicFinish(input:FinishInput,o:{baseUrl:string}){
  if(!input||typeof input.run_dir!=='string'||![input.song_id,input.version_id,input.job_id].every(x=>typeof x==='string'&&x))fail('finish需要run_dir、song_id、version_id、job_id');
  const {waitingRuntimeApi}=await import('../runtime-client.ts'),{runMusicLocalTool}=await import('../music-eval.ts');
  const ev=await import('@acp/runtime/song-evaluation'),{runLinePrescreen}=await import('@acp/runtime/music-score-tools');
  const api=waitingRuntimeApi(o.baseUrl);
  return finishSongWithRetries(input,api,{python:(sub,body)=>runMusicLocalTool(sub,body),evaluation:{
    prepare:i=>ev.prepareSongEvaluation(i),qc:r=>ev.runSongQC(r),pack:r=>ev.prepareListening(r),rubric:(r,i)=>ev.initializeMusicRubric(r,i),prescreen:(r,i)=>runLinePrescreen(r,i),
    listen:(r,i)=>runRuntimeMusicListening(r,i,{baseUrl:o.baseUrl,dataRoot:RUNTIME_DATA_DIR()}),
    consensus:(r,i)=>ev.writeDualListeningConsensus(r,i),reconcile:(r,id)=>ev.reconcileSongReview(r,id),report:r=>ev.reportSongEvaluation(r),quality:(r,rep)=>ev.buildMusicQualityReport(r,rep),humanPlan:(r,rep,i)=>ev.prepareHumanMusicSample(r,rep,i),
    // The live Runtime store (start-runtime.ps1 sets ACP_DATA_DIR to it), opened read-only by the audit.
    audit:r=>ev.auditSongStore(r,{db_path:join(RUNTIME_DATA_DIR(),'acp.sqlite'),materials_root:join(RUNTIME_DATA_DIR(),'materials-v2')}),compare:r=>ev.compareSongDerivatives(r)}});
}
