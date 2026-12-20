/** `acp music-eval revision-init` / `revision-seal`: the score-revision hand-off without hand-written hashes (plan W5).
 *
 * finish writes `revision-dossier.template.json` with two placeholders (edited ABC path and sha). Filling them by hand was the
 * error-prone part. `revision-init` copies the run's score.abc to a working `edited.abc` and writes a ready-to-edit
 * `revision-dossier.json` (sha256 = "pending_seal"). The creation agent then edits ONLY `edited.abc` and the dossier's
 * `issues` / `preserve`. `revision-seal` computes the real sha256, refuses an unchanged score or empty issues, writes the sha
 * back and runs the existing local revision preflight. No provider call, no rendering, no listening verdict. */
import {createHash} from 'node:crypto';
import {existsSync,mkdirSync,readFileSync,renameSync,writeFileSync} from 'node:fs';
import {dirname,isAbsolute,join,resolve} from 'node:path';
import {inspectRevisionParentPlan} from '@acp/runtime/music-tools';

export const REVISION_DOSSIER_SCHEMA='music-revision-dossier-v1';
export const PENDING_SEAL='pending_seal';
const sha256=(bytes:Buffer|string)=>createHash('sha256').update(bytes).digest('hex');
const stripBom=(s:string)=>s.charCodeAt(0)===0xFEFF?s.slice(1):s;
const text=(v:unknown)=>typeof v==='string'&&v.trim()?v.trim():undefined;

class Refusal extends Error{constructor(readonly missing:string,message:string){super(message);}}
const refuse=(missing:string,message:string):never=>{throw new Refusal(missing,message);};
export interface RevisionHandoffDeps{
  /** score.abc of a parent plan bundle; the real inspector by default. */
  parentAbc?(bundle:Buffer):Buffer|undefined;
  /** The existing local revision preflight (music-score-revision). */
  preflight?(revision:any):any|Promise<any>;
}
const defaultParentAbc=(bundle:Buffer)=>inspectRevisionParentPlan(bundle).members.get('score.abc');

function flag(flags:Record<string,string|boolean>,name:string,required=false){
  if(flags[name]===true)refuse(name,`--${name} 需要一个值`);
  const value=typeof flags[name]==='string'?text(flags[name]):undefined;
  if(required&&!value)refuse(name,`缺少 --${name}`);
  return value;
}
function readJson(path:string,what:string):any{
  if(!existsSync(path))refuse('file',`${what}不存在：${path}`);
  try{return JSON.parse(stripBom(readFileSync(path,'utf8')));}catch{return refuse('file',`${what}不是有效 JSON：${path}`);}
}
function atomicWrite(path:string,data:string|Buffer){mkdirSync(dirname(path),{recursive:true});const tmp=`${path}.${process.pid}.tmp`;writeFileSync(tmp,data);renameSync(tmp,path);}
/** The plan bundle a dossier names, checked against its recorded sha, and the score.abc inside it. */
function parentScore(revision:any,deps:RevisionHandoffDeps,baseDir:string){
  const ref=revision?.parent_plan_bundle;
  if(!ref||typeof ref.path!=='string'||!/^[a-f0-9]{64}$/.test(ref.sha256))refuse('parent_plan_bundle','revision.parent_plan_bundle 须为 {path,sha256}');
  const path=isAbsolute(ref.path)?ref.path:resolve(baseDir,ref.path);
  if(!existsSync(path))refuse('parent_plan_bundle',`父计划包不存在：${path}`);
  const bytes=readFileSync(path);
  if(sha256(bytes)!==ref.sha256)refuse('parent_plan_bundle',`父计划包字节与 dossier 记录的 sha256 不符：${path}`);
  let abc:Buffer|undefined;try{abc=(deps.parentAbc??defaultParentAbc)(bytes);}catch(e){refuse('parent_plan_bundle',`父计划包无法解析：${String(e instanceof Error?e.message:e).slice(0,200)}`);}
  if(!abc)refuse('parent_plan_bundle','父计划包里没有原始 score.abc');
  return abc!;
}

