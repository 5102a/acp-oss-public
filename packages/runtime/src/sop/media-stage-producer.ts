import {createHash} from 'node:crypto';
import {mkdtempSync,writeFileSync,readFileSync,rmSync} from 'node:fs';
import {join,resolve,sep} from 'node:path';
import {tmpdir} from 'node:os';
import {PlatformError,type DramaSopRun,type GraphNode,type DramaSopArtifactRef} from '@acp/contract';
import type {ArtifactReader,LoadedArtifact} from './service.ts';
import type {NodeOutputs} from '../execution/node-execution.ts';
import {ffprobe,ffmpeg} from '../media/ff.ts';
import {snapshotHash} from '../execution/json-snapshot.ts';
import{deriveEpisodeSpec,decodedVideoFrames}from'./episode-spec.ts';
import{DRAMA_EPISODE_EDIT_SCHEMA,type DramaEpisodeEdit}from'@acp/contract/sop';
import{renderEditedEpisode}from'./episode-edit-render.ts';
export type SopMediaSource={stage:string;slot:string;artifact:LoadedArtifact};
const ref=(value:any):DramaSopArtifactRef=>{
 if(!value||typeof value.material_id!=='string'||!Number.isInteger(value.revision)||value.revision<1||!/^[a-f0-9]{64}$/.test(value.sha256))throw new Error('SOP_MEDIA_EXACT_REF_REQUIRED');return value;
};

/** Pure registered media preparation. Consumes accepted parents, never judges
 * semantics or executes a model. The stage validator and two Reviews still run. */
