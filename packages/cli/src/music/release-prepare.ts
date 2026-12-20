import {lyricsAlignmentLineFinalOk} from '@acp/contract/music';
import { machineConfig } from '../machine-config.ts';
/** `acp music-eval release-prepare`: from a human-finalized derived-master song to a preflight-checked release folder.
 *
 * Plan W5 / spec W0 sections 5-6. It replaces two hand-written JSON hand-offs:
 *  (i)  the production-archive request (music_production_archive.py), and
 *  (ii) the release manifest's `acp_binding` block plus the audio references.
 * Everything is derived from the Runtime (song, finalization, versions, materials) and the finish run's finish.json.
 * Free and local: no provider call, no platform submission. The Runtime is only read (plus the existing page status
 * push done by the release preflight). A song that is not finalized by a human is refused, never "prepared anyway". */
import {createHash} from 'node:crypto';
import {copyFileSync,cpSync,existsSync,mkdirSync,readFileSync,readdirSync,renameSync,rmSync,writeFileSync,constants} from 'node:fs';
import {basename,dirname,extname,isAbsolute,join,relative,resolve,sep} from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';
import {tmpdir} from 'node:os';
import type {HttpCreativePlatformApi} from '@acp/sdk/client';
import type {MusicApi,SongApi} from '@acp/sdk/music';
import {inspectRevisionParentPlan} from '@acp/runtime/music-tools';
import {LYRICS_ALIGN_METHOD,LYRICS_ALIGN_DRAFT_METHOD} from '@acp/runtime/lyrics-tools';
import {AUTO_ALIGNMENT_BASIS,PREHUMAN_TARGET_KIND,latestPrehumanAttempt,sungLineKey} from './lyrics-align.ts';
import {readMusicReleasePolicy,strategyApplies,strategySnapshot,newSongDistributionPlan,type MusicReleasePolicy} from './release-strategy.ts';

type FileRef={path:string;sha256:string};
type Ref={material_id:string;sha256:string};
export const RELEASE_PREPARE_SCHEMA='music-release-prepare-v1';
const FINISH_STEPS_SCHEMA='music-finish-steps-v2';
const SLUG=/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;
const EXT_BY_MIME:Record<string,string>={'audio/flac':'.flac','audio/x-flac':'.flac','audio/wav':'.wav','audio/x-wav':'.wav','audio/wave':'.wav','audio/mpeg':'.mp3'};

class Refusal extends Error{constructor(readonly missing:string,message:string){super(message);}}
const refuse=(missing:string,message:string):never=>{throw new Refusal(missing,message);};
const sha256Bytes=(bytes:Buffer|string)=>createHash('sha256').update(bytes).digest('hex');
const fileSha=(path:string)=>sha256Bytes(readFileSync(path));
const isSha=(v:unknown):v is string=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const text=(v:unknown)=>typeof v==='string'&&v.trim()?v.trim():undefined;
const posix=(p:string)=>p.split(sep).join('/');
const clone=<T>(v:T):T=>JSON.parse(JSON.stringify(v));
const stripBom=(s:string)=>s.charCodeAt(0)===0xFEFF?s.slice(1):s;

/** The Runtime calls of release preparation (reads, plus the Runtime's read-only native source proof): a typed subset of the SDK client. */
export type ReleasePrepareApi=Pick<HttpCreativePlatformApi,'getMaterialV2'|'downloadMaterial'|'getNodeRun'|'getGraph'|'listProjectGraphJobs'>
  &{songs:Pick<SongApi,'get'|'version'>;music:Pick<MusicApi,'releaseChoices'|'pipelineSong'|'admitNativeComfySource'>};
/** The bytes of a material (the Runtime's own download route). */
const download=async(api:Pick<ReleasePrepareApi,'downloadMaterial'>,materialId:string):Promise<Buffer>=>Buffer.from((await api.downloadMaterial(materialId)).bytes);

export interface ReleasePrepareDeps{
  releasePolicy?:MusicReleasePolicy|null;
  api:ReleasePrepareApi;
  /** The local production-archive tool (python). `{verify_archive}` re-verifies an existing archive. */
  python(sub:'production-archive',input:unknown):{refused:boolean;result:any};
  /** Read-only release preflight; the real one also pushes release:<slug> to the pipeline page. */
  preflight(input:{song_slug:string;releases_dir:string;db_path?:string;materials_root?:string}):Promise<any>;
  /** score.abc of a plan bundle (only used for historical versions that are not part of the finish run). */
  scoreFromBundle?(bytes:Buffer):Buffer|undefined;
  releasesDir:string;
  now?():string;
  /** Cover image probe / lanczos resize (default: ffprobe / ffmpeg). Injected by tests. */
  image?:{probe(path:string):{width:number;height:number};resize(src:string,dest:string,size:number):void};
  /** Optional local standing rights statement path (default from ACP_STANDING_RIGHTS_PATH or runtime-data/evidence/standing-statements.json); null disables it. */
  standingStatementPath?:string|null;
  /** `publish_cli apply-profile --song <slug> --write`: brings the long-term release profile (four platforms, non-exclusive, WORLD, standard rights) into a new-song manifest.
   * The default runs the real publisher CLI; tests inject a fake. Never opens a browser. */
  applyProfile?(input:{slug:string;releases_dir:string}):Promise<{ok:true;report:any}|{ok:false;code:string;message:string}>;
  /** artist_name of the long-term release profile (release-profile.json in the Runtime config folder); null when there is none. Tests inject it. */
  profileArtist?():string|null;
  /** Re-runs the read-only store audit and the evaluation reports in `dir` (a copy of the finish evaluation without them). Tests inject it. */
  reaudit?(dir:string):Promise<void>;
}
export interface ReleasePrepareArgs{song?:string;slug?:string;finishRun?:string;out?:string;dryRun:boolean;dbPath?:string;materialsRoot?:string;
  preparationOnly?:boolean;agentSelection?:string;delegation?:string;
  /** Optional user inputs (fix 2026-10-18): kept only where the manifest has no user value yet. */
  genre?:string;cover?:string;coverProvenance?:string;rightsStatement?:string;
  /** Only for --preparation-only: the intro the agent wrote from the lyrics (never a placeholder). */
  albumIntro?:string}
export interface ReleasePrepareResult{
  schema:typeof RELEASE_PREPARE_SCHEMA;state:'prepared'|'dry_run'|'refused'|'archive_refused'|'preflight_error'|'preparation_only'|'preparation_dry_run';
  song_id:string|null;slug?:string;version_id?:string;candidate?:Ref;dry_run:boolean;missing?:string[];message?:string;
  work_dir?:string;slug_source?:string;
  archive?:{state:string;request_path:string;request:unknown;output_dir:string;archive_path?:string;archive_sha256?:string;detail?:unknown};
  manifest?:{path:string;created:boolean;backup:string|null;changes:string[];needs_user_input:string[];kept_user_values?:string[];written:boolean};
  files?:Record<string,string>;
  /** The evaluation the release uses: the finish run's own, or its re-audit in evaluation-release (see refreshEvaluation). */
  evaluation?:{state:'current'|'reused'|'reaudited';dir:string;master_derivation:string|null};
  preflight?:{ran:boolean;release_ready?:boolean;findings?:unknown;pipeline_push?:unknown;error?:string;state?:string};
  /** The long-term release profile applied to a new-song manifest: state applied (fields filled), unchanged, not_applicable (old package) or failed (message says what to fix). */
  release_profile?:{state:'applied'|'unchanged'|'not_applicable'|'failed';filled?:string[];kept?:unknown[];needs_agent?:unknown[];code?:string;message?:string};
  /** What the optional inputs (genre / cover / rights statement) and the generated production record contributed. */
  inputs?:Record<string,unknown>;production_record?:{state:string;path?:string;sha256?:string;reason?:string};
  next?:string;external_submission:false;
  release_ready?:false;preparation_ready?:boolean;packet?:{path:string;sha256:string};
}

/** Flags -> args. A flag without a value, or a conflicting duplicate, is a refusal rather than a silent default. */
export function releasePrepareArgs(flags:Record<string,string|boolean>):ReleasePrepareArgs{
  const value=(name:string)=>{if(flags[name]===true)refuse(name,`--${name} 需要一个值`);return typeof flags[name]==='string'?text(flags[name]):undefined;};
  if(flags['dry-run']!==undefined&&flags['dry-run']!==true&&flags['dry-run']!=='true')refuse('dry-run','--dry-run 不带值');
  if(flags['preparation-only']!==undefined&&flags['preparation-only']!==true&&flags['preparation-only']!=='true')refuse('preparation-only','--preparation-only 不带值');
  if((flags['agent-selection']!==undefined||flags.delegation!==undefined)&&flags['preparation-only']===undefined)refuse('preparation-only','委托选版仅可用于显式 --preparation-only；不替代真人定稿');
  return {song:value('song'),slug:value('slug'),finishRun:value('finish-run'),out:value('out'),dryRun:flags['dry-run']===true||flags['dry-run']==='true',
    ...(flags['preparation-only']===undefined?{}:{preparationOnly:true,agentSelection:value('agent-selection'),delegation:value('delegation')}),
    dbPath:value('db-path'),materialsRoot:value('materials-root'),genre:value('genre'),cover:value('cover'),coverProvenance:value('cover-provenance'),rightsStatement:value('rights-statement'),albumIntro:value('album-intro')};
}

// ---- version / asset helpers ---------------------------------------------------------------------------------------
const pick=(version:any,role:string,label:string,what=`${role}/${label}`)=>{
  const found=(version?.assets??[]).filter((a:any)=>a.role===role&&a.label===label);
  if(found.length!==1)refuse(`asset_${label}`,`版本 ${version?.version_id} ${found.length?'有多个':'缺少'} ${what} 资产（${role}/${label}）`);
  return found[0];
};
const pickByLabel=(version:any,label:string)=>{
  const found=(version?.assets??[]).filter((a:any)=>a.label===label);
  if(found.length!==1)refuse(`asset_${label}`,`版本 ${version?.version_id} ${found.length?'有多个':'缺少'} ${label} 资产`);
  return found[0];
};
const sameSha=(file:FileRef,asset:any,what:string)=>{if(file.sha256!==asset?.sha256)refuse('finish_run_mismatch',`${what} 的字节摘要与 Runtime 版本资产不一致（本地 ${file.sha256.slice(0,12)}…，Runtime ${String(asset?.sha256).slice(0,12)}…）；该 finish 运行不是这个定稿版本的产物`);};
/** A native YuE2 source has no plan bundle: its original score is the version's own `abc` asset. */
const hasPlanBundle=(version:any)=>(version?.assets??[]).some((a:any)=>a.label==='plan_bundle');
const lyricsText=(doc:any)=>(doc?.sections??[]).map((s:any)=>`[${s.label}]\n${(s.lines??[]).map((l:any)=>l.text).join('\n')}`).join('\n\n');

/** A finish-run file reference: it must exist and its bytes must hash to what finish recorded. */
function checkedFile(ref:any,what:string):FileRef{
  if(!ref||typeof ref.path!=='string'||!isSha(ref.sha256))refuse('finish_run',`finish.json 的 ${what} 缺少 {path,sha256}`);
  const path=resolve(ref.path);
  if(!existsSync(path))refuse('finish_run_files',`finish 记录的文件不存在：${what} ${path}`);
  if(fileSha(path)!==ref.sha256)refuse('finish_run_files',`finish 记录的文件字节已改变：${what} ${path}`);
  return {path,sha256:ref.sha256};
}

interface RunFiles{
  source:'finish_run'|'runtime_download';work_dir:string;
  /** null for a native YuE2 source, which has no plan bundle (score_abc is then its own ABC). */
  native_audio:FileRef;plan_bundle:FileRef|null;score_abc:FileRef;
  master:FileRef;vocal:FileRef;instrumental:FileRef;mix:FileRef;mix_float:FileRef|null;mix_report:FileRef;mix_receipt:FileRef;
  mp3:FileRef|null;mp3_receipt:FileRef|null;evaluation_dir:string|null;
  /** finish.json chain steps (job ids / run ids of the on-chain post-production), when the files come from a finish run. */
  chain?:Record<string,{job_id:string|null;run_ids:string[]}>;
}

/** finish.json of a run produced by `music-eval finish` (chain post-production, schema v2). */
function loadFinishRun(runDir:string,song:any):RunFiles{
  const root=resolve(runDir),path=join(root,'finish.json');
  if(!existsSync(path))refuse('finish_run',`--finish-run 目录缺少 finish.json：${path}`);
  let doc:any;try{doc=JSON.parse(stripBom(readFileSync(path,'utf8')));}catch{refuse('finish_run',`finish.json 不是有效 JSON：${path}`);}
  if(doc?.schema!==FINISH_STEPS_SCHEMA)refuse('finish_run',`finish.json 不是链上后期运行（schema=${doc?.schema??'无'}，需要 ${FINISH_STEPS_SCHEMA}）`);
  const step=(name:string)=>doc.steps?.[name]?.result??refuse('finish_run',`finish.json 缺少步骤 ${name}：该运行没有完成，先 resume finish`);
  const source=step('source'),register=step('register'),files=step('files'),mp3=doc.steps?.mp3?.result;
  if(register.version_id!==song.finalized_version_id)refuse('finish_run_mismatch',`该 finish 运行登记的母带版本是 ${register.version_id}，不是歌曲的定稿版本 ${song.finalized_version_id}`);
  const out:RunFiles={source:'finish_run',work_dir:root,
    native_audio:checkedFile(source.audio,'source.audio'),plan_bundle:source.plan_bundle===null?null:checkedFile(source.plan_bundle,'source.plan_bundle'),
    score_abc:source.score_abc?checkedFile(source.score_abc,'source.score_abc'):refuse('score_abc','finish 运行没有原始乐谱 score.abc（计划包无原始ABC，或原生来源缺 abc），无法生成制作归档'),
    master:checkedFile(files.master,'files.master'),vocal:checkedFile(files.vocal,'files.vocal'),instrumental:checkedFile(files.instrumental,'files.instrumental'),
    mix:checkedFile(files.mix,'files.mix'),mix_float:files.mix_float?checkedFile(files.mix_float,'files.mix_float'):null,
    mix_report:checkedFile(files.mix_report,'files.mix_report'),mix_receipt:checkedFile(files.mix_receipt,'files.mix_receipt'),
    mp3:mp3?.mp3?checkedFile(mp3.mp3,'mp3.mp3'):null,mp3_receipt:mp3?.receipt?checkedFile(mp3.receipt,'mp3.receipt'):null,
    evaluation_dir:existsSync(join(root,'evaluation','manifest.json'))?join(root,'evaluation'):null,
    chain:Object.fromEntries((['chain_stems','chain_mix','chain_listen'] as const).filter(name=>doc.steps?.[name]?.result).map(name=>{const r=doc.steps[name].result;
      return [name.replace('chain_',''),{job_id:typeof r.job_id==='string'?r.job_id:null,run_ids:Array.isArray(r.run_ids)?r.run_ids.map(String):[]}];}))};
  return out;
}

