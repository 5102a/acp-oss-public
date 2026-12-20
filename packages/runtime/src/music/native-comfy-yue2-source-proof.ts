/** Narrow, CPU-only proof of the already executed native Comfy YuE2 13-node protocol.
 * Never dispatches, rewrites a historical receipt, invents T8 artifacts, or grants a license.
 * The API archive was registered AFTER execution and is honestly marked post-hoc. */
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {NativeComfyPosthocArchive, LyricsDocument,NativeComfySourceAdmission,SongAssetReference,PlatformError,type SongMaterialIdentity} from '@acp/contract';
import {normalizeCanonicalGraphNode} from '@acp/sdk/node-config-compat';
import {inspectFlac} from '@acp/adapter-comfyui';
import type {RuntimeService} from '../store.ts';
import {WorkflowService} from '../workflows/workflow-service.ts';
import {ProviderTaskReceipts} from '../execution/provider-task-receipts.ts';
import {assertRunningHubFrozenRequest} from '../execution/workflow-runner-cloud.ts';
import {sortedKeyJson as canonical} from '../execution/json-snapshot.ts';
import {decodePcm16} from './native-audio-windows.ts';
import {SongService} from './song-service.ts';
import {readSimpleMusicCandidateInput,simpleMusicCandidateRequest} from './simple-candidate-input.ts';
import {OFFICIAL_YUE2_PIN,OFFICIAL_YUE2_PROMPT_SHA256} from './official-yue2.ts';
import { collectInstrumentalSource } from './instrumental-source-proof.ts';

