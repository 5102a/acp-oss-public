import {DualConsensusRecord,DualReviewItem,DUAL_MODEL_CONSENSUS_VERSION,DUAL_REVIEW_MODELS,type DualAlignedItem,type DualRecheckQuestion,type DualResolvedItem,type DualReviewTier,type DualReviewWindow,type DualSummary} from '@acp/contract';

/**
 * Pure consensus core for the dual-model review rule (reviewer-primary + reviewer-secondary, blind and independent):
 * align -> neutral recheck questions -> resolve -> summarize. No I/O, no clock, no randomness; every list is sorted by key so a record hashes stably.
 * Callers hand in structurally valid items (exactly the DualReviewItem shape); anything else, and duplicate keys on one side, throw DUAL_CONSENSUS_INVALID.
 */
const invalid=(message:string):never=>{throw new Error('DUAL_CONSENSUS_INVALID: '+message);};
const ISSUE_TIERS:ReadonlySet<DualReviewTier>=new Set(['minor','major']);
const byKey=<T extends {key:string}>(a:T,b:T)=>a.key<b.key?-1:a.key>b.key?1:0;

function indexSide(items:DualReviewItem[],side:'gemini'|'qwen'):Map<string,DualReviewItem>{
 if(!Array.isArray(items))return invalid(`${side} items must be an array`);
 const map=new Map<string,DualReviewItem>();
 for(const raw of items){
  const parsed=DualReviewItem.safeParse(raw);
  if(!parsed.success)return invalid(`${side} item ${JSON.stringify((raw as {key?:unknown}|null)?.key??null)} is malformed`);
  if(map.has(parsed.data.key))return invalid(`duplicate key "${parsed.data.key}" on the ${side} side`);
  map.set(parsed.data.key,parsed.data);
 }
 return map;
}
const absent=(key:string):DualReviewItem=>({key,tier:'cannot_judge',windows:[],evidence:''});

/** Union of both sides' keys. Equal tiers (not cannot_judge) = common; both cannot_judge = both_cannot_judge; anything else (including exactly one side cannot_judge, or a key a model did not report) = non_common. */
export function alignDual(gemini:DualReviewItem[],qwen:DualReviewItem[]):DualAlignedItem[]{
 const g=indexSide(gemini,'gemini'),q=indexSide(qwen,'qwen');
 return [...new Set([...g.keys(),...q.keys()])].sort().map(key=>{
  const gi=g.get(key)??absent(key),qi=q.get(key)??absent(key);
  const omitted_by:Array<'gemini'|'qwen'>=[...(g.has(key)?[]:['gemini' as const]),...(q.has(key)?[]:['qwen' as const])];
  const cls:DualAlignedItem['class']=gi.tier==='cannot_judge'&&qi.tier==='cannot_judge'?'both_cannot_judge':gi.tier===qi.tier?'common':'non_common';
  return{key,class:cls,gemini:gi,qwen:qi,omitted_by};
 });
}

/** Windows padded by +-padSec, clipped to [0,durationSec], dropped when entirely outside the song, then merged (touching windows join). */
export function focusWindows(windows:ReadonlyArray<readonly [number,number]>,durationSec:number,padSec:number):DualReviewWindow[]{
 const padded:DualReviewWindow[]=[];
 for(const [start,end] of windows){
  const s=Math.max(0,start-padSec),e=Math.min(durationSec,end+padSec);
  if(s<=e)padded.push([s,e]);
 }
 padded.sort((a,b)=>a[0]-b[0]||a[1]-b[1]);
 const merged:DualReviewWindow[]=[];
 for(const window of padded){
  const last=merged[merged.length-1];
  if(last&&window[0]<=last[1])last[1]=Math.max(last[1],window[1]);else merged.push([window[0],window[1]]);
 }
 return merged;
}
const seconds=(value:number)=>String(Math.round(value*10)/10);

/**
 * One neutral question per non_common item, identical for both models: describe(key) plus a focus sentence over the padded union of BOTH sides' windows
 * (whole song when neither side gave one). It never states a tier, evidence, model name or which side raised the item; a describe() that echoes evidence or a model name is refused.
 */
export function recheckQuestions(aligned:DualAlignedItem[],describe:(key:string)=>string,durationSec:number,padSec=3):DualRecheckQuestion[]{
 if(!Number.isFinite(durationSec)||durationSec<=0)invalid('durationSec must be a positive number');
 if(!Number.isFinite(padSec)||padSec<0)invalid('padSec must be a non-negative number');
 return [...aligned].sort(byKey).filter(item=>item.class==='non_common').map(item=>{
  const text=describe(item.key);
  if(typeof text!=='string'||!text.trim())return invalid(`describe("${item.key}") must return a non-empty string`);
  const lowered=text.toLowerCase();
  for(const leaked of [item.gemini.evidence,item.qwen.evidence])if(leaked.trim().length>=4&&text.includes(leaked.trim()))invalid(`describe("${item.key}") echoes a model's evidence`);
  for(const model of [...Object.values(DUAL_REVIEW_MODELS),'gemini','qwen'])if(lowered.includes(model))invalid(`describe("${item.key}") names a model`);
  const windows=focusWindows([...item.gemini.windows,...item.qwen.windows],durationSec,padSec);
  const focus=windows.length?`请重点核对下列时间段（单位：秒）：${windows.map(([s,e])=>`${seconds(s)}–${seconds(e)}`).join('、')}；其余部分仅作上下文参考。`:'请对整首歌曲完整核对，不限定时间段。';
  return{key:item.key,question:`${text.trim()}\n${focus}`};
 });
}