/** The files finish would have produced, rebuilt from the Runtime: master version assets + the node report's embedded receipt. */
async function downloadRunFiles(api:ReleasePrepareApi,master:any,native:any,workDir:string):Promise<RunFiles>{
  mkdirSync(workDir,{recursive:true});
  const fetchAsset=async(asset:any,rel:string):Promise<FileRef>=>{
    const bytes=await download(api,asset.material_id);
    if(sha256Bytes(bytes)!==asset.sha256)refuse('download_sha',`下载的素材 ${asset.material_id} 字节与 Runtime 登记的摘要不符`);
    const path=join(workDir,rel);mkdirSync(dirname(path),{recursive:true});writeFileSync(path,bytes);return {path,sha256:asset.sha256};
  };
  const audioAsset=pickByLabel(native,'audio'),meta:any=await api.getMaterialV2(audioAsset.material_id);
  const ext=EXT_BY_MIME[meta?.mime_type]??refuse('asset_audio',`不支持的原音MIME ${meta?.mime_type}`);
  const native_audio=await fetchAsset(audioAsset,`source/original_audio${ext}`),plan_bundle=hasPlanBundle(native)?await fetchAsset(pickByLabel(native,'plan_bundle'),'source/plan_bundle.zip'):null;
  // A native source's score is its own ABC asset; with a plan bundle it is taken out of the bundle later.
  const score_abc=plan_bundle?{path:'',sha256:''}:await fetchAsset(pickByLabel(native,'abc'),'source/score.abc');
  const master_f=await fetchAsset(pick(master,'master','master'),'chain/master.wav'),vocal=await fetchAsset(pick(master,'stem','vocal'),'chain/vocal.wav');
  const instrumental=await fetchAsset(pick(master,'stem','instrumental'),'chain/instrumental.wav'),mix=await fetchAsset(pick(master,'stem','mix'),'chain/mix.wav');
  const mix_float=await fetchAsset(pick(master,'stem','mix_float'),'chain/mix_float.wav'),mix_report=await fetchAsset(pick(master,'qc_report','mix_master_report'),'chain/mix-master-report.json');
  // Rebuild the replayable receipt directory exactly like finish: every role file placed at the path the embedded receipt names.
  const report=JSON.parse(readFileSync(mix_report.path,'utf8')),receipt=report?.receipt,receiptFiles=receipt?.files;
  if(report?.schema!=='acp-tool-audio-mix-master-report-v1'||!receiptFiles)refuse('mix_report','混音母带节点报告缺少 acp-tool-audio-mix-master-report-v1 的内嵌回执');
  const mixDir=join(workDir,'mix');mkdirSync(mixDir,{recursive:true});
  const place:Record<string,FileRef>={original_audio:native_audio,vocal_wav:vocal,instrumental_wav:instrumental,mixed_audio:mix,mix_float,master:master_f};
  for(const [role,file] of Object.entries(place)){
    const entry=receiptFiles[role];
    if(!entry?.path||entry.sha256!==file.sha256)refuse('mix_report',`节点报告回执的 ${role} 与版本资产的摘要不一致`);
    const target=resolve(mixDir,entry.path);
    if(!target.startsWith(resolve(mixDir)+sep))refuse('mix_report',`节点报告回执的 ${role} 路径越出目录：${entry.path}`);
    mkdirSync(dirname(target),{recursive:true});copyFileSync(file.path,target);
  }
  const receiptPath=join(mixDir,'mix-master-receipt.json');writeFileSync(receiptPath,JSON.stringify(receipt,null,2)+'\n');
  return {source:'runtime_download',work_dir:workDir,native_audio,plan_bundle,score_abc,master:master_f,vocal,instrumental,mix,mix_float,mix_report,
    mix_receipt:{path:receiptPath,sha256:fileSha(receiptPath)},mp3:null,mp3_receipt:null,evaluation_dir:null};
}

// ---- archive request -----------------------------------------------------------------------------------------------
export interface ArchiveVersionInput{version_id:string;parent_version_id:string|null;score:FileRef;audio:FileRef;plan_bundle:FileRef|null;vocal:FileRef;instrumental:FileRef}
/** The exact `stage:final` request music_production_archive.py validates: one entry per version, root first, selected = the master version. */
export function buildArchiveRequest(o:{output_dir:string;selected_version_id:string;versions:ArchiveVersionInput[];mix_receipt:FileRef;final_master:FileRef}){
  const ref=(f:FileRef)=>({path:f.path,sha256:f.sha256});
  return {stage:'final',output_dir:o.output_dir,selected_version_id:o.selected_version_id,
    versions:o.versions.map(v=>({version_id:v.version_id,parent_version_id:v.parent_version_id,score:ref(v.score),audio:ref(v.audio),...(v.plan_bundle?{plan_bundle:ref(v.plan_bundle)}:{}),vocal:ref(v.vocal),instrumental:ref(v.instrumental)})),
    mix_receipt:ref(o.mix_receipt),final_master:ref(o.final_master)};
}

/** Historical versions above the finish run's native version: every one needs its own audio, plan bundle (score) and stems for a final archive. */
async function ancestorInputs(api:ReleasePrepareApi,songId:string,native:any,workDir:string,scoreFromBundle:(b:Buffer)=>Buffer|undefined):Promise<ArchiveVersionInput[]>{
  const chain:any[]=[],seen=new Set<string>([native.version_id]);
  for(let cur=native.parent_version_id as string|null;cur;){
    if(seen.has(cur)||chain.length>=64)refuse('ancestor_chain',`历史版本链出现环或过长（${cur}）`);
    seen.add(cur);
    const version:any=await api.songs.version(songId,cur);
    chain.unshift(version);cur=version.parent_version_id??null;
  }
  const out:ArchiveVersionInput[]=[];
  for(const version of chain){
    const id=version.version_id as string,dir=join(workDir,'ancestors',id.replace(/[^A-Za-z0-9_-]/g,'_'));
    const stems=['vocal','instrumental'].map(label=>(version.assets??[]).filter((a:any)=>a.role==='stem'&&a.label===label));
    if(stems.some((s:any[])=>s.length!==1))refuse('ancestor_incomplete',`历史版本 ${id} 没有唯一的人声/伴奏分轨资产：final 制作归档要求每个版本都保留分轨。先为该版本补分轨，或改用 stage=generation 的手写归档请求（music-eval production-archive）`);
    const get=async(asset:any,rel:string):Promise<FileRef>=>{
      const bytes=await download(api,asset.material_id);
      if(sha256Bytes(bytes)!==asset.sha256)refuse('download_sha',`下载的素材 ${asset.material_id} 字节与 Runtime 登记的摘要不符`);
      const path=join(dir,rel);mkdirSync(dirname(path),{recursive:true});writeFileSync(path,bytes);return {path,sha256:asset.sha256};
    };
    const audioAsset=pickByLabel(version,'audio'),meta:any=await api.getMaterialV2(audioAsset.material_id);
    const audio=await get(audioAsset,`audio${EXT_BY_MIME[meta?.mime_type]??refuse('asset_audio',`不支持的原音MIME ${meta?.mime_type}`)}`);
    let plan_bundle:FileRef|null=null,score:FileRef;
    if(hasPlanBundle(version)){
      plan_bundle=await get(pickByLabel(version,'plan_bundle'),'plan_bundle.zip');
      let abc:Buffer|undefined;try{abc=scoreFromBundle(readFileSync(plan_bundle.path));}catch{}
      if(!abc)refuse('ancestor_incomplete',`历史版本 ${id} 的计划包里取不出 score.abc，无法归档其原谱`);
      const scorePath=join(dir,'score.abc');writeFileSync(scorePath,abc!);score={path:scorePath,sha256:sha256Bytes(abc!)};
    }else score=await get(pickByLabel(version,'abc'),'score.abc');
    out.push({version_id:id,parent_version_id:version.parent_version_id??null,score,audio,plan_bundle,
      vocal:await get(stems[0]![0],'vocal.wav'),instrumental:await get(stems[1]![0],'instrumental.wav')});
  }
  return out;
}

// ---- manifest ------------------------------------------------------------------------------------------------------
function setPath(obj:any,path:string[],value:unknown){let cur=obj;for(const key of path.slice(0,-1)){if(typeof cur[key]!=='object'||cur[key]===null||Array.isArray(cur[key]))cur[key]={};cur=cur[key];}cur[path.at(-1)!]=value;}
function removePath(obj:any,path:string[]):boolean{let cur=obj;for(const key of path.slice(0,-1)){cur=cur?.[key];if(typeof cur!=='object'||cur===null)return false;}return cur&&path.at(-1)! in cur?delete cur[path.at(-1)!]:false;}

interface Placed{original:FileRef&{rel:string};master:FileRef&{rel:string};vocal:FileRef&{rel:string};instrumental:FileRef&{rel:string};mix:FileRef&{rel:string};
  report:FileRef&{rel:string};mp3:(FileRef&{rel:string})|null;mp3_receipt:(FileRef&{rel:string})|null;archive:FileRef&{rel:string};lyrics_file:string|null}

/** Values the optional inputs and the production record contribute. mergeReleaseManifest never overwrites a value the user already set. */
export interface ManifestInputs{
  /** usage.subject.identity of the frozen version payload (the issuing subject frozen by SongService). */
  artist?:string|null;genre?:string|null;
  /** release_assets.cover_artwork.platform_master_3000 entry ({path,sha256,width,height,...}). */
  cover?:Record<string,unknown>|null;
  rights?:{inventory:Record<string,unknown>;input_license:Record<string,unknown>|null;evaluation_override:Record<string,unknown>|null}|null;
  production?:{evidence:Record<string,unknown>;provenance:Record<string,unknown>|null;ai_tool:string;ai_declaration:string}|null;
  /** The pre-human timeline of the finish run (lyrics-align --finish-run) with the user's page decisions: lyrics_alignment + the LRC/SRT it produced. */
  lyrics?:{alignment:Record<string,any>;lrc:{path:string;sha256:string};srt:{path:string;sha256:string}}|null;
}
export const ONCHAIN_PRODUCTION_SCOPE='onchain_task_and_artifact_record_not_DAW_or_signature';
const PREPARED_BY='music-eval release-prepare';

/** Merge into an existing manifest (acp_binding, evaluation, the audio references and the input-derived blocks) or build a skeleton. Pure. */
export function mergeReleaseManifest(existing:any|null,o:{slug:string;song:any;version:any;placed:Placed;evaluationRunDir:string|null;now:string;inputs?:ManifestInputs;releasePolicy?:MusicReleasePolicy|null}){
  const manifest:any=existing?clone(existing):{schema_version:1,created_at:o.now,release_info:{song_slug:o.slug,title:o.version.brief?.title??o.song.brief?.title??'',artist:'',genre:'',language:o.version.brief?.language??o.song.brief?.language??'',bpm:o.version.brief?.bpm??null,key:o.version.brief?.key??null},release_assets:{}};
  const changes:string[]=[],set=(path:string[],value:unknown)=>{setPath(manifest,path,value);changes.push(path.join('.'));};
  if(o.releasePolicy&&strategyApplies(o.releasePolicy,o.song.created_at,!!existing)){
    set(['release_strategy'],strategySnapshot(o.releasePolicy,o.song.created_at));
    set(['distribution_plan'],newSongDistributionPlan(o.releasePolicy));
  }
  const fin=o.song.finalization,p=o.placed;
  set(['acp_binding'],{song_id:o.song.song_id,version_id:o.version.version_id,audio_material_id:fin.candidate.material_id,audio_sha256:fin.candidate.sha256,version_sha256:o.version.content_sha256,
    state:'human_finalized',human_acceptance_id:fin.human_acceptance_id,...(fin.lyrics_fidelity_report?{lyrics_fidelity_report:fin.lyrics_fidelity_report}:{}),
    accepted_at:fin.accepted_at??null,prepared_by:'music-eval release-prepare',prepared_at:o.now});
  const entry=(f:FileRef&{rel:string})=>({path:f.rel,sha256:f.sha256});
  set(['release_assets','original_audio','source'],entry(p.original));
  set(['release_assets','master_audio','wav_24bit'],entry(p.master));
  set(['release_assets','vocal_audio','wav_24bit'],entry(p.vocal));
  set(['release_assets','instrumental_audio','wav_24bit'],entry(p.instrumental));
  set(['release_assets','mix_audio','wav_24bit'],entry(p.mix));
  set(['release_assets','production_reports','mix_master'],entry(p.report));
  set(['release_assets','production_reports','version_archive'],entry(p.archive));
  // An MP3 or its receipt from an older master would no longer be a derivation of this one: replaced, or dropped when there is no new one.
  for(const [slot,file] of [[['master_audio','mp3_320k'],p.mp3],[['production_reports','mp3_derivation'],p.mp3_receipt]] as const){
    if(file)set(['release_assets',...slot],entry(file));
    else if(removePath(manifest,['release_assets',...slot]))changes.push(`release_assets.${slot.join('.')} (removed: not derived from this master)`);
  }
  if(o.evaluationRunDir&&manifest.evaluation?.run_dir!==o.evaluationRunDir)set(['evaluation'],{run_dir:o.evaluationRunDir,track_id:'master',source:'music-eval release-prepare'});
  if(p.lyrics_file&&!manifest.release_assets?.lyrics_and_subtitles?.plain_text)set(['release_assets','lyrics_and_subtitles','plain_text'],p.lyrics_file);
  // lyrics_alignment and release_assets.lyrics_and_subtitles.lrc/srt belong to the lyrics-align step: carried over untouched (the clone above).
  const kept=applyInputs(manifest,o.inputs??{},set);
  manifest.updated_at=o.now;
  const needs=releaseNeedsUserInput(manifest);
  return {manifest,changes,needs_user_input:needs,kept_user_values:kept};
}