export async function produceSopMediaStage(input:{run:DramaSopRun;node:GraphNode;sources:SopMediaSource[];reader:ArtifactReader;fresh:()=>Promise<void>;metadata:Record<string,unknown>}):Promise<NodeOutputs>{
 const {run,node,sources,reader,fresh,metadata}=input;
 const stage=String(node.params.stage);
 const required=(s:string,slot:string)=>{const a=sources.find(x=>x.stage===s&&x.slot===slot)?.artifact;if(!a)throw new Error(`SOP_MEDIA_PARENT_MISSING:${s}:${slot}`);return a;};
 const json=(a:LoadedArtifact)=>JSON.parse(new TextDecoder('utf8',{fatal:true}).decode(a.bytes));
 const planned=json(required('P1','segments')).segments as any[];
 if(!Array.isArray(planned)||!planned.length)throw new Error('SOP_MEDIA_P1_REQUIRED');
 const ids=planned.map(s=>String(s.segment_id??s.id));
 if(ids.some(id=>!id||id==='undefined')||new Set(ids).size!==ids.length)throw new Error('SOP_MEDIA_SEGMENT_ID_INVALID');
 const document=(value:unknown)=>({bytes:Buffer.from(JSON.stringify(value,null,2)),mime:'application/json',metadata});
 if(stage==='F1'){
  const board=json(required('S1','storyboard'));
  const boards=Array.isArray(board.storyboards)?board.storyboards:[{...board,segment_id:ids[0]}];
  if(boards.length!==ids.length||new Set(boards.map((b:any)=>b.segment_id)).size!==ids.length)throw new Error('SOP_F1_STORYBOARD_SCOPE_INCOMPLETE');
  const outputs:NodeOutputs={};
  for(const [i,id]of ids.entries()){
   const b=boards.find((value:any)=>value.segment_id===id),panel=b?.panels?.[0];
   if(!panel)throw new Error('SOP_F1_REGISTERED_FIRST_PANEL_MISSING');
   const a=await reader.read(run.project_id,ref(panel.artifact));
   if(!a.source_verified||a.project_id!==run.project_id||!a.mime_type.startsWith('image/'))throw new Error('SOP_F1_PANEL_NOT_ACTUAL_IMAGE');
   const suffix=i===0?'':`:${id}`;
   for(const slot of ['first_frame','first_panel'])outputs[slot+suffix]={bytes:a.bytes,mime:a.mime_type,metadata:{...metadata,segment_id:id,accepted_panel_ref:a.ref}};
  }
  await fresh();return outputs;
 }
 const videos=new Map<string,{video:LoadedArtifact;contract:any}>();
 for(const s of sources.filter(s=>s.stage==='V1'&&(s.slot==='segment_contract'||s.slot.startsWith('segment_contract:')))){
  const c=json(s.artifact),id=String(c.segment_id??c.id),video=required('V1',s.slot==='segment_contract'?'video':`video:${s.slot.slice('segment_contract:'.length)}`);
  if(!ids.includes(id)||videos.has(id)||video.ref.sha256!==c.video_sha256||!video.mime_type.startsWith('video/'))throw new Error('SOP_MEDIA_V1_BINDING_INVALID');
  videos.set(id,{video,contract:c});
 }
 if(videos.size!==ids.length||ids.some(id=>!videos.has(id)))throw new Error('SOP_MEDIA_V1_FULL_SCOPE_REQUIRED');
 if(stage==='C1'){
  const boundaries=ids.slice(0,-1).map((id,i)=>({left:videos.get(id)!.video.ref,right:videos.get(ids[i+1]!)!.video.ref,left_end_sec:videos.get(id)!.contract.duration_sec,right_start_sec:0}));
  await fresh();return{document:document({schema:'drama-sop-boundaries-v1',boundaries})};
 }
 if(stage!=='E1')throw new PlatformError('ADAPTER_UNAVAILABLE','此媒体stage producer未实现','不得以工具调用成功代表阶段完成。',503);
 required('C1','boundary_contract');
 const delivery=videos.get(ids[0]!)!.contract.delivery;
 const audioMode=videos.get(ids[0]!)!.contract.audio_mode;
 if(!['h3_native','original_audio'].includes(audioMode)||ids.some(id=>videos.get(id)!.contract.audio_mode!==audioMode))throw new Error('SOP_EPISODE_AUDIO_ROUTE_MISMATCH');
 if(!delivery||!Number.isFinite(delivery.fps)||delivery.fps<=0||delivery.resize_policy==='stretch'||ids.some(id=>snapshotHash(videos.get(id)!.contract.delivery)!==snapshotHash(delivery)))throw new Error('SOP_EPISODE_FROZEN_GEOMETRY_MISMATCH');
 const sum=planned.reduce((n,s)=>n+Number(s.duration_sec),0),requested=node.params.episode_duration_sec;
 const duration=requested===undefined?sum:Number(requested);
 if(!Number.isFinite(duration)||duration<=0||!Number.isFinite(sum)||duration>sum+1/delivery.fps||sum-duration>1/delivery.fps+0.001)throw new Error('SOP_EPISODE_TRIM_EXCEEDS_FROZEN_FRAME');
 const spec=deriveEpisodeSpec(planned,{output_width:delivery.output_width,output_height:delivery.output_height,fps:delivery.fps},audioMode,duration);
 const dir=mkdtempSync(join(tmpdir(),'acp-sop-episode-'));
 try{
  const inputPaths:string[]=[];
  for(const [i,id]of ids.entries()){
   const path=join(dir,`segment-${i}.mp4`),a=videos.get(id)!.video;writeFileSync(path,a.bytes);
   const probe=await ffprobe(path);
   if(!probe.playable||probe.kind!=='video'||!probe.channels||probe.width!==delivery.output_width||probe.height!==delivery.output_height||probe.fps===null||Math.abs(probe.fps-delivery.fps)>0.01)throw new Error('SOP_EPISODE_REAL_INPUT_GEOMETRY_OR_AUDIO_INVALID');
   if(decodedVideoFrames(path)!==Math.round(Number(planned[i].duration_sec)*delivery.fps))throw new Error('SOP_EPISODE_INPUT_FRAME_COUNT_MISMATCH');
   inputPaths.push(path);
  }
  const target=join(dir,'episode.mp4');
  let edit:DramaEpisodeEdit|undefined;
  if(node.params.episode_edit===DRAMA_EPISODE_EDIT_SCHEMA){
   // The edit (contract drama-episode-edit.ts): same segments, same frames, same length; transitions, fades, subtitles and loudness in place. The last segment gives
   // the frame the plain join trims, so the closing fade ends on the last delivered frame.
   const last=ids.length-1,segments=ids.map((id,i)=>({id,scene_id:String(planned[i].scene_id??''),frames:Math.round(Number(planned[i].duration_sec)*delivery.fps)-(i===last?spec.trim_frames:0),
    dialogue:(Array.isArray(planned[i].dialogue)?planned[i].dialogue as any[]:[]).map(d=>({speaker:String(d?.speaker??''),text:String(d?.text??''),start_sec:Number(d?.start_sec),end_sec:Number(d?.end_sec)}))}));
   await fresh();
   edit=await renderEditedEpisode({dir,input_paths:inputPaths,segments,fps:delivery.fps,width:delivery.output_width,height:delivery.output_height,planning_sha256:required('P1','segments').ref.sha256,target,fresh});
  }else{
   const filters=ids.flatMap((_id,i)=>[`[${i}:v:0]trim=end_frame=${Math.round(Number(planned[i].duration_sec)*delivery.fps)},setpts=PTS-STARTPTS[v${i}]`,`[${i}:a:0]atrim=duration=${Number(planned[i].duration_sec)},asetpts=PTS-STARTPTS[a${i}]`]);
   filters.push(ids.map((_id,i)=>`[v${i}][a${i}]`).join('')+`concat=n=${ids.length}:v=1:a=1[v][a]`);
   await fresh();
   await ffmpeg(['-v','error','-xerror',...inputPaths.flatMap(path=>['-i',path]),'-filter_complex',filters.join(';'),'-t',String(duration),'-frames:v',String(spec.delivery_frames),'-map','[v]','-map','[a]','-c:v','libx264','-crf','18','-pix_fmt','yuv420p','-c:a','aac','-b:a','192k','-movflags','+faststart',target],{timeoutMs:300000});
  }
  const bytes=readFileSync(target),probe=await ffprobe(target);
  if(!probe.playable||probe.duration_sec===null||Math.abs(probe.duration_sec-duration)>1/delivery.fps+0.01)throw new Error('SOP_EPISODE_ACTUAL_DURATION_INVALID');
  if(!probe.channels||decodedVideoFrames(target)!==spec.delivery_frames)throw new Error('SOP_EPISODE_ACTUAL_FRAMES_OR_AUDIO_INVALID');
  await fresh();
  return{episode:{bytes,mime:'video/mp4',metadata},document:document({schema:'drama-sop-episode-v1',episode_sha256:createHash('sha256').update(bytes).digest('hex'),duration_sec:duration,delivery,delivery_frames:spec.delivery_frames,segment_refs:ids.map(id=>({segment_id:id,artifact:videos.get(id)!.video.ref})),audio_mode:audioMode,...(edit?{edit}:{})})};
 }finally{const actual=resolve(dir);if(actual.startsWith(resolve(tmpdir())+sep))rmSync(actual,{recursive:true,force:true});}
}
