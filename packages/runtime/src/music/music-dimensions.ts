/** Detailed coverage; aggregate rubric scores never imply 43 leaf checks. */
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {MusicCreationDimensionCheck,musicRubricReviewsLyrics} from '@acp/contract';
export function musicCreationDimensions(){
 const raw=readFileSync(new URL('../../../../scripts/music_dimensions_catalog.json',import.meta.url)),c=JSON.parse(raw.toString('utf8'));
 if(c.schema!=='music-creation-dimensions-v1'||c.dimensions.length!==43||new Set(c.dimensions.map((d:any)=>d.id)).size!==43)throw Error('Invalid creation dimension catalog');
 return {...c,sha256:createHash('sha256').update(raw).digest('hex')};
}
export function validateCreationListeningChecks(track:any,duration:number,catalog=musicCreationDimensions(),mode?:string){
 const cells=track.dimension_checks;if(cells===undefined)return;
 const expected=catalog.dimensions.map((d:any)=>d.id),ids=Object.keys(cells);
 if(ids.length!==43||expected.some((id:string)=>!ids.includes(id)))throw Error('Creation listening checks require all 43 unique dimensions');
 for(const d of catalog.dimensions){
  const c=MusicCreationDimensionCheck.parse(cells[d.id]);
  if(!d.listen&&c.state!=='not_applicable')throw Error('Archive/rights cannot be verified by audio listening');
  // A blind/pair session receives no Brief. Preserve its explicit no-score
  // non-applicability rather than require an invented intent judgment.
  const unavailableBrief=d.id==='brief'&&['blind','pair'].includes(mode??'');
  if(d.listen&&c.state==='not_applicable'&&!unavailableBrief)throw Error('Audio dimension must be judged or explicitly cannot_judge');
  if(!['not_applicable','cannot_judge'].includes(c.state)){
   if(track.state!=='observed'||!c.evidence.length)throw Error('Claimed dimension needs observed audio and located evidence');
   if(['local_issue','major_issue'].includes(c.state)&&!c.residual.trim())throw Error('Issue must retain explicit residual');
  }
  if(['met','cannot_judge','not_applicable'].includes(c.state)&&c.residual!=='')throw Error('No hidden residual allowed');
  if(c.evidence.some((e:any)=>e.end<=e.start||e.end>duration+0.1||!track.coverage.some((w:[number,number])=>e.start>=w[0]&&e.end<=w[1]+0.1)))throw Error('Creation evidence outside observed audio');
 }
}
export function requireFrozenCreationChecks(observation:any,frozen:any,mode?:string){
 if(!frozen)return;
 for(const t of observation.tracks){if(!t.dimension_checks)throw Error('Frozen 43-dimension checklist missing');validateCreationListeningChecks(t,Math.max(0,...t.coverage.map((w:number[])=>w[1])),frozen,mode);}
}
/** `rubricVersion` only switches the closing reminder: v2-v6 plans keep the original text byte-identical; v7 (no lyric review) has no phrase_audit. */
export function creationListeningInstructions(catalog:any,rubricVersion?:string){
 const keep=rubricVersion===undefined||musicRubricReviewsLyrics(rubricVersion)?'保持原17项评分和phrase_audit，不用细项均分替代主量表。':'保持主量表全部维度评分，不用细项均分替代主量表。';
 return '\n43维度细项听审：每个track另加dimension_checks，键为下面全部43个id。每个值结构为'+JSON.stringify({state:'met|local_issue|major_issue|cannot_judge|not_applicable',reason:'实际观察或无法判断原因',residual:'问题和取舍；met/未知/不适用时为空',evidence:[{start:0,end:1,observation:'实际听到的现象'}]})+
 '。仅听到的细项才能met，局部/重大问题分别记录，不能复制大项评分填完43项。精确和弦/乐器身份、未给出的歌名/Brief、无法证实传唱潜力均cannot_judge。archive/rights固定not_applicable；其他没有相应人声的项目也明确cannot_judge。整曲项目必须完整听完。当前附件只证明混合音频的模型听证，不证明独立分轨听审或真人认可。'+keep+'逐项焦点：'+JSON.stringify(catalog.dimensions.map((d:any)=>({id:d.id,label:d.label,focus:d.listen??'不能从声音判断'})));
}
/** Input must come from receipt-verified reportSongEvaluation. */
export function creationListeningAudit(verified:any,catalog?:any){
 const c=catalog??musicCreationDimensions();
 return {schema:'music-dimensions-listening-audit-v1',manifest_sha256:verified.manifest_sha256,
  tracks:verified.quality.map((q:any)=>({track_id:q.id,audio_sha256:q.source_sha256,
   dimensions:c.dimensions.map((d:any)=>{
    const observations=verified.reviews.filter((r:any)=>r.tracks.some((t:any)=>t.track_id===q.id)).map((r:any)=>{
     const bound=r.tracks.find((t:any)=>t.track_id===q.id),t=r.observation.tracks.find((t:any)=>t.label===bound.label),cell=t.dimension_checks?.[d.id];
     return {review_id:r.review_id,mode:r.mode,cell:cell??null,source_scope:'mixed_audio',state:cell?.state??'broad_review_only',aggregate_dimensions:d.rubric};
    });
    const states=observations.map((r:any)=>r.state),hasLeaf=observations.some((r:any)=>r.cell);
    return {dimension_id:d.id,label:d.label,focus:d.listen,observations,
     state:!d.listen?'requires_non_audio_verification':!hasLeaf?'pending_real_dimension_review':states.includes('major_issue')?'major_issue':states.includes('local_issue')?'local_issue':states.includes('cannot_judge')?'pending':new Set(states).size>1?'conflict':'observed_model_only'};
   }),separate_stem_review:'pending_unless_separately_registered_and_listened',human_acceptance:'not_asserted'})),
  unresolved:verified.unresolved,approval_authority:false,rights_verified:false};
}