const INTRO_STUB=/^《[^》]+》原创单曲。?$/;
/** The fields only the user or the agent can supply. For a new-song package the platform intro is the agent's job (written from the lyrics, never a placeholder). */
export function releaseNeedsUserInput(manifest:any):string[]{
  const info=manifest.release_info??{},needs:string[]=[];
  for(const key of ['title','artist','genre','language'])if(typeof info[key]!=='string'||!info[key].trim())needs.push(`release_info.${key}`);
  if(!manifest.release_assets?.cover_artwork?.platform_master_3000)needs.push('release_assets.cover_artwork.platform_master_3000（3000×3000 封面）');
  if(!manifest.release_assets?.lyrics_and_subtitles?.plain_text)needs.push('release_assets.lyrics_and_subtitles.plain_text');
  if(manifest.distribution_rights_inventory?.state!=='verified')needs.push('distribution_rights_inventory（用户权利声明：--rights-statement）');
  if(manifest.release_strategy){
    if(manifest.distribution_plan?.douyin?.contract_confirmation==='pending_actual_contract_review')needs.push('distribution_plan（长期发行资料还没套用：占位计划未换成四平台非独家计划；运行 python scripts/music_publisher/publish_cli.py apply-profile --song <slug> --write，缺资料文件则先 profile --example 生成骨架填写）');
    const intro=typeof info.album_intro==='string'?info.album_intro.trim():'',desc=typeof info.description==='string'?info.description.trim():'';
    if((!intro||INTRO_STUB.test(intro))&&(!desc||INTRO_STUB.test(desc)))needs.push('release_info.album_intro（简介未写：Agent 按歌词写一段简介，不用占位）');
  }
  return needs;
}

const blank=(v:unknown)=>typeof v!=='string'||!v.trim();
/** Input-derived blocks. A field the user already set is kept (and listed in the return value), never overwritten. */
function applyInputs(manifest:any,inputs:ManifestInputs,set:(path:string[],value:unknown)=>void):string[]{
  const kept:string[]=[],info=manifest.release_info??{};
  for(const key of ['artist','genre'] as const){
    const value=inputs[key];if(blank(value))continue;
    if(blank(info[key]))set(['release_info',key],value!.trim());else if(info[key]!==value)kept.push(`release_info.${key}`);
  }
  if(inputs.cover){
    if(!manifest.release_assets?.cover_artwork?.platform_master_3000)set(['release_assets','cover_artwork','platform_master_3000'],inputs.cover);
    else if(canonicalJson(manifest.release_assets.cover_artwork.platform_master_3000)!==canonicalJson(inputs.cover))kept.push('release_assets.cover_artwork.platform_master_3000');
  }
  if(inputs.rights){
    const current=manifest.distribution_rights_inventory;
    // A verified inventory the user wrote is kept; one this tool recorded earlier follows the statement given now (e.g. its structured companion).
    if(current?.state!=='verified'||current?.recorded_by===PREPARED_BY){if(canonicalJson(current??null)!==canonicalJson(inputs.rights.inventory))set(['distribution_rights_inventory'],inputs.rights.inventory);}
    else if(canonicalJson(current)!==canonicalJson(inputs.rights.inventory))kept.push('distribution_rights_inventory');
    if(inputs.rights.input_license&&canonicalJson(manifest.input_license_statement??null)!==canonicalJson(inputs.rights.input_license))set(['input_license_statement'],inputs.rights.input_license);
    // The override belongs to the evaluation it was given for: only next to an evaluation run, and replaced together with it.
    if(inputs.rights.evaluation_override&&manifest.evaluation?.run_dir&&canonicalJson(manifest.evaluation.user_override??null)!==canonicalJson(inputs.rights.evaluation_override))
      set(['evaluation','user_override'],inputs.rights.evaluation_override);
  }
  if(inputs.lyrics){
    const current=manifest.lyrics_alignment,next=inputs.lyrics.alignment,stamp=(v:any)=>v&&typeof v==='object'?{...v,updated_at:null}:v;
    // Preserve a resolution of these exact bytes. An automatic timeline (two-model auto_aligned, or the ASR draft auto_aligned_unreviewed, product spec 1.10) is released as is.
    const releasable=(s:unknown)=>s==='verified'||s==='auto_aligned'||s==='auto_aligned_unreviewed';
    const sameResolution=current?.resolution_evidence&&current.audio_sha256===next.audio_sha256&&current.evidence?.sha256===next.evidence?.sha256;
    const replaceable=!sameResolution&&(!current||current.recorded_by===PREPARED_BY||current.audio_sha256!==next.audio_sha256||(current.state!=='verified'&&next.state==='verified')
      ||(current.method===LYRICS_ALIGN_DRAFT_METHOD&&next.method===LYRICS_ALIGN_DRAFT_METHOD)
      ||(!releasable(current.state)&&(next.state==='auto_aligned'||next.state==='auto_aligned_unreviewed')));
    if(replaceable){
      if(canonicalJson(stamp(current??null))!==canonicalJson(stamp(next)))set(['lyrics_alignment'],next);
      for(const kind of ['lrc','srt'] as const)if(canonicalJson(manifest.release_assets?.lyrics_and_subtitles?.[kind]??null)!==canonicalJson(inputs.lyrics[kind]))set(['release_assets','lyrics_and_subtitles',kind],inputs.lyrics[kind]);
    }else if(canonicalJson(stamp(current))!==canonicalJson(stamp(next)))kept.push('lyrics_alignment');
  }
  if(inputs.production){
    const evidence=Array.isArray(manifest.production_evidence)?manifest.production_evidence:[];
    // An older on-chain record of this tool is replaced; every other (user / historical) entry stays.
    const others=evidence.filter((e:any)=>e?.scope!==ONCHAIN_PRODUCTION_SCOPE);
    if(canonicalJson([...others,inputs.production.evidence])!==canonicalJson(evidence))set(['production_evidence'],[...others,inputs.production.evidence]);
    const provenance=manifest.generation_provenance;
    if(inputs.production.provenance){
      if(!provenance||provenance.recorded_by===PREPARED_BY){if(canonicalJson(provenance??null)!==canonicalJson(inputs.production.provenance))set(['generation_provenance'],inputs.production.provenance);}
      else kept.push('generation_provenance');
    }
    const rights=manifest.copyright_and_rights??{};
    if(rights.is_ai_generated===undefined)set(['copyright_and_rights','is_ai_generated'],true);
    if(blank(rights.ai_tool_custom_name))set(['copyright_and_rights','ai_tool_custom_name'],inputs.production.ai_tool);
    if(blank(rights.ai_declaration))set(['copyright_and_rights','ai_declaration'],inputs.production.ai_declaration);
  }
  return kept;
}
const canonicalJson=(v:unknown):string=>JSON.stringify(v,(_k,x)=>x&&typeof x==='object'&&!Array.isArray(x)?Object.fromEntries(Object.entries(x).sort(([a],[b])=>a<b?-1:a>b?1:0)):x);

// ---- optional user inputs: rights statement, cover --------------------------------------------------------------------
export const USER_STATEMENTS_SCHEMA='user-supplied-release-statements-v1';
/** Same scopes as scripts/music_publisher/release_contract.py (the gate re-verifies the statement bytes; these blocks only point at them). */
export const INPUT_LICENSE_SCOPE='lyrics_music_inputs_original_to_project_commercially_releasable';
export const EVALUATION_OVERRIDE_SCOPE='accept_agent_whole_song_listening_2_after_page_approval';
export const RIGHTS_INVENTORY_SCOPE='single_song_new_original_no_exclusive_agreement';
const CONFIRMATION=/^\s*(确认|是的|是|同意|confirmed?|yes)(?![a-z])/i,NEGATION=/不|否|拒绝|\bno\b|\bnot\b/i;
/** The user's verbatim answer is an explicit yes with no negation in it (release_contract.explicit_confirmation). */
export const explicitConfirmation=(answer:unknown):boolean=>typeof answer==='string'&&CONFIRMATION.test(answer)&&!NEGATION.test(answer);
/** Structured confirmations (trust model: chat-recorded user statements). The recording agent fills them ONLY from the explicit confirm option the user
 *  chose in the current conversation (the verbatim answer is kept beside them); an agent never authors one without a real user reply. The question text is
 *  never parsed for meaning. Same fields in scripts/music_publisher/release_contract.py. */
export const RIGHTS_CONFIRMATIONS=['original_inputs_commercial','no_exclusive_distribution_agreement'] as const;
export const EVALUATION_CONFIRMATION='accept_current_evaluation_as_passed';
const CONFIRMATION_KEYS:Record<string,readonly string[]>={rights:RIGHTS_CONFIRMATIONS,evaluation:[EVALUATION_CONFIRMATION]};
/** What the user explicitly confirmed in a `rights` statement of THIS song (release_contract.rights_confirmation): the structured `confirmations` that are
 *  exactly true, on an explicit-yes verbatim answer to a question that contains the `confirmed_statement` text. */
export function rightsConfirmation(statements:any[],songId:string):Set<string>{
  const covers=new Set<string>();
  for(const item of statements){
    if(item?.topic!=='rights'||!explicitConfirmation(item.answer_verbatim))continue;
    if(item.scope!==undefined&&item.scope!==null&&!String(item.scope).includes(songId))continue;
    if(typeof item.confirmed_statement!=='string'||!item.confirmed_statement.trim()||!String(item.question??'').includes(item.confirmed_statement))continue;
    const confirmations=item.confirmations&&typeof item.confirmations==='object'&&!Array.isArray(item.confirmations)?item.confirmations:{};
    for(const key of RIGHTS_CONFIRMATIONS)if(confirmations[key]===true)covers.add(key);
  }
  return covers;
}
/** The user's own reply about this song's evaluation, with the explicit `accept_current_evaluation_as_passed` confirmation (release_contract.evaluation_confirmed). */
export const evaluationConfirmed=(item:any):boolean=>item?.topic==='evaluation'&&typeof item.answer_verbatim==='string'&&item.answer_verbatim.trim().length>0&&item.confirmations?.[EVALUATION_CONFIRMATION]===true;
/** Every statement carries `topic` and `answer_verbatim`; `confirmations`, when present, holds only the booleans of its topic. Returns the refusal text or null. */
export function statementShapeProblem(statements:unknown):string|null{
  if(!Array.isArray(statements)||!statements.length)return '用户声明没有任何statements';
  for(const [i,item] of statements.entries()){
    if(!item||typeof item!=='object'||Array.isArray(item))return `第${i+1}条声明不是对象`;
    const s=item as any;
    if(typeof s.topic!=='string'||!s.topic.trim()||typeof s.answer_verbatim!=='string'||!s.answer_verbatim.trim())return `第${i+1}条声明缺少topic或用户逐字回复answer_verbatim`;
    if(s.confirmations!==undefined){
      const allowed=CONFIRMATION_KEYS[s.topic]??[];
      if(!s.confirmations||typeof s.confirmations!=='object'||Array.isArray(s.confirmations)||!Object.entries(s.confirmations).every(([k,v])=>allowed.includes(k)&&typeof v==='boolean'))
        return `第${i+1}条声明（${s.topic}）的confirmations只能是该话题的布尔确认项：${allowed.join('、')||'无'}`;
    }
  }
  return null;
}
/** A structured companion references the original chat-recorded statement file by sha and may only ADD `confirmations` / `confirmed_statement`: every
 *  original statement (topic, question, verbatim answer, ...) must be present unchanged, in order, under the same schema, source and song. */
