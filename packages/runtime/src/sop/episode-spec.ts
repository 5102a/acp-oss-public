import {execFileSync}from'node:child_process';
import {createHash}from'node:crypto';
import type{DatabaseSync}from'node:sqlite';
import{SopSegmentsDocument,SopStageProducerConfig}from'@acp/contract';
import{snapshotHash}from'../execution/json-snapshot.ts';
import{SqliteSopExecutionRepository}from'./execution-bridge.ts';
import type{LoadedArtifact}from'./service.ts';
import type{SopCasReader}from'./source-reader.ts';
type Ref=LoadedArtifact['ref'];
export type EpisodeSpec={delivery:{output_width:number;output_height:number;fps:number};duration_sec:number;delivery_frames:number;source_frames:number;trim_frames:number;audio_mode:string};
export function deriveEpisodeSpec(planned:{duration_sec:number;delivery?:unknown;audio_mode?:string}[],delivery:EpisodeSpec['delivery'],audioMode:string,requested?:number):EpisodeSpec{
 const fail=()=>{throw Error('SOP_EPISODE_FROZEN_TARGET_INVALID');};
 if(!planned.length||!Number.isSafeInteger(delivery.output_width)||!Number.isSafeInteger(delivery.output_height)||delivery.output_width<=0||delivery.output_height<=0||!Number.isFinite(delivery.fps)||delivery.fps<=0||!['h3_native','original_audio','silent'].includes(audioMode))fail();
 let sourceFrames=0;for(const s of planned){const frames=s.duration_sec*delivery.fps;if(!Number.isSafeInteger(Math.round(frames))||Math.abs(frames-Math.round(frames))>1e-8||frames<=0||s.delivery&&snapshotHash({output_width:(s.delivery as any).output_width,output_height:(s.delivery as any).output_height,fps:(s.delivery as any).fps})!==snapshotHash(delivery)||s.audio_mode&&s.audio_mode!==audioMode)fail();sourceFrames+=Math.round(frames);}
 if(!Number.isSafeInteger(sourceFrames))fail();
 const duration=requested??sourceFrames/delivery.fps,targetFrames=duration*delivery.fps;
 if(!Number.isFinite(duration)||duration<=0||!Number.isSafeInteger(Math.round(targetFrames))||Math.abs(targetFrames-Math.round(targetFrames))>1e-8||sourceFrames-Math.round(targetFrames)<0||sourceFrames-Math.round(targetFrames)>1)fail();
 return{delivery:{...delivery},duration_sec:Math.round(targetFrames)/delivery.fps,delivery_frames:Math.round(targetFrames),source_frames:sourceFrames,trim_frames:sourceFrames-Math.round(targetFrames),audio_mode:audioMode};
}
export function decodedVideoFrames(path:string):number{
 const data=JSON.parse(execFileSync('ffprobe',['-v','error','-count_frames','-select_streams','v:0','-show_entries','stream=nb_read_frames','-of','json',path],{windowsHide:true,timeout:120000,killSignal:'SIGKILL',maxBuffer:65536,encoding:'utf8'}));
 const n=Number(data.streams?.[0]?.nb_read_frames);if(data.streams?.length!==1||!Number.isSafeInteger(n)||n<=0)throw Error('SOP_EPISODE_DECODED_FRAME_COUNT_UNAVAILABLE');return n;
}
type Proof={project_id:string;run_id:string;planning_ref:Ref;episode_ref:Ref;contract_ref:Ref;spec:EpisodeSpec};
const proofs=new WeakMap<object,Proof>();
/** Only actual owned DB/profile/CAS facts can issue this private target. No
 * caller-provided target, metadata or approval argument can mint a brand. */
