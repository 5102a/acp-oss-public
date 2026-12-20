import { machineConfig } from '../machine-config.ts';
/** Import explicitly mapped existing release artifacts through the public SDK, and verify reviewed imports.
 * Registration and selection are resumable. Nothing in this file finalizes or publishes: `release-import`
 * registers/selects, `release-finalize` (kept name) only re-verifies and records `imported_not_finalized`.
 * Finalization needs the user's page acceptance (music gate spec W0 §5).
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { HttpCreativePlatformApi } from '@acp/sdk';
import { createSongApi } from '@acp/sdk/music';
import { CreateSongInput, CreateSongVersionInput } from '@acp/contract/music';
import { CreateProjectInput } from '@acp/contract';
import { buildMusicQualityReport, reportSongEvaluation } from '@acp/runtime/song-evaluation';

const hash=(b:Buffer)=>createHash('sha256').update(b).digest('hex');
function versionInput(s:any,refs:Record<string,any>){
  return CreateSongVersionInput.parse({idempotency_key:`release-import-${s.slug}-v1`,brief:s.brief,lyrics:{...s.lyrics,source_refs:[refs.lyrics]},usage:s.usage,
    assets:s.files.filter((f:any)=>f.role).map((f:any)=>({...refs[f.key],role:f.role,label:f.key,source:f.asset_source??'original',source_refs:(f.source_keys??[]).map((k:string)=>refs[k])})),
    license_snapshots:s.license_snapshots.map((l:any)=>{const {applies_to_keys,evidence_keys,...rest}=l;return {...rest,captured_at:new Date(rest.captured_at).toISOString(),applies_to:applies_to_keys.map((k:string)=>refs[k]),evidence_refs:evidence_keys.map((k:string)=>refs[k])};}),notes:s.notes});
}
export async function importReleaseCandidates(input:any,deps:{fetch?:typeof globalThis.fetch}={}){
  if(!Array.isArray(input.songs)||!input.songs.length||typeof input.project_name!=='string'||typeof input.state_path!=='string')throw Error('Expected project_name, state_path and songs');
  const base=input.runtime_url??machineConfig().runtimeUrl;
  const url=new URL(base);if(!['127.0.0.1','localhost'].includes(url.hostname))throw Error('Release import targets the local Runtime only');
  if(new Set(input.songs.map((s:any)=>s.slug)).size!==input.songs.length)throw Error('Duplicate song slug');
  // Validate every file before the first mutation.
  for(const s of input.songs){
    CreateSongInput.parse({idempotency_key:s.slug,brief:s.brief});
    if(!Array.isArray(s.files)||!s.files.length)throw Error('Missing explicit file list');
    if(new Set(s.files.map((f:any)=>f.key)).size!==s.files.length||!s.files.some((f:any)=>f.key==='master'))throw Error('Expected unique file keys and explicit master');
    for(const f of s.files)if(hash(readFileSync(resolve(f.path)))!==f.sha256)throw Error(`File changed: ${s.slug}/${f.key}`);
    versionInput(s,Object.fromEntries(s.files.map((f:any)=>[f.key,{material_id:`validation-${f.key}`,sha256:f.sha256}])));
  }
  const statePath=resolve(input.state_path),inputHash=hash(Buffer.from(JSON.stringify(input)));
  const state:any=existsSync(statePath)?JSON.parse(readFileSync(statePath,'utf8')):{schema:'release-candidate-import-v1',input_sha256:inputHash,project:null,songs:{},materials:{},pending:null};
  if(state.input_sha256!==inputHash)throw Error('Import inputs changed; preserve the original receipt');
  if(state.pending)throw Error('Previous mutation has unknown outcome; reconcile pending receipt before retry');
  mkdirSync(dirname(statePath),{recursive:true});
  const save=()=>writeFileSync(statePath,JSON.stringify(state,null,2));
  async function mutate(label:string,fn:()=>Promise<any>,commit:(value:any)=>void){
    state.pending={operation:label,started_at:new Date().toISOString()};save();
    try{const value=await fn();commit(value);state.pending=null;save();return value;}
    catch(e){state.last_error=String(e);save();throw e;}
  }
  const api=new HttpCreativePlatformApi({baseUrl:base,...(deps.fetch?{fetch:deps.fetch}:{})}),songs=createSongApi(base,deps.fetch);
  if(!state.project)await mutate('create_project',()=>api.createProject(CreateProjectInput.parse({name:input.project_name})),v=>state.project=v);
  for(const s of input.songs){
    const refs:Record<string,any>={};
    for(const f of s.files){
      const key=`${s.slug}/${f.key}`;
      if(!state.materials[key])await mutate(`register:${key}`,()=>api.registerBinaryMaterial({type_id:f.type_id,mime_type:f.mime_type,project_id:state.project.project_id,retention_class:'project',name:f.name??f.key,source:'existing-release-evidence'},readFileSync(resolve(f.path))),v=>state.materials[key]=v);
      const m=state.materials[key];if(m.sha256!==f.sha256||m.project_id!==state.project.project_id)throw Error('Registered material mismatch');
      refs[f.key]={material_id:m.material_id,sha256:m.sha256};
    }
    const current=state.songs[s.slug]??={};
    if(!current.song)await mutate(`song:${s.slug}`,()=>songs.create(state.project.project_id,{idempotency_key:`release-import-${s.slug}`,brief:s.brief}),v=>current.song=v);
    const payload=versionInput(s,refs);
    if(!current.version)await mutate(`version:${s.slug}`,()=>songs.createVersion(current.song.song_id,payload),v=>current.version=v);
    if(!current.auto_select){
      const fresh=await songs.get(current.song.song_id);
      // Product spec 1.13: an imported version is selected without a user click, by the Runtime. The Runtime's package import (/song-version-imports) does it inside the import and
      // records `auto_select` on its receipt; the songs and versions THIS command creates are selected by the Runtime's import-select route (only for the release-import- key namespace).
      // Whatever the Runtime already decided is read and reported; a song that already has another selected version is the user's decision and is left alone.
      if(fresh.selected_version_id===current.version.version_id){current.song=fresh;current.auto_select={state:'selected',via:'runtime',version_id:current.version.version_id,reason:'Runtime 已选定该版本'};}
      else if(fresh.selected_version_id!==null&&fresh.selected_version_id!==undefined)current.auto_select={state:'not_applicable',via:'runtime',version_id:current.version.version_id,reason:'这首歌已选了另一个版本：换版是用户在页面上的决定'};
      else{await mutate(`select:${s.slug}`,()=>songs.importSelect(fresh.song_id,current.version.version_id,{expected_revision:fresh.revision}),v=>{current.song=v;current.auto_select={state:'selected',via:'import-select',version_id:current.version.version_id,reason:'发行导入的自动选版（Runtime 的 import-select 路由）'};});}
      current.selected=current.auto_select.state==='selected';save();
    }
    current.audio=refs.master;save();
  }
  return {state_path:statePath,project_id:state.project.project_id,songs:Object.entries(state.songs).map(([slug,s]:any)=>({slug,song_id:s.song.song_id,version_id:s.version.version_id,version_sha256:s.version.content_sha256,audio_material_id:s.audio.material_id,selected:s.selected===true,auto_select:s.auto_select??null,finalized:false})),external_submission:false};
}

/** `music-eval release-finalize`: import verification only — it NEVER finalizes (music gate spec W0 §5).
 * Re-derives the full-audio review closure and checks, read-only, that each reviewed master is the selected
 * version's actual master. Finalization is a human act: the user approves and finalizes on the song pipeline page
 * (`acp music-eval finalize` is human_only and refused by the CLI). The command name is kept for compatibility.
 * The receipt is the new schema; a historical v1 receipt (which recorded agent finalizations) is never rewritten.
 */
