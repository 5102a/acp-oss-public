import { machineConfig } from '../machine-config.ts';
import { readFileSync } from 'node:fs';
import { PlatformError } from '@acp/contract';
import type { HttpCreativePlatformApi } from '@acp/sdk/client';
import type { Emit } from '../result-protocol.ts';
import { runPaidCommand, submitGraphJobWithPaidGate } from './paid.ts';

export async function runTasksCommand(api: HttpCreativePlatformApi, command: string, sub: string | undefined, positional: string[], flags: Record<string,string|boolean>, baseUrl: string,
  readBody: (flags: Record<string,string|boolean>) => Record<string,unknown>, print: Emit) {
    if(command==='workbench'&&sub==='progress'){print(await api.tasks.executionProgress(readBody(flags) as never));return;}
    if(command==='workbench'&&sub==='tasks'){
      const {WorkbenchTaskListQuery}=await import('@acp/contract/tasks');
      const {annotateTaskList}=await import('./resume-hints.ts'),{listLocalRuns}=await import('../run-receipts.ts');
      // The live drive leases ride along (who drives which song / MV); an older Runtime without them, or a failed read, just shows none.
      const leases=await api.system.listLeases().then(result=>result.leases,()=>[]);
      // The operation runs that have no result yet (acp runs list): `running` ones are alive, `abandoned` ones lost their process. Same rule: an older Runtime or a failed read shows none.
      const operationRuns=await Promise.all(['running','abandoned'].map(status=>api.system.listOperationRuns({status:status as 'running'|'abandoned',limit:20}).then(result=>result.runs,()=>[]))).then(lists=>lists.flat());
      print({...annotateTaskList(await api.tasks.listWorkbenchTasks(WorkbenchTaskListQuery.parse(flags['input-file'] ? readBody(flags) : {}),flags.metrics===true),listLocalRuns(),baseUrl,leases),operation_runs:operationRuns});return;
    }
    if(command==='workbench'&&sub==='board'){print(await api.tasks.getWorkBoard());return;}
    if(command==='workbench'&&sub==='task'){
      const {WorkbenchTaskSourceKind}=await import('@acp/contract/tasks');
      const {annotateTaskDetail}=await import('./resume-hints.ts'),{listLocalRuns}=await import('../run-receipts.ts');
      print(annotateTaskDetail(await api.tasks.getWorkbenchTask(WorkbenchTaskSourceKind.parse(positional[0]),positional[1]!,typeof flags['project-id']==='string'?flags['project-id']:undefined,flags.metrics===true),listLocalRuns(),baseUrl));return;
    }
    if(command==='batch'){
      const state=flags['state-file'];if(typeof state!=='string'||!state)throw new PlatformError('VALIDATION_FAILED','缺少 --state-file','指定持久批量记录文件。',400);
      if(sub==='get'){print(JSON.parse(readFileSync(state,'utf8')));return;}
      const {runBatch}=await import('./batch-command.ts');const result=await runBatch(api,readBody(flags),state,baseUrl,sub==='resume');print(result,result.execution_status==='blocked'?{exitCode:2}:{});return;
    }
    switch(command) {
      case "production-plan": {
        const {createProductionPlanApi}=await import('@acp/sdk/tasks');
        const plans=createProductionPlanApi(typeof flags['base-url']==='string'?flags['base-url']:machineConfig().runtimeUrl);
        const target=positional[0],stage=positional[1];
        if(!target||positional.length!==(['review','review-card','invalidate'].includes(sub??'')?2:1))throw new PlatformError('VALIDATION_FAILED','制作计划参数不完整','create/list传project_id；get/advance/cancel传plan_id；review-card/review/invalidate另传stage_id。',422);
        if(sub==='create')print(await plans.create(target,readBody(flags) as never));
        else if(sub==='list')print(await plans.list(target));
        else if(sub==='get')print(await plans.get(target));
        else if(sub==='advance')print(await plans.advance(target));
        else if(sub==='cancel')print(await plans.cancel(target));
        else if(sub==='review-card')print(await plans.reviewCard(target,stage!));
        // human_only: the CLI refuses this command before any request exists (assertRunnable); the call is kept so the coverage check can trace the route to its SDK method.
        else if(sub==='review')print(await plans.review(target,stage!,readBody(flags) as never));
        else if(sub==='invalidate')print(await plans.invalidate(target,stage!));
        return;
      }
      case "submit":
        print(await api.submit(readBody(flags) as any));
        return;
      case "status": {
        const h = positional[0];
        if (!h) throw new PlatformError("VALIDATION_FAILED", "status requires a task_handle", "Usage: acp status <task_handle>", 400);
        print(await api.status(h));
        return;
      }
      case "events": {
        const h = positional[0];
        if (!h) throw new PlatformError("VALIDATION_FAILED", "events requires a task_handle", "Usage: acp events <task_handle> [--since n]", 400);
        const since = typeof flags["since"] === "string" ? Number(flags["since"]) : undefined;
        print(await api.events(h, since));
        return;
      }
      case "cancel": {
        const h = positional[0];
        if (!h) throw new PlatformError("VALIDATION_FAILED", "cancel requires a task_handle", "Usage: acp cancel <task_handle>", 400);
        print(await api.cancel(h));
        return;
      }
      case "reconcile":
        print(await api.reconcile());
        return;
      case "inspect": {
        const runId = positional[0];
        if (!runId) throw new PlatformError("VALIDATION_FAILED", "inspect requires a run_id", "Usage: acp inspect <run_id>", 400);
        print(await api.inspect(runId));
        return;
      }
      case "workitems": {
        if (sub === "create") {
          print(await api.createWorkItem(readBody(flags) as any));
          return;
        }
        if (sub === "get") {
          const id = positional[0];
          if (!id) throw new PlatformError("VALIDATION_FAILED", "workitems get requires a workitem_id", "Usage: acp workitems get <workitem_id>", 400);
          print(await api.getWorkItem(id));
          return;
        }
        if (sub === "retry") {
          const id = positional[0];
          if (!id) throw new PlatformError("VALIDATION_FAILED", "workitems retry requires a workitem_id", "Usage: acp workitems retry <workitem_id> [--from-attempt-id id]", 400);
          const from = typeof flags["from-attempt-id"] === "string" ? flags["from-attempt-id"] : undefined;
          print(await api.retryWorkItem(id, from));
          return;
        }
        const projectId = typeof flags["project-id"] === "string" ? flags["project-id"] : undefined;
        print(await api.listWorkItems(projectId));
        return;
      }
      case "attempts": {
        if (sub === "get") {
          const id = positional[0];
          if (!id) throw new PlatformError("VALIDATION_FAILED", "attempts get requires an attempt_id", "Usage: acp attempts get <attempt_id>", 400);
          print(await api.getAttempt(id));
          return;
        }
        const workitemId = positional[0];
        if (!workitemId) throw new PlatformError("VALIDATION_FAILED", "attempts list requires a workitem_id", "Usage: acp attempts list <workitem_id>", 400);
        print(await api.listAttempts(workitemId));
        return;
      }
      case "paid": {
        print(await runPaidCommand(sub!, api, positional, flags)); return;
      }
      case "graph": {
        if (sub === "reconcile-cloud") {
          if(positional.length!==1)throw new PlatformError('VALIDATION_FAILED','需要唯一原job_id','graph reconcile-cloud <job_id> --input-file <original-identities.json>',422);
          print(await api.tasks.reconcileCloudGraphJob(positional[0]!,readBody(flags) as never));return;
        }
        if (sub === "job-get") {
          const jobId = positional[0];
          if (!jobId) throw new PlatformError("VALIDATION_FAILED", "graph job-get需要job_id", "acp graph job-get <job_id>", 400);
          print(await api.getGraphJob(jobId)); return;
        }
        if (sub === "provider-tasks") {
          // Read-only provider proof is shared by both original-task recovery paths.
          // Read-only: the provider identity of every node run of the job (the input of reconcile-cloud).
          print(await api.getGraphJobProviderTasks(positional[0]!)); return;
        }
        const projectId = positional[0];
        if (!projectId) throw new PlatformError("VALIDATION_FAILED", "graph requires a project_id", "Usage: acp graph <get|revisions|patch|validate|compile|impact> <project_id>", 400);
        if (sub === "job-submit") {
          const nodeId = positional[1];
          if (!nodeId) throw new PlatformError("VALIDATION_FAILED", "graph job-submit需要node_id", "acp graph job-submit <project_id> <node_id> --input-file request.json", 400);
          print(await submitGraphJobWithPaidGate(api, projectId, nodeId, readBody(flags) as never, { dry_run: flags['dry-run'] === true, confirm: typeof flags.confirm === 'string' ? flags.confirm : undefined })); return;
        }
      }
    }
}
