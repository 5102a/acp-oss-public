/** Retire a dead local observer, never resolve/redo its unknown provider call. */
import assert from 'node:assert/strict';
import {readFileSync,existsSync,writeFileSync,readdirSync} from 'node:fs';
import {resolve,join} from 'node:path';
import {createHash} from 'node:crypto';
import {observeReviewPidAbsent} from '../bootstrap/sop-review-abandon-proof.ts';
const sha=(b:Buffer|string)=>createHash('sha256').update(b).digest('hex');
const read=(p:string)=>JSON.parse(readFileSync(p,'utf8'));
/** Qwen (dual_model_consensus_v1) reviews run in-process through the local gateway: unknown = a recorded request without a recorded response. */
function gatewayOriginals(root:string,id:string,dir:string,intent:any){
 const m=read(join(root,'manifest.json')),map=read(join(root,'listening-map.private.json'));
 assert(!existsSync(join(dir,'result.json'))&&!existsSync(join(dir,'reply.txt'))&&!existsSync(join(dir,'gateway/response.json')),'A returned review must use ordinary reconciliation');
 assert(existsSync(join(dir,'error.json'))&&existsSync(join(dir,'gateway/request.json')),'Running or never-submitted request cannot be retired here');
 const error=read(join(dir,'error.json'));assert(error.status==='submission_unknown','Only an unknown gateway outcome can be retired');
 assert(m.schema==='song-evaluation-v1'&&sha(readFileSync(join(root,'manifest.json')))===intent.manifest_sha256&&map.manifest_sha256===intent.manifest_sha256,'Manifest identity mismatch');
 const r=read(join(dir,'gateway/request.json'));
 assert(r.schema==='music-gateway-request-v1'&&r.review_id===id&&/^[a-f0-9]{64}$/.test(r.request_sha256)&&Number.isSafeInteger(r.owner_pid)&&r.owner_pid>0,'Original gateway request record required');
 const prompt=readFileSync(join(dir,'prompt.txt'),'utf8');assert(sha(prompt)===intent.prompt_sha256,'Prompt changed');
 for(const i of intent.items){const t=m.tracks.find((t:any)=>t.id===i.track_id),a=map.items.find((a:any)=>a.label===i.label);assert(t&&a&&t.sha256===i.original_sha256&&sha(readFileSync(t.path))===t.sha256&&a.sha256===i.sha256&&sha(readFileSync(a.path))===i.sha256,'Audio identity changed');}
 const files=['intent.json','prompt.txt','error.json',...(existsSync(join(dir,'gateway/upload.json'))?['gateway/upload.json']:[]),'gateway/request.json'],closure=Object.fromEntries(files.map(n=>[n,sha(readFileSync(join(dir,n)))]));
 return{dir,intent,receipt:{process_id:r.owner_pid},manifest_sha256:intent.manifest_sha256,closure,audio_sha256:intent.items.map((i:any)=>i.original_sha256)};
}
function originals(root:string,id:string){
 assert(/^[a-zA-Z0-9_-]{1,100}$/.test(id),'Invalid review id');
 const gatewayDir=join(root,'reviews',id),gatewayIntent=read(join(gatewayDir,'intent.json'));
 if(gatewayIntent.transport==='local_gateway_omni_audio')return gatewayOriginals(root,id,gatewayDir,gatewayIntent);
 const dir=join(root,'reviews',id),intent=read(join(dir,'intent.json')),key=sha(intent.session_id),wire=`wire/${key}.json`,request=`wire/${key}.audio-request.json`,r=read(join(dir,wire)),m=read(join(root,'manifest.json')),map=read(join(root,'listening-map.private.json'));
 assert(!existsSync(join(dir,'result.json'))&&!existsSync(join(dir,'reply.txt'))&&!existsSync(join(dir,'session.json')),'A returned review must use ordinary reconciliation');
 assert(existsSync(join(dir,'error.json'))&&!existsSync(join(dir,`wire/${key}.audio-response.json`)),'Running or returned request cannot be retired here');
 assert(m.schema==='song-evaluation-v1'&&sha(readFileSync(join(root,'manifest.json')))===intent.manifest_sha256&&map.manifest_sha256===intent.manifest_sha256,'Manifest identity mismatch');
 assert(r.schema==='local-omp-process-receipt-v1'&&r.adapter==='omp_native_cli'&&r.status==='submission_unknown'&&r.session_id===intent.session_id&&r.project_id===m.project_id,'Original unknown receipt required');
 const x=r.execution_diagnostic;
 assert(x?.failure_reason==='OMP_EXECUTION_DEADLINE_EXCEEDED'&&x.process_identity_observed===true&&/^\d+$/.test(x.process_creation_filetime)&&Number.isSafeInteger(r.process_id)&&r.process_id>0&&x.pid===r.process_id&&x.elapsed_ms>=x.timeout_ms&&x.timeout_ms>0,'Known local deadline and original process identity required');
 assert(r.stdout_sha256===sha(r.stdout_jsonl),'Original stdout changed');
 const events=r.stdout_jsonl.trim().split(/\r?\n/).filter(Boolean).map((s:string)=>JSON.parse(s));
 assert(events.filter((e:any)=>e.type==='session').length===1&&events.filter((e:any)=>e.type==='turn_start').length===1&&events.filter((e:any)=>e.type==='message_end'&&e.message?.role==='user').length===1,'Original user turn missing');
 assert(events.every((e:any)=>!['agent_end','turn_end'].includes(e.type)&&e.message?.role!=='assistant'&&e.assistantMessageEvent===undefined),'Partial or completed assistant output needs separate reconciliation');
 const prompt=readFileSync(join(dir,'prompt.txt'),'utf8');assert(sha(prompt)===intent.prompt_sha256&&r.stdin_sha256===sha('专业角色：独立音乐制作听审员\n\n'+prompt),'Prompt changed');
 const req=read(join(dir,request));assert(req.session_id===intent.session_id&&req.project_id===m.project_id&&req.audio?.length===intent.items.length,'Original audio request mismatch');
 for(const i of intent.items){const t=m.tracks.find((t:any)=>t.id===i.track_id),a=map.items.find((a:any)=>a.label===i.label),w=req.audio.find((w:any)=>w.material_id===i.label);assert(t&&a&&w&&t.sha256===i.original_sha256&&sha(readFileSync(t.path))===t.sha256&&a.sha256===i.sha256&&sha(readFileSync(a.path))===i.sha256&&w.source_sha256===i.sha256,'Audio identity changed');}
 const files=['intent.json','prompt.txt','error.json',wire,request],closure=Object.fromEntries(files.map(n=>[n,sha(readFileSync(join(dir,n)))]));
 return{dir,intent,receipt:r,manifest_sha256:intent.manifest_sha256,closure,audio_sha256:intent.items.map((i:any)=>i.original_sha256)};
}
export function verifyRetiredMusicReview(root:string,id:string){
 root=resolve(root);const o=originals(root,id),c=read(join(o.dir,'retired-unobserved.json'));
 assert(c.schema==='music-retired-unobserved-review-v1'&&c.review_id===id&&c.session_id===o.intent.session_id&&c.manifest_sha256===o.manifest_sha256&&JSON.stringify(c.closure)===JSON.stringify(o.closure),'Retirement closure changed');
 assert(c.os_observation?.pid_absent===true&&/^[a-f0-9]{64}$/.test(c.os_observation.probe_sha256)&&Number.isFinite(Date.parse(c.os_observation.observed_at)),'Original PID absence proof missing');
 assert(c.local_attempt_state==='retired_without_observation'&&c.provider_outcome==='unknown'&&c.valid_review===false&&c.can_start_new_explicit_attempt===false&&c.distinct_revision_may_proceed===true&&JSON.stringify(c.audio_sha256)===JSON.stringify(o.audio_sha256),'Retirement must not become a pass or retry permit');
 return c;
}
export function retireUnobservedMusicReview(root:string,input:{review_id:string;reason:string}){
 root=resolve(root);assert(typeof input.reason==='string'&&input.reason.trim().length>=10,'Explicit reconciliation reason required');
 const o=originals(root,input.review_id),file=join(o.dir,'retired-unobserved.json');if(existsSync(file))return verifyRetiredMusicReview(root,input.review_id);
 const os=observeReviewPidAbsent(o.receipt.process_id);assert(os.pid_absent,'Original process is still present; no retirement');
 const c={schema:'music-retired-unobserved-review-v1',review_id:input.review_id,session_id:o.intent.session_id,manifest_sha256:o.manifest_sha256,closure:o.closure,audio_sha256:o.audio_sha256,local_attempt_state:'retired_without_observation',provider_outcome:'unknown',valid_review:false,can_start_new_explicit_attempt:false,distinct_revision_may_proceed:true,same_audio_review_may_proceed:false,original_version_delivery_still_requires_full_reviews:true,model_calls:0,no_execution_or_no_cost_claim:false,reason:input.reason,os_observation:os};
 writeFileSync(file,JSON.stringify(c,null,2)+'\n',{flag:'wx'});return verifyRetiredMusicReview(root,input.review_id);
}
/** Policy (2026-10-15): a retired review (local deadline exceeded, original process gone) may be
 * reopened ONCE by a new, explicitly reasoned review on the same audio after a wait. The retired
 * files are never resolved or rewritten; the provider outcome of the original stays unknown. */
export const MUSIC_REVIEW_REOPEN_AFTER_MS=30*60_000;
export function musicReviewReopenedBy(root:string,id:string){
 const dir=join(resolve(root),'reviews');return(existsSync(dir)?readdirSync(dir):[]).filter(n=>n!==id&&existsSync(join(dir,n,'intent.json'))&&read(join(dir,n,'intent.json')).reopen_of?.review_id===id);
}
export function musicReviewReopenEligibility(root:string,id:string,now=Date.now()){
 root=resolve(root);const retirement=verifyRetiredMusicReview(root,id),intent=read(join(root,'reviews',id,'intent.json')),eligibleAt=Date.parse(intent.created_at)+MUSIC_REVIEW_REOPEN_AFTER_MS,reopenedBy=musicReviewReopenedBy(root,id);
 return{retirement,intent,retirement_sha256:sha(readFileSync(join(root,'reviews',id,'retired-unobserved.json'))),reopened_by:reopenedBy,eligible_at:Number.isFinite(eligibleAt)?new Date(eligibleAt).toISOString():null,eligible:Number.isFinite(eligibleAt)&&now>=eligibleAt&&reopenedBy.length===0};
}