export const RELEASE_IMPORT_VERIFICATION_SCHEMA='reviewed-release-import-verification-v2';
export async function verifyReviewedReleaseImports(input:any,deps:{baseUrl?:string;fetch?:typeof fetch;report?:(root:string)=>any}={}){
  if(typeof input.run_dir!=='string'||typeof input.receipt_path!=='string')throw Error('Expected run_dir and receipt_path');
  const root=resolve(input.run_dir),path=resolve(input.receipt_path);
  const manifest=JSON.parse(readFileSync(resolve(root,'manifest.json'),'utf8'));
  const report=(deps.report??((r:string)=>buildMusicQualityReport(r,reportSongEvaluation(r))))(root);
  const prior=existsSync(path)?JSON.parse(readFileSync(path,'utf8')):null;
  if(prior&&prior.schema!==RELEASE_IMPORT_VERIFICATION_SCHEMA)throw Error(`Historical receipt ${prior.schema??'unknown'} is preserved unchanged; choose a new receipt_path`);
  const state:any=prior??{schema:RELEASE_IMPORT_VERIFICATION_SCHEMA,closure_sha256:report.closure_sha256,results:[]};
  if(state.closure_sha256!==report.closure_sha256)throw Error('Changed review closure; preserve the original receipt and choose a new receipt_path');
  mkdirSync(dirname(path),{recursive:true});const save=()=>writeFileSync(path,JSON.stringify(state,null,2));
  // GET only: no finalize, select or version mutation is reachable from this command.
  const api=createSongApi(deps.baseUrl??machineConfig().runtimeUrl,deps.fetch??fetch);
  for(const track of manifest.tracks){
    if(state.results.some((r:any)=>r.track_id===track.id))continue;
    const quality=report.tracks.find((t:any)=>t.track_id===track.id);
    const accepted=quality?.rule.state==='satisfied'&&['accepted','accepted_with_minor_residuals'].includes(quality?.listening_acceptance?.state??'');
    const song=await api.get(track.song_id),version=await api.version(track.song_id,track.version_id);
    if(song.project_id!==manifest.project_id||song.selected_version_id!==track.version_id||!version.assets.some(a=>a.role==='master'&&a.material_id===track.material_id&&a.sha256===track.sha256))throw Error('Selected candidate does not match reviewed master');
    state.results.push({track_id:track.id,state:'imported_not_finalized',song_id:track.song_id,version_id:track.version_id,candidate:{material_id:track.material_id,sha256:track.sha256},audio_role:'master',
      quality_accepted:accepted,listening_acceptance:quality?.listening_acceptance?.state??null,
      // Dual-model runs: the acceptance is computed from the two models' consensus (disputed items stay pending for the user).
      ...(quality?.listening_acceptance?.basis?{listening_basis:quality.listening_acceptance.basis,listening_disputed:(quality.listening_acceptance.disputed??[]).length}:{}),quality_closure_sha256:report.closure_sha256,finalized:false,
      next:'定稿须用户本人在歌曲流水线页面认可并定稿；CLI 不提供代办入口，用 acp music-eval pipeline-status 或 acp songs get 读状态'});save();
  }
  return {...state,external_submission:false,finalization_performed:false,human_acceptance_claimed:false};
}
