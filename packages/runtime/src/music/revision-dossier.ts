/** Revision dossiers. An edited-ABC render names the dossier that admitted its parent instead of copying
 * it; admission follows that chain to the nearest full dossier and validates it with this revision's
 * request. A parent whose plan bundle records no admitted dossier (rendered before dossiers existed)
 * takes a revision-only dossier: the request plus a review of the craft dimensions the edit touches,
 * citing the request itself. Style and lyrics are the parent's by rule and are never restated. */
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {PlatformError} from '@acp/contract';
import type {PortMaterial} from '../execution/node-execution.ts';
import {inspectRevisionParentPlan} from './revision-parent-plan.ts';

export const REVISION_DOSSIER_SCHEMA='music-revision-dossier-v1';
export type DossierRef={material_id:string;sha256:string};
/** parent: the dossier that admitted the render which produced the parent plan bundle; null when none was recorded. */
export type DossierLineage={parent:DossierRef|null;read(ref:DossierRef):Buffer;provenance:'plan_bundle_material'|'declared_offline'};
type MaterialStore={getMaterialV2(id:string):{project_id:string|null;metadata_json:Record<string,unknown>};readMaterialV2Bytes(id:string):{bytes:Buffer}};
const KEYS=['schema','parent_dossier','legacy_reason','revision','review'];
const hash=(b:Buffer)=>createHash('sha256').update(b).digest('hex');
function fail(message:string,hint:string):never{throw new PlatformError('VALIDATION_FAILED',message,hint,422);}
const isRef=(v:any):v is DossierRef=>!!v&&typeof v==='object'&&Object.keys(v).sort().join()==='material_id,sha256'&&typeof v.material_id==='string'&&v.material_id.length>0&&/^[a-f0-9]{64}$/.test(v.sha256);
export const isRevisionDossier=(doc:unknown)=>(doc as any)?.schema===REVISION_DOSSIER_SCHEMA;
function parse(bytes:Buffer){try{return JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/,''));}catch{return fail('继承的创作档案不是有效JSON','核对父版准入档案。');}}

/** The parent's admitted dossier as recorded on its plan bundle material by the render that produced it. */
export function planBundleDossierLineage(store:MaterialStore,projectId:string,planBundle:PortMaterial|undefined):DossierLineage|undefined{
 if(!planBundle)return undefined;
 const recorded=(store.getMaterialV2(planBundle.material_id).metadata_json.music_source_refs as any)?.creative_dossier;
 return{parent:recorded?{material_id:String(recorded.material_id),sha256:String(recorded.sha256)}:null,provenance:'plan_bundle_material',
  read:ref=>{if(store.getMaterialV2(ref.material_id).project_id!==projectId)fail('继承档案不属于当前项目','引用本项目父版的准入档案。');return store.readMaterialV2Bytes(ref.material_id).bytes;}};
}

/** Returns the dossier the shared validator checks and, for a revision dossier, the inherited chain (nearest first). */
export function expandRevisionDossier(doc:any,lineage:DossierLineage|undefined,actual:{style:string;lyrics:string}){
 if(!isRevisionDossier(doc))return{dossier:doc,lineage:null};
 if(!lineage)fail('返修档案只能用于带父计划的改谱渲染','此执行路径无法核对父版档案；提交完整创作档案。');
 const extra=Object.keys(doc).filter(k=>!KEYS.includes(k));if(extra.length)fail('返修档案含未知字段：'+extra.join('、'),'只写parent_dossier、legacy_reason、revision、review。');
 const declared=doc.parent_dossier??null,parent=lineage.parent;
 if(declared!==null&&!isRef(declared))fail('parent_dossier须为{material_id,sha256}或null','引用父版实际准入档案。');
 if(parent?declared?.material_id!==parent.material_id||declared?.sha256!==parent.sha256:declared!==null)
  fail(parent?`返修档案须继承父版实际准入档案 ${parent.material_id}`:'父版计划没有记录准入档案，parent_dossier须为null','不能跳过或替换父版档案。');
 if(!declared&&!(typeof doc.legacy_reason==='string'&&doc.legacy_reason.trim()))fail('父版没有准入档案时须写legacy_reason','说明父版为何没有创作档案，例如在档案规则上线前生成。');
 if(!doc.revision||typeof doc.revision!=='object'||Array.isArray(doc.revision))fail('返修档案缺revision','写入music-score-revision-request-v1。');
 const revision={...doc.revision,style:doc.revision.style??actual.style,lyrics:doc.revision.lyrics??actual.lyrics};
 const generation_input={style:actual.style,lyrics:actual.lyrics,edited_abc_sha256:revision.edited_abc?.sha256};
 const inherited:DossierRef[]=[];let ref:DossierRef|null=declared,base:any=null;
 while(ref&&!base){
  if(inherited.length>=32)fail('返修档案继承链过长','从一份完整档案重新开始。');
  const bytes=lineage.read(ref);if(hash(bytes)!==ref.sha256)fail('继承档案SHA不符：'+ref.material_id,'核对父版准入档案。');
  inherited.push(ref);const next=parse(bytes);
  if(isRevisionDossier(next))ref=isRef(next.parent_dossier)?next.parent_dossier:null;else base=next;
 }
 // A full base keeps its authored design and review; this request replaces any revision it carried.
 const dossier=base?(({revision:_r,revision_review:_rr,...rest})=>({...rest,generation_input,revision,...(doc.review!==undefined?{revision_review:doc.review}:{})}))(base)
  :{...doc,revision,generation_input};
 return{dossier,lineage:{schema:'music-revision-dossier-lineage-v1',basis:base?'full_dossier':'revision_only',parent_dossier:declared as DossierRef|null,inherited,provenance:lineage.provenance}};
}

/** CLI preflight before registration: the declared parent dossier is read from lineage_files and its
 * provenance is checked at submission. Style, lyrics and score hashes come from the request's own files. */
export function offlineRevisionDossierInput(input:any){
 const doc=input?.dossier??(typeof input?.dossier_path==='string'?parse(readFileSync(input.dossier_path)):undefined);
 if(!isRevisionDossier(doc))return null;
 const files=(Array.isArray(input.lineage_files)?input.lineage_files:[]).map((p:unknown)=>readFileSync(String(p)));
 const lineage:DossierLineage={parent:doc.parent_dossier??null,provenance:'declared_offline',
  read:ref=>files.find((b:Buffer)=>hash(b)===ref.sha256)??fail(`缺继承档案文件 ${ref.material_id}`,'用lineage_files提供父版准入档案的本地副本。')};
 const file=(ref:any,label:string)=>{if(typeof ref?.path!=='string')fail(`revision缺${label}路径`,'写入{path,sha256}。');const b=readFileSync(ref.path);if(hash(b)!==ref.sha256)fail(`${label}文件SHA不符`,'核对本地文件。');return b;};
 const bundle=file(doc.revision?.parent_plan_bundle,'parent_plan_bundle'),members=inspectRevisionParentPlan(bundle).members,parent=JSON.parse(members.get('plan.json')!.toString('utf8')).request;
 const style=input.style??parent.style,lyrics=input.lyrics??parent.lyrics,expanded=expandRevisionDossier(doc,lineage,{style,lyrics}),abc=members.get('score.abc');
 return{request:{dossier:expanded.dossier,style,lyrics,edited_abc_sha256:hash(file(doc.revision.edited_abc,'edited_abc')),parent_plan_bundle_sha256:hash(bundle),...(abc?{parent_abc_sha256:hash(abc)}:{})},lineage:expanded.lineage};
}