export const STRUCTURED_ADDED_KEYS=['confirmations','confirmed_statement'] as const;
export function structuredFromProblem(doc:any,original:any):string|null{
  if(!original||original.schema!==doc.schema||original.source!==doc.source||original.song_id!==doc.song_id||!Array.isArray(original.statements))return '结构化声明与原始声明的schema/source/song_id不一致';
  if(original.structured_from!==undefined)return '原始声明本身不能是结构化副本';
  if(original.statements.length!==doc.statements.length)return '结构化声明与原始声明的条数不一致';
  for(const [i,o] of (original.statements as any[]).entries()){
    const s=doc.statements[i];
    if(!o||typeof o!=='object'||Object.keys(o).some(k=>canonicalJson(o[k])!==canonicalJson(s?.[k])))return `第${i+1}条结构化声明改动了原始声明的内容（只可增加${STRUCTURED_ADDED_KEYS.join('/')}）`;
    if(Object.keys(s).some(k=>!(k in o)&&!(STRUCTURED_ADDED_KEYS as readonly string[]).includes(k)))return `第${i+1}条结构化声明增加了${STRUCTURED_ADDED_KEYS.join('/')}以外的字段`;
  }
  return null;
}
interface StatementInput{source:FileRef;statements:any[];covers:Set<string>;evaluation:any|null}
/** A user statement file (direct user reply, this song). Anything else is a refusal: it is never copied into the release folder. */
function readStatement(path:string,songId:string):StatementInput{
  const abs=resolve(path);if(!existsSync(abs))refuse('rights_statement',`用户声明文件不存在：${abs}`);
  let doc:any;try{doc=JSON.parse(stripBom(readFileSync(abs,'utf8')));}catch{refuse('rights_statement',`用户声明文件不是有效JSON：${abs}`);}
  if(doc?.schema!==USER_STATEMENTS_SCHEMA||!Array.isArray(doc.statements))refuse('rights_statement',`用户声明文件格式不符（须为${USER_STATEMENTS_SCHEMA}）`);
  if(doc.song_id!==songId)refuse('rights_statement',`用户声明是针对 ${doc.song_id??'未知歌曲'} 的，不是这首歌（${songId}）`);
  if(!String(doc.source??'').startsWith('direct_user_reply'))refuse('rights_statement','用户声明不是用户本人的直接回复（source须为direct_user_reply…）；Agent断言不能作为权利或验收依据');
  const shape=statementShapeProblem(doc.statements);if(shape)refuse('rights_statement',shape);
  if(doc.structured_from!==undefined){
    const ref=doc.structured_from,orig=typeof ref?.path==='string'?resolve(REPO_ROOT,ref.path):'';
    if(!orig||!existsSync(orig)||fileSha(orig)!==ref.sha256)refuse('rights_statement','结构化声明引用的原始声明文件缺失或SHA不符');
    let original:any;try{original=JSON.parse(stripBom(readFileSync(orig,'utf8')));}catch{refuse('rights_statement','结构化声明引用的原始声明不是有效JSON');}
    const problem=structuredFromProblem(doc,original);if(problem)refuse('rights_statement',problem);
  }
  const statements=doc.statements as any[];
  const evaluation=statements.find(evaluationConfirmed)??null;
  return {source:{path:abs,sha256:fileSha(abs)},statements,covers:rightsConfirmation(statements,songId),evaluation};
}

const REPO_ROOT=fileURLToPath(new URL('../../../../',import.meta.url));
const shownPath=(p:string)=>{const rel=relative(REPO_ROOT,p);return rel&&!rel.startsWith('..')&&!isAbsolute(rel)?posix(rel):posix(p);};
const defaultImage={
  probe(path:string){
    const run=spawnSync('ffprobe',['-v','error','-select_streams','v:0','-show_entries','stream=width,height','-of','json',path],{encoding:'utf8',windowsHide:true,timeout:30000});
    const stream=run.status===0?(()=>{try{return JSON.parse(run.stdout).streams?.[0];}catch{return undefined;}})():undefined;
    if(!stream||!Number.isInteger(stream.width)||!Number.isInteger(stream.height))return refuse('cover',`封面无法用ffprobe读取尺寸：${path}`);
    return {width:stream.width as number,height:stream.height as number};
  },
  resize(src:string,dest:string,size:number){
    const jpeg=/\.jpe?g$/i.test(dest);
    const run=spawnSync('ffmpeg',['-v','error','-nostdin','-y','-i',src,'-vf',`scale=${size}:${size}:flags=lanczos`,...(jpeg?['-q:v','1']:[]),'-frames:v','1',dest],{encoding:'utf8',windowsHide:true,timeout:120000});
    if(run.status!==0)refuse('cover',`封面lanczos缩放失败：${String(run.stderr??'').slice(0,300)}`);
  }};
interface CoverInput{file:FileRef;ext:string;resize:'none'|'lanczos';input:{path:string;sha256:string;width:number;height:number};provenance:Record<string,unknown>|null}
/** A square image of at least 3000×3000; a larger one is resized to exactly 3000×3000 with an explicit lanczos filter (into the work dir). */
function prepareCover(args:ReleasePrepareArgs,workDir:string,image:NonNullable<ReleasePrepareDeps['image']>):CoverInput|null{
  if(!args.cover){if(args.coverProvenance)refuse('cover_provenance','--cover-provenance 需要与 --cover 一起使用');return null;}
  const src=resolve(args.cover);if(!existsSync(src))refuse('cover',`封面文件不存在：${src}`);
  const ext=extname(src).toLowerCase();if(!['.jpg','.jpeg','.png'].includes(ext))refuse('cover',`封面须为JPEG或PNG（${ext||'无扩展名'}）`);
  const dims=image.probe(src);
  if(dims.width!==dims.height||dims.width<3000)refuse('cover',`封面须为至少3000×3000的正方形图片（实际 ${dims.width}×${dims.height}）；不放大小图`);
  let out=src,resize:'none'|'lanczos'='none';
  if(dims.width>3000){out=join(workDir,'cover',`cover_3000-lanczos${ext}`);mkdirSync(dirname(out),{recursive:true});image.resize(src,out,3000);resize='lanczos';}
  const final=image.probe(out);if(final.width!==3000||final.height!==3000)refuse('cover',`封面缩放后不是3000×3000（${final.width}×${final.height}）`);
  let provenance:Record<string,unknown>|null=null;
  if(args.coverProvenance){
    const path=resolve(args.coverProvenance);if(!existsSync(path))refuse('cover_provenance',`封面来源说明文件不存在：${path}`);
    try{provenance=JSON.parse(stripBom(readFileSync(path,'utf8')));}catch{refuse('cover_provenance','封面来源说明不是有效JSON');}
    if(!provenance||typeof provenance!=='object'||Array.isArray(provenance))refuse('cover_provenance','封面来源说明须为JSON对象');
    const source=(provenance as any).source;
    if(source!==undefined){
      const sp=typeof source?.path==='string'?resolve(REPO_ROOT,source.path):'';if(!sp||!existsSync(sp))refuse('cover_provenance',`封面来源说明的source.path不存在：${source?.path}`);
      const actual=fileSha(sp);if(source.sha256!==undefined&&source.sha256!==actual)refuse('cover_provenance','封面来源说明的source.sha256与实际文件不符');
      provenance={...provenance,source:{...source,path:shownPath(sp),sha256:actual}};
    }
  }
  return {file:{path:out,sha256:fileSha(out)},ext:ext==='.jpeg'?'.jpg':ext,resize,input:{path:shownPath(src),sha256:fileSha(src),width:dims.width,height:dims.height},provenance};
}
const coverEntry=(c:CoverInput,placed:FileRef&{rel:string})=>({path:placed.rel,sha256:placed.sha256,width:3000,height:3000,resize:c.resize,input:c.input,...(c.provenance?{provenance:c.provenance}:{}),recorded_by:PREPARED_BY});
const coverRel=(c:CoverInput)=>`artwork/cover_3000-${c.file.sha256.slice(0,12)}${c.ext}`;
const statementRel=(s:StatementInput)=>`metadata/rights/user-statements-${s.source.sha256.slice(0,12)}.json`;
/** The rights blocks of the manifest, all pointing at the statement copy inside the release folder. */
function rightsInputs(s:StatementInput,ref:{path:string;sha256:string},songId:string,candidate:Ref):NonNullable<ManifestInputs['rights']>{
  const base={evidence:ref,scope:RIGHTS_INVENTORY_SCOPE,source:'direct_user_reply',song_id:songId,recorded_by:PREPARED_BY};
  return {inventory:RIGHTS_CONFIRMATIONS.every(key=>s.covers.has(key))?{state:'verified',...base}:{state:'needs_review',...base,reason:'用户声明没有明确确认（confirmations）本歌曲为本项目原创、可商业发行且不受任何独家发行协议约束'},
    input_license:s.covers.has('original_inputs_commercial')?{...ref,scope:INPUT_LICENSE_SCOPE,song_id:songId,source:'direct_user_reply',topic:'rights',recorded_by:PREPARED_BY}:null,
    evaluation_override:s.evaluation?{statement:ref,scope:EVALUATION_OVERRIDE_SCOPE,audio_sha256:candidate.sha256,answer_verbatim:String(s.evaluation.answer_verbatim),recorded_by:PREPARED_BY}:null};
}
// ---- one listening session (spec WP-P §7): page release choices, the pre-human timeline, the standing rights statement, the dossier genre ---------------
/** manifest lyrics_alignment.resolution_source of lines the user decided on the song pipeline page (release_contract.py re-verifies the choice record). */
export const PAGE_CHOICE_RESOLUTION_SOURCE='song_pipeline_page_release_choice';
export const STANDING_SCOPE='standing_all_future_originals';
export const DEFAULT_STANDING_STATEMENT=process.env.ACP_STANDING_RIGHTS_PATH??fileURLToPath(new URL('../../../../runtime-data/evidence/standing-statements.json',import.meta.url));
const ALIGN_MODELS={gemini:'reviewer-primary',qwen:'reviewer-secondary'} as const;

/** The page's release choices of this exact candidate, newest first (the Runtime re-verifies each record on read). A Runtime without the route has none. */
async function releaseChoices(api:ReleasePrepareApi,songId:string,versionId:string,candidate:Ref):Promise<{choices:any[];state:'read'|'none'|'unavailable'}>{
  try{
    const listed=await api.music.releaseChoices(songId,versionId);
    const choices=(listed.choices as any[]).filter((c:any)=>c?.song_id===songId&&c?.version_id===versionId&&c?.candidate?.material_id===candidate.material_id
      &&c?.candidate?.sha256===candidate.sha256&&c?.actor?.kind==='human'&&c?.actor?.surface==='song_pipeline_page'&&c?.material?.material_id);
    choices.sort((a:any,b:any)=>String(b.created_at).localeCompare(String(a.created_at)));
    return {choices,state:'read'};
  }catch(e:any){return {choices:[],state:e?.status===404?'none':'unavailable'};}
}
/** The cover the user picked on the page ("选这张"): downloaded, SHA-verified, exactly 3000×3000; provenance from the covers run it was chosen from. */
async function choiceCover(api:ReleasePrepareApi,choice:any,songId:string,workDir:string,image:NonNullable<ReleasePrepareDeps['image']>):Promise<CoverInput>{
  const c=choice.cover,bytes=await download(api,c.material_id);
  if(sha256Bytes(bytes)!==c.sha256)refuse('cover_choice','用户在页面选的封面素材字节与发行选择记录不符');
  const out=join(workDir,'cover',`choice-${c.sha256.slice(0,12)}.jpg`);mkdirSync(dirname(out),{recursive:true});
  if(!existsSync(out)||fileSha(out)!==c.sha256)writeFileSync(out,bytes);
  const dims=image.probe(out);if(dims.width!==3000||dims.height!==3000)refuse('cover_choice',`用户选的封面不是3000×3000（${dims.width}×${dims.height}）`);
  let detail:any=null;try{detail=await api.music.pipelineSong(songId);}catch{/* provenance falls back to the choice record */}
  const run=detail?.cover_candidates;
  const match=run?.run_key===c.covers_run_key&&run?.provenance?.cover_provenance_sha256===c.cover_provenance_sha256?(run.candidates??[]).find((x:any)=>x?.material_id===c.material_id&&x?.sha256===c.sha256):null;
  const provenance:Record<string,unknown>={source:PAGE_CHOICE_RESOLUTION_SOURCE,release_choice:{choice_id:choice.choice_id,material_id:choice.material.material_id,sha256:choice.material.sha256},
    candidate_id:c.candidate_id,covers_run_key:c.covers_run_key,cover_provenance_sha256:c.cover_provenance_sha256,
    ...(match?{generator:run.provenance.generator,model:run.provenance.model,generated_at:run.provenance.generated_at,prompt:match.prompt,source_sha256:match.source_sha256,run_summary:'matched'}:{run_summary:'not_found_or_replaced'})};
  return {file:{path:out,sha256:c.sha256},ext:'.jpg',resize:'none',input:{path:shownPath(out),sha256:c.sha256,width:dims.width,height:dims.height},provenance};
}

function walkFiles(dir:string):string[]{
  if(!existsSync(dir))return [];
  return readdirSync(dir,{withFileTypes:true}).flatMap(e=>e.isDirectory()?walkFiles(join(dir,e.name)):e.isFile()&&!/\.tmp(\.|$)/.test(e.name)?[join(dir,e.name)]:[]);
}
interface PrehumanLyrics{alignment:Record<string,any>;lrc:{path:string;sha256:string};srt:{path:string;sha256:string};files:Array<FileRef&{rel:string}>}
/** The finish run's latest pre-human attempt for exactly this finalized master: its metadata/ and lyrics/ files (copied into the release under the same relative
 *  paths, as --slug mode lays them out) and the manifest lyrics_alignment. Lines the two models left open are released with the automatic timeline
 *  (state auto_aligned, user 2026-10-19); historical page choices still apply to that protocol. A new ASR draft is released directly as auto_aligned_unreviewed
 *  (product spec 1.10; its evidence file keeps state needs_review, it never claims a model verdict); the page lists the lines the aligner is unsure about. */
