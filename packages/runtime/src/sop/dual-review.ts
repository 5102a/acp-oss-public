import {createHash} from 'node:crypto';
import {DUAL_REVIEW_MODELS,type DualAlignedItem,type DualConsensusRecord,type DualRecheckQuestion,type DualResolvedItem,type DualReviewItem,type DualReviewTier} from '@acp/contract';
import {alignDual,buildDualConsensusRecord,resolveDual} from '../review/dual-model-consensus.ts';

/**
 * Pure core of the SOP dual-model media review (user rule 2026-10-18): the Gemini review (role "primary") and the Qwen review (role "cross")
 * run blind and in parallel on the identical prompt and the identical media bytes; their per-item results are aligned by the shared consensus
 * core (review/dual-model-consensus.ts), one-sided or conflicting items get a neutral recheck by BOTH models, an item is final only when both
 * agree, everything else stays unresolved for the existing human path. No I/O, clock or randomness lives here, so a stored consensus block can
 * be recomputed byte for byte when a receipt is verified.
 *
 * Mapping to the shared core's vocabulary: primary = "gemini", cross = "qwen".
 */
export const SOP_DUAL_REVIEW_PROTOCOL='sop-dual-gq-v1' as const;
export const SOP_DUAL_CONSENSUS_SCHEMA='sop-dual-consensus-v1' as const;
export const SOP_DUAL_MODELS={primary:DUAL_REVIEW_MODELS.gemini,cross:DUAL_REVIEW_MODELS.qwen} as const;
export type SopDualRole='primary'|'cross';
export type SopDualScope='whole'|'image'|'audio';
/** 'checks': the review output carries per-item structure (video_checks / asset_checks / audio_checks) that is aligned and rechecked per item.
 * 'verdict': S1/F1/R1 whole-stage output has only free-form findings; no per-item alignment is possible, so the verdicts themselves must agree. */
export type SopDualMode='checks'|'verdict';

const MEDIA_WHOLE_STAGES=['S1','F1','R1','V1','C1','E1'];
/** Media review scopes: the six whole-stage media stages and the A1 image/audio scopes. Text-only stages (B0/T1/P1/D1) are not audio/video/AV reviews. */
export const sopDualApplies=(stage:string,scope:SopDualScope):boolean=>scope==='whole'?MEDIA_WHOLE_STAGES.includes(stage):stage==='A1';
export const sopDualMode=(stage:string,scope:SopDualScope):SopDualMode=>scope!=='whole'||['V1','C1','E1'].includes(stage)?'checks':'verdict';

export type SopFinding={kind:'hard'|'soft';locator:string;evidence:string;reason:string};
export type SopJudgment={decision:'pass'|'rework'|'cannot_judge';reason:string;findings:SopFinding[];soft_semantic_only:boolean;asset_checks?:any[];audio_checks?:any[];video_checks?:any[];advisories?:any[]};
/** One reviewer's initial result. `model_finding_count`/`model_decision` describe what the MODEL itself wrote before the program checks appended derived findings. */
export type SopDualSide={judgment:SopJudgment;model_finding_count:number;model_decision:SopJudgment['decision']};
export type SopRecheckResult='pass'|'fail'|'cannot_judge'|'soft_issue';
export type SopRecheckAnswer={key:string;result:SopRecheckResult;evidence:string};
export type SopDualRechecks={primary:SopRecheckAnswer[]|null;cross:SopRecheckAnswer[]|null};

const sha=(value:string)=>createHash('sha256').update(value).digest('hex');
const stable=(value:unknown):string=>JSON.stringify(value,(_k,v)=>v&&typeof v==='object'&&!Array.isArray(v)?Object.fromEntries(Object.entries(v).sort(([a],[b])=>a<b?-1:a>b?1:0)):v);
export const sopDualHash=(value:unknown)=>sha(stable(value));
const clip=(text:string,max=800)=>text.length>max?text.slice(0,max)+'…':text;
const boundedKey=(key:string)=>key.length<=200?key:`${key.slice(0,150)}~${sha(key).slice(0,16)}`;

