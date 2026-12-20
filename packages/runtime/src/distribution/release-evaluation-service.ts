import {saveReleaseRecord,loadReleaseRecord,createReleaseHistoryReader} from './release-record.ts';
import {randomUUID,createHash} from 'node:crypto';
import {createReadStream,existsSync,readFileSync,readdirSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {R2T2TranscriptionResult,ReleaseObservation,ReleaseDelivery,ReleaseReview,RecordReleaseReview,ReleaseListQuery,ReleaseReport,PlatformError,type ReleaseAsset,type ReleaseAxisResult,ReleaseTechnical,type ReleaseReviewPacket,type ReleaseList,AttentionSnapshot,type AttentionGate} from '@acp/contract';
import type {Store} from '../db.ts';
import {parsedSnapshotHash,snapshotHash} from '../execution/json-snapshot.ts';
import {ffmpeg,ffprobe} from '../media/ff.ts';
import {RELEASE_STANDARDS} from './release-standards.ts';
import {isMusicModelReviewInFlight} from '../music/music-model-boundary.ts';
import {observeReleaseMedia,nativeObservationFindings,nativeCoverageFindings,type ReleaseModelRoute} from './release-native-observation.ts';
import {defaultTraceRoot,traceCheckpoint,verifyReleaseHostProof,createReleaseHostProofVerifier} from './release-host-proof.ts';

type Frozen=Pick<ReleaseReport,'candidate_id'|'created_at'|'candidate_sha256'|'content_sha256'|'delivery'|'assets'|'standard'|'assignments'|'reused_content_from'>&{request_sha256:string;trace_offset:number;technical_sha256:string|null};
type FrozenReads=Map<string,{row:Frozen;archived:boolean}>;
type ObservationReads={files:Map<string,string[]>;assignments:Map<string,ReleaseObservation[]>};
type Verified=ReleaseReport['reviews'][number];
type Resolve=(id:string)=>{path:string;mime:string;sha256:string};
function failure(s:string):never{throw new PlatformError('VALIDATION_FAILED',s,'使用 acp release-eval standards/start/get；只接受已交付成品、独立任务原始结论与当前素材证据。',422);}
const starts=new Map<string,{digest:string;promise:Promise<ReleaseReport>}>();
const preparing=new Map<string,Promise<ReleaseReport>>();
const verdictLabel=(result:ReleaseAxisResult)=>result.state==='failed'?'评分失败':result.passed?'已评分、达标':'已评分、未达标';
async function fileSha(path:string){const h=createHash('sha256');for await(const b of createReadStream(path))h.update(b);return h.digest('hex');}


function contentHash(delivery:ReleaseDelivery,assets:ReleaseAsset[]){return snapshotHash({work_type:delivery.work_type,brief:delivery.brief,assets:assets.filter(a=>!['cover','manifest'].includes(a.role)).map(a=>({role:a.role,sha256:a.sha256}))});}
export class ReleaseEvaluationService{
 private root:string;
 private save(path:string,value:unknown){saveReleaseRecord(this.store,path,value);}
 private readonly historyReader?:ReturnType<typeof createReleaseHistoryReader>;
 private readRecord(path:string){return this.historyReader ? this.historyReader(path) : {payload:loadReleaseRecord(this.store,path),archived:false};}
 private load(path:string){return this.readRecord(path).payload;}
 constructor(private store:Store,private resolve?:Resolve,private traceRoot=defaultTraceRoot(),private modelRoute?:()=>ReleaseModelRoute,mode?:'history'){
  const file=store.db.prepare('PRAGMA database_list').all().find(r=>r.name==='main')?.file;
  if(typeof file!=='string'||!file)failure('准出评测需要持久Runtime');this.root=join(dirname(file),'release-evaluations');
  if(mode==='history')this.historyReader=createReleaseHistoryReader(store);
 }
 history():Pick<ReleaseEvaluationService,'list'|'get'>{
  const reader=new ReleaseEvaluationService(this.store,undefined,this.traceRoot,undefined,'history');
  return {list:reader.list.bind(reader),get:reader.get.bind(reader)};
 }
 private folder(id:string){if(!/^release_[a-f0-9-]{36}$/.test(id))failure('准出评测ID不合法');return join(this.root,id);}
 private readFrozen(id:string,frozen?:FrozenReads){
  const existing=frozen?.get(id);if(existing)return existing;
  try{
   const {payload,archived}=this.readRecord(join(this.folder(id),'frozen.json')),row:Frozen=payload;
   const {candidate_sha256,...bound}=row;
   if(row.candidate_id!==id||parsedSnapshotHash(bound)!==candidate_sha256||row.content_sha256!==contentHash(row.delivery,row.assets))throw Error('integrity');
   const verified={row,archived};frozen?.set(id,verified);return verified;
  }catch{throw new PlatformError('TASK_NOT_FOUND','准出评测不存在或损坏','检查candidate_id；损坏报告不能放行。',404);}
 }
 private frozen(id:string):Frozen{return this.readFrozen(id).row;}
 private observationSource(row:Frozen,assignmentId:string,frozen?:FrozenReads){
  if(!row.delivery.observation_source_candidate_id)return {row,assignmentId};
  const source=this.readFrozen(row.delivery.observation_source_candidate_id,frozen).row,a=row.assignments.find(a=>a.assignment_id===assignmentId)!;
  if(source.delivery.observation_source_candidate_id||source.delivery.project_id!==row.delivery.project_id||source.delivery.work_id!==row.delivery.work_id||source.content_sha256!==row.content_sha256)failure('复用音画证据必须是同作品、同原件及同创作目标，且不得链式转借');
  const index=row.assignments.filter(x=>x.axis===a.axis&&x.target_index===a.target_index).findIndex(x=>x.assignment_id===assignmentId),origin=source.assignments.filter(x=>x.axis===a.axis&&x.target_index===a.target_index)[index];if(!origin)failure('缺少对应独立音画观察任务');return {row:source,assignmentId:origin!.assignment_id};
 }
 private ids(){return existsSync(this.root)?readdirSync(this.root).filter(n=>/^release_[a-f0-9-]{36}$/.test(n)):[];}
 private index(row:Frozen){
  if(!this.store.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='release_evaluation_targets'").get())throw new PlatformError('ADAPTER_UNAVAILABLE','准出版本账本尚未迁移','使用版本化Runtime完成迁移后继续同一交付。',503);
  for(const target of row.delivery.targets)this.store.db.prepare('INSERT INTO release_evaluation_targets(snapshot_sha256,candidate_id,created_at) VALUES(?,?,?) ON CONFLICT(snapshot_sha256) DO UPDATE SET candidate_id=excluded.candidate_id,created_at=excluded.created_at WHERE excluded.created_at>release_evaluation_targets.created_at').run(snapshotHash(target),row.candidate_id,row.created_at);
 }

 async start(raw:unknown):Promise<ReleaseReport>{
  const input=ReleaseDelivery.parse(raw),digest=snapshotHash(input),key=this.root+':'+input.idempotency_key,active=starts.get(key);
  if(active){if(active.digest!==digest)failure('同一幂等键对应不同交付');return active.promise;}
  const promise=this.freeze(input,digest);starts.set(key,{digest,promise});try{return await promise;}finally{starts.delete(key);}
 }
 private async freeze(input:ReleaseDelivery,digest:string):Promise<ReleaseReport>{
  for(const id of this.ids()){let row:Frozen;try{row=this.frozen(id);}catch{continue;}if(row.delivery.idempotency_key===input.idempotency_key){if(row.request_sha256!==digest)failure('同一幂等键对应不同交付');this.index(row);return this.prepare(id);}}
  if(!this.resolve)failure('成品冻结需要Runtime素材读取器');
  if(!this.store.getProject(input.project_id))failure('作品项目不存在');
  const now=new Date().toISOString();if(Date.parse(input.completion.completed_at)>Date.parse(now))failure('交付完成时间不能在未来');
  if(input.assets.filter(a=>a.role==='primary').length!==1)failure('必须指定且仅指定一个主成品');
  if(new Set(input.assets.map(a=>a.material_id)).size!==input.assets.length)failure('成品素材不能重复');
  const assets:ReleaseAsset[]=[];
  for(const a of input.assets){const row=this.store.getMaterialV2(a.material_id);if(!row||row.project_id!==input.project_id||!this.store.getMaterialV2BySha(row.sha256))failure('素材不属于当前项目或已不可用');const file=this.resolve!(a.material_id);if(await fileSha(file.path)!==row.sha256)failure('素材实际字节与登记SHA不符');assets.push({...a,sha256:row.sha256,mime_type:row.mime_type,size_bytes:row.size_bytes});}
  const primary=assets.find(a=>a.role==='primary')!;
  if(input.work_type==='music'?!primary.mime_type.startsWith('audio/'):!primary.mime_type.startsWith('video/'))failure('作品类型与主成品媒体类型不符');
  for(const t of input.targets){if(t.work_title!==input.work_title||!assets.some(a=>['primary','episode'].includes(a.role)&&a.sha256===t.media_sha256)||!assets.some(a=>a.role==='cover'&&a.sha256===t.cover_sha256)||t.package_sha256&&!assets.some(a=>a.role==='manifest'&&a.sha256===t.package_sha256))failure('发布标题、主成品、封面或发行清单未绑定冻结交付');}
  if(new Set(input.targets.map(snapshotHash)).size!==input.targets.length)failure('目标入口不能重复');
  const content_sha256=contentHash(input,assets);
  if(input.observation_source_candidate_id){const source=this.get(input.observation_source_candidate_id);if(source.delivery.observation_source_candidate_id||source.delivery.work_id!==input.work_id||source.delivery.project_id!==input.project_id||source.content_sha256!==content_sha256||source.assignments.length!==2+input.targets.length*2||source.assignments.some(a=>source.technical.assets.filter(m=>m.has_audio||m.has_video).some(m=>!source.observations.some(o=>o.assignment_id===a.assignment_id&&o.source_sha256===m.sha256&&o.state==='succeeded'&&nativeCoverageFindings(o,m).length===0))))failure('源音画事实必须完整、同原件、同目标且各独立任务齐备；不复用评分');}
  let reused_content_from:string|null=null;
  if(input.supersedes_id){const previous=this.get(input.supersedes_id);if(previous.delivery.work_id!==input.work_id||previous.delivery.project_id!==input.project_id)failure('返工来源不是同一作品');if(previous.content_sha256===content_sha256&&previous.content.passed&&snapshotHash(previous.standard)===snapshotHash(RELEASE_STANDARDS))reused_content_from=previous.candidate_id;}
  const candidate_id='release_'+randomUUID(),producer_refs=[...new Set([...input.producer_refs,input.host_session_id+':/root'])];
  const assignments:ReleaseReport['assignments']=[];
  const assign=(axis:'content'|'entry',target_index:number|null)=>{for(const n of ['a','b']){const assignment_id=randomUUID();assignments.push({assignment_id,axis,target_index,issued_at:now,task_name:'rq_'+assignment_id.replaceAll('-','')+'_'+n});}};
  if(!reused_content_from)assign('content',null);input.targets.forEach((_,i)=>assign('entry',i));
  const checkpoint=await traceCheckpoint(this.traceRoot,input.host_session_id);
  const frozenAt=new Date(Math.max(Date.now(),...this.ids().map(id=>{try{return Date.parse(this.frozen(id).created_at)+1;}catch{return 0;}}))).toISOString();
  const row:Frozen={candidate_id,created_at:frozenAt,request_sha256:digest,content_sha256,delivery:{...input,producer_refs},assets,standard:RELEASE_STANDARDS,assignments:assignments.map(a=>({...a,issued_at:frozenAt})),reused_content_from,
   candidate_sha256:'',trace_offset:checkpoint,technical_sha256:null};
  const {candidate_sha256,...bound}=row;row.candidate_sha256=snapshotHash(bound);
  this.save(join(this.folder(candidate_id),'frozen.json'),row);this.index(row);return this.prepare(candidate_id);
 }
 async prepare(id:string):Promise<ReleaseReport>{const key=this.root+':'+id,active=preparing.get(key);if(active)return active;const promise=this.probe(id);preparing.set(key,promise);try{return await promise;}finally{preparing.delete(key);}}
 private async probe(id:string):Promise<ReleaseReport>{
  const row=this.frozen(id),path=join(this.folder(id),'technical.json');if(existsSync(path))return this.get(id);if(!this.resolve)failure('技术检查需要Runtime素材读取器');
  const result:ReleaseTechnical={state:'passed',findings:[],assets:[]};
  for(const a of row.assets.filter(a=>['primary','episode','cover'].includes(a.role))){
   try{const file=this.resolve!(a.material_id);if(await fileSha(file.path)!==a.sha256)failure('冻结成品字节发生变化');const p=await ffprobe(file.path);const has_video=row.delivery.work_type!=='music'&&!!p.width&&!!p.height,has_audio=!!p.channels;
    if(a.role==='cover'? !p.width||!p.height : !p.duration_sec||p.duration_sec<=0||row.delivery.work_type==='music'&&!has_audio||row.delivery.work_type!=='music'&&!has_video)failure('缺少该类型必需的有效媒体流或封面图像');
    await ffmpeg(['-v','error','-xerror','-i',file.path,'-map','0:v?','-map','0:a?','-f','null','-'],{timeoutMs:120000});
    result.assets.push({sha256:a.sha256,duration_seconds:p.duration_sec,has_audio:a.role==='cover'?false:has_audio,has_video:a.role==='cover'?false:has_video,decoded:true});
   }catch(e){result.state='failed';result.findings.push(a.label+'：完整解码/媒体检查失败：'+String(e).slice(0,1000));result.assets.push({sha256:a.sha256,duration_seconds:null,has_audio:false,has_video:false,decoded:false});}
  }
  this.save(path,result);row.technical_sha256=snapshotHash(result);const {candidate_sha256,...bound}=row;row.candidate_sha256=snapshotHash(bound);this.save(join(this.folder(id),'frozen.json'),row);return this.get(id);
 }
 packet(id:string,assignmentId:string):ReleaseReviewPacket{
  const r=this.get(id),a=r.assignments.find(a=>a.assignment_id===assignmentId);if(!a)failure('独立评测任务不存在');if(r.technical.state!=='passed')failure('技术检查未通过，不分派审美评测');
  return {candidate_id:id,assignment:a!,candidate_sha256:r.candidate_sha256,work_type:r.delivery.work_type,work_title:a!.axis==='content'?'匿名交付成品':r.delivery.work_title,brief:r.delivery.brief,target:a!.target_index===null?null:r.delivery.targets[a!.target_index]!,
   assets:r.assets.filter(x=>x.role!=='manifest'&&(a!.axis!=='content'||x.role!=='cover')).map((x,i)=>({...x,label:'素材 '+(i+1)+' · '+x.role})),technical:r.technical,dimensions:a!.axis==='content'?r.standard.content[r.delivery.work_type]:r.standard.entry[r.delivery.targets[a!.target_index!]!.entry],
   instructions:'你是全新独立准出Agent，不参与生产，不读生产提示词/旧评审/用户偏好。仅依据本冻结任务包真实听看完整成品，不能把歌词、抽帧或技术指标当作完整听审/观看。入口先只看实际包装/首屏，再核对承诺。按各维度levels的五档锚点逐维给1—5分，第4档合格；三个a/b/c是观察要点，不是机械扣分计数。1—3档必须有已证实、影响核心体验的问题，填写confirmed_issue的description、impact及至少两条佐证evidence_ids。模型误听、ASR近音和审美分歧仅作非阻断不确定性，不作大问题。缺观察省略该维度。若存在observation_source_candidate_id，仅复用对应任务的已验证音画事实，不读源报告、旧评分或他人结论；本轮仍全新独立评分。按ReleaseReview写UTF8 JSON原始文件，记录证据SHA、具体定位、模态和完整覆盖声明；observation_refs必须引用本任务observe返回的source_sha256与receipt_sha256，不能只自声明已听看；不得修改作品或签发发行。最终回复必须包含 ACP_RELEASE_REVIEW '+id+' '+a!.assignment_id+' <原始JSON文件字节SHA256>，将被宿主日志验证。'};
 }
 observations(id:string,assignmentId:string){
  const row=this.frozen(id);if(!row.assignments.some(a=>a.assignment_id===assignmentId))failure('独立评测任务不存在');
  const binding=this.observationSource(row,assignmentId),observations=this.readObservations(binding);
  return {candidate_id:id,assignment_id:assignmentId,in_flight:observations.some(o=>isMusicModelReviewInFlight(this.store,'release-observe:'+binding.assignmentId+':'+o.source_sha256)),observations};
 }
 private readObservations({row,assignmentId}:{row:Frozen;assignmentId:string},read?:ObservationReads){
  const key=row.candidate_id+':'+assignmentId,known=read?.assignments.get(key);if(known)return known;
  const dir=join(this.folder(row.candidate_id),'observations');
  const files=read?.files.get(dir)??(existsSync(dir)?readdirSync(dir):[]);
  read?.files.set(dir,files);
  const observations=files.filter(n=>n.startsWith(assignmentId+'-')&&n.endsWith('.json')).map(n=>{const value=ReleaseObservation.parse(this.load(join(dir,n)));if(value.candidate_id!==row.candidate_id||value.assignment_id!==assignmentId)failure('观察回执与任务不符');return value;});
  read?.assignments.set(key,observations);return observations;
 }
 async observe(id:string,assignmentId:string,materialId:string,transcriptMaterialId?:string,retryUnknownReceiptSha256?:string){
  const row=this.frozen(id),packet=this.packet(id,assignmentId);
  if(row.delivery.observation_source_candidate_id){if(retryUnknownReceiptSha256)failure('复用的音画证据不可在新评分任务补测');const old=this.observations(id,assignmentId).observations.find(o=>o.material_id===materialId);if(!old||old.state!=='succeeded')failure('复用观察未完成');return old;}

  if(retryUnknownReceiptSha256&&existsSync(join(this.folder(id),'reviews',assignmentId+'.json')))failure('已有评分的观察不能补测；保留原评审并新建评测');
  if(!this.resolve||!this.modelRoute)throw new PlatformError('ADAPTER_UNAVAILABLE','未接通独立原生音画观察','配置已登记的原生媒体Provider，不使用OMP替代。',503);
  let independent_transcript:ReleaseObservation['independent_transcript'];
  if(transcriptMaterialId){
   const material=this.store.getMaterialV2(transcriptMaterialId),source=this.resolve(transcriptMaterialId),bytes=readFileSync(source.path),sha256=createHash('sha256').update(bytes).digest('hex');
   if(!material||material.project_id!==row.delivery.project_id||material.sha256!==sha256)failure('独立转写素材项目或SHA不符');
   const receipt=this.store.db.prepare("SELECT response_json,options_json FROM asr_transcriptions WHERE project_id=? AND status='succeeded' AND json_extract(response_json,'$.outputs.transcript_material_id')=?").get(row.delivery.project_id,transcriptMaterialId) as {response_json:string;options_json:string}|undefined;
   if(!receipt)failure('独立转写没有Runtime真实成功回执');const saved=JSON.parse(receipt.response_json),options=JSON.parse(receipt.options_json),result=R2T2TranscriptionResult.parse(JSON.parse(bytes.toString('utf8')));
   if(saved.source_material_id!==materialId||result.source_sha256!==packet.assets.find(a=>a.material_id===materialId)?.sha256||snapshotHash(saved.result)!==snapshotHash(result)||options.context||options.hotwords)failure('转写不属于当前原片或使用了歌词/上下文提示');
   independent_transcript={material_id:transcriptMaterialId,sha256,result};
  }
  const file=this.resolve(materialId),route=this.modelRoute();return new Promise<ReleaseObservation>((resolve,reject)=>{void observeReleaseMedia({folder:this.folder(id),packet,project_id:row.delivery.project_id,material_id:materialId,path:file.path,mime:file.mime,route,store:this.store,onReserved:resolve,independent_transcript,retry_unknown_receipt_sha256:retryUnknownReceiptSha256}).then(resolve,reject);});
 }
 private judgment(review:ReleaseReview){return snapshotHash({...review,raw_response:undefined,evidence:review.evidence.map(({id,kind,observation})=>({id,kind,observation})),observation_refs:undefined,coverage:review.coverage.map(({modality,complete})=>({modality,complete})),scores:review.scores.map(({evidence_ids,checks,confirmed_issue,...score})=>({...score,confirmed_issue:confirmed_issue?{description:confirmed_issue.description,impact:confirmed_issue.impact}:undefined,checks:checks?.map(({evidence_ids,...check})=>check)}))});}
 async record(id:string,raw:unknown):Promise<ReleaseReport>{
  const input=RecordReleaseReview.parse(raw),row=this.frozen(id),a=row.assignments.find(a=>a.assignment_id===input.assignment_id);if(!a)failure('不属于本评测的任务');
  const file=join(this.folder(id),'reviews',a!.assignment_id+'.json'),prior=existsSync(file)?this.load(file):null;if(prior){if(prior.review_material_id===input.review_material_id){if(input.spawn_call_id&&prior.spawn_call_id!==input.spawn_call_id)failure('原始评审回执不符');return this.get(id);}if(input.corrects_raw_sha256!==prior.raw_sha256)failure('原始评审不可覆盖，证据勘误须明确原SHA；改分或返工须新建评测');}else if(input.corrects_raw_sha256)failure('不存在待勘误的原始评审');
  if(this.get(id).technical.state!=='passed'||!this.resolve)failure('技术检查未完成或素材读取器不可用');
  const material=this.store.getMaterialV2(input.review_material_id);if(!material||material.project_id!==row.delivery.project_id||material.size_bytes>2_000_000)failure('原始评审必须是当前项目登记的JSON素材，最大2MB');
  const source=this.resolve!(input.review_material_id),bytes=readFileSync(source.path),raw_sha256=createHash('sha256').update(bytes).digest('hex');if(raw_sha256!==material.sha256)failure('原始评审字节已改变');
  const review=ReleaseReview.parse(JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/,'')));
  if(review.candidate_id!==id||review.assignment_id!==a!.assignment_id||review.candidate_sha256!==row.candidate_sha256||review.axis!==a!.axis)failure('原始评审不属于当前冻结版本/任务/轴');
  const dimensions=a!.axis==='content'?row.standard.content[row.delivery.work_type]:row.standard.entry[row.delivery.targets[a!.target_index!]!.entry];
  if(new Set(review.scores.map(s=>s.dimension)).size!==review.scores.length||review.scores.some(s=>!dimensions.some(d=>d.id===s.dimension))||new Set(review.evidence.map(e=>e.id)).size!==review.evidence.length)failure('重复或不适用的评分维度/证据ID');
  const refs=new Set(review.evidence.map(e=>e.id));if(review.scores.some(s=>[...s.evidence_ids,...(s.checks??[]).flatMap(c=>c.evidence_ids),...(s.confirmed_issue?.evidence_ids??[])].some(id=>!refs.has(id)))||review.coverage.some(c=>c.evidence_ids.some(id=>!refs.has(id))))failure('引用不存在的证据ID');
  const proof=await verifyReleaseHostProof({root:this.traceRoot,host_session_id:row.delivery.host_session_id,offset:row.trace_offset,issued_at:a!.issued_at,task_name:a!.task_name,spawn_call_id:input.spawn_call_id,marker:'ACP_RELEASE_REVIEW '+id+' '+a!.assignment_id+' '+raw_sha256,producer_refs:row.delivery.producer_refs});
  if(prior&&(prior.actor!==proof.actor||this.judgment(prior.review)!==this.judgment(review)))failure('证据勘误仅允许原独立评审修正引用，分数、条件判断、观察和结论必须不变');
  const verified:Verified={assignment_id:a!.assignment_id,actor:proof.actor,spawn_call_id:proof.spawn_call_id,host_session_id:row.delivery.host_session_id,raw_sha256,receipt_sha256:proof.receipt_sha256,review_material_id:input.review_material_id,verified_at:new Date().toISOString(),review};
  if(existsSync(file)){const old=this.load(file);if(old.raw_sha256===raw_sha256)return this.get(id);if(!prior||old.raw_sha256!==prior.raw_sha256)failure('并发提交不能覆盖原始评审');this.save(join(this.folder(id),'reviews','evidence-corrections',prior.raw_sha256+'.json'),prior);verified.evidence_corrections=[...(prior.evidence_corrections??[]),{raw_sha256:prior.raw_sha256,review_material_id:prior.review_material_id}];}
  this.save(file,{...verified,source_json:bytes.toString('utf8')});return this.get(id);
 }
 private observed(row:Frozen,review:Verified,measured:ReleaseTechnical['assets'][number],dimensions:string[],frozen:FrozenReads){const sourceSha=measured.sha256;
  try{const binding=this.observationSource(row,review.assignment_id,frozen),value=ReleaseObservation.parse(loadReleaseRecord(this.store,join(this.folder(binding.row.candidate_id),'observations',binding.assignmentId+'-'+sourceSha+'.json')));return value.candidate_id===binding.row.candidate_id&&value.assignment_id===binding.assignmentId&&review.review.observation_refs.some(ref=>ref.source_sha256===sourceSha&&ref.receipt_sha256===value.receipt_sha256)&&snapshotHash(Object.fromEntries(Object.entries(value).filter(([key])=>key!=='receipt_sha256')))===value.receipt_sha256&&value.source_sha256===sourceSha&&value.state==='succeeded'&&value.response_sha256!==null&&(!row.assets.some(a=>a.role==='lyrics')||!!value.independent_transcript&&(value.observation as any)?.audio_corroboration?.audio_control_passed===true)&&nativeCoverageFindings(value,measured).length===0&&nativeObservationFindings(value.observation,measured,dimensions,value.time_anchors??[]).length===0;}catch{return false;}
 }
 private axis(row:Frozen,technical:ReleaseTechnical,reviews:Verified[],axis:'content'|'entry',targetIndex:number|null,frozen:FrozenReads):ReleaseAxisResult{
  const assignments=row.assignments.filter(a=>a.axis===axis&&a.target_index===targetIndex),selected=reviews.filter(r=>assignments.some(a=>a.assignment_id===r.assignment_id));
  const dimensions=axis==='content'?row.standard.content[row.delivery.work_type]:row.standard.entry[row.delivery.targets[targetIndex!]!.entry];
  const observations=new Map<string,boolean>();
  const observed=(review:Verified,measured:ReleaseTechnical['assets'][number])=>{
   const key=review.assignment_id+':'+JSON.stringify(measured);
   if(!observations.has(key))observations.set(key,this.observed(row,review,measured,dimensions.map(d=>d.id),frozen));
   return observations.get(key)!;
  };
  const max=row.standard.scale_max_score??3,minimum=row.standard.pass_score??3;const findings:string[]=[];let insufficient=assignments.length!==2||selected.length!==2||new Set(selected.map(r=>r.assignment_id)).size!==2||new Set(selected.map(r=>r.actor)).size!==2||new Set(selected.map(r=>r.spawn_call_id)).size!==2;
  if(insufficient)findings.push('需两位冻结后独立Agent提交真实原始评审，目前'+selected.length+'/2');
  if(axis==='content'&&technical.state!=='passed'){findings.push(...(technical.findings.length?technical.findings:['技术检查未完成']));insufficient=true;}
  const scores=dimensions.map(d=>{let valid=true;const values=selected.map(r=>{
   const s=r.review.scores.find(s=>s.dimension===d.id);if(!s){findings.push(r.actor+'/'+d.label+'未评');valid=false;return null;}
   const map=new Map(r.review.evidence.map(e=>[e.id,e]));if(map.size!==r.review.evidence.length||new Set(r.review.scores.map(s=>s.dimension)).size!==r.review.scores.length||r.review.scores.some(s=>!dimensions.some(d=>d.id===s.dimension)))failure('评审包含重复证据、重复维度或不适用维度');
   const checkEvidence=(ids:string[],checkId?:string)=>{const refs=ids.map(id=>map.get(id));if(refs.some(e=>!e))failure('引用不存在的证据ID');return refs.some(e=>{
    if(axis==='entry'&&(['recognition','relevance','motivation','title_craft'].includes(d.id)||d.id==='promise_match'&&checkId==='a')&&e!.sha256===row.candidate_sha256&&e!.modality==='text')return true;
    const asset=row.assets.find(a=>a.sha256===e!.sha256);if(!asset)return false;
    if(axis==='entry'){const target=row.delivery.targets[targetIndex!]!;
     if(['readability','complementarity'].includes(d.id))return asset.sha256===target.cover_sha256&&e!.modality==='image';
     if(['promise_match','opening'].includes(d.id)){if(d.id==='promise_match'&&checkId==='a'&&asset.sha256===target.cover_sha256&&e!.modality==='image')return true;const stream=technical.assets.find(a=>a.sha256===target.media_sha256);return asset.sha256===target.media_sha256&&(stream?.has_video?e!.modality==='video':e!.modality==='audio')&&!!stream&&observed(r,stream);}
     return ['cover','primary','episode','lyrics','subtitles'].includes(asset.role);
    }
    if(['cover','manifest'].includes(asset.role))return false;
    if(row.delivery.work_type==='music'&&d.id!=='lyrics')return e!.modality==='audio'&&['primary','episode'].includes(asset.role);
    return e!.modality!=='image';
   });};
   if(!s.checks||new Set(s.checks.map(c=>c.id)).size!==3||(max===3?s.checks.filter(c=>c.passed).length!==s.score:s.score<1||s.score>5||s.score===5&&s.checks.some(c=>!c.passed)||s.score<4&&(!s.confirmed_issue||new Set(s.confirmed_issue.evidence_ids).size<2||!checkEvidence(s.confirmed_issue.evidence_ids)))||!checkEvidence(s.evidence_ids)||s.checks.some(c=>!checkEvidence(c.evidence_ids,c.id))){findings.push(r.actor+'/'+d.label+'缺当前素材佐证、档位依据或观察条件不一致');valid=false;}
   if(s.score<minimum)findings.push(r.actor+'/'+d.label+'低于合格档'+minimum+'：'+s.reason);return s.score;
  });if(!valid||values.length!==2){insufficient=true;return {dimension:d.id,label:d.label,score:null};}return {dimension:d.id,label:d.label,score:(values[0]!+values[1]!)/2};});
  if(axis==='content')for(const review of selected)for(const measured of technical.assets)for(const modality of [...(measured.has_audio?['audio' as const]:[]),...(measured.has_video?['video' as const]:[])]){
   const coverage=review.review.coverage.find(c=>c.sha256===measured.sha256&&c.modality===modality),evidence=review.review.evidence;
   if(!observed(review,measured)||!coverage?.complete||!coverage.evidence_ids.some(id=>evidence.some(e=>e.id===id&&e.sha256===measured.sha256&&e.modality===modality))){insufficient=true;findings.push(review.actor+'未证明完整'+(modality==='audio'?'听审':'观看')+'，不以抽帧/歌词替代：'+measured.sha256.slice(0,12));}
  }
  return {state:insufficient?'failed':'scored',passed:!insufficient&&findings.length===0,...(max===5?{max_score:5 as const,pass_score:4 as const}:{}),total:insufficient?null:Math.round(scores.reduce((s,d)=>s+(d.score??0),0)/(dimensions.length*max)*10000)/100,scores,findings,conclusions:selected.map(r=>({reviewer:r.actor,text:r.review.conclusion}))};
 }
 get(id:string):ReleaseReport{
  return this.report(id,new Map(),createReleaseHostProofVerifier());
 }
 private report(id:string,read:Map<string,ReleaseReport>,verifyProof:ReturnType<typeof createReleaseHostProofVerifier>,frozen:FrozenReads=new Map(),observations:ObservationReads={files:new Map(),assignments:new Map()}):ReleaseReport{
  const known=read.get(id);if(known)return known;
  const {row,archived}=this.readFrozen(id,frozen),dir=this.folder(id),rawTechnical=existsSync(join(dir,'technical.json'))?this.load(join(dir,'technical.json')):{state:'failed',findings:['技术检查未完成，评分失败'],assets:[]};
  if(row.technical_sha256!==null&&snapshotHash(rawTechnical)!==row.technical_sha256)failure('技术检查与冻结版本不符');
  // 历史技术回执先验原始摘要，再归一结果，不改签名原件。
  const technical=ReleaseTechnical.parse({...rawTechnical,state:rawTechnical.state==='passed'?'passed':'failed'});
  const reviews:Verified[]=existsSync(join(dir,'reviews'))?readdirSync(join(dir,'reviews')).filter(n=>n.endsWith('.json')).map(n=>{const signed=this.readRecord(join(dir,'reviews',n)),{source_json,...record}=signed.payload;if(typeof source_json!=='string'||createHash('sha256').update(source_json).digest('hex')!==record.raw_sha256||snapshotHash(ReleaseReview.parse(JSON.parse(source_json.replace(/^\uFEFF/,''))))!==parsedSnapshotHash(record.review))failure('原始评审记录损坏，不可准出');const parsed=ReleaseReport.shape.reviews.element.parse(record),assignment=row.assignments.find(a=>a.assignment_id===parsed.assignment_id);
   for(const ref of parsed.evidence_corrections??[]){const previous=this.load(join(dir,'reviews','evidence-corrections',ref.raw_sha256+'.json'));if(previous.raw_sha256!==ref.raw_sha256||previous.review_material_id!==ref.review_material_id||createHash('sha256').update(previous.source_json).digest('hex')!==ref.raw_sha256||this.judgment(previous.review)!==this.judgment(parsed.review))failure('原始证据勘误链损坏，不可准出');}
   if(n!==parsed.assignment_id+'.json'||!assignment||parsed.review.candidate_sha256!==row.candidate_sha256||parsed.review.candidate_id!==id||parsed.review.assignment_id!==assignment.assignment_id||parsed.review.axis!==assignment.axis)failure('原始评审与冻结任务不符');
   if(archived&&signed.archived)return parsed;
   const proof=verifyProof({root:this.traceRoot,host_session_id:row.delivery.host_session_id,offset:row.trace_offset,issued_at:assignment.issued_at,task_name:assignment.task_name,spawn_call_id:parsed.spawn_call_id,marker:'ACP_RELEASE_REVIEW '+id+' '+assignment.assignment_id+' '+parsed.raw_sha256,producer_refs:row.delivery.producer_refs});
   if(parsed.actor!==proof.actor||parsed.receipt_sha256!==proof.receipt_sha256||parsed.host_session_id!==row.delivery.host_session_id)failure('真实独立回执已失效');return parsed;}):[];
  let content=this.axis(row,technical,reviews,'content',null,frozen);
  if(row.reused_content_from){const parent=this.report(row.reused_content_from,read,verifyProof,frozen,observations);if(row.delivery.supersedes_id===parent.candidate_id&&row.delivery.project_id===parent.delivery.project_id&&row.delivery.work_id===parent.delivery.work_id&&!row.assignments.some(a=>a.axis==='content')&&parent.content_sha256===row.content_sha256&&parent.content.passed&&snapshotHash(parent.standard)===snapshotHash(row.standard))content=parent.content;else content={...content,passed:false,state:'failed',total:null,findings:['复用的内容质量结论已失效，评分失败']};}
  const entry=row.delivery.targets.map((target,i)=>({target,result:this.axis(row,technical,reviews,'entry',i,frozen)}));
  const current=!archived&&snapshotHash(row.standard)===snapshotHash(RELEASE_STANDARDS),passed=current&&technical.state==='passed'&&content.passed&&entry.every(e=>e.result.passed);
  const verdict=current&&technical.state==='passed'&&content.state==='scored'&&entry.every(e=>e.result.state==='scored')?'scored':'failed';
  const report=ReleaseReport.parse({candidate_id:id,created_at:row.created_at,candidate_sha256:row.candidate_sha256,content_sha256:row.content_sha256,delivery:row.delivery,assets:row.assets,standard:row.standard,technical,observations:row.assignments.flatMap(a=>this.readObservations(this.observationSource(row,a.assignment_id,frozen),observations)),assignments:row.assignments,reviews,content,entry,passed,state:verdict,reused_content_from:row.reused_content_from,
   conclusion:archived?'历史报告仅供回看。原始记录签名已核验，旧宿主轨迹未按当前规则复验，此报告不可用于当前准出。':!current?'评分失败：历史标准已失效，原始评分保留供回看，当前准出需重新评测。':passed?'内容质量与全部目标发行入口均达标，可以进入既有授权发行流程。':'尚不具备准出条件：内容质量'+verdictLabel(content)+'；入口'+entry.map(e=>e.target.platform+' '+verdictLabel(e.result)).join('、')+'。完整独立结论及失败原因见两组报告。'});
  read.set(id,report);return report;
 }
 list(raw:unknown={}):ReleaseList{
  const q=ReleaseListQuery.parse(raw);let unreadable_count=0;const rows:ReleaseReport[]=[],read=new Map<string,ReleaseReport>(),verifyProof=createReleaseHostProofVerifier();
  const frozen:FrozenReads=new Map(),observations:ObservationReads={files:new Map(),assignments:new Map()};
  for(const id of this.ids())try{this.readFrozen(id,frozen);}catch{unreadable_count++;}
  for(const {row} of [...frozen.values()].sort((a,b)=>a.row.trace_offset-b.row.trace_offset))try{const r=this.report(row.candidate_id,read,verifyProof,frozen,observations);if(!q.work_title||r.delivery.work_title===q.work_title)rows.push(r);}catch{unreadable_count++;}
  rows.sort((a,b)=>b.created_at.localeCompare(a.created_at));return {total:rows.length,unreadable_count,items:rows.slice(q.offset,q.offset+q.limit).map(r=>({candidate_id:r.candidate_id,created_at:r.created_at,work_id:r.delivery.work_id,work_title:r.delivery.work_title,work_type:r.delivery.work_type,platforms:r.delivery.targets.map(t=>t.platform),cover_material_id:r.assets.find(a=>a.role==='cover')?.material_id??null,passed:r.passed,state:r.state,content_state:r.content.state,content_passed:r.content.passed,entry_states:r.entry.map(e=>e.result.state),entry_passed:r.entry.map(e=>e.result.passed),reused_content_from:r.reused_content_from}))};
 }
 require(target: AttentionSnapshot): void {
  const snapshot = AttentionSnapshot.parse(target), gate = this.check(snapshot);
  if (!gate.passed) throw new PlatformError('VALIDATION_FAILED','发布前吸引力评测未通过，未上传或发布',gate.findings.join('；')+'。按 distribution-attention 完成双轴准出后复核；报告：/evaluations?'+(gate.evaluation_id?'report='+encodeURIComponent(gate.evaluation_id):'work='+encodeURIComponent(snapshot.work_title)),422);
 }
 check(target:AttentionSnapshot):AttentionGate{
  const digest=snapshotHash(target);let report:ReleaseReport|undefined;
  try{const latest=this.store.db.prepare('SELECT candidate_id FROM release_evaluation_targets WHERE snapshot_sha256=?').get(digest) as {candidate_id:string}|undefined;if(latest)report=this.get(latest.candidate_id);}catch{}

  const selected=report?.entry.find(e=>snapshotHash(e.target)===digest),available=report?.assets.every(a=>this.store.getMaterialV2BySha(a.sha256));
  const passed=!!report&&!!selected&&report.technical.state==='passed'&&report.content.passed&&selected.result.passed&&available===true&&snapshotHash(report.standard)===snapshotHash(RELEASE_STANDARDS);
  return {state:report&&selected&&report.technical.state==='passed'&&report.content.state==='scored'&&selected.result.state==='scored'&&available&&snapshotHash(report.standard)===snapshotHash(RELEASE_STANDARDS)?'scored':'failed',passed,evaluation_id:report?.candidate_id??null,snapshot_sha256:digest,rubric_version:RELEASE_STANDARDS.version,scores:[],total:selected?.result.total??null,
   findings:passed?[]:!report?['缺少生产完成后的独立内容质量及发行入口准出报告']:['内容质量：'+report.content.state,'当前入口：'+(selected?.result.state??'缺失'),...report.technical.findings,...report.content.findings,...(selected?.result.findings??[]),...(available?[]:['冻结素材已不可用'])],evidence_level:'agent_review',calibrated_ctr:null,
   ...(report?{release_axes:{candidate_id:report.candidate_id,content:report.content.state,entry:selected?.result.state??'failed',technical:report.technical.state,report_url:'/evaluations?report='+report.candidate_id}}:{})};
 }
}