function prehumanLyrics(finishRun:string,o:{songId:string;versionId:string;candidate:Ref;choices:any[];releaseDir:string;now:string}):{input:PrehumanLyrics|null;summary:Record<string,unknown>}{
  const latest=latestPrehumanAttempt(finishRun);
  if(!latest)return {input:null,summary:{state:'no_prehuman_attempt'}};
  const bytes=readFileSync(latest.evidencePath),evidenceSha=sha256Bytes(bytes);
  let evidence:any;try{evidence=JSON.parse(stripBom(bytes.toString('utf8')));}catch{return {input:null,summary:{state:'invalid_evidence',attempt:latest.attempt}};}
  const t=evidence?.target;
  if(evidence?.audio?.sha256!==o.candidate.sha256||t?.kind!==PREHUMAN_TARGET_KIND||t.sha256!==o.candidate.sha256||t.material_id!==o.candidate.material_id||t.version_id!==o.versionId||t.song_id!==o.songId)
    return {input:null,summary:{state:'other_master',attempt:latest.attempt}};
  const files=[...walkFiles(join(latest.root,'metadata')),...walkFiles(join(latest.root,'lyrics'))].map(path=>({path,sha256:fileSha(path),rel:posix(relative(latest.root,path))}));
  for(const kind of ['lrc','srt'] as const){const out=evidence.outputs?.[kind],f=files.find(x=>x.rel===out?.path);if(!f||f.sha256!==out.sha256)return {input:null,summary:{state:'outputs_changed',attempt:latest.attempt}};}
  const conflicts=files.filter(f=>{const dest=join(o.releaseDir,f.rel);return existsSync(dest)&&fileSha(dest)!==f.sha256;}).map(f=>f.rel);
  if(conflicts.length)return {input:null,summary:{state:'release_file_conflict',attempt:latest.attempt,conflicts:conflicts.slice(0,5)}};
  const draft=evidence.method===LYRICS_ALIGN_DRAFT_METHOD;
  if(draft&&(evidence.state!=='needs_review'||Object.keys(evidence.models??{}).length))return {input:null,summary:{state:'invalid_draft_evidence',attempt:latest.attempt}};
  const lines:any[]=Array.isArray(evidence.lines)?evidence.lines:[],open=draft?lines:lines.filter(l=>!lyricsAlignmentLineFinalOk(l));
  const base={method:draft?LYRICS_ALIGN_DRAFT_METHOD:LYRICS_ALIGN_METHOD,audio_sha256:o.candidate.sha256,evidence:{path:posix(relative(latest.root,latest.evidencePath)),sha256:evidenceSha},attempt:evidence.attempt,
    models:draft?{}:{...ALIGN_MODELS},lines_total:evidence.summary?.lines_total??lines.length,source:'prehuman_master_alignment',recorded_by:PREPARED_BY,updated_at:o.now};
  const disputed=(list:any[],status?:string,reason?:string)=>list.map(l=>({line_index:l.line_index,text:l.text,start:l.start,end:l.end,status:status??l.status,reason:reason??l.reason}));
  let alignment:Record<string,any>,summary:Record<string,unknown>;
  if(!draft&&evidence.state==='verified'&&!open.length){alignment={state:'verified',...base};summary={state:'verified_by_models',attempt:evidence.attempt};}
  else{
    // The latest page choice for these evidence bytes, deciding exactly the open lines (same rule as the Runtime and release_contract.py).
    const choice=o.choices.find(c=>c?.lyrics_alignment?.evidence_sha256===evidenceSha);
    const decided=new Map<number,string>();
    const covers=!!choice&&Array.isArray(choice.lyrics_alignment.decisions)&&choice.lyrics_alignment.decisions.length===open.length&&open.every(l=>{
      const d=choice.lyrics_alignment.decisions.find((x:any)=>x?.line_index===l.line_index);
      if(!d||d.line_id!==sungLineKey(l)||!['correct','incorrect'].includes(d.decision))return false;decided.set(l.line_index,d.decision);return true;});
    if(!draft&&choice&&covers){
      const wrong=open.filter(l=>decided.get(l.line_index)!=='correct');
      alignment={state:wrong.length?'needs_review':'verified',...base,resolution_source:PAGE_CHOICE_RESOLUTION_SOURCE,
        release_choice:{choice_id:choice.choice_id,material_id:choice.material.material_id,sha256:choice.material.sha256},
        human_resolved_lines:open.map(l=>l.line_index).sort((a,b)=>a-b),timing_wrong_lines:wrong.map(l=>l.line_index).sort((a,b)=>a-b),
        ...(wrong.length?{disputed:disputed(wrong,'user_incorrect','用户在歌曲页判定该句时间轴不正确')}:{})};
      summary={state:wrong.length?'user_marked_incorrect':'resolved_on_page',attempt:evidence.attempt,choice_id:choice.choice_id,open_lines:open.length,incorrect:wrong.length};
    }else{
      // A page actor label cannot authenticate an ASR draft: a page choice is ignored for it (the automatic timeline needs no ruling).
      alignment={state:draft?'auto_aligned_unreviewed':'auto_aligned',...base,alignment_basis:draft?'asr_alignment_not_reviewed':AUTO_ALIGNMENT_BASIS,model_unverified_lines:open.map(l=>l.line_index).sort((a,b)=>a-b),disputed:disputed(open)};
      summary={state:alignment.state,attempt:evidence.attempt,open_lines:open.length,...(choice?{page_choice:draft?'requires_authenticated_resolution':'does_not_cover_open_lines'}:{})};
    }
  }
  return {input:{alignment,lrc:{path:evidence.outputs.lrc.path,sha256:evidence.outputs.lrc.sha256},srt:{path:evidence.outputs.srt.path,sha256:evidence.outputs.srt.sha256},files},summary};
}

/** answered_at as an instant: a bare date is read as 00:00 UTC of that day (the stricter, later reading for a user in UTC+8). */
const answeredInstant=(v:unknown):number|null=>typeof v!=='string'?null:/^\d{4}-\d{2}-\d{2}$/.test(v)?Date.parse(`${v}T00:00:00Z`)
  :/^\d{4}-\d{2}-\d{2}T.+(Z|[+-]\d{2}:\d{2})$/.test(v)&&Number.isFinite(Date.parse(v))?Date.parse(v):null;
/** An original: the native audio is a new YuE2 generation (origin generated, normal_yue2_mode generate_new), not a cover / remix, and no voice reference is used. */
async function originalSong(api:ReleasePrepareApi,master:any,native:any):Promise<string|null>{
  const audio=(native.assets??[]).find((a:any)=>a.label==='audio');
  if(!audio||audio.source!=='generated')return '原生版本的原音不是生成产物';
  if([...(native.assets??[]),...(master.assets??[])].some((a:any)=>a.role==='voice_reference'||/reference/i.test(String(a.label??''))))return '版本带有参考音频/人声参考：不是新原创';
  let meta:any;try{meta=(await api.getMaterialV2(audio.material_id)).metadata_json;}catch{return '无法读取原音素材元数据';}
  if(!hasPlanBundle(native))return nativeOriginal(api,native,audio,meta);
  if(meta?.origin!=='generated'||meta?.normal_yue2_mode!=='generate_new')return '原音不是 YuE2 新生成（origin=generated、normal_yue2_mode=generate_new）：翻唱/改编不适用长期声明';
  if(meta.original_source_material_id||meta.original_source_sha256)return '原音带有原曲来源：翻唱/改编不适用长期声明';
  return null;
}
/** A native YuE2 workspace song (no plan bundle): new only when the Runtime re-proves its source as the fixed text-to-song template (style, lyrics, seed; no
 *  reference audio input) and the proof names exactly this version's audio. Read-only: the proof re-derives the original job, request and files. */
async function nativeOriginal(api:ReleasePrepareApi,native:any,audio:any,meta:any):Promise<string|null>{
  const evidence=(native.assets??[]).filter((a:any)=>a.label==='native_comfy_source_evidence');
  if(evidence.length!==1)return '原生版本没有唯一的原生来源证据：无法确认是新原创';
  const runId=meta?.node_run_id;if(typeof runId!=='string')return '原音没有记录生成它的节点运行';
  let jobs:any[]=[];try{jobs=await api.listProjectGraphJobs(native.project_id);}catch{return '无法读取原音的生成任务';}
  const owners=jobs.filter((j:any)=>Array.isArray(j?.run_ids)&&j.run_ids.includes(runId));
  if(owners.length!==1)return '原音没有唯一的生成任务';
  let proof:any;try{proof=await api.music.admitNativeComfySource(native.song_id,{job_id:owners[0].job_id,evidence:{material_id:evidence[0].material_id,sha256:evidence[0].sha256}},{timeoutMs:300_000});}
  catch{return 'Runtime 原生来源复核没有通过：无法确认是新原创';}
  if(proof?.admission!=='accepted_source_only'||proof?.source?.kind!=='comfy_native_yue2_cloud_generate'||proof?.audio?.material_id!==audio.material_id||proof?.audio?.sha256!==audio.sha256)
    return 'Runtime 原生来源复核不是本版本原音的 YuE2 文本生成：不适用长期声明';
  return null;
}
interface StandingInput{source:FileRef;answeredAt:string;songCreatedAt:string;artist:string|null}
/** The user's standing statement for all future originals (used only without --rights-statement): scope standing_all_future_originals, both rights confirmations
 *  explicit, this song created on or after answered_at, an original (not a cover or remix), released under the statement's subject. */
async function standingStatement(path:string|null,o:{api:ReleasePrepareApi;song:any;master:any;native:any;profileArtist?:string|null}):Promise<{input:StandingInput|null;summary:Record<string,unknown>}>{
  if(!path||!existsSync(path))return {input:null,summary:{state:'absent'}};
  let doc:any;try{doc=JSON.parse(stripBom(readFileSync(path,'utf8')));}catch{return {input:null,summary:{state:'not_applicable',reasons:['长期声明不是有效JSON']}};}
  const reasons:string[]=[];
  if(doc?.schema!==USER_STATEMENTS_SCHEMA||!String(doc?.source??'').startsWith('direct_user_reply'))reasons.push('长期声明不是用户本人直接回复的声明文件');
  if(doc?.scope!==STANDING_SCOPE)reasons.push(`长期声明的 scope 不是 ${STANDING_SCOPE}`);
  const shape=statementShapeProblem(doc?.statements);if(shape)reasons.push(shape);
  const confirmed=(Array.isArray(doc?.statements)?doc.statements:[]).some((s:any)=>s?.topic==='rights'&&explicitConfirmation(s.answer_verbatim)&&RIGHTS_CONFIRMATIONS.every(k=>s.confirmations?.[k]===true));
  if(!confirmed)reasons.push('长期声明没有明确确认 original_inputs_commercial 与 no_exclusive_distribution_agreement');
  const from=answeredInstant(doc?.answered_at),created=typeof o.song.created_at==='string'?Date.parse(o.song.created_at):NaN;
  if(from===null)reasons.push('长期声明的 answered_at 不是日期');
  if(!Number.isFinite(created))reasons.push('Runtime 歌曲没有 created_at');
  else if(from!==null&&created<from)reasons.push(`歌曲创建于 ${o.song.created_at}，早于长期声明 ${doc.answered_at}`);
  const notOriginal=await originalSong(o.api,o.master,o.native);if(notOriginal)reasons.push(notOriginal);
  // The workspace's placeholder subject ("unknown") names no one: the release then goes out under the long-term profile's artist.
  // Same order as the release artist: the master's own subject, else the native version's, else (both placeholders) the long-term profile's artist.
  const real=(v:any)=>v?.usage?.subject?.kind==='unknown'?undefined:text(v?.usage?.subject?.identity);
  const placeholder=o.master.usage?.subject?.kind==='unknown';
  const subject=text(doc?.subject?.identity),artist=(placeholder?real(o.native)??text(o.profileArtist??undefined):text(o.master.usage?.subject?.identity))??null;
  if(subject&&artist!==subject)reasons.push(`发行身份 ${artist??'无'} 不是长期声明的 ${subject}`);
  if(reasons.length)return {input:null,summary:{state:'not_applicable',reasons}};
  return {input:{source:{path:resolve(path),sha256:fileSha(path)},answeredAt:doc.answered_at,songCreatedAt:o.song.created_at,artist},summary:{state:'applied'}};
}
const standingRel=(s:StandingInput)=>`metadata/rights/standing-statements-${s.source.sha256.slice(0,12)}.json`;
function standingRightsInputs(s:StandingInput,ref:{path:string;sha256:string},songId:string):NonNullable<ManifestInputs['rights']>{
  const base={evidence:ref,scope:STANDING_SCOPE,source:'direct_user_reply',song_id:songId,standing_from:{path:shownPath(s.source.path),sha256:s.source.sha256},
    answered_at:s.answeredAt,song_created_at:s.songCreatedAt,recorded_by:PREPARED_BY};
  return {inventory:{state:'verified',...base},input_license:{...ref,scope:INPUT_LICENSE_SCOPE,standing_scope:STANDING_SCOPE,song_id:songId,source:'direct_user_reply',topic:'rights',recorded_by:PREPARED_BY},evaluation_override:null};
}
/** production_intent.release_genre of the creative dossier bound to the plan bundle (metadata_json.music_source_refs.creative_dossier), SHA-verified. */
async function dossierGenre(api:ReleasePrepareApi,native:any):Promise<{value:string;dossier:Ref}|null>{
  const bundle=(native.assets??[]).find((a:any)=>a.label==='plan_bundle');if(!bundle)return null;
  let ref:any;try{ref=((await api.getMaterialV2(bundle.material_id)).metadata_json as any)?.music_source_refs?.creative_dossier;}catch{return null;}
  if(!ref||typeof ref.material_id!=='string'||!isSha(ref.sha256))return null;
  const bytes=await download(api,ref.material_id);
  if(sha256Bytes(bytes)!==ref.sha256)refuse('creative_dossier','计划包绑定的创作档案字节与登记摘要不符');
  let doc:any;try{doc=JSON.parse(stripBom(bytes.toString('utf8')));}catch{refuse('creative_dossier','计划包绑定的创作档案不是有效JSON');}
  const value=text(doc?.production_intent?.release_genre);
  return value&&value.length<=100?{value,dossier:{material_id:ref.material_id,sha256:ref.sha256}}:null;
}

