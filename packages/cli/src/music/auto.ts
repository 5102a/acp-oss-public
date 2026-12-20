import { machineConfig } from '../machine-config.ts';
/** The music doctor, the title checks and the directory run lock (separate-stems). The old T8 auto that lived here was deleted (2026-11-07). */
import {createHash} from 'node:crypto';
import {existsSync,mkdirSync,readFileSync,readdirSync,rmSync,statfsSync,writeFileSync} from 'node:fs';
import {createConnection} from 'node:net';
import {spawnSync} from 'node:child_process';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import type {HttpCreativePlatformApi} from '@acp/sdk/client';
import type {MusicApi} from '@acp/sdk/music';
import type {SystemApi} from '@acp/sdk/system';
import {defaultOmpOmniOptions,readOmpReviewProvider} from '@acp/runtime/media-tools';

type Listening={omp_cli:string;omp_cli_sha256:string;omp_agent_dir:string};
export type DoctorCheck={id:string;ok:boolean;detail:string;fix?:string;skipped?:boolean};
export type DoctorResult={schema:'music-doctor-v1';ok:boolean;checks:DoctorCheck[];checked_at:string};
export type DoctorInput={binding_id?:string;listening?:Listening;model_review?:boolean;title?:string;song_id?:string;project_id?:string};
/** The Runtime reads of the doctor and the title check: a typed subset of the SDK client. */
export type DoctorApi=Pick<HttpCreativePlatformApi,'getPaidSubmissionPolicy'|'getPaidCaps'>&{system:Pick<SystemApi,'getHealthz'|'getMaintenance'>;music:Pick<MusicApi,'bindings'|'pipelineSongs'>};
export type DoctorDeps={api:DoctorApi;dataDir:string;now():string;
  tcp(port:number):Promise<boolean>;run(cmd:string,args:string[]):boolean;freeBytes(path:string):number;exists(path:string):boolean;fileSha(path:string):string|null;
  /** null when secondary audio reviewer can run through OMP (CLI present, review provider configured); otherwise the problem. */
  qwenOmp():string|null;
  releaseTitles():Array<{slug:string;title:string}>};

/** Optional standing rights statement file configured by the local operator (never bundled in the public repo). */
export const STANDING_RIGHTS={path:process.env.ACP_STANDING_RIGHTS_PATH??'',sha256:process.env.ACP_STANDING_RIGHTS_SHA256??''};
const REPO=fileURLToPath(new URL('../../../../',import.meta.url));
const resolveGatewayEndpoint=()=>{const raw=process.env.ACP_LLM_BASE_URL??process.env.ANTHROPIC_BASE_URL??'http://127.0.0.1:4000';try{const u=new URL(raw);return{url:u.origin,host:u.hostname,port:u.port?Number(u.port):u.protocol==='https:'?443:80};}catch{return{url:'http://127.0.0.1:4000',host:'127.0.0.1',port:4000};}};
const MIN_FREE_BYTES=5*1024**3;
const sha=(b:Buffer|string)=>createHash('sha256').update(b).digest('hex');
const fail:(message:string)=>never=message=>{throw Error(message);};
const readJson=(p:string)=>JSON.parse(readFileSync(p,'utf8').replace(/^\uFEFF/,''));
const message=(e:unknown)=>String(e instanceof Error?e.message:e).slice(0,300);
const status=(e:any)=>typeof e?.status==='number'?e.status:null;

// ---- titles ------------------------------------------------------------------------------------------------------------------

/** Width, case, spaces and punctuation never make two titles different. */
export const normalizeTitle=(title:string)=>title.normalize('NFKC').replace(/[\s\p{P}\p{S}]/gu,'').toLowerCase();
/** In-flight or released songs whose title normalizes to the same text (the song itself excluded). Platform catalogs are checked separately (title_collision_check.py). */
export function titleCollisions(title:string,o:{songs:Array<{song_id:string;title:string}>;releases:Array<{slug:string;title:string}>;ownSongId?:string|null}){
  const n=normalizeTitle(title);
  return [...o.songs.filter(s=>s.song_id!==o.ownSongId&&normalizeTitle(s.title)===n).map(s=>`Runtime歌曲 ${s.song_id}`),...o.releases.filter(r=>normalizeTitle(r.title)===n).map(r=>`已发行 ${r.slug}`)];
}

