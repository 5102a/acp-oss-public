import {createHash, randomUUID} from "node:crypto";
import {execFileSync} from "node:child_process";
import {mkdtempSync,writeFileSync,rmSync,statSync,openSync,readSync,closeSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import type {DatabaseSync} from "node:sqlite";
import {PlatformError, mvVocalCastIssue, type GraphNode, type WorkflowIOSchema} from "@acp/contract";
import {validateH3VideoGenerationStage,projectH3VideoStageConfiguration,videoConfigurationSha256,type SingingExecutionContract} from "@acp/adapter-comfyui";
import {validateWorkflowSingingExecution} from "../../../workflow-runner.ts";
import type {PortMaterial} from "../../../execution/node-execution.ts";
import {canonicalSongJson} from "../../../music/song-service.ts";
import {MV_RECEIPT_KEYS,authorizeMvFinal,isMvFinal,isMvShotNode,mvContentSha256,mvSourceSha256,withoutMvKeys} from "./mv-final-stage.ts";
import {mvPerformerSource} from "./mv-performer-source.ts";
import type {SqliteAutopilotStore} from "../../autopilot/store.ts";

const digest=(b:Buffer)=>createHash("sha256").update(b).digest("hex");
type AtomicComfyGraph=Parameters<typeof projectH3VideoStageConfiguration>[0];
function fail(message:string,code:ConstructorParameters<typeof PlatformError>[0]="VALIDATION_FAILED",status=422):never{throw new PlatformError(code,message,"视频统一按约1MP（短边768）生成样片；样片经用户认可后直接定为成片，不再提交第二次生成。",status);}
type Descriptor={material_id:string;project_id:string|null;type_id:string;mime_type:string;sha256:string;metadata_json?:unknown};
/** Constructor dependencies are Runtime-owned, never generation request objects. */
export interface VideoStageRuntimeMaterialReader {
  getMaterialV2(id:string):Descriptor;
  readMaterialV2Bytes(id:string):{bytes:Buffer;mime:string};
}
export type VideoWorkClassification="h3_singing_generation"|"other_video_generation"|"video_postprocess"|"not_video_generation";
const postprocessTypes=new Set(["tool.video.trim","tool.video.frames","tool.video.extract_audio","creative.timeline","delivery.platform"]);
const postprocessBuiltins=new Set(["rtx_video","vosr2_video"]);
/** Uses explicit execution identity and video outputs, never arbitrary width/height. */
export function classifyVideoStageWork(node:GraphNode,workflow?:{doc:Record<string,unknown>;io_schema:WorkflowIOSchema},graph?:AtomicComfyGraph):VideoWorkClassification {
  const builtin=(workflow?.doc.extra as {acp?:{builtin_workflow_id?:string}}|undefined)?.acp?.builtin_workflow_id;
  const h3=Object.values(graph??{}).some(n=>n.class_type.startsWith("MiniMaxH3")&&/ReferenceToVideo|ToVideo/.test(n.class_type));
  if(h3||builtin?.startsWith("h3_singing_"))return builtin==="h3_singing_single"||builtin==="h3_singing_continuation"?"h3_singing_generation":"other_video_generation";
  const type=node.type_id??String(node.params.type_id??"");
  if(node.kind==="material"&&type==="material.video"&&String(node.params.mode??(node.config as Record<string,unknown>|undefined)?.mode)==="import")return "not_video_generation";
  if(postprocessTypes.has(type)||builtin&&postprocessBuiltins.has(builtin))return "video_postprocess";
  if(type==="material.video"||node.kind==="pipeline"&&["reference-assets-to-video","image-to-video","text-to-video"].includes(String(node.pipeline_id??node.params.pipeline??node.params.pipeline_id)))return "other_video_generation";
  if(workflow?.io_schema.outputs.some(p=>p.type==="material.video")||node.ports.some(p=>p.direction==="out"&&p.kind==="material.video"))return "other_video_generation";
  return "not_video_generation";
}
/** Explicit migration helper. Construction does not mutate a live DB. Root must
 * put this schema into the normal versioned migration before enabling hooks. */
export const VIDEO_STAGE_RUNTIME_AUDIT_SQL=`CREATE TABLE video_stage_runtime_gates (
 gate_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, run_id TEXT NOT NULL,
 stage TEXT NOT NULL CHECK(stage='sample'), source_sha256 TEXT NOT NULL,
 configuration_sha256 TEXT NOT NULL, receipt_json TEXT NOT NULL,
 created_at TEXT NOT NULL, UNIQUE(project_id,run_id))`;
export function parseVideoStageRuntimeRequest(raw:unknown):"sample"|"final"{
 if(raw===undefined)return "sample";
 if(!raw||typeof raw!=="object"||Array.isArray(raw)||Object.keys(raw).some(k=>k!=="stage")||!Object.hasOwn(raw,"stage")||!["sample","final"].includes((raw as {stage:string}).stage))fail("视频阶段只能声明sample/final，禁止请求注入批准、来源事实或配置");
 return (raw as {stage:"sample"|"final"}).stage;
}
/** A final is only ever declared by the standalone video workspace: it names the user's approval and its own paid target. The stored approval itself is checked by the workspace gate at submission. */
function isWorkbenchFinal(node:GraphNode){
 const target=node.params.paid_video_target as {stage?:unknown}|undefined,approval=node.params.workbench_video_approval_id;
 return node.params.workbench_video_candidate===true&&node.params.workbench_video_binding!==undefined&&typeof approval==="string"&&approval.length>0&&target?.stage==="final";
}
/** Global generation-only intent boundary; does NOT pretend other projections
 * are implemented. Invoke this even before H3-specific source resolution. */
export function assertVideoGenerationStageIntent(node:GraphNode,workflow?:{doc:Record<string,unknown>;io_schema:WorkflowIOSchema},graph?:AtomicComfyGraph,request?:unknown){
 const classification=classifyVideoStageWork(node,workflow,graph);
 if(classification==="not_video_generation"||classification==="video_postprocess")return {required:false as const,classification};
 const stage=parseVideoStageRuntimeRequest(request===undefined?node.params.video_generation_stage:request);
 if(stage==="final"&&!isWorkbenchFinal(node)&&!isMvFinal(node))fail("成片只能由独立视频工作区或MV流水线在用户认可样片后提交；其他入口的成片提交一律拒绝");
 return {required:true as const,classification,stage};
}
export interface H3RuntimeStageSubmission {
 project_id:string; run_id:string; node:GraphNode;
 workflow:{doc:Record<string,unknown>;io_schema:WorkflowIOSchema};
 effective_graph:AtomicComfyGraph; inputs:Record<string,PortMaterial>;
 staged:Record<string,{sha256:string;input_file:string}>;
 /** Only IDs locate trusted song rows; supplied hashes/approval are not accepted. */
 source_identity?:{song_id?:string;version_id:string;parent_material_id:string};
 request?:unknown;
}
export class VideoStageRuntimeService {
 constructor(private readonly db:DatabaseSync,private readonly materials:VideoStageRuntimeMaterialReader,private readonly preparations?:Pick<SqliteAutopilotStore,"mvPreparation">){}
 private asset(id:string,project?:string){
  const descriptor=this.materials.getMaterialV2(id),actual=this.materials.readMaterialV2Bytes(id);
  if(descriptor.material_id!==id||project!==undefined&&descriptor.project_id!==project||actual.mime!==descriptor.mime_type||!Buffer.isBuffer(actual.bytes)||digest(actual.bytes)!==descriptor.sha256)fail("视频来源实际bytes、CAS散列或项目归属不匹配","GRAPH_CONFLICT",409);
  return {descriptor,...actual};
 }
 /** Invoke after actual input staging and final seed substitution, immediately
  * before provider createTask/queue. Approval chain absent => ALL final blocked. */
 authorizeBeforeProviderSubmit(s:H3RuntimeStageSubmission){
  const intent=assertVideoGenerationStageIntent(s.node,s.workflow,s.effective_graph,s.request);
  if(!intent.required)return intent;
  if(intent.stage==="final"&&!isMvFinal(s.node))fail("演唱视频尚无用户认可样片的成片链，成片提交一律拒绝");
  const classification=intent.classification;
  if(classification!=="h3_singing_generation")fail("该视频生成入口尚无实际配置投影，禁止绕过约1MP样片门禁","ADAPTER_UNAVAILABLE",503);
  const generators=Object.entries(s.effective_graph).filter(([,n])=>/ToVideo/.test(n.class_type)&&n.class_type.startsWith("MiniMaxH3"));
  if(generators.length!==1||generators[0]![0]!=="136")fail("H3实际图存在额外或未知生成分支，无法覆盖全部采样尺寸");
  const execution=s.node.params.singing_execution as SingingExecutionContract;
  if(isMvShotNode(s.node)&&execution.output_audio!=="silent")fail("MV镜头必须输出无声音视频，请重新准备镜头节点");
  projectH3VideoStageConfiguration(s.effective_graph,execution);
  const assets:Record<string,{material_id:string;sha256:string;type_id:string;mime_type:string}>={};
  for(const [port,input] of Object.entries(s.inputs)){
   const a=this.asset(input.material_id,s.project_id);if(input.mime_type!==a.mime||!input.bytes.equals(a.bytes))fail("实际暂存输入与注册素材bytes不同","GRAPH_CONFLICT",409);
   assets[port]={material_id:input.material_id,sha256:a.descriptor.sha256,type_id:a.descriptor.type_id,mime_type:a.mime};
  }
  for(const [port,id,field,type] of [["stage_image","137","image","image"],["character_image","139","image","image"],["source_audio","74","audio","audio"]] as const){
   const material=assets[port],staged=s.staged[port];if(!material||material.type_id!==type||!staged||material.sha256!==staged.sha256||s.effective_graph[id]?.inputs[field]!==staged.input_file)fail("实际H3图片/原音加载字段未绑定注册bytes","GRAPH_CONFLICT",409);
  }
  const text=s.inputs.text;if(text&&s.effective_graph["138"]?.inputs.value!==text.bytes.toString("utf8"))fail("最终H3提示词与注册输入不一致","GRAPH_CONFLICT",409);
  const reference=this.asset(s.inputs.character_image!.material_id,s.project_id);
  const ownedFile=<T>(bytes:Buffer,prefix:string,read:(path:string)=>T):T=>{const scratch=mkdtempSync(join(tmpdir(),prefix)),path=join(scratch,"source.media");try{writeFileSync(path,bytes,{flag:"wx"});return read(path);}finally{rmSync(scratch,{recursive:true,force:true});}};
  const probe=ownedFile(reference.bytes,"acp-video-reference-probe-",path=>{try{return JSON.parse(execFileSync("ffprobe",["-v","error","-count_frames","-select_streams","v:0","-show_entries","stream=codec_name,width,height,nb_read_frames","-of","json",path],{windowsHide:true,stdio:["ignore","pipe","pipe"],encoding:"utf8",timeout:10000,maxBuffer:1024*1024}));}catch{fail("注册参考图不能由CPU ffprobe读取真实尺寸","GRAPH_CONFLICT",409);}}) as {streams?:Array<{codec_name?:string;width?:number;height?:number;nb_read_frames?:string}>};
  const decoded=probe.streams?.[0],expectedCodec:Record<string,string>={"image/png":"png","image/jpeg":"mjpeg","image/webp":"webp","image/gif":"gif","image/bmp":"bmp","image/tiff":"tiff","image/avif":"av1"};
  if(!decoded||!expectedCodec[reference.mime]||decoded.codec_name!==expectedCodec[reference.mime]||!Number.isSafeInteger(decoded.width)||!Number.isSafeInteger(decoded.height)||decoded.width!<=0||decoded.height!<=0||!Number.isSafeInteger(Number(decoded.nb_read_frames))||Number(decoded.nb_read_frames)<1)fail("注册参考图实际格式或解码尺寸与图片声明不一致","GRAPH_CONFLICT",409);
  const width=decoded.width!,height=decoded.height!;
  const pcm=(bytes:Buffer)=>ownedFile(bytes,"acp-video-source-pcm-",path=>execFileSync("ffmpeg",["-nostdin","-v","error","-i",path,"-map","0:a:0","-af","aresample=48000,aformat=channel_layouts=stereo","-f","s24le","-"],{windowsHide:true,stdio:["ignore","pipe","pipe"],timeout:15000,maxBuffer:32*1024*1024}));
  const clip=pcm(s.inputs.source_audio!.bytes),expectedLength=(execution.source_end_frame-execution.source_start_frame)*2000*6;
  const record=(value:unknown):Record<string,unknown>|undefined=>value&&typeof value==="object"&&!Array.isArray(value)?value as Record<string,unknown>:undefined;
  const windowRaw=s.node.params.singing_source_window,window=record(windowRaw);
  if(windowRaw!==undefined&&!window)fail("原曲window格式无效，不能回退为未绑定原音","GRAPH_CONFLICT",409);
  const audioDescriptor=this.asset(s.inputs.source_audio!.material_id,s.project_id).descriptor;
  const metadata=record(typeof audioDescriptor.metadata_json==="string"?JSON.parse(audioDescriptor.metadata_json):audioDescriptor.metadata_json);
  const bindings:Array<{version_id:string;parent_material_id:string;song_id?:string}>=[];
  if(s.source_identity!==undefined){
   const identity=record(s.source_identity);if(!identity||Object.keys(identity).some(k=>!["song_id","version_id","parent_material_id"].includes(k)))fail("显式原曲身份格式无效，禁止回退为未绑定","GRAPH_CONFLICT",409);
   bindings.push({version_id:String(identity.version_id??""),parent_material_id:String(identity.parent_material_id??""),...(identity.song_id===undefined?{}:{song_id:String(identity.song_id)})});
  }
  for(const candidate of [window,metadata])if(candidate&&Object.keys(candidate).some(k=>k.startsWith("parent_")||k==="source_song_version_id"))bindings.push({version_id:String(candidate.parent_version??candidate.parent_version_id??candidate.source_song_version_id??""),parent_material_id:String(candidate.parent_material??candidate.parent_material_id??""),...(candidate.parent_song_id===undefined?{}:{song_id:String(candidate.parent_song_id)})});
  if(bindings.some(b=>!b.version_id.trim()||!b.parent_material_id.trim())||bindings.some(b=>b.version_id!==bindings[0]!.version_id||b.parent_material_id!==bindings[0]!.parent_material_id))fail("原曲parent绑定半填或互相冲突，禁止回退为未绑定样片","GRAPH_CONFLICT",409);
  let original:ReturnType<VideoStageRuntimeService["asset"]>|undefined;
  if(window&&["material_id","sha256","start_frame","end_frame"].some(k=>Object.hasOwn(window,k))){
   if(typeof window.material_id!=="string"||!window.material_id.trim()||typeof window.sha256!=="string"||!/^[a-f0-9]{64}$/.test(window.sha256)||window.start_frame!==execution.source_start_frame||window.end_frame!==execution.source_end_frame)fail("完整原曲window身份或帧区间不一致","GRAPH_CONFLICT",409);
   original=this.asset(window.material_id,s.project_id);
   if(original.descriptor.type_id!=="audio"||original.descriptor.sha256!==window.sha256)fail("完整原曲window必须引用真实同SHA音频","GRAPH_CONFLICT",409);
  }
  let parentFacts:Record<string,unknown>={parent_SongVersion_binding:false,parent_original_interval_verified:false};
  let performerFacts:Record<string,unknown>|undefined;
  if(bindings.length){
   const identity=bindings[0]!;
   const version=this.db.prepare("SELECT * FROM song_versions WHERE version_id=?").get(identity.version_id) as {song_id:string;project_id:string;payload_json:string;content_sha256:string}|undefined;
   const song=version?this.db.prepare("SELECT * FROM songs WHERE song_id=?").get(version.song_id) as {selected_version_id:string;finalized_version_id:string;project_id:string;[k:string]:unknown}|undefined:undefined;
   if(!song||!version||bindings.some(b=>b.song_id!==undefined&&b.song_id!==version.song_id)||song.selected_version_id!==identity.version_id||song.finalized_version_id!==identity.version_id||song.project_id!==version.project_id)fail("原曲不是当前选中且定稿的SongVersion","GRAPH_CONFLICT",409);
   if(isMvShotNode(s.node)) {
    const brief=JSON.parse(String(song.brief_json)) as {style?:string};
    const performer=mvPerformerSource(this.db,s.project_id,version.song_id,String((s.node.params.paid_target as {shot_id?:string}).shot_id??""),this.preparations);
    if(performer){
     const original=this.materials.readMaterialV2Bytes(performer.reference.material_id);
     if(digest(original.bytes)!==performer.reference.sha256)fail("主唱原始身份参考内容已变化","GRAPH_CONFLICT",409);
     const actualPixels=ownedFile(reference.bytes,"acp-mv-cast-actual-",path=>execFileSync("ffmpeg",["-nostdin","-v","error","-i",path,"-frames:v","1","-pix_fmt","rgb24","-f","rawvideo","-"],{windowsHide:true,timeout:15000,maxBuffer:32*1024*1024}));
     const expectedPixels=ownedFile(original.bytes,"acp-mv-cast-source-",path=>{
      const probe=JSON.parse(execFileSync("ffprobe",["-v","error","-select_streams","v:0","-show_entries","stream=width,height","-of","json",path],{windowsHide:true,encoding:"utf8",timeout:10000})).streams[0];
      const ratio=width/height,cw=probe.width/probe.height>ratio?Math.round(probe.height*ratio):probe.width,ch=probe.width/probe.height>ratio?probe.height:Math.round(probe.width/ratio),x=Math.floor((probe.width-cw)/2),y=Math.floor((probe.height-ch)/2);
      return execFileSync("ffmpeg",["-nostdin","-v","error","-i",path,"-vf",`crop=${cw}:${ch}:${x}:${y},scale=${width}:${height}:flags=lanczos+accurate_rnd+full_chroma_int,format=rgb24`,"-frames:v","1","-f","rawvideo","-"],{windowsHide:true,timeout:15000,maxBuffer:32*1024*1024});
     });
     if(!actualPixels.equals(expectedPixels))fail("实际H3身份输入不是冻结方案主唱参考的标准裁切，不能借同框配角通过校验","GRAPH_CONFLICT",409);
     performerFacts={subject_id:performer.subject_id,plan_digest:performer.plan_digest,reference:performer.reference,reference_pixels_sha256:digest(actualPixels)};
    }
    const issue=mvVocalCastIssue(brief.style??"",performer?.description??String(s.node.params.mv_performer_description??""));
    if(issue)throw new PlatformError("VALIDATION_FAILED",issue,"核对原曲演唱设定并重新确认演唱人物。",422);
   }
   const parent=this.asset(identity.parent_material_id,version.project_id),payload=JSON.parse(version.payload_json) as {assets?:Array<{role:string;material_id:string;sha256:string}>};
   if(digest(Buffer.from(canonicalSongJson(payload)))!==version.content_sha256)fail("原曲固定版本payload与持久内容散列不一致","GRAPH_CONFLICT",409);
   if(parent.descriptor.type_id!=="audio"||!payload.assets?.some(a=>["audio","original_audio","master"].includes(a.role)&&a.material_id===parent.descriptor.material_id&&a.sha256===parent.descriptor.sha256))fail("原曲实际素材未绑定所选SongVersion的音频asset","GRAPH_CONFLICT",409);
   if(original&&(original.descriptor.material_id!==parent.descriptor.material_id||original.descriptor.sha256!==parent.descriptor.sha256))fail("完整原曲window与SongVersion父音频冲突","GRAPH_CONFLICT",409);
   original=parent;
   parentFacts={parent_SongVersion_binding:true,parent_original_interval_verified:true,song:{...song},version:{...version,payload},parent_material:{...parent.descriptor}};
  }
  let tail:Record<string,unknown>|undefined;
  if(original){
   // Decode to disk: a full song exceeds stdout's clip-sized buffer limit.
   const measured=ownedFile(original.bytes,"acp-video-original-pcm-",path=>{
    const raw=`${path}.pcm`;
    execFileSync("ffmpeg",["-nostdin","-v","error","-i",path,"-map","0:a:0","-af","aresample=48000,aformat=channel_layouts=stereo","-f","s24le",raw],{windowsHide:true,stdio:["ignore","pipe","pipe"],timeout:30000,maxBuffer:1024*1024});
    const length=statSync(raw).size,start=execution.source_start_frame*2000*6,end=execution.source_end_frame*2000*6,clamped=Math.min(end,length);
    if(length%6||start>=length||clamped<=start)fail("原曲PCM起点越界或尾部为空","GRAPH_CONFLICT",409);
    const partial=clamped<end;
    if(partial&&(execution.source_end_frame!==Math.ceil(length/(2000*6))||execution.context_frames+execution.delivery_frames===execution.sampling_frames))fail("仅完整原曲末尾不足一帧且不可复用的终镜允许PCM尾部区间","GRAPH_CONFLICT",409);
    const expected=Buffer.alloc(clamped-start),fd=openSync(raw,"r");
    try{let offset=0;while(offset<expected.length){const n=readSync(fd,expected,offset,expected.length-offset,start+offset);if(!n)fail("完整原曲PCM读取不完整","GRAPH_CONFLICT",409);offset+=n;}}finally{closeSync(fd);}
    if(!expected.equals(clip))fail("演唱切片实际PCM与当前完整原曲冻结区间不一致","GRAPH_CONFLICT",409);
    return {partial,sample_count:length/6,start_sample:start/6,end_sample:clamped/6};
   });
   if(measured.partial)tail={material_id:original.descriptor.material_id,sha256:original.descriptor.sha256,sample_rate:48000,sample_count:measured.sample_count,start_sample:measured.start_sample,end_sample:measured.end_sample,visual_end_frame:execution.source_end_frame,reusable_checkpoint:false};
  }else if(clip.length!==expectedLength)fail("实际注册原音PCM长度与声明区间不一致（含续接context）","GRAPH_CONFLICT",409);
  // Every immutable version field and current selection row participates; review
  // changes invalidate a previous gate even if audio bytes remain unchanged.
  const source={...parentFacts,...(performerFacts?{mv_performer:performerFacts}:{}),inputs:assets,reference_actual:{material_id:reference.descriptor.material_id,width,height,codec:decoded.codec_name!},source_start_frame:execution.source_start_frame,source_end_frame:execution.source_end_frame,registered_source_pcm_sha256:digest(clip),...(tail?{original_audio_tail:tail}:{})};
  const sourceSha=videoConfigurationSha256(source),configuration=projectH3VideoStageConfiguration(s.effective_graph,execution);
  // MV shots carry two extra digests (content and source without volatile fields) so the final of an approved sample can be compared to it; see mv-final-stage.ts.
  const mv=isMvShotNode(s.node)?{mv_content_sha256:mvContentSha256(s.effective_graph,execution),mv_source_sha256:mvSourceSha256(source)}:null;
  const singing=()=>validateWorkflowSingingExecution(s.workflow.doc,s.node,s.effective_graph,s.staged,{store:{db:this.db,getMaterialV2:(id:string)=>this.db.prepare("SELECT * FROM materials_v2 WHERE material_id=?").get(id),getLineage:(id:string)=>this.db.prepare("SELECT * FROM material_lineages WHERE material_id=?").get(id)} as never,project_id:s.project_id,inputs:s.inputs});
  if(intent.stage==="final"){
   const target=s.node.params.paid_target as {shot_id?:string},approvalId=String(s.node.params.mv_final_approval_id);
   const checked=authorizeMvFinal(this.db,{projectId:s.project_id,paidShotId:String(target.shot_id),approvalId,sourceSha256:mv!.mv_source_sha256,contentSha256:mv!.mv_content_sha256,reference:{width,height},
    finalConfiguration:{...configuration,h3_graph_content_sha256:mv!.mv_content_sha256},sampleBytesSha256:id=>digest(this.materials.readMaterialV2Bytes(id).bytes)});
   singing();
   const final={required:true as const,classification,stage:"final" as const,source_sha256:mv!.mv_source_sha256,configuration_sha256:checked.gate.configuration_sha256,source,configuration,gate:checked.gate,authenticated_human_approval:true,final_authorized:true,
    approval_id:checked.approval.approval_id,sample_node_run_id:checked.approval.node_run_id,sample_video_sha256:checked.approval.sample_video_sha256,sample_gate_sha256:videoConfigurationSha256(checked.sampleReceipt),...mv};
   const previous=this.db.prepare("SELECT receipt_json FROM mv_final_stage_gates WHERE project_id=? AND run_id=?").get(s.project_id,s.run_id) as {receipt_json:string}|undefined;
   if(previous){if(videoConfigurationSha256(JSON.parse(previous.receipt_json))!==videoConfigurationSha256(final))fail("同一run的MV成片来源或配置已变化","GRAPH_CONFLICT",409);return final;}
   this.db.prepare("INSERT INTO mv_final_stage_gates (gate_id,project_id,run_id,approval_id,source_sha256,configuration_sha256,receipt_json,created_at) VALUES (?,?,?,?,?,?,?,?)")
    .run(`mvfinalgate_${randomUUID()}`,s.project_id,s.run_id,checked.approval.approval_id,mv!.mv_source_sha256,checked.gate.configuration_sha256,JSON.stringify(final),new Date().toISOString());
   return final;
  }
  const gate=validateH3VideoGenerationStage(s.effective_graph,execution,{stage:"sample",source_sha256:sourceSha},configuration,{current_source_sha256:sourceSha,reference_width:width,reference_height:height});
  singing();
  const receipt={required:true as const,classification,stage:"sample" as const,source_sha256:sourceSha,configuration_sha256:gate.stage.configuration_sha256,source,configuration,gate,authenticated_human_approval:false,final_authorized:false,...(mv??{})};
  const old=this.db.prepare("SELECT receipt_json FROM video_stage_runtime_gates WHERE project_id=? AND run_id=?").get(s.project_id,s.run_id) as {receipt_json:string}|undefined;
  if(old){
   const prior=JSON.parse(old.receipt_json) as Record<string,unknown>,same=videoConfigurationSha256(prior)===videoConfigurationSha256(receipt);
   // A gate written before the MV digests existed is compared without them and returned as written (that sample simply cannot be approved for a final).
   if(same)return receipt;
   if(!MV_RECEIPT_KEYS.some(key=>key in prior)&&videoConfigurationSha256(prior)===videoConfigurationSha256(withoutMvKeys(receipt)))return prior as typeof receipt;
   fail("同一run的视频阶段来源或配置已变化","GRAPH_CONFLICT",409);
  }
  this.db.prepare("INSERT INTO video_stage_runtime_gates VALUES(?,?,?,?,?,?,?,?)").run(`videogate_${randomUUID()}`,s.project_id,s.run_id,"sample",sourceSha,receipt.configuration_sha256,JSON.stringify(receipt),new Date().toISOString());
  return receipt;
 }
}
/** Optional output boundary: only independently decoded dimensions can verify
 * actual resolution. Metadata alone never upgrades output to verified. */
export function checkVideoStageOutputDimensions(configuration:{width:number;height:number},metadata:Record<string,unknown>,actual?:{width:number;height:number}){
 if(!actual)return {verified:false as const,reason:"actual_media_dimensions_not_decoded"};
 if(!Number.isSafeInteger(actual.width)||!Number.isSafeInteger(actual.height)||actual.width!==configuration.width||actual.height!==configuration.height)fail("实际视频尺寸与提交样片配置不匹配","GRAPH_CONFLICT",409);
 for(const key of ["width","height"] as const)if(metadata[key]!==undefined&&metadata[key]!==actual[key])fail("视频metadata尺寸与实际解码结果不一致","GRAPH_CONFLICT",409);
 return {verified:true as const,...actual};
}