export interface RevisionInitResult{
  schema:'music-revision-init-v1';state:'initialized'|'refused';run_dir:string|null;missing?:string[];message?:string;
  dossier_path?:string;edited_abc_path?:string;parent_abc_sha256?:string;edit_rules?:string[];next?:string;external_submission:false;
  /** Dual-model lyrics report of the finish run: final failing lines (common + consensus) and disputed lines (未达成共识), listed separately. Not part of the dossier. */
  lyrics_findings?:unknown;
}
/** Copy the run's score.abc and write a dossier with the edited path filled and the sha left as `pending_seal`. */
export function reviseInit(flags:Record<string,string|boolean>,deps:RevisionHandoffDeps={}):RevisionInitResult{
  const base:RevisionInitResult={schema:'music-revision-init-v1',state:'refused',run_dir:null,external_submission:false};
  try{
    const run=resolve(flag(flags,'from-finish',true)!);base.run_dir=run;
    const templatePath=join(run,'revision-dossier.template.json');
    const template=readJson(templatePath,'finish 的返修档案模板 revision-dossier.template.json');
    if(template?.schema!==REVISION_DOSSIER_SCHEMA||template.revision?.schema!=='music-score-revision-request-v1')refuse('template',`模板不是 ${REVISION_DOSSIER_SCHEMA} / music-score-revision-request-v1：${templatePath}`);
    const abc=parentScore(template.revision,deps,run);
    // The run's own source/score.abc is what the creation agent expects to copy; it must be the very score in the parent plan.
    const runScore=join(run,'source','score.abc');
    if(existsSync(runScore)&&!readFileSync(runScore).equals(abc))refuse('score_abc',`${runScore} 与父计划包里的原始 score.abc 不一致；该 finish 运行目录被改动过`);
    const out=resolve(flag(flags,'out')??join(run,'revision')),editedPath=join(out,'edited.abc'),dossierPath=join(out,'revision-dossier.json');
    if(existsSync(editedPath))refuse('edited_abc',`${editedPath} 已存在：拒绝覆盖已有的改谱工作副本。换 --out，或确认后手动移走`);
    if(existsSync(dossierPath))refuse('dossier',`${dossierPath} 已存在：拒绝覆盖已有的返修档案。换 --out，或确认后手动移走`);
    mkdirSync(out,{recursive:true});
    // 'wx' fails on a racing second init instead of overwriting.
    writeFileSync(editedPath,abc,{flag:'wx'});
    // `lyrics_findings` is finish's note for the creation agent, not a dossier field (the dossier schema refuses unknown keys): it is returned, not written.
    const {lyrics_findings:lyricsFindings,...dossierTemplate}=template;
    const dossier={...dossierTemplate,revision:{...template.revision,edited_abc:{path:editedPath,sha256:PENDING_SEAL}}};
    writeFileSync(dossierPath,JSON.stringify(dossier,null,2)+'\n',{flag:'wx'});
    return {...base,state:'initialized',dossier_path:dossierPath,edited_abc_path:editedPath,parent_abc_sha256:sha256(abc),...(lyricsFindings!==undefined?{lyrics_findings:lyricsFindings}:{}),
      edit_rules:['只改 edited.abc：保留段落、声部、小节数、元数据与谱面布局，只在 issues 声明的声部/小节范围内改音符',
        '在 revision-dossier.json 的 revision.issues 写明问题（voice、first_bar、last_bar、reason，及听审来源 dimension/evidence_index 或听众意见 feedback）',
        '在 revision.preserve 写明要保持不变的项','不要手填 edited_abc.sha256（保持 pending_seal）；也不要改其他字段',
        ...(lyricsFindings!==undefined?[Array.isArray((lyricsFindings as any)?.weak_lines)
          ?'歌词：lyrics_findings 是读音匹配结果（两模型较高的可信匹配率 decisive_match 须 ≥ min_match）；weak_lines 是匹配偏低的句子（写的词与模型听到的词），一次返修一并改善咬字、音节密度或换成更好唱清的词'
          :'歌词：lyrics_findings.failing_lines 是两模型最终问题（共同项+复核后一致），一次返修一并修正；lyrics_findings.disputed_lines 未达成共识，不是结论，等用户判断']:[])],
      next:`编辑 ${editedPath} 与 ${dossierPath} 的 issues/preserve 后运行：acp music-eval revision-seal --dossier ${dossierPath}`};
  }catch(e){if(e instanceof Refusal)return {...base,state:'refused',missing:[e.missing],message:e.message};throw e;}
}