// ---- doctor -------------------------------------------------------------------------------------------------------------------

export async function runDoctor(input:DoctorInput,deps:DoctorDeps):Promise<DoctorResult>{
  const checks:DoctorCheck[]=[],add=(c:DoctorCheck)=>{checks.push(c);};
  const get=async<T>(call:()=>Promise<T>)=>{try{return {ok:true as const,value:await call()};}catch(e){return {ok:false as const,status:status(e),error:message(e)};}};
  const health=await get(()=>deps.api.system.getHealthz());
  add({id:'runtime',ok:health.ok&&health.value.ok===true,detail:health.ok?'Runtime 在线':`Runtime 不可用：${(health as any).error}`,fix:`启动 Runtime（计划任务 ${machineConfig().runtimeTaskName}）后再运行`});
  if(health.ok){
    const m=await get(()=>deps.api.system.getMaintenance());
    if(m.ok)add({id:'maintenance',ok:m.value.state==='normal',detail:`Runtime 维护状态 ${m.value.state}`,fix:'Runtime 正在排空（维护窗口）：等工程会话完成重启后再开始'});
    else add({id:'maintenance',ok:true,skipped:true,detail:m.status===404?'Runtime 不支持维护状态查询（旧版），跳过':`维护状态不可读：${m.error}`});
  }
  if(health.ok){
    // Server-side paid gate (informational: never fails the doctor). Runtimes without the gate have no such route and add no check.
    const policy=await get(()=>deps.api.getPaidSubmissionPolicy());
    if(policy.ok){
      const music=policy.value.domains.music_render;let detail=`服务端付费闸门：music_render 为 ${music?.mode ?? '未知'}，每首上限 ${music?.cap ?? '未知'} 次成功渲染`;
      if(input.project_id&&input.song_id){
        const caps=await get(()=>deps.api.getPaidCaps(input.project_id!,`song:${input.song_id}`));
        const cap=caps.ok?caps.value.caps[0]?.cap:null;
        if(cap)detail+=`；本歌已成功 ${cap.used}、在途 ${cap.in_flight}、已预留 ${cap.reserved}、连续失败 ${cap.failure_streak}，剩余 ${cap.remaining ?? '不限'}`;
      }
      add({id:'paid_quota',ok:true,detail});
    }
  }
  // The native YuE2 cloud bindings as the Runtime lists them (acp music-workspace bindings).
  if(input.binding_id){
    const listed=health.ok?await get(()=>deps.api.music.bindings()):null,ids=listed?.ok?listed.value.bindings.map(b=>b.binding_id):[];
    add({id:'binding',ok:ids.includes(input.binding_id),detail:ids.includes(input.binding_id)?`云端绑定 ${input.binding_id}`:listed?.ok?`没有云端绑定 ${input.binding_id}`:`读不到云端绑定列表：${listed?(listed as {error:string}).error:'Runtime 不可用'}`,
      fix:ids.length?`可用绑定：${ids.join('、')}`:'用 acp music-workspace bindings 看原生 YuE2 云端绑定'});
  }
  if(input.model_review===true){
  const gw=resolveGatewayEndpoint();
  add({id:'gemini_proxy',ok:await deps.tcp(gw.port),detail:`评审网关 ${gw.url}`,fix:'检查 ACP_LLM_BASE_URL 配置的评审网关与网络连接'});
  const qwen=deps.qwenOmp();
  add({id:'qwen_omp',ok:qwen===null,detail:qwen===null?'次级评审经 OMP（reviewer-secondary）可用':`次级评审经 OMP 不可用：${qwen}`,fix:'配置 ACP_OMP_CLI、ACP_OMP_AGENT_DIR 与本地评审 provider'});
  if(input.listening){const l=input.listening,actual=deps.fileSha(l.omp_cli);
    add({id:'omp',ok:actual===l.omp_cli_sha256&&deps.exists(l.omp_agent_dir),detail:actual===null?`OMP CLI 不存在：${l.omp_cli}`:actual!==l.omp_cli_sha256?'OMP CLI 的 SHA 与配置不符（OMP 升级过）':'OMP CLI 与 agent 目录正常',fix:'核对 listening.omp_cli / omp_cli_sha256 / omp_agent_dir'});}
  }
  if(STANDING_RIGHTS.path&&STANDING_RIGHTS.sha256){
    const rights=deps.fileSha(join(REPO,STANDING_RIGHTS.path));
    add({id:'standing_rights',ok:rights===STANDING_RIGHTS.sha256,detail:rights===null?'长期权利声明文件不存在':rights===STANDING_RIGHTS.sha256?'长期权利声明可用':'长期权利声明 SHA 已变化',fix:'长期权利声明由本地操作者自行维护；SHA 变化时请人工核对'});
  }
  const free=deps.freeBytes(deps.dataDir);
  add({id:'disk',ok:free>=MIN_FREE_BYTES,detail:`数据盘可用 ${(free/1024**3).toFixed(1)} GB`,fix:'清理磁盘到至少 5 GB'});
  for(const [id,cmd,args,fix] of [['ffmpeg','ffmpeg',['-version'],'安装 ffmpeg 并加入 PATH'],['ffprobe','ffprobe',['-version'],'安装 ffprobe 并加入 PATH'],
    ['whisper',machineConfig().python,['-c','import whisper'],'在 Python 环境安装 openai-whisper（时间轴对齐用）']] as const)
    add({id,ok:deps.run(cmd,[...args]),detail:`${cmd} ${args.join(' ')}`,fix});
  if(input.title){
    let songs:Array<{song_id:string;title:string}>=[];
    if(health.ok)try{songs=(await deps.api.music.pipelineSongs()).songs.map(s=>({song_id:String(s.song_id),title:String(s.title??'')}));}catch{}
    const hits=titleCollisions(input.title,{songs,releases:deps.releaseTitles(),ownSongId:input.song_id??null});
    add({id:'title',ok:!hits.length,detail:hits.length?`标题「${input.title}」与 ${hits.join('、')} 重名`:`标题「${input.title}」未与在制或已发行歌曲重名`,fix:'换一个标题（平台撞名另由 title_collision_check.py 检查）'});
  }
  return {schema:'music-doctor-v1',ok:checks.every(c=>c.ok),checks,checked_at:deps.now()};
}

