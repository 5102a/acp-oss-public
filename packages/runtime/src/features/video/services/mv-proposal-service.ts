import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve, sep } from 'node:path';
import { MusicMvCandidateSummary, MusicPipelineRun, MVQCReport, NATIVE_AV_CHECKS, PlatformError, SongMVProposalInput, SongMVProposalResponse, UpsertMusicPipelineRunInput, type GraphNode, type SongMaterialIdentity } from '@acp/contract';
import { normalizeCanonicalGraphNode } from '@acp/sdk';
import type { RuntimeService } from '../../../store.ts';
import { snapshotHash } from '../../../execution/json-snapshot.ts';
import { renderMVAssembly } from '../media/mv-assembly.ts';
import { parseSrt, shiftSubtitles, validateSubtitleRetiming, type SubtitleStyle } from '../media/mv-subtitles.ts';
import { probeMedia, runTool, verifyCuts } from '../media/mv-verify.ts';
import { SongService } from '../../../music/song-service.ts';
import { SongMVConfirmationService } from './song-mv-confirmation-service.ts';
import { MvPipelineService } from './mv-pipeline-service.ts';
import { MusicPipelineService } from '../../../music/music-pipeline-service.ts';
import { assertMusicModelHost, beginMusicModelReview } from '../../../music/music-model-boundary.ts';
import { assertRuntimeAcceptingNewWork } from '../../../runtime-maintenance.ts';

const hash=(value:Buffer|string)=>createHash('sha256').update(value).digest('hex');
const canonical=(value:unknown):string=>JSON.stringify(value,(_key,item)=>item&&typeof item==='object'&&!Array.isArray(item)?Object.fromEntries(Object.entries(item).filter(([,v])=>v!==undefined).sort(([a],[b])=>a<b?-1:a>b?1:0)):item);
const digest=(value:unknown)=>hash(canonical(value));
const fail=(message:string):never=>{throw new PlatformError('GRAPH_INVALID',message,'保留原运行和素材，核对实际来源与审核证据；不要自签QC或重跑未知任务。',422);};
function json(text:unknown):any {try{return JSON.parse(String(text));}catch{return fail('原运行或证据JSON损坏');}}
const handle=(songId:string)=>`mv-proposal:${songId}`;
export const MV_PROPOSAL_EVENT='mv.proposal.verified';

function toolsFingerprint(){
  return ['ffmpeg','ffprobe'].map(name=>{
    const file=(process.env.PATH??'').split(delimiter).map(path=>join(path.replace(/^"|"$/g,''),name+(process.platform==='win32'?'.exe':''))).find(path=>existsSync(path)&&statSync(path).isFile());
    if(!file)fail(`缺少本地${name}`);const path=realpathSync(file!);return{tool:name,path,sha256:hash(readFileSync(path))};
  });
}

