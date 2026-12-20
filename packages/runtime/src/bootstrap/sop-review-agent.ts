import {readFileSync,realpathSync,existsSync,statSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {join,relative,sep,isAbsolute} from 'node:path';
import {PlatformError,authorizationExpired,reviewAgentAllowsProject} from '@acp/contract';
import {SopReviewAgentOperator,type SopAuthorizedReviewAgentOperator} from '@acp/contract/sop';
import type {AgentService} from '../agent/agent-service.ts';
import type {JudgeAgentResolver} from '../execution/agent-nodes.ts';
import type {LocalOmpOptions} from '@acp/adapter-agent-omp';
import {assertLocalOmpRouteAuthorization} from '@acp/adapter-agent-omp';
import type {OmniGatewayReviewer} from '../media/omni-gateway-reviewer.ts';
import type {AutopilotGrants} from '../features/autopilot/types.ts';
import {sopJobSpendKey} from '../features/autopilot/spend-keys.ts';
function reject():never{throw new PlatformError('ADAPTER_UNAVAILABLE','本项目OMP评审路由缺少有效独立授权或固定CLI已变化','核对本项目真实OMP CLI授权与当前选择器；编剧和评审均使用OMP独立会话。',503);}
/** This config authorizes an explicit local gateway route, never proves a model response.
 * The real LocalOmpAgentAdapter separately verifies the gateway config and actual JSONL. */
export function loadSopReviewAgent(dataRoot:string):SopAuthorizedReviewAgentOperator|null{
 const file=join(dataRoot,'sop/review-agent.json');if(!existsSync(file))return null;
 const actual=realpathSync(file),root=realpathSync(dataRoot),rel=relative(root,actual);
 if(!rel||isAbsolute(rel)||rel==='..'||rel.startsWith('..'+sep)||!statSync(actual).isFile()||statSync(actual).size>65536)reject();
 let config:SopReviewAgentOperator;try{config=SopReviewAgentOperator.parse(JSON.parse(new TextDecoder('utf8',{fatal:true}).decode(readFileSync(actual))));}catch{reject();}
 if(config!.status==='pending')return null;
 if(authorizationExpired(config!.expires_at,Date.now())||!isAbsolute(config!.cli_path)||!isAbsolute(config!.agent_dir))reject();
 try{if(!statSync(config!.cli_path).isFile()||createHash('sha256').update(readFileSync(config!.cli_path)).digest('hex')!==config!.cli_sha256||!statSync(config!.agent_dir).isDirectory()||!statSync(join(config!.agent_dir,'models.yml')).isFile())reject();}catch{reject();}
 return config!;
}
/** Shared by Runtime and a separately authorized connectivity smoke. It pins
 * the explicit local gateway selector; the gateway model route is not claimed
 * as independently verified here. */
export function buildReviewAdapterOptions(dataRoot:string,config:SopAuthorizedReviewAgentOperator):LocalOmpOptions{
 // 整曲分镜的多镜输出可能超过五分钟，沿用完整音画任务的十五分钟有界执行窗口。
 const options:LocalOmpOptions={cliPath:config.cli_path,cliSha256:config.cli_sha256,agentDir:config.agent_dir,provider:config.provider,model:config.model,reasoningEffort:config.reasoning_effort,receiptDir:join(dataRoot,'local-omp-process-receipts'),timeoutMs:900000,route:config.route};
 // The proof callback re-runs the adapter's read-only route and file checks before every model call.
 options.authorizeGatewayRoute=()=>({schema:'acp-omp-local-gateway-proof-v1',base_url:config.route.baseUrl,pid:process.pid,binary_sha256:config.cli_sha256,config_sha256:createHash('sha256').update(readFileSync(join(config.agent_dir,'models.yml'))).digest('hex'),backend:'configured-gateway',model:config.model,paid_credits:false,preview_fallback:false,other_provider_fallback:false});
 assertLocalOmpRouteAuthorization(options);
 return options;
}
/** `mode` is 'native_av' only for native_av dual review; an "all" scope does
 * not admit any other use (SOP producer admission, normal judge routing). */
export function assertSopReviewAgent(dataRoot:string,projectId:string,boot:SopAuthorizedReviewAgentOperator|null,mode?:'native_av'):void{
 const current=loadSopReviewAgent(dataRoot);
 if(!boot||!current||!reviewAgentAllowsProject(current,projectId,mode)||JSON.stringify(current)!==JSON.stringify(boot))reject();
}
/** The cloud review plane needs an explicit single-project grant; an "all"
 * scope never satisfies it. */
export function reviewAgentScopedToSingleProject(config:SopAuthorizedReviewAgentOperator|null|undefined,projectId:string):boolean{
 return Boolean(config&&Array.isArray(config.allowed_projects)&&config.allowed_projects.length===1&&config.allowed_projects[0]===projectId);
}
/** Producer and both reviewers share an executor, never a session or output.
 * Admission rechecks the frozen local authorization before every model call. */
export function createSopModelAdmission(dataRoot:string,boot:SopAuthorizedReviewAgentOperator|null,authorizeRoute:()=>void,grants?:SopModelGrantSource,allowDirectLlm=false):(projectId:string,grantRun?:string|null)=>void{
 // `grantRun` says which SOP run the model call belongs to: a run id covers only that run of the production (the grant is the user's confirmation of the production's own run, not of
 // every run of its project); `null` is a call no SOP execution owns, which no grant covers; undefined is a project-level call (the producer's own check, the omp runner).
 return (projectId,grantRun)=>{
  // The operator's file governs a project it lists; the grant source is only for a project the file does not list.
  if(!grants||sopReviewFileLists(dataRoot,projectId)){assertSopReviewAgent(dataRoot,projectId,boot);authorizeRoute();return;}
  if(!allowDirectLlm)assertSopReviewRoute(dataRoot,boot);
  const found=grantRun===null?null:grants.grantFor(projectId,grantRun);
  // No owning production, or a run it does not drive: the same refusal as before the grant source existed.
  if(!found)reject();
  const admission=grants.check(projectId,'model_call',grantRun??undefined);
  if(!admission.admitted)throw new PlatformError(admission.code,admission.message,'在制作页点「加预算」，或等这一轮结束后再来一轮。',409);
  authorizeRoute();
 };
}
/** What the autopilot's grants give the SOP model admission (docs/plans/production-autopilot-20261111.md section 7.3). Only the route is the operator's: the file still decides which provider and model run. */
export type SopModelGrantSource=Pick<AutopilotGrants,'grantFor'|'check'|'admit'>;
/** The operator's review-agent file lists this project explicitly (an "all" scope lists none): then the file governs and no grant is consulted or counted. */
export function sopReviewFileLists(dataRoot:string,projectId:string):boolean{
 let current:SopAuthorizedReviewAgentOperator|null=null;
 try{current=loadSopReviewAgent(dataRoot);}catch{return false;}
 return reviewAgentAllowsProject(current,projectId);
}
/** The authorized route is present and is the one this Runtime started with; which project it covers is decided by the caller. */
function assertSopReviewRoute(dataRoot:string,boot:SopAuthorizedReviewAgentOperator|null):void{
 const current=loadSopReviewAgent(dataRoot);
 if(!boot||!current||JSON.stringify(current)!==JSON.stringify(boot))reject();
}
/** Counts one model call of a GraphJob against the owning production's grant, once per job identity: the stage producer asks the admission three times per call, the job is one call. A project the
 * file lists, or one no production owns, is not counted. Throws when the cap is reached; the job then stays unrun and the production waits for the user's raise. */
export function createSopModelJobCounter(dataRoot:string,grants:SopModelGrantSource):(projectId:string,jobIdempotencyKey:string,grantRun?:string|null)=>void{
 return (projectId,jobIdempotencyKey,grantRun)=>{
  // A job no SOP execution owns (null) or another run of the project is not the production's call: the admission refuses it before this, and nothing is counted here either.
  if(grantRun===null||sopReviewFileLists(dataRoot,projectId)||!grants.grantFor(projectId,grantRun))return;
  const admission=grants.admit(projectId,'model_call',sopJobSpendKey(jobIdempotencyKey),grantRun);
  if(!admission.admitted)throw new PlatformError(admission.code,admission.message,'在制作页点「加预算」，或等这一轮结束后再来一轮。',409);
 };
}
export {sopJobSpendKey};
/** What the GraphJob admission needs of a SOP stage producer job: which SOP run its execution belongs to (null: no SOP execution owns it), and its persisted idempotency key. */
export interface SopStageJobGateDeps<J extends{project_id:string}>{
 admit:(projectId:string,grantRun?:string|null)=>void;
 count?:(projectId:string,jobIdempotencyKey:string,grantRun?:string|null)=>void;
 runOfJob:(job:J)=>string|null;
 keyOfJob:(job:J)=>string;
}
/** The model part of the GraphJob admission of a `tool.sop.stage_producer` node: the grant covers the job only through the SOP run its execution belongs to, and the job is one counted call. */
export function createSopStageJobGate<J extends{project_id:string}>(deps:SopStageJobGateDeps<J>):(job:J)=>void{
 return job=>{
  // Without a production autopilot there is no grant source: the admission is the operator's file alone, as before.
  const run=deps.count?deps.runOfJob(job):undefined;
  deps.admit(job.project_id,run);
  // Only a production's project counts the call (a file-listed or unowned project is not counted by the counter itself).
  if(deps.count)deps.count(job.project_id,deps.keyOfJob(job),run);
 };
}
/** Historical scope is a deny-fallback list only. Old Codex CLI/hash/expiry
 * cannot grant model authority and must not become an OMP startup dependency. */
export function loadHistoricalSopProtectedProjects(dataRoot:string):string[]{
 const file=join(dataRoot,'sop/local-agent.json');if(!existsSync(file))return [];
 const rel=relative(realpathSync(dataRoot),realpathSync(file));
 if(!rel||isAbsolute(rel)||rel==='..'||rel.startsWith('..'+sep)||!statSync(file).isFile()||statSync(file).size>65536)reject();
 try{const value=JSON.parse(new TextDecoder('utf8',{fatal:true}).decode(readFileSync(file)));if(!Array.isArray(value.allowed_projects)||value.allowed_projects.some((p:unknown)=>typeof p!=='string'||!p||p.length>1024))reject();return [...new Set<string>(value.allowed_projects)];}catch{reject();}
}
/** Only unrelated legacy projects may use their existing main Agent. A protected
 * project with absent/revoked OMP must throw before the fallback can be selected. */
export function createSopJudgeResolver(dataRoot:string,boot:SopAuthorizedReviewAgentOperator|null,agent:AgentService|undefined,protectedProject:(projectId:string)=>boolean,canObserve:(mime:string)=>boolean=()=>false,authorizeRoute:()=>void=()=>undefined,omni?:OmniGatewayReviewer):JudgeAgentResolver{
 return (project,mode)=>{
  // Protected or explicitly listed projects keep the route for every judge.
  // An "all" scope adds only native_av; a normal judge in an unlisted project
  // still falls back to the existing main Agent.
  if(!protectedProject(project)&&!reviewAgentAllowsProject(boot,project,mode))return undefined;
  assertSopReviewAgent(dataRoot,project,boot,mode);if(!agent)reject();return{agent,adapterIdentity:'omp_native_cli',beforeModel:()=>{assertSopReviewAgent(dataRoot,project,boot,mode);authorizeRoute();},canObserve,...(omni?{omni}:{})};};
}
