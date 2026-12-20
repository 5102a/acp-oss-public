import {existsSync,readFileSync,realpathSync,statSync} from 'node:fs';
import {join,relative,isAbsolute,sep} from 'node:path';
import {PlatformError,SopPaidConsent,authorizationExpired,type GraphNode} from '@acp/contract';
import {routeNodeExecution} from '../execution/node-route.ts';
import type {SopConsentFallback} from '../sop/synthesized-consent.ts';

export function sopNodeChargeCategory(node:GraphNode|undefined):'model'|'execution'|null{
 if(!node)throw new Error('SOP_PAID_NODE_MISSING');
 if(routeNodeExecution(node).family==='material_reference')return null;
 const producer=node.params.type_id==='tool.sop.stage_producer'&&node.kind==='tool';
 if(producer&&['F1','R1','C1','E1','D1'].includes(String(node.params.stage)))return null;
 return node.kind==='agent'||(producer&&['T1','P1'].includes(String(node.params.stage)))?'model':'execution';
}

/** An operator consent gate, not an upstream wallet limit or a fake bill.
 * Re-read on every new call. Missing usage/rate must never imply free calls.
 * `autopilot`: for a project the file does not list, the start confirmation of the autopilot production that drives it (docs/plans/production-autopilot-20261111.md 7.3, point 4) is the consent for the
 * categories it covers (execution). The file always wins: a project it lists, now or at any earlier read (`protectedProjects`), is never given the confirmation's consent. `sopRunId`: see SopConsentFallback. */
export function assertSopPaidConsent(dataRoot:string,projectId:string,category:'model'|'execution',protectedProjects=new Set<string>(),requireConsent=false,autopilot?:SopConsentFallback,sopRunId?:string|null):void{
 const path=join(dataRoot,'sop','paid-consent.json');
 const reject=():never=>{throw new PlatformError('PAUSE_BUDGET_EXCEEDED','当前SOP项目未获有效收费调用许可','先确认具体费用预估与预算；不能以模型调用成功代替付费授权。',409);};
 const confirmed=():boolean=>{
  if(!autopilot||protectedProjects.has(projectId))return false;
  const c=autopilot.consentFor(projectId,sopRunId);
  return Boolean(c&&c.status==='authorized'&&c.authorization_id&&!authorizationExpired(c.expires_at,Date.now())&&c.allowed_categories.includes(category)&&c.provider_rate_verified);
 };
 if(!existsSync(path)){if(requireConsent||protectedProjects.has(projectId)){if(!confirmed())reject();}return;}
 const root=realpathSync(dataRoot),actual=realpathSync(path),rel=relative(root,actual);
 if(!rel||isAbsolute(rel)||rel==='..'||rel.startsWith('..'+sep)||!statSync(actual).isFile()||statSync(actual).size>65536)reject();
 let registry:SopPaidConsent;
 try{registry=SopPaidConsent.parse(JSON.parse(new TextDecoder('utf8',{fatal:true}).decode(readFileSync(actual))));}catch{reject();}
 for(const project of registry!.projects)protectedProjects.add(project.project_id);
 const record=registry!.projects.find(p=>p.project_id===projectId);
 if(!record){if(requireConsent||protectedProjects.has(projectId)){if(!confirmed())reject();}return;}
 if(record.status!=='authorized'||!record.authorization_id||authorizationExpired(record.expires_at,Date.now())||!record.allowed_categories.includes(category)||!record.provider_rate_verified)reject();
}

/** Remember configured projects across reloads of the registry. Removing an
 * entry/file cannot turn a previously protected project into implicit consent. */
export class SopPaidConsentGate {
 private readonly projects=new Set<string>();
 constructor(private readonly dataRoot:string,private readonly autopilot?:SopConsentFallback){
  const path=join(dataRoot,'sop','paid-consent.json');
  if(existsSync(path))for(const p of SopPaidConsent.parse(JSON.parse(readFileSync(path,'utf8'))).projects)this.projects.add(p.project_id);
 }
 assert(projectId:string,category:'model'|'execution',requireConsent=true,sopRunId?:string|null):void{assertSopPaidConsent(this.dataRoot,projectId,category,this.projects,requireConsent,this.autopilot,sopRunId);}
}
