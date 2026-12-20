/** Create-only policy. Historical query/download/adoption never calls this
 * guard. Pure normalization: no credentials, network, retries or tier upgrade. */
export const RUNNINGHUB_CREATE_COST_TIERS=['default','plus','ultra'] as const;
export type RunningHubCreateCostTier=typeof RUNNINGHUB_CREATE_COST_TIERS[number];
export const RUNNINGHUB_CREATE_DECLARED_VRAM_GB={default:24,plus:48,ultra:84} as const;
/** Server execution context, separate from the provider body. Only an explicit
 * approved graph Node selection may derive explicit_ultra; no automatic tier upgrade. */
/** `inline` states the SHA-256 of the exact `workflow` string of a compiled inline submission; the registry guard checks it (workflow-ownership.ts). */
export type RunningHubCreateContext={executionPolicy?:unknown;inline?:{compiled_workflow_sha256:string}};
export function runningHubCreateContextForNodeSelection(selection:unknown):RunningHubCreateContext{
 if(selection!==undefined&&selection!=='default'&&selection!=='plus'&&selection!=='ultra')fail('unknown_tier');
 return{executionPolicy:selection==='ultra'?'explicit_ultra':'max48'};
}
export class RunningHubCreateCostRejectedError extends Error {
 readonly code='RUNNINGHUB_CREATE_COST_REJECTED';
 constructor(readonly reason:'invalid_input'|'unknown_tier'|'over_budget'|'historical_readonly'|'unknown_execution_policy'){
  super('RunningHub新任务默认只允许default或plus；ultra须显式节点选择及独立执行上下文，历史只读不能提交，禁止自动升级。');this.name='RunningHubCreateCostRejectedError';
 }
}
function fail(reason:RunningHubCreateCostRejectedError['reason']):never{throw new RunningHubCreateCostRejectedError(reason);}
function record(value:unknown):value is Record<string,unknown>{return !!value&&typeof value==='object'&&!Array.isArray(value)&&(Object.getPrototypeOf(value)===Object.prototype||Object.getPrototypeOf(value)===null);}
function policy(value:unknown,context=false){if(value===undefined)return;if(value==='historical_readonly')fail('historical_readonly');if(value!=='new_task'&&value!=='max48'&&!(context&&value==='explicit_ultra'))fail('unknown_execution_policy');}
/** Use before a durable paid/create intent, and again at the sole outbound
 * create boundary. Preserve all original fields; only absence becomes default.
 * Context is trusted server/CLI scope, never an exemption or caller approval. */
export function guardRunningHubCreateCost<T extends object>(input:T,context:RunningHubCreateContext={}):T&{instanceType:RunningHubCreateCostTier}{
 if(!record(input)||!record(context))fail('invalid_input');
 if(Object.keys(context).some(k=>k!=='executionPolicy'&&k!=='inline'))fail('invalid_input');
 if(context.inline!==undefined&&(!record(context.inline)||Object.keys(context.inline).length!==1||typeof context.inline.compiled_workflow_sha256!=='string'||!/^[a-f0-9]{64}$/.test(context.inline.compiled_workflow_sha256)))fail('invalid_input');
 policy(context.executionPolicy,true);policy(input.execution_policy);
 if(input.resource!==undefined){if(!record(input.resource))fail('invalid_input');policy(input.resource.execution_policy);}
 const tier=input.instanceType===undefined?'default':input.instanceType;
 if(tier==='ultra'&&(context.executionPolicy!=='explicit_ultra'||input.execution_policy==='max48'||(record(input.resource)&&input.resource.execution_policy==='max48')))fail('over_budget');
 if(tier!=='default'&&tier!=='plus'&&tier!=='ultra')fail('unknown_tier');
 if(context.executionPolicy==='explicit_ultra'&&tier!=='ultra')fail('invalid_input');
 return{...input,instanceType:tier};
}
