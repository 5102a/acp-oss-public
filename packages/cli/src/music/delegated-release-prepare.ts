/** Explicit delegated FORM PREPARATION only. Never finalizes, approves, signs or submits. */
import {createHash} from 'node:crypto';
import {constants,copyFileSync,existsSync,mkdirSync,readFileSync,statSync,writeFileSync} from 'node:fs';
import {basename,isAbsolute,join,relative,resolve} from 'node:path';
import {spawnSync} from 'node:child_process';
import type {HttpCreativePlatformApi} from '@acp/sdk/client';
import type {SongApi} from '@acp/sdk/music';
import {defaultCoverImageTools} from './cover-candidates.ts';

export const DELEGATED_PACKET_SCHEMA='delegated-qishui-preparation-packet-v1';
export interface DelegatedPrepareArgs {song?:string;finishRun?:string;agentSelection?:string;delegation?:string;out?:string;genre?:string;albumIntro?:string;cover?:string;coverProvenance?:string;dryRun:boolean}
/** The three Runtime reads of the preparation: a typed subset of the SDK client. */
export type DelegatedPrepareApi=Pick<HttpCreativePlatformApi,'getMaterialV2'>&{songs:Pick<SongApi,'get'|'version'>};
export interface DelegatedPrepareDeps {api:DelegatedPrepareApi;now?():string;probeAudio?(path:string):{sample_rate:number;channels:number;bits_per_sample:number;duration:number};probeCover?(path:string):{width:number;height:number;codec?:string}}
export interface DelegatedPrepareResult {schema:'music-release-prepare-v1';state:'preparation_only'|'preparation_dry_run'|'refused';song_id:string|null;dry_run:boolean;external_submission:false;release_ready:false;preparation_ready?:boolean;missing?:string[];message?:string;packet?:{path:string;sha256:string};next?:string}
type Ref={path:string;sha256:string};
class Refused extends Error {constructor(readonly missing:string,message:string){super(message);}}
const fail=(missing:string,message:string):never=>{throw new Refused(missing,message);};
const digest=(bytes:Buffer|string)=>createHash('sha256').update(bytes).digest('hex');
const json=(path:string)=>JSON.parse(readFileSync(path,'utf8').replace(/^\uFEFF/,''));
const ref=(path:string):Ref=>({path:resolve(path).replaceAll('\\','/'),sha256:digest(readFileSync(path))});
const checked=(value:any,label:string):Ref=>{
  if(!value||typeof value.path!=='string'||!/^[a-f0-9]{64}$/.test(value.sha256??'')||!existsSync(value.path)||!statSync(value.path).isFile()||digest(readFileSync(value.path))!==value.sha256)fail(label,`${label} 的真实文件或SHA不符`);
  return ref(value.path);
};
const sourceFile=(path:string|undefined,label:string):Ref=>{if(!path||!existsSync(path)||!statSync(path).isFile())fail(label,`缺少真实 ${label} 文件`);return ref(path!);};
export function probeDelegatedAudio(path:string){
  const run=spawnSync('ffprobe',['-v','error','-select_streams','a:0','-show_entries','stream=sample_rate,channels,bits_per_sample,bits_per_raw_sample:format=duration','-of','json',path],{encoding:'utf8',windowsHide:true,timeout:30000});
  if(run.status!==0)fail('audio_probe','无法读取母带音频');
  const data=JSON.parse(run.stdout),stream=data.streams?.[0]??{};
  return {sample_rate:Number(stream.sample_rate),channels:Number(stream.channels),bits_per_sample:Number(stream.bits_per_raw_sample||stream.bits_per_sample),duration:Number(data.format?.duration)};
}
const plainLyrics=(lyrics:string)=>lyrics.split(/\r?\n/).filter(line=>!/^\s*\[[^\]]+\]\s*$/.test(line)).map(line=>line.trim()).filter(Boolean).join('\n')+'\n';