const sha=(v:Buffer|string)=>createHash('sha256').update(v).digest('hex');
const json=(v:unknown)=>JSON.parse(String(v));
const equal=(a:unknown,b:unknown,why:string)=>assert(isDeepStrictEqual(a,b),why);
export const NATIVE_COMFY_PROMPT_SHA256='399d3f6d18b862b7848e7ae33fb90f328f143b191c86d36b8ceb5b2e08923634';
export const NATIVE_COMFY_CHECKPOINT_SHA256='33765adbf9813c9a50318218760b2fd819a319862460a04884607581961c6fee';
export const NATIVE_COMFY_FUNC_SHA256='0ecef8aa08ac5b4115a41cb8cf80e4f421e6f75088f072823b2c8c5fac5337cb';
export const libraryPins={international:{cloud:process.env.ACP_YUE2_INTL_CLOUD_ID?.trim()||'',doc:'7a7990d1e5993a7fe166fad2742849faa222145440b23bdd28b84d831310ec0a'},cn:{cloud:process.env.ACP_YUE2_CN_CLOUD_ID?.trim()||'',doc:'d6176091a6fc86baaf184b82f081eddb139af78b787d42b65580fbc8acf8a8df'}} as const;
export const NATIVE_COMFY_PROMPT_SHA256S=[NATIVE_COMFY_PROMPT_SHA256,OFFICIAL_YUE2_PROMPT_SHA256] as const;
export const NATIVE_COMFY_CLOUD_IDS=[...Object.values(libraryPins).map(pin=>pin.cloud),OFFICIAL_YUE2_PIN.cloud].filter(Boolean) as readonly string[];
function fail():never{throw new PlatformError('GRAPH_CONFLICT','原生Comfy来源的原Job/图/请求/歌词/三CAS闭包重验失败','保留真实原Task与原始材料；不得补造native17、许可或审查通过。',409);}
function read(runtime:RuntimeService,project:string|null,ref:SongMaterialIdentity){
 const material=runtime.getMaterialV2(ref.material_id),content=runtime.readMaterialV2Bytes(ref.material_id);
 assert(material.project_id===project&&material.sha256===ref.sha256&&material.size_bytes===content.bytes.length&&sha(content.bytes)===ref.sha256);
 return{material,...content};
}
/** Identification is only dispatch routing, not admission. All evidence is re-derived below. */
export function isNativeComfyYuE2Job(runtime:RuntimeService,jobId:string){
 try{const job=runtime.getStore().db.prepare('SELECT run_ids_json FROM graph_jobs WHERE job_id=?').get(jobId);const ids=json(job?.run_ids_json);if(ids.length!==1)return false;const p=new ProviderTaskReceipts(runtime.getStore()).get(ids[0]);return p?.provider==='runninghub'&&(json(p.receipt_json)?.inline_graph_ref?.kind==='music_instrumental'||NATIVE_COMFY_PROMPT_SHA256S.includes(json(p.receipt_json)?.provider_prompt_sha256));}catch{return false;}
}
const auditedRoleSpec={audio:{node:'10',mime:'audio/flac',asset:'audio'},abc:{node:'11',mime:'text/plain',asset:'abc'},load_observation:{node:'13',mime:'application/json',asset:'config'}} as const;
/** No provider or media model calls. The full original PCM is decoded at its OWN format; no duration crop or rate change. */
export async function collectNativeComfyYuE2JobProof(runtime:RuntimeService,songId:string,jobId:string,evidence:SongMaterialIdentity){
 try{const row=runtime.getStore().db.prepare('SELECT run_ids_json FROM graph_jobs WHERE job_id=?').get(jobId);return new SongService(runtime).get(songId).brief.kind==='instrumental'?await collectInstrumentalSource(runtime,songId,jobId,evidence):await collect(runtime,songId,jobId,evidence);}catch(error){if(error instanceof PlatformError)throw error;fail();}
}
async function collect(runtime:RuntimeService,songId:string,jobId:string,evidence:SongMaterialIdentity){
 const song=new SongService(runtime).get(songId),project=song.project_id,db=runtime.getStore().db;
 // Archive preserves source evidence; callers that write or invoke a model keep their own active-project guard.
 assert(['active','archived'].includes(runtime.getProject(project).status));
 // This bridge is deliberately one-Song-per-Project. The original generic Job has no SongID field;
 // bind the only registered Song structurally, never infer identity from a title or filename.
 const projectSongs=new SongService(runtime).list(project);assert(projectSongs.length===1&&projectSongs[0]!.song_id===songId);
 const job=db.prepare('SELECT * FROM graph_jobs WHERE job_id=?').get(jobId);assert(job&&job.project_id===project&&job.status==='succeeded');const ids=json(job.run_ids_json);assert(Array.isArray(ids)&&ids.length===1);const runId=ids[0];
 const run=db.prepare('SELECT * FROM graph_node_runs WHERE node_run_id=?').get(runId);assert(run&&run.project_id===project&&run.status==='succeeded');
 const provider=new ProviderTaskReceipts(runtime.getStore()).get(runId);assert(provider&&provider.provider==='runninghub'&&provider.state==='succeeded'&&provider.external_task_id);
 const receipt=json(provider.receipt_json);assert(!receipt.native_music&&!receipt.original_execution&&NATIVE_COMFY_PROMPT_SHA256S.includes(receipt.provider_prompt_sha256));
 const official=receipt.provider_prompt_sha256===OFFICIAL_YUE2_PROMPT_SHA256;
 const roleSpec=official?{audio:auditedRoleSpec.audio,abc:auditedRoleSpec.abc}:auditedRoleSpec;
 const artifactCount=official?2:3,inputCount=official?32:34;
 const region=receipt.runninghub_site?.region as keyof typeof libraryPins,pin=official?(region==='cn'?OFFICIAL_YUE2_PIN:null):libraryPins[region];assert(pin&&pin.cloud&&receipt.runninghub_workflow_id===pin.cloud&&receipt.instance_type==='plus');
 equal(receipt.runninghub_site,{region,origin:region==='cn'?'https://www.runninghub.cn':'https://www.runninghub.ai',upload_origin:region==='cn'?'https://www.runninghub.cn':'https://www.runninghub.ai'},'site');
 const library=new WorkflowService(runtime.getStore()).getWorkflow(project,provider.workflow_id,provider.workflow_revision);
 assert(library.doc.execution_mode!=='adoption_only'&&sha(canonical(library.doc))===pin.doc);
 assertRunningHubFrozenRequest(receipt,provider.request_hash,provider.workflow_id,provider.workflow_revision);
 const archive=read(runtime,project,evidence);assert(archive.mime==='application/json'&&archive.bytes.length<256*1024);
 const parsed=NativeComfyPosthocArchive.parse(json(archive.bytes.toString('utf8'))),api=parsed.api_prompt as Record<string,any>;
 assert(sha(JSON.stringify(api))===receipt.provider_prompt_sha256&&(official||sha(api['2']?.inputs?.FUNC??'')===NATIVE_COMFY_FUNC_SHA256));
 const revision=runtime.getStore().getGraphRevision(project,Number(run.graph_revision));assert(revision);
 const rawNode=json(revision.graph_json).nodes.find((n:any)=>n.id===run.node_id);assert(rawNode);
 const node=normalizeCanonicalGraphNode(rawNode),params={...node.params};delete params.selected_result_material_id;
 assert(sha(JSON.stringify({...node,params,resolved_subject_version:null}))===run.node_hash);
 const cfg=node.params;assert(cfg.type_id==='workflow.new'&&cfg.backend_id==='runninghub'&&cfg.runninghub_region===region&&cfg.runninghub_workflow_id===pin.cloud&&cfg.workflow_id===provider.workflow_id&&cfg.workflow_revision===provider.workflow_revision&&cfg.runninghub_instance_type==='plus');
 equal(cfg.io_schema,library.io_schema,'library IO');
 const inputs=json(run.inputs_json),outputs=json(run.outputs_json),snapshot=json(job.snapshot_json);
 const ordinary=cfg.workbench_music_candidate_input!==undefined,role=ordinary?'music_candidate_input':'creative_dossier';
 assert(Object.keys(inputs).length===1&&typeof inputs[role]==='string'&&(ordinary?(cfg.workbench_music_candidate_input as any).material_id===inputs[role]:cfg.creative_dossier_material_id===inputs[role]));
 equal(snapshot.input_material_ids,inputs,'snapshot inputs');assert(snapshot.node_hash===run.node_hash&&snapshot.graph_revision===run.graph_revision);
 equal(Object.keys(outputs).sort(),Object.keys(roleSpec).sort(),'protocol outputs');assert(new Set(Object.values(outputs)).size===artifactCount);
 const identity=(id:string)=>({material_id:id,sha256:runtime.getMaterialV2(id).sha256});
 const origin=identity(inputs[role]),originProject=runtime.getMaterialV2(origin.material_id).project_id;
 assert(ordinary?originProject===project:originProject===project||originProject===null);
 const originBytes=read(runtime,originProject,origin),dossierDoc=ordinary?null:json(originBytes.bytes.toString('utf8'));
 const candidate=ordinary?simpleMusicCandidateRequest(node,{music_candidate_input:readSimpleMusicCandidateInput(runtime,project,node)!}):null;
 const dossier=ordinary?null:origin;
 if(!ordinary)assert(dossierDoc.title===song.brief.title&&typeof dossierDoc.generation_input?.style==='string'&&typeof dossierDoc.generation_input?.lyrics==='string');
 const fields=receipt.node_info_list as Array<{nodeId:string;fieldName:string;fieldValue:string|number}>;assert(fields.length===inputCount);
 const overrides=cfg.instance_overrides as Record<string,unknown>;assert(overrides&&Object.keys(overrides).length===inputCount);
 const actual=structuredClone(api),expectedFields:any[]=[];const ports=library.io_schema.inputs;assert(ports.length===inputCount);
 for(const port of ports){assert(port.bind.kind==='widget'&&port.required&&!port.advanced&&['scalar.text','scalar.number'].includes(port.type));
  const bind=port.bind as {node_id:number;widget_index:number},ui=(library.doc.nodes as any[]).find(n=>String(n.id)===String(bind.node_id));assert(ui);
  const name=ui.inputs.filter((i:any)=>i.widget)[bind.widget_index]?.widget?.name;assert(typeof name==='string'&&Object.hasOwn(actual[String(bind.node_id)].inputs,name));
  const value=overrides[port.port];assert(typeof value===(port.type==='scalar.number'?'number':'string'));expectedFields.push({nodeId:String(bind.node_id),fieldName:name,fieldValue:value});actual[String(bind.node_id)].inputs[name]=value;
 }
 equal(fields,expectedFields,'actual submitted 34 fields');equal(receipt.workflow_input_files,{},'no uploaded files');
 const a=actual['4'].inputs,m=actual['5'].inputs,k=actual['8'].inputs;
 assert(a.style===m.style&&a.lyrics===m.lyrics&&a.style===(candidate?candidate.input.brief.style:dossierDoc.generation_input.style)&&a.lyrics===(candidate?candidate.input.lyrics:dossierDoc.generation_input.lyrics));
 assert(Number.isSafeInteger(a.seed)&&a.seed>=0&&a.seed===m.seed&&a.seed===k.seed);
 // All nonsemantic settings remain exactly the approved template, not just a few quality labels.
 const variable=new Set(['4:style','4:lyrics','4:seed','5:style','5:lyrics','5:seed','8:seed','10:filename_prefix','11:filename_prefix','13:filename_prefix']);
 for(const f of fields)if(!variable.has(f.nodeId+':'+f.fieldName))equal(f.fieldValue,api[f.nodeId].inputs[f.fieldName],'fixed quality parameter');
 const prefixes=Object.values(roleSpec).map(spec=>actual[spec.node].inputs.filename_prefix);assert(prefixes.every(p=>typeof p==='string'&&/^[A-Za-z0-9_-]{1,180}$/.test(p))&&new Set(prefixes).size===artifactCount);
 const outPorts=library.io_schema.outputs;assert(outPorts.length===artifactCount);
 const contents=Object.fromEntries(Object.entries(roleSpec).map(([role,spec])=>{
  const port=outPorts.find(p=>p.port===role);assert(port&&port.bind.kind==='artifact'&&String(port.bind.node_id)===spec.node&&port.bind.file_index===0&&port.required&&!port.advanced);
  const ref=identity(outputs[role]),content=read(runtime,project,ref),meta=content.material.metadata_json;
  assert(content.mime===spec.mime&&meta.provider==='runninghub'&&meta.external_task_id===provider.external_task_id&&meta.node_run_id===runId&&meta.node_id===run.node_id&&meta.graph_revision===run.graph_revision&&meta.output_port===role&&meta.workflow_id===provider.workflow_id&&meta.workflow_revision===provider.workflow_revision&&meta.runninghub_workflow_id===pin.cloud&&meta.runninghub_node_id===spec.node&&meta.runninghub_file_index===0);
  equal(meta.runninghub_site,receipt.runninghub_site,'output site');
  const artifact=meta.source_artifact as any;assert(artifact&&artifact.node_id===spec.node&&artifact.file_index===0&&artifact.sha256===ref.sha256&&artifact.byte_length===content.bytes.length&&artifact.mime_type===spec.mime);
  const files=receipt.output_files.filter((f:any)=>String(f.nodeId)===spec.node);assert(files.length===1&&files[0].fileUrl===meta.source_url&&artifact.file_url===meta.source_url);
  const filename=new URL(String(meta.source_url)).pathname.split('/').at(-1)!;assert(filename.startsWith(actual[spec.node].inputs.filename_prefix+'_'));
  const lineage=db.prepare('SELECT produced_by,input_bindings,derived_from FROM material_lineages WHERE material_id=?').all(ref.material_id);assert(lineage.length===1&&lineage[0]!.produced_by===runId);equal(json(lineage[0]!.input_bindings),inputs,'input lineage');equal(json(lineage[0]!.derived_from),Object.values(inputs),'derived lineage');
  return[role,{ref,...content}];
 })) as Record<keyof typeof auditedRoleSpec,ReturnType<typeof read>&{ref:SongMaterialIdentity}>;
 assert(receipt.output_files.length===artifactCount);
 const observation=official?null:json(contents.load_observation.bytes.toString('utf8'));
 if(!official){
 assert(observation.schema==='native-yue2-real-picker-fp32-load-observation-v2');
 assert(observation.checkpoint_name==='yue2_3b_bf16.safetensors'&&observation.checkpoint_sha256===NATIVE_COMFY_CHECKPOINT_SHA256&&observation.quant_config===null&&observation.actual_model_compute_dtype==='torch.bfloat16'&&observation.actual_vae_dtype==='torch.float32'&&observation.linked_model_and_clip_source_path_equal_selected_checkpoint===true&&observation.default_checkpoint_loader_vae_used_for_decode===false);
 for(const [name,dtype] of [['actual_clip_parameter_dtypes','torch.bfloat16'],['actual_vae_parameter_dtypes','torch.float32'],['original_checkpoint_vae_floating_tensor_dtypes','torch.float32']]){const counts=observation[name!];assert(counts&&Object.keys(counts).length===1&&Number(counts[dtype!])>0);}
 assert(observation.source_trial_uuid==='4e6ef586-f589-4488-b4f2-236dfa68aa6d'); // static template marker, NOT current Task identity
 }
 const abc=contents.abc.bytes.toString('utf8');assert(abc.length<1024*1024&&/^X:/m.test(abc)&&/^K:/m.test(abc)&&!abc.includes('\0'));
 const audio=contents.audio,info=inspectFlac(audio.bytes);assert(info.sample_rate===48000&&info.channels===2&&info.bits_per_sample===16&&info.total_samples>0);
 const closure=()=>canonical({job:db.prepare('SELECT * FROM graph_jobs WHERE job_id=?').get(jobId),run:db.prepare('SELECT * FROM graph_node_runs WHERE node_run_id=?').get(runId),provider:new ProviderTaskReceipts(runtime.getStore()).get(runId),graph:runtime.getStore().getGraphRevision(project,Number(run.graph_revision)),library:new WorkflowService(runtime.getStore()).getWorkflow(project,provider.workflow_id,provider.workflow_revision),song:new SongService(runtime).get(songId),materials:[evidence,origin,...Object.values(contents).map(c=>c.ref)].map(ref=>{const content=read(runtime,ref.material_id===origin.material_id?originProject:project,ref);return{descriptor:content.material,sha256:sha(content.bytes),lineages:db.prepare('SELECT * FROM material_lineages WHERE material_id=?').all(ref.material_id)};})});
 const before=closure(),pcm=decodePcm16(audio.bytes,info.sample_rate,info.channels);assert(pcm.length===info.total_samples*info.channels);assert(closure()===before,'source changed during complete CPU decode');
 const refs=[origin,evidence],assets=Object.entries(roleSpec).map(([role,spec])=>SongAssetReference.parse({...contents[role as keyof typeof contents].ref,role:spec.asset,label:role,source:'generated',source_refs:[origin]}));
 assets.push(SongAssetReference.parse({...evidence,role:'manifest',label:'native_comfy_source_evidence',source:'derived',source_refs:[origin,...Object.values(contents).map(c=>c.ref)]}));
 const sections:Array<{section_id:string;label:string;lines:Array<{line_id:string;text:string}>}>=[];let n=0;
 for(const text of String(a.lyrics).split('\n')){if(!text.trim())continue;const tag=/^\[([^\]]+)\]$/.exec(text);if(tag)sections.push({section_id:'native-comfy-'+sections.length,label:tag[1]!,lines:[]});else{if(!sections.length)sections.push({section_id:'native-comfy-0',label:'Verse',lines:[]});sections.at(-1)!.lines.push({line_id:'native-comfy-line-'+n++,text});}}
 const lyrics=LyricsDocument.parse({document_id:'native-comfy-'+runId,revision:1,language:candidate?.input.brief.language??'zh-CN',origin:'imported',sections,source_refs:refs});
 const source={kind:'comfy_native_yue2_cloud_generate',provider:'runninghub',job_id:jobId,node_run_id:runId,provider_task_id:provider.external_task_id,runninghub_workflow_id:pin.cloud,region,library_workflow_id:provider.workflow_id,library_revision:provider.workflow_revision,library_doc_sha256:pin.doc,request_sha256:provider.request_hash,provider_request_body_sha256:receipt.provider_request_body_sha256,provider_prompt_sha256:receipt.provider_prompt_sha256,...(official?{protocol:'official-core-v2',implementation_func_sha256:null,checkpoint_sha256:null,model_compute_dtype:null,clip_parameter_dtype:null,vae_dtype:null,checkpoint_name:'yue2_3b_bf16.safetensors',precision_evidence:'not_observed'}:{implementation_func_sha256:NATIVE_COMFY_FUNC_SHA256,checkpoint_sha256:observation.checkpoint_sha256,model_compute_dtype:observation.actual_model_compute_dtype,clip_parameter_dtype:'torch.bfloat16',vae_dtype:observation.actual_vae_dtype}),posthoc_evidence:evidence,dossier,...(ordinary?{candidate_input:origin}:{}),observation_audio:audio.ref,abc:contents.abc.ref,...(official?{}:{load_observation:contents.load_observation.ref}),artifact_count:artifactCount,source_sample_rate:info.sample_rate,source_channels:info.channels,source_bits_per_sample:info.bits_per_sample,source_total_samples:info.total_samples,template_marker_is_task_identity:false,evidence_scope:'posthoc_archive_not_provider_ack',licensing_state:'not_assessed',commercial_release_allowed:null};
 const admission=NativeComfySourceAdmission.parse({admission:'accepted_source_only',source,assets,lyrics,audio:audio.ref,abc:contents.abc.ref,dossier,...(ordinary?{candidate_input:origin}:{}),evidence,source_format:{sample_rate:48000,channels:2,bits_per_sample:16,total_samples:info.total_samples},artistic_accepted:false,lyrics_verified:false,release_accepted:false});
 return{...admission,info,content:audio.bytes,view:{job_id:jobId,node_run_id:runId,plan_only:false,artifacts:Object.entries(contents).map(([role,c])=>({role,material:c.material})),source_refs:{[role]:origin,posthoc_evidence:evidence}}};
}
export async function collectNativeComfyYuE2SongVersionProof(runtime:RuntimeService,songId:string,versionId:string,jobId:string){
 const frozen=new SongService(runtime).getVersion(songId,versionId),evidence=frozen.assets.filter(a=>a.label==='native_comfy_source_evidence');
 if(evidence.length!==1)fail();const proof=await collectNativeComfyYuE2JobProof(runtime,songId,jobId,{material_id:evidence[0]!.material_id,sha256:evidence[0]!.sha256});
 for(const cover of frozen.assets.filter(asset=>asset.role==='cover')){
  const material=runtime.getMaterialV2(cover.material_id);
  assert(material.type_id==='image'&&(material.project_id===null||material.project_id===frozen.project_id));
  assert(read(runtime,material.project_id,cover).mime.startsWith('image/'));
 }
 // A later cover does not change the original audio, score, model evidence or lyrics.
 if(canonical(frozen.assets.filter(asset=>asset.role!=='cover'))!==canonical(proof.assets)||canonical(frozen.lyrics)!==canonical(proof.lyrics))fail();
 return{...proof,frozen};
}
