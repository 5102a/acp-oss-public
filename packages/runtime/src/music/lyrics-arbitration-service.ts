import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { CreateLyricsArbitration, StoredLyricsArbitrationIntent, GEMINI_REQUEST_MODEL, PrepareLyricsArbitration, LyricsArbitrationReceipt, LyricsArbitrationObservation, PlatformError, LyricsFidelityReport, type LyricsFidelityResult, type SongMaterialIdentity } from '@acp/contract';
import { inspectFlac } from '@acp/adapter-comfyui';
import type { RuntimeService } from '../store.ts';
import { snapshotHash } from '../execution/json-snapshot.ts';
import { NativeAudioReviewService, NATIVE_AUDIO_REPORTED_MODEL_IDS, localNativeAudioTransport, type NativeAudioTransport, assertLocalNativeAudioReady } from './native-audio-review-service.ts';
import { LyricsFidelityService,persistedAsr,asrUncertainty } from './lyrics-fidelity-service.ts';
import { compareLyrics, normalizeLyricsText } from './lyrics-fidelity.ts';
import { importedHistory } from './song-import-history.ts';
import { CloudR2T2ObservationService } from './cloud-r2t2-observation-service.ts';

const hash=(b:Buffer|string)=>createHash('sha256').update(b).digest('hex'), active=new Set<string>();
function fail(m:string):never{throw new PlatformError('GRAPH_CONFLICT',m,'保留原failed与全部观察，使用同一冻结版本的真实原音及完整盲听回执。',409);}
const instruction='你是原音歌词复核员。依次实际听完整原音和两个标注ID的原音片段。独立转录，不按常见句子补全、不附和期望歌词、不强行选择同音字。任何音节不清楚用[听不清]并uncertain=true。纯器乐不得编造人声。片段只作为同一原音目标区间的重复检查，不能代替完整听音。返回JSON：{"heard_lyrics":"完整原音实际听到的歌词","audio_supported":true,"coverage_complete":true,"uncertain":false,"uncertainty_reasons":[],"targets":[{"window_id":"附带ID","heard_lyrics":"该片段实际听到的歌词","uncertain":false,"uncertainty_reasons":[]}]}。这是盲听观察，不是批准。';
// Bounded arbitration policies are supplied by the deployment; the public snapshot ships no pinned production song or hashes.
export interface LyricsArbitrationWindowPolicy{window_id:string;start_sample:number;end_sample:number;line_ids:string[];context_line_ids:string[]}
export interface LyricsArbitrationPolicy{policy_id:string;song_id:string;version_id:string;audio_sha256:string;lyrics_sha256:string;sample_rate:number;total_samples:number;windows:LyricsArbitrationWindowPolicy[]}
/** A clipped boundary may retain adjacent lyrics. Require the entire disputed line,
 * and every heard character must be one ordered contiguous substring of only its
 * immediate context. No substitutions, reordered text, repeats or arbitrary additions.
 */
