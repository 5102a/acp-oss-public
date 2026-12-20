/** Mechanical target checks on verified listening evidence, never new hearing.
 * Lyric-only by construction: it counts required phrases in a lyrics-comparison Brief's heard_lyrics and needs diction=3. So it serves
 * v2-v6 evaluation batches only; a v7 batch (user 2026-10-18: model listening no longer reviews lyrics) is refused with the reason. */
import {existsSync,readFileSync}from'node:fs';import{resolve,join}from'node:path';import{createHash}from'node:crypto';
import{reportSongEvaluation,buildMusicQualityReport,listeningModelOf}from'@acp/runtime/song-evaluation';
import{musicRubricReviewsLyrics}from'@acp/contract';
const normalize=(s:string)=>s.normalize('NFC').replace(/\[[^\]\r\n]*\]/g,'').replace(/[\p{P}\p{Z}\p{S}\s]/gu,'').toLowerCase();
export function auditRequiredMusicPhrases(authored:string,heard:string,phrases:string[]){
 if(!Array.isArray(phrases)||!phrases.length||phrases.length>64||phrases.some(s=>typeof s!=='string'||!normalize(s)))throw Error('需要明确的非空专项乐句，最多64项');
 const a=normalize(authored),h=normalize(heard),count=(s:string,n:string)=>s.split(n).length-1;
 return phrases.map(text=>{const n=normalize(text),expected=count(a,n);if(!expected)throw Error('专项乐句不在冻结原词中');const observed=count(h,n);return{text,expected_occurrences:expected,observed_transcript_occurrences:observed,matched:observed===expected};});
}
export function auditMusicTargets(root:string,input:{track_id:string;review_id:string;required_phrases:string[]}){
 root=resolve(root);
 const planPath=join(root,'quality-plan-v2.json'),rubricVersion=existsSync(planPath)?JSON.parse(readFileSync(planPath,'utf8')).rubric_version:null;
 if(rubricVersion!==null&&!musicRubricReviewsLyrics(rubricVersion))throw Error(`专项乐句核验不适用于${rubricVersion}评测批次：该版本模型听审只评整体听感、节奏和旋律，不转录也不核对歌词（没有heard_lyrics、diction与原词比对Brief）。生成后的歌词只由独立的读音匹配规则（唱出读音与歌词匹配≥90%）检查；v6及更早批次仍可用target-audit。`);
 const report=reportSongEvaluation(root),m=JSON.parse(readFileSync(join(root,'manifest.json'),'utf8')),track=m.tracks.find((t:any)=>t.id===input.track_id);if(!track)throw Error('Unknown track');
 const r=report.reviews.find((r:any)=>r.review_id===input.review_id&&r.mode==='brief'&&r.compare_lyrics===true),binding=r?.tracks.find((t:any)=>t.track_id===track.id),t=r?.observation.tracks.find((t:any)=>t.label===binding?.label);if(!r||!t||t.state!=='observed')throw Error('专项核验必须引用有效完整音频的明确原词复核');
 const phrases=auditRequiredMusicPhrases(track.lyrics,t.heard_lyrics,input.required_phrases),q=buildMusicQualityReport(root,report).tracks.find((t:any)=>t.track_id===track.id),whole=q.listening_acceptance?.state;
 // Dual-model protocol: the Brief pair is read side by side; both models' transcripts and critical dimensions must pass (no single-model pass).
 const dual=report.dual_consensus as any,model=listeningModelOf(JSON.parse(readFileSync(join(root,'reviews',input.review_id,'intent.json'),'utf8')));
 const partnerId=dual?dual.brief?.[model==='qwen'?'gemini':'qwen']??null:null,partner=partnerId?report.reviews.find((x:any)=>x.review_id===partnerId&&x.mode==='brief'&&x.compare_lyrics===true):null;
 const pt=partner?.observation.tracks.find((x:any)=>x.label===partner.tracks.find((b:any)=>b.track_id===track.id)?.label);
 if(dual&&(!partner||pt?.state!=='observed'))throw Error('双模型协议下专项核验需要两模型（reviewer-primary与reviewer-secondary）各一份有效的原词复核');
 const partnerPhrases=pt?auditRequiredMusicPhrases(track.lyrics,pt.heard_lyrics,input.required_phrases):null;
 const critical=['diction','brief_fit'].map(id=>({dimension:id,score:t.dimensions[id].score,...(dual?{model:model==='qwen'?'reviewer-secondary':'reviewer-primary'}:{})})).concat(pt?['diction','brief_fit'].map(id=>({dimension:id,score:pt.dimensions[id].score,model:model==='qwen'?'reviewer-primary':'reviewer-secondary'})):[]);
 const complete=['accepted','accepted_with_minor_residuals'].includes(whole),passed=phrases.every(p=>p.matched)&&(!partnerPhrases||partnerPhrases.every(p=>p.matched))&&critical.every(c=>c.score===3)&&complete&&report.unresolved.length===0;
 const hash=(n:string)=>createHash('sha256').update(readFileSync(join(root,n))).digest('hex');
 return{schema:'music-target-listening-audit-v1',passed,track_id:track.id,audio_sha256:track.sha256,review_id:input.review_id,phrases,critical_dimensions:critical,whole_song_acceptance:whole,independent_review_protocol_complete:q.agent.missing_protocol.length===0,unresolved_reviews:report.unresolved,
  ...(partnerPhrases?{partner_review_id:partnerId,partner_phrases:partnerPhrases}:{}),
  proof:{manifest_sha256:hash('manifest.json'),reply_sha256:hash(`reviews/${input.review_id}/reply.txt`),...(model==='qwen'?{gateway_proof_sha256:hash(`reviews/${input.review_id}/gateway/proof.json`)}:{session_sha256:hash(`reviews/${input.review_id}/session.json`)}),result_sha256:hash(`reviews/${input.review_id}/result.json`),
   ...(partnerId?{partner_reply_sha256:hash(`reviews/${partnerId}/reply.txt`),partner_result_sha256:hash(`reviews/${partnerId}/result.json`)}:{})},model_calls:0,word_alignment_certified:false,human_approval:false,limitations:['Checks count the verified model heard_lyrics, not acoustic word alignment.','Original scores, disagreement and residuals remain in the complete report.']};
}