/** Fixed program text per check name. It never carries a model's words, so a recheck question cannot leak either side's judgment. */
const CHECK_DEFINITIONS:Record<string,string>={
 identity:'身份：画面中人物/对象的身份、脸部与发型是否与冻结要求和参考一致。',
 costume:'衣装造型：服装、配饰与整体造型是否与冻结要求一致，前后有无突变。',
 scene:'场景：场景、空间布局与光线是否符合冻结场景要求。',
 action_continuity:'动作连续：动作是否自然连贯，镜头间空间与动作衔接有无跳变。',
 naturalness:'自然度：表演、声音与画面整体是否自然，无僵硬、抽搐或明显违和。',
 visual_artifacts:'画面瑕疵：有无明显的变形、闪烁、涂抹、重影或其他生成瑕疵。',
 voice:'声线：实听声线是否符合冻结的说话人声音要求。',
 dialogue:'台词：实听台词与说话人是否符合冻结对白事件。',
 dialogue_timing_perceptual:'台词时点（粗粒度）：对白出现的先后与大致时点是否符合冻结对白窗口；这不是逐帧精确证明。',
 cut_listening:'剪辑听感：剪辑点与衔接处的声音是否连贯，无爆音、断续或突兀跳变。',
 lip_sync_perceptual:'口型观感（粗粒度）：可感知的口型与声音是否大致对应；这不是逐帧或音素精确同步证明。',
 narrative_coherence:'叙事连贯：剧情与叙事逻辑是否合理，无重大逻辑断裂。',
 character_identity_consistency:'人物身份一致：同一人物在全片中的身份是否一致，无明显身份变化。',
 anatomy_integrity:'肢体完整：人物肢体、手与比例有无明显残缺或不一致。',
 spatial_action_continuity:'空间动作连续：空间位置与动作衔接有无明显错位。',
 viewing_flow:'观看流畅：画面衔接是否流畅，无明显妨碍观看的跳变。',
 dialogue_intelligibility:'对白可懂：对白是否清楚可懂，无妨碍理解的偏差。',
 audio_visual_coherence:'声画一致：可感知的声音与画面内容是否一致。',
 gender_consistency:'性别一致：实际观察到的人物性别是否与锁定要求一致；锁定要求未知或为非二元时只能 cannot_judge。',
 views:'视图：角色资产是否按要求提供所需视图/版式。',
 head_integrity:'头部完整：人物头部是否完整，无裁切或残缺。',
 single_scene:'单一场景：场景资产是否只表现一个场景。',
 no_people:'无人物：场景资产中是否没有出现人物。',
 no_story_panels:'无剧情分格：资产中是否没有出现剧情分格或多格拼图。',
 single_asset:'单一资产：道具资产是否为独立的单个资产。',
 intelligibility:'清晰可懂：声音是否清楚可懂。',
 no_artifacts:'无声学瑕疵：有无爆音、底噪、削波、断续或突兀噪声。',
 locked_voice_match:'锁定声线匹配：实听声线是否符合冻结的声音描述；没有冻结描述时只能 cannot_judge。',
 complete_listening:'完整听音：是否已从头到尾听完整条音频。',
};
const DERIVED_DEFINITIONS:Array<[RegExp,(m:RegExpExecArray)=>string]>=[
 [/^(.+)\/dialogue\/(\d+)$/,m=>`完整原视频 ${m[1]} 的第 ${Number(m[2])+1} 句：实听说话人与台词是否符合冻结 P1 对白事件。`],
 [/^(.+)\/audio$/,m=>`完整原视频 ${m[1]}：原 MP4 是否具备冻结音画要求所需的音轨。`],
 [/^(.+)\/([^/]+)\/audible_signal$/,m=>`音频资产 ${m[1]}（${m[2]}）：是否存在可听的声学内容（并非全零样本）。`],
 [/^(.+)\/([^/]+)\/locked_text$/,m=>`音频资产 ${m[1]}（${m[2]}）：实听文本是否符合冻结合成文本。`],
];
export const SOP_DUAL_OVERALL_KEY='overall';
export const SOP_DUAL_VERDICT_KEY='verdict';
export const SOP_DUAL_PROGRAM_UNKNOWN_KEY='derived/program_unknown';
/** The neutral question for one aligned item, a pure function of the key (never of either side's tier, evidence or windows). */
export function describeSopItem(key:string):string{
 if(key===SOP_DUAL_OVERALL_KEY)return '整体语义判断：按本次验收标准，当前全部来源是否存在应当返修的实质性问题（人物身份、叙事、肢体、衔接、台词、声线、画面与声音）？存在重大问题答 fail；只有细小的审美取舍答 soft_issue；没有问题答 pass；无法判断答 cannot_judge。';
 if(key===SOP_DUAL_PROGRAM_UNKNOWN_KEY)return '程序汇总：按冻结的必检要求，这份回答所对应的全部必检项是否都已能够判断（没有因缺少冻结参照或无法观察而无法判断的项）？都能判断答 pass，存在无法判断答 cannot_judge，存在失败答 fail。';
 const part=key.split('/');
 if(part[0]==='video'&&part.length>=3){const name=part.slice(2).join('/');return `完整原视频 ${part[1]} 的必检项「${name}」。${CHECK_DEFINITIONS[name]??''}`.trim();}
 if(part[0]==='asset'&&part.length>=5){const name=part.slice(4).join('/');return `图片资产 ${part[1]}（${part[2]}${part[3]&&part[3]!=='-'?'/'+part[3]:''}）的必检项「${name}」。${CHECK_DEFINITIONS[name]??''}`.trim();}
 if(part[0]==='audio'&&part.length>=3){const name=part.slice(2).join('/');return `完整原音 ${part[1]} 的必检项「${name}」。${CHECK_DEFINITIONS[name]??''}`.trim();}
 if(part[0]==='derived'){const locator=key.slice('derived/'.length);for(const [pattern,build] of DERIVED_DEFINITIONS){const match=pattern.exec(locator);if(match)return build(match);}return `程序派生检查项「${locator}」是否成立。`;}
 return `检查项「${key}」。`;
}

