/** Shared read-only frozen audio identity of a song version: the native Comfy YuE2 cloud source and the derived master made from it.
 * Versions of the deleted music routes (Music 3, T8, normal YuE2, MuLaCover; deleted 2026-11-07) stay readable but are never re-verified. */
import {createHash} from 'node:crypto';
import {NativeAudioSource,PlatformError} from '@acp/contract';
import type {RuntimeService} from '../store.ts';
import {collectNativeComfyYuE2SongVersionProof,isNativeComfyYuE2Job} from './native-comfy-yue2-source-proof.ts';
import {isDerivedMasterJob,resolveDerivedMasterJobProof} from './music-derived-master-proof.ts';
import {rejectRetiredMusicVersion} from './generation-retirement.ts';
import type {LyricsDocument,SongVersion} from '@acp/contract';
/** Lyrics the strong source re-derived from its own frozen original request (null when the proof has none). */
const requestLyrics=(proof:unknown):LyricsDocument|null=>{const lyrics=proof&&typeof proof==='object'?(proof as {lyrics?:unknown}).lyrics:undefined;return lyrics&&typeof lyrics==='object'?lyrics as LyricsDocument:null;};
function fail(message:string):never{throw new PlatformError('GRAPH_CONFLICT',message,'核冻结版本、原Job、原来源CAS与真实lineage；不补造来源或重发模型。',409);}
function read(runtime:RuntimeService,project:string,id:string,hash:string){
 const material=runtime.getMaterialV2(id),content=runtime.readMaterialV2Bytes(id);
 if((material.project_id!==project&&material.project_id!==null)||material.sha256!==hash||material.size_bytes!==content.bytes.length||createHash('sha256').update(content.bytes).digest('hex')!==hash)fail('冻结原音CAS字节/SHA/项目归属不符');
 return{material,...content};
}
/** Synchronous entry: both live sources need the asynchronous full re-verification, every other source belongs to a deleted route. */
export function resolveFrozenSongAudioProof(runtime:RuntimeService,_songId:string,_versionId:string,jobId:string,_options:{productionPlanId?:string|null;requireNativeSource?:boolean}={}):Awaited<ReturnType<typeof resolveFrozenSongAudioProofAsync>>{
 if(isNativeComfyYuE2Job(runtime,jobId))fail('原生Comfy来源需要异步完整CPU/CAS重验入口');
 if(isDerivedMasterJob(runtime,jobId))fail('派生母带必须使用异步完整重验入口（父原生强来源证明、派生链与母带响度重测）');
 return rejectRetiredMusicVersion();
}
export async function resolveFrozenSongAudioProofAsync(runtime:RuntimeService,songId:string,versionId:string,jobId:string,options:{productionPlanId?:string|null;requireNativeSource?:boolean}={}){
 if(isDerivedMasterJob(runtime,jobId))return resolveDerivedMasterJobProof(runtime,songId,versionId,jobId,options);
 if(!isNativeComfyYuE2Job(runtime,jobId))return rejectRetiredMusicVersion();
 if(options.productionPlanId!==undefined&&options.productionPlanId!==null)fail('原生Comfy强来源必须使用null Plan');
 const proof=await collectNativeComfyYuE2SongVersionProof(runtime,songId,versionId,jobId),source=NativeAudioSource.parse(proof.source),audio=proof.audio;
 if(options.requireNativeSource&&runtime.getProject(proof.frozen.project_id).status!=='active')fail('复核项目已停用');
 return{frozen:proof.frozen,owned:proof.view,audio,content:read(runtime,proof.frozen.project_id,audio.material_id,audio.sha256),source,request_lyrics:requestLyrics(proof)};
}

/** The unique original GraphJob whose single run produced the version's only `audio` asset (one lineage row). */
export function versionAudioJob(runtime:RuntimeService,version:SongVersion){
 const audios=version.assets.filter(asset=>asset.role==='audio');if(audios.length!==1)fail('强来源证明需要版本唯一的audio资产');
 const audio={material_id:audios[0]!.material_id,sha256:audios[0]!.sha256},db=runtime.getStore().db,rows=db.prepare('SELECT produced_by FROM material_lineages WHERE material_id=?').all(audio.material_id);
 if(rows.length!==1||typeof rows[0]!.produced_by!=='string')fail('强来源证明需要audio唯一lineage与原运行');
 const run=String(rows[0]!.produced_by),jobs=db.prepare('SELECT job_id,run_ids_json FROM graph_jobs WHERE project_id=?').all(version.project_id).filter(row=>{try{const ids=JSON.parse(String(row.run_ids_json));return Array.isArray(ids)&&ids.length===1&&ids[0]===run;}catch{return false;}});
 if(jobs.length!==1)fail('强来源证明缺少唯一原Job');
 return{jobId:String(jobs[0]!.job_id),runId:run,audio};
}
function strongSource<T extends {source?:ReturnType<typeof NativeAudioSource.parse>;audio:{material_id:string;sha256:string}}>(proof:T,located:ReturnType<typeof versionAudioJob>){
 if(!proof.source||proof.source.kind!=='comfy_native_yue2_cloud_generate')fail('版本音频不是现有强原音证明的原生来源');
 if(proof.audio.material_id!==located.audio.material_id||proof.audio.sha256!==located.audio.sha256)fail('强原音证明的音频不是该版本audio');
 return{...proof,source:proof.source!,job_id:located.jobId};
}
/** Existing strong-source proof of a native version. The sync entry refuses async-only sources with the existing "需异步" error. */
export function resolveVersionStrongSource(runtime:RuntimeService,version:SongVersion){const located=versionAudioJob(runtime,version);return strongSource(resolveFrozenSongAudioProof(runtime,version.song_id,version.version_id,located.jobId,{requireNativeSource:true}),located);}
export async function resolveVersionStrongSourceAsync(runtime:RuntimeService,version:SongVersion){const located=versionAudioJob(runtime,version);return strongSource(await resolveFrozenSongAudioProofAsync(runtime,version.song_id,version.version_id,located.jobId,{requireNativeSource:true}),located);}

/** Share rule code across retained synchronous legacy APIs and async proof APIs.
 * Each async step executes now; there is no validated-result cache. */
export function* audioProofStep<T>(asyncMode:boolean,sync:()=>T,async:()=>Promise<T>):Generator<Promise<unknown>,T,unknown>{return asyncMode?(yield async()) as T:sync();}
export function runAudioProofSync<T>(steps:Generator<Promise<unknown>,T,unknown>):T{const result=steps.next();if(!result.done)fail('此来源要求异步重验');return result.value;}
export async function runAudioProofAsync<T>(steps:Generator<Promise<unknown>,T,unknown>):Promise<T>{let result=steps.next();while(!result.done)result=steps.next(await result.value);return result.value;}
