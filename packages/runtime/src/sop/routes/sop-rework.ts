import type{FastifyInstance}from'fastify';
import {PlatformError,authorizationExpired,DramaSopStage,DramaSopRun,SopReworkPolicy,SopReworkPolicySetRequest,SopReworkState,SopBestAvailableSelectionRequest}from'@acp/contract';
import type{SopReworkGovernance}from'../../sop/rework-governance.ts';
import type{DramaSopService}from'../../sop/service.ts';
import type{SopProfileOperatorAuthority}from'../../sop/profile-refresh.ts';
import{coerce,parseBody}from'../../api/validation.ts';
import{responseContract}from'../../api/response-validation.ts';
import{assertRunNotOwnedByAutopilot,type OwnershipSource}from'./autopilot-ownership.ts';

export function registerSopReworkRoutes(app:FastifyInstance,sop?:DramaSopService,governance?:SopReworkGovernance,operator?:SopProfileOperatorAuthority,ownership?:OwnershipSource){
 const path='/projects/:projectId/sop-runs/:runId',ids=(p:unknown)=>p as{projectId:string;runId:string};
 const ready=()=>{if(!sop||!governance||!operator)throw new PlatformError('ADAPTER_UNAVAILABLE','SOP返修治理未配置','正常部署正式迁移和既有配置管理员鉴权。',503);};
 const authorize=async(header:string|undefined,project:string)=>{if(!header?.startsWith('Bearer ')||!header.slice(7).trim())throw new PlatformError('TASK_NOT_RUNNABLE','缺少SOP配置管理凭据','使用现有ACP_SOP_OPERATOR_TOKEN；不能提供人工裁决token。',403);const principal=await operator!.authenticate(header.slice(7),project);if(!principal||authorizationExpired(principal.expires_at,Date.now()))throw new PlatformError('TASK_NOT_RUNNABLE','SOP配置管理凭据无效或过期','检查既有配置管理员项目范围及有效期。',403);return principal;};
 app.get(`${path}/rework-state`,async req=>{ready();const{projectId,runId}=ids(req.params),run=sop!.get(projectId,runId),query=req.query as{stage?:string};const stage=query.stage===undefined?run.current_stage:DramaSopStage.parse(query.stage);return responseContract(SopReworkState,governance!.getReworkState(projectId,runId,stage,{readOnly:true}));});
 app.post(`${path}/rework-policy`,async req=>{ready();const{projectId,runId}=ids(req.params),input=coerce(SopReworkPolicySetRequest,parseBody(req.body)),principal=await authorize(req.headers.authorization,projectId);return responseContract(SopReworkPolicy,await governance!.setPolicy(projectId,runId,input,principal));});
 app.post(`${path}/select-best`,async req=>{ready();const{projectId,runId}=ids(req.params),input=coerce(SopBestAvailableSelectionRequest,parseBody(req.body));assertRunNotOwnedByAutopilot(ownership,projectId,runId);await authorize(req.headers.authorization,projectId);return responseContract(DramaSopRun,await sop!.selectBest(projectId,runId,input));});
}