const TIER_OF_RESULT:Record<SopRecheckResult,DualReviewTier>={pass:'ok',fail:'major',cannot_judge:'cannot_judge',soft_issue:'minor'};
const TIER_OF_CHECK=(result:unknown):DualReviewTier=>result==='pass'?'ok':result==='fail'?'major':'cannot_judge';
const RESULT_OF_TIER=(tier:'ok'|'minor'|'major'|'unresolved'):'pass'|'fail'|'cannot_judge'=>tier==='ok'?'pass':tier==='unresolved'?'cannot_judge':'fail';

function structuredEntries(judgment:SopJudgment):Array<{section:'video'|'asset'|'audio';entry:any;prefix:string;locator:(name:string)=>string}>{
 const out:Array<{section:'video'|'asset'|'audio';entry:any;prefix:string;locator:(name:string)=>string}>=[];
 for(const entry of judgment.video_checks??[])out.push({section:'video',entry,prefix:`video/${entry.material_id}`,locator:name=>`${entry.segment_id}/${name}`});
 for(const entry of judgment.asset_checks??[])out.push({section:'asset',entry,prefix:`asset/${entry.material_id}/${entry.logical_id}/${entry.state_id??'-'}`,locator:name=>`${entry.logical_id}/${entry.material_id}/${name}`});
 for(const entry of judgment.audio_checks??[])out.push({section:'audio',entry,prefix:`audio/${entry.material_id}`,locator:name=>`${entry.logical_id}/${entry.material_id}/${name}`});
 return out;
}
const itemOf=(key:string,tier:DualReviewTier,evidence:string):DualReviewItem=>({key:boundedKey(key),tier,windows:[],evidence:evidence.trim()?evidence:'（无证据文本）'});

/** The items one side contributes. 'verdict' mode has the single synthetic item `verdict`. In 'checks' mode: every structured check, every program-derived hard finding that is not a failed check, and `overall` for the model's own free-form findings. */
export function sopDualItems(side:SopDualSide,mode:SopDualMode):DualReviewItem[]{
 const j=side.judgment;
 if(mode==='verdict'){
  const tier:DualReviewTier=j.decision==='pass'?'ok':j.decision==='cannot_judge'?'cannot_judge':j.soft_semantic_only?'minor':'major';
  return [itemOf(SOP_DUAL_VERDICT_KEY,tier,j.reason)];
 }
 const items:DualReviewItem[]=[],checkLocators=new Set<string>();
 for(const {entry,prefix,locator} of structuredEntries(j))for(const [name,check] of Object.entries<any>(entry.checks??{})){
  checkLocators.add(locator(name));
  items.push(itemOf(`${prefix}/${name}`,TIER_OF_CHECK(check?.result),String(check?.evidence??'')));
 }
 for(const finding of j.findings.slice(side.model_finding_count))if(finding.kind==='hard'&&!checkLocators.has(finding.locator))items.push(itemOf(`derived/${finding.locator}`,'major',finding.evidence));
 const own=j.findings.slice(0,side.model_finding_count);
 const overall:DualReviewTier=own.some(f=>f.kind==='hard')?'major':side.model_decision==='cannot_judge'?'cannot_judge':own.length?'minor':'ok';
 items.push(itemOf(SOP_DUAL_OVERALL_KEY,overall,own.length?own.map(f=>`${f.locator}：${f.evidence}`).join('；'):side.judgment.reason));
 // The program may still force cannot_judge for a reason that is not an item (e.g. no frozen voice description to compare with): keep it visible instead of letting it vanish.
 if(j.decision==='cannot_judge'&&!items.some(i=>i.tier==='cannot_judge'))items.push(itemOf(SOP_DUAL_PROGRAM_UNKNOWN_KEY,'cannot_judge',j.reason));
 return items;
}
/** A program-derived finding one side did not raise is "not found" (ok), not "unobserved": add the explicit ok counterpart before aligning. */
function withDerivedCounterparts(primary:DualReviewItem[],cross:DualReviewItem[]):[DualReviewItem[],DualReviewItem[]]{
 const complete=(own:DualReviewItem[],other:DualReviewItem[])=>{
  const have=new Set(own.map(i=>i.key));
  return [...own,...other.filter(i=>i.key.startsWith('derived/')&&!have.has(i.key)).map(i=>itemOf(i.key,'ok','该侧复核后未发现此项问题'))];
 };
 return [complete(primary,cross),complete(cross,primary)];
}
export function alignSopDual(primary:SopDualSide,cross:SopDualSide,mode:SopDualMode):DualAlignedItem[]{
 const [p,c]=withDerivedCounterparts(sopDualItems(primary,mode),sopDualItems(cross,mode));
 return alignDual(p,c);
}

