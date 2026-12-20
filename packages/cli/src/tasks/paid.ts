import { PlatformError } from '@acp/contract';
import type { HttpCreativePlatformApi } from '@acp/sdk/client';

/** `acp paid quote|caps|submissions`: read-only views of the server-side paid submission gate; `acp paid release` clears a stuck safety stop (flags are checked by the command spec). */
export async function runPaidCommand(sub:string,api:HttpCreativePlatformApi,positional:string[],flags:Record<string,string|boolean>){
  const text=(name:string)=>{const v=flags[name];return typeof v==='string'&&v?v:undefined;};
  if(sub==='quote')return api.paidQuote(positional[0]!,positional[1]!,{idempotency_key:text('idempotency-key')!});
  const project=text('project')!,target=text('target');
  if(sub==='submissions')return {project_id:project,...(target?{target_key:target}:{}),submissions:await api.listPaidSubmissions(project,target)};
  if(sub==='release'){
    const evidence=text('verified-no-charge'),reason=text('reason')!;
    return api.releasePaidTarget(positional[0]!,{project_id:project,reason,...(evidence?{verified_no_charge:evidence}:{})});
  }
  if(sub==='caps'){const [policy,caps]=await Promise.all([api.getPaidSubmissionPolicy(),api.getPaidCaps(project,target)]);return {...caps,policy};}
  throw new PlatformError('VALIDATION_FAILED','未知 paid 子命令','quote|caps|submissions|release',400);
}
/**
 * `acp graph job-submit`: always asks the server for the paid quote first. --dry-run prints it and submits nothing. A paid node needs --confirm <token>
 * (token = the quote's confirm_token) once its domain is in enforce: without it the CLI refuses locally; with it the CLI creates the authorization
 * (source=token) and then submits. In audit (or when the server has no gate state) it submits as before and marks the output `paid_gate: "would_deny"`.
 */
export async function submitGraphJobWithPaidGate(api:Pick<HttpCreativePlatformApi,'paidQuote'|'createPaidAuthorization'|'submitGraphJob'>,projectId:string,nodeId:string,
  body:Record<string,unknown>,opts:{dry_run:boolean;confirm?:string|undefined}){
  const key=body.idempotency_key;
  if(typeof key!=='string'||!key.trim())throw new PlatformError('VALIDATION_FAILED','请求缺少 idempotency_key','在 --input-file 里给出唯一的 idempotency_key。',400);
  const quote=await api.paidQuote(projectId,nodeId,{idempotency_key:key});
  if(opts.dry_run)return {dry_run:true,submitted:false,quote,...(opts.confirm!==undefined?{confirm_token_matches:opts.confirm===quote.confirm_token}:{})};
  if(!quote.paid)return api.submitGraphJob(projectId,nodeId,body as never);
  const matches=opts.confirm!==undefined&&opts.confirm===quote.confirm_token;
  if(opts.confirm!==undefined&&!matches)throw new PlatformError('PAID_AUTHORIZATION_REQUIRED','--confirm 与当前报价的 confirm_token 不符（图、输入或幂等键已变化）','重新运行 acp paid quote 或加 --dry-run 取最新报价，再带新的 confirm_token。',409);
  if(!matches){
    if(quote.mode==='enforce')throw new PlatformError('PAID_AUTHORIZATION_REQUIRED',`付费节点（${quote.domain}/${quote.target_key}，将提交 ${quote.expected_submissions} 次）在 enforce 下必须带 --confirm`,`先 --dry-run 看报价，确认后重跑并加 --confirm ${quote.confirm_token}；未提交任何任务。`,409);
    const job=await api.submitGraphJob(projectId,nodeId,body as never);
    return quote.mode==='audit'?{...job,paid_gate:'would_deny'}:job;
  }
  const authorization=await api.createPaidAuthorization({project_id:projectId,node_id:nodeId,idempotency_key:key,request_digest:quote.request_digest,source:'token',source_ref:{confirm_token:quote.confirm_token}});
  const job=await api.submitGraphJob(projectId,nodeId,body as never);
  return authorization.would_deny?{...job,paid_gate:'would_deny',paid_gate_reason:authorization.would_deny}:job;
}