export async function prepareDelegatedRelease(args:DelegatedPrepareArgs,deps:DelegatedPrepareDeps):Promise<DelegatedPrepareResult>{
  const base:DelegatedPrepareResult={schema:'music-release-prepare-v1',state:'refused',song_id:args.song??null,dry_run:args.dryRun,external_submission:false,release_ready:false};
  try{
    if(!args.song||!args.finishRun||!args.out||!args.genre?.trim())fail('preparation_inputs','仅准备分支需要 --song、--finish-run、--out 和明确 --genre');
    // The platform intro is written by the agent from the lyrics; this packet never invents one (no 《标题》原创单曲 placeholder).
    if(!args.albumIntro?.trim()||/^《[^》]+》\s*(·[^\n]*|原创单曲。?)$/.test(args.albumIntro.trim()))fail('album_intro','仅准备分支需要 --album-intro：Agent 按歌词写的简介（不接受《标题》原创单曲 这类占位）');
    const selectionRef=sourceFile(args.agentSelection,'agent_selection'),selection=json(selectionRef.path);
    if(selection.schema!=='authorized-agent-master-selection-v1'||selection.song_id!==args.song||selection.human_approval!==false||selection.human_acceptance_created!==false||selection.decision!=='agent_selected_for_SRT_CD_and_release_preparation')fail('agent_selection','必须是当前歌曲真实的委托Agent选版，不能是或冒充真人认可');
    const masterRef=checked(selection.master,'master'),versionId=selection.song_version_id;
    if(typeof versionId!=='string'||!selection.master.material_id||selection.master_full_decode?.exit_code!==0)fail('agent_selection','选版缺少实际版本、素材或整曲解码证据');
    const delegationPath=sourceFile(args.delegation,'delegation').path,delegationBytes=readFileSync(delegationPath);
    const delegationOriginal={path:delegationPath,sha256:digest(delegationBytes)},delegationDoc=JSON.parse(delegationBytes.toString('utf8').replace(/^\uFEFF/,''));
    if(delegationDoc.schema!=='ten-original-songs-goal-v1'||delegationDoc.scope?.qishui_release_mode!=='single_exclusive_agency')fail('delegation','委托依据须为当前十首单曲独家任务原记录');
    const steering=delegationDoc.user_steering??[];
    const index=steering.findIndex((entry:any)=>entry.source==='direct_user_reply_in_current_conversation'&&typeof entry.answer_verbatim==='string'&&entry.answer_verbatim.includes('不需要我review')&&entry.answer_verbatim.includes('验证码')&&entry.answer_verbatim.includes('最终我统一来发行'));
    if(index<0)fail('delegation','未找到明确免逐首review且本人统一发行/验证码停下的用户原话');
    const finishRef=sourceFile(join(resolve(args.finishRun!),'finish.json'),'finish');
    if(selection.evidence?.finish?.sha256!==finishRef.sha256||resolve(selection.evidence.finish.path)!==resolve(finishRef.path))fail('finish_identity','选版引用的finish与当前实际文件不一致');
    const finish=json(finishRef.path),steps=finish.steps??{},registered=steps.register?.result,files=steps.files?.result,source=steps.source?.result;
    if(finish.schema!=='music-finish-steps-v2'||registered?.version_id!==versionId||registered?.material_id!==selection.master.material_id||registered?.sha256!==masterRef.sha256)fail('finish_identity','finish登记的版本/母带不等于Agent选中实际候选');
    if(checked(files?.master,'finish_master').sha256!==masterRef.sha256||steps.lyrics?.result?.verdict!=='pass')fail('lyrics_or_master','母带来源或正式唱词核验未通过');
    const dualRef=checked(selection.evidence?.dual_consensus,'dual_consensus'),dual=json(dualRef.path),masterConsensus=dual.tracks?.find((track:any)=>track.track_id==='master');
    const finalIssues=masterConsensus?.record?.summary?.final_issues;
    if(!masterConsensus||!Array.isArray(finalIssues)||finalIssues.some((issue:any)=>issue.final_tier==='major'))fail('major_findings','缺少实际双审闭环或仍有重大问题；委托不豁免重大缺陷');
    const masterReport=steps.report?.result?.tracks?.find((track:any)=>track.track_id==='master');
    if(masterReport?.state!=='satisfied'||masterReport.major_dimensions?.length||masterReport.acceptance?.major_findings?.length)fail('technical_or_major','实际母带规则未满足或有重大维度');
    const song:any=await deps.api.songs.get(args.song!),version:any=await deps.api.songs.version(args.song!,versionId);
    if(song.song_id!==args.song||version.song_id!==args.song||version.version_id!==versionId||version.project_id!==song.project_id||version.usage?.purpose!=='commercial')fail('runtime_identity','真实Runtime歌曲、版本、项目或商用用途不匹配');
    const inside=(root:string,path:string)=>{const rel=relative(resolve(root),resolve(path));return !rel.startsWith('..')&&!isAbsolute(rel);};
    if(!Array.isArray(delegationDoc.songs)||!delegationDoc.songs.some((item:any)=>item.selected_title===song.brief?.title&&typeof item.run_root==='string'&&inside(item.run_root,selectionRef.path)&&inside(item.run_root,args.finishRun!)))fail('delegation_song','当前歌曲或实际选版/finish不在委托十首任务内');
    if(source.project_id!==song.project_id)fail('finish_identity','finish来源项目与实际Song不一致');
    const asset=version.assets?.find((item:any)=>item.role==='master'&&item.material_id===selection.master.material_id&&item.sha256===masterRef.sha256);
    if(!asset)fail('master_asset','实际版本未包含精确母带素材/SHA');
    const masterMaterial=await deps.api.getMaterialV2(asset.material_id);
    if(masterMaterial.material_id!==asset.material_id||masterMaterial.sha256!==masterRef.sha256||masterMaterial.project_id!==song.project_id||masterMaterial.size_bytes!==statSync(masterRef.path).size)fail('master_asset','母带Runtime描述符与本地真实字节不符');
    const coverRef=sourceFile(args.cover,'cover'),coverProvenance=sourceFile(args.coverProvenance,'cover_provenance');
    const coverRecordPath=join(resolve(args.cover!),'..','cover-candidates.json'),coverRecord=json(sourceFile(coverRecordPath,'cover_record').path);
    const coverCandidate=coverRecord.candidates?.find((candidate:any)=>candidate.sha256===coverRef.sha256&&basename(coverRef.path)===candidate.file);
    if(coverRecord.song_id!==args.song||coverRecord.project_id!==song.project_id||!coverCandidate)fail('cover_identity','封面不是本歌已正式登记候选');
    if(coverRecord.provenance_file?.sha256!==coverProvenance.sha256)fail('cover_provenance','正式登记封面的来源SHA与所给来源不同');
    const coverProbe=(deps.probeCover??defaultCoverImageTools.probe)(coverRef.path);
    if(coverProbe.width!==3000||coverProbe.height!==3000||!['mjpeg','jpeg'].includes(coverProbe.codec??''))fail('cover_size','封面必须为真实3000×3000 JPEG，不重新制作封面');
    const coverMaterial=await deps.api.getMaterialV2(coverCandidate.material_id);
    if(coverMaterial.material_id!==coverCandidate.material_id||coverMaterial.sha256!==coverRef.sha256||coverMaterial.project_id!==song.project_id||coverMaterial.mime_type!=='image/jpeg')fail('cover_identity','真实封面Runtime归属或字节不符');
    const audio=(deps.probeAudio??probeDelegatedAudio)(masterRef.path);
    if(audio.sample_rate!==48000||audio.channels!==2||audio.bits_per_sample<24||!Number.isFinite(audio.duration)||audio.duration<=0)fail('master_format','母带必须为完整48kHz双声道至少24bit音频');
    const title=song.brief?.title,artist=version.usage?.subject?.identity;
    if(typeof title!=='string'||!title.trim()||typeof artist!=='string'||!artist.trim()||typeof source?.lyrics!=='string'||!plainLyrics(source.lyrics).trim())fail('metadata','实际标题、艺人或冻结歌词缺失');
    if(existsSync(args.out!))fail('out_exists','委托准备输出目录必须全新；旧包与失败证据不可覆盖');
    const out=resolve(args.out!),destination=(name:string)=>join(out,name).replaceAll('\\','/');
    const plannedMaster={path:destination('master.wav'),sha256:masterRef.sha256,material_id:asset.material_id,bytes:statSync(masterRef.path).size,...audio};
    const plannedCover={path:destination('cover.jpg'),sha256:coverRef.sha256,material_id:coverCandidate.material_id,width:3000,height:3000};
    const lyricsBytes=Buffer.from(plainLyrics(source.lyrics),'utf8');
    const packet:any={schema:DELEGATED_PACKET_SCHEMA,created_at:deps.now?.()??new Date().toISOString(),preparation_only:true,release_ready:false,external_submission:false,human_approval:false,submission_allowed:false,platform:'douyin',distribution_mode:'single_exclusive_agency',
      song:{song_id:song.song_id,version_id:versionId,project_id:song.project_id,title,artist},master:plannedMaster,cover:plannedCover,lyrics:{path:destination('lyrics.txt'),sha256:digest(lyricsBytes)},
      form_fields:{title,artist,genre:args.genre!.trim(),ai_tool_custom_name:'YuE2',album_intro:args.albumIntro!.trim(),lyrics:lyricsBytes.toString('utf8')},
      evidence:{selection:{path:destination('source/agent-master-selection.json'),sha256:selectionRef.sha256},delegation:{path:destination('source/delegation.batch-plan.json'),sha256:delegationOriginal.sha256},finish:finishRef,dual_consensus:dualRef,cover_record:ref(coverRecordPath),cover_provenance:coverProvenance},
      delegation:{scope:'qishui_form_prepare_only_until_user_verification_or_signing',song_id:song.song_id,version_id:versionId,master_sha256:masterRef.sha256,platform:'douyin',mode:'single_exclusive_agency',answer_verbatim:steering[index].answer_verbatim,source_pointer:`/user_steering/${index}`,allow_final_submission:false,allow_signing:false,allow_verification_action:false},
      gate_findings:[{code:'human_finalization_required',state:'retained',detail:'Runtime真人定稿为空或未满足；本包不创建或模拟真人认可。'},{code:'page_release_authorization_required',state:'retained',detail:'本包不声称已有页面授权发行；现run/guard门禁保持。'},{code:'evaluation_pending_preserved',state:steps.report?.result?.verdict??'unknown',detail:'原finish/双审/Brief分歧字节不改；Agent取舍仅记录于选版证据。'},{code:'platform_identity_verification_and_signing',state:'user_only',detail:'验证码、签署和最终提交均停止并交用户。'},{code:'current_rights_and_platform_account',state:'must_verify_before_form',detail:'本地包不证明平台登录、实名或当前发行权属无冲突。'}],
      runtime_snapshot:{selected_version_id:song.selected_version_id??null,finalized_version_id:song.finalized_version_id??null,finalization:song.finalization??null,revision:song.revision,version_content_sha256:version.content_sha256,master_material:masterMaterial,cover_material:coverMaterial},
      source_refs:{original_master:masterRef,original_cover:coverRef,original_selection:selectionRef,original_delegation:{...delegationOriginal,mutable_origin:true,exact_bytes_captured_in_evidence_snapshot:true}},
      operations:{runtime_methods:['GET'],runtime_mutations:0,models:0,media_regeneration:0,signature_actions:0,platform_submission:0,existing_release_manifest_written:false},
    };
    if(args.dryRun)return {...base,state:'preparation_dry_run',preparation_ready:true,message:'实际输入已核验；dry-run未写离线包、未改Runtime或平台。',next:'明确保留人审/签署门禁，去掉--dry-run仅生成隔离准备包。'};
    mkdirSync(join(out,'source'),{recursive:true});
    for(const [source,target] of [[masterRef.path,plannedMaster.path],[coverRef.path,plannedCover.path],[selectionRef.path,packet.evidence.selection.path]]){
      copyFileSync(source,target,constants.COPYFILE_EXCL);if(digest(readFileSync(target))!==digest(readFileSync(source)))fail('copy_sha','离线包复制后SHA不符');
    }
    writeFileSync(packet.evidence.delegation.path,delegationBytes,{flag:'wx'});
    writeFileSync(packet.lyrics.path,lyricsBytes,{flag:'wx'});
    const packetPath=destination('preparation-packet.json');writeFileSync(packetPath,JSON.stringify(packet,null,2)+'\n',{encoding:'utf8',flag:'wx'});
    return {...base,state:'preparation_only',preparation_ready:true,packet:ref(packetPath),message:'隔离离线包已备齐；未人审、未授权提交、未签署。',next:'先审查离线包；独立委托填表入口仍须核权属与账号，遇验证码/签署/最终提交停止。'};
  }catch(error){if(error instanceof Refused)return {...base,missing:[error.missing],message:error.message};throw error;}
}
