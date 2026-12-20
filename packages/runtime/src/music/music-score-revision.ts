/** Evidence-bound local score revision. No provider calls or artistic verdict. */
import {createHash} from 'node:crypto';
import {existsSync,readFileSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {reportSongEvaluation,revisionListeningBasis} from './song-evaluation.ts';
import {buildMusicQualityReport} from './song-quality-rubric.ts';
import {inspectRevisionParentPlan} from './revision-parent-plan.ts';
import {buildSongScoreMap,verifySavedSongMap,type SongScoreMap} from './song-score-map.ts';

const hash=(bytes:Buffer|string)=>createHash('sha256').update(bytes).digest('hex');
function requireValue(ok:unknown,message:string):asserts ok {if(!ok)throw Error(message);}
function text(value:unknown){return typeof value==='string'&&value.trim().length>0;}
function source(ref:any){
  requireValue(ref&&text(ref.path)&&/^[a-f0-9]{64}$/.test(ref.sha256),'需要实际文件路径和SHA256');
  const path=resolve(ref.path),bytes=readFileSync(path);requireValue(hash(bytes)===ref.sha256,'源文件SHA改变：'+path);
  return {path,bytes,sha256:ref.sha256 as string};
}

/** Native Vocal/Ins ABC bars. Preserve headers and layout; do not infer sung timing. */
export function scoreBars(abc:string){
  const bars=new Map<string,string>(),counts=new Map<string,number>(),layout:string[]=[];let voice='';
  for(const line of abc.replace(/\r\n/g,'\n').split('\n')){
    const stripped=line.trim();
    if(!stripped||stripped.startsWith('%')||/^[A-Za-z]:/.test(stripped)){
      const v=/^V:\s*(\S+)/.exec(stripped);if(v)voice=v[1]!;
      layout.push(line);continue;
    }
    requireValue(voice,'ABC音乐行没有声部标记');
    let quoted=false,escaped=false,current='',count=0;
    for(const c of stripped){
      if(c==='"'&&!escaped)quoted=!quoted;
      if(c==='|'&&!quoted){
        requireValue(current.trim(),'不支持空小节或反复线；请使用已展开的原生ABC');
        const multi=/^Z([1-9]\d*)$/.exec(current.trim()),span=multi?Number(multi[1]):1;
        requireValue(Number.isSafeInteger(span)&&span<=4096,'多小节休止超过校验范围');
        for(let n=0;n<span;n++){const bar=(counts.get(voice)??0)+1;counts.set(voice,bar);bars.set(`${voice}:${bar}`,current);}
        current='';count+=span;
      }else current+=c;
      escaped=c==='\\'&&!escaped;
    }
    requireValue(!quoted&&!current.trim(),'音乐行须以完整小节线结束');
    layout.push(`@music:${voice}:${count}`);
  }
  requireValue(bars.size>0,'没有可定位的小节');return {bars,layout};
}

export function diffMusicScore(parent:string,edited:string,issues:any[]){
  const a=scoreBars(parent),b=scoreBars(edited);
  requireValue(JSON.stringify(a.layout)===JSON.stringify(b.layout)&&JSON.stringify([...a.bars.keys()])===JSON.stringify([...b.bars.keys()]),'局部改谱须保留段落、声部、小节数、元数据与谱面布局');
  requireValue(Array.isArray(issues)&&issues.length>0,'必须提供明确问题和修改范围');
  for(const issue of issues)requireValue(text(issue.voice)&&Number.isInteger(issue.first_bar)&&Number.isInteger(issue.last_bar)&&issue.first_bar>=1&&issue.last_bar>=issue.first_bar&&a.bars.has(`${issue.voice}:${issue.first_bar}`)&&a.bars.has(`${issue.voice}:${issue.last_bar}`)&&text(issue.reason),'无效声部/小节范围或修改理由');
  const changes=[...a.bars].filter(([key,value])=>value!==b.bars.get(key)).map(([key,before])=>{
    const colon=key.lastIndexOf(':'),voice=key.slice(0,colon),bar=Number(key.slice(colon+1));
    const supports=issues.map((issue,index)=>({issue,index})).filter(({issue})=>issue.voice===voice&&issue.first_bar<=bar&&bar<=issue.last_bar).map(({index})=>index);
    requireValue(supports.length>0,'实际改谱超出声明范围：'+key);
    return {voice,bar,before,after:b.bars.get(key)!,issue_indices:supports};
  });
  requireValue(changes.length>0,'曲谱没有实质文本改动');
  requireValue(changes.length<a.bars.size,'局部返修不能替换全部音乐小节');
  requireValue(issues.every((_,index)=>changes.some(c=>c.issue_indices.includes(index))),'存在没有对应实际修改的问题范围');
  return {changed_bars:changes,unchanged_bars:a.bars.size-changes.length,total_bars:a.bars.size,diff_kind:'exact_native_bar_text',note_alignment:'not_inferred',waveform_preservation:'not_guaranteed'};
}

/** Unclosed reviews that block a distinct revision. A dead observer retired without observation, or a
 * review reconciled as never submitted (refused before OMP spawned; no provider contact), does not. */
export function revisionBlockingReviews(unresolved:any[]){
  return unresolved.filter(r=>!(r.local_attempt_state==='retired_without_observation'&&r.distinct_revision_may_proceed===true)&&r.state!=='not_submitted');
}

const strings=(o:any):string[]=>typeof o==='string'?[o]:o&&typeof o==='object'?Object.values(o).flatMap(strings):[];
const lineRef=(l:any)=>({line:l.line,text:l.text,first_bar:l.first_bar,last_bar:l.last_bar});
/** Lyric lines whose estimated bar span overlaps the given bars. */
function linesInBars(map:SongScoreMap,first:number,last:number){return map.lines.filter(l=>l.first_bar!==undefined&&l.first_bar<=last&&first<=l.last_bar!).map(lineRef);}

/** Bind each issue to its listening source and lyric location. Review issues cite a judged 1/2 residual and time
 * window. Listener issues keep the user's own words and name a lyric line (or a window on a calibrated map), and
 * the edited bars must overlap that line. A relayed message justifies revising; it is never human approval. */
export function bindRevisionIssues(issues:any[],context:{observation:any;map:SongScoreMap;calibration?:any;humanReviews?:Map<string,any>}){
  return issues.map((issue:any)=>{
    const location=linesInBars(context.map,issue.first_bar,issue.last_bar);
    if((issue.source??'listening_review')==='listening_review'){
      requireValue(context.observation,'听审问题须由evaluation.review_id指向已完成听审');
      const dimension=context.observation.dimensions?.[issue.dimension];
      requireValue(dimension?.state==='judged'&&[1,2].includes(dimension.score)&&text(dimension.residual),'返修问题必须引用实际听审中的1/2分具体残余');
      requireValue(Number.isInteger(issue.evidence_index)&&issue.evidence_index>=0,'问题须引用具体听证时间窗');
      const evidence=dimension.evidence?.[issue.evidence_index];requireValue(evidence&&text(evidence.observation),'所选听证不存在');
      return {...issue,source:'listening_review',score:dimension.score,residual:dimension.residual,evidence,location};
    }
    requireValue(issue.source==='listener_feedback','问题来源须为listening_review或listener_feedback');
    const feedback=issue.feedback,target=feedback?.target;requireValue(text(feedback?.quote),'听众意见须保留用户原话');
    let lines:any[];
    if(Number.isInteger(target?.lyric_line)){lines=context.map.lines.filter(l=>l.line===target.lyric_line&&l.first_bar!==undefined);requireValue(lines.length,`第${target.lyric_line}句不存在或未对齐到小节`);}
    else if(Array.isArray(target?.window)&&target.window.length===2&&Number.isFinite(target.window[0])&&target.window[0]<target.window[1]){
      requireValue(context.calibration?.state==='calibrated','按秒定位的听众意见需要已用人声分轨校准的song-map');
      const hit=new Set(context.calibration.lines.filter((r:any)=>r.audio_start_s<target.window[1]&&target.window[0]<r.audio_end_s).map((r:any)=>r.line));
      lines=context.map.lines.filter(l=>hit.has(l.line));requireValue(lines.length,'该时间窗内没有已对齐的歌词行');
    }else throw Error('听众意见须用lyric_line或window指明位置');
    requireValue(lines.some(l=>l.first_bar<=issue.last_bar&&issue.first_bar<=l.last_bar),`听众意见指向${lines.map(l=>`第${l.line}句「${l.text}」（第${l.first_bar}–${l.last_bar}小节）`).join('、')}，改谱范围第${issue.first_bar}–${issue.last_bar}小节不在其中`);
    let provenance='agent_relayed_user_message';
    if(feedback.human_review_id!==undefined){
      const review=context.humanReviews?.get(String(feedback.human_review_id));requireValue(review,'引用的人工听审不存在或未通过鉴权核验');
      requireValue(strings(review).some(s=>s.includes(feedback.quote)),'用户原话不在该人工听审记录中');provenance='authenticated_human_review';
    }
    return {...issue,source:'listener_feedback',provenance,authenticated:provenance==='authenticated_human_review',target_lines:lines.map(lineRef),location};
  });
}

export function preflightMusicScoreRevision(request:any,actual:{edited_abc_sha256?:string;parent_plan_bundle_sha256?:string;parent_abc_sha256?:string;data_root?:string}={}){
  requireValue(request?.schema==='music-score-revision-request-v1','编辑渲染须提供revision及实际听审/父谱/改谱引用');
  const bundle=source(request.parent_plan_bundle),audio=source(request.parent_audio),edited=source(request.edited_abc);
  if(actual.edited_abc_sha256)requireValue(edited.sha256===actual.edited_abc_sha256,'改谱文件与本次实际提交ABC不一致');
  if(actual.parent_plan_bundle_sha256)requireValue(bundle.sha256===actual.parent_plan_bundle_sha256,'父计划与实际CAS输入不一致');
  let members:Map<string,Buffer>;
  members=inspectRevisionParentPlan(bundle.bytes).members;
  const parentAbc=members.get('score.abc');requireValue(parentAbc,'父计划缺原始ABC');
  if(actual.parent_abc_sha256)requireValue(hash(parentAbc)===actual.parent_abc_sha256,'原谱与实际父计划不一致');
  const parentRequest=JSON.parse(members.get('plan.json')!.toString('utf8')).request;
  // Omitted style/lyrics mean the parent's; stated ones must match it exactly.
  const lyrics=request.lyrics??parentRequest.lyrics;requireValue((request.style??parentRequest.style)===parentRequest.style&&lyrics===parentRequest.lyrics,'默认局部改谱保留父版风格和完整歌词');
  requireValue(Array.isArray(request.preserve)&&request.preserve.length>0&&request.preserve.every(text),'返修必须记录保持项');
  // Listener-only revisions need the bound parent track and its QC, not an agent review to cite.
  const listenerOnly=Array.isArray(request.issues)&&request.issues.length>0&&request.issues.every((i:any)=>i?.source==='listener_feedback');
  const evaluation=request.evaluation;requireValue(evaluation&&text(evaluation.run_dir)&&text(evaluation.track_id)&&(listenerOnly||text(evaluation.review_id)),'缺少实际评测目录、轨道和听审身份');
  const root=resolve(evaluation.run_dir),report=reportSongEvaluation(root);
  requireValue(revisionBlockingReviews(report.unresolved).length===0,'评测尚有未知/待对账听审，禁止新返修');
  const manifest=JSON.parse(readFileSync(join(root,'manifest.json'),'utf8'));
  const track=manifest.tracks.find((t:any)=>t.id===evaluation.track_id);
  requireValue(track&&track.sha256===audio.sha256&&track.version_id===request.parent_version_id,'听审必须对应声明的父版音频和版本');
  const qc=report.quality.find((t:any)=>t.id===track.id);requireValue(qc?.status==='measured','父版必须有完整音频QC');
  let review:any=null,observation:any=null;
  if(text(evaluation.review_id)){
    review=report.reviews.find((r:any)=>r.review_id===evaluation.review_id);const binding=review?.tracks.find((t:any)=>t.track_id===track.id);
    observation=review?.observation.tracks.find((t:any)=>t.label===binding?.label);
    requireValue(review?.observation.schema==='song-listening-review-v2'&&observation?.state==='observed','必须使用已核真实传输回执的完整三档听审；不能手填pass或用ASR代替');
  }
  // dual_model_consensus_v1: listening issues cite the CONSENSUS cell (common or rechecked by both models), whichever dual review is named;
  // a withdrawn item has no residual and a 未达成共识 item is not a conclusion (the user decides it; it may come back as listener_feedback).
  let consensusBasis:any=null;
  const basis=revisionListeningBasis(root,report,track.id,review?.review_id??null);
  if(basis.dual){
    const dual=basis.dual,cells=dual.cells;
    requireValue(dual.state==='complete'&&cells,'双模型共识尚未完成（两份盲审及需要时的两份复核），不能据此返修');
    requireValue([dual.blind.gemini,dual.blind.qwen,dual.brief.gemini,dual.brief.qwen].includes(review.review_id),'返修须引用本轮双模型听审之一（盲审或Brief对照）');
    for(const i of request.issues)if((i?.source??'listening_review')==='listening_review'){const cell=cells.dimensions[i?.dimension];
      requireValue(cell?.consensus_status!=='disputed',`${i?.dimension}两模型未达成共识，不是最终问题；由用户听审判断后作为listener_feedback引用`);
      requireValue(cell?.consensus_status!=='withdrawn','该项在定向复核中被两模型撤回，不是最终问题');}
    observation={dimensions:cells.dimensions};consensusBasis={protocol:'dual_model_consensus_v1',record_sha256:dual.record_sha256,blind:dual.blind,recheck:dual.recheck};
  }
  const diff=diffMusicScore(parentAbc.toString('utf8'),edited.bytes.toString('utf8'),request.issues);
  const map=buildSongScoreMap(parentAbc.toString('utf8'),lyrics),vocalBars=[...scoreBars(parentAbc.toString('utf8')).bars.keys()].filter(k=>k.startsWith('Vocal:')).length;
  requireValue(map.total_bars===vocalBars||!request.issues.some((i:any)=>i?.source==='listener_feedback'),'歌词行定位的小节计数与原谱不一致');
  const calibration=request.score_map?verifySavedSongMap(JSON.parse(source(request.score_map).bytes.toString('utf8')),map):null;
  const humanReviews=new Map<string,any>();
  if(request.issues.some((i:any)=>i?.feedback?.human_review_id!==undefined)){
    const quality=buildMusicQualityReport(root,report,{dataRoot:actual.data_root}),human=quality.tracks.find((t:any)=>t.track_id===track.id)?.human.reviews??[];
    for(const r of human)humanReviews.set(r.review_id,r);
  }
  const issues=bindRevisionIssues(request.issues,{observation,map,calibration,humanReviews});
  const closure=Object.fromEntries(['manifest.json','qc.json',...basis.evidence_files.map((n:string)=>`reviews/${review.review_id}/${n}`),...(consensusBasis?.record_sha256?['dual-consensus.json']:[])].map(name=>[name,hash(readFileSync(join(root,name)))]));
  return {schema:'music-score-revision-preflight-v1',passed:true,parent_version_id:track.version_id,parent_audio_sha256:audio.sha256,parent_plan_bundle_sha256:bundle.sha256,parent_abc_sha256:hash(parentAbc),edited_abc_sha256:edited.sha256,
    review_id:review?.review_id??null,review_closure_sha256:hash(JSON.stringify(closure)),review_result_sha256:review?hash(readFileSync(join(root,'reviews',review.review_id,'result.json'))):null,issues,score_diff:diff,preserve:request.preserve,
    score_map:{abc_sha256:map.abc_sha256,lyrics_sha256:map.lyrics_sha256,alignment:map.alignment,lines:map.lines.length,bar_count_consistent:map.total_bars===vocalBars,
      calibration:calibration&&{state:calibration.state,scale:calibration.scale,offset_s:calibration.offset_s,median_residual_s:calibration.median_residual_s,vocal_audio_sha256:calibration.vocal_audio_sha256,source:calibration.source}},
    retired_unobserved_reviews:report.unresolved,...(consensusBasis?{dual_consensus:consensusBasis}:{}),artistic_improvement:'not_asserted',next:'render_new_version_then_review_actual_audio',request};
}