/** Write bytes under a content-addressed name inside the release folder; an identical file is reused, a different one never overwritten. */
function placeBytes(bytes:Buffer,releaseDir:string,rel:string):FileRef&{rel:string}{
  const dest=join(releaseDir,rel),digest=sha256Bytes(bytes);mkdirSync(dirname(dest),{recursive:true});
  if(existsSync(dest)){if(fileSha(dest)!==digest)refuse('release_file_conflict',`发行目录已有同名但内容不同的文件：${dest}`);}
  else writeFileSync(dest,bytes,{flag:'wx'});
  return {path:dest,sha256:digest,rel:posix(rel)};
}

// ---- on-chain production record (acp-onchain-production-record-v1) ----------------------------------------------------
export const ONCHAIN_PRODUCTION_RECORD_SCHEMA='acp-onchain-production-record-v1';
/** reconcile_evidence.py's declaration, unchanged: the record names the actual task, inputs and post-production. */
const AI_DECLARATION='本作品由本人以独立音乐人身份使用YuE2辅助制作。原任务、输入、音频和后期记录已归档；商业许可适用范围及缺项见许可核验记录。';
/** The real task and artifact record of a human-finalized derived master, read from the Runtime (GET only) and the finish run, mirroring
 * reconcile_evidence.py's acp-existing-production-record-v1. generated_at comes from the provider task receipt (worker_status), else the native
 * node run's finish time; never "today". Deterministic (no wall-clock field), so an unchanged song reuses the same content-addressed file. */
async function productionRecord(api:ReleasePrepareApi,o:{song:any;master:any;native:any;files:RunFiles;placed:Placed;slug:string}){
  const fin=o.song.finalization,project=o.master.project_id??o.song.project_id,nativeAudio=pickByLabel(o.native,'audio');
  const meta:any=(await api.getMaterialV2(nativeAudio.material_id)).metadata_json??{};
  const taskId=text(meta.external_task_id);if(!taskId)throw Error('原生原音素材没有登记云端任务号（external_task_id）');
  const runId=text(meta.node_run_id);if(!runId)throw Error('原生原音素材没有登记生成它的节点运行');
  const run:any=await api.getNodeRun(runId);
  let outputs:any={};try{outputs=JSON.parse(run?.outputs_json??'{}');}catch{}
  if(run?.status!=='succeeded'||!Object.values(outputs).includes(nativeAudio.material_id))throw Error(`节点运行 ${runId} 不是产出该原音的成功运行`);
  let jobs:any[]=[];try{jobs=await api.listProjectGraphJobs(project);}catch{/* job ids are optional detail */}
  const jobOf=(id:string|null|undefined)=>id?jobs.filter(j=>Array.isArray(j?.run_ids)&&j.run_ids.length===1&&j.run_ids[0]===id).map(j=>String(j.job_id))[0]??null:null;
  let binding:{binding_id:string|null;source:string}={binding_id:null,source:'not_found'};
  try{const node=((await api.getGraph(project)).nodes as any[]).find((n:any)=>n?.id===run.node_id),params=node?.params??{};
    const id=text(params.normal_yue2_cloud_v169_binding_id);
    if(id&&(params.runninghub_workflow_id===undefined||String(params.runninghub_workflow_id)===String(meta.runninghub_workflow_id)))binding={binding_id:id,source:'project_graph_node_params'};}catch{/* optional detail */}
  // The provider's own task status (a version asset, sha-verified): its completion time is the generation time.
  let generatedAt:string|null=null,basis:string|null=null,receipt:any=null;
  const statusAsset=(o.native.assets??[]).find((a:any)=>a.label==='worker_status');
  if(statusAsset){const bytes=await download(api,statusAsset.material_id);if(sha256Bytes(bytes)!==statusAsset.sha256)throw Error('worker_status 下载字节与版本登记不符');
    let status:any=null;try{status=JSON.parse(bytes.toString('utf8'));}catch{}
    receipt={material_id:statusAsset.material_id,sha256:statusAsset.sha256,status:status?.status??null,updated_at:status?.updated_at??null,provider_job_id:status?.id??null};
    if(status?.status==='complete'&&Number.isFinite(status.updated_at)){generatedAt=new Date(status.updated_at*1000).toISOString();basis='provider_worker_status_complete_updated_at';}}
  if(!generatedAt&&text(run.finished_at)){generatedAt=run.finished_at;basis='runtime_native_node_run_finished_at';}
  const provider=text(meta.provider)??'unknown',backend=/^runninghub/i.test(provider)?'RunningHub':provider,model=text(meta.model)??'YuE2';
  const chainRun=async(asset:any)=>{try{return text((await api.getMaterialV2(asset.material_id)).metadata_json?.node_run_id)??null;}catch{return null;}};
  const mixRun=await chainRun(pick(o.master,'master','master')),stemsRun=await chainRun(pick(o.master,'stem','vocal'));
  const ref=(f:FileRef&{rel:string},asset?:any)=>({...(asset?{material_id:asset.material_id}:{}),sha256:f.sha256,path:f.rel});
  const record={schema:ONCHAIN_PRODUCTION_RECORD_SCHEMA,slug:o.slug,song_id:o.song.song_id,project_id:project,title:o.master.brief?.title??o.song.brief?.title??null,
    task_id:taskId,backend,model,generated_at:generatedAt,generation_time_basis:basis,
    task:{provider,external_task_id:taskId,runninghub_workflow_id:meta.runninghub_workflow_id??null,runninghub_site:meta.runninghub_site??null,library_workflow_id:meta.library_workflow_id??null,
      library_workflow_revision:meta.library_workflow_revision??null,binding_id:binding.binding_id,binding_source:binding.source,node_id:run.node_id??null,node_run_id:runId,job_id:jobOf(runId),
      graph_revision:run.graph_revision??null,node_run_status:run.status,node_run_finished_at:run.finished_at??null,worker_status:receipt},
    versions:{native_version_id:o.native.version_id,native_version_sha256:o.native.content_sha256??null,finalized_version_id:o.master.version_id,finalized_version_sha256:o.master.content_sha256},
    artifacts:{original_audio:ref(o.placed.original,nativeAudio),master:ref(o.placed.master,pick(o.master,'master','master')),vocal:ref(o.placed.vocal,pick(o.master,'stem','vocal')),
      instrumental:ref(o.placed.instrumental,pick(o.master,'stem','instrumental')),mix:ref(o.placed.mix,pick(o.master,'stem','mix')),mix_master_report:ref(o.placed.report,pick(o.master,'qc_report','mix_master_report')),
      version_archive:{sha256:o.placed.archive.sha256,path:o.placed.archive.rel}},
    postproduction:{separate_stems_node_run_id:stemsRun,separate_stems_job_id:o.files.chain?.stems?.job_id??jobOf(stemsRun),mix_master_node_run_id:mixRun,mix_master_job_id:o.files.chain?.mix?.job_id??jobOf(mixRun),
      listening_copy_job_id:o.files.chain?.listen?.job_id??null,derivation:fin.derivation??null},
    human_acceptance:{acceptance_id:fin.human_acceptance_id,accepted_at:fin.accepted_at??null,finalization_kind:fin.kind,audio_role:fin.audio_role},
    lyrics_fidelity_report:fin.lyrics_fidelity_report??null,
    actual_daw_project:false,signed_declaration:false,quality_acceptance:'not_inferred',scope:ONCHAIN_PRODUCTION_SCOPE,
    basis:'Runtime只读GET（歌曲、版本、素材、节点运行、项目图与GraphJob）与finish运行文件；所有产物SHA均按Runtime版本资产核验',recorded_by:PREPARED_BY};
  return {bytes:Buffer.from(JSON.stringify(record,null,2)+'\n'),record,generated_at:generatedAt,time_basis:basis,task_id:taskId,backend,model};
}

function readManifest(path:string):any{
  let value:any;try{value=JSON.parse(readFileSync(path,'utf8').replace(/^\uFEFF/,''));}catch{refuse('manifest_invalid',`已有发行清单不是有效 JSON，拒绝覆盖：${path}`);}
  if(!value||typeof value!=='object'||Array.isArray(value))refuse('manifest_invalid',`已有发行清单不是 JSON 对象：${path}`);
  return value;
}

/** Slug of the release folder already bound to this song (if exactly one), else a derived one. */
function resolveSlug(args:ReleasePrepareArgs,songId:string,releasesDir:string):{slug:string;source:string}{
  if(args.slug){if(!SLUG.test(args.slug))refuse('slug','--slug 只允许字母、数字、下划线和连字符（首字符为字母或数字）');return {slug:args.slug,source:'flag'};}
  const bound:string[]=[];
  if(existsSync(releasesDir))for(const entry of readdirSync(releasesDir,{withFileTypes:true})){
    if(!entry.isDirectory())continue;
    const path=join(releasesDir,entry.name,'metadata','release_manifest.json');
    if(!existsSync(path))continue;
    try{if(JSON.parse(readFileSync(path,'utf8').replace(/^\uFEFF/,''))?.acp_binding?.song_id===songId)bound.push(entry.name);}catch{}
  }
  if(bound.length>1)refuse('slug',`多个发行目录绑定了这首歌（${bound.join('、')}）；用 --slug 指定其一`);
  if(bound.length===1)return {slug:bound[0]!,source:'existing_manifest'};
  const short=songId.replace(/^song_/,'').replace(/[^a-zA-Z0-9]/g,'').slice(0,8)||'release';
  return {slug:`song-${short}`,source:'derived'};
}

function atomicWrite(path:string,data:string){mkdirSync(dirname(path),{recursive:true});const tmp=`${path}.${process.pid}.tmp`;writeFileSync(tmp,data);renameSync(tmp,path);}

/** Copy into the release folder under a content-addressed name; an existing identical file is reused, a different one never overwritten. */
function place(src:FileRef,releaseDir:string,rel:string):FileRef&{rel:string}{
  const dest=join(releaseDir,rel);mkdirSync(dirname(dest),{recursive:true});
  if(existsSync(dest)){if(fileSha(dest)!==src.sha256)refuse('release_file_conflict',`发行目录已有同名但内容不同的文件：${dest}`);}
  else{copyFileSync(src.path,dest,constants.COPYFILE_EXCL);if(fileSha(dest)!==src.sha256)refuse('release_file_conflict',`复制后摘要不符：${dest}`);}
  return {path:dest,sha256:src.sha256,rel:posix(rel)};
}