const sideOf=(item:DualAlignedItem,side:'gemini'|'qwen',recheck:DualReviewItem|null)=>({initial:item[side],recheck});
function recheckIndex(items:DualReviewItem[]|null,side:'gemini'|'qwen'):Map<string,DualReviewItem>|null{return items===null?null:indexSide(items,side);}

/**
 * Final status per key. common: both initial tiers agree. Otherwise both models' recheck decides: equal judged tiers settle it (ok / not_applicable = withdrawn, minor / major = consensus).
 * Anything else stays disputed for a human: minor vs major (`severity_split`: both see an issue but not whether it blocks; never settled as a minor, which would not block
 * under whole-song-first), one ok one issue / ok vs not_applicable (`recheck_split`), any cannot_judge (`cannot_judge`), a missing recheck side (`recheck_unavailable`).
 * A key absent from a non-null recheck list counts as that side's recheck being unavailable. Rechecks for keys that were not asked are ignored.
 */
export function resolveDual(aligned:DualAlignedItem[],recheck:{gemini:DualReviewItem[]|null;qwen:DualReviewItem[]|null}):DualResolvedItem[]{
 const g=recheckIndex(recheck.gemini,'gemini'),q=recheckIndex(recheck.qwen,'qwen'),seen=new Set<string>();
 return [...aligned].sort(byKey).map((item):DualResolvedItem=>{
  if(seen.has(item.key))return invalid(`duplicate aligned key "${item.key}"`);
  seen.add(item.key);
  if(item.class==='common')return{key:item.key,status:'common',final_tier:item.gemini.tier as Exclude<DualReviewTier,'cannot_judge'>,gemini:sideOf(item,'gemini',null),qwen:sideOf(item,'qwen',null)};
  if(item.class==='both_cannot_judge')return{key:item.key,status:'disputed',final_tier:null,gemini:sideOf(item,'gemini',null),qwen:sideOf(item,'qwen',null),reason:'cannot_judge'};
  const gr=g?.get(item.key)??null,qr=q?.get(item.key)??null,sides={gemini:sideOf(item,'gemini',gr),qwen:sideOf(item,'qwen',qr)};
  const disputed=(reason:NonNullable<DualResolvedItem['reason']>):DualResolvedItem=>({key:item.key,status:'disputed',final_tier:null,...sides,reason});
  if(!gr||!qr)return disputed('recheck_unavailable');
  if(gr.tier==='cannot_judge'||qr.tier==='cannot_judge')return disputed('cannot_judge');
  if(gr.tier===qr.tier){
   const tier=gr.tier as Exclude<DualReviewTier,'cannot_judge'>;
   return{key:item.key,status:ISSUE_TIERS.has(tier)?'consensus':'withdrawn',final_tier:tier,...sides};
  }
  if(ISSUE_TIERS.has(gr.tier)&&ISSUE_TIERS.has(qr.tier))return disputed('severity_split');
  return disputed('recheck_split');
 });
}

/** final_issues = common or consensus items whose final tier is minor / major; verdict: issues > needs_human (any disputed) > clean. common_ok_count counts common items with tier ok. */
export function summarizeDual(resolved:DualResolvedItem[]):DualSummary{
 const items=[...resolved].sort(byKey);
 const final_issues=items.filter(item=>(item.status==='common'||item.status==='consensus')&&item.final_tier!==null&&ISSUE_TIERS.has(item.final_tier)),
  withdrawn=items.filter(item=>item.status==='withdrawn'),disputed=items.filter(item=>item.status==='disputed');
 return{final_issues,withdrawn,disputed,common_ok_count:items.filter(item=>item.status==='common'&&item.final_tier==='ok').length,verdict:final_issues.length?'issues':disputed.length?'needs_human':'clean'};
}

/** The auditable record (validated by the contract schema): the questions asked, every resolved item and the summary. */
export function buildDualConsensusRecord(resolved:DualResolvedItem[],questions:DualRecheckQuestion[]=[]):DualConsensusRecord{
 return DualConsensusRecord.parse({version:DUAL_MODEL_CONSENSUS_VERSION,models:{...DUAL_REVIEW_MODELS},questions:[...questions].sort(byKey),resolved:[...resolved].sort(byKey),summary:summarizeDual(resolved)});
}
