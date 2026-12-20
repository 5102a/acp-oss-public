/** New submit receipts pin their exact credential-excluded body. Historical
 * receipts without these fields retain the previous hash representation. */
import {createHash} from 'node:crypto';
import {PlatformError} from '@acp/contract';
import {guardRunningHubCreateCost,type RunningHubCreateCostTier,type RunningHubCreateContext} from '@acp/adapter-runninghub';
const digest=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
function fail():never{throw new PlatformError('GRAPH_CONFLICT','云端档位或原请求体摘要与冻结回执不符','保留原Task与原回执；恢复不提交新任务，不回填旧默认档位。',409);}
/** v1/v2 bodies are {workflowId,nodeInfoList,instanceType}. v3 (compiled inline submission) adds the `workflow` string between workflowId and nodeInfoList; its
 * receipt freezes that graph as `compiled_workflow`, so the body can be rebuilt and checked. */
export function runningHubCreateCostSnapshot(input:{workflowId:string;workflow?:string;nodeInfoList:unknown[];instanceType:RunningHubCreateCostTier},context:RunningHubCreateContext={}){
 if(input.workflow!==undefined){
  if(input.instanceType==='ultra'){
   guardRunningHubCreateCost(input,context);
   return{create_cost_guard_schema:'acp-runninghub-create-cost-v3' as const,instance_type:input.instanceType,provider_request_body_sha256:digest(input),create_cost_context:{executionPolicy:'explicit_ultra'},create_cost_context_sha256:digest({executionPolicy:'explicit_ultra'})};
  }
  return{create_cost_guard_schema:'acp-runninghub-create-cost-v3' as const,instance_type:input.instanceType,provider_request_body_sha256:digest(input)};
 }
 if(input.instanceType==='ultra'){
  guardRunningHubCreateCost(input,context);
  return{create_cost_guard_schema:'acp-runninghub-create-cost-v2' as const,instance_type:input.instanceType,provider_request_body_sha256:digest(input),create_cost_context:{executionPolicy:'explicit_ultra'},create_cost_context_sha256:digest({executionPolicy:'explicit_ultra'})};
 }
 return{create_cost_guard_schema:'acp-runninghub-create-cost-v1' as const,instance_type:input.instanceType,provider_request_body_sha256:digest(input)};
}
export function runningHubFrozenCostFields(original:Record<string,unknown>){
 const keys=['create_cost_guard_schema','instance_type','provider_request_body_sha256','create_cost_context','create_cost_context_sha256'];
 if(keys.every(key=>original[key]===undefined))return{};
 // This is immutable request verification, not dispatch policy: historical
 // Ultra v1 may be observed if its original hash is valid; that historical
 // snapshot is never an execution context. New explicit Ultra uses v2.
 const schema=String(original.create_cost_guard_schema);
 if(!['acp-runninghub-create-cost-v1','acp-runninghub-create-cost-v2','acp-runninghub-create-cost-v3'].includes(schema)||typeof original.instance_type!=='string'||!['default','plus','ultra'].includes(original.instance_type)||typeof original.runninghub_workflow_id!=='string'||!Array.isArray(original.node_info_list))fail();
 const v3=schema==='acp-runninghub-create-cost-v3',compiled=original.compiled_workflow;
 // Only a v3 receipt carries (and needs) the frozen graph; a v1/v2 receipt with one is not a receipt this code wrote.
 if(v3?(!compiled||typeof compiled!=='object'||Array.isArray(compiled)):compiled!==undefined)fail();
 const body=v3?{workflowId:original.runninghub_workflow_id,workflow:JSON.stringify(compiled),nodeInfoList:original.node_info_list,instanceType:original.instance_type}
  :{workflowId:original.runninghub_workflow_id,nodeInfoList:original.node_info_list,instanceType:original.instance_type};
 if(original.provider_request_body_sha256!==digest(body))fail();
 const base={create_cost_guard_schema:original.create_cost_guard_schema,instance_type:original.instance_type,provider_request_body_sha256:original.provider_request_body_sha256};
 if(schema==='acp-runninghub-create-cost-v2'||(v3&&original.instance_type==='ultra')){
  const context=original.create_cost_context;
  if(original.instance_type!=='ultra'||!context||typeof context!=='object'||Array.isArray(context)||Object.keys(context).length!==1||(context as RunningHubCreateContext).executionPolicy!=='explicit_ultra'||original.create_cost_context_sha256!==digest(context))fail();
  return{...base,create_cost_context:context,create_cost_context_sha256:original.create_cost_context_sha256};
 }
 if(original.create_cost_context!==undefined||original.create_cost_context_sha256!==undefined)fail();
 return base;
}
