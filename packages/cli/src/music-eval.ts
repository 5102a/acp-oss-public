import { machineConfig } from './machine-config.ts';
import { PlatformError, ErrorCode } from '@acp/contract';
import { prepareSongEvaluation, runSongQC, prepareListening, reportSongEvaluation, benchmarkSongAttempts, reconcileSongReview, retireUnobservedMusicReview, auditSongStore, compareSongDerivatives } from '@acp/runtime/song-evaluation';
import { runRuntimeMusicListening } from './music/model-runtime.ts';
import { musicHumanDataRoot } from '@acp/runtime/music-tools';
import { musicRubricCatalog, initializeMusicRubric, buildMusicQualityReport, prepareHumanMusicSample, recordHumanMusicSample, exportMusicRubricStandards } from '@acp/runtime/song-evaluation';
import { join, resolve } from 'node:path';
import { readFileSync } from 'node:fs';
import { auditSongDevelopment, auditGenerationQuality, MUSIC_GENERATION_QUALITY_POLICY } from '@acp/runtime/song-evaluation';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { importReleaseCandidates, verifyReviewedReleaseImports } from './music/release-import.ts';
import {preflightMusicScoreRevision} from '@acp/runtime/music-score-tools';
import {creationListeningAudit} from '@acp/runtime/music-tools';
import {readMusicRubric} from '@acp/runtime/music-tools';
import {runMusicLocalTool} from './music/local-tool.ts';
export {runMusicLocalTool};
const clipText=(value:unknown,max:number)=>String(value??'').slice(0,max);
const isRecord=(value:unknown):value is Record<string,any>=>value!==null&&typeof value==='object'&&!Array.isArray(value);
/** The publisher preflight's per-platform block, trimmed to what the Runtime's release card accepts (state, expected, missing/in_progress as messages). */
export function platformsSummary(platforms:unknown):Record<string,unknown>|null{
  if(!isRecord(platforms))return null;
  const out:Record<string,unknown>={};
  for(const [code,entry] of Object.entries(platforms)){
    if(!/^[a-z][a-z0-9_-]{1,63}$/.test(code)||!isRecord(entry))continue;
    const messages=(list:unknown)=>(Array.isArray(list)?list:[]).map(item=>clipText(isRecord(item)?item.message:item,1000)).filter(Boolean).slice(0,50);
    out[code]={label:clipText(entry.label,80)||null,planned:entry.planned===true,expected:entry.expected===true,ready:typeof entry.ready==='boolean'?entry.ready:null,
      state:['ready','missing','in_progress','not_planned'].includes(entry.state)?entry.state:'unknown',missing:messages(entry.missing),in_progress:messages(entry.in_progress)};
  }
  return Object.keys(out).length?out:null;
}
/** The long-term release profile as the preflight saw it: status, path and bytes' sha256 (no personal values). */
export function profileSummary(profile:unknown):Record<string,unknown>|null{
  if(!isRecord(profile))return null;
  return {status:clipText(profile.status,40)||'unknown',path:clipText(profile.path,500)||null,sha256:typeof profile.sha256==='string'&&/^[0-9a-f]{64}$/.test(profile.sha256)?profile.sha256:null,
    ...(profile.error?{error:clipText(profile.error,400)}:{})};
}
/** The preflight's full checklist (release_contract.preflight_checks) as the page lists it: one CI job per check, passes included. */
export function checksSummary(checks:unknown):Array<{id:string;label:string;layer:string;state:'passed'|'failed'|'skipped';detail:string;codes?:string[]}>|null{
  if(!Array.isArray(checks))return null;
  const out=checks.filter(isRecord).filter(c=>typeof c.id==='string'&&/^[a-z0-9][a-z0-9_.:-]{0,119}$/.test(c.id)&&(c.state==='passed'||c.state==='failed'||c.state==='skipped'))
    .slice(0,80).map(c=>({id:c.id as string,label:clipText(c.label,60)||(c.id as string).slice(0,60),layer:clipText(c.layer,40)||'release',state:c.state as 'passed'|'failed'|'skipped',detail:clipText(c.detail,1000)||(c.state==='passed'?'通过':'—'),
      ...(Array.isArray(c.codes)&&c.codes.length?{codes:c.codes.filter((code:unknown)=>typeof code==='string').slice(0,20).map((code:string)=>code.slice(0,200))}:{})}));
  return out.length?out:null;
}
/** PUT release:<slug> {release_ready, findings, checks, platforms, release_profile} to the song pipeline page (spec section 3). The project comes from the release manifest's acp_binding song. */
export async function pushReleasePreflight(input:any,result:any,baseUrl:string,deps:{api?:{songs:Pick<import('@acp/sdk/music').SongApi,'get'>;music:Partial<Pick<import('@acp/sdk/music').MusicApi,'pushPipelineRun'>>}}={}):Promise<{pushed:boolean;warning?:string}>{
  try{
    const api=deps.api??(await import('./runtime-client.ts')).waitingRuntimeApi(baseUrl);
    if(!api.music.pushPipelineRun)return {pushed:false,warning:'Runtime客户端不支持状态推送'};
    const dir=typeof input.releases_dir==='string'&&input.releases_dir?resolve(input.releases_dir):machineConfig().releasesDir;
    const manifest=JSON.parse(readFileSync(join(dir,input.song_slug,'metadata','release_manifest.json'),'utf8').replace(/^\uFEFF/,''));
    const songId=manifest?.acp_binding?.song_id;
    if(typeof songId!=='string'||!songId)return {pushed:false,warning:'发行清单没有acp_binding.song_id：无法确定项目，未推送页面状态'};
    const song=await api.songs.get(songId);
    const key=`release:${input.song_slug}`;
    if(key.length>100)return {pushed:false,warning:`run_key ${key} 超过100字符，未推送页面状态`};
    const findings=Array.isArray(result.findings)?result.findings:[];
    await api.music.pushPipelineRun(key,{kind:'release_preflight',project_id:song.project_id,song_id:songId,
      ...(typeof manifest?.acp_binding?.version_id==='string'?{version_id:manifest.acp_binding.version_id}:{}),
      state:result.release_ready===true?'release_ready':'release_blocked',summary:{release_ready:result.release_ready===true,findings,checked_at:result.created_at??null,
        ...(checksSummary(result.checks)?{checks:checksSummary(result.checks)}:{}),
        // The checked release_manifest.json bytes: the page's 「授权发行」 binds to them (publish_cli refuses another manifest).
        ...(typeof result.manifest_sha256==='string'&&/^[0-9a-f]{64}$/.test(result.manifest_sha256)?{manifest_sha256:result.manifest_sha256}:{}),
        // Per platform (publish_cli verify `platforms`: expected / ready / state / missing / in_progress) and the long-term release profile summary: the release card reads them.
        ...(platformsSummary(result.platforms)?{platforms:platformsSummary(result.platforms)}:{}),
        ...(profileSummary(result.release_profile)?{release_profile:profileSummary(result.release_profile)}:{})}});
    return {pushed:true};
  }catch(e){return {pushed:false,warning:`页面状态推送失败（预检结果不受影响）：${String(e instanceof Error?e.message:e).slice(0,200)}`};}
}
export async function runMusicEvaluationCLI(sub: string | undefined, input: any, flags: Record<string,string|boolean>): Promise<unknown> {
  const root=flags['run-dir'];
  try {
    if(sub==='strategy-check')return (await import('./music/release-strategy.ts')).inspectReleaseStrategy(input??{});
    const localData=typeof flags['data-dir']==='string'?flags['data-dir']:machineConfig().dataDir;
    // 2h plan (2026-10-18): one resumable command per song, its fail-fast self check, and the title collision check.
    if(sub==='lyrics-diction'){const {lintLyricsDiction}=await import('@acp/runtime/music-tools'),{readFileSync}=await import('node:fs');
      const text=(k:string)=>typeof flags[k]==='string'?readFileSync(String(flags[k]),'utf8'):undefined,lyrics=text('lyrics');
      if(lyrics===undefined)throw Error('lyrics-diction需要--lyrics <歌词.txt>，可加--style <风格.txt>或--bpm <n>');
      return lintLyricsDiction(lyrics,{style:text('style'),bpm:flags.bpm!==undefined?Number(flags.bpm):undefined});}
    // Platform title collision (P3): the Runtime/released-song check plus the public music platforms; without --platforms the plain check below is unchanged.
    if(sub==='title-check'&&flags.platforms!==undefined){const {runTitleCheckPlatforms}=await import('./music/title-check.ts');
      return await runTitleCheckPlatforms(flags,{baseUrl:typeof flags['base-url']==='string'?flags['base-url']:machineConfig().runtimeUrl,dataDir:localData});}
    if(sub==='title-check'&&flags.platforms===undefined&&(flags.out!==undefined||flags['run-root']!==undefined))throw Error('--out、--run-root 只用于 title-check --platforms');
    if(sub==='title-check'&&(typeof flags['title-file']==='string'||flags.title===undefined)){const {titleFromFlags}=await import('./music/title-check.ts');flags={...flags,title:titleFromFlags(flags)};delete flags['title-file'];}
    if(sub==='dimensions-freeze'){const {freezeDimensions}=await import('./music/dimensions-freeze.ts');
      if(typeof flags.dossier!=='string')throw Error('dimensions-freeze 需要 --dossier <*.unfrozen.json>');
      const r=freezeDimensions({dossier:flags.dossier,...(typeof flags.out==='string'?{out:flags.out}:{}),...(typeof flags['init-out']==='string'?{initOut:flags['init-out']}:{}),...(typeof flags['run-root']==='string'?{runRoot:flags['run-root']}:{})});
      return {schema:'music-dimensions-freeze-result-v1',ok:true,...r};}
    if(sub==='doctor'||sub==='title-check'){const m=await import('./music/auto.ts'),o={baseUrl:typeof flags['base-url']==='string'?flags['base-url']:machineConfig().runtimeUrl,dataDir:localData};
      return sub==='doctor'?await m.runMusicDoctor(input,o):await m.runMusicTitleCheck(flags,o);}
    if(sub==='finish'){const {runMusicFinish}=await import('./music/finish.ts');return await runMusicFinish(input,{baseUrl:typeof flags['base-url']==='string'?flags['base-url']:machineConfig().runtimeUrl});}
    if(sub==='r2t2-cpu'){const {transcribeMusicCPU}=await import('./music/r2t2-cpu.ts');return await transcribeMusicCPU(input,{baseUrl:typeof flags['base-url']==='string'?flags['base-url']:machineConfig().runtimeUrl});}
    if(sub==='revision-preflight')return preflightMusicScoreRevision(input,{data_root:typeof flags['data-dir']==='string'?flags['data-dir']:musicHumanDataRoot()});
    if(sub==='song-map'){const {songMapCommand}=await import('@acp/runtime/music-score-tools');return songMapCommand(input);}
    if(sub==='separate-stems'){const {runRuntimeMusicStems}=await import('./music/stems-runtime.ts');return await runRuntimeMusicStems(input,typeof flags['base-url']==='string'?flags['base-url']:machineConfig().runtimeUrl);}
    if(sub==='dimensions'||sub==='creative-preflight'||sub==='mix-master'||sub==='production-archive') {
      // A revision dossier is expanded against its parent dossier before the shared validator sees it.
      let lineage:unknown=null;
      if(sub==='creative-preflight'){const {offlineRevisionDossierInput}=await import('@acp/runtime/music-score-tools');const expanded=offlineRevisionDossierInput(input);if(expanded){input=expanded.request;lineage=expanded.lineage;}}
      const {refused,result}=runMusicLocalTool(sub,input);
      if(refused)throw Error(JSON.stringify(lineage?{...result,revision_lineage:lineage}:result));
      return lineage?{...result,revision_lineage:lineage}:result;
    }
    if(sub==='distribution-ledger'||sub==='distribution-check'){
      const args=[fileURLToPath(new URL('../../../scripts/music_publisher/publish_cli.py',import.meta.url)),sub==='distribution-ledger'?'ledger':'distribution-check'];
      if(sub==='distribution-check'){
        if(typeof input.song_slug!=='string'||typeof input.platform!=='string')throw Error('需要song_slug和platform');
        args.push('--song',input.song_slug,'--platform',input.platform);
        if(input.at)args.push('--at',input.at);
      }
      const run=spawnSync(machineConfig().python,['-X','utf8',...args],{encoding:'utf8',timeout:180000,maxBuffer:4*1024*1024});
      if(run.error||![0,2].includes(run.status??-1))throw Error('发行台账检查执行失败');
      const result=JSON.parse(run.stdout);if(result.error)throw Error(result.error.message);return result;
    }
    if(sub==='release-import')return await importReleaseCandidates(input);
    // Kept name, verification only: it never finalizes (music gate spec W0 §5).
    if(sub==='release-finalize')return await verifyReviewedReleaseImports(input);
    // `finalize` is human_only (selecting and finalizing are the user's page decisions): index.ts refuses it with exit 22 before any dispatch, so there is no handler here.
    // Plan W5: no hand-written JSON hand-offs. release-prepare = archive request + manifest acp_binding + preflight of a human-finalized song.
    if(sub==='release-prepare'){const {runMusicReleasePrepare}=await import('./music/release-prepare.ts');
      return await runMusicReleasePrepare(flags,{baseUrl:typeof flags['base-url']==='string'?flags['base-url']:machineConfig().runtimeUrl});}
    // Lyrics alignment creates a local ASR draft; model review is explicit opt-in.
    if(sub==='lyrics-align'){const {runMusicLyricsAlign}=await import('./music/lyrics-align.ts');
      return await runMusicLyricsAlign(flags,{baseUrl:typeof flags['base-url']==='string'?flags['base-url']:machineConfig().runtimeUrl});}
    if(sub==='revision-init'){const {runRevisionInit}=await import('./music/revision-handoff.ts');return runRevisionInit(flags);}
    if(sub==='revision-seal'){const {runRevisionSeal}=await import('./music/revision-handoff.ts');return await runRevisionSeal(flags);}
    if(sub==='release-preflight'){
      if(typeof input.song_slug!=='string'||!input.song_slug)throw Error('需要 song_slug');
      const args=[fileURLToPath(new URL('../../../scripts/music_publisher/publish_cli.py',import.meta.url)),
        'verify','--song',input.song_slug,'--json'];
      for(const [field,flag] of [['releases_dir','--releases-dir'],['db_path','--db-path'],['materials_root','--materials-root']] as const){
        if(input[field]!==undefined){if(typeof input[field]!=='string'||!input[field])throw Error(`${field}须为路径文本`);args.push(flag,input[field]);}
      }
      const run=spawnSync(machineConfig().python,['-X','utf8',...args],{encoding:'utf8',timeout:180000,maxBuffer:4*1024*1024});
      if(run.error||![0,2].includes(run.status??-1))throw Error('发行预检执行失败；检查Python与FFmpeg环境');
      const result=JSON.parse(run.stdout);if(result.error)throw Error(result.error.message);
      // Display-only snapshot for the song pipeline page; a failed push is reported, never an error.
      result.pipeline_push=await pushReleasePreflight(input,result,typeof flags['base-url']==='string'?flags['base-url']:machineConfig().runtimeUrl);
      return result;
    }
    if(sub==='rubric')return musicRubricCatalog();
    if(sub==='quality-profile')return input.config_path?auditGenerationQuality(JSON.parse(readFileSync(resolve(input.config_path),'utf8'))):MUSIC_GENERATION_QUALITY_POLICY;
    if(sub==='prepare')return await prepareSongEvaluation(input);
    if(sub==='benchmark')return benchmarkSongAttempts(input);
    if(typeof root!=='string'||!root)throw Error('需要 --run-dir <评测目录>');
    if(sub==='target-audit'){const {auditMusicTargets}=await import('./music-target-audit.ts');return auditMusicTargets(root,input);}
    if(sub==='stem-audit'){const {auditInstrumentalStem}=await import('./music/stem-audit.ts');return auditInstrumentalStem(root,input);}
    if(sub==='rubric-init')return initializeMusicRubric(root,input??{});
    if(sub==='prescreen'){const {runLinePrescreen}=await import('@acp/runtime/music-score-tools');return runLinePrescreen(root,input);}
    if(sub==='development')return auditSongDevelopment(root,input);
    if(sub==='dimensions-audit')return creationListeningAudit(reportSongEvaluation(root),readMusicRubric(root).plan.creation_dimensions);
    if(sub==='rubric-doc')return exportMusicRubricStandards(root);
    if(['quality-report','human-plan','human-record'].includes(sub??'')){
      const dataRoot=typeof flags['data-dir']==='string'?flags['data-dir']:musicHumanDataRoot();
      if(sub==='human-record'){const receipt=await recordHumanMusicSample(root,{closure_sha256:input?.closure_sha256},input,dataRoot,process.env.ACP_SOP_HUMAN_TOKEN??'',{baseUrl:typeof flags['base-url']==='string'?flags['base-url']:process.env.ACP_URL});return {receipt,report:buildMusicQualityReport(root,reportSongEvaluation(root),{dataRoot})};}
      const report=buildMusicQualityReport(root,reportSongEvaluation(root),{dataRoot});
      if(sub==='human-plan')return prepareHumanMusicSample(root,report,input);
      return report;
    }
    if(sub==='qc')return await runSongQC(root);
    if(sub==='pack')return await prepareListening(root);
    // Both models share the target Runtime's source, permission, maintenance and durable request boundary.
    if(sub==='listen'){
      return await runRuntimeMusicListening(root,input,{baseUrl:typeof flags['base-url']==='string'?flags['base-url']:machineConfig().runtimeUrl,
        dataRoot:typeof flags['data-dir']==='string'?flags['data-dir']:process.env.ACP_DATA_DIR});
    }
    if(sub==='reconcile')return input.retire_unobserved===true?retireUnobservedMusicReview(root,input):reconcileSongReview(root,String(input.review_id??''));
    if(sub==='audit')return auditSongStore(root,input);
    if(sub==='compare')return compareSongDerivatives(root);
    if(sub==='report')return reportSongEvaluation(root);
    throw Error('使用 doctor|title-check|lyrics-diction|finish|finalize|release-prepare|lyrics-align|revision-init|revision-seal|creative-preflight|revision-preflight|song-map|prescreen|production-archive|mix-master|prepare|qc|pack|listen|reconcile|audit|compare|report|benchmark|rubric|rubric-init|rubric-doc|quality-report|human-plan|human-record|development|quality-profile|release-preflight');
  }catch(e){throw classifyMusicEvalError(e,sub);}
}
const CONNECTION_FAILURE=/ECONNREFUSED|fetch failed|UND_ERR_\w+|ETIMEDOUT/;
/** Error classes (P1): a PlatformError keeps its own code; an unreachable Runtime is ADAPTER_UNAVAILABLE (exit 6); an error that carries a platform code
 * (a plain Error built from a Runtime answer: code + HTTP status) keeps that code and so its exit code (RUNTIME_BUSY 7, RUNTIME_MAINTENANCE 26, PAID_* 27-29, ...);
 * only what nothing classified stays a rule refusal (VALIDATION_FAILED, exit 2) - an agent that reads exit 2 fixes its input instead of waiting or reconciling. */