export async function prepareRelease(args:ReleasePrepareArgs,deps:ReleasePrepareDeps):Promise<ReleasePrepareResult>{
  if(args.preparationOnly){const {prepareDelegatedRelease}=await import('./delegated-release-prepare.ts');return prepareDelegatedRelease(args,{api:deps.api,now:deps.now});}
  const now=deps.now?.()??new Date().toISOString(),api=deps.api,part=encodeURIComponent;
  const releasePolicy=deps.releasePolicy===null?null:deps.releasePolicy??readMusicReleasePolicy();
  const base:ReleasePrepareResult={schema:RELEASE_PREPARE_SCHEMA,state:'refused',song_id:args.song??null,dry_run:args.dryRun,external_submission:false};
  // `path` names the route the SDK call reads (it is only shown in the refusal).
  const get=async(read:()=>Promise<unknown>,path:string,missing:string,what:string):Promise<any>=>{
    try{return await read();}catch(e:any){if(e?.status===404)refuse(missing,`Runtime 找不到${what}（GET ${path} 返回 404）`);throw e;}
  };
  try{
    if(!args.song)refuse('song_id','缺少 --song <song_id>');
    const song=await get(()=>api.songs.get(args.song!),`/songs/${part(args.song!)}`,'song_id','歌曲');
    const fin=song.finalization;
    if(!song.finalized_version_id||!fin)refuse('finalization','歌曲尚未定稿：先由用户在歌曲流水线页面认可并定稿；release-prepare 只处理已定稿歌曲');
    if(fin.version_id!==song.finalized_version_id)refuse('finalization','定稿记录的 version_id 与歌曲的定稿版本不一致');
    if(fin.kind!=='human')refuse('finalization_kind',`定稿 kind=${fin.kind}，不是 human：Agent 定稿不能发行。须用户在页面认可后以 kind=human 重新定稿`);
    if(!text(fin.human_acceptance_id))refuse('human_acceptance','定稿没有 human_acceptance_id（历史定稿），不能走发行准备');
    if(fin.audio_role!=='master')refuse('candidate_role',`定稿候选的 audio_role=${fin.audio_role}：release-prepare 只处理链上后期的派生母带（audio_role=master）定稿`);
    if(!fin.derivation?.parent_version_id)refuse('derivation','定稿缺少服务端写入的 derivation（派生母带证明）');
    const master=await get(()=>api.songs.version(song.song_id,song.finalized_version_id),`/songs/${part(song.song_id)}/versions/${part(song.finalized_version_id)}`,'version_id','定稿版本');
    if(!isSha(master.content_sha256))refuse('version_sha256','定稿版本缺少 content_sha256');
    const candidateAsset=pick(master,'master','master','母带');
    if(candidateAsset.material_id!==fin.candidate?.material_id||candidateAsset.sha256!==fin.candidate?.sha256)refuse('candidate','定稿候选不是定稿版本的 master 资产');
    if(master.parent_version_id!==fin.derivation.parent_version_id)refuse('derivation','派生证明的父版本与定稿版本的 parent_version_id 不一致');
    const native=await get(()=>api.songs.version(song.song_id,master.parent_version_id),`/songs/${part(song.song_id)}/versions/${part(master.parent_version_id)}`,'version_id','母带的原生父版本');
    const nativeAudio=pickByLabel(native,'audio');
    if(nativeAudio.sha256!==fin.derivation.source_audio?.sha256)refuse('derivation','原生版本的原音与派生证明的 source_audio 不一致');
    const candidate:Ref={material_id:fin.candidate.material_id,sha256:fin.candidate.sha256};
    Object.assign(base,{version_id:master.version_id,candidate});

    const releasesDir=resolve(deps.releasesDir),{slug,source:slugSource}=resolveSlug(args,song.song_id,releasesDir);
    Object.assign(base,{slug,slug_source:slugSource});
    const releaseDir=join(releasesDir,slug),manifestPath=join(releaseDir,'metadata','release_manifest.json');
    const existing=existsSync(manifestPath)?readManifest(manifestPath):null;
    if(!existing&&existsSync(join(releaseDir,'manifest.json')))refuse('manifest_legacy',`发行目录 ${releaseDir} 只有旧布局的 manifest.json：不自动迁移，请先人工确认`);
    const boundSong=existing?.acp_binding?.song_id;
    if(existing&&boundSong&&boundSong!==song.song_id)refuse('slug_other_song',`发行清单 ${slug} 已绑定另一首歌（${boundSong}），拒绝改写；换 --slug`);

    // Dry-run never writes next to the evidence or into the release folder: without --out its scratch files go to the OS temp dir.
    const workDir=resolve(args.out??(args.dryRun?join(tmpdir(),`acp-release-prepare-${slug}`):args.finishRun?join(args.finishRun,'release-prepare'):refuse('out','没有 --finish-run 时须用 --out <工作目录> 指定下载文件的位置')));
    base.work_dir=workDir;
    const files=args.finishRun?loadFinishRun(args.finishRun,song):await downloadRunFiles(api,master,native,workDir);
    // The finish run must be this finalized version's own output, not merely a similarly named one.
    sameSha(files.master,candidateAsset,'母带');
    sameSha(files.vocal,pick(master,'stem','vocal'),'人声分轨');sameSha(files.instrumental,pick(master,'stem','instrumental'),'伴奏分轨');
    sameSha(files.mix,pick(master,'stem','mix'),'混音');sameSha(files.mix_report,pick(master,'qc_report','mix_master_report'),'混音母带报告');
    sameSha(files.native_audio,nativeAudio,'原音');
    if(files.mix_float)sameSha(files.mix_float,pick(master,'stem','mix_float'),'浮点混音');
    // The source kind must be the native version's own: a plan bundle exactly when the version has one, otherwise its own ABC is the score.
    if((files.plan_bundle!==null)!==hasPlanBundle(native))refuse('finish_run_mismatch',files.plan_bundle?'finish 运行带计划包，但 Runtime 原音版本没有计划包':'finish 运行记为无计划包的原生来源，但 Runtime 原音版本有计划包');
    if(files.plan_bundle)sameSha(files.plan_bundle,pickByLabel(native,'plan_bundle'),'计划包');else sameSha(files.score_abc,pickByLabel(native,'abc'),'原生乐谱');
    if(files.source==='runtime_download'&&files.plan_bundle){
      const abc=(deps.scoreFromBundle??defaultScoreFromBundle)(readFileSync(files.plan_bundle.path));
      if(!abc)refuse('score_abc','计划包里取不出 score.abc，无法生成制作归档');
      const scorePath=join(workDir,'source','score.abc');mkdirSync(dirname(scorePath),{recursive:true});writeFileSync(scorePath,abc!);
      files.score_abc={path:scorePath,sha256:sha256Bytes(abc!)};
    }

    // ---- optional user inputs: validated before anything is written ------------------------------------------------
    const statement=args.rightsStatement?readStatement(args.rightsStatement,song.song_id):null;
    const flagCover=prepareCover(args,workDir,deps.image??defaultImage);
    // One listening session: without --cover the cover the user picked on the page; with --finish-run its pre-human timeline and the page decisions.
    const page=!args.cover||args.finishRun?await releaseChoices(api,song.song_id,master.version_id,candidate):{choices:[],state:'none' as const};
    const coverChoice=flagCover?null:page.choices.find(c=>c?.cover?.material_id)??null;
    const cover=flagCover??(coverChoice?await choiceCover(api,coverChoice,song.song_id,workDir,deps.image??defaultImage):null);
    const lyricsPrep=args.finishRun?prehumanLyrics(args.finishRun,{songId:song.song_id,versionId:master.version_id,candidate,choices:page.choices,releaseDir,now}):null;
    // Without --rights-statement: the user's standing statement for all future originals, when it applies to this song.
    const standing=statement?null:await standingStatement(deps.standingStatementPath===undefined?DEFAULT_STANDING_STATEMENT:deps.standingStatementPath,{api,song,master,native,profileArtist:(deps.profileArtist??defaultProfileArtist)()});
    // Without --genre: production_intent.release_genre of the creative dossier bound to the plan bundle; missing stays "needs genre".
    const genreFromDossier=args.genre?null:await dossierGenre(api,native);
    const genre=args.genre??genreFromDossier?.value??null;
    // The issuing subject SongService froze into the version payload (usage.subject.identity), never invented.
    // A subject of kind "unknown" (the music workspace's candidate placeholder) names no one: the artist then comes from the long-term release profile (apply-profile).
    const subjectArtist=(version:any)=>version?.usage?.subject?.kind==='unknown'?null:text(version?.usage?.subject?.identity);
    const artist=subjectArtist(master)??subjectArtist(native)??null;
    const inputsFor=(coverRef:(FileRef&{rel:string})|null,statementRef:{path:string;sha256:string}|null,production:ManifestInputs['production']):ManifestInputs=>({
      artist,genre,cover:cover&&coverRef?coverEntry(cover,coverRef):null,
      rights:statement&&statementRef?rightsInputs(statement,statementRef,song.song_id,candidate):standing?.input&&statementRef?standingRightsInputs(standing.input,statementRef,song.song_id):null,
      production:production??null,lyrics:lyricsPrep?.input?{alignment:lyricsPrep.input.alignment,lrc:lyricsPrep.input.lrc,srt:lyricsPrep.input.srt}:null});
    const inputsSummary=(coverRel_:string|null,statementRel_:string|null)=>({artist:artist?{value:artist,source:'version.usage.subject.identity'}:null,genre:args.genre??null,
      ...(genreFromDossier?{genre:genreFromDossier.value,genre_source:{source:'creative_dossier.production_intent.release_genre',dossier:genreFromDossier.dossier}}:{}),
      cover:cover?{path:coverRel_,sha256:cover.file.sha256,resize:cover.resize,input:cover.input,source:coverChoice?PAGE_CHOICE_RESOLUTION_SOURCE:'flag'}:null,
      rights_statement:statement?{path:statementRel_,sha256:statement.source.sha256,confirmed:[...statement.covers].sort(),evaluation_statement:!!statement.evaluation}
        :standing?.input?{path:statementRel_,sha256:standing.input.source.sha256,scope:STANDING_SCOPE,source:'standing_statement'}:null,
      ...(standing&&!standing.input?{standing_statement:standing.summary}:{}),
      release_choices:{state:page.state,count:page.choices.length},...(lyricsPrep?{lyrics_alignment:lyricsPrep.summary}:{})});
    const plannedStatementRel=statement?statementRel(statement):standing?.input?standingRel(standing.input):null,statementSource=statement?statement.source:standing?.input?.source??null;

    // ---- archive request --------------------------------------------------------------------------------------------
    const ancestors=await ancestorInputs(api,song.song_id,native,workDir,deps.scoreFromBundle??defaultScoreFromBundle);
    const own=(version:any):ArchiveVersionInput=>({version_id:version.version_id,parent_version_id:version.parent_version_id??null,score:files.score_abc,audio:files.native_audio,
      plan_bundle:files.plan_bundle,vocal:files.vocal,instrumental:files.instrumental});
    const versions=[...ancestors,own(native),own(master)];
    // Root first and parent links must already hold here: the python tool would only report them as a generic refusal.
    for(const [i,v] of versions.entries())if((i===0)!==(v.parent_version_id===null)||(i>0&&v.parent_version_id!==versions[i-1]!.version_id))refuse('version_chain','版本链不连续或根版本有父版本，无法归档');
    const archiveDir=chooseArchiveDir(releaseDir,candidate,master.version_id,args.dryRun?null:deps);
    const request=buildArchiveRequest({output_dir:archiveDir.dir,selected_version_id:master.version_id,versions,mix_receipt:files.mix_receipt,final_master:files.master});
    const requestPath=join(workDir,'production-archive.request.json');
    atomicWrite(requestPath,JSON.stringify(request,null,2)+'\n');
    base.files={work_dir:workDir,archive_request:requestPath};

    const outDirRel=posix(relative(releaseDir,archiveDir.dir));
    if(args.dryRun){
      const planned=(rel:string,sha256:string)=>({path:rel,sha256,rel});
      const previewInputs=inputsFor(cover?planned(coverRel(cover),cover.file.sha256):null,statementSource&&plannedStatementRel?{path:plannedStatementRel,sha256:statementSource.sha256}:null,null);
      const preview=mergeReleaseManifest(existing,{slug,song,version:master,placed:planPlaced(files,outDirRel,slug,null),evaluationRunDir:files.evaluation_dir,now,inputs:previewInputs,releasePolicy});
      return {...base,state:'dry_run',inputs:inputsSummary(cover?coverRel(cover):null,plannedStatementRel),production_record:{state:'skipped_dry_run'},archive:{state:archiveDir.reuse?'would_reuse_if_it_verifies':'would_create',request_path:requestPath,request,output_dir:archiveDir.dir},
        manifest:{path:manifestPath,created:!existing,backup:null,changes:preview.changes,needs_user_input:preview.needs_user_input,written:false},
        preflight:{ran:false,state:'skipped_dry_run'},next:`确认请求无误后去掉 --dry-run 重新运行；本次未写发行目录、未运行归档、未跑预检`};
    }

    // ---- run archive (local, free, never overwrites) ---------------------------------------------------------------
    let archiveState='reused',detail:unknown=undefined;
    if(!archiveDir.reuse){
      const run=deps.python('production-archive',request);
      if(run.refused||run.result?.passed!==true)return {...base,state:'archive_refused',message:`制作归档被拒绝：${JSON.stringify(run.result).slice(0,600)}`,
        archive:{state:'refused',request_path:requestPath,request,output_dir:archiveDir.dir,detail:run.result},next:'按拒绝原因修正后重新运行；归档目录若已部分生成，换 --slug 或人工清理后重试'};
      archiveState='created';detail=run.result;
    }
    const archivePath=join(archiveDir.dir,'archive.json'),archiveSha=fileSha(archivePath);

    // ---- an evaluation audited before its master's chain was readable is re-audited in a copy (the finish evidence stays untouched) ----
    const evaluation=files.evaluation_dir?await refreshEvaluation(files.evaluation_dir,deps):null;
    if(evaluation)files.evaluation_dir=evaluation.dir;

    // ---- copy audio into the release folder, then the manifest ------------------------------------------------------
    const placed=placeAll(files,releaseDir,slug,{rel:`${outDirRel}/archive.json`,path:archivePath,sha256:archiveSha},master);
    const coverPlaced=cover?place(cover.file,releaseDir,coverRel(cover)):null;
    const statementPlaced=statementSource&&plannedStatementRel?place(statementSource,releaseDir,plannedStatementRel):null;
    // The pre-human attempt's metadata/ and lyrics/ under the same relative paths (identical files reused; conflicts were excluded above).
    if(lyricsPrep?.input)for(const f of lyricsPrep.input.files)place(f,releaseDir,f.rel);
    // The on-chain production record: Runtime GETs only. Unavailable is reported (the preflight then still lists the proof as missing), never faked.
    let production:ManifestInputs['production']=null,productionState:NonNullable<ReleasePrepareResult['production_record']>;
    try{
      const rec=await productionRecord(api,{song,master,native,files,placed,slug});
      const recPlaced=placeBytes(rec.bytes,releaseDir,`proof/actual-production/onchain-production-record-${sha256Bytes(rec.bytes).slice(0,12)}.json`);
      production={evidence:{path:recPlaced.rel,sha256:recPlaced.sha256,kind:'actual_project',status:'verified',scope:ONCHAIN_PRODUCTION_SCOPE,schema:ONCHAIN_PRODUCTION_RECORD_SCHEMA,recorded_by:PREPARED_BY},
        provenance:rec.generated_at?{generated_at:rec.generated_at,time_basis:rec.time_basis,task_id:rec.task_id,backend:rec.backend,record_path:recPlaced.rel,record_sha256:recPlaced.sha256,recorded_by:PREPARED_BY}:null,
        ai_tool:`YuE2 / ACP / ${rec.backend}`,ai_declaration:AI_DECLARATION};
      productionState={state:rec.generated_at?'recorded':'recorded_without_generation_time',path:recPlaced.path,sha256:recPlaced.sha256};
    }catch(e){productionState={state:'unavailable',reason:String(e instanceof Error?e.message:e).slice(0,400)};}
    const merged=mergeReleaseManifest(existing,{slug,song,version:master,placed,evaluationRunDir:files.evaluation_dir,now,inputs:inputsFor(coverPlaced,statementPlaced?{path:statementPlaced.rel,sha256:statementPlaced.sha256}:null,production),releasePolicy});
    let backup:string|null=null;
    if(existing){backup=`${manifestPath}.${now.replace(/[-:]/g,'').replace(/\..*$/,'')}.bak`;
      for(let n=2;existsSync(backup);n++)backup=`${manifestPath}.${now.replace(/[-:]/g,'').replace(/\..*$/,'')}-${n}.bak`;
      copyFileSync(manifestPath,backup,constants.COPYFILE_EXCL);}
    // Only when the manifest had no lyrics file of its own (the user's file is never shadowed by a derived one).
    if(placed.lyrics_file&&merged.changes.includes('release_assets.lyrics_and_subtitles.plain_text')){
      const lyricsPath=join(releaseDir,'lyrics',placed.lyrics_file);
      if(!existsSync(lyricsPath)){mkdirSync(dirname(lyricsPath),{recursive:true});writeFileSync(lyricsPath,lyricsText(master.lyrics)+'\n');}
    }
    atomicWrite(manifestPath,JSON.stringify(merged.manifest,null,2)+'\n');
    base.files={...base.files,release_dir:releaseDir,manifest:manifestPath,master:placed.master.path,archive:archivePath};
    // New-song packages: the long-term release profile (one source of truth for platforms, terms, territory, rights and credits) replaces the placeholder plan right away.
    let releaseProfile:NonNullable<ReleasePrepareResult['release_profile']>={state:'not_applicable'};
    if(merged.manifest.release_strategy){
      const applied=await (deps.applyProfile??defaultApplyProfile)({slug,releases_dir:releasesDir});
      if(applied.ok){
        releaseProfile={state:applied.report?.changed?'applied':'unchanged',filled:(applied.report?.filled??[]).map((x:any)=>x.field),kept:applied.report?.kept??[],needs_agent:applied.report?.needs_agent??[]};
        if(applied.report?.changed)try{merged.manifest=JSON.parse(readFileSync(manifestPath,'utf8'));merged.needs_user_input=releaseNeedsUserInput(merged.manifest);
          for(const f of releaseProfile.filled??[])if(!merged.changes.includes(f))merged.changes.push(f);}catch{/* the manifest was written by the publisher CLI; an unreadable one is reported by the preflight */}
      }else releaseProfile={state:'failed',code:applied.code,message:applied.message};
    }

    // ---- read-only release preflight (also pushes release:<slug> to the pipeline page) ----------------------------
    let preflight:NonNullable<ReleasePrepareResult['preflight']>;
    try{
      const result=await deps.preflight({song_slug:slug,releases_dir:releasesDir,...(args.dbPath?{db_path:args.dbPath}:{}),...(args.materialsRoot?{materials_root:args.materialsRoot}:{})});
      preflight={ran:true,release_ready:result?.release_ready===true,findings:result?.findings??[],...(result?.pipeline_push!==undefined?{pipeline_push:result.pipeline_push}:{})};
    }catch(e){preflight={ran:false,error:String(e instanceof Error?e.message:e).slice(0,600)};}
    const common={...base,...(evaluation?{evaluation}:{}),archive:{state:archiveState,request_path:requestPath,request,output_dir:archiveDir.dir,archive_path:archivePath,archive_sha256:archiveSha,...(detail!==undefined?{detail:{passed:true,complete:(detail as any)?.complete}}:{})},
      manifest:{path:manifestPath,created:!existing,backup,changes:merged.changes,needs_user_input:merged.needs_user_input,kept_user_values:merged.kept_user_values,written:true},preflight,release_profile:releaseProfile,
      inputs:inputsSummary(coverPlaced?.rel??null,statementPlaced?.rel??null),production_record:productionState};
    if(!preflight.ran)return {...common,state:'preflight_error',message:`发行预检没有运行：${preflight.error}`,next:'发行目录与清单已写好；修复 Python/FFmpeg 环境后运行 acp music-eval release-preflight 重新预检'};
    return {...common,state:'prepared',next:preflight.release_ready
      ?'预检通过（release_ready=true）。发布仍须用户确认平台提交；release-prepare 不提交任何平台。'
      :`预检未通过：按 findings 逐项补齐（常见：封面、艺人/曲风、歌词对齐、权利核验、简介）；清单中 needs_user_input 为要补的项（简介由 Agent 按歌词写，写进清单 release_info.album_intro）。${releaseProfile.state==='failed'?`长期发行资料没有套用：${releaseProfile.message}。`:''}补齐后运行 acp music-eval release-preflight（input: {song_slug:"${slug}"}）重新预检。`};
  }catch(e){
    if(e instanceof Refusal)return {...base,state:'refused',missing:[e.missing],message:e.message};
    throw e;
  }
}

