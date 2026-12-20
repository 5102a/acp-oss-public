import { PlatformError } from '@acp/contract';
import { DRAMA_SOP_STAGES, SopReviewResultReconcileRequest, SopCheckpointAdoptVerifiedReportRequest, type DramaSopStage } from '@acp/contract/sop';
import type { HttpCreativePlatformApi } from '@acp/sdk/client';
import { sopResultExitCode } from '../sop-result.ts';
import type { Emit } from '../result-protocol.ts';

export async function runSopCommand(api: HttpCreativePlatformApi, command: string, sub: string | undefined, positional: string[], flags: Record<string,string|boolean>,
  readBody: (flags: Record<string,string|boolean>) => Record<string,unknown>, print: Emit) {
    switch(command) {
      case "sop": {
        if(sub==='acceptance-standard-set'||sub==='acceptance-standard'){const[p,r]=positional;if(positional.length!==2||!p||!r||flags.sha256!==undefined&&typeof flags.sha256!=='string')throw new PlatformError('VALIDATION_FAILED','验收标准命令需要项目及运行ID','acp sop acceptance-standard[-set] <project_id> <run_id> --input-file request.json；查询可加--sha256。',422);print(sub==='acceptance-standard-set'?await api.setDramaSopAcceptanceStandard(p,r,readBody(flags)as any,process.env.ACP_SOP_OPERATOR_TOKEN??''):await api.getDramaSopAcceptanceStandard(p,r,typeof flags.sha256==='string'?flags.sha256:undefined));return;}
        if(sub==='quality-report'){const[projectId,runId]=positional;if(positional.length!==2||!projectId||!runId||flags.stage!==undefined&&typeof flags.stage!=='string')throw new PlatformError('VALIDATION_FAILED','quality-report需要项目、运行ID及可选阶段','acp sop quality-report <project_id> <run_id> --stage A1',422);print(await api.getDramaSopQualityReport(projectId,runId,typeof flags.stage==='string'?flags.stage as any:undefined));return;}
        if(sub==='rework-policy-set'||sub==='rework-state'||sub==='select-best'){const[projectId,runId]=positional;if(positional.length!==2||!projectId||!runId)throw new PlatformError('VALIDATION_FAILED','返修治理命令须提供本项目与运行ID','acp sop <rework-policy-set|rework-state|select-best> <project_id> <run_id>',422);if(sub==='rework-state'){print(await api.getDramaSopReworkState(projectId,runId,typeof flags.stage==='string'?flags.stage as any:undefined));return;}const result=sub==='rework-policy-set'?await api.setDramaSopReworkPolicy(projectId,runId,readBody(flags) as any,process.env.ACP_SOP_OPERATOR_TOKEN??''):await api.selectDramaSopBestAvailable(projectId,runId,readBody(flags) as any,process.env.ACP_SOP_OPERATOR_TOKEN??'');print(result,sub==='select-best'?{exitCode:sopResultExitCode(result)}:{});return;}
        if(sub==='wizard-index'||sub==='wizard-view'||sub==='revise-preview'){
          const[projectId,runId]=positional;
          if(sub==='wizard-index'){if(positional.length!==0)throw new PlatformError('VALIDATION_FAILED','wizard-index不需要位置参数','acp sop wizard-index',422);print(await api.getSopWizardIndex());return;}
          if(positional.length!==2||!projectId||!runId)throw new PlatformError('VALIDATION_FAILED',sub+'需要project_id和run_id','acp sop '+sub+' <project_id> <run_id>'+(sub==='revise-preview'?' --target-stage S1':''),422);
          if(sub==='wizard-view'){
            const view=await api.getDramaSopWizardView(projectId,runId),action=view.steps.find(step=>step.id===view.current_step)?.next_action;
            // The printed result also says who acts next (the copyable command stays in detail: it carries a request-file placeholder, so it is no argv to spawn).
            const next=action&&action.actor!=='none'?{actor:action.actor,action:action.actor==='user'?'wait_for_user':'continue',detail:action.label+(action.command?'：'+action.command:'')}:undefined;
            print(next?{...view,next}:view);return;
          }
          const target=flags['target-stage'];
          if(typeof target!=='string'||!(DRAMA_SOP_STAGES as readonly string[]).includes(target))throw new PlatformError('VALIDATION_FAILED','revise-preview需要有效的--target-stage（B0、T1、P1、A1、S1、F1、R1、V1、C1、E1、D1之一）','acp sop revise-preview <project_id> <run_id> --target-stage S1',422);
          const preview=await api.previewDramaSopRevise(projectId,runId,{target_stage:target as DramaSopStage});
          print({...preview,next:{actor:'user',action:'wait_for_user',detail:'这只是预览，没有改任何状态。退回只能由用户在页面上确认（「退回到这一步修改」）；确认时要带 revision='+preview.revision+'。'}});return;
        }
        if(sub==='budget-set'){if(positional.length!==1)throw new PlatformError('VALIDATION_FAILED','budget-set需要唯一project_id','acp sop budget-set <project_id> --input-file request.json',422);print(await api.setSopBudget(positional[0]!,readBody(flags) as never,process.env.ACP_SOP_OPERATOR_TOKEN??''));return;}
        if(sub==="budget") { if(positional.length!==1)throw new PlatformError("VALIDATION_FAILED","budget需要唯一project_id","acp sop budget <project_id>",422); print(await api.getSopBudget(positional[0]!)); return; }
        let result: unknown;
        if (positional.length > (["prepare", "create", "profile-refresh", "profile-register"].includes(sub ?? "") ? 0 : sub === "list" ? 1 : 2)) throw new PlatformError("VALIDATION_FAILED", "SOP多余位置参数；阶段由Runtime当前状态确定", "acp sop <动作> <project_id> <run_id> --input-file request.json", 422);
        if (sub === "profile-register") { print(await api.registerSopExecutionProfile(readBody(flags) as never, process.env.ACP_SOP_OPERATOR_TOKEN ?? "")); return; }
        if (sub === "profile-refresh") { print(await api.refreshDramaSopProfile(readBody(flags) as never, process.env.ACP_SOP_OPERATOR_TOKEN ?? "")); return; }
        if (sub === "prepare") { print(await api.prepareDramaSop(readBody(flags) as never)); return; }
        if (sub === "create") result = await api.createDramaSop(readBody(flags) as never);
        else {
          const projectId = positional[0], runId = positional[1];
          if (!projectId || (sub !== "list" && !runId)) throw new PlatformError("VALIDATION_FAILED", "sop需要project_id和run_id", "acp sop <命令> <project_id> [run_id] --input-file request.json", 422);
          if (sub === "list") result = await api.listDramaSops(projectId);
          else if (sub === "execute") result = await api.executeDramaSop(projectId, runId!, readBody(flags) as never);
          else if (sub === "execution-get") result = await api.getDramaSopExecution(projectId, runId!);
          else if (sub === "execution-observe") result = await api.observeDramaSopExecution(projectId,runId!);
          else if (sub === "execution-reconcile") result = await api.reconcileDramaSopExecution(projectId, runId!);
          else if (sub === "recover-text") result = await api.recoverDramaSopText(projectId,runId!,readBody(flags) as never);
          else if (sub === "recover-provider") result = await api.recoverDramaSopProvider(projectId,runId!,readBody(flags) as never);
          else if (sub === "continue-provider") result = await api.continueDramaSopProvider(projectId,runId!,readBody(flags) as never);
          else if (sub === "recover-pre-provider") result = await api.recoverDramaSopPreProvider(projectId,runId!,readBody(flags) as never);
          else if (sub === "get") result = await api.getDramaSop(projectId, runId!);
          else if(sub==='check-entry')result=await api.checkDramaSopEntry(projectId,runId!);
          else if (sub === "events") result = await api.getDramaSopEvents(projectId, runId!);
          // human_only: the CLI refuses this command before any request exists (assertRunnable); the call is kept so the coverage check can trace the route to its SDK method.
          else if (sub === "decide") result = await api.decideDramaSop(projectId, runId!, readBody(flags) as never);
          else if (sub === "start") result = await api.startDramaSop(projectId, runId!, readBody(flags) as never);
          else if (sub === "validate") result = await api.validateDramaSop(projectId, runId!, readBody(flags) as never);
          else if (sub === "review") result = await api.reviewDramaSop(projectId, runId!, readBody(flags) as never);
          else if (sub === "cross-review") result = await api.crossReviewDramaSop(projectId, runId!, readBody(flags) as never);
          else if(sub==='review-abandon-unknown')result=await api.abandonUnknownDramaSopReview(projectId,runId!,readBody(flags)as never,process.env.ACP_SOP_OPERATOR_TOKEN??'');
          else if(sub==='review-resume-abandoned')result=await api.resumeAbandonedDramaSopReview(projectId,runId!,readBody(flags)as never,process.env.ACP_SOP_OPERATOR_TOKEN??'');
          else if(sub==='review-result-reconcile'){const body=SopReviewResultReconcileRequest.safeParse(readBody(flags));if(!body.success)throw new PlatformError('VALIDATION_FAILED','SOP原结果对账请求不符合strict契约','使用原请求、来源及回执绑定；已知时长边界复核须明确固定policy版本。',422);result=await api.reconcileDramaSopReviewResult(projectId,runId!,body.data,process.env.ACP_SOP_OPERATOR_TOKEN??'');}
          else if(sub==='checkpoint-state'){const stage=flags.stage;if(stage!=='A1'&&stage!=='E1')throw new PlatformError('VALIDATION_FAILED','checkpoint-state需要--stage A1|E1','仅两个硬人工节点。',400);result=await api.getDramaSopCheckpoint(projectId,runId!,stage);}
          else if(sub==='checkpoint-policy-set')result=await api.setDramaSopCheckpointPolicy(projectId,runId!,readBody(flags)as never,process.env.ACP_SOP_OPERATOR_TOKEN??'');
          else if(sub==='checkpoint-reconcile-preexecution')result=await api.reconcileDramaSopCheckpointPreExecution(projectId,runId!,readBody(flags)as never,process.env.ACP_SOP_OPERATOR_TOKEN??'');
          else if(sub==='checkpoint-reconcile-native-error')result=await api.reconcileDramaSopCheckpointNativeError(projectId,runId!,readBody(flags)as never,process.env.ACP_SOP_OPERATOR_TOKEN??'');
          else if(sub==='checkpoint-adopt-verified-report'){const body=SopCheckpointAdoptVerifiedReportRequest.safeParse(readBody(flags));if(!body.success)throw new PlatformError('VALIDATION_FAILED','Checkpoint当前采用请求不符合strict契约','绑定原真实报告及当前版本，使用独立新key；不能自报评分或历史会话链。',422);result=await api.adoptVerifiedDramaSopCheckpointReport(projectId,runId!,body.data,process.env.ACP_SOP_OPERATOR_TOKEN??'');}
          else if(sub==='checkpoint-approve')result=await api.approveDramaSopCheckpoint(projectId,runId!,readBody(flags)as never);
          else if(sub==='checkpoint-demo-review')result=await api.demoReviewDramaSopCheckpoint(projectId,runId!,readBody(flags)as never,process.env.ACP_SOP_OPERATOR_TOKEN??'');
          else if (sub === "advance") result = await api.advanceDramaSop(projectId, runId!, readBody(flags) as never);
          else if (sub === "revise") result = await api.reviseDramaSop(projectId, runId!, readBody(flags) as never);
          else if (sub === "cancel") result = await api.cancelDramaSop(projectId, runId!, readBody(flags) as never);
          else throw new PlatformError("VALIDATION_FAILED", "sop命令尚未接通", "使用已接通的SOP服务命令。", 422);
        }
        print(result, { exitCode: sub === "recover-provider" ? ((result as {provider_recovery?:{status:string}}).provider_recovery?.status === "recovered" ? 0 : 7) : sub === "list" || sub === "events" ? 0 : sopResultExitCode(result) }); return;
      }
      case "evaluation": {
        if (sub === "run") { print(await api.runProductionEvaluation(readBody(flags) as never)); return; }
        if (sub === "get" && positional[0] && positional[1]) { print(await api.getProductionEvaluation(positional[0], positional[1])); return; }
        throw new PlatformError("VALIDATION_FAILED", "evaluation需要run|get", "acp evaluation run --input-file request.json 或 acp evaluation get <project_id> <run_id>", 422);
      }
    }
}