export interface RevisionSealResult{
  schema:'music-revision-seal-v1';state:'sealed'|'refused'|'preflight_failed';dossier_path:string|null;missing?:string[];message?:string;
  edited_abc_sha256?:string;parent_abc_sha256?:string;preflight?:unknown;next?:string;external_submission:false;
}
/** Fill the real sha256, then run the local revision preflight on the dossier's revision request. */
export async function reviseSeal(flags:Record<string,string|boolean>,deps:RevisionHandoffDeps={}):Promise<RevisionSealResult>{
  const base:RevisionSealResult={schema:'music-revision-seal-v1',state:'refused',dossier_path:null,external_submission:false};
  try{
    const dossierPath=resolve(flag(flags,'dossier',true)!);base.dossier_path=dossierPath;
    const dossier=readJson(dossierPath,'返修档案');
    if(dossier?.schema!==REVISION_DOSSIER_SCHEMA||!dossier.revision||typeof dossier.revision!=='object'||Array.isArray(dossier.revision))refuse('dossier',`不是 ${REVISION_DOSSIER_SCHEMA}（需有 revision 对象）：${dossierPath}`);
    const revision=dossier.revision,dir=dirname(dossierPath);
    const editedRef=revision.edited_abc;
    if(!editedRef||typeof editedRef.path!=='string'||editedRef.path.startsWith('<'))refuse('edited_abc','revision.edited_abc.path 还是模板占位符或缺失；用 revision-init 生成档案');
    const editedPath=isAbsolute(editedRef.path)?editedRef.path:resolve(dir,editedRef.path);
    if(!existsSync(editedPath))refuse('edited_abc',`改谱文件不存在：${editedPath}`);
    if(!Array.isArray(revision.issues)||revision.issues.length===0)refuse('issues','revision.issues 为空：必须写明问题与修改范围后才能封印');
    const edited=readFileSync(editedPath),parent=parentScore(revision,deps,dir);
    if(edited.equals(parent))refuse('unchanged','改谱文件与父版 score.abc 字节完全相同：没有任何改动，不能封印');
    const sealed={...dossier,revision:{...revision,edited_abc:{path:editedPath,sha256:sha256(edited)}}};
    atomicWrite(dossierPath,JSON.stringify(sealed,null,2)+'\n');
    Object.assign(base,{edited_abc_sha256:sha256(edited),parent_abc_sha256:sha256(parent)});
    let preflightFn=deps.preflight;
    if(!preflightFn){const {preflightMusicScoreRevision}=await import('@acp/runtime/music-score-tools');preflightFn=r=>preflightMusicScoreRevision(r);}
    try{
      const result=await preflightFn(sealed.revision);
      return {...base,state:'sealed',preflight:result,next:`sha256 已写入 ${dossierPath}，本地返修预检通过。下一步按 produce revise 流程提交该 dossier；预检不代表听感改善。`};
    }catch(e){
      return {...base,state:'preflight_failed',message:`sha256 已写入，但本地返修预检未通过：${String(e instanceof Error?e.message:e).slice(0,800)}`,
        next:'按原因修改 edited.abc / issues / preserve 后再次运行 revision-seal（会按新内容重算 sha256）'};
    }
  }catch(e){if(e instanceof Refusal)return {...base,state:'refused',missing:[e.missing],message:e.message};throw e;}
}

export function runRevisionInit(flags:Record<string,string|boolean>){return reviseInit(flags);}
export function runRevisionSeal(flags:Record<string,string|boolean>){return reviseSeal(flags);}
