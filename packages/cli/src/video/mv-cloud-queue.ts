import {GraphJobListResponse,type GraphNode} from '@acp/contract';
import {normalizeCanonicalGraphNode} from '@acp/sdk/node-config-compat';
import {shotNextAction} from '@acp/contract/video';
import {MvRefusal,type MvDeps} from './mv-core.ts';
import {assertUserConfirmed} from './mv-confirm.ts';
import {assertMvQuote,quoteNode,type ShotCaps} from './mv-gate.ts';
import {MV_H3_CLOUD_WORKFLOWS,applyIdempotentPatch,isLocalTarget,type MvSite} from './mv-graph.ts';
import {mvInlineEntry,type MvInlineEntry} from './mv-submit-route.ts';
import {shotTargetKey} from './mv-flow.ts';
import {readLedgerEvents,readProject,readShotLedger,readState,readSubmission,writeSubmission,writeShotLedger,type RunPaths} from './mv-ledger.ts';

/** Only untouched, confirmed attempts may enter an equivalent regional pool. Submitted identities never move. */
export async function routePendingMv(deps:MvDeps,paths:RunPaths,ids:string[],successes:Record<string,number|null|undefined>) {
  const state=readState(paths),project=readProject(paths);
  // A run pinned to this machine has no pool: its shots never move to a cloud site, and no shot of a cloud run is ever put on this machine (the pool below is the two cloud sites only).
  if(project.workflow!==null&&isLocalTarget(project.workflow.site))return;
  const todo=ids.flatMap(shot=>{const ledger=readShotLedger(paths,shot),next=shotNextAction(ledger,{server_video_successes:successes[shot]??null});return next.action==='submit'?[{shot,ledger,attempt:next.attempt,sub:readSubmission(paths,shot,next.attempt)}]:[];});
  if(!todo.length)return;
  const submitted=new Set(readLedgerEvents(paths).filter(e=>e.kind==='graph_job_submit'&&e.status==='started').map(e=>String(e.id)));
  const pending=todo.filter(item=>!submitted.has(`submit:${item.sub.idempotency_key}`));
  if(!pending.length)return;
  const jobs=async(node:string)=>{
    const rows=GraphJobListResponse.shape.jobs.element.pick({node_id:true}).array().parse(await deps.api.listProjectGraphJobs(project.project_id,node));
    if(rows.some(row=>row.node_id!==node))throw new MvRefusal('MV_ROUTING_CONFLICT','任务查询未按原节点精确返回','更新 Runtime 后继续，不更换已有任务。');
    return rows;
  };
  const load={...await deps.api.getGraphCloudQueueLoad()};
  const graph=await deps.api.getGraph(project.project_id);
  const nodes=new Map<string,GraphNode>(graph.nodes.map(n=>{const node=normalizeCanonicalGraphNode(n);return [node.id,node];}));
  const preferred:MvSite|undefined=project.workflow?.site==='local'?undefined:project.workflow?.site;
  if(!preferred||!project.workflow?.provider_prompt_sha256)throw new MvRefusal('MV_CLOUD_PIN_MISSING','MV 云池缺少原工作流摘要','核对原工作流记录，不补写历史资格。');
  const sites:MvSite[]=[preferred,preferred==='cn'?'international':'cn'];
  // An inline run (the platform's own MV shot graph) moves an untouched shot to the other site only when that site's inline route is qualified for the same graph; the nodes of a
  // qualifying run, or of a run whose own site is not qualified, stay where they were prepared.
  const inlineRun=project.workflow.submit_mode==='inline'&&project.workflow.inline!==undefined;
  const inlineEntries:Partial<Record<MvSite,MvInlineEntry>>={};
  let confirmed:Awaited<ReturnType<typeof assertUserConfirmed>>|undefined;
  let checked=false;
  for(const item of pending){
    let sub=item.sub;
    if((await jobs(sub.node_id)).length)continue;
    if(sub.routing&&sub.node_id!==sub.routing.original_node_id&&sub.authorization){
      writeShotLedger(paths,{...item.ledger,attempts:item.ledger.attempts.map(a=>a.attempt===item.attempt?{...a,idempotency_key:sub.idempotency_key}:a)});
      load[sub.routing.region]++;continue;
    }
    if(sub.routing?.region===preferred){load[preferred]++;continue;}
    if(!checked){
      confirmed=await assertUserConfirmed(deps,paths,state,pending.map(p=>({shot:p.shot,stage:p.ledger.stage})));
      for(const site of sites){
        if(inlineRun){
          const entry=await mvInlineEntry(deps,site);
          if(entry&&entry.ready&&entry.carrier_workflow_id&&entry.expected_provider_prompt_sha256===project.workflow.provider_prompt_sha256)inlineEntries[site]=entry;
          else if(site===preferred)return;
          continue;
        }
        const cloud=await deps.api.workflows.readCloudWorkflow({region:site,cloud_workflow_id:MV_H3_CLOUD_WORKFLOWS[site]});
        if(cloud.region!==site||cloud.cloud_workflow_id!==MV_H3_CLOUD_WORKFLOWS[site]||cloud.missing_nodes.length||cloud.provider_prompt_sha256!==project.workflow.provider_prompt_sha256)
          throw new MvRefusal('MV_CLOUD_POOL_MISMATCH','国内、国际 MV 工作流与原冻结版本不一致','核对两个站点的原工作流，不换模型或重新提交已运行任务。');
      }
      checked=true;
    }
    const pool=inlineRun?sites.filter(site=>inlineEntries[site]!==undefined):sites;
    const region:MvSite=sub.routing?.region??pool.reduce((best,site)=>load[site]<load[best]?site:best);
    const routing=sub.routing??{region,original_node_id:sub.node_id,original_idempotency_key:sub.idempotency_key,original_authorization_id:sub.authorization?.authorization_id??null};
    if(!sub.routing){sub={...sub,routing};writeSubmission(paths,sub);}
    if(region===preferred){load[region]++;continue;}
    if(sub.submission||(await jobs(routing.original_node_id)).length||submitted.has(`submit:${routing.original_idempotency_key}`))
      throw new MvRefusal('MV_ROUTING_CONFLICT','原镜头已有提交记录，不能换站','查询原任务，不重新提交。');
    // An inline run whose recorded site is not qualified for the run's graph any more (the move was interrupted before its authorization, then that site drifted, went pending or
    // blocked): the original node was not submitted (checked above) and the moved node was never authorized (its submission record would say so), so the shot stays on its own site.
    if(inlineRun&&!inlineEntries[region]){
      sub={...sub,routing:{...routing,region:preferred}};writeSubmission(paths,sub);
      load[preferred]++;continue;
    }
    const original=nodes.get(routing.original_node_id);
    if(!original||original.params.expected_provider_prompt_sha256!==project.workflow.provider_prompt_sha256||original.config?.runninghub_region!==preferred||original.config?.runninghub_workflow_id!==(inlineRun?project.workflow.inline!.carrier_workflow_id:MV_H3_CLOUD_WORKFLOWS[preferred]))
      throw new MvRefusal('MV_ROUTING_CONFLICT','原镜头与冻结的 MV 工作流绑定不一致','保留原图和授权，核对后继续。');
    const node=normalizeCanonicalGraphNode({...original,id:`${original.id}_${region}`,title:original.title.replace(/国内站|国际站/,region==='cn'?'国内站':'国际站'),config:{...original.config,runninghub_region:region,runninghub_workflow_id:inlineRun?inlineEntries[region]!.carrier_workflow_id!:MV_H3_CLOUD_WORKFLOWS[region]},...(inlineRun?{params:{...original.params,runninghub_inline_graph_ref:{kind:'mv_shot',binding_id:inlineEntries[region]!.binding_id}}}:{})});
    const edges=graph.edges.filter(e=>e.to_node===original.id).map(e=>({...e,id:`${node.id}_e_${e.to_port}`,to_node:node.id}));
    const patched=await applyIdempotentPatch(deps.api,project.project_id,{nodes:[node],edges},`MV ${item.shot}：未提交镜头分配到${region==='cn'?'国内':'国际'}云池`);
    const key=routing.original_idempotency_key.replace(/^mv:([^:]+):/,`mv:$1_${region}:`);
    const quote=await quoteNode(deps,project.project_id,node.id,key);assertMvQuote(quote,shotTargetKey(state,item.shot,item.ledger.stage),item.shot,item.attempt);
    const source=routing.original_authorization_id?'retry_of':'token';
    const auth=await deps.api.createPaidAuthorization({project_id:project.project_id,node_id:node.id,idempotency_key:key,request_digest:quote.request_digest,source,
      source_ref:{...(source==='retry_of'?{authorization_id:routing.original_authorization_id}:{confirm_token:quote.confirm_token}),storyboard_confirmation_id:confirmed!.storyboard_confirmation_id,via:'acp mv cloud queue'}});
    sub={...sub,node_id:node.id,nodes:[node.id],idempotency_key:key,graph_revision:patched.revision,quote:{...quote},authorization:{authorization_id:auth.authorization?.authorization_id??null,source,reused:auth.reused===true,would_deny:auth.would_deny??null,at:deps.now()}};
    writeSubmission(paths,sub);
    writeShotLedger(paths,{...item.ledger,attempts:item.ledger.attempts.map(a=>a.attempt===item.attempt?{...a,idempotency_key:key}:a)});
    load[region]++;
  }
}