export function arbitrationTargetExact(lines:{line_id:string;text:string}[],targetIds:string[],contextIds:string[],heard:string):boolean{
 const targetIndices=targetIds.map(id=>lines.findIndex(l=>l.line_id===id));if(targetIndices.some(i=>i<0)||targetIndices.length!==1)return false;
 const target=targetIndices[0]!,indices=contextIds.map(id=>lines.findIndex(l=>l.line_id===id));
 if(!indices.length||indices.some((i,n)=>i<0||Math.abs(i-target)>1||(n>0&&i!==indices[n-1]!+1))||!indices.includes(target))return false;
 const observed=normalizeLyricsText(heard),expectedTarget=normalizeLyricsText(lines[target]!.text),context=indices.map(i=>normalizeLyricsText(lines[i]!.text)).join('');
 return !!observed&&!!expectedTarget&&observed.includes(expectedTarget)&&context.includes(observed);
}
export function arbitrationTargetsExact(lines:{line_id:string;text:string}[],windows:{window_id:string;line_ids:string[];context_line_ids:string[]}[],targets:LyricsArbitrationObservation['targets']):boolean{
 return targets.length===windows.length&&new Set(targets.map(t=>t.window_id)).size===windows.length&&windows.every((w,i)=>{const t=targets[i];return !!t&&t.window_id===w.window_id&&!t.uncertain&&!t.uncertainty_reasons.length&&arbitrationTargetExact(lines,w.line_ids,w.context_line_ids,t.heard_lyrics);});
}
/** Returned-model identities are looked up per REQUESTED model with the same exact table the native audio review uses. */
export function parseArbitrationProvider(raw:Record<string,any>,requestedModel:string=GEMINI_REQUEST_MODEL){
 const identities=NATIVE_AUDIO_REPORTED_MODEL_IDS[requestedModel]??[];
 const candidates=Array.isArray(raw.candidates)?raw.candidates:[],text=candidates.flatMap((c:any)=>c.content?.parts?.filter((p:any)=>!p.thought).map((p:any)=>p.text??'')??[]).join('\n').trim().replace(/^```(?:json)?\s*|\s*```$/gu,'');
 const observation=LyricsArbitrationObservation.parse(JSON.parse(text));
 const reasons=[...observation.uncertainty_reasons];
 if(candidates.length!==1||candidates[0]?.finishReason!=='STOP')reasons.push('provider_incomplete');
 if(!identities.includes(raw.modelVersion)||typeof raw.responseId!=='string'||!raw.responseId)reasons.push('provider_identity_unverified');
 if(!observation.audio_supported||!observation.coverage_complete)reasons.push('coverage_or_audio_unsupported');
 if(!normalizeLyricsText(observation.heard_lyrics)||/听不清|不确定|unclear|inaudible|uncertain|<unk>|\?/iu.test(observation.heard_lyrics))reasons.push('whole_audio_unclear');
 if(observation.targets.some(t=>t.uncertain||t.uncertainty_reasons.length||!normalizeLyricsText(t.heard_lyrics)||/听不清|不确定|unclear|inaudible|uncertain|<unk>|\?/iu.test(t.heard_lyrics)))reasons.push('target_unclear');
 return {...observation,uncertain:observation.uncertain||reasons.length>0,uncertainty_reasons:[...new Set(reasons)]};
}
export class LyricsArbitrationService {
 constructor(private readonly runtime:RuntimeService,private readonly transport:NativeAudioTransport=localNativeAudioTransport,private readonly policy:LyricsArbitrationPolicy|null=null){}
 private requirePolicy():LyricsArbitrationPolicy{if(!this.policy)fail('未配置歌词仲裁目标区间策略');return this.policy;}
 private ready(){if(!this.runtime.getStore().db.prepare("SELECT 1 FROM sqlite_master WHERE name='lyrics_arbitrations'").get())throw new PlatformError('ADAPTER_UNAVAILABLE','歌词仲裁存储未迁移','应用统一0024迁移。',503);}
 private read(project:string,ref:SongMaterialIdentity){const m=this.runtime.getMaterialV2(ref.material_id),b=this.runtime.readMaterialV2Bytes(ref.material_id).bytes;if((m.project_id!==project&&m.project_id!==null)||m.sha256!==ref.sha256||hash(b)!==ref.sha256||m.size_bytes!==b.length)fail('仲裁CAS身份、字节或SHA不匹配');return {material:m,bytes:b};}
 private material(project:string,id:string,role:string,bytes:Buffer,inputs:Record<string,string>,mime='application/json',extra:Record<string,unknown>={}){
  const m=this.runtime.registerMaterial({project_id:project,type_id:mime==='audio/flac'?'audio':'structured-data',mime_type:mime,retention_class:'project',bytes_base64:bytes.toString('base64'),metadata_json:{lyrics_arbitration_id:id,lyrics_arbitration_role:role,...extra}});
  const old=this.runtime.getStore().getLineage(m.material_id);if(old){if(old.produced_by!==id||snapshotHash(JSON.parse(old.input_bindings))!==snapshotHash(inputs))fail('仲裁材料已绑定不同运行');}
  else this.runtime.getStore().insertLineage({lineage_id:`lin_${randomUUID()}`,material_id:m.material_id,produced_by:id,derived_from:JSON.stringify(Object.values(inputs)),input_bindings:JSON.stringify(inputs)});
  return {material_id:m.material_id,sha256:m.sha256};
 }
 private diagnostic(project:string,audio:SongMaterialIdentity,sourceBytes:number,ref:SongMaterialIdentity){
  const d=JSON.parse(this.read(project,ref).bytes.toString('utf8'));
  if(d.method!=='native_gemini_inline_audio_blind_review'||d.source_sha256!==audio.sha256||d.source_bytes!==sourceBytes||d.native_audio_request?.inline_bytes_sha256!==audio.sha256||d.native_audio_request?.blind_no_expected_lyrics!==true||typeof d.request_id!=='string'||!d.request_id)fail('外部艺术诊断未绑定原音声明');
  const p=d.provider_response,text=p?.candidates?.flatMap((c:any)=>c.content?.parts?.filter((x:any)=>!x.thought).map((x:any)=>x.text??'')??[]).join('\n').trim().replace(/^```(?:json)?\s*|\s*```$/gu,'');
  if(!text||JSON.parse(text).heard_lyrics!==d.review?.heard_lyrics||p.responseId!==d.request_id)fail('艺术诊断与原始响应不一致');
  // This report is only an unattested diagnostic. Its source hash declarations never prove hearing.
  return d;
 }
 private collect(songId:string,versionId:string,input:PrepareLyricsArbitration,register:boolean){
  this.ready();const policy=this.requirePolicy(),native=new NativeAudioReviewService(this.runtime),s=native.sources(songId,versionId,input.job_id,input.production_plan_id);
  if(importedHistory(this.runtime,'song_versions',versionId))fail('导入历史版本不能使用本地新仲裁通行凭证');
  if(s.audio&&this.runtime.getMaterialV2(s.audio.material_id).metadata_json.workflow_id!=='yue2_render_edited')fail('仲裁仅支持edited工作流');
  if(songId!==policy.song_id||versionId!==policy.version_id||s.audio.sha256!==policy.audio_sha256||snapshotHash(s.frozen.lyrics)!==policy.lyrics_sha256||s.info.sample_rate!==policy.sample_rate||s.info.total_samples!==policy.total_samples)fail('当前候选不符合临时单候选已审查目标区间策略');
  const fidelity=new LyricsFidelityService(this.runtime),old=fidelity.list(songId,versionId).find(r=>r.report_material.material_id===input.prior_failed_report.material_id&&r.report_material.sha256===input.prior_failed_report.sha256);
  if(!old||old.report.schema_version!==1||old.report.rule_version!=='lyrics-fidelity-v1'||old.report.verdict!=='failed'||old.report.job_id!==input.job_id||snapshotHash(old.report.audio)!==snapshotHash(s.audio))fail('必须引用同一原音原版本持久v1failed');
  for(const ref of input.diagnostic_refs){this.diagnostic(s.frozen.project_id,s.audio,s.content.bytes.length,ref);const db=this.runtime.getStore().db,row=db.prepare('SELECT * FROM lyrics_arbitration_diagnostics WHERE material_id=?').get(ref.material_id);
   if(row&&(row.song_id!==songId||row.version_id!==versionId||row.audio_material_id!==s.audio.material_id||row.sha256!==ref.sha256))fail('外部诊断已绑定不同版本');
   if(register&&!row)db.prepare('INSERT INTO lyrics_arbitration_diagnostics VALUES(?,?,?,?,?)').run(ref.material_id,songId,versionId,s.audio.material_id,ref.sha256);
  }
  const diagnostics=this.runtime.getStore().db.prepare('SELECT material_id,sha256 FROM lyrics_arbitration_diagnostics WHERE version_id=? AND audio_material_id=? ORDER BY material_id').all(versionId,s.audio.material_id).map(r=>({material_id:String(r.material_id),sha256:String(r.sha256)}));
  for(const ref of diagnostics)this.diagnostic(s.frozen.project_id,s.audio,s.content.bytes.length,ref);
  // Explicitly include persisted uncertain native observations as well as the v1 automatic collector.
  const nativeReceipts=native.list(songId,versionId).filter(r=>r.job_id===input.job_id&&r.audio.material_id===s.audio.material_id);
  const refs=[...old.report.observations.map(o=>o.evidence),...diagnostics,...nativeReceipts.filter(r=>r.observation_material).map(r=>r.observation_material!)];
  const report=fidelity.evaluate(songId,versionId,{job_id:input.job_id,evidence_refs:refs});
  const sameAudioAssets=s.frozen.assets.filter(a=>['audio','original_audio'].includes(a.role)&&a.sha256===s.audio.sha256);
  sameAudioAssets.forEach(a=>this.read(s.frozen.project_id,a));
  const assetIds=[...new Set([s.audio.material_id,...sameAudioAssets.map(a=>a.material_id)])];
  const asrRows=this.runtime.getStore().db.prepare(`SELECT transcription_id,source_material_id,status,response_json,options_json,request_hash FROM asr_transcriptions WHERE project_id=? AND source_material_id IN (${assetIds.map(()=>'?').join(',')}) ORDER BY transcription_id`).all(s.frozen.project_id,...assetIds);
  for(const row of asrRows){if(row.status!=='succeeded'||row.source_material_id===s.audio.material_id)continue;
   const response=JSON.parse(String(row.response_json)),m=this.runtime.getMaterialV2(response.outputs.transcript_material_id),evidence={material_id:m.material_id,sha256:m.sha256},source={material_id:String(row.source_material_id),sha256:s.audio.sha256},verified=persistedAsr(this.runtime,s.frozen,source,evidence),text=verified.receipt.result.text,uncertainty=asrUncertainty(verified.receipt.result,verified.options,s.frozen);
   if(!normalizeLyricsText(text)||/听不清|不确定|unclear|inaudible|uncertain|<unk>|\?/iu.test(text))uncertainty.push('unclear_or_missing_lyrics');
   report.observations.push({evidence,method:'persisted_r2t2',provenance:'runtime_receipt',observation_id:verified.observationId,uncertain:uncertainty.length>0,uncertainty_reasons:uncertainty,...compareLyrics(s.frozen.lyrics!,text)});
  }
  report.observations.sort((a,b)=>a.evidence.material_id.localeCompare(b.evidence.material_id));if(report.observations.length>32)fail('全部原音观察超过仲裁有界数量');
  // Native pending/failed/unknown are preserved as diagnostics, never represented as heard audio.
  for(const receipt of nativeReceipts)native.verifyEnvelope(songId,versionId,receipt.review_id);
  const cloudReceipts=new CloudR2T2ObservationService(this.runtime).list(songId,versionId).filter(r=>r.job_id===input.job_id&&r.audio.material_id===s.audio.material_id);
  const conflictLines=[...new Set(report.observations.flatMap(o=>o.edits.map(e=>e.line_id)))].sort();
  if(!conflictLines.length||conflictLines.some(l=>!policy.windows.some(w=>w.line_ids.includes(l))))fail('已知争议超出已审查的所有目标窗口');
  const evidence={schema_version:1,context:{project_id:s.frozen.project_id,song_id:songId,version_id:versionId,version_sha256:s.frozen.content_sha256,lyrics_sha256:snapshotHash(s.frozen.lyrics),job_id:input.job_id,node_run_id:s.owned.node_run_id,audio:s.audio,source_bytes:s.content.bytes.length,sample_rate:s.info.sample_rate,total_samples:s.info.total_samples},prior_failed_report:old,report,diagnostics,asr_rows:asrRows,native_receipts:nativeReceipts,policy};
  // Keep old evidence hashes stable until a new typed cloud observation exists.
  const completeEvidence=cloudReceipts.length?{...evidence,cloud_r2t2_receipts:cloudReceipts}:evidence;
  return {s,evidence:completeEvidence,evidenceHash:snapshotHash(completeEvidence),report,diagnostics,conflictLines};
 }
 prepare(songId:string,versionId:string,raw:PrepareLyricsArbitration){const input=PrepareLyricsArbitration.parse(raw),c=this.collect(songId,versionId,input,true);return {evidence_set_sha256:c.evidenceHash,conflict_line_ids:c.conflictLines,prior_failed_report:input.prior_failed_report,audio:c.s.audio,version_sha256:c.s.frozen.content_sha256,lyrics_sha256:snapshotHash(c.s.frozen.lyrics)};}
 private pcm(bytes:Buffer,sampleRate:number,channels:number){return execFileSync(process.env.ACP_ARBITRATION_FFMPEG??'ffmpeg',['-hide_banner','-loglevel','error','-i','pipe:0','-map','0:a:0','-f','s32le','-acodec','pcm_s32le','-ar',String(sampleRate),'-ac',String(channels),'pipe:1'],{input:bytes,maxBuffer:256*1024*1024,timeout:20000,windowsHide:true});}
 private clips(c:ReturnType<LyricsArbitrationService['collect']>,id:string){
  const policy=this.requirePolicy(),full=this.pcm(c.s.content.bytes,c.s.info.sample_rate,c.s.info.channels),width=4*c.s.info.channels;
  if(full.length!==width*c.s.info.total_samples)fail('原音解码样本数不匹配');
  const temp=mkdtempSync(join(tmpdir(),'acp-edited-arbitration-'));
  try{return policy.windows.map(w=>{const selected=full.subarray(w.start_sample*width,w.end_sample*width),file=join(temp,`${w.window_id}.flac`);
   execFileSync(process.env.ACP_ARBITRATION_FFMPEG??'ffmpeg',['-hide_banner','-loglevel','error','-f','s32le','-ar',String(c.s.info.sample_rate),'-ac',String(c.s.info.channels),'-i','pipe:0','-c:a','flac',file],{input:selected,maxBuffer:65536,timeout:20000,windowsHide:true});
   const bytes=readFileSync(file),info=inspectFlac(bytes);if(info.total_samples!==w.end_sample-w.start_sample||!this.pcm(bytes,info.sample_rate,info.channels).equals(selected))fail('目标片段不是原音精确PCM样本');
   const clip=this.material(c.s.frozen.project_id,id,`clip:${w.window_id}`,bytes,{audio:c.s.audio.material_id},'audio/flac',{start_sample:w.start_sample,end_sample:w.end_sample,source_pcm_sha256:hash(full),clip_pcm_sha256:hash(selected)});return {...w,clip};
  });}finally{const p=resolve(temp);if(!p.startsWith(resolve(tmpdir())+sep)||!p.includes('acp-edited-arbitration-'))throw Error('Unsafe temp cleanup');rmSync(p,{recursive:true,force:true});}
 }
 private payload(r:LyricsArbitrationReceipt){return {contents:[{role:'user',parts:[{text:instruction},{text:'完整原音'},{inlineData:{mimeType:'audio/flac',data:this.read(r.project_id,r.audio).bytes.toString('base64')}},...r.windows.flatMap(w=>[{text:`window_id=${w.window_id}; source_start_sample=${w.start_sample}; source_end_sample=${w.end_sample}; sample_rate=${r.sample_rate}`},{inlineData:{mimeType:'audio/flac',data:this.read(r.project_id,w.clip).bytes.toString('base64')}}])]}],generationConfig:{responseMimeType:'application/json'}};}
 private save(r:LyricsArbitrationReceipt){r.updated_at=new Date().toISOString();this.runtime.getStore().db.prepare('UPDATE lyrics_arbitrations SET status=?,receipt_json=?,updated_at=? WHERE arbitration_id=?').run(r.status,JSON.stringify(LyricsArbitrationReceipt.parse(r)),r.updated_at,r.arbitration_id);}
 async create(songId:string,versionId:string,raw:CreateLyricsArbitration):Promise<LyricsArbitrationReceipt>{
  this.ready();const input=CreateLyricsArbitration.parse(raw),inputHash=snapshotHash(input),db=this.runtime.getStore().db;
  const old=db.prepare('SELECT arbitration_id,input_sha256 FROM lyrics_arbitrations WHERE version_id=? AND idempotency_key=?').get(versionId,input.idempotency_key);
  if(old){if(importedHistory(this.runtime,'lyrics_arbitrations',String(old.arbitration_id)))fail('历史仲裁仅可读取，禁止作为新环境请求复用');if(old.input_sha256!==inputHash)fail('幂等键已绑定不同请求');return this.get(songId,versionId,String(old.arbitration_id));}
  const c=this.collect(songId,versionId,input,true);if(c.evidenceHash!==input.expected_evidence_set_sha256)fail('证据集合已变化');
  if(db.prepare('SELECT 1 FROM lyrics_arbitrations WHERE version_id=? AND audio_sha256=?').get(versionId,c.s.audio.sha256))fail('同一候选仅允许一次有界正式仲裁，不重提');
  if(this.transport===localNativeAudioTransport)await assertLocalNativeAudioReady();
  const id=`lyricsarb_${randomUUID()}`,windows=this.clips(c,id),at=new Date().toISOString(),evidenceMaterial=this.material(c.s.frozen.project_id,id,'evidence',Buffer.from(JSON.stringify(c.evidence)),{audio:c.s.audio.material_id,prior_failed_report:input.prior_failed_report.material_id,...Object.fromEntries(c.report.observations.map((o,i)=>[`evidence_${i}`,o.evidence.material_id]))});
  const inputMaterial=this.material(c.s.frozen.project_id,id,'intent',Buffer.from(JSON.stringify(input)),{audio:c.s.audio.material_id,prior_failed_report:input.prior_failed_report.material_id});
  const r:LyricsArbitrationReceipt={schema_version:1,method:'runtime_edited_lyrics_arbitration_v1',arbitration_id:id,project_id:c.s.frozen.project_id,song_id:songId,version_id:versionId,version_sha256:c.s.frozen.content_sha256,lyrics_sha256:snapshotHash(c.s.frozen.lyrics),job_id:input.job_id,production_plan_id:input.production_plan_id,node_run_id:c.s.owned.node_run_id,audio:c.s.audio,source_bytes:c.s.content.bytes.length,sample_rate:c.s.info.sample_rate,total_samples:c.s.info.total_samples,prior_failed_report:input.prior_failed_report,evidence_set_sha256:c.evidenceHash,input_material:inputMaterial,evidence_material:evidenceMaterial,windows,requested_model:input.model,returned_model:null,response_id:null,http_status:null,request_id:null,request_material:{material_id:'pending',sha256:'0'.repeat(64)},response_material:null,observation_material:null,observation:null,report_material:null,status:'submitting',error_code:null,created_at:at,updated_at:at};
  const body=Buffer.from(JSON.stringify(this.payload(r))),inputs={audio:r.audio.material_id,evidence:evidenceMaterial.material_id,...Object.fromEntries(windows.map(w=>[w.window_id,w.clip.material_id]))};
  r.request_material=this.material(r.project_id,id,'request',body,inputs);
  const raced=this.runtime.getStore().transaction(()=>{const other=db.prepare('SELECT arbitration_id,input_sha256,idempotency_key FROM lyrics_arbitrations WHERE version_id=? AND audio_sha256=?').get(versionId,r.audio.sha256);if(other){if(other.idempotency_key===input.idempotency_key&&other.input_sha256===inputHash)return String(other.arbitration_id);fail('并发仲裁已拥有该候选');}db.prepare('INSERT INTO lyrics_arbitrations VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(id,r.project_id,songId,versionId,r.audio.sha256,input.idempotency_key,inputHash,'submitting',JSON.stringify(r),at,at);return null;});
  if(raced)return this.get(songId,versionId,raced);
  active.add(id);
  try{const file=join(this.runtime.getMaterialStorageRoot(),this.runtime.getMaterialV2(r.request_material.material_id).storage_object_id),response=await this.transport(file,input.model),bytes=Buffer.from(response.raw_body_base64,'base64');
   if(!bytes.length||bytes.length>8*1024*1024)throw Error('invalid_response_bytes');
   r.response_material=this.material(r.project_id,id,'response',bytes,{audio:r.audio.material_id,request:r.request_material.material_id});r.http_status=response.http_status;r.request_id=response.request_id;this.save(r);
   if(response.http_status<200||response.http_status>=300){r.status='failed';r.error_code=`provider_http_${response.http_status}`;this.save(r);return r;}
   return this.complete(r);
  }catch{r.status=r.response_material?'needs_review':'submission_unknown';r.error_code=r.response_material?'response_interpretation_failed':'native_transport_unknown';this.save(r);return r;}finally{active.delete(id);}
 }
 private complete(r:LyricsArbitrationReceipt){
  if(!r.response_material)fail('没有实际provider响应');const raw=JSON.parse(this.read(r.project_id,r.response_material).bytes.toString('utf8'));
  r.returned_model=typeof raw.modelVersion==='string'?raw.modelVersion:null;r.response_id=typeof raw.responseId==='string'?raw.responseId:null;r.observation=parseArbitrationProvider(raw,r.requested_model);
  r.observation_material=this.material(r.project_id,r.arbitration_id,'observation',Buffer.from(JSON.stringify(r.observation)),{audio:r.audio.material_id,request:r.request_material.material_id,response:r.response_material.material_id});
  r.status=r.observation.uncertain?'needs_review':'observed';this.save(r);
  const c=this.verify(r),whole=compareLyrics(c.s.frozen.lyrics!,r.observation.heard_lyrics),targets=r.observation.targets;
  const targetMismatch=!arbitrationTargetsExact(c.s.frozen.lyrics!.sections.flatMap(s=>s.lines),r.windows,targets);
  const verdict=r.observation.uncertain?'inconclusive':!whole.exact||targetMismatch?'failed':'pass';
  const report=LyricsFidelityReport.parse({...c.report,schema_version:2,rule_version:'lyrics-fidelity-v2-adjudicated',verdict,reasons:verdict==='pass'?['bound_blind_full_and_target_review_resolved_recorded_conflicts']:verdict==='failed'?['new_full_or_target_character_difference']:['new_review_uncertain'],adjudication:{arbitration_id:r.arbitration_id,evidence_set_sha256:r.evidence_set_sha256,prior_failed_report:r.prior_failed_report,observation_material:r.observation_material}});
  r.report_material=new LyricsFidelityService(this.runtime).persist(r.song_id,r.version_id,report).report_material;this.save(r);return r;
 }
 get(songId:string,versionId:string,id:string){this.ready();const row=this.runtime.getStore().db.prepare('SELECT * FROM lyrics_arbitrations WHERE arbitration_id=? AND song_id=? AND version_id=?').get(id,songId,versionId);if(!row)fail('仲裁记录不存在');const r=LyricsArbitrationReceipt.parse(JSON.parse(String(row.receipt_json)));if(r.arbitration_id!==id||r.project_id!==row.project_id||r.song_id!==songId||r.version_id!==versionId||r.status!==row.status||r.audio.sha256!==row.audio_sha256)fail('仲裁回执与账本不匹配');
  if((r.status==='submitting'||(['observed','needs_review'].includes(r.status)&&r.observation&&!r.report_material))&&!active.has(id)){if(r.response_material){try{return this.complete(r);}catch{r.status='needs_review';r.error_code='recovery_interpretation_failed';}}else{r.status='submission_unknown';r.error_code='runtime_restarted_after_intent';}this.save(r);}return r;
 }
 list(songId:string,versionId:string){this.ready();return this.runtime.getStore().db.prepare('SELECT arbitration_id FROM lyrics_arbitrations WHERE song_id=? AND version_id=? ORDER BY rowid').all(songId,versionId).map(row=>this.get(songId,versionId,String(row.arbitration_id)));}
 private verify(r:LyricsArbitrationReceipt){
  const intent=StoredLyricsArbitrationIntent.parse(JSON.parse(this.read(r.project_id,r.input_material).bytes.toString('utf8'))),ledger=this.runtime.getStore().db.prepare('SELECT input_sha256,idempotency_key FROM lyrics_arbitrations WHERE arbitration_id=?').get(r.arbitration_id);
  if(!ledger||snapshotHash(intent)!==ledger.input_sha256||intent.idempotency_key!==ledger.idempotency_key||intent.job_id!==r.job_id||intent.production_plan_id!==r.production_plan_id||intent.model!==r.requested_model||intent.expected_evidence_set_sha256!==r.evidence_set_sha256||snapshotHash(intent.prior_failed_report)!==snapshotHash(r.prior_failed_report))fail('仲裁意图摘要或固定请求与账本不一致');
  const saved=JSON.parse(this.read(r.project_id,r.evidence_material).bytes.toString('utf8')),diagnostics=saved.diagnostics as SongMaterialIdentity[];
  const c=this.collect(r.song_id,r.version_id,{job_id:r.job_id,production_plan_id:r.production_plan_id,prior_failed_report:r.prior_failed_report,diagnostic_refs:diagnostics},false);
  if(c.evidenceHash!==r.evidence_set_sha256||snapshotHash(saved)!==r.evidence_set_sha256||r.version_sha256!==c.s.frozen.content_sha256||r.lyrics_sha256!==snapshotHash(c.s.frozen.lyrics)||snapshotHash(r.audio)!==snapshotHash(c.s.audio)||r.node_run_id!==c.s.owned.node_run_id||r.source_bytes!==c.s.content.bytes.length||r.sample_rate!==c.s.info.sample_rate||r.total_samples!==c.s.info.total_samples)fail('仲裁证据集合或物理归属已变化');
  const policy=this.requirePolicy();if(snapshotHash(r.windows.map(({clip,...w})=>w))!==snapshotHash(policy.windows))fail('仲裁目标窗口策略被修改');
  const full=this.pcm(c.s.content.bytes,c.s.info.sample_rate,c.s.info.channels),width=4*c.s.info.channels;
  for(const w of r.windows){const clip=this.read(r.project_id,w.clip),info=inspectFlac(clip.bytes),selected=full.subarray(w.start_sample*width,w.end_sample*width);if(info.total_samples!==w.end_sample-w.start_sample||info.sample_rate!==r.sample_rate||info.channels!==c.s.info.channels||!this.pcm(clip.bytes,info.sample_rate,info.channels).equals(selected)||clip.material.metadata_json.start_sample!==w.start_sample||clip.material.metadata_json.end_sample!==w.end_sample||clip.material.metadata_json.source_pcm_sha256!==hash(full)||clip.material.metadata_json.clip_pcm_sha256!==hash(selected))fail('目标音频并非原音精确样本');}
  if(!this.read(r.project_id,r.request_material).bytes.equals(Buffer.from(JSON.stringify(this.payload(r)))))fail('请求不是固定盲听指令、全文与所有原音目标片段');
  const refs:[string,SongMaterialIdentity|null][]=[['intent',r.input_material],['evidence',r.evidence_material],['request',r.request_material],['response',r.response_material],['observation',r.observation_material],...r.windows.map(w=>[`clip:${w.window_id}`,w.clip] as [string,SongMaterialIdentity])];
  const inputsByRole:Record<string,Record<string,string>>={intent:{audio:r.audio.material_id,prior_failed_report:r.prior_failed_report.material_id},evidence:{audio:r.audio.material_id,prior_failed_report:r.prior_failed_report.material_id,...Object.fromEntries(c.report.observations.map((o,i)=>[`evidence_${i}`,o.evidence.material_id]))},request:{audio:r.audio.material_id,evidence:r.evidence_material.material_id,...Object.fromEntries(r.windows.map(w=>[w.window_id,w.clip.material_id]))},response:{audio:r.audio.material_id,request:r.request_material.material_id},observation:{audio:r.audio.material_id,request:r.request_material.material_id,response:r.response_material?.material_id??''}};
  for(const [role,ref] of refs){if(!ref)continue;const m=this.read(r.project_id,ref).material,l=this.runtime.getStore().getLineage(ref.material_id),expected=inputsByRole[role]??{audio:r.audio.material_id};if(m.metadata_json.lyrics_arbitration_id!==r.arbitration_id||m.metadata_json.lyrics_arbitration_role!==role||l?.produced_by!==r.arbitration_id||snapshotHash(JSON.parse(l.input_bindings))!==snapshotHash(expected)||snapshotHash(JSON.parse(l.derived_from))!==snapshotHash(Object.values(expected)))fail('仲裁CAS材料血缘不匹配');}
  if(r.observation){if(!r.response_material||!r.observation_material||r.http_status===null||r.http_status<200||r.http_status>=300)fail('仲裁没有成功原响应');const raw=JSON.parse(this.read(r.project_id,r.response_material).bytes.toString('utf8'));if(raw.modelVersion!==r.returned_model||raw.responseId!==r.response_id||snapshotHash(parseArbitrationProvider(raw,r.requested_model))!==snapshotHash(r.observation)||snapshotHash(JSON.parse(this.read(r.project_id,r.observation_material).bytes.toString('utf8')))!==snapshotHash(r.observation))fail('仲裁观察未忠实绑定原provider响应');}
  return c;
 }
 assertPassed(songId:string,versionId:string,result:LyricsFidelityResult){
  const a=result.report.adjudication;if(!a||result.report.schema_version!==2||result.report.verdict!=='pass')fail('没有可信v2仲裁通过凭证');const r=this.get(songId,versionId,a.arbitration_id),c=this.verify(r);
  if(!r.report_material||snapshotHash(r.report_material)!==snapshotHash(result.report_material)||r.status!=='observed'||r.observation?.uncertain||!r.observation_material||snapshotHash(a)!==snapshotHash({arbitration_id:r.arbitration_id,evidence_set_sha256:r.evidence_set_sha256,prior_failed_report:r.prior_failed_report,observation_material:r.observation_material}))fail('新版规则不是原仲裁持久输出');
  if(!compareLyrics(c.s.frozen.lyrics!,r.observation!.heard_lyrics).exact||!arbitrationTargetsExact(c.s.frozen.lyrics!.sections.flatMap(s=>s.lines),r.windows,r.observation!.targets))fail('仲裁全文或目标区间仍有差异');
  const expected=LyricsFidelityReport.parse({...c.report,schema_version:2,rule_version:'lyrics-fidelity-v2-adjudicated',verdict:'pass',reasons:['bound_blind_full_and_target_review_resolved_recorded_conflicts'],adjudication:a});if(snapshotHash(expected)!==snapshotHash(result.report))fail('v2报告被篡改或证据集合已变化');
 }
}