export function classifyMusicEvalError(e:unknown,sub?:string):PlatformError{
  if(e instanceof PlatformError)return e;
  if(isConnectionFailure(e))return new PlatformError('ADAPTER_UNAVAILABLE',String(e),'Runtime 不可达：检查 Runtime 是否在运行、--base-url；Runtime 进程不在线时用 acp service runtime-start 拉起（已在线时它什么都不做）',503);
  const carried=platformCodeOf(e);
  if(carried){
    const {code,status}=carried,fix=(e as {fix?:unknown}).fix;
    return new PlatformError(code,(e as Error).message,typeof fix==='string'&&fix?fix:`Runtime 返回 ${code}${status?`（HTTP ${status}）`:''}：按错误信息处理；保留原请求，结果未知先查原任务；RUNTIME_BUSY、RUNTIME_MAINTENANCE 稍后重跑同一条命令（参数见 acp music-eval${sub?' '+sub:''} --help）。`,status??400);
  }
  return new PlatformError('VALIDATION_FAILED',String(e),`运行 acp music-eval${sub?' '+sub:''} --help 修正当前命令；保留原请求，结果未知先查原任务。`,422);
}
const PLATFORM_CODES:ReadonlySet<string>=new Set(ErrorCode.options);
/** The platform code a plain Error carries from a Runtime answer: a known code, or any UPPER_SNAKE code with an HTTP status (a newer Runtime's code is kept, not renamed). */
function platformCodeOf(e:unknown):{code:string;status:number|undefined}|null{
  if(!(e instanceof Error))return null;
  const {code,status}=e as {code?:unknown;status?:unknown};
  if(typeof code!=='string')return null;
  const http=typeof status==='number'&&Number.isInteger(status)&&status>=100&&status<600?status:undefined;
  return PLATFORM_CODES.has(code)||(http!==undefined&&/^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/.test(code))?{code,status:http}:null;
}
/** A failed connection (not an HTTP error answer): the code or message of the error or one of its causes names a refused / timed-out socket. */
export function isConnectionFailure(e:unknown):boolean{
  for(let cause:any=e,depth=0;cause!==undefined&&cause!==null&&depth<5;cause=cause.cause,depth++){
    if(typeof cause.code==='string'&&CONNECTION_FAILURE.test(cause.code))return true;
    if(cause instanceof Error&&CONNECTION_FAILURE.test(cause.message))return true;
  }
  return false;
}