/** Proposals are measured from CAS; optional judge references must prove their original runs, never an old summary. */
export class SongMVProposalService {
  private pending:{key:string;promise:Promise<SongMVProposalResponse>}|null=null;
  constructor(private readonly runtime:RuntimeService){}
  private get store(){return this.runtime.getStore();}
  private assertOwned(){
    const file=this.store.db.prepare('PRAGMA database_list').all().find(row=>row.name==='main')?.file;
    if(this.store.schemaMode!=='versioned'||typeof file!=='string'||!file)return fail('MV核验需要持久版本化数据库');
    assertMusicModelHost(file);
  }
  private read(projects:string[],ref:SongMaterialIdentity,type?:string){
    const item=this.runtime.getMaterialV2(ref.material_id),data=this.runtime.readMaterialV2Bytes(ref.material_id);
    if(!projects.includes(item.project_id??'')||item.sha256!==ref.sha256||hash(data.bytes)!==ref.sha256||item.size_bytes!==data.bytes.length||item.mime_type!==data.mime||type&&item.type_id!==type)fail('CAS素材项目、类型或实际SHA不匹配');
    return{item,bytes:data.bytes};
  }
  private review(input:SongMVProposalInput){
    if(!input.review_node_run_ids.length)return{proofs:[],report:null,ref:null,verdict:'not_reviewed'};
    const nodeId=`rv_asm_a${input.assembly}_judge`,rows=this.store.db.prepare('SELECT * FROM graph_node_runs WHERE project_id=? AND node_id=? ORDER BY rowid').all(input.mv_project_id,nodeId);
    if(!rows.length||rows.length>3||rows.length!==input.review_node_run_ids.length||rows.some(row=>!input.review_node_run_ids.includes(String(row.node_run_id))))fail('须提供该整片原judge节点全部实际运行，最多三次，不可跳过未知或较新运行');
    const proofs=rows.map(row=>{
      if(!['succeeded','failed'].includes(String(row.status))||!row.finished_at)throw new PlatformError('TASK_NOT_RUNNABLE','原整片审核运行仍未知或未结束','只观察原NodeRun；本入口不发起审查。',409);
      const frozen=this.store.getGraphRevision(input.mv_project_id,Number(row.graph_revision)),node=frozen?json(frozen.graph_json).nodes.find((item:GraphNode)=>item.id===nodeId):null;
      if(!node)fail('原审查图修订缺失');const normalized=normalizeCanonicalGraphNode(node),params={...normalized.params};delete params.selected_result_material_id;
      if((normalized.type_id??params.type_id)!=='agent.judge'||(normalized.config?.review_mode??params.review_mode)!=='native_av'||params.subject_id||hash(JSON.stringify({...normalized,params,resolved_subject_version:null}))!==row.node_hash)fail('原审查节点不是匹配指纹的原生音视频judge');
      const inputs=json(row.inputs_json),candidateId=inputs.candidate;
      if(typeof candidateId!=='string')fail('审查缺少实际candidate输入');
      this.read([input.mv_project_id],{material_id:candidateId,sha256:input.outputs.mv.sha256},'video');
      if(row.status==='failed'){
        if(!row.error_json||/unknown|indeterminate|may.*arriv|未知|不确定/i.test(String(row.error_json)))throw new PlatformError('TASK_NOT_RUNNABLE','原失败记录仍有未知结果，不能推导review_unavailable','仅对账原任务。',409);
        return{row,report:null,ref:null};
      }
      const reportId=json(row.outputs_json).verdict;if(typeof reportId!=='string')fail('成功judge缺少verdict输出');
      const descriptor=this.runtime.getMaterialV2(reportId),ref={material_id:reportId,sha256:descriptor.sha256};const report=json(this.read([input.mv_project_id],ref).bytes.toString('utf8'));
      const line=this.runtime.getLineage(reportId);
      if(line.produced_by!==row.node_run_id||canonical(line.input_bindings)!==canonical(inputs)||canonical(line.derived_from)!==canonical(Object.values(inputs)))fail('审核报告不是原运行及实际输入的输出血缘');
      if(!['acp-native-av-review-v3','acp-native-av-review-v4'].includes(report.schema)||report.execution_status!=='succeeded'||report.project_id!==input.mv_project_id||report.node_id!==nodeId||report.candidate_material_id!==candidateId||report.candidate_sha256!==input.outputs.mv.sha256||report.full_original_video_and_audio_submitted!==true)fail('审核报告没有绑定该实际完整成片');
      if(!['pass','review','fail','cannot_judge'].includes(report.verdict)||!NATIVE_AV_CHECKS.every(name=>['pass','fail','cannot_judge','unresolved'].includes(report.dual_model?.final_checks?.[name])))fail('原双审报告缺少完整真实结论');
      if(report.verdict==='pass'&&NATIVE_AV_CHECKS.some(name=>report.dual_model.final_checks[name]!=='pass'))fail('报告pass与实际检查不一致');
      return{row,report,ref};
    });
    const successful=proofs.filter(p=>p.report);if(successful.length>1||successful.length===1&&proofs.at(-1)!==successful[0])fail('存在多个有效审核或有效审核后还有运行，不能选择性引用');
    const last=proofs.at(-1)!;
    if(!last.report&&proofs.length!==3)fail('review_unavailable要求原节点三次明确失败；本地次数不作证明');
    return{proofs,report:last.report,ref:last.ref,verdict:last.report?.verdict??'review_unavailable'};
  }
  async propose(songId:string,raw:unknown):Promise<SongMVProposalResponse>{
    const input=SongMVProposalInput.parse(raw),key=digest({song_id:songId,...input,dry_run:false});
    if(this.pending){if(this.pending.key===key&&!input.dry_run)return this.pending.promise;throw new PlatformError('RUNTIME_BUSY','已有MV本地核验正在运行','等待原请求返回，再读取或重放同一输入。',409);}
    const promise=this.prepare(songId,input,key);this.pending={key,promise};try{return await promise;}finally{this.pending=null;}
  }
  private async prepare(songId:string,input:SongMVProposalInput,key:string):Promise<SongMVProposalResponse>{
    const songs=new SongService(this.runtime),song=songs.get(songId),version=songs.getVersion(songId,input.version_id),plan=input.plan,request=input.request;
    if(this.runtime.getProject(song.project_id).status!=='active'||this.runtime.getProject(input.mv_project_id).status!=='active')fail('歌曲与MV项目必须活动');
    if(song.finalization?.kind!=='human'||song.selected_version_id!==input.version_id||song.finalized_version_id!==input.version_id||song.finalization.version_id!==input.version_id||plan.source.song_id!==songId||plan.source.version_id!==input.version_id)fail('提议须属于当前确切真人定稿版本');
    if(!version.assets.some(asset=>asset.material_id===plan.source.master.material_id&&asset.sha256===plan.source.master.sha256&&asset.role===song.finalization!.audio_role)||canonical(song.finalization!.candidate)!==canonical({material_id:plan.source.master.material_id,sha256:plan.source.master.sha256}))fail('导演原曲不是当前真人定稿候选');
    this.read([song.project_id],plan.source.master,'audio');
    const gateReason=new MvPipelineService(this.runtime).proposalGate(song,request.aspect_ratio);if(gateReason)throw new PlatformError('TASK_NOT_RUNNABLE',gateReason,'先让用户在MV页面确认分镜和样片，成片由确认后的样片生成。',409);
    if(request.purpose!=='release_candidate'||request.scope!==plan.window.scope||request.aspect_ratio!==plan.aspect_ratio||request.audio.sha256!==plan.source.master.sha256||request.audio.start_sample!==plan.window.start_frame*2000||request.audio.samples!==Math.min(plan.window.end_frame*2000,plan.source.master.samples)-request.audio.start_sample)fail('装配不是冻结方案的确切原音范围、画幅和交付用途');
    if(request.segments.length!==plan.shots.length||request.segments.some((segment,index)=>{const shot=plan.shots[index]!;return segment.id!==shot.id||segment.head_frames!==shot.handles.head_frames||segment.tail_frames!==shot.handles.tail_frames||segment.deliver_frames!==shot.deliver.end_frame-shot.deliver.start_frame||canonical(segment.transition_in)!==canonical(index===0?{render:'cut',duration_frames:0}:{render:shot.cut_in.render,duration_frames:shot.cut_in.duration_frames});}))fail('镜头及切点与冻结方案不一致');
    if(request.audio_events.length!==plan.audio_events.length)fail('声音事件数量与冻结方案不同');
    for(const event of request.audio_events){const planned=plan.audio_events.find(e=>e.id===event.id);if(!planned||planned.type!==event.type||event.start_sample!==planned.start_sample||event.samples!==planned.end_sample-planned.start_sample||planned.source?.sha256!==event.source.sha256||event.gain_db!==0||canonical(event.duck)!==canonical(planned.duck_db===null?null:{db:planned.duck_db,attack_ms:planned.attack_ms??0,release_ms:planned.release_ms??0}))fail('声音事件、增益、原素材或压低范围与冻结方案不同');}
    const review=this.review(input),bestOf=false;
    if([...input.files,...Object.values(input.outputs),input.source_srt,...(input.subtitle_srt?[input.subtitle_srt]:[])].reduce((sum,ref)=>sum+this.runtime.getMaterialV2(ref.material_id).size_bytes,0)>2*1024**3)fail('CPU核验输入总量超过2GiB，未开始读取与重建');
    const projects=[song.project_id,input.mv_project_id],contents=new Map(input.files.map(file=>[file.path,this.read(projects,file)]));
    const required=[request.audio,...request.segments.map(s=>s.source),...request.audio_events.map(e=>e.source),...(request.subtitles?[request.subtitles.ass,...request.subtitles.fonts.map(font=>({path:`${request.subtitles!.fonts_dir}/${font.file}`,sha256:font.sha256}))]:[])];
    if(new Set(required.map(ref=>ref.path)).size!==contents.size||required.some(ref=>!contents.has(ref.path)||hash(contents.get(ref.path)!.bytes)!==ref.sha256))fail('CAS映射须完整且仅含装配实际输入');
    const outputs={mv:this.read([song.project_id],input.outputs.mv,'video'),clean:this.read([song.project_id],input.outputs.clean,'video'),cover:this.read([song.project_id],input.outputs.cover,'image')};
    const sourceSrt=this.read(projects,input.source_srt).bytes;if(input.source_srt.sha256!==plan.source.srt.sha256||!request.subtitles||!request.subtitles.fonts.length)fail('提议缺少原SRT与固定字体');
    const srt=input.subtitle_srt?this.read(projects,input.subtitle_srt).bytes:sourceSrt;
    try { if(input.subtitle_srt)validateSubtitleRetiming(sourceSrt.toString('utf8'),srt.toString('utf8'),plan.source.master.samples); }
    catch { fail('校时字幕改变原歌词、句序或超出原曲'); }
    const subtitles=request.subtitles!;
    const pins=toolsFingerprint(),sources=[new URL('../media/mv-assembly.ts',import.meta.url),new URL('../media/mv-verify.ts',import.meta.url),new URL('../media/mv-subtitles.ts',import.meta.url),new URL('./mv-proposal-service.ts',import.meta.url)].map(url=>({file:url.pathname,sha256:hash(readFileSync(url))}));
    const proofSha=digest({song,version:version.content_sha256,review:review.proofs,pins,sources});
    const previous=this.store.listEvents(handle(songId)).filter(e=>e.type===MV_PROPOSAL_EVENT).map(e=>json(e.payload_json)).findLast(e=>e.request_sha256===key);
    if(previous&&previous.proof_sha256===proofSha&&!input.dry_run){
      this.read([song.project_id],previous.response.evidence);
      const cached=SongMVProposalResponse.parse(previous.response),row=this.store.db.prepare('SELECT run_key,kind,project_id,song_id,version_id,state,summary_json AS summary,created_at,updated_at FROM music_pipeline_runs WHERE run_key=?').get(`mv:${songId}`);
      const run=row?MusicPipelineRun.parse({...row,summary:json(row.summary)}):null;
      if(run?.summary.proposal_digest===cached.summary.proposal_digest)cached.run=run;
      return this.result(songId,cached);
    }
    this.assertOwned();assertRuntimeAcceptingNewWork(this.store,'MV提议核验');
    const release=beginMusicModelReview(this.store,`mv-proposal:${key}`,song.project_id);
    let root='';
    try{
      root=mkdtempSync(join(tmpdir(),'acp-mv-proposal-'));
      mkdirSync(join(root,'inputs'));const mapping=new Map<string,string>();let index=0;
      for(const [path,content] of contents){const target=`inputs/asset-${index++}`;mapping.set(path,target);writeFileSync(join(root,target),content.bytes);}
      const mapped=(ref:{path:string;sha256:string})=>({...ref,path:mapping.get(ref.path)!});
      const staged={...request,audio:mapped(request.audio),segments:request.segments.map(s=>({...s,source:mapped(s.source)})),audio_events:request.audio_events.map(e=>({...e,source:mapped(e.source)})),subtitles:{...subtitles,ass:mapped(subtitles.ass),fonts_dir:'inputs',fonts:subtitles.fonts.map(font=>({...font,file:mapping.get(`${subtitles.fonts_dir}/${font.file}`)!.split('/').at(-1)!}))}};
      const master=await probeMedia(join(root,staged.audio.path));if(master.audio[0]?.samples!==plan.source.master.samples)fail('原曲实测样本数与冻结范围不符');
      this.subtitles(input,srt.toString('utf8'),contents.get(subtitles.ass.path)!.bytes.toString('utf8'));
      const receipt=await renderMVAssembly(root,staged,'verified');
      for(const role of ['mv','clean','cover'] as const)if(receipt.outputs[role]?.sha256!==input.outputs[role].sha256)fail(`无法证明${role}与固定输入的确定性重建一致；可能存在编码环境或内容差异，未认定用户篡改`);
      const cuts=await verifyCuts({final_video:join(root,'verified','mv-clean.mp4'),mask:null,aspect_ratio:request.aspect_ratio,segments:staged.segments.map(s=>({...s,source_path:join(root,s.source.path)}))});
      if(!cuts.ok||receipt.loudness.true_peak_dbtp===null||receipt.loudness.true_peak_dbtp>0)fail('Runtime实际切点或真峰核验失败');
      const map=input.subtitle_map,first=map.cues[0]!;
      const frame=async(path:string,n:number)=>hash((await runTool('ffmpeg',['-v','error','-i',path,'-an','-vf',`select=eq(n\\,${n})`,'-frames:v','1','-f','hash','-hash','sha256','-'])).stdout);
      const mv=join(root,'verified','mv.mp4'),clean=join(root,'verified','mv-clean.mp4'),middle=Math.floor((first.clip_start_frame+first.clip_end_frame)/2);
      if(await frame(mv,0)!==await frame(clean,0)||await frame(mv,middle)===await frame(clean,middle))fail('实际烧录字幕与纯享画面不符合第0帧/首句检查');
      this.assertOwned();
      for(const ref of [...input.files,...Object.values(input.outputs),input.source_srt,...(input.subtitle_srt?[input.subtitle_srt]:[])])this.read(projects,ref);
      if(digest(toolsFingerprint())!==digest(pins)||digest(songs.get(songId))!==digest(song)||digest(this.review(input).proofs)!==digest(review.proofs))fail('核验期间工具、歌曲或审核运行变化');
      const qc=MVQCReport.parse({schema:'mv-qc-report-v1',assembly:input.assembly,video:{path:'mv.mp4',sha256:input.outputs.mv.sha256},clean_video:{path:'mv-clean.mp4',sha256:input.outputs.clean.sha256},
        checks:{full_decode:true,one_audio_track:true,dimensions:true,fps:true,duration:true,pcm_exact:true,cuts_verified:true,subtitles_checked:true,true_peak_ok:true},probe:{width:receipt.probe.width,height:receipt.probe.height,fps:receipt.probe.fps,frames:receipt.probe.frames,duration_seconds:receipt.probe.duration_seconds},loudness:receipt.loudness,
        syncnet_segments:[],best_of:bestOf,spend:{coins:null,note:'本入口仅CPU确定性核验；不推导未知模型花费或SyncNet结果'},passed:true,findings:[],checked_at:new Date().toISOString()});
      const qcSummary={verdict:'pass',notes:[`${qc.probe.width}x${qc.probe.height}、${qc.probe.fps} fps、${qc.probe.frames} 帧`, `Runtime完整重建与MV、纯享版、封面SHA一致；切点及烧录字幕实际核验通过`, `原音窗口逐样本切片，成片采用AAC；真峰 ${qc.loudness.true_peak_dbtp} dBTP，不宣称AAC字节无损` ]};
      const reviewSummary={verdict:review.verdict,notes:review.report?[`原生音视频原运行 ${review.proofs.at(-1)!.row.node_run_id}，共识分 ${review.report.score??'未知'}`,`非通过项：${NATIVE_AV_CHECKS.filter(name=>review.report.dual_model.final_checks[name]!=='pass').join('、')||'无'}`]:[review.verdict==='not_reviewed'?'未引用模型审核报告：未审核，不代表通过；确定性媒体核验后仍须人工最终接受':'原Runtime节点三次明确技术失败，没有有效审核报告；不视为通过']};
      const window=request.scope==='excerpt'?{start_sec:plan.window.start_frame/24,end_sec:plan.window.end_frame/24}:undefined;
      const proposalDigest=digest({song_id:songId,version_id:input.version_id,assembly:input.assembly,mv_sha256:input.outputs.mv.sha256,clean_sha256:input.outputs.clean.sha256,cover_sha256:input.outputs.cover.sha256,aspect:request.aspect_ratio,scope:request.scope,window:window??null,qc_summary:qcSummary,review_summary:reviewSummary,best_of:bestOf});
      const summary=MusicMvCandidateSummary.parse({schema:'music-mv-candidate-v1',mv_material_id:input.outputs.mv.material_id,mv_sha256:input.outputs.mv.sha256,cover_material_id:input.outputs.cover.material_id,cover_sha256:input.outputs.cover.sha256,aspect:request.aspect_ratio,scope:request.scope,...(window?{window}:{}),proposal_digest:proposalDigest,qc_summary:qcSummary,review_summary:reviewSummary,best_of:bestOf,run_root:input.source_run});
      const response=SongMVProposalResponse.parse({request_sha256:key,status:input.dry_run?'dry_run':'awaiting_human_confirmation',summary,qc_report:qc,review_report_sha256:review.ref?.sha256??null,evidence:null,confirmation:null,run:null});
      if(input.dry_run)return response;
      const decision=this.result(songId,response);if(decision.status==='user_rejected'||decision.status==='confirmed')return decision;
      const body=UpsertMusicPipelineRunInput.parse({kind:'mv_candidate',project_id:song.project_id,song_id:songId,version_id:input.version_id,state:'awaiting_user',summary});
      const evidence=this.runtime.stageMaterial({project_id:song.project_id,type_id:'structured-data',mime_type:'application/json',bytes_base64:Buffer.from(canonical({schema:'acp-mv-proposal-evidence-v1',request:input,request_sha256:key,proof_sha256:proofSha,tools:pins,source_code:sources,review:review.proofs,qc,render:receipt,cuts})).toString('base64'),retention_class:'project',metadata_json:{origin:'mv-proposal-runtime-v1'}});
      return this.store.transaction(()=>{
        const descriptor=this.runtime.commitStagedMaterial(evidence);response.evidence={material_id:descriptor.material_id,sha256:descriptor.sha256};
        this.store.insertEvent({id:0,task_handle:handle(songId),seq:this.store.nextSeq(handle(songId)),type:MV_PROPOSAL_EVENT,payload_json:canonical({request_sha256:key,proof_sha256:proofSha,pipeline_sha256:snapshotHash(body),response}),at:qc.checked_at});
        response.run=new MusicPipelineService(this.runtime).upsertRun(`mv:${songId}`,body);
        new MvPipelineService(this.runtime).recordProposal(song,request.aspect_ratio,summary);return response;
      });
    }finally{try{if(root){if(!resolve(root).startsWith(resolve(tmpdir())+sep))throw Error('MV temporary directory escaped');rmSync(root,{recursive:true,force:true});}}finally{release();}}
  }
  private result(songId:string,response:SongMVProposalResponse):SongMVProposalResponse{
    const latest=new SongMVConfirmationService(this.runtime).latestOnFinalized(songId,undefined,response.summary.aspect);
    if(latest&&latest.mv_sha256===response.summary.mv_sha256&&(latest.decision==='reject'||latest.proposal_digest===response.summary.proposal_digest))return{...response,confirmation:latest,status:latest.decision==='approve'?'confirmed':'user_rejected'};
    return response;
  }
  private subtitles(input:SongMVProposalInput,srt:string,ass:string){
    const map=input.subtitle_map,styleRow=ass.split(/\r?\n/).find(line=>line.startsWith('Style: Lyric,'))?.slice(7).split(',');if(!styleRow||styleRow.length!==23)fail('ASS样式不是现有字幕器的可核验样式');
    const s=styleRow!,fade=ass.match(/\\fad\((\d+),(\d+)\)/),style:SubtitleStyle={style_id:map.style_id,font_family:s[1]!,font_size:Number(s[2]),primary:s[3]!,outline:s[5]!,back:s[6]!,spacing:Number(s[13]),outline_px:Number(s[16]),shadow_px:Number(s[17]),margin_lr:Number(s[19]),margin_v:Number(s[21]),fade_in_ms:fade?Number(fade[1]):0,fade_out_ms:fade?Number(fade[2]):0};
    const wraps=Object.fromEntries(map.cues.filter(c=>c.display_text.includes('\n')).map(c=>[c.display_text.replace(/\n/g,''),c.display_text.split('\n')]));
    const accent=ass.match(/^; ACP-Art-Accent: (&H[0-9A-F]{8})$/mi)?.[1];if(accent)style.accent=accent;
    style.bold=Number(s[7])!==0;
    const bold=ass.match(/^; ACP-Font-Bold: ([01])$/m);if(bold)style.font_bold=bold[1]==='1';
    const fontId=ass.match(/^; ACP-Font-Id: ([a-z-]+)$/mi)?.[1];if(fontId)style.font_id=fontId;
    const position=ass.match(/^; ACP-Position: ([\d.e+-]+),([\d.e+-]+)$/mi);if(position){style.position_x=Number(position[1]);style.position_y=Number(position[2]);}
    const shifted=shiftSubtitles({srt_text:srt.replace(/^\uFEFF/,''),srt_sha256:(input.subtitle_srt??input.source_srt).sha256,aligned_master_sha256:input.plan.source.master.sha256,window:input.plan.window,aspect_ratio:input.plan.aspect_ratio,style,wraps});
    if(!map.cues.length||canonical(shifted.map)!==canonical(map)||shifted.ass!==ass||!parseSrt(srt.replace(/^\uFEFF/,'')).length)fail('原歌词、时码、延续规则或ASS实际字节与字幕映射不一致');
  }
}