const defaultScoreFromBundle=(bytes:Buffer):Buffer|undefined=>inspectRevisionParentPlan(bytes).members.get('score.abc');

function placeAll(files:RunFiles,releaseDir:string,slug:string,archive:FileRef&{rel:string},master:any):Placed{
  const tag=(f:FileRef)=>f.sha256.slice(0,12);
  const ext=extname(files.native_audio.path)||'.bin';
  const lyricsFile=master.lyrics&&(master.lyrics.sections??[]).some((s:any)=>(s.lines??[]).length)?`${slug}_lyrics.txt`:null;
  return {original:place(files.native_audio,releaseDir,`source/original_audio-${tag(files.native_audio)}${ext}`),
    master:place(files.master,releaseDir,`master/master-${tag(files.master)}.wav`),
    vocal:place(files.vocal,releaseDir,`master/vocal-${tag(files.vocal)}.wav`),instrumental:place(files.instrumental,releaseDir,`master/instrumental-${tag(files.instrumental)}.wav`),
    mix:place(files.mix,releaseDir,`postproduction/mix-${tag(files.mix)}.wav`),report:place(files.mix_report,releaseDir,`postproduction/mix-master-report-${tag(files.mix_report)}.json`),
    mp3:files.mp3?place(files.mp3,releaseDir,`master/master-${tag(files.mp3)}.mp3`):null,
    mp3_receipt:files.mp3_receipt?place(files.mp3_receipt,releaseDir,`master/mp3-derivation-receipt-${tag(files.mp3_receipt)}.json`):null,
    archive,lyrics_file:lyricsFile};
}
/** The same shape as placeAll but nothing is copied (dry-run preview). */
function planPlaced(files:RunFiles,archiveRel:string,slug:string,_:null):Placed{
  const tag=(f:FileRef)=>f.sha256.slice(0,12),ext=extname(files.native_audio.path)||'.bin';
  const plan=(f:FileRef,rel:string)=>({path:rel,sha256:f.sha256,rel});
  return {original:plan(files.native_audio,`source/original_audio-${tag(files.native_audio)}${ext}`),master:plan(files.master,`master/master-${tag(files.master)}.wav`),
    vocal:plan(files.vocal,`master/vocal-${tag(files.vocal)}.wav`),instrumental:plan(files.instrumental,`master/instrumental-${tag(files.instrumental)}.wav`),
    mix:plan(files.mix,`postproduction/mix-${tag(files.mix)}.wav`),report:plan(files.mix_report,`postproduction/mix-master-report-${tag(files.mix_report)}.json`),
    mp3:files.mp3?plan(files.mp3,`master/master-${tag(files.mp3)}.mp3`):null,mp3_receipt:files.mp3_receipt?plan(files.mp3_receipt,`master/mp3-derivation-receipt-${tag(files.mp3_receipt)}.json`):null,
    archive:{path:`${archiveRel}/archive.json`,sha256:'0'.repeat(64),rel:`${archiveRel}/archive.json`},lyrics_file:`${slug}_lyrics.txt`};
}

/** version-archive/ when free; an existing archive is reused only when it verifies and is this very selection, else a sha-tagged sibling. */
function chooseArchiveDir(releaseDir:string,candidate:Ref,selected:string,deps:Pick<ReleasePrepareDeps,'python'>|null):{dir:string;reuse:boolean}{
  const matches=(dir:string)=>{
    const path=join(dir,'archive.json');
    if(!existsSync(path))return false;
    try{
      const doc=JSON.parse(readFileSync(path,'utf8').replace(/^\uFEFF/,''));
      if(doc.selected_version_id!==selected||doc.files?.final_master?.sha256!==candidate.sha256||doc.stage!=='final')return false;
      if(!deps)return true;
      const check=deps.python('production-archive',{verify_archive:path});
      return !check.refused&&check.result?.passed===true&&check.result?.complete===true;
    }catch{return false;}
  };
  for(const name of ['version-archive',`version-archive-${candidate.sha256.slice(0,12)}`]){
    const dir=join(releaseDir,name);
    if(!existsSync(dir))return {dir,reuse:false};
    if(matches(dir))return {dir,reuse:true};
  }
  return refuse('archive_dir_exists',`发行目录里已有 version-archive 与带摘要后缀的归档目录，且都不是这个定稿母带的有效完整归档：${releaseDir}；人工确认后清理或换 --slug`);
}

const EVALUATION_OUTPUTS=new Set(['store-audit.json','report.json','report.md','quality-report-v2.json','quality-report-v2.md']);
/** State of the master track's derivation chain in an evaluation's store audit; null when there is no audit or no master track. */
function masterDerivation(dir:string):string|null{
  try{const audit=JSON.parse(stripBom(readFileSync(join(dir,'store-audit.json'),'utf8')));
    return (audit.songs??[]).flatMap((song:any)=>song.tracks??[]).find((track:any)=>track.track_id==='master')?.derivation_chain?.state??null;}catch{return null;}
}
/** A finish run audited its master before the chain could be read without a model review (unproven derivation): the release uses a re-audit of a
 * copy in <finish run>/evaluation-release (store audit + reports rebuilt read-only from the live store), never a rewrite of the finish evidence. */
async function refreshEvaluation(dir:string,deps:ReleasePrepareDeps):Promise<{state:'current'|'reused'|'reaudited';dir:string;master_derivation:string|null}>{
  const before=masterDerivation(dir);
  if(before===null||before==='verified')return {state:'current',dir,master_derivation:before};
  const target=join(dirname(dir),'evaluation-release');
  if(existsSync(join(target,'store-audit.json'))&&existsSync(join(target,'quality-report-v2.json')))return {state:'reused',dir:target,master_derivation:masterDerivation(target)};
  rmSync(target,{recursive:true,force:true});
  cpSync(dir,target,{recursive:true,filter:path=>resolve(path)===resolve(dir)||!EVALUATION_OUTPUTS.has(basename(path))});
  await (deps.reaudit??defaultReaudit)(target);
  return {state:'reaudited',dir:target,master_derivation:masterDerivation(target)};
}
async function defaultReaudit(dir:string):Promise<void>{
  const ev=await import('@acp/runtime/song-evaluation'),data=machineConfig().dataDir;
  ev.auditSongStore(dir,{db_path:join(data,'acp.sqlite'),materials_root:join(data,'materials-v2')});
  const report=await ev.reportSongEvaluation(dir);await ev.buildMusicQualityReport(dir,report);
}
/** artist_name of release-profile.json in the Runtime config folder (ACP_CONFIG_DIR, else <data dir>/config when it exists, else <data dir>/../config). */
function defaultProfileArtist():string|null{
  const dir=machineConfig().configDir;
  try{return text(JSON.parse(stripBom(readFileSync(join(dir,'release-profile.json'),'utf8')))?.artist_name)??null;}catch{return null;}
}
/** The real `publish_cli apply-profile --write` (python child process, the same runner as the music-eval release-* wrappers). */
async function defaultApplyProfile(input:{slug:string;releases_dir:string}):ReturnType<NonNullable<ReleasePrepareDeps['applyProfile']>>{
  const {defaultPublishCliRunner}=await import('./release-wrap.ts');
  const run=await defaultPublishCliRunner(['apply-profile','--song',input.slug,'--releases-dir',input.releases_dir,'--write','--json'],{timeout_ms:120_000});
  if(run.spawn_error)return {ok:false,code:'ADAPTER_UNAVAILABLE',message:`无法启动 Python：${run.spawn_error}`};
  if(run.timed_out)return {ok:false,code:'TIMEOUT',message:'apply-profile 超时'};
  let parsed:any;try{parsed=JSON.parse(run.stdout);}catch{return {ok:false,code:'NO_JSON',message:'apply-profile 没有输出有效 JSON'};}
  if(parsed&&typeof parsed==='object'&&parsed.error)return {ok:false,code:String(parsed.error.code??'ERROR'),message:String(parsed.error.message??'').slice(0,500)};
  return {ok:true,report:parsed};
}

// ---- CLI entry -----------------------------------------------------------------------------------------------------
export async function runMusicReleasePrepare(flags:Record<string,string|boolean>,o:{baseUrl:string}):Promise<ReleasePrepareResult>{
  let args:ReleasePrepareArgs;
  try{args=releasePrepareArgs(flags);}
  catch(e){if(e instanceof Refusal)return {schema:RELEASE_PREPARE_SCHEMA,state:'refused',song_id:null,dry_run:false,missing:[e.missing],message:e.message,external_submission:false};throw e;}
  const {waitingRuntimeApi}=await import('../runtime-client.ts'),{runMusicLocalTool,runMusicEvaluationCLI}=await import('../music-eval.ts');
  const releasesDir=typeof flags['releases-dir']==='string'?resolve(flags['releases-dir']):machineConfig().releasesDir;
  return prepareRelease(args,{api:waitingRuntimeApi(o.baseUrl),releasesDir,python:(sub,input)=>runMusicLocalTool(sub,input),
    preflight:input=>runMusicEvaluationCLI('release-preflight',input,{'base-url':o.baseUrl}) as Promise<any>});
}