/** One neutral question per non_common item. The text is `describeSopItem(key)` (a pure function of the key) plus a fixed scope sentence: no tier, evidence, window or model name of either side. */
export function sopDualQuestions(aligned:DualAlignedItem[]):DualRecheckQuestion[]{
 return [...aligned].sort((a,b)=>a.key<b.key?-1:a.key>b.key?1:0).filter(item=>item.class==='non_common').map(item=>({key:item.key,question:`${describeSopItem(item.key)}\n请对该项对应的完整媒体整段核对，不限定时间段。`}));
}
/** The instruction appended to the frozen review context for a recheck. Identical bytes go to both models; it holds the question list only. */
export function sopDualRecheckInstruction(questions:DualRecheckQuestion[]):string{
 const overall=questions.some(q=>q.key===SOP_DUAL_OVERALL_KEY);
 return ['SOP_DUAL_RECHECK_V1：这是一次独立复核任务。请重新实看、实听上面全部完整来源与冻结参考，只依据你本次的实际观察，就下列检查项各作一次独立判断；不要重新审核其他事项，也不要假设任何其他审查员的结论。',
  `逐项问题：\n${questions.map((q,i)=>`${i+1}. [${q.key}] ${q.question}`).join('\n')}`,
  `只输出严格 JSON：{"rechecks":[{"key":"方括号内的检查项 key，原样照抄","result":"${overall?'pass|fail|cannot_judge；整体语义判断项另可答 soft_issue':'pass|fail|cannot_judge'}","evidence":"非空的实际观察证据"}]}。根对象只含 rechecks；每项只含 key、result、evidence；key 集合必须精确等于 ${JSON.stringify(questions.map(q=>q.key))}，每项唯一，不得遗漏或增加。无法观察如实 cannot_judge；粗粒度观感不证明逐帧或音素同步。`].join('\n\n');
}
export const sopDualRecheckPrompt=(prefix:string,questions:DualRecheckQuestion[])=>prefix+'\n\n'+sopDualRecheckInstruction(questions);
const unfence=(text:string)=>text.trim().replace(/^```(?:json)?\s*\r?\n?/,'').replace(/\r?\n?```$/,'').trim();
/** Strict parse of a recheck reply; any deviation throws SOP_DUAL_RECHECK_INVALID (a known format failure, never a pass). */
export function parseSopRecheck(text:string,keys:string[]):SopRecheckAnswer[]{
 const bad=()=>{throw Error('SOP_DUAL_RECHECK_INVALID');};
 let raw:any;try{raw=JSON.parse(unfence(text));}catch{return bad();}
 if(!raw||typeof raw!=='object'||Array.isArray(raw)||Object.keys(raw).length!==1||!Array.isArray(raw.rechecks)||raw.rechecks.length!==keys.length)return bad();
 const seen=new Set<string>(),answers:SopRecheckAnswer[]=[];
 for(const item of raw.rechecks){
  if(!item||typeof item!=='object'||Array.isArray(item)||Object.keys(item).length!==3||!['key','result','evidence'].every(k=>Object.hasOwn(item,k)))return bad();
  const allowed=item.key===SOP_DUAL_OVERALL_KEY?['pass','fail','cannot_judge','soft_issue']:['pass','fail','cannot_judge'];
  if(typeof item.key!=='string'||!keys.includes(item.key)||seen.has(item.key)||!allowed.includes(item.result)||typeof item.evidence!=='string'||!item.evidence.trim())return bad();
  seen.add(item.key);answers.push({key:item.key,result:item.result,evidence:item.evidence});
 }
 return answers;
}
const recheckItems=(answers:SopRecheckAnswer[]|null):DualReviewItem[]|null=>answers?answers.map(a=>itemOf(a.key,TIER_OF_RESULT[a.result],a.evidence)):null;