// ---- default dependencies ---------------------------------------------------------------------------------------------------------

const tcpOpen=(port:number)=>new Promise<boolean>(done=>{const gw=resolveGatewayEndpoint();const s=createConnection({host:gw.host,port});const end=(ok:boolean)=>{s.destroy();done(ok);};s.setTimeout(1500,()=>end(false));s.once('connect',()=>end(true));s.once('error',()=>end(false));});

/** The doctor's Runtime client: fail fast, the doctor must see a draining or restarting Runtime as it is, not wait it out. */
export const DOCTOR_TIMEOUT_MS=30_000;
/** Everything the doctor checks on this machine (ports, disk, tools, releases); the Runtime client is the caller's: `{api: failFastRuntimeApi(url, DOCTOR_TIMEOUT_MS), ...await localDoctorDeps(o)}`. */
export async function localDoctorDeps(o:{dataDir:string}):Promise<Omit<DoctorDeps,'api'>>{
  const releasesDir=join(o.dataDir,'..','releases');
  return {dataDir:o.dataDir,now:()=>new Date().toISOString(),tcp:tcpOpen,
    run:(cmd,args)=>{const r=spawnSync(cmd,args,{timeout:60000,windowsHide:true,stdio:'ignore'});return !r.error&&r.status===0;},
    freeBytes:path=>{try{const s=statfsSync(path);return Number(s.bavail)*Number(s.bsize);}catch{return 0;}},exists:path=>existsSync(path),
    fileSha:path=>existsSync(path)?sha(readFileSync(path)):null,
    qwenOmp:()=>{const opts=defaultOmpOmniOptions();if(!existsSync(opts.cliPath))return `OMP CLI 不存在：${opts.cliPath}`;try{readOmpReviewProvider(opts.agentDir);return null;}catch(e){return message(e);}},
    releaseTitles:()=>{if(!existsSync(releasesDir))return [];return readdirSync(releasesDir).flatMap(slug=>{const p=join(releasesDir,slug,'metadata','release_manifest.json');
      try{const title=readJson(p)?.release_info?.title;return typeof title==='string'&&title?[{slug,title}]:[];}catch{return [];}});}};
}

