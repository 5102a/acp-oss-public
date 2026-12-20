import { PlatformError } from '@acp/contract';
import type { HttpCreativePlatformApi } from '@acp/sdk/client';
import type { Emit } from '../result-protocol.ts';

export async function runVideoCommand(api: HttpCreativePlatformApi, command: string, sub: string | undefined, positional: string[], flags: Record<string, string | boolean>, baseUrl: string,
  readBody: (flags: Record<string, string | boolean>) => Record<string, unknown>, print: Emit) {
    if(command==='advanced-creation'){
      if(sub==='overview'){print(await api.video.getAdvancedOverview(positional[0]!));return;}
      if(sub==='prepare'){const {PrepareAdvancedCreationInput}=await import('@acp/contract/video');print(await api.video.prepareAdvancedPlan(positional[0]!,PrepareAdvancedCreationInput.parse(readBody(flags))));return;}
      if(sub==='prepare-singing-execution'){const {PrepareSingingExecutionInput}=await import('@acp/contract/video');print(await api.video.prepareSinging(positional[0]!,PrepareSingingExecutionInput.parse(readBody(flags))));return;}
      if(sub==='prepare-reference-execution'){const {PrepareReferenceExecutionInput}=await import('@acp/contract/video');print(await api.video.prepareReference(positional[0]!,PrepareReferenceExecutionInput.parse(readBody(flags))));return;}
      if(sub==='get'){print(await api.video.getAdvancedPlan(positional[0]!,positional[1]!));return;}
    }
    if(command==='video-timeline'){
      const projectId=positional[0]!;
      if(sub==='list'){print(await api.video.timelines(projectId));return;}
      if(sub==='prepare'){const {PrepareVideoTimelineInput}=await import('@acp/contract/video');print(await api.video.prepareTimeline(projectId,PrepareVideoTimelineInput.parse(readBody(flags))));return;}
      if(sub==='get'){print(await api.video.getTimeline(projectId,positional[1]!));return;}
      if(sub==='export'){const {ExportVideoTimelineInput}=await import('@acp/contract/video');print(await api.video.exportTimeline(projectId,positional[1]!,ExportVideoTimelineInput.parse(readBody(flags))));return;}
    }
    if(command==='video-workspace'){
      if(sub==='bindings'){print(await api.video.bindings());return;}
      if(sub==='list'){print(await api.video.list());return;}
      if(sub==='create'){const {CreateVideoWorkspaceInput}=await import('@acp/contract/video');print(await api.video.create(CreateVideoWorkspaceInput.parse(readBody(flags))));return;}
      if(sub==='get'){print(await api.video.get(positional[0]!));return;}
      if(sub==='attempts'){print(await api.video.attempts(positional[0]!));return;}
      if(sub==='retry'){const {PrepareVideoRetryInput}=await import('@acp/contract/video');print(await api.video.prepareRetry(positional[0]!,PrepareVideoRetryInput.parse(readBody(flags))));return;}
      if(sub==='motion'){print(await api.video.getMotion(positional[0]!));return;}
      if(sub==='motion-prepare'){const {PrepareVideoMotionInput}=await import('@acp/contract/video');print(await api.video.prepareMotion(positional[0]!,PrepareVideoMotionInput.parse(readBody(flags))));return;}
      if(sub==='depth-bindings'){print(await api.video.depthBindings());return;}
      if(sub==='depth'){print(await api.video.getDepthMotion(positional[0]!));return;}
      if(sub==='depth-prepare'){const {PrepareDepthMotionInput}=await import('@acp/contract/video');print(await api.video.prepareDepthMotion(positional[0]!,PrepareDepthMotionInput.parse(readBody(flags))));return;}
      if(sub==='prepare'){const {PrepareVideoCandidateInput}=await import('@acp/contract/video');print(await api.video.prepare(positional[0]!,PrepareVideoCandidateInput.parse(readBody(flags))));return;}
      if(sub==='select'){const {SelectVideoCandidateInput}=await import('@acp/contract/video');print(await api.video.select(positional[0]!,SelectVideoCandidateInput.parse(readBody(flags))));return;}
      if(sub==='capabilities'){print(await api.video.capabilities());return;}
      if(sub==='final'){const {PrepareVideoFinalInput}=await import('@acp/contract/video');print(await api.video.prepareFinal(positional[0]!,PrepareVideoFinalInput.parse(readBody(flags))));return;}
      // human_only: the CLI refuses this command before any request exists (assertRunnable); the call is kept so the coverage check can trace the route to its SDK method.
      if(sub==='approve-sample'){print(await api.video.approveSample(positional[0]!,positional[1]!));return;}
    }
    switch(command){
      case "mv": {
        // One MV run: flags only (no request body, no positional words). The result carries its own exit code; poll modes print NDJSON.
        const { runMvCLI } = await import('./mv.ts');
        if (positional.length) throw new PlatformError('VALIDATION_FAILED', 'mv 不接受位置参数', '全部用 --参数；acp help mv', 422);
        const result = await runMvCLI(sub, flags, { api });
        print(result);
        return;
      }
      case "h3-motion-sop": {
        let result: unknown;
        if(positional.length>(sub==="create"?0:sub==="list"?1:2))throw new PlatformError("VALIDATION_FAILED","H3 SOP多余位置参数","阶段由Runtime当前状态决定。",422);
        if(sub==="create")result=await api.createH3MotionSop(readBody(flags) as never);
        else {
          const project=positional[0],id=positional[1];
          if(!project||(sub!=="list"&&!id))throw new PlatformError("VALIDATION_FAILED","需要project_id和run_id","acp h3-motion-sop <动作> <project_id> <run_id> --input-file request.json",422);
          if(sub==="get")result=await api.getH3MotionSop(project,id!);
          else if(sub==="list")result=await api.listH3MotionSops(project);
          else if(sub==="events")result=await api.getH3MotionSopEvents(project,id!);
          else if(sub==="review")result=await api.reviewH3MotionSop(project,id!,readBody(flags) as never);
          else if(sub==="revise")result=await api.reviseH3MotionSop(project,id!,readBody(flags) as never);
          else if(sub&&["start","execute","poll","advance","cancel"].includes(sub))result=await api.actionH3MotionSop(project,id!,sub as "start"|"execute"|"poll"|"advance"|"cancel",readBody(flags) as never);
          else throw new PlatformError("VALIDATION_FAILED","未知H3 SOP动作","使用create/get/start/execute/poll/review/advance/revise/cancel。",422);
        }
        const status=(result as {status?:string}).status;print(result,status==="blocked"?{exitCode:6}:status==="review_pending"?{exitCode:21}:status==="running"?{exitCode:7}:{});return;
      }
      case "dance-motion": {
        if (sub !== "start") throw new PlatformError("VALIDATION_FAILED", "dance-motion requires start", "Usage: acp dance-motion start --input-file request.json", 400);
        print(await api.startDanceMotion(readBody(flags) as never));
        return;
      }
    }
}