export function issueOwnedEpisodeSpec(a:LoadedArtifact&{author_verified?:boolean},db:DatabaseSync,cas:SopCasReader):void{
 if(a.author_verified!==true||!a.source_verified)return;
 try{
  const d=cas.getMaterialV2(a.ref.material_id),receipt=db.prepare('SELECT * FROM drama_sop_producer_receipts WHERE node_run_id=?').get(String(d.metadata_json.node_run_id??''));
  if(!receipt||receipt.stage!=='E1'||receipt.project_id!==a.project_id||receipt.code_id!=='acp:sop-stage-producer:v1')return;
  const repo=new SqliteSopExecutionRepository(db),e=repo.get(a.project_id,String(receipt.execution_id)),mapping=e.profile.outputs.find(o=>o.slot==='episode_contract'),media=e.profile.outputs.find(o=>o.slot==='episode');
  if(e.stage!=='E1'||!mapping||!media||mapping.node_id!==media.node_id||d.metadata_json.output_port!==mapping.port)return;
  const entry=e.jobs.find(j=>j.node_id===mapping.node_id),row=entry?.job_id?db.prepare('SELECT * FROM graph_jobs WHERE job_id=?').get(entry.job_id):undefined;
  if(!entry||!row||row.status!=='succeeded'||receipt.graph_job_id!==row.job_id)return;
  const job={job_id:String(row.job_id),project_id:String(row.project_id),node_id:String(row.node_id),status:String(row.status),run_ids:JSON.parse(String(row.run_ids_json)),outputs:JSON.parse(String(row.outputs_json))}as Parameters<typeof repo.verifyJob>[2];repo.verifyJob(e,entry,job);repo.verifyOutput(e,entry,job,mapping.port,d);
  if(JSON.parse(String(receipt.materials_json))[mapping.port]!==a.ref.material_id||JSON.parse(String(receipt.output_sha256_json))[mapping.port]!==a.ref.sha256)return;
  const graphRow=db.prepare('SELECT graph_json FROM graph_revisions WHERE project_id=? AND revision=?').get(a.project_id,e.profile.graph_revision);if(!graphRow)return;const graph=JSON.parse(String(graphRow.graph_json));if(snapshotHash(graph)!==e.profile.graph_sha256)return;
  const node=graph.nodes.find((n:any)=>n.id===mapping.node_id);if(!node||node.kind!=='tool'||node.params.type_id!=='tool.sop.stage_producer'||node.params.stage!=='E1')return;
  const config=SopStageProducerConfig.parse({stage:'E1',render_config:node.params.render_config,episode_duration_sec:node.params.episode_duration_sec});if(!config.render_config)return;
  const parents=JSON.parse(String(receipt.parents_json)),p1=parents.filter((p:any)=>p.stage==='P1'&&p.slot==='segments');if(p1.length!==1||snapshotHash(JSON.parse(String(receipt.parent_seals_json)))!==snapshotHash(e.parent_seals))return;
  const read=(ref:Ref)=>{const descriptor=cas.getMaterialV2(ref.material_id),actual=cas.readMaterialV2Bytes(ref.material_id);if(descriptor.project_id!==a.project_id||descriptor.sha256!==ref.sha256||descriptor.size_bytes!==actual.bytes.length||(descriptor.metadata_json.production_artifact_revision??descriptor.metadata_json.artifact_revision??descriptor.metadata_json.revision??1)!==ref.revision||createHash('sha256').update(actual.bytes).digest('hex')!==ref.sha256)throw Error('SOP_EPISODE_SOURCE_CAS_MISMATCH');return{descriptor,bytes:actual.bytes};};
  if(!read(a.ref).bytes.equals(a.bytes))return;
  const planning=SopSegmentsDocument.parse(JSON.parse(read(p1[0].artifact).bytes.toString('utf8'))),spec=deriveEpisodeSpec(planning.segments,config.render_config.delivery,config.render_config.audio_mode,config.episode_duration_sec);
  const episodeId=job.outputs[media.port];if(!episodeId)return;const episode=cas.getMaterialV2(episodeId),episodeRef={material_id:episodeId,revision:Number(episode.metadata_json.production_artifact_revision??episode.metadata_json.artifact_revision??episode.metadata_json.revision??1),sha256:episode.sha256};repo.verifyOutput(e,entry,job,media.port,episode);read(episodeRef);
  proofs.set(a,{project_id:a.project_id,run_id:e.sop_run_id,planning_ref:p1[0].artifact,episode_ref:episodeRef,contract_ref:{...a.ref},spec});
 }catch{/* Missing/changed source proof never grants a target or acceptance. */}
}
export function trustedEpisodeSpec(a:LoadedArtifact,scope:{project_id:string;run_id:string;planning_ref:Ref;episode_ref:Ref}):EpisodeSpec|undefined{
 const p=proofs.get(a);if(!p||snapshotHash({project_id:p.project_id,run_id:p.run_id,planning_ref:p.planning_ref,episode_ref:p.episode_ref})!==snapshotHash(scope)||snapshotHash(a.ref)!==snapshotHash(p.contract_ref)||createHash('sha256').update(a.bytes).digest('hex')!==a.ref.sha256)return;return{...p.spec,delivery:{...p.spec.delivery}};
}