export async function runMusicDoctor(input:any,o:{baseUrl:string;dataDir:string}){
  const {failFastRuntimeApi}=await import('../runtime-client.ts');
  return await runDoctor(input??{},{api:failFastRuntimeApi(o.baseUrl,DOCTOR_TIMEOUT_MS),...await localDoctorDeps(o)});
}

export async function runMusicTitleCheck(flags:Record<string,string|boolean>,o:{baseUrl:string;dataDir:string}){
  const title=typeof flags.title==='string'?flags.title.trim():'',songId=typeof flags.song==='string'?flags.song:undefined;
  if(!title)fail('title-check 需要 --title <标题> [--song <song_id>]');
  const {failFastRuntimeApi}=await import('../runtime-client.ts');
  const r=await runDoctor({title,song_id:songId},{api:failFastRuntimeApi(o.baseUrl,DOCTOR_TIMEOUT_MS),...await localDoctorDeps(o),tcp:async()=>true,run:()=>true,freeBytes:()=>Number.MAX_SAFE_INTEGER,fileSha:()=>STANDING_RIGHTS.sha256});
  const check=r.checks.find(c=>c.id==='title')!;
  return {schema:'music-title-check-result-v1',title,normalized:normalizeTitle(title),ok:check.ok,detail:check.detail};
}

// ---- run lock (P4) -------------------------------------------------------------------------------------------------------------------
/** `<run_root>/.auto.lock` holds the pid of the process that works in this directory (plain pid, exclusive create).
* A live other holder means this process must not work there in parallel; a dead one is taken over. */
export const AUTO_LOCK_FILE='.auto.lock';
const heldLocks=new Set<string>();
export type AutoLock={held:true;release():void;took_over_pid:number|null}|{held:false;pid:number|null;path:string};
export function acquireAutoLock(runRoot:string,o:{pid?:number;alive?:(pid:number)=>boolean}={}):AutoLock{
  const root=resolve(runRoot),path=join(root,AUTO_LOCK_FILE),pid=o.pid??process.pid,alive=o.alive??(n=>{try{process.kill(n,0);return true;}catch(e:any){return e?.code==='EPERM';}});
  // The same process asking twice is a concurrent second driver, never a stale lock.
  if(heldLocks.has(path))return {held:false,pid,path};
  mkdirSync(root,{recursive:true});
  let tookOver:number|null=null;
  for(let tries=0;tries<3;tries++){
    try{writeFileSync(path,String(pid),{flag:'wx'});heldLocks.add(path);
      return {held:true,took_over_pid:tookOver,release:()=>{heldLocks.delete(path);try{if(readFileSync(path,'utf8').trim()===String(pid))rmSync(path,{force:true});}catch{}}};}
    catch(e:any){if(e?.code!=='EEXIST')throw e;}
    let other:number|null=null;try{const text=readFileSync(path,'utf8').trim();other=/^\d+$/.test(text)?Number(text):null;}catch{}
    if(other!==null&&other!==pid&&alive(other))return {held:false,pid:other,path};
    tookOver=other;rmSync(path,{force:true});
  }
  return {held:false,pid:null,path};
}