type FinalState='ok'|'minor'|'major'|'unresolved';
function finalState(item:DualResolvedItem):FinalState{
 // A major-vs-minor split is a dispute (`severity_split`), never a consensus: it stays unresolved for a human.
 if(item.status==='disputed'||item.final_tier===null)return 'unresolved';
 return item.final_tier==='major'?'major':item.final_tier==='minor'?'minor':'ok';
}
const sideEvidence=(item:DualResolvedItem)=>`Gemini：${clip(item.gemini.recheck?.evidence??item.gemini.initial.evidence)}\nQwen：${clip(item.qwen.recheck?.evidence??item.qwen.initial.evidence)}`;
const sideTags=(findings:SopFinding[],label:string)=>findings.map(f=>({...f,locator:`${label}/${f.locator}`}));
function finalChecks(section:'video'|'asset'|'audio',primary:SopJudgment,states:Map<string,FinalState>,evidence:Map<string,string>){
 const source=section==='video'?primary.video_checks:section==='asset'?primary.asset_checks:primary.audio_checks;
 return (source??[]).map((entry:any)=>{
  const prefix=section==='video'?`video/${entry.material_id}`:section==='asset'?`asset/${entry.material_id}/${entry.logical_id}/${entry.state_id??'-'}`:`audio/${entry.material_id}`;
  const {observations:_o,heard_dialogue:_h,heard_text:_t,voice_description:_v,...identity}=entry;
  return {...identity,checks:Object.fromEntries(Object.keys(entry.checks??{}).map(name=>{const key=boundedKey(`${prefix}/${name}`);return [name,{result:RESULT_OF_TIER(states.get(key)??'unresolved'),evidence:evidence.get(key)??'（无共识证据）'}];}))};
 });
}
/** The pair-final judgment, a pure function of the resolved items (and, for the check arrays' identity fields, the primary side's structure). */
export function sopDualFinalJudgment(mode:SopDualMode,primary:SopDualSide,cross:SopDualSide,resolved:DualResolvedItem[]):SopJudgment{
 const states=new Map(resolved.map(item=>[item.key,finalState(item)] as const)),evidence=new Map(resolved.map(item=>[item.key,sideEvidence(item)] as const));
 const major=resolved.filter(i=>states.get(i.key)==='major'),minor=resolved.filter(i=>states.get(i.key)==='minor'),open=resolved.filter(i=>states.get(i.key)==='unresolved');
 const decision:SopJudgment['decision']=major.length?'rework':open.length?'cannot_judge':minor.length?'rework':'pass';
 let findings:SopFinding[];
 if(mode==='verdict')findings=decision==='rework'?[...sideTags(primary.judgment.findings,'Gemini'),...sideTags(cross.judgment.findings,'Qwen')]:[];
 else findings=[
  ...major.map((i):SopFinding=>({kind:'hard',locator:i.key,evidence:evidence.get(i.key)!,reason:i.status==='common'?'双模型独立审查一致认定该项失败':'双模型中立复核后一致认定该项失败'})),
  ...minor.map((i):SopFinding=>({kind:'soft',locator:i.key,evidence:evidence.get(i.key)!,reason:'双模型一致认定该项仅为细小的审美取舍'})),
 ];
 const keys=(list:DualResolvedItem[])=>list.slice(0,8).map(i=>i.key).join('、')+(list.length>8?`等共${list.length}项`:'');
 const reason=decision==='rework'
  ?(major.length?`双模型共识：${major.length}项失败（${keys(major)}）；其余${resolved.length-major.length}项已一致或已撤回/待定。`:`双模型共识：仅有细小审美取舍（${keys(minor)}）。`)
  :decision==='cannot_judge'?`双模型未能达成一致或均无法判断：${open.length}项待人工复核（${keys(open)}）。`
  :`双模型共识：全部${resolved.length}项一致通过。`;
 const out:SopJudgment={decision,reason,findings,soft_semantic_only:decision==='rework'&&!major.length};
 if(mode==='checks'){
  if(primary.judgment.video_checks)out.video_checks=finalChecks('video',primary.judgment,states,evidence);
  if(primary.judgment.asset_checks)out.asset_checks=finalChecks('asset',primary.judgment,states,evidence);
  if(primary.judgment.audio_checks)out.audio_checks=finalChecks('audio',primary.judgment,states,evidence);
 }
 if(primary.judgment.advisories||cross.judgment.advisories)out.advisories=[...sideTags((primary.judgment.advisories??[]) as SopFinding[],'Gemini'),...sideTags((cross.judgment.advisories??[]) as SopFinding[],'Qwen')];
 return out;
}

