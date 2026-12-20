import{SopBudgetAmendments}from'./budget-amendments.ts';
import type{SopBudgetCeilingPort,SopBudgetSnapshot,SopConsentFallback}from'./synthesized-consent.ts';
import type{SopProfileOperatorAuthority}from'./profile-refresh.ts';
import{SopBudgetSetRequest}from'@acp/contract';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join, relative, isAbsolute, sep } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { PlatformError, SopPaidConsent, SopCloudPlan, authorizationExpired } from '@acp/contract';
import { SopRunningHubBudgetSummary } from '@acp/contract/sop';
import { snapshotHash } from '../execution/json-snapshot.ts';
import { chargeOf, currentRateEpoch, receiptFacts } from '../execution/runninghub-rates.ts';

/**
 * docs/product-spec.md 5.4 (user 2026-11-07): a paid 漫剧 task holds no up-front reserve. The ceiling counts what RunningHub charged (the receipt's RH coins);
 * a cn task paid in points (0 RH coins on the receipt, billed seconds > 0) counts as ceil(rate × seconds) at its epoch's rate, never as 0.
 * Rows written under the old policy (fixed 200 / 150 / 750 coin reserves) keep that reserve until their receipt settles them.
 */
const UNIT=1_000_000, POLICY='rh-actual-spend-v2' as const;
export const SOP_LEGACY_RESERVE_POLICY='conservative-rh-reserve-v1' as const;
export const SOP_BUDGET_COST_BASIS='按 RunningHub 回执实收的 RH 币计入上限，提交前不预留；国内站扣积分的任务（回执 0 币、有运行秒数）按当期费率×运行秒数向上取整折算，不按 0 计';
type TaskType='image'|'voice'|'video';
/** The RH coins (in micros) a settled receipt counts for: its coins, or for a points-paid cn task its run time at its epoch's rate. */
function settledCost(receipt:unknown,coins:number,completedAt:string|null):{micros:number;estimated:boolean}{
 if(coins!==0)return{micros:coins,estimated:false};
 const facts=receiptFacts(receipt,completedAt);if(!facts?.charged_elsewhere||facts.seconds===null)return{micros:0,estimated:false};
 const rate=facts.epoch.coins_per_second[facts.tier]??currentRateEpoch().coins_per_second[facts.tier];
 return rate===null?{micros:0,estimated:false}:{micros:chargeOf(rate,facts.seconds)*UNIT,estimated:true};
}
type Row={child_run_id:string;project_id:string;request_sha256:string;profile_sha256:string;authorization_id:string;quote_sha256:string;task_type:TaskType;reserved_micros:number;actual_micros:number|null;provider_task_key:string|null;receipt_sha256:string|null;issue:string|null};
type Consent=Extract<SopPaidConsent['projects'][number],object>;
function fail(reason:string):never {throw new PlatformError('PAUSE_BUDGET_EXCEEDED',reason,'查看SOP预算账本和原RunningHub回执；未知收费不能释放或重复提交。',409);}
/** Exact decimal micro-coins; no binary-float summation and no money→coin conversion. */
function amount(value:unknown):number {
 if(typeof value!=='number'&&typeof value!=='string')throw new Error('RH_BILL_AMOUNT_MISSING');
 const text=String(value);if(!/^\d+(?:\.\d{1,6})?$/.test(text))throw new Error('RH_BILL_AMOUNT_INVALID');
 const [whole,decimal='']=text.split('.'), n=Number(whole)*UNIT+Number(decimal.padEnd(6,'0'));
 if(!Number.isSafeInteger(n))throw new Error('RH_BILL_AMOUNT_INVALID');return n;
}
function cashGuard(value:unknown):void {
 if(!value||typeof value!=='object')return;
 for(const[key,v]of Object.entries(value)){if(['consumeMoney','thirdPartyConsumeMoney'].includes(key)&&v!==null&&amount(v)!==0)throw new Error('RH_EXTRA_CASH_CHARGE');cashGuard(v);}
}
/** Reads only authoritative local consent and Runtime DB receipts; never calls providers. */
export class SopRunningHubBudgetLedger implements SopBudgetCeilingPort {
 private preProviderClaimVerifier:((project:string,child:string,requestSha:string)=>boolean)|undefined;
 /** Only bootstrap installs this verifier; it is never supplied by HTTP/CLI. */
 setPreProviderClaimVerifier(verifier:(project:string,child:string,requestSha:string)=>boolean):void{if(this.preProviderClaimVerifier)throw new Error('RH_PRE_PROVIDER_CLAIM_VERIFIER_ALREADY_CONFIGURED');this.preProviderClaimVerifier=verifier;}
 /** `autopilot`: the consent that a production's start confirmation stands in for, used only for a project the operator's file does not list (docs/plans/production-autopilot-20261111.md 7.3). */
 constructor(private readonly db:DatabaseSync,private readonly dataRoot:string,private readonly operator?:SopProfileOperatorAuthority,private readonly autopilot?:SopConsentFallback){}
 private transaction<T>(fn:()=>T):T {if(this.db.isTransaction)return fn();this.db.exec('BEGIN IMMEDIATE');try{const result=fn();this.db.exec('COMMIT');return result;}catch(e){this.db.exec('ROLLBACK');throw e;}}
 /** The operator's file: undefined when there is none (the autopilot's consent may then stand in); a failure when it exists and cannot be read. */
 private readConsentFile():SopPaidConsent|undefined {
  if(!existsSync(join(this.dataRoot,'sop','paid-consent.json')))return undefined;
  try{const root=realpathSync(this.dataRoot),path=realpathSync(join(root,'sop','paid-consent.json')),rel=relative(root,path);if(isAbsolute(rel)||rel==='..'||rel.startsWith('..'+sep)||!statSync(path).isFile()||statSync(path).size>65536)fail('RH_CONSENT_PATH_INVALID');return SopPaidConsent.parse(JSON.parse(readFileSync(path,'utf8')));}catch{fail('RH_CONSENT_MISSING_OR_INVALID');}
 }
 /** A project the file lists is governed by the file, whatever its status; only an unlisted project gets the consent of its production's start confirmation (`sopRunId`: see SopConsentFallback). */
 private baseConsent(project:string,sopRunId?:string|null,allowFallback=true):Consent {
  const parsed=this.readConsentFile();
  const c=parsed?.projects.find(p=>p.project_id===project)??(allowFallback?this.autopilot?.consentFor(project,sopRunId)??undefined:undefined);
  if(!c||c.status!=='authorized'||!c.authorization_id||authorizationExpired(c.expires_at,Date.now())||!c.allowed_categories.includes('execution')||!c.provider_rate_verified||c.rh_coin_ceiling===null)fail(parsed||c?'RH_CONSENT_NOT_AUTHORIZED':'RH_CONSENT_MISSING_OR_INVALID');
  amount(c!.rh_coin_ceiling);return c!;
 }
 private consent(project:string,sopRunId?:string|null):Consent {const base=this.baseConsent(project,sopRunId);return{...base,rh_coin_ceiling:new SopBudgetAmendments(this.db,this.dataRoot).effective(project,base)/UNIT};}
 async budgetSet(project:string,raw:SopBudgetSetRequest,token:string):Promise<SopRunningHubBudgetSummary>{const input=SopBudgetSetRequest.parse(raw),actor=await this.operator?.authenticate(token,project);if(!actor||!actor.operator_id||!actor.authorization_id||authorizationExpired(actor.expires_at,Date.now()))throw new PlatformError('TASK_NOT_RUNNABLE','缺少独立SOP配置管理权限','使用已配置ACP_SOP_OPERATOR_TOKEN；不得使用human仲裁身份。',403);new SopBudgetAmendments(this.db,this.dataRoot).apply(project,input,actor,()=>this.baseConsent(project,undefined,false));return this.summary(project,false);}
 private rows(project:string):Row[]{return this.db.prepare('SELECT * FROM drama_sop_rh_budget_reservations WHERE project_id=? ORDER BY child_run_id').all(project) as unknown as Row[];}
 private reconcileLocked(project:string,currentChild?:string):void {
  for(const row of this.rows(project)){
   const task=this.db.prepare('SELECT * FROM drama_sop_cloud_tasks WHERE child_run_id=?').get(row.child_run_id),p=this.db.prepare('SELECT * FROM graph_provider_tasks WHERE node_run_id=?').get(row.child_run_id);
   let issue:string|null=null,actual:number|null=row.actual_micros,key:string|null=row.provider_task_key,sha:string|null=row.receipt_sha256;
   try{
    if(!task||task.project_id!==project||task.request_sha256!==row.request_sha256)throw new Error('RH_TASK_IDENTITY_CHANGED');
    if(!p){const claimed=task.state==='running'&&row.child_run_id===currentChild&&task.provider_request_sha256===null&&task.provider_task_id===null&&this.preProviderClaimVerifier?.(project,row.child_run_id,row.request_sha256)===true;if(task.state!=='prepared'&&!claimed)throw new Error('RH_SUBMISSION_OR_BILL_UNKNOWN');}
    else{
     const node=JSON.parse(String(task.node_json));
     if(p.provider!=='runninghub'||p.request_hash!==task.provider_request_sha256||p.external_task_id!==task.provider_task_id||p.workflow_id!==node.params.workflow_id||p.workflow_revision!==node.params.workflow_revision)throw new Error('RH_PROVIDER_IDENTITY_MISMATCH');
     const receipt=JSON.parse(String(p.receipt_json));cashGuard(receipt);
     if(['unknown','failed','canceled'].includes(String(p.state)))throw new Error('RH_SUBMISSION_OR_BILL_UNKNOWN');
     if(p.state==='succeeded'){
      if(!p.external_task_id||!Array.isArray(receipt.output_files)||!receipt.output_files.length)throw new Error('RH_BILL_OUTPUTS_EMPTY');
      const costs=receipt.output_files.map((file:Record<string,unknown>)=>{
       if(!file||typeof file!=='object'||(file.taskId!==undefined&&String(file.taskId)!==p.external_task_id))throw new Error('RH_BILL_TASK_MISMATCH');
       if((file.consumeCoins===null||file.consumeCoins===undefined)&&file.settleMode==='POINT'&&file.chargedPoint!==null&&file.chargedPoint!==undefined){amount(file.chargedPoint);return 0;}
       return amount(file.consumeCoins);
      });
      if(new Set(costs).size!==1)throw new Error('RH_BILL_OUTPUTS_INCONSISTENT');
      const nextKey=`${node.params.runninghub_region}:${p.external_task_id}`,nextSha=snapshotHash({provider:p.provider,task_id:p.external_task_id,request_hash:p.request_hash,output_files:receipt.output_files});
      const cost=settledCost(receipt,costs[0],typeof p.updated_at==="string"?p.updated_at:null);
      // A points-paid task settled as 0 before the rate card counted it is re-counted once; any other change of a settled bill stays an issue.
      if(actual!==null&&((actual!==cost.micros&&!(actual===0&&cost.estimated))||key!==nextKey||sha!==nextSha))throw new Error('RH_SETTLED_BILL_CHANGED');
      const duplicate=this.db.prepare('SELECT child_run_id FROM drama_sop_rh_budget_reservations WHERE provider_task_key=? AND child_run_id<>?').get(nextKey,row.child_run_id);if(duplicate)throw new Error('RH_TASK_REUSED_BY_OTHER_CHILD');
      actual=cost.micros;key=nextKey;sha=nextSha;
     }else if(!['submitting','submitted'].includes(String(p.state)))throw new Error('RH_PROVIDER_STATE_UNKNOWN');
    }
   }catch(e){issue=e instanceof Error?e.message:'RH_BILL_UNKNOWN';}
   this.db.prepare('UPDATE drama_sop_rh_budget_reservations SET actual_micros=?,provider_task_key=?,receipt_sha256=?,issue=?,updated_at=? WHERE child_run_id=?').run(actual,key,sha,issue,new Date().toISOString(),row.child_run_id);
  }
 }
 reconcile(project:string):void{this.transaction(()=>this.reconcileLocked(project));}
 beforePaid(project:string,child:string):void {
  // Commit reconciliation even when new admission is refused; observed overruns remain durable.
  this.transaction(()=>this.reconcileLocked(project,child));
  this.transaction(()=>{
   this.reconcileLocked(project,child);
   // The production's confirmation covers this child through the SOP run it belongs to (not every run of the project); a child that is not registered has no run to cover it.
   const own=this.db.prepare('SELECT sop_run_id FROM drama_sop_cloud_tasks WHERE child_run_id=? AND project_id=?').get(child,project);
   const consent=this.consent(project,own?String(own.sop_run_id):null),ceiling=amount(consent.rh_coin_ceiling);
   const account=this.db.prepare('SELECT * FROM drama_sop_rh_budget_accounts WHERE project_id=?').get(project);
   if(account&&(account.authorization_id!==consent.authorization_id||account.quote_sha256!==consent.quote_sha256||account.ceiling_micros!==ceiling))fail('RH_BUDGET_AUTHORIZATION_CHANGED');
   const task=this.db.prepare('SELECT * FROM drama_sop_cloud_tasks WHERE child_run_id=? AND project_id=?').get(child,project);if(!task)fail('RH_CHILD_NOT_REGISTERED');
   const executionRow=this.db.prepare('SELECT state_json FROM drama_sop_stage_executions WHERE execution_id=? AND project_id=?').get(String(task.execution_id),project);if(!executionRow)fail('RH_EXECUTION_MISSING');
   const execution=JSON.parse(String(executionRow.state_json)),registration=this.db.prepare('SELECT profile_sha256,profile_json FROM drama_sop_execution_profiles WHERE project_id=? AND profile_id=?').get(project,execution.profile?.profile_id);
   if(!registration||snapshotHash(JSON.parse(String(registration.profile_json)))!==registration.profile_sha256||snapshotHash(execution.profile)!==registration.profile_sha256||execution.profile_sha256!==registration.profile_sha256||execution.sop_run_id!==task.sop_run_id||execution.stage!==task.stage||execution.expected_revision!==task.sop_revision)fail('RH_PROFILE_OR_EXECUTION_CHANGED');
   const spec=SopCloudPlan.parse(execution.profile.cloud_plan).tasks.find(t=>t.task_key===task.task_key);
   if(!spec||snapshotHash(spec.workflow_node)!==snapshotHash(JSON.parse(String(task.node_json)))||spec.workflow_sha256!==task.workflow_sha256)fail('RH_TASK_NOT_IN_FROZEN_PROFILE');
   const node=spec.workflow_node;if(node.kind!=='workflow'||node.params.execution_backend!=='runninghub'||!['cn','international'].includes(String(node.params.runninghub_region)))fail('RH_SITE_OR_BACKEND_INVALID');
   const types=new Set(spec.expected_outputs.map(o=>o.role==='video'?'video':o.role==='voice'?'voice':'image'));if(types.size!==1)fail('RH_MIXED_TASK_COST_UNSUPPORTED');const type=[...types][0] as TaskType;
   const rows=this.rows(project),existing=rows.find(r=>r.child_run_id===child);
   if(existing&&(existing.request_sha256!==task.request_sha256||existing.profile_sha256!==registration.profile_sha256||existing.task_type!==type||existing.authorization_id!==consent.authorization_id||existing.quote_sha256!==consent.quote_sha256))fail('RH_RESERVATION_IDENTITY_CHANGED');
   if(rows.some(r=>r.issue))fail('RH_UNRESOLVED_BILL_BLOCKS_ADMISSION');
   const total=rows.reduce((s,r)=>s+(r.actual_micros??r.reserved_micros),0);
   // No reserve: a new task is admitted while what is spent (plus any old-policy reserve not yet settled) is below the ceiling.
   if(total>ceiling||(!existing&&total>=ceiling))fail('RH_COIN_CEILING_EXCEEDED');
   if(existing)return;
   if(task.state!=='prepared'||this.db.prepare('SELECT node_run_id FROM graph_provider_tasks WHERE node_run_id=?').get(child))fail('RH_ORIGINAL_INTENT_NOT_RESERVED');
   const now=new Date().toISOString();if(!account)this.db.prepare('INSERT INTO drama_sop_rh_budget_accounts VALUES(?,?,?,?,?)').run(project,consent.authorization_id,consent.quote_sha256,ceiling,now);
   this.db.prepare('INSERT INTO drama_sop_rh_budget_reservations(child_run_id,project_id,request_sha256,profile_sha256,authorization_id,quote_sha256,policy_id,task_type,reserved_micros,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(child,project,String(task.request_sha256),String(registration.profile_sha256),consent.authorization_id,consent.quote_sha256,POLICY,type,0,now,now);
  });
 }
 /**
  * The user's 加预算 on an autopilot production (plan 7.3, point 5): only the ceiling of the project's existing account moves, to the consent in force. The consent's authorization_id and
  * quote_sha256 are the root grant's and never change, so the account is not "changed authority" (RH_BUDGET_AUTHORIZATION_CHANGED). The ceiling only goes up, and only for an account that holds the
  * root grant's identity. A project the operator's file lists is governed by the file (and `budget-set`): nothing happens here. The caller runs this in the transaction of the raise grant.
  */
 raiseAutopilotCeiling(project:string):void {
  if(this.readConsentFile()?.projects.some(p=>p.project_id===project))return;
  const consent=this.autopilot?.consentFor(project);if(!consent||consent.rh_coin_ceiling===null||!consent.authorization_id)return;
  const micros=amount(consent.rh_coin_ceiling);
  this.db.prepare('UPDATE drama_sop_rh_budget_accounts SET ceiling_micros=? WHERE project_id=? AND authorization_id=? AND quote_sha256=? AND ceiling_micros<?').run(micros,project,consent.authorization_id,consent.quote_sha256,micros);
 }
 /** Read only: the account's spent and available coins (SopBudgetCeilingPort.budgetOf). Never reconciles or writes; null when the summary cannot be read. */
 budgetOf(project:string):SopBudgetSnapshot|null {
  try{const s=this.summary(project,false);return{ceiling_rh_coins:s.ceiling_rh_coins,spent_rh_coins:s.spent_rh_coins,available_rh_coins:s.available_rh_coins};}catch{return null;}
 }
 summary(project:string,reconcileBefore=true):SopRunningHubBudgetSummary {
  if(reconcileBefore)this.reconcile(project);
  const account=this.db.prepare('SELECT * FROM drama_sop_rh_budget_accounts WHERE project_id=?').get(project),rows=this.rows(project);
  let ceiling=Number(account?.ceiling_micros??0),consent:Consent|undefined;
  const spent=rows.reduce((s,r)=>s+(r.actual_micros??0),0),reserved=rows.reduce((s,r)=>s+(r.actual_micros===null?r.reserved_micros:0),0),issues=rows.filter(r=>r.issue).map(r=>({child_run_id:r.child_run_id,reason:r.issue!}));
  try{consent=this.consent(project);if(account&&(consent.authorization_id!==account.authorization_id||consent.quote_sha256!==account.quote_sha256||amount(consent.rh_coin_ceiling)!==ceiling))issues.push({child_run_id:'',reason:'RH_BUDGET_AUTHORIZATION_CHANGED'});if(!account)ceiling=amount(consent.rh_coin_ceiling);}catch(e){issues.push({child_run_id:'',reason:e instanceof Error?e.message:'RH_CONSENT_NOT_AUTHORIZED'});}
  return SopRunningHubBudgetSummary.parse({schema:'sop-runninghub-budget-summary-v1',project_id:project,authorization_id:account?.authorization_id??consent?.authorization_id??null,quote_sha256:account?.quote_sha256??consent?.quote_sha256??null,ceiling_rh_coins:ceiling/UNIT,spent_rh_coins:spent/UNIT,reserved_rh_coins:reserved/UNIT,available_rh_coins:Math.max(0,ceiling-spent-reserved)/UNIT,overrun_rh_coins:Math.max(0,spent+reserved-ceiling)/UNIT,blocked:issues.length>0||spent+reserved>=ceiling,issues,reservations:rows.map(r=>({child_run_id:r.child_run_id,task_type:r.task_type,reserved_rh_coins:r.reserved_micros/UNIT,actual_rh_coins:r.actual_micros===null?null:r.actual_micros/UNIT,provider_task_key:r.provider_task_key,issue:r.issue})),policy_id:POLICY,cost_basis:SOP_BUDGET_COST_BASIS,upstream_hard_limit:false,amendments:new SopBudgetAmendments(this.db,this.dataRoot).audits(project)});
 }
}
