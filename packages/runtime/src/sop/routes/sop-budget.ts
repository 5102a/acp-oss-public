import{coerce,parseBody}from'../../api/validation.ts';
import type {FastifyInstance} from 'fastify';
import {PlatformError,SopRunningHubBudgetSummary,SopBudgetSetRequest} from '@acp/contract';
import type {SopRunningHubBudgetLedger} from '../../sop/runninghub-budget-ledger.ts';
import {responseContract} from '../../api/response-validation.ts';
export function registerSopBudgetRoutes(app:FastifyInstance,ledger?:SopRunningHubBudgetLedger):void{
 app.post('/projects/:id/sop-budget',async req=>{const authorization=req.headers.authorization;if(!authorization?.startsWith('Bearer ')||!authorization.slice(7).trim())throw new PlatformError('TASK_NOT_RUNNABLE','缺少SOP配置管理凭据','使用ACP_SOP_OPERATOR_TOKEN。',403);if(!ledger)throw new PlatformError('ADAPTER_UNAVAILABLE','SOP预算账本未接入','检查正式预算迁移与配置权限。',503);return responseContract(SopRunningHubBudgetSummary,await ledger.budgetSet((req.params as{id:string}).id,coerce(SopBudgetSetRequest,parseBody(req.body)),authorization.slice(7)));});
 app.get('/projects/:id/sop-budget',async req=>{
  if(!ledger)throw new PlatformError('ADAPTER_UNAVAILABLE','SOP预算账本未接入','检查正式预算迁移及服务接线。',503);
  return responseContract(SopRunningHubBudgetSummary,ledger.summary((req.params as{id:string}).id));
 });
}