export type SopDualPlan={mode:SopDualMode;aligned:DualAlignedItem[];questions:DualRecheckQuestion[]};
/** Step 1: align the two blind reviews. `questions` is empty in 'verdict' mode (no recheck is possible) and when nothing is non-common. */
export function planSopDual(primary:SopDualSide,cross:SopDualSide,mode:SopDualMode):SopDualPlan{
 const aligned=alignSopDual(primary,cross,mode);
 return {mode,aligned,questions:mode==='checks'?sopDualQuestions(aligned):[]};
}
/** The consensus block stored in BOTH receipts of one pair. `complete:false` means a side produced no usable initial review: nothing is aligned or rechecked and the pair is unresolved. */
export type SopDualConsensus={schema:typeof SOP_DUAL_CONSENSUS_SCHEMA;mode:SopDualMode;complete:boolean;
 sides:{primary:SopDualSide|null;cross:SopDualSide|null};incomplete_reasons:string[];
 questions:DualRecheckQuestion[];rechecks:SopDualRechecks|null;record:DualConsensusRecord|null;final:SopJudgment};
export function incompleteSopConsensus(mode:SopDualMode,sides:{primary:SopDualSide|null;cross:SopDualSide|null},reasons:string[]):SopDualConsensus{
 return {schema:SOP_DUAL_CONSENSUS_SCHEMA,mode,complete:false,sides,incomplete_reasons:reasons,questions:[],rechecks:null,record:null,
  final:{decision:'cannot_judge',reason:`双模型审查未完成（${reasons.join('；')||'一侧无可用初审'}）：一个模型单独的审查不算完成，转人工复核。`,findings:[],soft_semantic_only:false}};
}
/** Step 3: resolve with whatever rechecks came back (null for a side whose recheck failed, or for both when no recheck was possible/needed). */
export function settleSopDual(mode:SopDualMode,primary:SopDualSide,cross:SopDualSide,rechecks:SopDualRechecks|null):SopDualConsensus{
 const plan=planSopDual(primary,cross,mode);
 if(mode==='verdict'&&rechecks)throw Error('DUAL_CONSENSUS_INVALID: verdict mode never rechecks');
 if(rechecks&&!plan.questions.length)throw Error('DUAL_CONSENSUS_INVALID: recheck answers without questions');
 const resolved=resolveDual(plan.aligned,{gemini:recheckItems(rechecks?.primary??null),qwen:recheckItems(rechecks?.cross??null)});
 return {schema:SOP_DUAL_CONSENSUS_SCHEMA,mode,complete:true,sides:{primary,cross},incomplete_reasons:[],questions:plan.questions,rechecks,record:buildDualConsensusRecord(resolved,plan.questions),final:sopDualFinalJudgment(mode,primary,cross,resolved)};
}
/** True only if the stored block equals a fresh recomputation from its own inputs (the sides' initial judgments and the recheck answers). */
export function verifySopDualConsensus(block:unknown):block is SopDualConsensus{
 try{
  const b=block as SopDualConsensus;
  if(!b||b.schema!==SOP_DUAL_CONSENSUS_SCHEMA||!['checks','verdict'].includes(b.mode))return false;
  if(!b.complete){
   const expected=incompleteSopConsensus(b.mode,b.sides,b.incomplete_reasons);
   return !b.record&&Boolean(b.sides)&&Array.isArray(b.incomplete_reasons)&&(!b.sides.primary||!b.sides.cross)&&sopDualHash(expected)===sopDualHash(b);
  }
  if(!b.sides?.primary||!b.sides.cross)return false;
  return sopDualHash(settleSopDual(b.mode,b.sides.primary,b.sides.cross,b.rechecks))===sopDualHash(b);
 }catch{return false;}
}
